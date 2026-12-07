import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { createHmac, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** 单个同步目标最多保留这些最近记录；本机和远端分别计数。 */
export const MAX_HISTORY_RECORDS = 100
export const MAX_HISTORY_BYTES = 64 * 1024
export const MAX_HISTORY_RECORD_BYTES = 16 * 1024
export const MAX_HISTORY_CHANGES = 256
const FILE_OVERHEAD = Buffer.byteLength(JSON.stringify({ version: 1, records: [] })) - 2
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const ENTRY = /^[A-Za-z0-9_@][A-Za-z0-9_@/.-]{0,99}$/
const TARGET = /^[a-f0-9]{64}$/
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const READ_WARNING = '本机同步历史损坏或无法读取。配置与凭据不受影响。'
const WRITE_WARNING = '本机同步历史未保存。请检查历史文件及其权限；同步结果不受影响。'
const DEVICE_WARNING = '本机设备标识损坏或无法读取，本轮无法记录同步历史。'
export const REMOTE_HISTORY_WARNING = '远端同步历史格式无效，已忽略历史；配置与凭据仍可同步。'

export type HistoryDirection = 'push' | 'pull' | 'auto' | 'resolve' | 'restore'
export type HistoryResult = 'success' | 'partial' | 'failed'
export type HistoryChannel = 'web' | 'auto'
export type ChangeDirection = 'push' | 'pull'
export type HistoryAction = 'added' | 'modified' | 'deleted'

export interface HistoryDevice {
  id: string
  name: string
}

export interface HistoryChange {
  entryId: string
  path: string[]
  action: HistoryAction
  direction: ChangeDirection
}

export interface HistoryRecord {
  id: string
  time: string
  device: HistoryDevice
  direction: HistoryDirection
  result: HistoryResult
  channel?: HistoryChannel
  /** 只列已经成功写入的键，不列原值、摘要或失败原因。 */
  changes: HistoryChange[]
  /** 因数量、字节或过长路径限制而没有逐项列出的成功改动。 */
  omittedChanges: number
  /** 已尝试的配置键数量（若已知），不表示这些键全部成功。 */
  attemptedChanges?: number
  /** 只记实际写入的凭据数量，不保存凭据名称、来源或值。未知时不填。 */
  credentials?: { added: number; replaced: number }
  /** 恢复可能包含删除凭据，用单独的真实恢复数量，不把它误记为覆盖。 */
  restoredCredentials?: number
}

export interface HistoryRecordInput {
  direction: HistoryDirection
  result: HistoryResult
  channel?: HistoryChannel
  changes: readonly { id: string; path: readonly string[]; before: unknown; after: unknown; direction?: ChangeDirection }[]
  attemptedChanges?: number
  credentials?: { added: number; replaced: number }
  restoredCredentials?: number
}

export interface HistoryRead { records: HistoryRecord[]; warning?: string }

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function only(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).every(key => keys.includes(key))
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function uuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}

function name(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256 && !CONTROL.test(value)
}

function path(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 64 &&
    value.every(segment => typeof segment === 'string' && segment.length > 0 && !CONTROL.test(segment)) &&
    Buffer.byteLength(JSON.stringify(value)) <= 1024
}

function credentials(value: unknown): value is NonNullable<HistoryRecord['credentials']> {
  return object(value) && only(value, ['added', 'replaced']) && count(value.added) && count(value.replaced)
}

function change(value: unknown): value is HistoryChange {
  return object(value) && only(value, ['entryId', 'path', 'action', 'direction']) &&
    typeof value.entryId === 'string' && ENTRY.test(value.entryId) && path(value.path) &&
    (value.action === 'added' || value.action === 'modified' || value.action === 'deleted') &&
    (value.direction === 'push' || value.direction === 'pull')
}

function record(value: unknown): value is HistoryRecord {
  if (!object(value) || !only(value, ['id', 'time', 'device', 'direction', 'result', 'channel', 'changes',
    'omittedChanges', 'attemptedChanges', 'credentials', 'restoredCredentials'])) return false
  return uuid(value.id) && typeof value.time === 'string' && Number.isFinite(Date.parse(value.time)) &&
    new Date(value.time).toISOString() === value.time && object(value.device) && only(value.device, ['id', 'name']) &&
    uuid(value.device.id) && name(value.device.name) &&
    (value.direction === 'push' || value.direction === 'pull' || value.direction === 'auto' ||
      value.direction === 'resolve' || value.direction === 'restore') &&
    (value.result === 'success' || value.result === 'partial' || value.result === 'failed') &&
    (value.channel === undefined || value.channel === 'web' || value.channel === 'auto') &&
    Array.isArray(value.changes) && value.changes.length <= MAX_HISTORY_CHANGES && value.changes.every(change) &&
    count(value.omittedChanges) && (value.attemptedChanges === undefined || count(value.attemptedChanges)) &&
    (value.credentials === undefined || credentials(value.credentials)) &&
    (value.restoredCredentials === undefined || count(value.restoredCredentials)) &&
    (value.result !== 'failed' || (value.changes.length === 0 && value.omittedChanges === 0 && value.credentials === undefined && value.restoredCredentials === undefined)) &&
    Buffer.byteLength(JSON.stringify(value)) <= MAX_HISTORY_RECORD_BYTES
}

/** 严格校验而非透传未知字段，旧快照没有历史不需要走这里。 */
export function parseHistory(value: unknown): HistoryRecord[] {
  if (!Array.isArray(value) || value.length > MAX_HISTORY_RECORDS || !value.every(record) ||
    new Set(value.map(item => item.id)).size !== value.length ||
    Buffer.byteLength(JSON.stringify(value)) > MAX_HISTORY_BYTES - FILE_OVERHEAD) throw new Error(REMOTE_HISTORY_WARNING)
  return value
}

/** 只观察值是否存在来判断新增、修改、删除；绝不复制原值或凭据内容。 */
export function makeHistoryRecord(device: HistoryDevice, input: HistoryRecordInput): HistoryRecord {
  const result: HistoryRecord = {
    id: randomUUID(), time: new Date().toISOString(), device: { id: device.id, name: device.name },
    direction: input.direction, result: input.result,
    ...input.channel === undefined ? {} : { channel: input.channel },
    changes: [], omittedChanges: 0,
    ...count(input.attemptedChanges) ? { attemptedChanges: input.attemptedChanges } : {},
  }
  if (input.result === 'failed') return result
  const counts = input.credentials
  if (counts !== undefined && count(counts.added) && count(counts.replaced)) {
    result.credentials = { added: counts.added, replaced: counts.replaced }
  }
  if (count(input.restoredCredentials)) result.restoredCredentials = input.restoredCredentials
  for (const item of input.changes) {
    if (item.before === undefined && item.after === undefined) continue
    const direction = item.direction ?? (input.direction === 'restore' ? 'pull' : input.direction)
    const detail = {
      entryId: item.id, path: [...item.path], direction,
      action: item.before === undefined ? 'added' : item.after === undefined ? 'deleted' : 'modified',
    }
    if (result.changes.length >= MAX_HISTORY_CHANGES || !change(detail)) {
      result.omittedChanges++
      continue
    }
    result.changes.push(detail)
  }
  while (result.changes.length > 0 && Buffer.byteLength(JSON.stringify(result)) > MAX_HISTORY_RECORD_BYTES) {
    result.changes.pop()
    result.omittedChanges++
  }
  return result
}

/** 最新记录在前。先丢掉旧记录，再缩短最新记录的键清单（保留略去的数量）。 */
export function fitHistory(records: readonly HistoryRecord[], maxBytes = MAX_HISTORY_BYTES - FILE_OVERHEAD): HistoryRecord[] {
  const fitted = records.slice(0, MAX_HISTORY_RECORDS)
  const limit = Math.min(maxBytes, MAX_HISTORY_BYTES - FILE_OVERHEAD)
  while (fitted.length > 1 && Buffer.byteLength(JSON.stringify(fitted)) > limit) fitted.pop()
  if (fitted.length === 1 && Buffer.byteLength(JSON.stringify(fitted)) > limit) {
    const latest = { ...fitted[0], changes: [...fitted[0].changes] }
    fitted[0] = latest
    while (latest.changes.length > 0 && Buffer.byteLength(JSON.stringify(fitted)) > limit) {
      latest.changes.pop()
      latest.omittedChanges++
    }
    if (Buffer.byteLength(JSON.stringify(fitted)) > limit) return []
  }
  return fitted
}

export function appendHistory(records: readonly HistoryRecord[], latest: HistoryRecord): HistoryRecord[] {
  return fitHistory([latest, ...records.filter(item => item.id !== latest.id)])
}

/** 使用密钥区分目标，地址、用户名、密钥均不写入本机历史文件（包括文件名）。 */
export function historyTarget(url: string, username: string | undefined, key: Uint8Array): string {
  return createHmac('sha256', key).update('dsh-settings-sync/history-target/1\n')
    .update(JSON.stringify([url, username ?? ''])).digest('hex')
}

async function statIfPresent(filename: string) {
  try { return await lstat(filename) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** 私有目录及普通文件；历史不可用时只返回通用警告。 */
function privateMode(mode: number) {
  return process.platform === 'win32' || (mode & 0o077) === 0
}

function privateFile(stat: { mode: number; uid: number; nlink: number; isFile(): boolean }) {
  return stat.isFile() && stat.nlink === 1 && privateMode(stat.mode) &&
    (process.platform === 'win32' || stat.uid === process.getuid?.())
}

/** 锁文件只有进程号；拒绝链接、非普通文件和超长内容，避免读错文件。 */
async function checkLock(filename: string) {
  const stat = await statIfPresent(`${filename}.lock`)
  if (stat && (!privateFile(stat) || stat.size > 64)) throw new Error()
}

async function readPrivateFile(filename: string, maxBytes: number): Promise<unknown> {
  const before = await statIfPresent(filename)
  if (!before) return undefined
  if (!privateFile(before)) throw new Error()
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    // 原子替换期间新文件也可能在 lstat 之后出现，所以不要求 inode 相等。
    const after = await handle.stat()
    if (!privateFile(after) || after.size > maxBytes) throw new Error()
    const bytes = Buffer.alloc(maxBytes + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > maxBytes) throw new Error()
    return JSON.parse(UTF8.decode(bytes.subarray(0, length))) as unknown
  } finally { await handle.close() }
}

function deviceName(label: string | undefined, id: string) {
  const source = (label?.trim() || hostname()).replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').trim()
  // 主机名或明确传入的名字，不从用户设置、凭据或机器序列号推导。
  return [...source].slice(0, 64).join('') || `设备 ${id.slice(0, 8)}`
}

export interface HistoryStore {
  device(): Promise<{ device?: HistoryDevice; warning?: string }>
  read(target: string): Promise<HistoryRead>
  append(target: string, latest: HistoryRecord): Promise<{ warning?: string }>
}

/** 设备标识保存在本机，读取历史不联网。损坏文件原样保留，不拦截配置和凭据同步。 */
export function createHistoryStore(directory: string, label?: string): HistoryStore {
  const root = resolve(directory)
  const deviceFile = join(root, 'device.json')
  async function checkDirectory(create: boolean) {
    const parents: string[] = []
    for (let path = root; dirname(path) !== path; path = dirname(path)) parents.push(path)
    for (const path of parents.reverse()) {
      let stat = await statIfPresent(path)
      if (!stat) {
        if (!create) return false
        try { await mkdir(path, { mode: 0o700 }) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        stat = await lstat(path)
      }
      if (!stat.isDirectory() || (path === root && (!privateMode(stat.mode) ||
          (process.platform !== 'win32' && stat.uid !== process.getuid?.())))) throw new Error()
    }
    return true
  }
  function targetFile(target: string) {
    if (!TARGET.test(target)) throw new Error()
    return join(root, `history-${target}.json`)
  }
  async function readRecords(filename: string) {
    const value = await readPrivateFile(filename, MAX_HISTORY_BYTES)
    if (value === undefined) return []
    if (!object(value) || !only(value, ['version', 'records']) || value.version !== 1) throw new Error()
    return parseHistory(value.records)
  }
  return {
    async device() {
      try {
        await checkDirectory(true)
        await checkLock(deviceFile)
        return await withFileLock(deviceFile, async () => {
          const saved = await readPrivateFile(deviceFile, 1024)
          let id: string
          if (saved === undefined) {
            id = randomUUID()
            await writeFileAtomic(deviceFile, JSON.stringify({ version: 1, id }), { mode: 0o600, dirMode: 0o700 })
          } else {
            if (!object(saved) || !only(saved, ['version', 'id']) || saved.version !== 1 || !uuid(saved.id)) throw new Error()
            id = saved.id
          }
          return { device: { id, name: deviceName(label, id) } }
        })
      } catch { return { warning: DEVICE_WARNING } }
    },
    async read(target) {
      try {
        const filename = targetFile(target)
        return { records: await checkDirectory(false) ? await readRecords(filename) : [] }
      } catch { return { records: [], warning: READ_WARNING } }
    },
    async append(target, latest) {
      try {
        const filename = targetFile(target)
        if (!record(latest)) throw new Error()
        await checkDirectory(true)
        await checkLock(filename)
        await withFileLock(filename, async () => {
          const existing = await readRecords(filename)
          const next = appendHistory(existing, latest)
          await writeFileAtomic(filename, JSON.stringify({ version: 1, records: next }), { mode: 0o600, dirMode: 0o700 })
        })
        return {}
      } catch { return { warning: WRITE_WARNING } }
    },
  }
}
