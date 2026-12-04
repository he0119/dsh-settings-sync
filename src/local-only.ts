import { SyncError } from './error.ts'

/**
 * 「仅本机」规则：默认所有条目都同步，规则负责把某些条目或键留在本机。
 * 写法是 `条目ID` 或 `条目ID:键.路径`；以 `+` 开头表示在已排除的分组里把这一项放回同步。
 */
export interface LocalOnlyRule {
  readonly raw: string
  readonly segments: readonly string[]
  readonly include: boolean
}

export interface LocalOnlyState {
  /** 写法不合法、被忽略的规则。 */
  readonly invalid: readonly string[]
  /** 这个节点是否不参与同步。 */
  isLocalOnly(id: string): boolean
  /** 决定这个节点状态的最具体规则。 */
  reasonFor(id: string): string | undefined
}

const ENTRY = /^[A-Za-z0-9_@][A-Za-z0-9_@/.-]*$/

/** 把 `条目ID:键.路径` 拆成段；没有冒号时只有条目本身。 */
export function idSegments(id: string): string[] {
  const separator = id.indexOf(':')
  if (separator < 0) return [id]
  return [id.slice(0, separator), ...id.slice(separator + 1).split('.')]
}

/** 段列表拼回节点 ID。 */
export function nodeId(segments: readonly string[]): string {
  const [entry, ...path] = segments
  return path.length ? `${entry}:${path.join('.')}` : entry
}

export function isPrefix(prefix: readonly string[], target: readonly string[]): boolean {
  return prefix.length <= target.length && prefix.every((segment, index) => target[index] === segment)
}

export function parseRule(raw: string): LocalOnlyRule | undefined {
  const include = raw.startsWith('+')
  const body = include ? raw.slice(1) : raw
  const separator = body.indexOf(':')
  const entry = separator < 0 ? body : body.slice(0, separator)
  const path = separator < 0 ? [] : body.slice(separator + 1).split('.')
  if (entry.length > 100 || !ENTRY.test(entry)) return undefined
  if (path.some(segment => segment.length === 0 || /[\u0000-\u001f]/.test(segment))) return undefined
  return { raw, include, segments: [entry, ...path] }
}

export function localOnlyState(rules: readonly string[]): LocalOnlyState {
  const parsed: LocalOnlyRule[] = []
  const invalid: string[] = []
  for (const raw of rules) {
    const rule = parseRule(raw)
    if (rule === undefined) invalid.push(raw)
    else parsed.push(rule)
  }
  function nearest(id: string) {
    const target = idSegments(id)
    let best: LocalOnlyRule | undefined
    for (const rule of parsed) {
      if (!isPrefix(rule.segments, target)) continue
      if (best === undefined || rule.segments.length > best.segments.length ||
        (rule.segments.length === best.segments.length && rule.include)) best = rule
    }
    return best
  }
  return {
    invalid,
    isLocalOnly: id => {
      const rule = nearest(id)
      return rule !== undefined && !rule.include
    },
    reasonFor: id => nearest(id)?.raw,
  }
}

/** 勾选/取消勾选一个节点，返回新的规则列表。`synced` 为 true 表示这一项参与同步。 */
export function toggleLocalOnly(rules: readonly string[], id: string, synced: boolean): string[] {
  if (!idSegments(id).every(segment => segment.length > 0)) throw new SyncError('同步范围节点无效。')
  const target = idSegments(id)
  const kept = rules.filter(raw => {
    const rule = parseRule(raw)
    return rule === undefined || !isPrefix(target, rule.segments)
  })
  const state = localOnlyState(kept)
  if (synced) return state.isLocalOnly(id) ? [...kept, `+${id}`] : kept
  return state.isLocalOnly(id) ? kept : [...kept, id]
}

/** 规则列表是否合法（供页面在保存前提示）。 */
export function invalidRules(rules: readonly string[]): string[] {
  return rules.filter(raw => parseRule(raw) === undefined)
}
/** 找出在本机配置里找不到对应节点的规则；写法不合法的也算在里面，让页面能提示并移除。 */
export function staleRules(rules: readonly string[], leaves: readonly (readonly string[])[]): string[] {
  return rules.filter((raw) => {
    const rule = parseRule(raw)
    return rule === undefined || !leaves.some(leaf => isPrefix(rule.segments, leaf))
  })
}
