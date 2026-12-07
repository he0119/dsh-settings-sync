import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { DOCUMENT_VERSION, parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import type { CredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import { createHmac, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument } from 'yaml'
import { SyncError } from './error.ts'
import { MAX_SNAPSHOT_BYTES } from './snapshot.ts'
import type { SnapshotCredentials } from './snapshot.ts'

const LOCAL_PARSE_ERROR = '无法解析本机凭据文件。请检查文件格式和版本。'
const CONFIRMATION_ERROR = '本机凭据文件、远端快照或同步范围已变化。请重新预览。'
const SYNC_ERROR = '凭据同步未完成。请检查文件权限后重新预览。'
const SELECTION_ERROR = '凭据选择无效或已不可用。请重新预览。'
const PATH_ERROR = '凭据文件路径不能使用符号链接或硬链接，且必须指向普通文件。'
const LOCK_ERROR = '本机凭据文件的写入锁无效。'
const RESTORE_PARSE_ERROR = '凭据备份格式无效，无法恢复。'
const BACKUP_ERROR = '无法保存写入前的本机凭据备份，已停止写入。'
const EMPTY_CREDENTIAL_FILE = `version: ${DOCUMENT_VERSION}\nrefs: {}\nrecords: {}\n`
// 保留 UTF-8 文件头，备份和比较使用原文本，而不是解析后重排的内容。
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const revisionSecret = randomBytes(32)
export const MAX_CREDENTIAL_SELECTION = 128

/** 本机凭据文件里参与合并的两段。 */
export type CredentialEntries = Pick<CredentialsDocument, 'refs' | 'records'>

/** 仅供宿主写备份使用，不能返回给浏览器。before 为 null 表示文件原来不存在。 */
export interface CredentialFileChange {
  before: string | null
  after: string
  changed: number
}

export type BeforeCredentialWrite = (change: CredentialFileChange) => Promise<void> | void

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
  /** 确认时使用预览返回的文件版本，下载在持锁后核对。 */
  expectedRevision?: string
  /** 真正改写本机文件前，持锁等待宿主保存备份。 */
  beforeWrite?: BeforeCredentialWrite
  signal?: AbortSignal
}

/** 凭据搬运的结果：计数、更新后的远端凭据，以及要写回本机的文件内容。 */
export interface CredentialOutcome {
  summary: string
  edited: boolean
  counts: { added: number; replaced: number }
  /** 合并之后远端快照里的凭据；上传方向才变化。 */
  saved: SnapshotCredentials
  /** 合并之后本机凭据文件的内容；下载方向才变化。 */
  file?: string
  /** 宿主使用的文件版本：绑定路径、原文本和文件是否存在。 */
  revision: string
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
    if (!before.isFile() || before.nlink !== 1) throw new SyncError(PATH_ERROR)
    // O_NOFOLLOW 挡住 lstat 之后被换成软链的情况；inode 比对兜住不支持它的平台。
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino) throw new SyncError(PATH_ERROR)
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

function credentialRevision(filename: string, before: string | null) {
  // 密钥只在宿主的本轮进程内存在；外部看不到可以离线猜测凭据原值的普通摘要。
  return createHmac('sha256', revisionSecret).update(JSON.stringify([filename, before])).digest('hex')
}

async function localState(filename: string) {
  const bytes = await readLocal(filename)
  const { text, entries } = parseLocal(bytes)
  const before = bytes === null ? null : text
  return { before, text, entries, revision: credentialRevision(filename, before) }
}

/** 供宿主绑定预览和确认；不返回文件内容，文件不存在与存在空文件的版本不同。 */
export async function readCredentialFileRevision(filename: string): Promise<string> {
  return (await localState(resolve(filename))).revision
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

async function checkWriteLock(filename: string) {
  if (!await checkParents(filename)) throw new SyncError('本机凭据文件所在目录不存在。')
  const lock = await statIfPresent(`${filename}.lock`)
  if (lock && (!lock.isFile() || lock.nlink !== 1 || lock.size > 64 ||
      (process.platform !== 'win32' && (lock.mode & 0o077) !== 0))) throw new SyncError(LOCK_ERROR)
  return lock
}

/** 使用 DSH 本地凭据存储的锁；在等待备份写入期间也不能失去这把锁。 */
async function withCredentialWriteLock<T>(filename: string, signal: AbortSignal | undefined,
  operation: (checkLock: () => Promise<void>) => Promise<T>): Promise<T> {
  await checkWriteLock(filename)
  return withFileLock(filename, async () => {
    const acquired = await checkWriteLock(filename)
    if (!acquired) throw new SyncError(LOCK_ERROR)
    const checkLock = async () => {
      const current = await checkWriteLock(filename)
      if (!current || current.dev !== acquired.dev || current.ino !== acquired.ino) throw new SyncError(LOCK_ERROR)
    }
    return operation(checkLock)
  }, { signal, waitMs: 30_000 })
}

async function commitCredentials(filename: string, change: CredentialFileChange, signal: AbortSignal | undefined,
  checkLock: () => Promise<void>, beforeWrite: BeforeCredentialWrite | undefined) {
  const checkCurrent = async () => {
    checkSignal(signal)
    await checkLock()
    if ((await localState(filename)).before !== change.before) throw new SyncError(CONFIRMATION_ERROR)
  }
  await checkCurrent()
  if (beforeWrite) {
    try {
      // 副本防止回调改动本轮已经确认的文件内容。
      await beforeWrite({ ...change })
    } catch {
      throw new SyncError(BACKUP_ERROR)
    }
    // 不依赖所有外部编辑者都遵守凭据存储的锁：备份完成后再检查一次。
    await checkCurrent()
  }
  checkSignal(signal)
  await writeFileAtomic(filename, change.after, { mode: 0o600, dirMode: 0o700 })
  // 仍持写锁，只有完整结果确实落到本机文件之后才返回成功。
  await checkLock()
  if ((await localState(filename)).before !== change.after) throw new SyncError(SYNC_ERROR)
}

function operationError(error: unknown, signal?: AbortSignal): never {
  if (error instanceof SyncError) throw error
  checkSignal(signal)
  throw new SyncError((error as NodeJS.ErrnoException)?.code === 'FILE_LOCK_TIMEOUT'
    ? '本机凭据文件正在写入。请等写入结束后重新预览。'
    : SYNC_ERROR)
}

/** 备份原文只在宿主内传递。原来不存在的文件恢复为有效的空凭据文件。 */
export interface CredentialRestoreOptions {
  filename: string
  before: string | null
  after: string
  signal?: AbortSignal
}

export interface CredentialRestorePlan {
  edited: boolean
  changed: number
  /** 宿主内部用于确认；网页只需 edited 和 changed。 */
  revision: string
}

function parseBackupText(text: string) {
  try {
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES ||
        UTF8.decode(Buffer.from(text)) !== text) throw new Error()
    return parseCredentialsDocument(text, 'backup')
  } catch {
    throw new SyncError(RESTORE_PARSE_ERROR)
  }
}

function restoreNames(before: CredentialEntries, after: CredentialEntries) {
  const changed: string[] = []
  for (const [section, prefix] of [['refs', 'ref:'], ['records', 'record:']] as const) {
    for (const name of new Set([...before[section].keys(), ...after[section].keys()])) {
      if (!before[section].has(name) || !after[section].has(name) ||
          !isDeepStrictEqual(before[section].get(name), after[section].get(name))) changed.push(prefix + name)
    }
  }
  return changed.sort()
}

async function prepareRestore(options: CredentialRestoreOptions, filename: string, expectedRevision?: string) {
  checkSignal(options.signal)
  const target = options.before === null ? EMPTY_CREDENTIAL_FILE : options.before
  const sourceEntries = parseBackupText(options.after)
  const targetEntries = parseBackupText(target)
  const names = restoreNames(sourceEntries, targetEntries)
  const local = await localState(filename)
  if (expectedRevision !== undefined && expectedRevision !== local.revision) throw new SyncError(CONFIRMATION_ERROR)
  const alreadyRestored = local.before === options.before || local.before === target
  const plan: CredentialRestorePlan = { edited: !alreadyRestored, changed: 0, revision: local.revision }
  if (alreadyRestored) return { plan, names, target, current: local.before }
  if (local.before !== options.after) {
    throw new SyncError(CONFIRMATION_ERROR)
  }
  plan.changed = names.length
  return { plan, names, target, current: local.before }
}

/** 只计算恢复计划，不写文件或返回凭据值。names 只供宿主核对同步范围。 */
export async function planRestoreCredentials(options: CredentialRestoreOptions): Promise<CredentialRestorePlan & { names: readonly string[] }> {
  try {
    const { plan, names } = await prepareRestore(options, resolve(options.filename))
    return { ...plan, names }
  } catch (error) {
    operationError(error, options.signal)
  }
}

/** 在写锁内重新核对备份中的写后原文，拒绝覆盖同步之后的本机改动。 */
export async function restoreCredentials(options: CredentialRestoreOptions & {
  expectedRevision?: string; beforeWrite?: BeforeCredentialWrite
}): Promise<CredentialRestorePlan> {
  try {
    const filename = resolve(options.filename)
    return await withCredentialWriteLock(filename, options.signal, async checkLock => {
      const { plan, target, current } = await prepareRestore(options, filename, options.expectedRevision)
      if (plan.edited) await commitCredentials(filename, { before: current, after: target, changed: plan.changed },
        options.signal, checkLock, options.beforeWrite)
      return plan
    })
  } catch (error) {
    operationError(error, options.signal)
  }
}

/** 读出某个方向的来源端凭据：上传看本机文件，下载看远端快照里的那一份。 */
export async function readCredentialSource(options: { direction: 'push' | 'pull'; filename: string;
  saved: SnapshotCredentials; signal?: AbortSignal }) {
  const { direction, filename, saved, signal } = options
  checkSignal(signal)
  try {
    const entries = direction === 'push' ? parseLocal(await readLocal(resolve(filename))).entries : toEntries(saved)
    return { entries }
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
      async function plan() {
        checkSignal(signal)
        const { before, text, entries: stored, revision } = await localState(filename)
        if (options.expectedRevision !== undefined && options.expectedRevision !== revision) throw new SyncError(CONFIRMATION_ERROR)
        const remote = toEntries(saved)
        const source = selectEntries(direction === 'push' ? stored : remote, selection)
        const target = direction === 'push' ? remote : stored
        const { added, replaced, edits } = planMerge(source, target)
        const changed = added + replaced
        const summary = (options.describe ?? defaultDescribe)({ added, replaced })
        const merged = mergeEntries(target, edits)
        const file = direction === 'push' ? undefined : changed ? renderLocal(text, stored, edits) : text
        if (file !== undefined && Buffer.byteLength(file) > MAX_SNAPSHOT_BYTES) {
          throw new SyncError('合并后的本机凭据文件超过 256 KiB。')
        }
        const outcome: CredentialOutcome = { summary, edited: changed > 0, counts: { added, replaced }, saved: toCredentials(merged), file, revision }
        return { outcome, before, changed }
      }
      if (direction === 'pull') {
        // 写本机文件时，先拿 DSH 本地凭据存储用的那把锁，再确认内容没变。
        return await withCredentialWriteLock(filename, signal, async checkLock => {
          const { outcome, before, changed } = await plan()
          if (outcome.edited && outcome.file !== undefined && !options.dryRun) {
            await commitCredentials(filename, { before, after: outcome.file, changed }, signal, checkLock, options.beforeWrite)
          }
          return outcome
        })
      }
      return (await plan()).outcome
    } catch (error) {
      operationError(error, signal)
    } finally {
      busy.current = false
    }
  }
}
