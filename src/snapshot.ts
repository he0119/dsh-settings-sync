import { SyncError } from './error.ts'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { DOCUMENT_VERSION, parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import { stringify } from 'yaml'
import { assertSyncable } from './patch-view.ts'
import type { PatchConfig } from './patch-view.ts'
import { fitHistory, parseHistory, REMOTE_HISTORY_WARNING } from './history.ts'
import type { HistoryRecord } from './history.ts'

export type { PatchConfig } from './patch-view.ts'

/** 加密快照的大小上限。配置和凭据同在一份快照里，所以凭据也受这个上限约束。 */
export const MAX_SNAPSHOT_BYTES = 256 * 1024
const HEADER = Buffer.from('DSH-settings-sync/1\n')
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
  /** 可选字段仍在 v1 的密文里。旧客户端能读取配置、但重新上传时可能丢掉历史。 */
  history?: readonly HistoryRecord[]
}

export interface DecodedSnapshot {
  entries: Map<string, PatchConfig>
  credentials: SnapshotCredentials
  history?: HistoryRecord[]
  historyWarning?: string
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

export function encodeSnapshot(contents: SnapshotContents, key: SnapshotKey, onHistoryWarning?: (warning: string) => void) {
  const { entries, credentials, history } = contents
  const pairs = [...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  for (const [id, config] of pairs) {
    if (!ENTRY_ID.test(id)) throw new SyncError('快照里的条目 ID 无效。')
    assertSyncable(config)
  }
  if (!pairs.length && !Object.keys(credentials.refs).length && !Object.keys(credentials.records).length) {
    throw new SyncError('没有可同步的配置或凭据。')
  }
  const base = { entries: pairs, credentials: checkCredentials(credentials) }
  let plaintext = JSON.stringify(base)
  const available = MAX_SNAPSHOT_BYTES - HEADER.length - IV_LENGTH - TAG_LENGTH - Buffer.byteLength(plaintext)
  if (available < 0) {
    throw new SyncError('同步快照超过 256 KiB。请把不参与同步的条目设为仅本机。')
  }
  if (history !== undefined) {
    // 即使快照已接近上限，也不能为了历史而拒绝本来可以上传的配置和凭据。
    try {
      const checked = parseHistory(history)
      const fitted = fitHistory(checked, available - Buffer.byteLength(',"history":'))
      if (fitted.length > 0) {
        plaintext = `${plaintext.slice(0, -1)},"history":${JSON.stringify(fitted)}}`
      }
      if (fitted.length !== checked.length || fitted[0]?.omittedChanges !== checked[0]?.omittedChanges) {
        onHistoryWarning?.(fitted.length ? '远端快照空间不足，已缩减同步历史。' :
          '远端快照空间不足，本轮未携带同步历史；配置与凭据仍可上传。')
      }
    } catch {
      onHistoryWarning?.(REMOTE_HISTORY_WARNING)
    }
  }
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(HEADER)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([HEADER, iv, cipher.getAuthTag(), encrypted])
}

/** 解出快照里的配置条目和凭据。 */
export function decodeSnapshot(bytes: Buffer, key: SnapshotKey): DecodedSnapshot {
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
    const { entries, credentials, history } = document as { entries: unknown; credentials?: unknown; history?: unknown }
    if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error()
    const result: DecodedSnapshot = { entries: new Map(entries), credentials: checkCredentials(credentials ?? emptyCredentials()) }
    if (Object.hasOwn(document, 'history')) {
      try { result.history = parseHistory(history) } catch { result.historyWarning = REMOTE_HISTORY_WARNING }
    }
    return result
  } catch (error) {
    if (error instanceof SyncError) throw error
    throw new SyncError('无法读取远端快照。请检查密钥是否相同，以及文件是否由本插件生成。')
  }
}
