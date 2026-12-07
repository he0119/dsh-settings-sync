import { MissingEntryError, SyncError } from './error.ts'
import { createHmac, randomBytes } from 'node:crypto'
import { deepEqual, diffConfig, displayValue, flattenConfig, hasExpression, pathKey, setPath, splitKey } from './patch-view.ts'
import type { PatchConfig, PatchValue } from './patch-view.ts'
import { isPrefix, nodeId } from './local-only.ts'
import { decodeSnapshot, emptyCredentials, encodeSnapshot } from './snapshot.ts'
import type { SnapshotCredentials, SnapshotKey } from './snapshot.ts'
import { requireFileVersion } from './webdav.ts'
import type { RemoteSnapshot, SnapshotTransport } from './webdav.ts'

/** 本机补丁文件的读写入口：读回每条目当前 config，按条目写回合并后的 config。 */
export interface PatchAccess {
  read(): Map<string, PatchConfig>
  write(id: string, config: PatchConfig): Promise<void>
}

export interface ManualSyncInput {
  direction: 'push' | 'pull'
  confirmation?: string
  scope?: 'settings' | 'credentials'
  selection?: readonly string[]
}

export type SyncInput = ManualSyncInput | { direction: 'auto'; confirmation?: string }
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
type Baseline = Map<string, Map<string, PatchValue | undefined>>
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
  signal?: AbortSignal
  channel?: SyncChannel
  checkActive?: () => void
  /** 凭据那一半：给了就一起进预览和确认，凭据和配置写进同一份加密快照；自动同步不传。 */
  credentials?: (input: { direction: 'push' | 'pull'; signal?: AbortSignal; dryRun: boolean }) => Promise<CredentialPlan | null>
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

export function createSync(access: PatchAccess, shared?: { current: boolean }) {
  const confirmationSecret = randomBytes(32)
  const busy = shared ?? { current: false }
  let target: string | undefined
  const baseline: Baseline = new Map()

  async function applyPull(changes: readonly EntryChange[], rawLocal: ReadonlyMap<string, PatchConfig>,
    signal?: AbortSignal, checkActive?: () => void): Promise<PullOutcome> {
    const applied: string[] = []
    const skipped: string[] = []
    const updated = applyChanges(rawLocal, changes)
    for (const [id, next] of [...updated].sort(([left], [right]) => left < right ? -1 : 1)) {
      signal?.throwIfAborted()
      checkActive?.()
      try {
        await access.write(id, next)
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
        remember(change)
      }
    }
    return { applied, skipped }
  }

  function knownValues(id: string) {
    let values = baseline.get(id)
    if (!values) baseline.set(id, values = new Map())
    return values
  }

  function remember(change: EntryChange) {
    knownValues(change.id).set(pathKey(change.path), change.after)
  }

  async function autoSync(rawLocal: ReadonlyMap<string, PatchConfig>,
    local: ReadonlyMap<string, PatchConfig>, remote: ReadonlyMap<string, PatchConfig>,
    retained: ReadonlyMap<string, PatchConfig>, excluded: readonly EntryPath[],
    transport: SnapshotTransport, snapshot: RemoteSnapshot | null, key: SnapshotKey,
    signal?: AbortSignal, checkActive?: () => void, credentials: SnapshotCredentials = emptyCredentials()): Promise<AutoSyncResult> {
    let push: EntryChange[] = []
    let pull: EntryChange[] = []
    const conflicts: string[] = []
    const conflictPaths: EntryPath[] = []
    const blockedPaths = [...excluded]
    let skippedText = ''
    for (const id of new Set([...local.keys(), ...remote.keys(), ...baseline.keys()])) {
      const left = flattenConfig(local.get(id) ?? {})
      const right = flattenConfig(remote.get(id) ?? {})
      const values = knownValues(id)
      for (const path of new Set([...left.keys(), ...right.keys(), ...values.keys()])) {
        const localValue = left.get(path)
        const remoteValue = right.get(path)
        const segments = splitKey(path)
        if (excluded.some(other => overlaps({ id, path: segments }, other))) {
          values.delete(path)
          if (!deepEqual(localValue, remoteValue)) blockedPaths.push({ id, path: segments })
          continue
        }
        const known = values.get(path)
        if (deepEqual(localValue, remoteValue)) {
          values.set(path, localValue)
          continue
        }
        if (values.has(path) && deepEqual(remoteValue, known) && rawLocal.has(id)) push.push({ id, path: segments, before: remoteValue, after: localValue })
        else if (values.has(path) && deepEqual(localValue, known)) pull.push({ id, path: segments, before: localValue, after: remoteValue })
        else {
          conflicts.push(nodeId([id, ...segments]))
          conflictPaths.push({ id, path: segments })
        }
      }
    }
    // 对象换成标量时，不能顺带覆盖另一边还需要人工确认的子键。
    const eligible = new Set(protectedChanges([...push, ...pull], [...blockedPaths, ...conflictPaths]))
    push = push.filter(change => eligible.has(change))
    pull = pull.filter(change => eligible.has(change))
    if (pull.length) {
      const { skipped, failure } = await applyPull(pull, rawLocal, signal, checkActive)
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
      await transport.write(encodeSnapshot({ entries: merged, credentials }, key), snapshot)
      for (const change of push) remember(change)
    }
    const notes = conflicts.length ? `需要手动确认：${conflicts.slice(0, MAX_AUTO_CONFLICTS).join('、')}${conflicts.length > MAX_AUTO_CONFLICTS ? ' 等' : ''}。` : ''
    return { summary: `自动同步上传 ${push.length} 项，下载 ${pull.length} 项。${skippedText}${notes}` }
  }

  function sync(options: SyncOptions & ManualSyncInput): Promise<ManualSyncResult>
  function sync(options: SyncOptions & SyncInput): Promise<ManualSyncResult | AutoSyncResult>
  async function sync(options: SyncOptions & SyncInput): Promise<ManualSyncResult | AutoSyncResult> {
    const { direction, confirmation, url, username, transport, key, localOnly = [], filter = identity, retainRemote = filter,
      signal, channel = 'web', checkActive, credentials, pendingCredentials } = options
    if (!['push', 'pull', 'auto'].includes(direction)) throw new SyncError('请选择上传或下载。')
    if (busy.current) throw new SyncError('上一轮同步还在运行。请等它结束后重新预览。')
    busy.current = true
    try {
      checkActive?.()
      const rawLocal = access.read()
      const local = filterAll(rawLocal, filter)
      const remote = await transport.read()
      signal?.throwIfAborted()
      const decoded = remote ? decodeSnapshot(remote.bytes, key) : undefined
      const rawRemote = decoded?.entries ?? new Map<string, PatchConfig>()
      const saved = filterAll(rawRemote, filter)
      const retained = filterAll(rawRemote, retainRemote)
      const savedCredentials = decoded?.credentials ?? emptyCredentials()
      const excluded = [...excludedPaths(rawLocal, local), ...excludedPaths(rawRemote, saved)]
      const scope = createHmac('sha256', confirmationSecret)
        .update(JSON.stringify([url, username, localOnly])).update(key).digest('hex')
      if (scope !== target) {
        target = scope
        baseline.clear()
      }
      // 快照消失后可能由另一台设备重新创建，旧基准不能用来判定新快照中的缺失是删除。
      if (!remote) baseline.clear()
      if (direction === 'auto') {
        if (!remote) return { summary: '远端还没有配置快照。请先在一台设备上传。', changed: [], applied: [] }
        const result = await autoSync(rawLocal, local, saved, retained, excluded, transport, remote, key, signal, checkActive, savedCredentials)
        const pending = pendingCredentials === undefined ? [] : await pendingCredentials()
        const note = pending.length
          ? `另有 ${pending.length} 项凭据有变化，凭据只随手动同步搬运，请在同步范围里处理。`
          : ''
        return { summary: result.summary + note, ...pending.length ? { credentialsPending: pending } : {} }
      }
      const changes = protectedChanges(direction === 'push' ? planManual(saved, local, rawLocal) : planManual(local, saved, rawRemote), excluded)
      const names = changes.map(changeId)
      const kept = direction === 'pull' ? [...local].filter(([id, value]) => !rawRemote.has(id) && Object.keys(value).length).map(([id]) => id) : []
      const keptText = kept.length ? `本机有 ${kept.length} 个条目不在远端快照里，保持本机配置：${kept.slice(0, 5).join('、')}${kept.length > 5 ? ' 等' : ''}。` : ''
      const token = createHmac('sha256', confirmationSecret)
        .update(JSON.stringify([channel, direction, url, username, localOnly,
          [...rawLocal].sort(), [...local].sort(), changes, remote?.etag ?? null]))
        .update(remote?.bytes ?? Buffer.alloc(0))
        .digest('hex')
      // 先在 dryRun 里算一遍凭据计划：它只读不写，写文件等到确认之后。
      const credentialPlan = credentials === undefined
        ? null
        : await credentials({ direction, signal, dryRun: true })
      const credentialMark = credentialPlan ? [FILE_MARKER] : []
      const credentialText = credentialWorkOf(credentialPlan) ? [credentialPlan!.summary] : []
      const credentialWork = credentialWorkOf(credentialPlan)
      if (!changes.length && !credentialWork) {
        // 没有写入计划就不发确认值，网页直接展示结果。曾有改动的旧确认值也不能继续使用。
        if (confirmation) throw new SyncError('本机配置、凭据或远端文件已变化。请重新预览。')
        return { summary: ['没有需要同步的内容。', keptText].filter(Boolean).join('\n'), changed: [], applied: [] }
      }
      if (!confirmation) {
        const action = direction === 'push' ? '上传到远端' : '从远端写到本机'
        const removed = changes.filter(change => change.after === undefined).length
        const configLine = changes.length
          ? `将${action} ${changes.length} 项配置，涉及 ${entryCount(changes)} 个条目。${removed ? `其中 ${removed} 项将被删除。` : ''}`
          : '没有需要同步的配置。'
        const parts = [configLine, ...changes.length ? summarize(changes) : [], keptText,
          ...credentialWork ? credentialText : []]
        parts.push('请确认后再应用。')
        return {
          summary: parts.filter(Boolean).join('\n'),
          changed: [...names, ...credentialWork ? credentialMark : []],
          applied: [],
          confirmation: combinedConfirmation(token, credentialWork ? credentialText.join('\n') : ''),
        }
      }
      const expected = combinedConfirmation(token, credentialWork ? credentialText.join('\n') : '')
      if (confirmation !== expected) throw new SyncError('本机配置、凭据或远端文件已变化。请重新预览。')
      checkActive?.()
      // 确认之后才真的动手：下载方向在这里写本机凭据文件，上传方向下面统一写快照。
      const appliedPlan = credentials === undefined ? null : await credentials({ direction, signal, dryRun: false })
      if (direction === 'push') {
        requireFileVersion(remote)
        const merged = mergeChanges(retained, changes)
        // 上传时只要配置或凭据有一边要动，就重写整份快照。
        if (changes.length || credentialWorkOf(appliedPlan)) {
          signal?.throwIfAborted()
          await transport.write(encodeSnapshot({ entries: merged, credentials: appliedPlan?.saved ?? savedCredentials }, key), remote)
        }
        for (const change of changes) remember(change)
        return withCredentials({
          summary: changes.length ? `已上传 ${names.length} 项配置。` : '没有需要同步的配置。',
          changed: names, applied: names,
        }, credentialWork ? { summary: credentialText.join('\n'), changed: credentialMark, applied: credentialMark } : null)
      }
      const credentialPart = credentialWork
        ? { summary: credentialText.join('\n'), changed: credentialMark, applied: credentialMark }
        : null
      if (changes.length) {
        const { applied, skipped, failure } = await applyPull(changes, rawLocal, signal, checkActive)
        const skippedText = skipped.length
          ? `本机没有 ${skipped.length} 个条目，已跳过：${skipped.slice(0, 5).join('、')}${skipped.length > 5 ? ' 等' : ''}。`
          : ''
        if (failure) {
          const reason = failure.reason ?? 'DSH 拒绝了这个条目的写入。请检查插件版本与配置覆盖。'
          const done = applied.length ? `已保存：${applied.join('、')}。` : '尚未保存任何配置。'
          const credentialDone = credentialWork ? '凭据已经写入本机文件。' : ''
          return withCredentials({ summary: `同步停在「${failure.id}」。${reason}${skippedText}${done}${credentialDone}`, changed: names, applied },
            credentialPart)
        }
        // 跳过的条目这次本来就不写，不算进「要应用的配置」，页面按成功显示。
        const skippedIds = new Set(skipped)
        return withCredentials({
          summary: `已应用 ${applied.length} 项配置。${skippedText}${keptText}`,
          changed: changes.filter(change => !skippedIds.has(change.id)).map(changeId),
          applied,
        }, credentialPart)
      }
      return withCredentials({ summary: '没有需要同步的配置。', changed: [], applied: [] }, credentialPart)
    } finally {
      busy.current = false
    }
  }

  return sync
}
