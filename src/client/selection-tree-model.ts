import { idSegments, nodeId } from '../local-only.ts'
import type { LocalOnlyState } from '../local-only.ts'

export interface TreeEntry {
  id: string
  path: string[]
  notes?: readonly string[]
}

interface Leaf {
  label: string
  id: string
  notes?: readonly string[]
}

interface Group {
  label: string
  groupId: string
  children: Map<string, Node>
  ids: string[]
  /** 两端形态不同：一个路径既有自身值，又有子键。 */
  own?: Leaf
}

type Node = Group | Leaf

export function makeGroups(entries: readonly TreeEntry[], kind: 'localOnly' | 'credentials') {
  const root = new Map<string, Node>()
  const seen = new Set<string>()
  for (const { id, path, notes } of entries) {
    if (seen.has(id)) continue
    seen.add(id)
    let children = root
    for (let depth = 0; depth < path.length - 1; depth++) {
      const label = path[depth]
      // 范围规则使用真实节点 ID，而不是显示的分组名（例如汉化的「凭据」）。
      const groupId = nodeId((kind === 'localOnly' ? idSegments(id) : path).slice(0, depth + 1))
      const key = `group:${groupId}`
      let group = children.get(key) as Group | undefined
      if (!group) {
        const samePathLeaf = kind === 'localOnly' ? children.get(`entry:${groupId}`) : undefined
        const own = samePathLeaf && 'id' in samePathLeaf ? samePathLeaf : undefined
        group = { label, groupId, children: new Map(), ids: own ? [own.id] : [], own }
        // 自身值升级为分组的一部分；一条路径始终只有一个复选框。
        if (own) {
          children.delete(`entry:${groupId}`)
        }
        children.set(key, group)
      }
      group.ids.push(id)
      children = group.children
    }
    const leaf: Leaf = { label: path.at(-1) ?? id, id, notes }
    const samePathGroup = kind === 'localOnly' ? children.get(`group:${id}`) : undefined
    if (samePathGroup && 'groupId' in samePathGroup) {
      samePathGroup.own = leaf
      samePathGroup.ids.push(id)
    } else {
      children.set(`entry:${id}`, leaf)
    }
  }
  return root
}

export function groupSelection(ids: readonly string[], state: LocalOnlyState | undefined) {
  const excluded = ids.filter(id => state?.isLocalOnly(id)).length
  return { excluded, checked: excluded === 0, mixed: excluded > 0 && excluded < ids.length }
}
