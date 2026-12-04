import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { DOCUMENT_VERSION, parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import type { CredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument } from 'yaml'
import { SyncError } from './error.ts'
import { MAX_SNAPSHOT_BYTES } from './snapshot.ts'
import type { SnapshotCredentials } from './snapshot.ts'

const OWN_RECORD_PREFIX = 'dsh-settings-sync/'
const LOCAL_PARSE_ERROR = '无法解析本机凭据文件。请检查文件格式和版本。'
const CONFIRMATION_ERROR = '本机凭据文件、远端快照或同步范围已变化。请重新预览。'
const SYNC_ERROR = '凭据同步未完成。请检查文件权限后重新预览。'
const SELECTION_ERROR = '凭据选择无效或已不可用。请重新预览。'
const PATH_ERROR = '凭据文件路径不能使用符号链接，且必须指向普通文件。'
const UTF8 = new TextDecoder('utf-8', { fatal: true })
export const MAX_CREDENTIAL_SELECTION = 128

/** 本机凭据文件里参与合并的两段。 */
export type CredentialEntries = Pick<CredentialsDocument, 'refs' | 'records'>

/** 一次凭据搬运的输入。远端那一侧就是整份同步快照里的凭据，不再有单独的加密文件。 */
export interface CredentialSyncOptions {
  /** 上传或下载。 */
  direction: 'push' | 'pull'
  /** 本机凭据文件路径。 */
  filename: string
  /** 远端快照里的凭据。 */
  saved: SnapshotCredentials
  /** 本轮要搬的条目名字，由同步范围决定。 */
  selection: readonly string[]
  /** 摘要里怎么写条目；统一同步时会串上配置同步的写法。 */
  describe?: (counts: { added: number; replaced: number }) => string
  /** 和配置同步共用的上一轮运行开关，保证一次手动同步只跑一条。 */
  running?: { current: boolean }
  /** true 时只算计划、不写本机文件；预览阶段用。 */
  dryRun?: boolean
  signal?: AbortSignal
}

/** 凭据搬运的结果：计数、更新后的远端凭据，以及要写回本机的文件内容。 */
export interface CredentialOutcome {
  summary: string
  edited: boolean
  /** 合并之后远端快照里的凭据；上传方向才变化。 */
  saved: SnapshotCredentials
  /** 合并之后本机凭据文件的内容；下载方向才变化。 */
  file?: string
}

/** 没有外面传入的摘要写法时，单独用的默认文案。 */
function defaultDescribe({ added, replaced }: { added: number; replaced: number }) {
  return `新增 ${added} 项，覆盖同名凭据 ${replaced} 项。`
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
    // O_NOFOLLOW 挡住 lstat 之后被换成软链的情况；inode 比对兜住不支持它的平台。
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

function toEntries(credentials: SnapshotCredentials): CredentialEntries {
  return {
    refs: new Map(Object.entries(credentials.refs)),
    records: new Map(Object.entries(credentials.records)) as CredentialEntries['records'],
  }
}

function toCredentials(entries: CredentialEntries): SnapshotCredentials {
  return { refs: Object.fromEntries(entries.refs), records: Object.fromEntries(entries.records) }
}

/** 把条目转成同步范围里用的名字：`ref:名字` / `record:记录标识`，并排好序。 */
export function credentialNames(entries: CredentialEntries): string[] {
  return [...[...entries.refs.keys()].map(name => `ref:${name}`), ...[...entries.records.keys()].map(name => `record:${name}`)].sort()
}

/** 去掉保护名单里的条目：当前同步用的密码、密钥和插件自己写的记录。 */
export function eligibleEntries(entries: CredentialEntries, protectedRefs: ReadonlySet<string>): CredentialEntries {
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

function selectEntries(entries: CredentialEntries, selection: readonly string[]): CredentialEntries {
  const names = new Set(selection)
  const refs = new Map([...entries.refs].filter(([key]) => names.has(`ref:${key}`)))
  const records = new Map([...entries.records].filter(([key]) => names.has(`record:${key}`)))
  if (refs.size + records.size !== names.size) throw new SyncError(SELECTION_ERROR)
  return { refs, records }
}

function planMerge(source: CredentialEntries, destination: CredentialEntries) {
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

function mergeEntries(destination: CredentialEntries, edits: CredentialEntries): CredentialEntries {
  return { refs: new Map([...destination.refs, ...edits.refs]), records: new Map([...destination.records, ...edits.records]) }
}

function renderLocal(text: string, local: CredentialEntries, edits: CredentialEntries) {
  try {
    // 保留本机文件里的注释和官方读取器不读的字段，大整数也照原样。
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
    // 别名可能顺带改到预览之外的地方，这里整段比对一遍。
    if (!isDeepStrictEqual({ refs, records }, mergeEntries(local, edits)) ||
        !isDeepStrictEqual(foreign, foreignEntries(parseDocument(rendered, { intAsBigInt: true }).toJS()))) throw new Error()
    return rendered
  } catch {
    throw new SyncError('无法安全合并本机凭据文件。请检查文件格式和 YAML 别名。')
  }
}

function checkSignal(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new SyncError('凭据同步已取消。请重新预览。')
}

/** 读出某个方向的来源端凭据，并给出要保护起来的名字。 */
export async function readCredentialSource(options: { direction: 'push' | 'pull'; filename: string;
  saved: SnapshotCredentials; protectedRefs: readonly string[]; signal?: AbortSignal }) {
  const { direction, filename, saved, signal } = options
  checkSignal(signal)
  const protectedRefs = new Set(options.protectedRefs)
  try {
    const source = direction === 'push' ? parseLocal(await readLocal(resolve(filename))).entries : toEntries(saved)
    return { protectedRefs, entries: source }
  } catch (error) {
    if (error instanceof SyncError) throw error
    checkSignal(signal)
    throw new SyncError(SYNC_ERROR)
  }
}

/**
 * 跑一次凭据搬运：从本机凭据文件或远端快照里挑出选中的条目，合进另一边。
 * 远端那一侧只是内存里的凭据，写进加密快照由调用方统一做，这里不碰网络。
 */
export function createCredentialSync(shared?: { current: boolean }) {
  const busy = shared ?? { current: false }

  return async function run(options: CredentialSyncOptions): Promise<CredentialOutcome> {
    const { direction, filename: rawFilename, saved, signal } = options
    if (busy.current) throw new SyncError('上一轮同步还在运行。请等它结束后重新预览。')
    busy.current = true
    try {
      checkSignal(signal)
      if (direction !== 'push' && direction !== 'pull') throw new SyncError('请选择上传或下载。')
      const selection = normalizeSelection(options.selection)
      const filename = resolve(rawFilename)
      async function plan(): Promise<CredentialOutcome> {
        checkSignal(signal)
        const local = await readLocal(filename)
        const { text, entries: stored } = parseLocal(local)
        const remote = toEntries(saved)
        const source = selectEntries(direction === 'push' ? stored : remote, selection)
        const target = direction === 'push' ? remote : stored
        const { added, replaced, edits } = planMerge(source, target)
        const summary = (options.describe ?? defaultDescribe)({ added, replaced })
        const merged = mergeEntries(target, edits)
        const file = direction === 'push' ? undefined : renderLocal(text, stored, edits)
        if (file !== undefined && Buffer.byteLength(file) > MAX_SNAPSHOT_BYTES) {
          throw new SyncError('合并后的本机凭据文件超过 256 KiB。')
        }
        return { summary, edited: added + replaced > 0, saved: toCredentials(merged), file }
      }
      if (direction === 'pull') {
        // 写本机文件时，先拿 DSH 本地凭据存储用的那把锁，再确认内容没变。
        if (!await checkParents(filename)) throw new SyncError('本机凭据文件所在目录不存在。')
        const lock = await statIfPresent(`${filename}.lock`)
        if (lock && (!lock.isFile() || lock.size > 64)) throw new SyncError('本机凭据文件的写入锁无效。')
        return await withFileLock(filename, async () => {
          const outcome = await plan()
          if (outcome.file !== undefined && !options.dryRun) {
            checkSignal(signal)
            await writeFileAtomic(filename, outcome.file, { mode: 0o600, dirMode: 0o700 })
          }
          return outcome
        }, { signal, waitMs: 30_000 })
      }
      return await plan()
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
