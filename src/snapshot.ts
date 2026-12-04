import { SyncError } from './error.ts'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { fieldSelector, scalar } from './settings-fields.ts'
import type { SnapshotValue } from './settings-fields.ts'
export type { SnapshotValue } from './settings-fields.ts'

export const MAX_SNAPSHOT_BYTES = 256 * 1024
const HEADER = Buffer.from('DSH-settings-sync/1\n')
const IV_LENGTH = 12
const TAG_LENGTH = 16

export type SnapshotKey = Buffer<ArrayBuffer>

export function validateFields(fields: readonly string[]) {
  if (!fields.length) {
    throw new SyncError('请先选择并保存要同步的字段。')
  }
  const names = new Set(fields)
  if (names.size !== fields.length) {
    throw new SyncError('同步字段清单包含重复字段。')
  }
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
  const plaintext = JSON.stringify([...entries.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  if (HEADER.length + IV_LENGTH + TAG_LENGTH + Buffer.byteLength(plaintext) > MAX_SNAPSHOT_BYTES) {
    throw new SyncError('快照超过 256 KiB。请减少同步字段或缩短文本。')
  }
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(HEADER)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([HEADER, iv, cipher.getAuthTag(), encrypted])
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
