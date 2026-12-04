import { SyncError } from './error.ts'
import { createHmac, randomBytes } from 'node:crypto'
import { deepEqual, diffConfig, displayValue, flattenConfig, mergeConfig, setPath } from './patch-view.ts'
import type { PatchConfig, PatchValue } from './patch-view.ts'
import { nodeId } from './local-only.ts'
import { decodeSnapshot, encodeSnapshot } from './snapshot.ts'
import type { SnapshotKey } from './snapshot.ts'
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
type Baseline = Map<string, PatchValue>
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
  signal?: AbortSignal
  channel?: SyncChannel
  checkActive?: () => void
  /** 凭据那一半：给了就一并预览、确认和写入；自动同步不传。 */
  credentials?: (input: { confirmation?: string; signal?: AbortSignal; changed: string[] }) => Promise<ManualSyncResult | null>
  /** 自动同步只用来提示还有凭据没处理，不出内容。 */
  pendingCredentials?: () => Promise<string[]>
}

interface EntryChange {
  id: string
  path: string[]
  before: PatchValue | undefined
  after: PatchValue | undefined
}

const identity = (config: PatchConfig) => config
const BASELINE_SEP = '\u001f'
const MAX_PREVIEW_LINES = 20

function filterAll(entries: ReadonlyMap<string, PatchConfig>, filter: Filter) {
  const result = new Map<string, PatchConfig>()
  for (const [id, config] of entries) {
    const next = filter(config, id)
    if (Object.keys(next).length) result.set(id, next)
  }
  return result
}


/** 凭据预览里有没有真的要搬的东西。 */
function hasCredentialWork(preview: ManualSyncResult) {
  return preview.changed.length > 0
}

/** 配置与凭据各自的确认值拼成一个：任何一半变了，整体都对不上。 */
function combinedConfirmation(settings: string, credentials: string | undefined) {
  if (credentials === undefined) return settings
  return createHmac('sha256', settings).update(credentials).digest('hex')
}

/** 配置结果接上凭据那一半的摘要、改动与写入结果。 */
function withCredentials(settings: ManualSyncResult, credentials: ManualSyncResult | null): ManualSyncResult {
  if (credentials === null || credentials.changed.length === 0) return settings
  return {
    summary: `${settings.summary}${settings.summary.endsWith('\n') ? '' : '\n'}${credentials.summary}`,
    changed: [...settings.changed, ...credentials.changed],
    applied: [...settings.applied, ...credentials.applied],
  }
}

function changeId({ id, path }: EntryChange) {
  return nodeId([id, ...path])
}

function planPush(local: ReadonlyMap<string, PatchConfig>, remote: ReadonlyMap<string, PatchConfig>) {
  const changes: EntryChange[] = []
  for (const [id, config] of [...local].sort(([left], [right]) => left < right ? -1 : 1)) {
    for (const change of diffConfig(remote.get(id) ?? {}, config)) changes.push({ id, ...change })
  }
  return changes
}

function planPull(local: ReadonlyMap<string, PatchConfig>, remote: ReadonlyMap<string, PatchConfig>) {
  const changes: EntryChange[] = []
  for (const [id, config] of [...remote].sort(([left], [right]) => left < right ? -1 : 1)) {
    for (const change of diffConfig(local.get(id) ?? {}, config)) changes.push({ id, ...change })
  }
  return changes
}

function summarize(changes: readonly EntryChange[]) {
  const lines = changes.slice(0, MAX_PREVIEW_LINES).map(change =>
    `- ${changeId(change)}（${displayValue(change.before)} → ${displayValue(change.after)}）`)
  if (changes.length > lines.length) lines.push(`- 另有 ${changes.length - lines.length} 项`)
  return lines
}

function overlayFor(changes: readonly EntryChange[]) {
  const overlay = new Map<string, PatchConfig>()
  for (const { id, path, after } of changes) {
    const config = overlay.get(id) ?? {}
    overlay.set(id, setPath(config, path, after))
  }
  return overlay
}

function entryCount(changes: readonly EntryChange[]) {
  return new Set(changes.map(change => change.id)).size
}

export function createSync(access: PatchAccess, shared?: { current: boolean }) {
  const confirmationSecret = randomBytes(32)
  const busy = shared ?? { current: false }
  let target: string | undefined
  const baseline: Baseline = new Map()

  async function applyPull(changes: readonly EntryChange[], rawLocal: ReadonlyMap<string, PatchConfig>,
    remote: ReadonlyMap<string, PatchConfig>, signal?: AbortSignal, checkActive?: () => void) {
    const applied: string[] = []
    const overlay = overlayFor(changes)
    for (const [id, config] of [...overlay].sort(([left], [right]) => left < right ? -1 : 1)) {
      const next = mergeConfig(rawLocal.get(id) ?? {}, config) as PatchConfig
      signal?.throwIfAborted()
      checkActive?.()
      try {
        await access.write(id, next)
      } catch (error) {
        return { applied, failure: { id, reason: error instanceof SyncError ? error.message : undefined } }
      }
      applied.push(...changes.filter(change => change.id === id).map(changeId))
    }
    void remote
    return { applied }
  }

  function fullKey(id: string, path: string) {
    return `${id}${BASELINE_SEP}${path}`
  }

  async function autoSync(rawLocal: ReadonlyMap<string, PatchConfig>,
    local: ReadonlyMap<string, PatchConfig>, remote: ReadonlyMap<string, PatchConfig>,
    transport: SnapshotTransport, snapshot: RemoteSnapshot | null, key: SnapshotKey,
    signal?: AbortSignal, checkActive?: () => void): Promise<AutoSyncResult> {
    const push: EntryChange[] = []
    const pull: EntryChange[] = []
    const conflicts: string[] = []
    for (const id of new Set([...local.keys(), ...remote.keys()])) {
      const left = flattenConfig(local.get(id) ?? {})
      const right = flattenConfig(remote.get(id) ?? {})
      for (const path of new Set([...left.keys(), ...right.keys()])) {
        const localValue = left.get(path)
        const remoteValue = right.get(path)
        const known = baseline.get(fullKey(id, path))
        if (deepEqual(localValue, remoteValue)) {
          if (localValue !== undefined) baseline.set(fullKey(id, path), localValue)
          continue
        }
        const segments = path.split(BASELINE_SEP)
        if (known === undefined) conflicts.push(nodeId([id, ...segments]))
        else if (deepEqual(remoteValue, known)) push.push({ id, path: segments, before: remoteValue, after: localValue })
        else if (deepEqual(localValue, known)) pull.push({ id, path: segments, before: localValue, after: remoteValue })
        else conflicts.push(nodeId([id, ...segments]))
      }
    }
    if (pull.length) {
      const { applied, failure } = await applyPull(pull, rawLocal, remote, signal, checkActive)
      if (failure) {
        throw new SyncError(`自动下载在「${failure.id}」处中断。${failure.reason ?? '请检查本机配置。'}`)
      }
      for (const change of pull) if (change.after !== undefined) baseline.set(fullKey(change.id, change.path.join(BASELINE_SEP)), change.after)
      void applied
    }
    if (push.length) {
      signal?.throwIfAborted()
      checkActive?.()
      const merged = new Map(remote)
      for (const [id, config] of overlayFor(push)) {
        merged.set(id, mergeConfig(remote.get(id) ?? {}, config) as PatchConfig)
      }
      await transport.write(encodeSnapshot(merged, key), snapshot)
      for (const change of push) if (change.after !== undefined) baseline.set(fullKey(change.id, change.path.join(BASELINE_SEP)), change.after)
    }
    const notes = conflicts.length ? `需要手动确认：${conflicts.slice(0, MAX_PREVIEW_LINES).join('、')}${conflicts.length > MAX_PREVIEW_LINES ? ' 等' : ''}。` : ''
    return { summary: `自动同步上传 ${push.length} 项，下载 ${pull.length} 项。${notes}` }
  }

  function sync(options: SyncOptions & ManualSyncInput): Promise<ManualSyncResult>
  function sync(options: SyncOptions & SyncInput): Promise<ManualSyncResult | AutoSyncResult>
  async function sync(options: SyncOptions & SyncInput): Promise<ManualSyncResult | AutoSyncResult> {
    const { direction, confirmation, url, username, transport, key, localOnly = [], filter = identity,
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
      const saved = remote ? filterAll(decodeSnapshot(remote.bytes, key), filter) : new Map<string, PatchConfig>()
      const scope = createHmac('sha256', confirmationSecret)
        .update(JSON.stringify([url, username, localOnly])).update(key).digest('hex')
      if (scope !== target) {
        target = scope
        baseline.clear()
      }
      if (direction === 'auto') {
        if (!remote) return { summary: '远端还没有配置快照。请先在一台设备上传。', changed: [], applied: [] }
        const result = await autoSync(rawLocal, local, saved, transport, remote, key, signal, checkActive)
        const pending = pendingCredentials === undefined ? [] : await pendingCredentials()
        const note = pending.length
          ? `另有 ${pending.length} 项凭据有变化，凭据只随手动同步搬运，请在同步范围里处理。`
          : ''
        return { summary: result.summary + note, ...pending.length ? { credentialsPending: pending } : {} }
      }
      const changes = direction === 'push' ? planPush(local, saved) : planPull(local, saved)
      const names = changes.map(changeId)
      const kept = direction === 'pull' ? [...rawLocal.keys()].filter(id => !saved.has(id)) : []
      const keptText = kept.length ? `本机有 ${kept.length} 个条目不在远端快照里，保持本机配置：${kept.slice(0, 5).join('、')}${kept.length > 5 ? ' 等' : ''}。` : ''
      const token = createHmac('sha256', confirmationSecret)
        .update(JSON.stringify([channel, direction, url, username, localOnly,
          [...rawLocal].sort(), [...local].sort(), remote?.etag ?? null]))
        .update(remote?.bytes ?? Buffer.alloc(0))
        .digest('hex')
      // 凭据那一半先读出预览，它的确认值在下面和配置的绑在一起。
      const credentialPreview = credentials === undefined
        ? null
        : await credentials({ confirmation: undefined, signal, changed: [] })
      if (!confirmation) {
        const action = direction === 'push' ? '上传到远端' : '从远端写到本机'
        const configLine = changes.length
          ? `将${action} ${changes.length} 项配置，涉及 ${entryCount(changes)} 个条目。`
          : '没有需要同步的配置。'
        const parts = [configLine, ...changes.length ? summarize(changes) : [], keptText]
        if (credentialPreview) parts.push(credentialPreview.summary)
        if (credentialPreview && !hasCredentialWork(credentialPreview)) parts.pop()
        parts.push('请确认后再应用。')
        return {
          summary: parts.filter(Boolean).join('\n'),
          changed: [...names, ...credentialPreview?.changed ?? []], applied: [],
          confirmation: combinedConfirmation(token, credentialPreview?.confirmation),
        }
      }
      const expected = combinedConfirmation(token, credentialPreview?.confirmation)
      if (confirmation !== expected) throw new SyncError('本机配置、凭据、远端文件或同步范围已变化。请重新预览。')
      // 预览阶段凭据那边只读不写，applied 必然为空；真正有没有变化由它自己的确认值把关。
      if (credentialPreview && credentialPreview.applied.length) {
        throw new SyncError('凭据文件已变化。请重新预览。')
      }
      checkActive?.()
      const credentialPart = credentials === undefined || credentialPreview === null
        ? null
        : await credentials({ confirmation: credentialPreview.confirmation, signal,
          changed: credentialPreview.changed })
      if (direction === 'push') {
        requireFileVersion(remote)
        if (changes.length) {
          const merged = new Map(saved)
          for (const [id, config] of local) merged.set(id, mergeConfig(saved.get(id) ?? {}, config) as PatchConfig)
          signal?.throwIfAborted()
          await transport.write(encodeSnapshot(merged, key), remote)
        }
        return withCredentials({
          summary: changes.length ? `已上传 ${names.length} 项配置。` : '没有需要同步的配置。',
          changed: names, applied: names,
        }, credentialPart)
      }
      if (changes.length) {
        const { applied, failure } = await applyPull(changes, rawLocal, saved, signal, checkActive)
        if (failure) {
          const reason = failure.reason ?? 'DSH 拒绝了这个条目的写入。请检查插件版本与配置覆盖。'
          const done = applied.length ? `已保存：${applied.join('、')}。` : '尚未保存任何配置。'
          return withCredentials({ summary: `同步停在「${failure.id}」。${reason}${done}`, changed: names, applied },
            credentialPart)
        }
        return withCredentials({ summary: `已应用 ${applied.length} 项配置。${keptText}`, changed: names, applied },
          credentialPart)
      }
      return withCredentials({ summary: '没有需要同步的配置。', changed: [], applied: [] }, credentialPart)
    } finally {
      busy.current = false
    }
  }

  return sync
}
