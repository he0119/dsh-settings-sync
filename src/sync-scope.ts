import type { LocalOnlyState } from './local-only.ts'

/**
 * 凭据在同步范围里的前缀。凭据那一行写成 `credentials:凭据名`（就是网页上显示的节点 ID），
 * 配置那一行是 `条目ID:键.路径`，两者用同一套「仅本机」规则决定要不要同步。
 */
export const CREDENTIAL_ENTRY = 'credentials'

/** 内部名字里去掉身份标签：`ref:名字` 与 `record:记录标识` 都还原成名字，预览和合并按名字对应。 */
export function stripCredentialTag(name: string) {
  if (name.startsWith('ref:') || name.startsWith('record:')) return name.slice(name.indexOf(':') + 1)
  return name
}

/** 一个凭据名字在不在同步范围里。规则按网页上显示的节点 ID 写，所以这里也用同一种写法去查。 */
export function credentialInScope(state: LocalOnlyState, name: string) {
  return !state.isLocalOnly(`${CREDENTIAL_ENTRY}:${stripCredentialTag(name)}`)
}

/** 凭据文档里的条目 → 要同步的名字列表：去掉受保护的和范围外的，排好序。 */
export function scopeCredentialNames(entries: { refs: ReadonlyMap<string, unknown>; records: ReadonlyMap<string, unknown> },
  protectedRefs: ReadonlySet<string>, state: LocalOnlyState) {
  const names = [
    ...[...entries.refs.keys()].map(name => `ref:${name}`),
    ...[...entries.records.keys()].map(name => `record:${name}`),
  ]
  return names
    .filter(name => !protectedRefs.has(stripCredentialTag(name)) && credentialInScope(state, name))
    .sort()
}
