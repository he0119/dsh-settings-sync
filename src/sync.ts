import { MissingEntryError, SyncError } from './error.ts'
import { createHmac, randomBytes } from 'node:crypto'
import { deepEqual, diffConfig, displayValue, flattenConfig, hasExpression, pathKey, setPath, splitKey } from './patch-view.ts'
import type { PatchConfig, PatchValue } from './patch-view.ts'
import { isPrefix, nodeId } from './local-only.ts'
import { decodeSnapshot, emptyCredentials, encodeSnapshot } from './snapshot.ts'
import type { SnapshotCredentials, SnapshotKey } from './snapshot.ts'
import { requireFileVersion } from './webdav.ts'
import type { RemoteSnapshot, SnapshotTransport } from './webdav.ts'
import { baselineDigest, baselineScope, decodeBaseline, EMPTY_BASELINE, encodeBaseline } from './baseline-store.ts'
import type { Baseline, BaselineEntry, BaselineStore, BaselineValue } from './baseline-store.ts'
import { createConflictPlan } from './conflict-plan.ts'
import type { ConflictChoice, ConflictDifference } from './conflict-plan.ts'
import type { BackupInput } from './backup-store.ts'
import { appendHistory, historyTarget, makeHistoryRecord } from './history.ts'
import type { HistoryDevice, HistoryRecordInput, HistoryStore } from './history.ts'

/** 本机补丁文件的读写入口：读回每条目当前 config，按条目写回合并后的 config。 */
export interface PatchAccess {
  read(): Map<string, PatchConfig>
  write(id: string, config: PatchConfig, expected?: PatchConfig): Promise<void>
}

export interface ManualSyncInput {
  direction: 'push' | 'pull'
  confirmation?: string
  scope?: 'settings' | 'credentials'
  selection?: readonly string[]
}

export interface ResolveSyncInput {
  direction: 'resolve'
  action?: 'list'
  choices?: readonly ConflictChoice[]
  confirmation?: string
}
export type SyncInput = ManualSyncInput | { direction: 'auto'; confirmation?: string } | ResolveSyncInput
export type SyncChannel = 'web' | 'auto'

export interface ManualSyncResult {
  summary: string
  changed: string[]
  applied: string[]
  confirmation?: string
  credentialCounts?: { added: number; replaced: number }
  /** 需要用户先决定同步范围的凭据名字，只在自动同步里出现。 */
  credentialsPending?: string[]
}

type AutoSyncResult = { summary: string; credentialsPending?: string[] }
type Filter = (config: PatchConfig, id: string) => PatchConfig

export interface SyncOptions {
  url: string
  username?: string
  transport: SnapshotTransport
  key: SnapshotKey
  access: PatchAccess
  /** 仅本机规则，原样参与确认值，实际过滤由 filter 完成。 */
  localOnly?: readonly string[]
  /** 去掉仅本机条目、秘密字段与 !!js 表达式。 */
  filter?: Filter
  /** 上传合并底稿只去掉强制不同步的字段，保留其他设备已经上传的仅本机键。 */
  retainRemote?: Filter
  /** 过滤规则中除 localOnly 外可能变化的部分，例如设置接口声明的秘密路径清单。须为稳定 JSON 数据。 */
  baselineFilterIdentity?: unknown
  /** 整块替换不得覆盖尚未设置的受保护子键。 */
  isProtected?: (id: string, path: readonly string[]) => boolean
  signal?: AbortSignal
  channel?: SyncChannel
  checkActive?: () => void
  backup?: (input: BackupInput) => Promise<void>
  history?: HistoryStore
  /** 凭据那一半：给了就一起进预览和确认，凭据和配置写进同一份加密快照；自动同步不传。 */
  credentials?: (input: { direction: 'push' | 'pull'; signal?: AbortSignal; dryRun: boolean; saved: SnapshotCredentials; expectedRevision?: string }) => Promise<CredentialPlan | null>
  /** 自动同步只用来提示还有凭据没处理，不出内容。 */
  pendingCredentials?: () => Promise<string[]>
}

/** 凭据那一半交回来的东西：要不要动、动完之后的快照凭据，以及给人看的一句话。 */
export interface CredentialPlan {
  summary: string
  /** 这次要不要真的动凭据。 */
  edited: boolean
  /** 远端快照里的凭据。 */
  saved: SnapshotCredentials
  revision?: string
  counts?: { added: number; replaced: number }
}

interface EntryChange {
  id: string
  path: string[]
  before: PatchValue | undefined
  after: PatchValue | undefined
}

/** 预览与结果里代表「凭据」这一项的名字。 */
const FILE_MARKER = '凭据文件'
const identity = (config: PatchConfig) => config
const MAX_AUTO_CONFLICTS = 20

function filterAll(entries: ReadonlyMap<string, PatchConfig>, filter: Filter) {
  const result = new Map<string, PatchConfig>()
  for (const [id, config] of entries) {
    const next = filter(config, id)
    // 保留远端的空条目标记；普通过滤产生的空对象不需要额外上传。
    if (Object.keys(next).length || !Object.keys(config).length) result.set(id, next)
  }
  return result
}



/** 配置与凭据各自的确认值拼成一个：任何一半变了，整体都对不上。 */
function combinedConfirmation(settings: string, credentials: string) {
  return credentials ? createHmac('sha256', settings).update(credentials).digest('hex') : settings
}

/** 凭据那一半给出的计划要不要真的动：换过内容，或者要写本机文件。 */
function credentialWorkOf(plan: { summary: string; edited?: boolean } | null) {
  return plan !== null && plan.edited === true
}


/** 没传凭据那一半时不追加任何东西。 */
function withCredentialsPart(settings: ManualSyncResult, credentials: Partial<ManualSyncResult> | null): ManualSyncResult {
  if (credentials === null) return settings
  const separator = settings.summary.endsWith('\n') ? '' : '\n'
  return {
    summary: `${settings.summary}${separator}${credentials.summary ?? ''}`,
    changed: [...settings.changed, ...credentials.changed ?? []],
    applied: [...settings.applied, ...credentials.applied ?? []],
  }
}
const withCredentials = withCredentialsPart

function changeId({ id, path }: EntryChange) {
  return nodeId([id, ...path])
}

/** 手动同步以选择的源端为准，但源端没有安装的整个条目不参与删除。 */
function planManual(destination: ReadonlyMap<string, PatchConfig>, source: ReadonlyMap<string, PatchConfig>,
  sourceEntries: ReadonlyMap<string, PatchConfig>) {
  const changes: EntryChange[] = []
  for (const id of [...sourceEntries.keys()].sort()) {
    for (const change of diffConfig(destination.get(id) ?? {}, source.get(id) ?? {})) changes.push({ id, ...change })
  }
  return changes
}

type EntryPath = Pick<EntryChange, 'id' | 'path'>

function overlaps(left: EntryPath, right: EntryPath) {
  return left.id === right.id && (isPrefix(left.path, right.path) || isPrefix(right.path, left.path))
}

/** 过滤掉的值不是删除；表达式所在的整个顶层子树也不能被当作删除。 */
function excludedPaths(raw: ReadonlyMap<string, PatchConfig>, filtered: ReadonlyMap<string, PatchConfig>): EntryPath[] {
  const excluded: EntryPath[] = []
  for (const [id, config] of raw) {
    for (const change of diffConfig(config, filtered.get(id) ?? {})) {
      if (change.after === undefined) excluded.push({ id, path: change.path })
    }
    for (const [name, value] of Object.entries(config)) {
      if (hasExpression(value)) excluded.push({ id, path: [name] })
    }
  }
  return excluded
}

/** 值类型变化可能覆盖受保护的子键；这种情况下整组相关变更都不能应用。 */
function protectedChanges(changes: readonly EntryChange[], excluded: readonly EntryPath[]) {
  const blocked = changes.filter(change => excluded.some(path => overlaps(change, path)))
  return changes.filter(change => !blocked.some(path => overlaps(change, path)))
}

function summarize(changes: readonly EntryChange[]) {
  return changes.map(change =>
    `- ${changeId(change)}（${displayValue(change.before)} → ${displayValue(change.after)}）`)
}

/** 直接改目标配置；先删后写，避免对象与标量互换时把新值删掉。 */
function applyChanges(base: ReadonlyMap<string, PatchConfig>, changes: readonly EntryChange[]) {
  const updated = new Map<string, PatchConfig>()
  for (const { id, path, after } of [...changes.filter(change => change.after === undefined),
    ...changes.filter(change => change.after !== undefined)]) {
    const config = updated.get(id) ?? base.get(id) ?? {}
    updated.set(id, setPath(config, path, after))
  }
  return updated
}

function mergeChanges(base: ReadonlyMap<string, PatchConfig>, changes: readonly EntryChange[]) {
  // 删除条目最后一个键后保留空对象，供下载端识别这是清空配置而非未安装。
  return new Map([...base, ...applyChanges(base, changes)])
}

function entryCount(changes: readonly EntryChange[]) {
  return new Set(changes.map(change => change.id)).size
}

/** 下载一轮的结果：写进去了哪些、哪些条目本机没有而跳过、真失败停在哪一条。 */
interface PullOutcome {
  applied: string[]
  skipped: string[]
  failure?: { id: string; reason?: string }
}

type Digest = (id: string, path: string, value: PatchValue | undefined) => string | null

function baselineEntry(baseline: Baseline, id: string) {
  let entry = baseline.get(id)
  if (!entry) baseline.set(id, entry = { complete: false, values: new Map() })
  return entry
}

/** 未确认的父键或子键也会阻止推断这个键之前不存在。 */
function unknownOverlap(entry: BaselineEntry, path: string) {
  const segments = splitKey(path)
  return [...entry.values].some(([other, value]) => value === false &&
    (isPrefix(segments, splitKey(other)) || isPrefix(splitKey(other), segments)))
}

function knownValue(entry: BaselineEntry, path: string): BaselineValue {
  if (unknownOverlap(entry, path)) return false
  return entry.values.has(path) ? entry.values.get(path)! : entry.complete ? null : false
}

/** 两端均存在条目才可记忆共同值或之前不存在的键；首次差异与受保护的键必须显式保留为未知。 */
function observeBaseline(baseline: Baseline, rawLocal: ReadonlyMap<string, PatchConfig>, rawRemote: ReadonlyMap<string, PatchConfig>,
  local: ReadonlyMap<string, PatchConfig>, remote: ReadonlyMap<string, PatchConfig>, excluded: readonly EntryPath[], digest: Digest) {
  for (const id of baseline.keys()) {
    // 远端完全没有该条目不是清空配置；以后重新出现应该当作首次比较。
    if (!rawRemote.has(id)) baseline.delete(id)
  }
  for (const id of rawLocal.keys()) {
    if (!rawRemote.has(id)) continue
    const entry = baselineEntry(baseline, id)
    const left = flattenConfig(local.get(id) ?? {})
    const right = flattenConfig(remote.get(id) ?? {})
    for (const other of excluded) if (other.id === id) entry.values.set(pathKey(other.path), false)
    const paths = [...new Set([...left.keys(), ...right.keys(), ...entry.values.keys()])]
    const different = paths.filter(path => !deepEqual(left.get(path), right.get(path)))
    for (const path of paths) {
      const segments = splitKey(path)
      if (excluded.some(other => overlaps({ id, path: segments }, other))) {
        entry.values.set(path, false)
      } else if (deepEqual(left.get(path), right.get(path))) {
        // 未知父键不因其本身不再是叶子而变成已知：底下仍可能有未确认的配置。
        if (left.get(path) === undefined && entry.values.get(path) === false &&
          different.some(other => overlaps({ id, path: segments }, { id, path: splitKey(other) }))) continue
        entry.values.set(path, digest(id, path, left.get(path)))
      }
    }
    for (const path of different) {
      if (!entry.values.has(path)) entry.values.set(path, knownValue(entry, path))
    }
    entry.complete = true
  }
}

export function createSync(access: PatchAccess, shared?: { current: boolean }, baselineStore?: BaselineStore) {
  const confirmationSecret = randomBytes(32)
  const busy = shared ?? { current: false }
  let memory: string | null = null
  const store: BaselineStore = baselineStore ?? { read: async () => memory, write: async value => { memory = value } }
  async function save(document: string) {
    try { await store.write(document) } catch {
      throw new SyncError('保存自动同步基准失败，本轮已停止。已经写入的配置保持原状；请检查本机状态目录和文件权限。')
    }
  }
  /** 恢复配置前由调用方在同一把同步锁内清除基准，失败时不得继续恢复。 */
  async function invalidateBaseline() { await save(EMPTY_BASELINE) }

  async function applyPull(changes: readonly EntryChange[], rawLocal: ReadonlyMap<string, PatchConfig>,
    onApplied: (id: string, next: PatchConfig, changes: readonly EntryChange[]) => Promise<void>,
    beforeWrite: (updated: ReadonlyMap<string, PatchConfig>, changes: readonly EntryChange[]) => Promise<void>,
    signal?: AbortSignal, checkActive?: () => void): Promise<PullOutcome> {
    const applied: string[] = []
    const skipped: string[] = []
    const updated = applyChanges(rawLocal, changes)
    try { await beforeWrite(updated, changes) } catch (error) {
      return { applied, skipped, failure: { id: '本机备份', reason: error instanceof SyncError ? error.message : undefined } }
    }
    for (const [id, next] of [...updated].sort(([left], [right]) => left < right ? -1 : 1)) {
      signal?.throwIfAborted()
      checkActive?.()
      try {
        const expected = rawLocal.get(id)
        if (expected !== undefined && !deepEqual(access.read().get(id), expected)) throw new SyncError('本机配置已变化。请重新预览。')
        checkActive?.()
        signal?.throwIfAborted()
        await access.write(id, next, rawLocal.get(id))
      } catch (error) {
        // 本机没有这个条目（目标设备没装对应插件）：跳过它，后面的条目照常写。
        if (error instanceof MissingEntryError) {
          skipped.push(id)
          continue
        }
        return { applied, skipped, failure: { id, reason: error instanceof SyncError ? error.message : undefined } }
      }
      for (const change of changes) {
        if (change.id !== id) continue
        applied.push(changeId(change))
      }
      try { await onApplied(id, next, changes.filter(change => change.id === id)) } catch (error) {
        return { applied, skipped, failure: { id, reason: error instanceof SyncError ? error.message : '保存同步基准失败。' } }
      }
    }
    return { applied, skipped }
  }

  async function autoSync(rawLocal: ReadonlyMap<string, PatchConfig>,
    local: ReadonlyMap<string, PatchConfig>, remote: ReadonlyMap<string, PatchConfig>,
    retained: ReadonlyMap<string, PatchConfig>, excluded: readonly EntryPath[],
    commitRemote: (next: Map<string, PatchConfig>, changes: readonly EntryChange[], credentials: SnapshotCredentials) => Promise<void>,
    baseline: Baseline, digest: Digest, rawRemote: ReadonlyMap<string, PatchConfig>,
    prepare: (changes: readonly EntryChange[]) => Promise<void>,
    onPull: (id: string, next: PatchConfig, changes: readonly EntryChange[]) => Promise<void>, onPush: (next: Map<string, PatchConfig>) => Promise<void>,
    beforeLocal: (updated: ReadonlyMap<string, PatchConfig>, changes: readonly EntryChange[]) => Promise<void>,
    signal?: AbortSignal, checkActive?: () => void, credentials: SnapshotCredentials = emptyCredentials()): Promise<AutoSyncResult> {
    let push: EntryChange[] = []
    let pull: EntryChange[] = []
    const conflicts: string[] = []
    const conflictPaths: EntryPath[] = []
    const blockedPaths = [...excluded]
    let skippedText = ''
    let appliedPull = 0
    for (const id of new Set([...local.keys(), ...remote.keys(), ...baseline.keys()])) {
      const left = flattenConfig(local.get(id) ?? {})
      const right = flattenConfig(remote.get(id) ?? {})
      const entry = baseline.get(id) ?? { complete: false, values: new Map<string, BaselineValue>() }
      for (const path of new Set([...left.keys(), ...right.keys(), ...entry.values.keys()])) {
        const localValue = left.get(path)
        const remoteValue = right.get(path)
        const segments = splitKey(path)
        if (excluded.some(other => overlaps({ id, path: segments }, other))) {
          if (!deepEqual(localValue, remoteValue)) blockedPaths.push({ id, path: segments })
          continue
        }
        if (deepEqual(localValue, remoteValue)) continue
        const known = knownValue(entry, path)
        const both = rawLocal.has(id) && rawRemote.has(id)
        if (both && known !== false && digest(id, path, remoteValue) === known) push.push({ id, path: segments, before: remoteValue, after: localValue })
        else if (both && known !== false && digest(id, path, localValue) === known) pull.push({ id, path: segments, before: localValue, after: remoteValue })
        else {
          conflicts.push(nodeId([id, ...segments]))
          conflictPaths.push({ id, path: segments })
        }
      }
    }
    // 两边分别改了相互重叠的父子路径时，不能互相覆盖并交换成彼此原来的值。
    for (const up of push) for (const down of pull) {
      if (!overlaps(up, down)) continue
      conflictPaths.push(up, down)
      conflicts.push(changeId(up), changeId(down))
    }
    // 对象换成标量时，不能顺带覆盖另一边还需要人工确认的子键。
    const eligible = new Set(protectedChanges([...push, ...pull], [...blockedPaths, ...conflictPaths]))
    push = push.filter(change => eligible.has(change))
    pull = pull.filter(change => eligible.has(change))
    await prepare([...push, ...pull])
    if (pull.length) {
      const { applied, skipped, failure } = await applyPull(pull, rawLocal, onPull, beforeLocal, signal, checkActive)
      appliedPull = applied.length
      if (failure) {
        throw new SyncError(`自动下载在「${failure.id}」处中断。${failure.reason ?? '请检查本机配置。'}`)
      }
      if (skipped.length) {
        skippedText = `跳过 ${skipped.length} 个本机没有的条目：${skipped.slice(0, 5).join('、')}${skipped.length > 5 ? ' 等' : ''}。`
      }
    }
    if (push.length) {
      signal?.throwIfAborted()
      checkActive?.()
      const merged = mergeChanges(retained, push)
      // 自动同步只搬配置，快照里的凭据原样带过去。
      await commitRemote(merged, push, credentials)
      await onPush(merged)
    }
    const uniqueConflicts = [...new Set(conflicts)]
    const notes = uniqueConflicts.length ? `需要手动确认：${uniqueConflicts.slice(0, MAX_AUTO_CONFLICTS).join('、')}${uniqueConflicts.length > MAX_AUTO_CONFLICTS ? ' 等' : ''}。` : ''
    return { summary: `自动同步上传 ${push.length} 项，下载 ${appliedPull} 项。${skippedText}${notes}` }
  }

  function sync(options: SyncOptions & ManualSyncInput): Promise<ManualSyncResult>
  function sync(options: SyncOptions & { direction: 'auto' }): Promise<AutoSyncResult>
  function sync(options: SyncOptions & ResolveSyncInput): Promise<ManualSyncResult | { differences: ConflictDifference[] }>
  function sync(options: SyncOptions & SyncInput): Promise<ManualSyncResult | AutoSyncResult | { differences: ConflictDifference[] }>
  async function sync(options: SyncOptions & SyncInput): Promise<ManualSyncResult | AutoSyncResult | { differences: ConflictDifference[] }> {
    const { direction, confirmation, url, username, transport, key, localOnly = [], filter = identity, retainRemote = filter,
      baselineFilterIdentity, signal, channel = 'web', checkActive, credentials, pendingCredentials } = options
    if (!['push', 'pull', 'auto', 'resolve'].includes(direction)) throw new SyncError('请选择上传、下载或逐项同步。')
    if (busy.current) throw new SyncError('上一轮同步还在运行。请等它结束后重新预览。')
    busy.current = true
    const completed: Array<EntryChange & { direction: 'push' | 'pull' }> = []
    let attemptedChanges = 0
    let credentialAttempted = false
    let credentialApplied = false
    let appliedCounts: HistoryRecordInput['credentials']
    let started = direction === 'auto'
    let deviceRequest: Promise<HistoryDevice | undefined> | undefined
    const historyWarnings = new Set<string>()
    const history = options.history
    const historyScope = historyTarget(url, username, key)
    function historyWarn(message: string | undefined) { if (message) historyWarnings.add(message) }
    async function device() {
      if (!history) return undefined
      return deviceRequest ??= history.device().then(result => { historyWarn(result.warning); return result.device }, () => {
        historyWarn('本机设备标识不可用，同步历史未保存。'); return undefined
      })
    }
    async function finish<T extends { summary: string }>(result: T, failed = false): Promise<T> {
      if (history && started && (attemptedChanges || credentialAttempted || failed)) {
        try {
          const source = await device()
          if (source) {
            const success = !failed && completed.length === attemptedChanges && (!credentialAttempted || credentialApplied)
            const record = makeHistoryRecord(source, { direction, channel,
              result: success ? 'success' : completed.length || credentialApplied ? 'partial' : 'failed',
              changes: completed, attemptedChanges, credentials: appliedCounts })
            historyWarn((await history.append(historyScope, record)).warning)
          }
        } catch { historyWarn('本机同步历史未保存；已写入的配置和凭据不受影响。') }
      }
      return historyWarnings.size ? { ...result, summary: [result.summary, ...historyWarnings].join('\n') } : result
    }
    try {
      checkActive?.()
      const rawLocal = access.read()
      const local = filterAll(rawLocal, filter)
      const remote = await transport.read()
      signal?.throwIfAborted()
      const decoded = remote ? decodeSnapshot(remote.bytes, key) : undefined
      historyWarn(decoded?.historyWarning)
      const rawRemote = decoded?.entries ?? new Map<string, PatchConfig>()
      const saved = filterAll(rawRemote, filter)
      const retained = filterAll(rawRemote, retainRemote)
      const savedCredentials = decoded?.credentials ?? emptyCredentials()
      const excluded = [...excludedPaths(rawLocal, local), ...excludedPaths(rawRemote, saved)]
      const conflictPlan = direction === 'resolve' ? createConflictPlan({ local, remote: saved, rawLocal, rawRemote,
        protectedPaths: excluded, isProtected: options.isProtected }) : undefined
      if (direction === 'resolve' && options.action === 'list') return { differences: conflictPlan!.differences }
      const scope = baselineScope(key, url, username, localOnly, baselineFilterIdentity)
      let document: string | null
      try { document = await store.read() } catch {
        throw new SyncError('读取自动同步基准失败。本轮未同步，请检查本机状态目录和文件权限。')
      }
      const { baseline, invalid } = decodeBaseline(document, key, scope)
      const warning = invalid ? '本机自动同步基准已损坏或格式过旧，未确认的差异需要手动确认。' : ''
      const digest: Digest = (id, path, value) => baselineDigest(key, scope, id, path, value)
      async function persist(next = encodeBaseline(baseline, key, scope)) {
        if (document === next) return
        await save(next)
        document = next
      }
      // 快照消失后可能由另一台设备重新创建，旧基准不能用来判定新快照中的缺失是删除。
      if (!remote) {
        baseline.clear()
        if (document !== null) await persist(EMPTY_BASELINE)
      }
      // 在写入配置前将本轮计划改动的键记为未知；崩溃或保存新基准失败，重启也不会借旧值做推断。
      const prepare = async (changes: readonly EntryChange[]) => {
        attemptedChanges = changes.length
        signal?.throwIfAborted()
        checkActive?.()
        for (const { id, path } of changes) baselineEntry(baseline, id).values.set(pathKey(path), false)
        await persist()
      }
      let currentLocal = new Map(rawLocal)
      let currentRemote = rawRemote
      const observe = () => {
        const left = filterAll(currentLocal, filter)
        const right = filterAll(currentRemote, filter)
        observeBaseline(baseline, currentLocal, currentRemote, left, right,
          [...excludedPaths(currentLocal, left), ...excludedPaths(currentRemote, right)], digest)
      }
      const onPull = async (id: string, next: PatchConfig, changes: readonly EntryChange[]) => {
        completed.push(...changes.map(change => ({ ...change, direction: 'pull' as const })))
        currentLocal.set(id, next)
        observe()
        await persist()
      }
      const onPush = async (next: Map<string, PatchConfig>) => {
        currentRemote = next
        observe()
        await persist()
      }
      const beforeLocal = async (updated: ReadonlyMap<string, PatchConfig>, changes: readonly EntryChange[]) => {
        const latest = access.read()
        const entries = [...updated].flatMap(([id, next]) => {
          const before = rawLocal.get(id)
          if (before === undefined) return [] // 未安装的条目由 access.write 报告跳过。
          if (!deepEqual(latest.get(id), before)) throw new SyncError('本机配置已变化。请重新预览。')
          return [{ id, before: filter(before, id), after: filter(next, id) }]
        })
        if (entries.length) await options.backup?.({ direction, target: 'local-config',
          changed: changes.filter(change => rawLocal.has(change.id)).length, entries })
      }
      const commitRemote = async (next: Map<string, PatchConfig>, changes: readonly EntryChange[], saved: SnapshotCredentials,
        credentialCount = 0, counts?: HistoryRecordInput['credentials']) => {
        const before = remote?.bytes ?? null
        requireFileVersion(remote)
        const source = await device()
        const remoteChanges = changes.map(change => ({ ...change, direction: 'push' as const }))
        const remoteHistory = source ? appendHistory(decoded?.history ?? [], makeHistoryRecord(source, {
          direction: 'push', channel, result: 'success', changes: remoteChanges, credentials: counts, attemptedChanges: changes.length,
        })) : decoded?.history
        const bytes = encodeSnapshot({ entries: next, credentials: saved, history: remoteHistory }, key, historyWarn)
        await options.backup?.({ direction, target: 'remote', changed: changes.length + credentialCount,
          before, after: bytes })
        signal?.throwIfAborted()
        checkActive?.()
        const latest = access.read()
        if (changes.some(change => !deepEqual(latest.get(change.id), currentLocal.get(change.id)))) {
          throw new SyncError('本机配置已变化。请重新预览。')
        }
        await transport.write(bytes, remote)
        completed.push(...remoteChanges)
        if (credentialCount) { credentialApplied = true; appliedCounts = counts }
      }
      if (direction === 'resolve') {
        const { push, pull } = conflictPlan!.resolve(options.choices)
        const changes = [...pull, ...push]
        const names = changes.map(changeId)
        const token = createHmac('sha256', confirmationSecret)
          .update(JSON.stringify([channel, direction, scope, [...rawLocal].sort(), [...local].sort(), push, pull, remote?.etag ?? null]))
          .update(remote?.bytes ?? Buffer.alloc(0)).digest('hex')
        if (!confirmation) {
          const lines = [`将上传 ${push.length} 项、下载 ${pull.length} 项配置；未选择的差异保持原状。`,
            ...push.length ? ['上传：', ...summarize(push)] : [], ...pull.length ? ['下载：', ...summarize(pull)] : [],
            warning, '请确认后再应用。']
          return { summary: lines.filter(Boolean).join('\n'), changed: names, applied: [], confirmation: token }
        }
        if (confirmation !== token) throw new SyncError('本机配置或远端文件已变化。请重新读取差异并预览。')
        started = true
        if (push.length) requireFileVersion(remote)
        checkActive?.()
        observe()
        await prepare(changes)
        const applied: string[] = []
        if (pull.length) {
          const outcome = await applyPull(pull, rawLocal, onPull, beforeLocal, signal, checkActive)
          applied.push(...outcome.applied)
          if (outcome.failure || outcome.skipped.length) {
            if (!push.length && applied.length === names.length && outcome.failure) {
              return await finish({ changed: names, applied, summary: `已下载 ${applied.length} 项配置。${outcome.failure.reason ?? '保存同步基准失败。'}${warning}` })
            }
            return await finish({ changed: names, applied, summary: `逐项同步下载未完成，未执行上传。已应用 ${applied.length} 项。${outcome.failure?.reason ?? '请重新读取差异。'}${warning}` }, true)
          }
        }
        if (push.length) {
          try {
            signal?.throwIfAborted()
            checkActive?.()
            const merged = mergeChanges(retained, push)
            await commitRemote(merged, push, savedCredentials)
            applied.push(...push.map(changeId))
            try { await onPush(merged) } catch (error) {
              return await finish({ changed: names, applied, summary: `已上传 ${push.length} 项、下载 ${pull.length} 项配置。${error instanceof SyncError ? error.message : '保存同步基准失败。'}${warning}` })
            }
          } catch (error) {
            return await finish({ changed: names, applied, summary: `逐项同步上传未完成。已确认应用 ${applied.length} 项。${error instanceof SyncError ? error.message : '请重新读取差异。'}${warning}` }, true)
          }
        }
        return await finish({ changed: names, applied, summary: `已上传 ${push.length} 项、下载 ${pull.length} 项配置。${warning}` })
      }
      if (direction === 'auto') {
        if (!remote) return { summary: warning + '远端还没有配置快照。请先在一台设备上传。', changed: [], applied: [] }
        observe()
        const result = await autoSync(rawLocal, local, saved, retained, excluded, commitRemote,
          baseline, digest, rawRemote, prepare, onPull, onPush, beforeLocal, signal, checkActive, savedCredentials)
        const pending = pendingCredentials === undefined ? [] : await pendingCredentials()
        const note = pending.length
          ? `另有 ${pending.length} 项凭据有变化，凭据只随手动同步搬运，请在同步范围里处理。`
          : ''
        return await finish({ summary: result.summary + warning + note, ...pending.length ? { credentialsPending: pending } : {} })
      }
      const changes = protectedChanges(direction === 'push' ? planManual(saved, local, rawLocal) : planManual(local, saved, rawRemote), excluded)
      const names = changes.map(changeId)
      const kept = direction === 'pull' ? [...local].filter(([id, value]) => !rawRemote.has(id) && Object.keys(value).length).map(([id]) => id) : []
      const keptText = kept.length ? `本机有 ${kept.length} 个条目不在远端快照里，保持本机配置：${kept.slice(0, 5).join('、')}${kept.length > 5 ? ' 等' : ''}。` : ''
      const token = createHmac('sha256', confirmationSecret)
        .update(JSON.stringify([channel, direction, scope, url, username, localOnly,
          [...rawLocal].sort(), [...local].sort(), changes, remote?.etag ?? null]))
        .update(remote?.bytes ?? Buffer.alloc(0))
        .digest('hex')
      // 先在 dryRun 里算一遍凭据计划：它只读不写，写文件等到确认之后。
      const credentialPlan = credentials === undefined
        ? null
        : await credentials({ direction, signal, dryRun: true, saved: savedCredentials })
      const credentialMark = credentialPlan ? [FILE_MARKER] : []
      const credentialText = credentialWorkOf(credentialPlan) ? [credentialPlan!.summary] : []
      const credentialWork = credentialWorkOf(credentialPlan)
      const credentialConfirmation = credentialWork ? JSON.stringify([credentialText, credentialPlan?.revision ?? null]) : ''
      if (!changes.length && !credentialWork) {
        // 没有写入计划就不发确认值，网页直接展示结果。曾有改动的旧确认值也不能继续使用。
        if (confirmation) throw new SyncError('本机配置、凭据或远端文件已变化。请重新预览。')
        // 无配置、凭据写入，但可以记录两端已经相同的键，供下次自动检查使用。
        if (remote) { observe(); await prepare([]) }
        return { summary: ['没有需要同步的内容。', keptText, warning, ...historyWarnings].filter(Boolean).join('\n'), changed: [], applied: [] }
      }
      if (!confirmation) {
        const action = direction === 'push' ? '上传到远端' : '从远端写到本机'
        const removed = changes.filter(change => change.after === undefined).length
        const configLine = changes.length
          ? `将${action} ${changes.length} 项配置，涉及 ${entryCount(changes)} 个条目。${removed ? `其中 ${removed} 项将被删除。` : ''}`
          : '没有需要同步的配置。'
        const parts = [configLine, ...changes.length ? summarize(changes) : [], keptText, warning, ...historyWarnings,
          ...credentialWork ? credentialText : []]
        parts.push('请确认后再应用。')
        return {
          summary: parts.filter(Boolean).join('\n'),
          changed: [...names, ...credentialWork ? credentialMark : []],
          applied: [],
          confirmation: combinedConfirmation(token, credentialConfirmation),
        }
      }
      const expected = combinedConfirmation(token, credentialConfirmation)
      if (confirmation !== expected) throw new SyncError('本机配置、凭据或远端文件已变化。请重新预览。')
      started = true
      credentialAttempted = credentialWork
      checkActive?.()
      observe()
      await prepare(changes)
      signal?.throwIfAborted()
      checkActive?.()
      // 确认之后才真的动手：下载方向在这里写本机凭据文件，上传方向下面统一写快照。
      const appliedPlan = credentials === undefined || !credentialWork ? null : await credentials({ direction, signal, dryRun: false,
        saved: savedCredentials, expectedRevision: credentialPlan?.revision })
      if (credentialWork && !appliedPlan?.edited) throw new SyncError('本机凭据已变化。请重新预览。')
      if (direction === 'pull' && appliedPlan?.edited) { credentialApplied = true; appliedCounts = appliedPlan.counts }
      if (direction === 'push') {
        requireFileVersion(remote)
        const merged = mergeChanges(retained, changes)
        // 上传时只要配置或凭据有一边要动，就重写整份快照。
        if (changes.length || credentialWorkOf(appliedPlan)) {
          signal?.throwIfAborted()
          checkActive?.()
          await commitRemote(merged, changes, appliedPlan?.saved ?? savedCredentials,
            appliedPlan?.counts ? appliedPlan.counts.added + appliedPlan.counts.replaced : Number(credentialWork), appliedPlan?.counts)
          try { await onPush(merged) } catch (error) {
            return await finish(withCredentials({ summary: `已上传 ${names.length} 项配置。${error instanceof SyncError ? error.message : '保存同步基准失败。'}`,
              changed: names, applied: names }, credentialWork ? { summary: credentialText.join('\n'), changed: credentialMark, applied: credentialMark } : null))
          }
        }
        return await finish(withCredentials({
          summary: (changes.length ? `已上传 ${names.length} 项配置。` : '没有需要同步的配置。') + warning,
          changed: names, applied: names,
        }, credentialWork ? { summary: credentialText.join('\n'), changed: credentialMark, applied: credentialMark } : null))
      }
      const credentialPart = credentialWork
        ? { summary: credentialText.join('\n'), changed: credentialMark, applied: credentialMark }
        : null
      if (changes.length) {
        const { applied, skipped, failure } = await applyPull(changes, rawLocal, onPull, beforeLocal, signal, checkActive)
        const skippedIds = new Set(skipped)
        attemptedChanges -= changes.filter(change => skippedIds.has(change.id)).length
        const skippedText = skipped.length
          ? `本机没有 ${skipped.length} 个条目，已跳过：${skipped.slice(0, 5).join('、')}${skipped.length > 5 ? ' 等' : ''}。`
          : ''
        if (failure) {
          const reason = failure.reason ?? 'DSH 拒绝了这个条目的写入。请检查插件版本与配置覆盖。'
          const done = applied.length ? `已保存：${applied.join('、')}。` : '尚未保存任何配置。'
          const credentialDone = credentialWork ? '凭据已经写入本机文件。' : ''
          return await finish(withCredentials({ summary: `同步停在「${failure.id}」。${reason}${skippedText}${done}${credentialDone}${warning}`, changed: names, applied },
            credentialPart), completed.length !== attemptedChanges || (credentialAttempted && !credentialApplied))
        }
        // 跳过的条目这次本来就不写，不算进「要应用的配置」，页面按成功显示。
        return await finish(withCredentials({
          summary: `已应用 ${applied.length} 项配置。${skippedText}${keptText}${warning}`,
          changed: changes.filter(change => !skippedIds.has(change.id)).map(changeId),
          applied,
        }, credentialPart))
      }
      return await finish(withCredentials({ summary: '没有需要同步的配置。' + warning, changed: [], applied: [] }, credentialPart))
    } catch (error) {
      const tracked = await finish({ summary: error instanceof SyncError ? error.message : '同步未完成，请重新预览。' }, true)
      if (error instanceof SyncError || historyWarnings.size) throw new SyncError(tracked.summary)
      throw error
    } finally {
      busy.current = false
    }
  }

  return Object.assign(sync, { invalidateBaseline })
}
