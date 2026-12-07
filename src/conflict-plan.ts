import { SyncError } from './error.ts'
import { isPrefix } from './local-only.ts'
import { deepEqual, displayValue, getPath, hasExpression, isPlainObject } from './patch-view.ts'
import type { PatchConfig, PatchValue } from './patch-view.ts'

export interface ConflictPath {
  id: string
  path: readonly string[]
}

/** 一行代表一次完整决定。对象和标量互换时，行代表整个发生类型变化的分组。 */
export interface ConflictDifference {
  id: string
  path: string[]
  local: string
  remote: string
  canPush: boolean
  canPull: boolean
}

export interface ConflictChoice {
  id: string
  path: string[]
  side: 'local' | 'remote'
}

export interface ConflictChange {
  id: string
  path: string[]
  before: PatchValue | undefined
  after: PatchValue | undefined
}

export interface ConflictPlanInput {
  local: ReadonlyMap<string, PatchConfig>
  remote: ReadonlyMap<string, PatchConfig>
  rawLocal: ReadonlyMap<string, PatchConfig>
  rawRemote: ReadonlyMap<string, PatchConfig>
  /** 受保护的键及其所有祖先替换、子键写入；空路径代表整个条目。 */
  protectedPaths?: readonly ConflictPath[]
  /** 判断一个路径的整块替换是否碰到已声明但尚未设置的秘密、仅本机等保护规则。 */
  isProtected?: (id: string, path: readonly string[]) => boolean
}

/** 使用路径段而非点号拼接，避免同一条目的实际键名含点时与嵌套键混淆。 */
export function conflictKey({ id, path }: ConflictPath): string {
  return JSON.stringify([id, ...path])
}

export function isConflictChoice(value: unknown): value is ConflictChoice {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { id, path, side } = value as Partial<ConflictChoice>
  return Object.keys(value).length === 3 && ['id', 'path', 'side'].every(key => Object.hasOwn(value, key)) &&
    typeof id === 'string' && id.length > 0 && Array.isArray(path) && path.length > 0 &&
    [...path].every(segment => typeof segment === 'string') && (side === 'local' || side === 'remote')
}

function keysOf(local: PatchValue | undefined, remote: PatchValue | undefined) {
  return [...new Set([...(isPlainObject(local) ? Object.keys(local) : []),
    ...(isPlainObject(remote) ? Object.keys(remote) : [])])].sort()
}

function child(value: PatchValue | undefined, key: string): PatchValue | undefined {
  return isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined
}

/** 与普通同步一致，空对象没有可同步的叶子、数组整体是一个叶子。 */
function hasLeaves(value: PatchValue | undefined): boolean {
  return isPlainObject(value) ? Object.values(value).some(hasLeaves) : value !== undefined
}

function leaves(value: PatchValue | undefined, path: string[], visit: (path: string[], value: PatchValue) => void) {
  if (isPlainObject(value)) {
    for (const name of Object.keys(value).sort()) leaves(value[name], [...path, name], visit)
  } else if (value !== undefined) visit(path, value)
}

function excluded(raw: ReadonlyMap<string, PatchConfig>, filtered: ReadonlyMap<string, PatchConfig>): ConflictPath[] {
  const result: ConflictPath[] = []
  for (const [id, config] of raw) {
    // 过滤掉的叶子不是删除，即使另外一边仍有它也不能同步。
    leaves(config, [], (path, value) => {
      if (!deepEqual(value, getPath(filtered.get(id) ?? {}, path))) result.push({ id, path })
    })
    for (const [name, value] of Object.entries(config)) {
      if (hasExpression(value)) result.push({ id, path: [name] })
    }
  }
  return result
}

/** 类型转换仍产出逐叶子写入和删除，让执行端沿用已有写入次序和逐叶子同步基准。 */
function changesFor(id: string, path: string[], before: PatchValue | undefined, after: PatchValue | undefined): ConflictChange[] {
  if (!isPlainObject(before) && !isPlainObject(after)) return [{ id, path, before, after }]
  const changes: ConflictChange[] = []
  leaves(before, path, (leaf, value) => changes.push({ id, path: leaf, before: value, after: undefined }))
  leaves(after, path, (leaf, value) => changes.push({ id, path: leaf, before: undefined, after: value }))
  return changes
}

export function createConflictPlan({ local, remote, rawLocal, rawRemote, protectedPaths = [], isProtected }: ConflictPlanInput) {
  const protectedById = new Map<string, string[][]>()
  for (const { id, path } of [...protectedPaths, ...excluded(rawLocal, local), ...excluded(rawRemote, remote)]) {
    let paths = protectedById.get(id)
    if (!paths) protectedById.set(id, paths = [])
    paths.push([...path])
  }
  function protectedAt(id: string, path: string[]) {
    return protectedById.get(id)?.some(other => isPrefix(path, other) || isPrefix(other, path)) || isProtected?.(id, path)
  }

  const differences: ConflictDifference[] = []
  const decisions = new Map<string, { row: ConflictDifference; local: PatchValue | undefined; remote: PatchValue | undefined }>()
  function compare(id: string, path: string[], left: PatchValue | undefined, right: PatchValue | undefined) {
    if (!hasLeaves(left)) left = undefined
    if (!hasLeaves(right)) right = undefined
    if (deepEqual(left, right)) return
    const leftObject = isPlainObject(left)
    const rightObject = isPlainObject(right)
    // 缺失的对象可以分键决定；对象与标量/数组冲突则必须选择整个分组的同一方向。
    if (path.length === 0 || (leftObject && (rightObject || right === undefined)) || (rightObject && left === undefined)) {
      for (const key of keysOf(left, right)) compare(id, [...path, key], child(left, key), child(right, key))
      return
    }
    if (protectedAt(id, path)) return
    // 回调也检查分组各叶子，避免调用方只声明了更具体的受保护键。
    if (isProtected && changesFor(id, path, left, right).some(change => protectedAt(id, change.path))) return
    const row: ConflictDifference = { id, path, local: displayValue(left), remote: displayValue(right),
      canPush: rawLocal.has(id), canPull: rawLocal.has(id) && rawRemote.has(id) }
    differences.push({ ...row, path: [...row.path] })
    decisions.set(conflictKey(row), { row, local: left, remote: right })
  }
  for (const id of [...new Set([...local.keys(), ...remote.keys()])].sort()) {
    compare(id, [], local.get(id), remote.get(id))
  }

  function resolve(choices: unknown): { push: ConflictChange[]; pull: ConflictChange[] } {
    if (!Array.isArray(choices) || !choices.length || choices.length > decisions.size || ![...choices].every(isConflictChoice)) {
      throw new SyncError('请至少选择一项有效的配置差异，并指定保留哪一端。')
    }
    const selected = new Map<string, ConflictChoice>()
    for (const choice of choices) {
      const key = conflictKey(choice)
      const decision = decisions.get(key)
      if (!decision || selected.has(key) || (choice.side === 'local' ? !decision.row.canPush : !decision.row.canPull)) {
        throw new SyncError('配置差异或所选方向已不可用。请重新读取差异清单后选择。')
      }
      selected.set(key, choice)
    }
    const push: ConflictChange[] = []
    const pull: ConflictChange[] = []
    // 按清单顺序生成计划，保证同一组选择不受请求数组排列顺序影响。
    for (const [key, { row, local, remote }] of decisions) {
      const choice = selected.get(key)
      if (!choice) continue
      if (choice.side === 'local') push.push(...changesFor(row.id, row.path, remote, local))
      else pull.push(...changesFor(row.id, row.path, local, remote))
    }
    return { push, pull }
  }

  return { differences, resolve }
}
