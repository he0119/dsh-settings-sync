import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { SyncError } from './error.ts'
import { MAX_SNAPSHOT_BYTES } from './snapshot.ts'
import type { PatchConfig, SnapshotKey } from './snapshot.ts'

export type BackupDirection = 'push' | 'pull' | 'restore' | 'auto' | 'resolve'
export type BackupTarget = 'remote' | 'local-config' | 'local-credentials'

/** 仅记录实际受影响的条目和允许同步的键；恢复时比较两段的差异，不替换整个配置。 */
export interface BackupConfigEntry {
  id: string
  before: PatchConfig
  after: PatchConfig
}

/** 只由宿主构造；原值不会出现在浏览器返回的元数据里。null 明确表示尚无该文件。 */
export type BackupInput = { direction: BackupDirection; changed: number } & (
  | { target: 'remote'; before: Buffer | null; after: Buffer | null }
  | { target: 'local-config'; entries: readonly BackupConfigEntry[] }
  | { target: 'local-credentials'; before: string | null; after: string | null }
)

export interface BackupMetadata {
  id: string
  createdAt: string
  direction: BackupDirection
  target: BackupTarget
  changed: number
}

export type BackupRecord = BackupMetadata & BackupInput

export interface BackupList {
  backups: BackupMetadata[]
  /** 同一目标下使用了旧密钥、当前无法打开的记录数量。 */
  unavailable: number
}

export interface BackupStore {
  save(key: SnapshotKey, scope: string, input: BackupInput): Promise<BackupMetadata>
  list(key: SnapshotKey, scope: string): Promise<BackupList>
  read(key: SnapshotKey, scope: string, id: string): Promise<BackupRecord>
}

/** 所有目标和密钥共用上限，换同步目标或密钥也不会让备份无限增长。 */
export const MAX_BACKUP_RECORDS = 20
export const MAX_BACKUP_BYTES = 2 * 1024 * 1024
export const MAX_BACKUP_TOTAL_BYTES = 16 * 1024 * 1024

const MAGIC = Buffer.from('DSH-settings-sync/backup/1\n')
const KEY_TAG_BYTES = 16
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const PREFIX_BYTES = MAGIC.length + KEY_TAG_BYTES + IV_BYTES + AUTH_TAG_BYTES
const ID = /^[0-9a-f]{32}$/
const ENTRY_ID = /^[A-Za-z0-9_@][A-Za-z0-9_@/.-]{0,99}$/
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const IO_ERROR = '无法读取或保存本机备份。请检查本机存储后端及剩余空间后重试。'
const DATA_ERROR = '本机备份内容无效，无法安全保存或恢复。'
const CORRUPT = '本机备份校验失败。备份可能已损坏，不能恢复。'
const OLD_KEY = '本机备份使用了其他同步密钥，当前密钥无法打开。'
const TOO_LARGE = '单条本机备份超过 2 MiB。'
const NOT_FOUND = '找不到此同步目标下的本机备份，可能已被清理。请重新查看备份列表。'

type KeyContext = { scope: string; key: Buffer; tag: Buffer }

function keyContext(key: SnapshotKey, scope: string): KeyContext {
  if (!Buffer.isBuffer(key) || key.length !== 32 || typeof scope !== 'string' || !scope || Buffer.byteLength(scope) > 16 * 1024) {
    throw new SyncError('本机备份的同步目标或密钥无效。')
  }
  // 存储中的记录索引只有目标指纹和随机 ID。备份密钥与原快照密钥用途隔离，每个同步目标也使用不同的备份密钥。
  const digest = createHash('sha256').update(scope).digest()
  const derived = Buffer.from(hkdfSync('sha256', key, digest, MAGIC, 32))
  const tag = createHmac('sha256', derived).update('backup-key-id').digest().subarray(0, KEY_TAG_BYTES)
  return { scope: digest.toString('hex'), key: derived, tag }
}

function aad(context: KeyContext, id: string) {
  // 认证目标、备份 ID 和密钥指纹，拷贝到其他目标或更换 ID 不能绕过校验。
  return Buffer.concat([MAGIC, context.tag, Buffer.from(context.scope, 'hex'), Buffer.from(id, 'hex')])
}

function object(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function validValue(value: unknown, depth = 0): boolean {
  if (depth > 100) return false
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) {
    for (const child of value) if (!validValue(child, depth + 1)) return false
    return true
  }
  if (!object(value)) return false
  if (Object.keys(value).length === 1 && typeof value.__jsExpr === 'string') return false
  return Object.entries(value).every(([name, child]) => name !== '__proto__' && validValue(child, depth + 1))
}

function config(value: unknown): value is PatchConfig {
  return object(value) && validValue(value)
}

function entries(value: unknown): value is BackupConfigEntry[] {
  if (!Array.isArray(value) || !value.length) return false
  const ids = new Set<string>()
  for (const item of value) {
    if (!object(item) || typeof item.id !== 'string' || !ENTRY_ID.test(item.id) || ids.has(item.id) ||
      !config(item.before) || !config(item.after)) return false
    ids.add(item.id)
  }
  return true
}

function direction(value: unknown): value is BackupDirection {
  return value === 'push' || value === 'pull' || value === 'restore' || value === 'auto' || value === 'resolve'
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function text(value: unknown): value is string | null {
  return value === null || typeof value === 'string' && Buffer.byteLength(value) <= MAX_SNAPSHOT_BYTES
}

function bytes(value: unknown): value is Buffer | null {
  return value === null || Buffer.isBuffer(value) && value.length <= MAX_SNAPSHOT_BYTES
}

function metadata(record: BackupRecord): BackupMetadata {
  const { id, createdAt, direction, target, changed } = record
  return { id, createdAt, direction, target, changed }
}

function serialize(input: BackupInput, id: string, createdAt: string): Buffer {
  if (!input || !direction(input.direction) || !count(input.changed)) throw new SyncError(DATA_ERROR)
  const common = { id, createdAt, direction: input.direction, changed: input.changed }
  let payload: object
  switch (input.target) {
    case 'remote':
      if (!bytes(input.before) || !bytes(input.after)) throw new SyncError(DATA_ERROR)
      payload = { ...common, target: input.target, before: input.before?.toString('base64') ?? null, after: input.after?.toString('base64') ?? null }
      break
    case 'local-config':
      if (!entries(input.entries)) throw new SyncError(DATA_ERROR)
      payload = { ...common, target: input.target, entries: input.entries.map(({ id, before, after }) => ({ id, before, after })) }
      break
    case 'local-credentials':
      if (!text(input.before) || !text(input.after)) throw new SyncError(DATA_ERROR)
      payload = { ...common, target: input.target, before: input.before, after: input.after }
      break
    default: throw new SyncError(DATA_ERROR)
  }
  const result = Buffer.from(JSON.stringify(payload))
  if (PREFIX_BYTES + result.length > MAX_BACKUP_BYTES) throw new SyncError(TOO_LARGE)
  return result
}

function parseBytes(value: unknown): Buffer | null {
  if (value === null) return null
  if (typeof value !== 'string') throw new Error()
  // Buffer.from 容忍非法 base64 字符；这里要求准确往返，恢复时不接受截断的数据。
  const result = Buffer.from(value, 'base64')
  if (!bytes(result) || result.toString('base64') !== value) throw new Error()
  return result
}

function parse(payload: Buffer, id: string): BackupRecord {
  const value: unknown = JSON.parse(UTF8.decode(payload))
  if (!object(value) || value.id !== id || typeof value.createdAt !== 'string' ||
    new Date(value.createdAt).toISOString() !== value.createdAt || !direction(value.direction) || !count(value.changed)) throw new Error()
  const common = { id, createdAt: value.createdAt, direction: value.direction, changed: value.changed }
  switch (value.target) {
    case 'remote': return { ...common, target: value.target, before: parseBytes(value.before), after: parseBytes(value.after) }
    case 'local-config':
      if (!entries(value.entries)) throw new Error()
      return { ...common, target: value.target, entries: value.entries }
    case 'local-credentials':
      if (!text(value.before) || !text(value.after)) throw new Error()
      return { ...common, target: value.target, before: value.before, after: value.after }
    default: throw new Error()
  }
}

function seal(payload: Buffer, context: KeyContext, id: string) {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', context.key, iv)
  cipher.setAAD(aad(context, id))
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()])
  return Buffer.concat([MAGIC, context.tag, iv, cipher.getAuthTag(), encrypted])
}

/** undefined 来自其他密钥；校验失败或格式损坏则拒绝，不返回未认证的元数据。 */
function unseal(data: Buffer, context: KeyContext, id: string): BackupRecord | undefined {
  try {
    if (data.length <= PREFIX_BYTES || !data.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error()
    const tagEnd = MAGIC.length + KEY_TAG_BYTES
    const ivEnd = tagEnd + IV_BYTES
    if (!data.subarray(MAGIC.length, tagEnd).equals(context.tag)) return undefined
    const decipher = createDecipheriv('aes-256-gcm', context.key, data.subarray(tagEnd, ivEnd))
    decipher.setAAD(aad(context, id))
    decipher.setAuthTag(data.subarray(ivEnd, PREFIX_BYTES))
    return parse(Buffer.concat([decipher.update(data.subarray(PREFIX_BYTES)), decipher.final()]), id)
  } catch {
    throw new SyncError(CORRUPT)
  }
}

/** base64 表示的原加密字节数；容量上限不计编码后的额外字符。 */
function sealedBytes(sealed: string) {
  return sealed.length * 3 / 4 - (sealed.endsWith('==') ? 2 : sealed.endsWith('=') ? 1 : 0)
}

/** 存储只包含密文、随机 ID 和目标指纹；数组顺序用于清理最早保存的记录。 */
const storedRecordSchema = z.strictObject({
  id: z.string().length(32).regex(ID),
  scope: z.string().length(64).regex(/^[0-9a-f]{64}$/),
  sealed: z.string().refine(value => {
    if (value.length > Math.ceil(MAX_BACKUP_BYTES / 3) * 4) return false
    const bytes = Buffer.from(value, 'base64')
    return bytes.length > PREFIX_BYTES && bytes.length <= MAX_BACKUP_BYTES &&
      bytes.subarray(0, MAGIC.length).equals(MAGIC) && bytes.toString('base64') === value
  }),
})
type StoredRecord = z.infer<typeof storedRecordSchema>

const backupSchema = z.strictObject({
  records: z.array(storedRecordSchema).max(MAX_BACKUP_RECORDS),
}).refine(({ records }) => new Set(records.map(record => record.id)).size === records.length &&
  records.reduce((total, record) => total + sealedBytes(record.sealed), 0) <= MAX_BACKUP_TOTAL_BYTES)

export function backupDomainSpec(name: string) {
  return defineDomain({ name, version: 1, tables: {}, global: {
    schema: backupSchema, initial: { records: [] as StoredRecord[] },
  } })
}

type BackupDomain = Domain<ReturnType<typeof backupDomainSpec>>
// 官方 global.set 串行持久化单次写入；此处还要串行读、追加、裁剪这整个过程。
// 同一个领域句柄创建多个备份适配器时也共用队列。
const pending = new WeakMap<BackupDomain, Promise<void>>()

function queued<T>(domain: BackupDomain, operation: () => Promise<T>): Promise<T> {
  const result = (pending.get(domain) ?? Promise.resolve()).then(operation)
  pending.set(domain, result.then(() => {}, () => {}))
  return result
}

/** 调用方必须等待 save 成功再写入真正的同步目标。 */
export function createBackupStore(domain: BackupDomain): BackupStore {
  function load(): StoredRecord[] {
    try {
      // 官方领域在打开时校验数据，但 global.set 不校验；读取再检查一次，不接受损坏的状态。
      return backupSchema.parse(domain.global.get()).records
    } catch { throw new SyncError(IO_ERROR) }
  }

  function decode(record: StoredRecord, context: KeyContext) {
    return unseal(Buffer.from(record.sealed, 'base64'), context, record.id)
  }

  return {
    async save(key, scope, input) {
      const context = keyContext(key, scope)
      const id = randomBytes(16).toString('hex')
      const createdAt = new Date().toISOString()
      let sealed: Buffer, info: BackupMetadata
      try {
        const payload = serialize(input, id, createdAt)
        // 保存前按恢复端读法再检查一次，避免写入无法还原的输入。
        info = metadata(parse(payload, id))
        sealed = seal(payload, context, id)
      } catch (error) {
        if (error instanceof SyncError) throw error
        throw new SyncError(DATA_ERROR)
      }
      return queued(domain, async () => {
        const records = load()
        if (records.some(record => record.id === id)) throw new SyncError(IO_ERROR)
        // 同目标、同密钥的已存记录若认证失败，不允许保存新记录覆盖证据。
        for (const record of records) if (record.scope === context.scope) decode(record, context)
        let total = sealed.length + records.reduce((sum, record) => sum + sealedBytes(record.sealed), 0)
        records.push({ id, scope: context.scope, sealed: sealed.toString('base64') })
        while (records.length > MAX_BACKUP_RECORDS || total > MAX_BACKUP_TOTAL_BYTES) {
          total -= sealedBytes(records.shift()!.sealed)
        }
        // 一次写入同时追加与裁剪，后端确认持久后才返回成功，不先删旧记录。
        try { await domain.global.set({ records }) } catch { throw new SyncError(IO_ERROR) }
        return info
      })
    },
    async list(key, scope) {
      const context = keyContext(key, scope)
      return queued<BackupList>(domain, async () => {
        const backups: BackupMetadata[] = []
        let unavailable = 0
        for (const record of load().reverse()) {
          if (record.scope !== context.scope) continue
          const data = decode(record, context)
          if (data) backups.push(metadata(data))
          else unavailable++
        }
        // 只按认证过的记录时间排序，同一毫秒的记录保持保存顺序（最新在前）。
        backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        return { backups, unavailable }
      })
    },
    async read(key, scope, id) {
      if (typeof id !== 'string' || id.length !== 32 || !ID.test(id)) throw new SyncError('本机备份 ID 无效。')
      const context = keyContext(key, scope)
      return queued(domain, async () => {
        const stored = load().find(record => record.scope === context.scope && record.id === id)
        if (!stored) throw new SyncError(NOT_FOUND)
        const record = decode(stored, context)
        if (!record) throw new SyncError(OLD_KEY)
        return record
      })
    },
  }
}
