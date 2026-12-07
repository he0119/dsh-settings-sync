import { createHmac, timingSafeEqual } from 'node:crypto'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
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

const baselineGlobalSchema = z.object({
  document: z.string().refine(document => Buffer.byteLength(document) <= MAX_BYTES).nullable(),
}).strict()

/** 基准只保存在官方存储的本机记录中，不属于配置补丁。 */
export function baselineDomainSpec(name: string) {
  return defineDomain({
    name,
    version: 1,
    global: { schema: baselineGlobalSchema, initial: { document: null } },
    tables: {},
  })
}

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

/** 真实存储故障与空基准不同：读取或保存失败时都必须停止本轮同步。 */
export function createDomainBaselineStore(domain: Domain<ReturnType<typeof baselineDomainSpec>>): BaselineStore {
  return {
    async read() {
      try {
        return baselineGlobalSchema.parse(domain.global.get()).document
      } catch {
        throw new SyncError('读取自动同步基准失败。本轮未同步，请检查本机存储服务。')
      }
    },
    async write(document) {
      try {
        // 官方服务在打开记录时校验；写入前也校验，避免过大的文档持久化后无法再次打开。
        await domain.global.set(baselineGlobalSchema.parse({ document }))
      } catch {
        throw new SyncError('保存自动同步基准失败，请检查本机存储服务。')
      }
    },
  }
}
