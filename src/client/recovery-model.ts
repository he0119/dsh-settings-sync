import { nodeId } from '../local-only.ts'

export type HistoryDirection = 'push' | 'pull' | 'auto' | 'resolve' | 'restore'
type Result = 'success' | 'partial' | 'failed'
type ChangeAction = 'added' | 'modified' | 'deleted'
type ChangeDirection = 'push' | 'pull'
type Channel = 'web' | 'auto'

export interface HistoryChange {
  entryId: string
  path: string[]
  action: ChangeAction
  direction: ChangeDirection
}

export interface HistoryRecord {
  id: string
  time: string
  device: { id: string; name: string }
  direction: HistoryDirection
  result: Result
  channel?: Channel
  changes: HistoryChange[]
  omittedChanges: number
  attemptedChanges?: number
  credentials?: { added: number; replaced: number }
  restoredCredentials?: number
}

export interface HistoryList { local: HistoryRecord[]; remote: HistoryRecord[]; warning?: string }
export type BackupTarget = 'remote' | 'local-config' | 'local-credentials'
export interface Backup { id: string; createdAt: string; direction: HistoryDirection; target: BackupTarget; changed: number }
export interface BackupList { backups: Backup[]; unavailable: number }
export interface RestoreResult {
  summary: string
  changed: string[]
  applied: string[]
  confirmation?: string
  appliedCount?: number
  credentialCounts?: { changed: number }
  failed?: boolean
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function time(value: unknown): value is string {
  return text(value) && Number.isFinite(Date.parse(value))
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text)
}

function direction(value: unknown): value is HistoryDirection {
  return value === 'push' || value === 'pull' || value === 'auto' || value === 'resolve' || value === 'restore'
}

function target(value: unknown): value is BackupTarget {
  return value === 'remote' || value === 'local-config' || value === 'local-credentials'
}

function parseChange(value: unknown): HistoryChange | undefined {
  if (!isObject(value) || !text(value.entryId) || !strings(value.path) || !value.path.length ||
      (value.action !== 'added' && value.action !== 'modified' && value.action !== 'deleted') ||
      (value.direction !== 'push' && value.direction !== 'pull')) return undefined
  return { entryId: value.entryId, path: [...value.path], action: value.action, direction: value.direction }
}

function parseRecord(value: unknown): HistoryRecord | undefined {
  if (!isObject(value) || !text(value.id) || !time(value.time) || !isObject(value.device) ||
      !text(value.device.id) || !text(value.device.name) || !direction(value.direction) ||
      (value.result !== 'success' && value.result !== 'partial' && value.result !== 'failed') ||
      (value.channel !== undefined && value.channel !== 'web' && value.channel !== 'auto') ||
      (value.omittedChanges !== undefined && !count(value.omittedChanges)) ||
      (value.attemptedChanges !== undefined && !count(value.attemptedChanges)) || !Array.isArray(value.changes)) return undefined
  if (value.restoredCredentials !== undefined && !count(value.restoredCredentials)) return undefined
  const changes: HistoryChange[] = []
  for (const raw of value.changes) {
    const change = parseChange(raw)
    if (!change) return undefined
    changes.push(change)
  }
  let credentials: HistoryRecord['credentials']
  if (value.credentials !== undefined) {
    if (!isObject(value.credentials) || !count(value.credentials.added) || !count(value.credentials.replaced)) return undefined
    credentials = { added: value.credentials.added, replaced: value.credentials.replaced }
  }
  return { id: value.id, time: value.time, device: { id: value.device.id, name: value.device.name },
    direction: value.direction, result: value.result, channel: value.channel, changes,
    omittedChanges: value.omittedChanges ?? 0, attemptedChanges: value.attemptedChanges, credentials,
    restoredCredentials: value.restoredCredentials }
}

function parseRecords(values: unknown): HistoryRecord[] | undefined {
  if (!Array.isArray(values)) return undefined
  const records: HistoryRecord[] = []
  for (const value of values) {
    const record = parseRecord(value)
    if (!record) return undefined
    records.push(record)
  }
  return records
}

/** 只保留历史元数据；即使响应带有额外字段，也不把配置值和凭据名送入组件。 */
export function parseHistoryList(value: unknown): HistoryList | undefined {
  if (!isObject(value) || (value.warning !== undefined && typeof value.warning !== 'string')) return undefined
  const local = parseRecords(value.local)
  const remote = parseRecords(value.remote)
  return local && remote ? { local, remote, warning: value.warning } : undefined
}

export function historyKey(change: HistoryChange): string {
  return nodeId([change.entryId, ...change.path])
}

export function parseBackupList(value: unknown): BackupList | undefined {
  if (!isObject(value) || !Array.isArray(value.backups) || !count(value.unavailable)) return undefined
  const backups: Backup[] = []
  for (const raw of value.backups) {
    if (!isObject(raw) || !text(raw.id) || !time(raw.createdAt) || !direction(raw.direction) || !target(raw.target) || !count(raw.changed)) return undefined
    backups.push({ id: raw.id, createdAt: raw.createdAt, direction: raw.direction, target: raw.target, changed: raw.changed })
  }
  return { backups, unavailable: value.unavailable }
}

/** 仅允许已选择备份的目标；凭据文件的改动只保留文件标记和数量。 */
export function parseRestoreResult(value: unknown, expectedTarget: BackupTarget): RestoreResult | undefined {
  if (!isObject(value) || typeof value.summary !== 'string' || !strings(value.changed) || !strings(value.applied) ||
      (value.confirmation !== undefined && !text(value.confirmation)) ||
      (value.target !== undefined && value.target !== expectedTarget) ||
      (value.appliedCount !== undefined && !count(value.appliedCount)) ||
      (value.failed !== undefined && typeof value.failed !== 'boolean')) return undefined
  let credentialCounts: RestoreResult['credentialCounts']
  if (value.credentialCounts !== undefined) {
    if (!isObject(value.credentialCounts) || !count(value.credentialCounts.changed)) return undefined
    credentialCounts = { changed: value.credentialCounts.changed }
  }
  const fileOnly = (items: string[]) => expectedTarget === 'local-credentials' ? (items.length ? ['凭据文件'] : []) : [...items]
  return { summary: value.summary, changed: fileOnly(value.changed), applied: fileOnly(value.applied),
    confirmation: value.confirmation, appliedCount: value.appliedCount, credentialCounts, failed: value.failed }
}

/** 配置键和凭据逐项计数；数组中的「凭据文件」只是占位，不能当成一条凭据。 */
export function restoreChangeCount(result: RestoreResult): number {
  const credentialMarker = result.changed.includes('凭据文件')
  const configKeys = result.changed.filter(key => key !== '凭据文件').length
  return configKeys + (result.credentialCounts?.changed ?? Number(credentialMarker))
}

/** 确认前不判断写入结果；没有确认值的响应才是终结结果。 */
export function restoreOutcome(result: RestoreResult): 'preview' | 'partial' | 'noChanges' | 'success' {
  if (result.confirmation) return 'preview'
  const planned = restoreChangeCount(result)
  const applied = new Set(result.applied)
  if (result.failed || result.changed.some(key => !applied.has(key)) ||
    (result.appliedCount !== undefined && result.appliedCount < planned)) return 'partial'
  if (!planned) return 'noChanges'
  return 'success'
}
