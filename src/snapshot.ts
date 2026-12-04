import { SyncError } from './error.ts'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { assertSyncable } from './patch-view.ts'
import type { PatchConfig } from './patch-view.ts'

export type { PatchConfig } from './patch-view.ts'

/** 加密快照的大小上限。 */
export const MAX_SNAPSHOT_BYTES = 256 * 1024
const HEADER = Buffer.from('DSH-settings-sync/2\n')
const LEGACY_HEADER = Buffer.from('DSH-settings-sync/1\n')
const IV_LENGTH = 12
const TAG_LENGTH = 16
const ENTRY_ID = /^[A-Za-z0-9_@][A-Za-z0-9_@/.-]{0,99}$/

export type SnapshotKey = Buffer<ArrayBuffer>

export function encryptionKey(secret: string | undefined): SnapshotKey {
  if (secret === undefined || !/^[0-9a-fA-F]{64}$/.test(secret)) {
    throw new SyncError('同步密钥需要是 64 位十六进制字符。请检查两台设备的密钥配置。')
  }
  return Buffer.from(secret, 'hex')
}

function isEntry(value: unknown): value is [string, PatchConfig] {
  if (!Array.isArray(value) || value.length !== 2) return false
  const [id, config] = value as [unknown, unknown]
  if (typeof id !== 'string' || !ENTRY_ID.test(id)) return false
  return typeof config === 'object' && config !== null && !Array.isArray(config)
}

export function encodeSnapshot(entries: ReadonlyMap<string, PatchConfig>, key: SnapshotKey) {
  if (!entries.size) throw new SyncError('没有可同步的配置。')
  const pairs = [...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  for (const [id, config] of pairs) {
    if (!ENTRY_ID.test(id)) throw new SyncError('快照里的条目 ID 无效。')
    assertSyncable(config)
  }
  const plaintext = JSON.stringify(pairs)
  if (HEADER.length + IV_LENGTH + TAG_LENGTH + Buffer.byteLength(plaintext) > MAX_SNAPSHOT_BYTES) {
    throw new SyncError('配置快照超过 256 KiB。请把不参与同步的条目设为仅本机。')
  }
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(HEADER)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([HEADER, iv, cipher.getAuthTag(), encrypted])
}

export function decodeSnapshot(bytes: Buffer, key: SnapshotKey) {
  if (bytes.subarray(0, LEGACY_HEADER.length).equals(LEGACY_HEADER)) {
    throw new SyncError('远端快照由旧版本上传，当前版本读不了。请两台设备都升级后重新上传一次。')
  }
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
    return new Map(entries)
  } catch {
    throw new SyncError('无法读取远端快照。请检查密钥是否相同，以及文件是否由本插件生成。')
  }
}
