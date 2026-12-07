import { SyncError } from './error.ts'

/**
 * 配置补丁里的一段值：YAML 解析后的普通数据。
 * 数组整体当作一个叶子（{@link flattenConfig} 不展开下标）。
 */
export type PatchValue = null | boolean | number | string | PatchValue[] | { [key: string]: PatchValue }

/** 一个条目的 `config:` 段。 */
export type PatchConfig = Record<string, PatchValue>

/** 内部路径分隔符：YAML 键里几乎不会出现，避免用点号时与键名里的点混淆。 */
const SEP = '\u001f'

export function isPlainObject(value: unknown): value is Record<string, PatchValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function cloneValue(value: PatchValue): PatchValue {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (isPlainObject(value)) {
    const result: PatchConfig = {}
    for (const [key, child] of Object.entries(value)) result[key] = cloneValue(child)
    return result
  }
  return value
}

/** 是否是 `!!js` 表达式解析出来的形状（`{ __jsExpr: "..." }`）。 */
function isExpression(value: PatchValue): value is { __jsExpr: string } {
  return isPlainObject(value) && Object.keys(value).length === 1 && typeof value.__jsExpr === 'string'
}

/** 子树里是否含有 `!!js` 表达式。表达式可能引用本机路径或环境变量，默认不跨机器搬运。 */
export function hasExpression(value: PatchValue): boolean {
  if (isExpression(value)) return true
  if (Array.isArray(value)) return value.some(hasExpression)
  if (isPlainObject(value)) return Object.values(value).some(hasExpression)
  return false
}

/** 丢掉子树里含 `!!js` 表达式的键。 */
export function stripExpressions(config: PatchConfig): PatchConfig {
  const result: PatchConfig = {}
  for (const [key, value] of Object.entries(config)) {
    if (hasExpression(value)) continue
    result[key] = isPlainObject(value) ? stripExpressions(value) : cloneValue(value)
  }
  return result
}

function removeAt(config: PatchConfig, path: readonly string[], depth = 0): void {
  const key = path[depth]
  if (key === undefined) return
  if (depth === path.length - 1) {
    Reflect.deleteProperty(config, key)
    return
  }
  const child = config[key]
  if (!isPlainObject(child)) return
  removeAt(child, path, depth + 1)
  if (Object.keys(child).length === 0) Reflect.deleteProperty(config, key)
}

/** 按路径移除子树（就地修改传入的副本）。 */
export function stripPaths(config: PatchConfig, paths: readonly (readonly string[])[]): PatchConfig {
  const result = cloneValue(config) as PatchConfig
  for (const path of paths) {
    if (path.length) removeAt(result, path)
  }
  return result
}

/** 路径段列表拼成内部键。 */
export function pathKey(path: readonly string[]): string {
  return path.join(SEP)
}

export function splitKey(key: string): string[] {
  return key.split(SEP)
}

/** 把一段配置展开成「叶子路径 → 值」。数组、标量都是叶子；空对象不产生叶子。 */
export function flattenConfig(config: PatchValue, prefix: string[] = [], out = new Map<string, PatchValue>()): Map<string, PatchValue> {
  if (isPlainObject(config) && Object.keys(config).length > 0) {
    for (const [key, child] of Object.entries(config)) flattenConfig(child, [...prefix, key], out)
    return out
  }
  if (isPlainObject(config)) return out
  out.set(pathKey(prefix), cloneValue(config))
  return out
}

export function deepEqual(left: PatchValue | undefined, right: PatchValue | undefined): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => deepEqual(item, right[index]))
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)])
    for (const key of keys) {
      if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) return false
      if (!deepEqual(left[key], right[key])) return false
    }
    return true
  }
  return false
}

export function getPath(config: PatchConfig, path: readonly string[]): PatchValue | undefined {
  let current: PatchValue = config
  for (const key of path) {
    if (!isPlainObject(current) || !Object.hasOwn(current, key)) return undefined
    current = current[key]
  }
  return current
}

/** 深合并：对象逐键合并，其它值（含数组）由后者整体替换。 */
export function mergeConfig(base: PatchValue | undefined, overlay: PatchValue): PatchValue {
  if (!isPlainObject(base) || !isPlainObject(overlay)) return cloneValue(overlay)
  const result: PatchConfig = {}
  for (const [key, value] of Object.entries(base)) result[key] = cloneValue(value)
  for (const [key, value] of Object.entries(overlay)) {
    const current = result[key]
    result[key] = isPlainObject(current) && isPlainObject(value) ? mergeConfig(current, value) : cloneValue(value)
  }
  return result
}

/** 写回一个叶子路径（`value` 为 undefined 时删除该键）。 */
export function setPath(config: PatchConfig, path: readonly string[], value: PatchValue | undefined): PatchConfig {
  const result = cloneValue(config) as PatchConfig
  if (!path.length) return result
  if (value === undefined) {
    removeAt(result, path)
    return result
  }
  let parent = result
  for (const key of path.slice(0, -1)) {
    const child = parent[key]
    if (!isPlainObject(child)) parent[key] = {}
    parent = parent[key] as PatchConfig
  }
  const leaf = path.at(-1) as string
  parent[leaf] = cloneValue(value)
  return result
}

export interface ConfigChangeDetail {
  path: string[]
  before: PatchValue | undefined
  after: PatchValue | undefined
}

/** 逐叶子比较两段配置；返回需要写入的路径。 */
export function diffConfig(current: PatchConfig, target: PatchConfig): ConfigChangeDetail[] {
  const left = flattenConfig(current)
  const right = flattenConfig(target)
  const changes: ConfigChangeDetail[] = []
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const before = left.get(key)
    const after = right.get(key)
    if (deepEqual(before, after)) continue
    changes.push({ path: splitKey(key), before, after })
  }
  return changes.sort((a, b) => pathKey(a.path) < pathKey(b.path) ? -1 : pathKey(a.path) > pathKey(b.path) ? 1 : 0)
}

/** 预览里的值描述：文本与数组不打印内容，避免把配置正文带出预览界面。 */
export function displayValue(value: PatchValue | undefined): string {
  if (value === undefined) return '未设置'
  if (Array.isArray(value)) return `列表（${value.length} 项）`
  if (typeof value === 'string') return '文本值'
  if (value === null) return 'null'
  if (typeof value === 'object') return '对象'
  return String(value)
}

/** 校验一段配置能不能进快照：必须是普通对象，且不能带表达式。 */
export function assertSyncable(config: PatchConfig) {
  if (!isPlainObject(config)) throw new SyncError('配置内容不是可同步的对象。')
  if (hasExpression(config)) throw new SyncError('配置里含 !!js 表达式，不能同步。')
}

/** 按叶子路径裁剪配置树；必须遍历对象，才能在排除的分组里保留更具体的放回规则。 */
export function stripWhere(config: PatchConfig, keep: (path: string[]) => boolean): PatchConfig {
  function walk(value: PatchConfig, prefix: string[]): PatchConfig {
    const result: PatchConfig = {}
    for (const [key, child] of Object.entries(value)) {
      const path = [...prefix, key]
      if (isPlainObject(child)) {
        const nested = walk(child, path)
        if (Object.keys(nested).length) result[key] = nested
      } else if (keep(path)) result[key] = cloneValue(child)
    }
    return result
  }
  return walk(config, [])
}
function arrayPreview(value: PatchValue[]): string {
  const ids = value.map(item => isPlainObject(item) && typeof item.id === 'string' ? item.id : undefined)
  if (value.length > 0 && ids.every(id => id !== undefined)) return `${value.length} 项：${ids.join('、')}`
  if (value.every(item => item === null || typeof item !== 'object')) {
    return `${value.length} 项：${value.map(item => String(item)).join('、')}`
  }
  return JSON.stringify(value) ?? ''
}

/** 同步范围里显示的一行值：折成单行、截断；对象用 JSON，数组取 id 或直接列元素。 */
export function previewValue(value: PatchValue | undefined, limit = 300): string {
  if (value === undefined) return ''
  const raw = Array.isArray(value) ? arrayPreview(value) : typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  const characters = [...oneLine]
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : oneLine
}
