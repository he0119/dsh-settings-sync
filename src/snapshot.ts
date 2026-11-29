import { SyncError } from './error.ts'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export const MAX_SNAPSHOT_BYTES = 256 * 1024
const MAX_FIELDS = 128
const HEADER = Buffer.from('DSH-settings-sync/1\n')
const IV_LENGTH = 12
const TAG_LENGTH = 16
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

export type SnapshotValue = boolean | number | string
export type SnapshotKey = Buffer<ArrayBuffer>

export function fieldSelector(selector: string) {
  const [namespace, field, ...rest] = selector.split(':')
  const path = field?.split('.') ?? []
  if (rest.length || !path.length || path.length > 8 ||
      ![namespace, ...path].every(key => IDENTIFIER.test(key) && !BLOCKED_KEYS.has(key))) {
    throw new SyncError('同步字段格式无效。请使用「插件条目 ID:字段名」，嵌套字段用点分隔。')
  }
  return { selector, namespace, path }
}

export function scalar(value: unknown): value is SnapshotValue {
  return typeof value === 'boolean' || Number.isFinite(value) ||
    (typeof value === 'string' && Buffer.byteLength(value) <= 4096)
}

export function validateFields(fields: readonly string[]) {
  if (!fields.length || fields.length > MAX_FIELDS || new Set(fields).size !== fields.length) {
    throw new SyncError('sync.fields 需要 1 至 128 个不同的字段。')
  }
  const names = new Set(fields)
  const selected = [...names].sort().map(fieldSelector)
  for (const { namespace, path } of selected) {
    if (path.slice(1).some((_, i) => names.has(`${namespace}:${path.slice(0, i + 1).join('.')}`))) {
      throw new SyncError('sync.fields 不能同时选择一个字段及其子字段。')
    }
  }
  return selected
}

export function encryptionKey(secret: string | undefined): SnapshotKey {
  if (secret === undefined || !/^[0-9a-fA-F]{64}$/.test(secret)) {
    throw new SyncError('同步密钥需要是 64 位十六进制字符。请检查两台设备的密钥配置。')
  }
  return Buffer.from(secret, 'hex')
}

export function encodeSnapshot(entries: ReadonlyMap<string, SnapshotValue>, key: SnapshotKey) {
  validateFields([...entries.keys()])
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(HEADER)
  const plaintext = JSON.stringify([...entries.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const bytes = Buffer.concat([HEADER, iv, cipher.getAuthTag(), encrypted])
  if (bytes.length > MAX_SNAPSHOT_BYTES) throw new SyncError('快照超过 256 KiB。请减少同步字段或缩短文本。')
  return bytes
}

function isEntry(pair: unknown): pair is [string, SnapshotValue] {
  return Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && scalar(pair[1])
}

export function decodeSnapshot(bytes: Buffer, key: SnapshotKey) {
  try {
    const offset = HEADER.length + IV_LENGTH + TAG_LENGTH
    if (bytes.length <= offset || bytes.length > MAX_SNAPSHOT_BYTES ||
        !bytes.subarray(0, HEADER.length).equals(HEADER)) throw new Error()
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(HEADER.length, HEADER.length + IV_LENGTH))
    decipher.setAAD(HEADER)
    decipher.setAuthTag(bytes.subarray(HEADER.length + IV_LENGTH, offset))
    const plaintext = Buffer.concat([decipher.update(bytes.subarray(offset)), decipher.final()])
    const entries: unknown = JSON.parse(plaintext.toString())
    if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error()
    validateFields(entries.map(([name]) => name))
    return new Map(entries)
  } catch {
    throw new SyncError('无法读取远端快照。请检查密钥是否相同，以及文件是否由本插件生成。')
  }
}
