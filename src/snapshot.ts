import { SyncError } from './error.ts'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { DOCUMENT_VERSION, parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import { stringify } from 'yaml'
import { assertSyncable } from './patch-view.ts'
import type { PatchConfig } from './patch-view.ts'

export type { PatchConfig } from './patch-view.ts'

/** 加密快照的大小上限。配置和凭据同在一份快照里，所以凭据也受这个上限约束。 */
export const MAX_SNAPSHOT_BYTES = 256 * 1024
const HEADER = Buffer.from('DSH-settings-sync/2\n')
const LEGACY_HEADER = Buffer.from('DSH-settings-sync/1\n')
const IV_LENGTH = 12
const TAG_LENGTH = 16
const ENTRY_ID = /^[A-Za-z0-9_@][A-Za-z0-9_@/.-]{0,99}$/

export type SnapshotKey = Buffer<ArrayBuffer>

/** 一份快照里的凭据：和本机凭据文件同一套结构，只是存在远端。 */
export interface SnapshotCredentials {
  refs: Record<string, string>
  records: Record<string, unknown>
}

/** 上传时交给 encodeSnapshot 的内容：配置条目和凭据。 */
export interface SnapshotContents {
  entries: ReadonlyMap<string, PatchConfig>
  credentials: SnapshotCredentials
}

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

/** 凭据部分按本机凭据文件的格式校验一遍，避免把读不回来的内容写进快照。 */
function checkCredentials(credentials: unknown): SnapshotCredentials {
  if (typeof credentials !== 'object' || credentials === null || Array.isArray(credentials)) {
    throw new SyncError('快照里的凭据不是可读取的对象。')
  }
  const { refs, records } = credentials as SnapshotCredentials
  if (typeof refs !== 'object' || refs === null || typeof records !== 'object' || records === null) {
    throw new SyncError('快照里的凭据不是可读取的对象。')
  }
  try {
    parseCredentialsDocument(stringify({ version: DOCUMENT_VERSION, refs, records }), 'snapshot')
  } catch {
    throw new SyncError('快照里的凭据格式无效。')
  }
  return { refs, records }
}

export function emptyCredentials(): SnapshotCredentials {
  return { refs: {}, records: {} }
}

export function encodeSnapshot(contents: SnapshotContents, key: SnapshotKey) {
  const { entries, credentials } = contents
  const pairs = [...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  for (const [id, config] of pairs) {
    if (!ENTRY_ID.test(id)) throw new SyncError('快照里的条目 ID 无效。')
    assertSyncable(config)
  }
  if (!pairs.length && !Object.keys(credentials.refs).length && !Object.keys(credentials.records).length) {
    throw new SyncError('没有可同步的配置或凭据。')
  }
  const plaintext = JSON.stringify({ entries: pairs, credentials: checkCredentials(credentials) })
  if (HEADER.length + IV_LENGTH + TAG_LENGTH + Buffer.byteLength(plaintext) > MAX_SNAPSHOT_BYTES) {
    throw new SyncError('同步快照超过 256 KiB。请把不参与同步的条目设为仅本机。')
  }
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(HEADER)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([HEADER, iv, cipher.getAuthTag(), encrypted])
}

/** 解出快照里的配置条目和凭据。 */
export function decodeSnapshot(bytes: Buffer, key: SnapshotKey): { entries: Map<string, PatchConfig>; credentials: SnapshotCredentials } {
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
    const document: unknown = JSON.parse(plaintext.toString())
    if (typeof document !== 'object' || document === null) throw new Error()
    const { entries, credentials } = document as { entries: unknown; credentials?: unknown }
    if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error()
    return { entries: new Map(entries), credentials: checkCredentials(credentials ?? emptyCredentials()) }
  } catch (error) {
    if (error instanceof SyncError) throw error
    throw new SyncError('无法读取远端快照。请检查密钥是否相同，以及文件是否由本插件生成。')
  }
}
