import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { BackupStore, BackupRecord } from './backup-store.ts'
import { planRestoreCredentials, restoreCredentials } from './credential-sync.ts'
import { SyncError } from './error.ts'
import { nodeId } from './local-only.ts'
import { deepEqual, diffConfig, getPath, hasExpression, isPlainObject, pathKey, stripExpressions, stripWhere } from './patch-view.ts'
import type { ConfigChangeDetail, PatchConfig, PatchValue } from './patch-view.ts'
import { decodeSnapshot } from './snapshot.ts'
import type { SnapshotCredentials, SnapshotKey } from './snapshot.ts'
import type { PatchAccess } from './sync.ts'
import { requireFileVersion } from './webdav.ts'
import type { SnapshotTransport } from './webdav.ts'

type DecodedSnapshot = ReturnType<typeof decodeSnapshot>
type BackupScope = Parameters<BackupStore['read']>[1]
type Filter = (config: PatchConfig, id: string) => PatchConfig
export type RestoreTarget = 'remote' | 'local-config' | 'local-credentials'

/** 只供宿主记录历史使用；原值不会出现在回复里。 */
export interface RestoredChange extends ConfigChangeDetail {
  id: string
  direction: 'push' | 'pull'
}

export interface RestoreResult {
  summary: string
  changed: string[]
  applied: string[]
  confirmation?: string
  target: RestoreTarget
  credentialCounts?: { changed: number }
  /** 凭据按实际条目数计算，不按显示的文件占位行计算。 */
  appliedCount: number
  failed?: boolean
}

export interface RestoreOptions {
  backupId: string
  confirmation?: string
  key: SnapshotKey
  scope: BackupScope
  store: BackupStore
  access: PatchAccess & { write(id: string, config: PatchConfig, expected?: PatchConfig): Promise<void> }
  transport: SnapshotTransport
  filter: Filter
  isProtected?: (id: string, path: readonly string[]) => boolean
  credentialInScope?: (name: string) => boolean
  credentialFilename?: string
  signal?: AbortSignal
  checkActive?: () => void
  /** 保存本轮备份之后、写目标之前执行，在同步共用的运行锁内。 */
  beforeWrite?: () => void | Promise<void>
  /** 当前快照与要还原的旧配置；调用方可保留当前历史并追加恢复记录。 */
  decorateRemote?: (input: { before: DecodedSnapshot; after: DecodedSnapshot; record: BackupRecord; changed: number;
    changes: readonly RestoredChange[]; credentialCount: number }) => Buffer<ArrayBuffer>
  /** 确认后的实际结果（包括部分写入）；原值只在宿主内部传递。 */
  onRestored?: (result: RestoreResult, changes: readonly RestoredChange[]) => void | Promise<void>
}

const CREDENTIAL_MARKER = '凭据文件'
const STALE = '备份或当前目标已变化，不能安全恢复。请重新预览。'
const PROTECTED = '备份涉及当前不参与同步或受保护的配置、凭据。请检查同步范围，不能直接恢复。'
const MISSING = '备份涉及本机没有的配置条目，不能直接恢复。'
const FAILED = '恢复未完成。请检查目标后重新预览。'
const VERIFY_FAILED = '写入后无法核对恢复结果。请检查目标实际状态后重新预览。'

function active(options: RestoreOptions) {
  options.signal?.throwIfAborted()
  options.checkActive?.()
}

function sameChange(a: ConfigChangeDetail, b: ConfigChangeDetail) {
  return pathKey(a.path) === pathKey(b.path) && deepEqual(a.before, b.before) && deepEqual(a.after, b.after)
}

/** 快照数据必须是可同步的普通 JSON；路径不能与逐叶子比较用的内部分隔符冲突。 */
function validateValue(value: PatchValue, depth = 0) {
  if (depth > 100) throw new SyncError(PROTECTED)
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (Array.isArray(value)) {
    for (const child of value) validateValue(child, depth + 1)
    return
  }
  if (!isPlainObject(value) || hasExpression(value)) throw new SyncError(PROTECTED)
  for (const [name, child] of Object.entries(value)) {
    if (name === '__proto__' || name.includes('\u001f')) throw new SyncError(PROTECTED)
    validateValue(child, depth + 1)
  }
}

/** 只判断本轮涉及的键；别的仅本机键可以原样留在目标中。 */
function checkScope(options: RestoreOptions, id: string, from: PatchConfig, to: PatchConfig, changes = diffConfig(from, to)) {
  // 即使传入的 filter 忘了静态保护，也不能把这些原值放进新备份。
  const visibleConfig = (config: PatchConfig) => stripWhere(stripExpressions(options.filter(config, id)), path => !options.isProtected?.(id, path))
  const before = visibleConfig(from)
  const after = visibleConfig(to)
  const visible = diffConfig(before, after)
  for (const change of changes) {
    const { path } = change
    // 同步排除含表达式的整个顶层子树。即使调用方漏过滤，也不能恢复它。
    if (options.isProtected?.(id, path) || [from[path[0]], to[path[0]]].some(value => value !== undefined && hasExpression(value)) ||
        !visible.some(item => sameChange(item, change))) throw new SyncError(PROTECTED)
  }
  return { before, after }
}

function allowedCredentials(options: RestoreOptions, names: readonly string[]) {
  if (names.some(name => !options.credentialInScope?.(name))) throw new SyncError(PROTECTED)
}

/** 快照里记录/引用分开计数；名字仅用于宿主的同步范围检查。 */
function changedCredentials(current: SnapshotCredentials, target: SnapshotCredentials) {
  const names: string[] = []
  for (const [prefix, section] of [['ref', 'refs'], ['record', 'records']] as const) {
    const left = current[section]
    const right = target[section]
    for (const name of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (Object.hasOwn(left, name) !== Object.hasOwn(right, name) || !isDeepStrictEqual(left[name], right[name])) names.push(`${prefix}:${name}`)
    }
  }
  return names.sort()
}

interface Operation { path: string[]; before: PatchValue | undefined; after: PatchValue | undefined }

/** 对象和标量互换必须整组验证；否则删掉对象时可能丢掉同步后新增的兄弟键。 */
function operations(from: PatchConfig, to: PatchConfig, changes: readonly ConfigChangeDetail[]): Operation[] {
  const groups = new Map<string, Operation>()
  for (const change of changes) {
    let path = change.path
    for (let length = 1; length <= path.length; length++) {
      const prefix = path.slice(0, length)
      const before = getPath(from, prefix)
      const after = getPath(to, prefix)
      if (before !== undefined && after !== undefined && isPlainObject(before) !== isPlainObject(after)) {
        path = prefix
        break
      }
    }
    groups.set(pathKey(path), { path, before: getPath(from, path), after: getPath(to, path) })
  }
  return [...groups.values()]
}

function checkAncestors(current: PatchConfig, path: readonly string[]) {
  for (let length = 1; length < path.length; length++) {
    const value = getPath(current, path.slice(0, length))
    if (value !== undefined && !isPlainObject(value)) throw new SyncError(STALE)
  }
}

/** 不借过滤结果写回整条配置；原值包括未参与的表达式、文本和空对象。 */
function editPath(config: PatchConfig, path: readonly string[], value: PatchValue | undefined) {
  const parents: [PatchConfig, string][] = []
  let parent = config
  for (const key of path.slice(0, -1)) {
    const child = Object.hasOwn(parent, key) ? parent[key] : undefined
    if (!isPlainObject(child)) {
      if (value === undefined) return
      Object.defineProperty(parent, key, { value: {}, writable: true, enumerable: true, configurable: true })
    }
    parents.push([parent, key])
    parent = parent[key] as PatchConfig
  }
  const leaf = path.at(-1)!
  if (value === undefined) {
    Reflect.deleteProperty(parent, leaf)
    for (const [obj, key] of parents.reverse()) {
      if (Object.keys(obj[key] as PatchConfig).length) break
      Reflect.deleteProperty(obj, key)
    }
  } else Object.defineProperty(parent, leaf, { value: structuredClone(value), writable: true, enumerable: true, configurable: true })
}

function applyOperations(current: PatchConfig, operations: readonly Operation[]) {
  const next = structuredClone(current)
  for (const edit of [...operations.filter(item => item.after === undefined), ...operations.filter(item => item.after !== undefined)]) {
    editPath(next, edit.path, edit.after)
  }
  return next
}

interface ConfigPlan {
  id: string; current: PatchConfig; next: PatchConfig; changes: RestoredChange[]
  visible: { before: PatchConfig; after: PatchConfig }
}

function planLocalConfig(options: RestoreOptions, record: Extract<BackupRecord, { target: 'local-config' }>) {
  const local = options.access.read()
  const plans: ConfigPlan[] = []
  // 备份的 before/after 是当时参与同步的配置，不是本机完整补丁。
  for (const { id, before, after } of [...record.entries].sort((a, b) => a.id < b.id ? -1 : 1)) {
    validateValue(before)
    validateValue(after)
    const requested = diffConfig(after, before)
    if (!requested.length) continue
    checkScope(options, id, after, before, requested)
    const current = local.get(id)
    if (!current) throw new SyncError(MISSING)
    const pending: Operation[] = []
    for (const operation of operations(after, before, requested)) {
      const { path } = operation
      if (options.isProtected?.(id, path)) throw new SyncError(PROTECTED)
      checkAncestors(current, path)
      const value = getPath(current, path)
      if (deepEqual(value, operation.after)) continue
      if (!deepEqual(value, operation.before)) throw new SyncError(STALE)
      pending.push(operation)
    }
    const next = applyOperations(current, pending)
    const actual = diffConfig(current, next)
    if (actual.some(change => !requested.some(item => sameChange(item, change)))) throw new SyncError(STALE)
    const visible = checkScope(options, id, current, next, actual)
    if (actual.length) plans.push({ id, current, next, visible, changes: actual.map(change => ({ ...change, id, direction: 'pull' })) })
  }
  return plans
}

function planRemoteConfig(options: RestoreOptions, current: DecodedSnapshot, previous: DecodedSnapshot) {
  const changes: RestoredChange[] = []
  const visible: { id: string; before: PatchConfig; after: PatchConfig }[] = []
  for (const id of [...new Set([...current.entries.keys(), ...previous.entries.keys()])].sort()) {
    const from = current.entries.get(id) ?? {}
    const to = previous.entries.get(id) ?? {}
    validateValue(from)
    validateValue(to)
    const edits = diffConfig(from, to)
    visible.push({ id, ...checkScope(options, id, from, to, edits) })
    const groups = operations(from, to, edits)
    for (const operation of groups) {
      if (options.isProtected?.(id, operation.path)) throw new SyncError(PROTECTED)
    }
    // 空对象不是同步叶子，只有条目标记的变化也不能通过同步规则确认。
    // 整份远端快照不能顺带写入这些无法列入预览的变化。
    if ((!edits.length && current.entries.has(id) !== previous.entries.has(id)) ||
        !deepEqual(applyOperations(from, groups), to)) {
      throw new SyncError('备份包含无法按配置键预览的空条目或空对象变化，不能直接恢复远端快照。')
    }
    changes.push(...edits.map(edit => ({ id, ...edit, direction: 'push' as const })))
  }
  return { changes, visible }
}

function namesOf(changes: readonly RestoredChange[], credentials = 0) {
  return [...changes.map(change => nodeId([change.id, ...change.path])), ...credentials ? [CREDENTIAL_MARKER] : []]
}

function result(target: RestoreTarget, changes: readonly RestoredChange[], credentials: number, applied: readonly RestoredChange[] = [], appliedCredentials = 0): RestoreResult {
  return { target, summary: '', changed: namesOf(changes, credentials), applied: namesOf(applied, appliedCredentials),
    appliedCount: applied.length + appliedCredentials, ...credentials ? { credentialCounts: { changed: credentials } } : {} }
}

function preview(result: RestoreResult, confirmation: string) {
  if (!result.changed.length) return { ...result, summary: '目标已是备份中的状态，没有需要恢复的内容。' }
  const config = result.changed.filter(name => name !== CREDENTIAL_MARKER)
  return { ...result, summary: [`将恢复 ${config.length} 项配置。`, ...config.map(name => `- ${name}`),
    ...result.credentialCounts ? [`凭据：将恢复 ${result.credentialCounts.changed} 项。`] : [], '请确认后再恢复。'].join('\n'), confirmation }
}

function confirmed(provided: string, expected: string) {
  if (!/^[0-9a-f]{64}$/.test(provided) || !timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new SyncError(STALE)
  }
}

function success(value: RestoreResult) {
  return { ...value, summary: value.appliedCount ? `已恢复 ${value.appliedCount} 项。` : '没有需要恢复的内容。' }
}

function failure(value: RestoreResult, message: string) {
  return { ...value, failed: true, summary: `${message}已确认恢复 ${value.appliedCount} 项。` }
}

/** 恢复与同步共用运行锁，确认值只在本宿主进程的实例中有效。 */
export function createRestore(shared?: { current: boolean }) {
  const secret = randomBytes(32)
  const busy = shared ?? { current: false }
  return async function restore(options: RestoreOptions): Promise<RestoreResult> {
    if (busy.current) throw new SyncError('上一轮同步或恢复仍在运行。请等它结束后重新预览。')
    busy.current = true
    const { backupId, confirmation, key, scope, store, transport } = options
    try {
      active(options)
      const record = await store.read(key, scope, backupId)
      if (!record) throw new SyncError('没有找到可恢复的备份。')
      active(options)
      const token = (state: unknown) => createHmac('sha256', secret)
        .update(JSON.stringify([backupId, scope, record, state])).update(key).digest('hex')
      async function complete(value: RestoreResult, changes: readonly RestoredChange[] = []) {
        try { await options.onRestored?.(value, changes) } catch {
          // 目标写入已经结束，记录历史失败不能替换真实的写入结果。
          return { ...value, summary: `${value.summary}未能记录本轮恢复历史。` }
        }
        return value
      }
      async function beforeWrite() {
        active(options)
        await options.beforeWrite?.()
        active(options)
      }

      if (record.target === 'local-config') {
        const plans = planLocalConfig(options, record)
        const changes = plans.flatMap(plan => plan.changes)
        const expected = token(plans)
        if (confirmation === undefined) return preview(result(record.target, changes, 0), expected)
        confirmed(confirmation, expected)
        const applied: RestoredChange[] = []
        for (const { id, current, next, visible, changes: edits } of plans) {
          try {
            active(options)
            if (!isDeepStrictEqual(options.access.read().get(id), current)) throw new SyncError(STALE)
            await store.save(key, scope, { direction: 'restore', target: 'local-config', changed: edits.length,
              entries: [{ id, ...visible }] })
            await beforeWrite()
            if (!isDeepStrictEqual(options.access.read().get(id), current) ||
                !isDeepStrictEqual(checkScope(options, id, current, next, edits), visible)) throw new SyncError(STALE)
            await options.access.write(id, next, current)
          } catch (error) {
            const message = error instanceof SyncError ? error.message : FAILED
            return complete(failure(result(record.target, changes, 0, applied), message), applied)
          }
          try {
            if (!isDeepStrictEqual(options.access.read().get(id), next)) throw new SyncError(VERIFY_FAILED)
          } catch { return complete(failure(result(record.target, changes, 0, applied), VERIFY_FAILED), applied) }
          applied.push(...edits)
        }
        return complete(success(result(record.target, changes, 0, applied)), applied)
      }

      if (record.target === 'local-credentials') {
        if (!options.credentialFilename) throw new SyncError('恢复凭据需要 DSH 的本地凭据存储。')
        if (record.after === null) throw new SyncError('备份中没有写入后的本机凭据文件，不能安全恢复。')
        const input = { filename: options.credentialFilename, before: record.before, after: record.after, signal: options.signal }
        const plan = await planRestoreCredentials(input)
        active(options)
        allowedCredentials(options, plan.names)
        const expected = token({ revision: plan.revision, names: plan.names, changed: plan.changed })
        if (confirmation === undefined) return preview(result(record.target, [], plan.changed), expected)
        confirmed(confirmation, expected)
        if (!plan.changed) return complete(success(result(record.target, [], 0)))
        try {
          const restored = await restoreCredentials({ ...input, expectedRevision: plan.revision, beforeWrite: async change => {
            active(options)
            allowedCredentials(options, plan.names)
            await store.save(key, scope, { direction: 'restore', target: 'local-credentials', ...change })
            await beforeWrite()
            allowedCredentials(options, plan.names)
          } })
          if (restored.changed !== plan.changed) return complete(failure(result(record.target, [], plan.changed), STALE))
          return complete(success(result(record.target, [], plan.changed, [], restored.changed)))
        } catch (error) {
          return complete(failure(result(record.target, [], plan.changed), error instanceof SyncError ? error.message : FAILED))
        }
      }

      if (record.before === null) throw new SyncError('首次上传前还没有远端快照；恢复不支持删除整个远端文件。')
      if (record.after === null) throw new SyncError('备份中没有写入后的远端快照，不能安全恢复。')
      const remote = await transport.read()
      active(options)
      if (!remote || !remote.bytes.equals(record.after)) throw new SyncError(STALE)
      requireFileVersion(remote)
      const current = decodeSnapshot(remote.bytes, key)
      const previous = decodeSnapshot(record.before, key)
      const { changes, visible } = planRemoteConfig(options, current, previous)
      const credentials = changedCredentials(current.credentials, previous.credentials)
      allowedCredentials(options, credentials)
      const expected = token({ bytes: remote.bytes, etag: remote.etag, changes, credentials, visible })
      if (confirmation === undefined) return preview(result(record.target, changes, credentials.length), expected)
      confirmed(confirmation, expected)
      if (!changes.length && !credentials.length) return complete(success(result(record.target, changes, credentials.length)))
      try {
        active(options)
        const bytes = options.decorateRemote?.({ before: structuredClone(current), after: structuredClone(previous), record,
          changed: changes.length + credentials.length, changes: structuredClone(changes), credentialCount: credentials.length }) ??
           Buffer.from(record.before)
        const decoded = decodeSnapshot(bytes, key)
        // 装饰只可修改同步历史，不能改掉预览中确认的配置或凭据。
        if (decoded.entries.size !== previous.entries.size || [...previous.entries].some(([id, config]) => !deepEqual(decoded.entries.get(id), config)) ||
            changedCredentials(decoded.credentials, previous.credentials).length) throw new SyncError(FAILED)
        await store.save(key, scope, { direction: 'restore', target: 'remote', changed: changes.length + credentials.length,
          before: remote.bytes, after: bytes })
        await beforeWrite()
        if (!isDeepStrictEqual(planRemoteConfig(options, current, previous).visible, visible)) throw new SyncError(STALE)
        allowedCredentials(options, credentials)
        await transport.write(bytes, remote)
        try {
          if (!(await transport.read())?.bytes.equals(bytes)) throw new SyncError(VERIFY_FAILED)
        } catch { return complete(failure(result(record.target, changes, credentials.length), VERIFY_FAILED)) }
        return complete(success(result(record.target, changes, credentials.length, changes, credentials.length)), changes)
      } catch (error) {
        return complete(failure(result(record.target, changes, credentials.length), error instanceof SyncError ? error.message : FAILED))
      }
    } finally { busy.current = false }
  }
}
