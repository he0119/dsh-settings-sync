import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { SyncError } from './error.ts'
import type { PatchValue } from './patch-view.ts'
import type { SnapshotKey } from './snapshot.ts'

/** false = 尚未确认，null = 已知不存在，字符串 = 已确认的值的加密摘要。 */
export type BaselineValue = string | null | false
export interface BaselineEntry {
  /** 两边都曾见到这个条目；未列出的键才可以推断为之前不存在。 */
  complete: boolean
  values: Map<string, BaselineValue>
}
export type Baseline = Map<string, BaselineEntry>

/** 存储层只收发已经签名的摘要文档，不接触同步密钥或配置原值。 */
export interface BaselineStore {
  read(): Promise<string | null>
  write(document: string): Promise<void>
}

const VERSION = 1
const HEX = /^[0-9a-f]{64}$/
const MAX_BYTES = 32 * 1024 * 1024
export const EMPTY_BASELINE = JSON.stringify({ version: VERSION, empty: true })

/** 对象键顺序不影响比较；数组的顺序和 JSON 值的类型仍然有意义。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const data = value as Record<string, unknown>
    return `{${Object.keys(data).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(data[key])}`).join(',')}}`
  }
  throw new SyncError('同步基准只支持可表示为 JSON 的配置值。请检查配置。')
}

function mac(key: SnapshotKey, purpose: string, value: unknown) {
  return createHmac('sha256', key).update(`DSH-settings-sync/baseline/${VERSION}/${purpose}\0`).update(canonicalJson(value)).digest('hex')
}

export function baselineScope(key: SnapshotKey, url: string, username: string | undefined,
  localOnly: readonly string[], filterIdentity: unknown) {
  return mac(key, 'scope', [url, username ?? '', localOnly, filterIdentity ?? null])
}

export function baselineDigest(key: SnapshotKey, scope: string, id: string, path: string, value: PatchValue | undefined) {
  // 不存在不等于 JSON null。路径也参与摘要，避免从同一文件看出不同键使用相同值。
  return value === undefined ? null : mac(key, 'value', [scope, id, path, value])
}

export function encodeBaseline(baseline: Baseline, key: SnapshotKey, scope: string): string {
  const entries = [...baseline].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, entry]) =>
    [id, entry.complete, [...entry.values].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)])
  const data = { version: VERSION, scope, entries }
  return JSON.stringify({ ...data, tag: mac(key, 'document', data) })
}

/** 损坏或旧格式不可信；另一同步目标同样不可借用之前的摘要。 */
export function decodeBaseline(document: string | null, key: SnapshotKey, scope: string): { baseline: Baseline; invalid?: true; different?: true } {
  const empty = () => new Map<string, BaselineEntry>()
  if (document === null || document === EMPTY_BASELINE) return { baseline: empty() }
  try {
    const { version, scope: storedScope, entries, tag } = JSON.parse(document)
    if (version !== VERSION || typeof storedScope !== 'string' || !HEX.test(storedScope) ||
      typeof tag !== 'string' || !HEX.test(tag) || !Array.isArray(entries)) throw new Error()
    if (storedScope !== scope) return { baseline: empty(), different: true }
    const expected = mac(key, 'document', { version, scope, entries })
    if (!timingSafeEqual(Buffer.from(tag, 'hex'), Buffer.from(expected, 'hex'))) throw new Error()
    const baseline = empty()
    for (const item of entries) {
      if (!Array.isArray(item) || item.length !== 3) throw new Error()
      const [id, complete, values] = item
      if (typeof id !== 'string' || typeof complete !== 'boolean' || !Array.isArray(values) || baseline.has(id)) throw new Error()
      const map = new Map<string, BaselineValue>()
      for (const pair of values) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error()
        const [path, value] = pair
        if (typeof path !== 'string' || map.has(path) ||
          !(value === false || value === null || (typeof value === 'string' && HEX.test(value)))) throw new Error()
        map.set(path, value)
      }
      baseline.set(id, { complete, values: map })
    }
    return { baseline }
  } catch { return { baseline: empty(), invalid: true } }
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function checkPrivate(stat: { mode: number; uid: number }) {
  if (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))) {
    throw new Error('state permissions')
  }
}

/** 目录须是本插件独占的私有状态目录，文件固定为 baseline.json，不存到补丁或快照中。 */
export function createFileBaselineStore(directory: string): BaselineStore {
  const filename = join(directory, 'baseline.json')
  async function checkDirectoryAt(path: string, create: boolean) {
    if (create) {
      try { await mkdir(path, { mode: 0o700 }) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    const stat = await lstat(path)
    if (!stat.isDirectory()) throw new Error('not a state directory')
    checkPrivate(stat)
  }
  async function checkDirectory(create: boolean) {
    // 这两层是本插件的私有状态目录，不能经过符号链接，也不把权限宽松的目录当作自己的。
    await checkDirectoryAt(dirname(directory), create)
    await checkDirectoryAt(directory, create)
  }
  return {
    async read() {
      try {
        await checkDirectory(false)
        const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const stat = await file.stat()
          if (!stat.isFile()) throw new Error('not a state file')
          checkPrivate(stat)
          if (stat.size > MAX_BYTES) return '' // 过大的文档和损坏文档一样处理。
          const chunks: Buffer[] = []
          let total = 0
          for (;;) {
            const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_BYTES + 1 - total))
            const { bytesRead } = await file.read(chunk)
            if (!bytesRead) break
            total += bytesRead
            if (total > MAX_BYTES) return ''
            chunks.push(chunk.subarray(0, bytesRead))
          }
          return Buffer.concat(chunks, total).toString('utf8')
        } finally { await file.close() }
      } catch (error) {
        if (missing(error)) return null
        throw new SyncError('读取自动同步基准失败。本轮未同步，请检查本机状态目录和文件权限。')
      }
    },
    async write(document) {
      const temporary = join(directory, `baseline-${randomUUID()}.tmp`)
      let created = false
      try {
        if (Buffer.byteLength(document) > MAX_BYTES) throw new Error('state too large')
        await checkDirectory(true)
        const file = await open(temporary, 'wx', 0o600)
        created = true
        try {
          await file.writeFile(document, 'utf8')
          await file.sync()
        } finally { await file.close() }
        await rename(temporary, filename)
        created = false
        if (process.platform !== 'win32') {
          const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
          try { await dir.sync() } finally { await dir.close() }
        }
      } catch {
        throw new SyncError('保存自动同步基准失败，请检查本机状态目录和文件权限。')
      } finally { if (created) await unlink(temporary).catch(() => {}) }
    },
  }
}
