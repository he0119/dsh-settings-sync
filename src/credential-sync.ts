import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { DOCUMENT_VERSION, parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import type { CredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument, stringify } from 'yaml'
import { SyncError } from './error.ts'
import { MAX_SNAPSHOT_BYTES } from './snapshot.ts'
import type { SnapshotKey } from './snapshot.ts'
import type { ManualSyncInput, ManualSyncResult } from './sync.ts'
import { requireFileVersion } from './webdav.ts'
import type { RemoteSnapshot, SnapshotTransport } from './webdav.ts'

const HEADER = Buffer.from('DSH-credential-sync/1\n')
const IV_LENGTH = 12
const TAG_LENGTH = 16
const FILE_MARKER = '凭据文件'
const OWN_RECORD_PREFIX = 'dsh-settings-sync/'
const LOCAL_PARSE_ERROR = '无法解析本机凭据文件。请检查文件格式和版本。'
const REMOTE_PARSE_ERROR = '无法读取远端凭据快照。请检查同步密钥和快照格式。'
const CONFIRMATION_ERROR = '本机凭据文件、远端快照、同步目标或所选条目已变化。请重新预览。'
const SELECTION_ERROR = '凭据选择无效或已不可用。请重新列出并选择凭据。'
const SYNC_ERROR = '凭据同步未完成。请检查文件权限和 WebDAV 连接后重新预览。'
const PATH_ERROR = '凭据文件路径不能使用符号链接，且必须指向普通文件。'
const UTF8 = new TextDecoder('utf-8', { fatal: true })
export const MAX_CREDENTIAL_SELECTION = 128

type Entries = Pick<CredentialsDocument, 'refs' | 'records'>

interface CredentialEntryOptions {
  direction: ManualSyncInput['direction']
  transport: SnapshotTransport
  key: SnapshotKey
  filename: string
  protectedRefs: readonly string[]
  signal?: AbortSignal
}

interface CredentialSyncOptions extends CredentialEntryOptions, ManualSyncInput {
  url: string
  username?: string
  channel: string
  selection: readonly string[]
  /** 同步范围里允许上传的凭据名字；省略时只认 selection。 */
  eligible?: ReadonlySet<string>
  /** 摘要里怎么写条目；统一同步时会串上配置同步的写法。 */
  describe?: (counts: { added: number; replaced: number }) => string
  /** 和配置同步共用的上一轮运行开关，保证一次手动同步只跑一条。 */
  running?: { current: boolean }
}

function encryptionKey(key: SnapshotKey) {
  return createHmac('sha256', key).update(HEADER).digest()
}

export function encodeCredentialSnapshot(entries: Entries, key: SnapshotKey) {
  let plaintext
  try {
    plaintext = stringify({ version: DOCUMENT_VERSION, refs: entries.refs, records: entries.records })
    parseCredentialsDocument(plaintext, 'snapshot')
  } catch {
    throw new SyncError(REMOTE_PARSE_ERROR)
  }
  if (Buffer.byteLength(plaintext) + HEADER.length + IV_LENGTH + TAG_LENGTH > MAX_SNAPSHOT_BYTES) {
    throw new SyncError('远端凭据快照超过 256 KiB。')
  }
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(key), iv)
  cipher.setAAD(HEADER)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([HEADER, iv, cipher.getAuthTag(), encrypted])
}

export function decodeCredentialSnapshot(bytes: Buffer, key: SnapshotKey): Entries {
  try {
    const offset = HEADER.length + IV_LENGTH + TAG_LENGTH
    if (bytes.length <= offset || bytes.length > MAX_SNAPSHOT_BYTES ||
        !bytes.subarray(0, HEADER.length).equals(HEADER)) throw new Error()
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(key), bytes.subarray(HEADER.length, HEADER.length + IV_LENGTH))
    decipher.setAAD(HEADER)
    decipher.setAuthTag(bytes.subarray(HEADER.length + IV_LENGTH, offset))
    const plaintext = Buffer.concat([decipher.update(bytes.subarray(offset)), decipher.final()])
    const { refs, records } = parseCredentialsDocument(UTF8.decode(plaintext), 'snapshot')
    return { refs, records }
  } catch {
    throw new SyncError(REMOTE_PARSE_ERROR)
  }
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function checkParents(filename: string) {
  const parents: string[] = []
  for (let path = dirname(filename); dirname(path) !== path; path = dirname(path)) parents.push(path)
  for (const path of parents.reverse()) {
    const stat = await statIfPresent(path)
    if (!stat) return false
    if (!stat.isDirectory()) throw new SyncError(PATH_ERROR)
  }
  return true
}

async function readLocal(filename: string) {
  try {
    if (!await checkParents(filename)) return null
    const before = await statIfPresent(filename)
    if (!before) return null
    if (!before.isFile()) throw new SyncError(PATH_ERROR)
    // O_NOFOLLOW rejects a link swapped in after lstat. The inode check also protects platforms without it.
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new SyncError(PATH_ERROR)
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        throw new SyncError('本机凭据文件必须只允许所有者访问。请检查文件权限。')
      }
      const tooLarge = '本机凭据文件超过 256 KiB。'
      if (stat.size > MAX_SNAPSHOT_BYTES) throw new SyncError(tooLarge)
      const bytes = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1)
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length > MAX_SNAPSHOT_BYTES) throw new SyncError(tooLarge)
      return bytes.subarray(0, length)
    } finally {
      await file.close()
    }
  } catch (error) {
    if (error instanceof SyncError) throw error
    throw new SyncError('无法读取本机凭据文件。请检查路径和权限后重试。')
  }
}

function parseLocal(bytes: Buffer | null) {
  try {
    const text = bytes === null ? '' : UTF8.decode(bytes)
    return { text, entries: parseCredentialsDocument(text, 'local') }
  } catch {
    throw new SyncError(LOCAL_PARSE_ERROR)
  }
}

function emptyEntries(): Entries {
  return { refs: new Map(), records: new Map() }
}

/** 把条目转成网页用的名字：`ref:名字` / `record:记录标识`，并排好序。 */
export function credentialNames(entries: Entries): string[] {
  return [...[...entries.refs.keys()].map(name => `ref:${name}`), ...[...entries.records.keys()].map(name => `record:${name}`)].sort()
}

function eligibleEntries(entries: Entries, protectedRefs: ReadonlySet<string>): Entries {
  return {
    refs: new Map([...entries.refs].filter(([name]) => !protectedRefs.has(name))),
    records: new Map([...entries.records].filter(([name]) => !name.startsWith(OWN_RECORD_PREFIX))),
  }
}

function normalizeSelection(selection: readonly string[]) {
  if (!Array.isArray(selection) || selection.length === 0 || selection.length > MAX_CREDENTIAL_SELECTION) {
    throw new SyncError(SELECTION_ERROR)
  }
  const unique = new Set<string>()
  for (const name of selection) {
    if (typeof name !== 'string') throw new SyncError(SELECTION_ERROR)
    unique.add(name)
  }
  return [...unique].sort()
}

/** 没有外面传入的摘要写法时，单干持用的默认文案。 */
function defaultDescribe({ added, replaced }: { added: number; replaced: number }) {
  return `新增 ${added} 项，覆盖同名凭据 ${replaced} 项。`
}

/**
 * 按名字挑出要搬的条目。selection 是用户勾选的，eligible 是同步范围允许的；
 * 给了 eligible 时还按范围过滤一次，范围之外的名字即使没被勾掉也不搬。
 */
function selectEntries(entries: Entries, selection: readonly string[], eligible?: ReadonlySet<string>): Entries {
  const names = new Set(selection)
  const allowed = (name: string) => eligible === undefined || eligible.has(name)
  const refs = new Map([...entries.refs].filter(([key]) => names.has(`ref:${key}`) && allowed(`ref:${key}`)))
  const records = new Map([...entries.records].filter(([key]) => names.has(`record:${key}`) && allowed(`record:${key}`)))
  if (refs.size + records.size !== names.size) throw new SyncError(SELECTION_ERROR)
  return { refs, records }
}

function planMerge(source: Entries, destination: Entries) {
  let added = 0
  let replaced = 0
  function changes<T>(incoming: Map<string, T>, existing: Map<string, T>) {
    const result = new Map<string, T>()
    for (const [name, value] of incoming) {
      if (!existing.has(name)) added++
      else if (!isDeepStrictEqual(value, existing.get(name))) replaced++
      else continue
      result.set(name, value)
    }
    return result
  }
  const edits = { refs: changes(source.refs, destination.refs), records: changes(source.records, destination.records) }
  return { added, replaced, edits }
}

function mergeEntries(destination: Entries, edits: Entries): Entries {
  return { refs: new Map([...destination.refs, ...edits.refs]), records: new Map([...destination.records, ...edits.records]) }
}

function renderLocal(text: string, local: Entries, edits: Entries) {
  try {
    // Preserve local comments and nodes the official provider does not read, including large integers.
    const tree = parseDocument(text, { intAsBigInt: true })
    const foreignEntries = (value: Record<string, unknown> | null) => Object.entries(value ?? {})
      .filter(([key]) => !['version', 'refs', 'records'].includes(key))
    const foreign = foreignEntries(tree.toJS())
    tree.setIn(['version'], DOCUMENT_VERSION)
    for (const section of ['refs', 'records'] as const) {
      if (edits[section].size && tree.get(section) == null) tree.set(section, tree.createNode(new Map()))
      for (const [name, value] of edits[section]) tree.setIn([section, name], value)
    }
    const rendered = tree.toString()
    const { refs, records } = parseCredentialsDocument(rendered, 'local')
    // Reject alias side effects on paths outside the previewed changes.
    if (!isDeepStrictEqual({ refs, records }, mergeEntries(local, edits)) ||
        !isDeepStrictEqual(foreign, foreignEntries(parseDocument(rendered, { intAsBigInt: true }).toJS()))) throw new Error()
    return rendered
  } catch {
    throw new SyncError('无法安全合并本机凭据文件。请检查文件格式和 YAML 别名。')
  }
}

function confirmToken(secret: Buffer, options: CredentialSyncOptions, filename: string, protectedRefs: ReadonlySet<string>,
  selection: readonly string[], local: Buffer | null, remote: RemoteSnapshot | null) {
  const metadata = [options.channel, options.direction, options.url, options.username, filename,
    [...protectedRefs].sort(), selection, local?.length ?? null, remote?.bytes.length ?? null, remote?.etag]
  return createHmac('sha256', secret).update(JSON.stringify(metadata) + '\n').update(options.key)
    .update(local ?? Buffer.alloc(0)).update(remote?.bytes ?? Buffer.alloc(0)).digest()
}

function matchesConfirmation(token: Buffer, confirmation: string) {
  return /^[0-9a-f]{64}$/.test(confirmation) && timingSafeEqual(token, Buffer.from(confirmation, 'hex'))
}

function checkSignal(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new SyncError('凭据同步已取消。请重新预览。')
}

function checkDirection(direction: ManualSyncInput['direction']) {
  if (direction !== 'push' && direction !== 'pull') throw new SyncError('请选择凭据上传或下载。')
}

/** 列出某个方向来源端可选的凭据；统一同步也用同一次读取来生成同步范围。 */
export async function listCredentialEntries(options: CredentialEntryOptions): Promise<string[]> {
  const { protectedRefs, entries } = await readCredentialSource(options)
  return credentialNames(eligibleEntries(entries, protectedRefs))
}

/** 读出某个方向的来源端凭据，并给出要保护起来的名字。 */
export async function readCredentialSource(options: CredentialEntryOptions) {
  const { direction, filename, transport, key, signal } = options
  checkDirection(direction)
  checkSignal(signal)
  const protectedRefs = new Set(options.protectedRefs)
  try {
    let source: Entries
    if (direction === 'push') {
      const local = await readLocal(resolve(filename))
      checkSignal(signal)
      source = parseLocal(local).entries
    } else {
      const remote = await transport.read()
      checkSignal(signal)
      source = remote ? decodeCredentialSnapshot(remote.bytes, key) : emptyEntries()
    }
    return { protectedRefs, entries: source }
  } catch (error) {
    if (error instanceof SyncError) throw error
    checkSignal(signal)
    throw new SyncError(SYNC_ERROR)
  }
}

export function createCredentialSync(shared?: { current: boolean }, ground: readonly string[] = ['ref:']) {
  const confirmationSecret = randomBytes(32)
  const busy = shared ?? { current: false }

  return async function run(options: CredentialSyncOptions): Promise<ManualSyncResult> {
    const { confirmation, direction, transport, key, signal, eligible, selection: picked } = options
    checkDirection(direction)
    if (busy.current) throw new SyncError('上一轮同步还在运行。请等它结束后重新预览。')
    busy.current = true
    try {
      checkSignal(signal)
      const selection = normalizeSelection(picked ?? ground)
      const filename = resolve(options.filename)
      const protectedRefs = new Set(options.protectedRefs)
      const remote = await transport.read()
      checkSignal(signal)
      if (remote && remote.bytes.length > MAX_SNAPSHOT_BYTES) throw new SyncError(REMOTE_PARSE_ERROR)
      async function sync(): Promise<ManualSyncResult> {
        checkSignal(signal)
        const local = await readLocal(filename)
        const token = confirmToken(confirmationSecret, options, filename, protectedRefs, selection, local, remote)
        if (confirmation !== undefined && !matchesConfirmation(token, confirmation)) throw new SyncError(CONFIRMATION_ERROR)
        if (!remote && direction === 'pull') throw new SyncError(SELECTION_ERROR)
        const { text, entries: stored } = parseLocal(local)
        const saved = remote ? decodeCredentialSnapshot(remote.bytes, key) : emptyEntries()
        const source = selectEntries(eligibleEntries(direction === 'push' ? stored : saved, protectedRefs), selection, eligible)
        const target = direction === 'push' ? saved : stored
        const { added, replaced, edits } = planMerge(source, target)
        const counts = (options.describe ?? defaultDescribe)({ added, replaced })
        if (added + replaced === 0) return { summary: counts, changed: [], applied: [] }
        if (direction === 'push') requireFileVersion(remote)
        const changed = [FILE_MARKER]
        const output = direction === 'push' ? encodeCredentialSnapshot(mergeEntries(target, edits), key) : renderLocal(text, stored, edits)
        if (typeof output === 'string' && Buffer.byteLength(output) > MAX_SNAPSHOT_BYTES) {
          throw new SyncError('合并后的本机凭据文件超过 256 KiB。')
        }
        if (confirmation === undefined) {
          const action = direction === 'push' ? '将合并到远端凭据快照。' : '将合并到本机凭据文件。同步不会保留覆盖前的值。'
          return {
            summary: `${action}${counts}请确认后再应用。`, changed, applied: [], confirmation: token.toString('hex'),
            ...options.describe === undefined ? { credentialCounts: { added, replaced } } : {},
          }
        }
        checkSignal(signal)
        if (typeof output !== 'string') await transport.write(output, remote)
        else {
          const latest = await readLocal(filename)
          if (latest === null ? local !== null : local === null || !latest.equals(local)) {
            throw new SyncError(CONFIRMATION_ERROR)
          }
          checkSignal(signal)
          await writeFileAtomic(filename, output, { mode: 0o600, dirMode: 0o700 })
        }
        return { summary: `已${direction === 'push' ? '上传' : '下载'}凭据。${counts}`, changed, applied: changed }
      }
      if (direction !== 'pull' || confirmation === undefined) return await sync()
      // Finish the WebDAV request before taking the lock shared with the local provider.
      if (!await checkParents(filename)) throw new SyncError('本机凭据文件所在目录不存在。')
      const lock = await statIfPresent(`${filename}.lock`)
      if (lock && (!lock.isFile() || lock.size > 64)) throw new SyncError('本机凭据文件的写入锁无效。')
      return await withFileLock(filename, sync, { signal, waitMs: 30_000 })
    } catch (error) {
      if (error instanceof SyncError) throw error
      checkSignal(signal)
      throw new SyncError((error as NodeJS.ErrnoException).code === 'FILE_LOCK_TIMEOUT'
        ? '本机凭据文件正在写入。请等写入结束后重新预览。'
        : SYNC_ERROR)
    } finally {
      busy.current = false
    }
  }
}
