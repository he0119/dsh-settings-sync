import { nodeId, staleRules } from './local-only.ts'
import { flattenConfig, previewValue, splitKey } from './patch-view.ts'
import type { PatchConfig } from './patch-view.ts'
import type { SnapshotContents } from './snapshot.ts'
import { CREDENTIAL_ENTRY, stripCredentialTag } from './sync-scope.ts'

type Source = 'local' | 'remote' | 'both'
export type RemoteScope = { status: 'ready'; contents: SnapshotContents } |
  { status: 'not-configured' } | { status: 'unavailable'; error: string }

export interface ScopeListResult {
  entries: string[]
  values: Record<string, string>
  stale: string[]
  sources: Record<string, Source>
  missingEntries: string[]
  remoteStatus: RemoteScope['status']
  remoteError?: string
  localCredentialsAvailable: boolean
}

/** 按可同步的键合并两端，不按仅本机规则裁剪：排除的键也必须能重新勾选。 */
export function buildScopeList(local: ReadonlyMap<string, PatchConfig>, localCredentials: readonly string[] | undefined,
  remote: RemoteScope, installed: ReadonlySet<string>, rules: readonly string[],
  visibleConfig: (value: PatchConfig, id: string) => PatchConfig): ScopeListResult {
  const values: Record<string, string> = {}
  const sources: Record<string, Source> = {}
  const missingEntries = new Set<string>()
  const leaves: string[][] = []
  function add(segments: string[], source: Exclude<Source, 'both'>) {
    const node = nodeId(segments)
    const previous = sources[node]
    sources[node] = previous && previous !== source ? 'both' : source
    leaves.push(segments)
    return node
  }
  function configEntries(configs: ReadonlyMap<string, PatchConfig>, source: Exclude<Source, 'both'>) {
    for (const [id, value] of configs) {
      for (const [key, leaf] of flattenConfig(visibleConfig(value, id))) {
        const node = add([id, ...splitKey(key)], source)
        // 不把远端配置的原值或凭据内容传给浏览器。
        if (source === 'local') values[node] = previewValue(leaf)
        else if (!installed.has(id)) missingEntries.add(node)
      }
    }
  }
  configEntries(local, 'local')
  for (const name of localCredentials ?? []) add([CREDENTIAL_ENTRY, stripCredentialTag(name)], 'local')
  if (remote.status === 'ready') {
    configEntries(remote.contents.entries, 'remote')
    for (const name of new Set([...Object.keys(remote.contents.credentials.refs), ...Object.keys(remote.contents.credentials.records)])) {
      add([CREDENTIAL_ENTRY, name], 'remote')
    }
  }
  const entries = Object.keys(sources).sort((left, right) => {
    const leftTop = left.startsWith(`${CREDENTIAL_ENTRY}:`) ? 0 : 1
    const rightTop = right.startsWith(`${CREDENTIAL_ENTRY}:`) ? 0 : 1
    return leftTop - rightTop || (left < right ? -1 : left > right ? 1 : 0)
  })
  return { entries, values, sources, missingEntries: [...missingEntries].sort(),
    stale: staleRules(rules, leaves), remoteStatus: remote.status,
    ...remote.status === 'unavailable' ? { remoteError: remote.error } : {},
    localCredentialsAvailable: localCredentials !== undefined }
}
