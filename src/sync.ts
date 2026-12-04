import { SyncError } from './error.ts'
import { createHmac, randomBytes } from 'node:crypto'
import { decodeSnapshot, encodeSnapshot, validateFields } from './snapshot.ts'
import type { SnapshotKey, SnapshotValue } from './snapshot.ts'
import { isSecretField, listSettingEntries, scalar } from './settings-fields.ts'
import type { fieldSelector, SettingsFieldSource } from './settings-fields.ts'
import { selectionState } from './settings-selection.ts'
import { requireFileVersion } from './webdav.ts'
import type { RemoteSnapshot, SnapshotTransport } from './webdav.ts'

type Field = ReturnType<typeof fieldSelector>
type CurrentField = Field & { value: SnapshotValue; revision: number }
type SnapshotEntries = Map<string, SnapshotValue>
type Baseline = Map<string, SnapshotValue | undefined>
type ActivityCheck = () => void

interface SettingsForm extends SettingsFieldSource {
  revision: number
}

export interface SettingsAccess {
  describe(options: { redactSecrets: true }): readonly SettingsForm[]
  mutate(namespace: string, ops: readonly { op: 'set'; path: string[]; value: SnapshotValue | undefined }[],
    expectedRevision: number): Promise<void>
}

export interface ManualSyncInput {
  direction: 'push' | 'pull'
  confirmation?: string
  scope?: 'settings' | 'credentials'
  selection?: readonly string[]
}

export type SyncInput = ManualSyncInput | { direction: 'auto'; confirmation?: string }
export type SyncChannel = 'tool' | 'web' | 'auto'

export interface ManualSyncResult {
  summary: string
  changed: string[]
  applied: string[]
  confirmation?: string
}

type AutoSyncResult = { summary: string }

interface SyncOptions {
  url: string
  username?: string
  transport: SnapshotTransport
  key: SnapshotKey
  fields: readonly string[]
  groupRules?: readonly string[]
  signal?: AbortSignal
  channel?: SyncChannel
  checkActive?: ActivityCheck
}

function displayValue(value: SnapshotValue | undefined) {
  if (value === undefined) return '未设置'
  return typeof value === 'string' ? '文本值' : String(value)
}

function readScalar(value: unknown, path: readonly string[]) {
  for (const key of path) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return scalar(value) ? value : undefined
}

function currentFields(namespaces: readonly SettingsForm[], fields: readonly Field[]): CurrentField[] {
  const forms = new Map(namespaces.map(form => [form.ns, form]))
  return fields.map(field => {
    if (field.namespace === 'settings-sync') throw new SyncError('同步插件自身的设置不能加入同步范围。')
    const form = forms.get(field.namespace)
    const value = form && !isSecretField(form, field.path) ? readScalar(form.value, field.path) : undefined
    if (!form || value === undefined) {
      throw new SyncError(`字段「${field.selector}」不可同步。请确认插件已启用，并选择已设置的可实时生效字段。`)
    }
    return { ...field, value, revision: form.revision }
  })
}

async function applyFields(settings: SettingsAccess, changed: readonly CurrentField[], saved: SnapshotEntries,
  signal?: AbortSignal, checkActive?: ActivityCheck) {
  const groups = new Map<string, CurrentField[]>()
  for (const field of changed) {
    const group = groups.get(field.namespace) ?? []
    group.push(field)
    groups.set(field.namespace, group)
  }
  const applied = []
  for (const [namespace, group] of groups) {
    const ops = group.map(({ path, selector }) => ({ op: 'set' as const, path, value: saved.get(selector) }))
    try {
      signal?.throwIfAborted()
      checkActive?.()
      await settings.mutate(namespace, ops, group[0].revision)
      applied.push(...group.map(field => field.selector))
    } catch (error) {
      const conflict = !!error && typeof error === 'object' && 'code' in error && error.code === 'SETTINGS_CONFLICT'
      const reason = error instanceof SyncError ? error.message : undefined
      return { applied, failure: { namespace, conflict, reason } }
    }
  }
  return { applied }
}

async function autoSync(settings: SettingsAccess, local: readonly CurrentField[], saved: SnapshotEntries,
  baseline: Baseline, transport: SnapshotTransport, remote: RemoteSnapshot | null, key: SnapshotKey,
  signal?: AbortSignal, checkActive?: ActivityCheck): Promise<AutoSyncResult> {
  const push = []
  const pull = []
  const conflicts = []
  for (const field of local) {
    const { selector, value } = field
    const remoteValue = saved.get(selector)
    if (remoteValue === value) continue
    if (!baseline.has(selector) || typeof remoteValue !== typeof value) {
      conflicts.push(selector)
    } else if (remoteValue === baseline.get(selector)) {
      push.push(field)
    } else if (value === baseline.get(selector)) {
      pull.push(field)
    } else {
      conflicts.push(selector)
    }
  }
  const { applied, failure } = await applyFields(settings, pull, saved, signal, checkActive)
  for (const selector of applied) baseline.set(selector, saved.get(selector))
  if (failure) {
    throw new SyncError(`自动下载在「${failure.namespace}」处中断。${failure.reason ?? '请检查本机设置。'}`)
  }
  if (push.length) {
    signal?.throwIfAborted()
    checkActive?.()
    for (const { selector, value } of push) saved.set(selector, value)
    await transport.write(encodeSnapshot(saved, key), remote)
    for (const { selector, value } of push) baseline.set(selector, value)
  }
  const result = `自动同步上传 ${push.length} 项，下载 ${applied.length} 项。`
  const manual = conflicts.length ? `需要手动确认：${conflicts.join('、')}。` : ''
  return { summary: result + manual }
}

export function createSync(settings: SettingsAccess) {
  const confirmationKey = randomBytes(32)
  let running = false
  let target: string | undefined
  const baseline: Baseline = new Map()

  function sync(options: SyncOptions & ManualSyncInput): Promise<ManualSyncResult>
  function sync(options: SyncOptions & SyncInput): Promise<ManualSyncResult | AutoSyncResult>
  async function sync({ direction, confirmation, url, username, transport, key, fields, groupRules = [], signal, channel = 'tool',
    checkActive }: SyncOptions & SyncInput): Promise<ManualSyncResult | AutoSyncResult> {
    if (!['push', 'pull', 'auto'].includes(direction)) throw new SyncError('请选择上传或下载。')
    if (running) throw new SyncError('上一轮配置同步还在运行。请等它结束后重新预览。')
    running = true
    try {
      const rules = selectionState({ fields, groupRules })
      if (rules.invalidRules.length) {
        throw new SyncError('同步范围中有无效的分组规则。请在同步设置中移除无效规则。')
      }
      const explicit = fields.length || !groupRules.length ? validateFields(fields) : []
      checkActive?.()
      const remote = await transport.read()
      signal?.throwIfAborted()
      checkActive?.()
      const forms = settings.describe({ redactSecrets: true })
      const identity = createHmac('sha256', confirmationKey)
        .update(JSON.stringify([url, username, fields, groupRules])).update(key).digest('hex')
      if (identity !== target) {
        target = identity
        baseline.clear()
      }
      let selected = explicit
      if (groupRules.length) {
        const names = new Set([...fields, ...listSettingEntries(forms)].filter(rules.includesField))
        for (const name of baseline.keys()) {
          if (!names.has(name)) baseline.delete(name)
        }
        if (!names.size) {
          throw new SyncError('已保存的同步范围中没有可同步字段。请检查所选分组和排除项。')
        }
        selected = validateFields([...names])
      }
      const local = currentFields(forms, selected)
      if (!remote && direction !== 'push') {
        return { summary: '远端没有快照。请先从一台设备上传。', changed: [], applied: [] }
      }
      const saved = remote ? decodeSnapshot(remote.bytes, key) : new Map<string, SnapshotValue>()
      for (const { selector, value } of local) {
        if (saved.get(selector) === value) baseline.set(selector, value)
      }
      if (direction === 'auto') return await autoSync(settings, local, saved, baseline, transport, remote, key, signal, checkActive)
      const changed = local.filter(field => (direction === 'push' || saved.has(field.selector)) &&
        saved.get(field.selector) !== field.value)
      const missing = direction === 'pull' ? local.filter(field => !saved.has(field.selector)).map(field => field.selector) : []
      if (direction === 'pull' && changed.some(field => typeof saved.get(field.selector) !== typeof field.value)) {
        throw new SyncError('远端字段的值类型与本机设置不同。请检查两台设备上的插件与版本。')
      }
      const names = changed.map(field => field.selector)
      const missingText = missing.length ? `远端缺少这些字段，保留本机原值：${missing.join('、')}。` : ''
      if (!names.length) return { summary: '没有需要同步的字段。' + missingText, changed: [], applied: [] }
      if (direction === 'push') requireFileVersion(remote)
      const token = createHmac('sha256', confirmationKey)
        .update(JSON.stringify([channel, direction, identity, remote?.etag, local]))
        .update(remote?.bytes ?? Buffer.alloc(0))
        .digest('hex')
      if (!confirmation) {
        const action = direction === 'push' ? '上传到远端' : '从远端应用到本机'
        const changes = changed.map(({ selector, value }) => {
          const remoteValue = saved.get(selector)
          const [before, after] = direction === 'push' ? [remoteValue, value] : [value, remoteValue]
          return `- ${selector}（${displayValue(before)} → ${displayValue(after)}）`
        })
        return {
          summary: [`将${action} ${names.length} 个字段。`, ...changes, missingText, '请确认后再应用。']
            .filter(Boolean).join('\n'),
          changed: names, applied: [], confirmation: token,
        }
      }
      if (confirmation !== token) throw new SyncError('本机设置、远端文件或插件状态已变化。请重新预览。')
      checkActive?.()
      if (direction === 'push') {
        for (const { selector, value } of changed) saved.set(selector, value)
        signal?.throwIfAborted()
        await transport.write(encodeSnapshot(saved, key), remote)
        for (const { selector, value } of changed) baseline.set(selector, value)
        return { summary: `已上传 ${names.length} 个字段。`, changed: names, applied: names }
      }

      const { applied, failure } = await applyFields(settings, changed, saved, signal, checkActive)
      for (const selector of applied) baseline.set(selector, saved.get(selector))
      if (failure) {
        const next = failure.reason ?? (failure.conflict ? '本机设置已变化，请重新预览。'
          : 'DSH 拒绝或中断了写入。请检查本机的插件版本、设置限制与配置覆盖后再预览。')
        const savedFields = applied.length ? `已保存：${applied.join('、')}。` : '尚未保存任何字段。'
        return { summary: `同步停在「${failure.namespace}」。${next}${savedFields}`, changed: names, applied }
      }
      return { summary: `已应用 ${applied.length} 个字段。${missingText}`, changed: names, applied }
    } finally {
      running = false
    }
  }

  return sync
}
