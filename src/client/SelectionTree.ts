import { createElement as h, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from './locales.ts'
import { prefix } from './styles.ts'

export interface TreeEntry {
  id: string
  path: string[]
}

interface Group {
  label: string
  children: Map<string, Node>
  ids: string[]
}

type Node = Group | { label: string; id: string }

function makeGroups(entries: readonly TreeEntry[]) {
  const root = new Map<string, Node>()
  for (const { id, path } of entries) {
    let children = root
    for (const label of path.slice(0, -1)) {
      const key = `group:${label}`
      let group = children.get(key) as Group | undefined
      if (!group) {
        group = { label, children: new Map(), ids: [] }
        children.set(key, group)
      }
      group.ids.push(id)
      children = group.children
    }
    children.set(`entry:${id}`, { label: path.at(-1) ?? id, id })
  }
  return root
}

interface TreeProps {
  t: Translate
  entries: readonly TreeEntry[]
  selection: readonly string[]
  limit?: number
  disabled: boolean
  labelledBy: string
  onChange: (selection: string[]) => void
}

interface GroupRowProps {
  t: Translate
  label: string
  open: boolean
  toggle: () => void
  total: number
  selected: number
  remaining: number
  disabled: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
}

function GroupRow({ t, label, open, toggle, total, selected, remaining, disabled, onChange, children }: GroupRowProps) {
  const checkbox = useRef<HTMLSpanElement>(null)
  const groupId = useId()
  const mixed = selected > 0 && selected < total
  const clearGroup = selected === total || (selected > 0 && remaining === 0)
  const groupAction = clearGroup ? 'treeClearGroup' : remaining < total - selected ? 'treeSelectGroupLimited' : 'treeSelectGroup'
  const disclosureLabel = t(open ? 'treeCollapse' : 'treeExpand').replace('{group}', () => label)
  // The official checkbox uses a native input and does not expose its mixed-state property.
  useLayoutEffect(() => {
    const input = checkbox.current?.querySelector('input')
    if (input) input.indeterminate = mixed
  })
  return h('li', null,
    h('div', { className: `${prefix}__tree-row` },
      h(Button, { type: 'button', size: 'sm', variant: 'ghost', onClick: toggle,
        'aria-label': disclosureLabel, 'aria-expanded': open, 'aria-controls': groupId,
        className: `${prefix}__tree-disclosure`,
      }, h('span', { 'aria-hidden': true }, open ? '▾' : '▸')),
      h('span', { ref: checkbox }, h(Checkbox, { label, checked: selected === total,
        title: t(groupAction),
        disabled: disabled || (!selected && remaining <= 0),
        onChange: () => onChange(!clearGroup),
      })),
      mixed && h('span', { className: `${prefix}__note` },
        t('treeGroupSelected').replace('{count}', String(selected)).replace('{total}', String(total))),
    ),
    h('ul', { id: groupId, className: `${prefix}__tree-branch`, hidden: !open }, open && children),
  )
}

export function SelectionTree({ t, entries, selection, limit, disabled, labelledBy, onChange }: TreeProps) {
  const tree = useMemo(() => makeGroups(entries), [entries])
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const selected = new Set(selection)
  const remaining = Math.max(0, (limit ?? Infinity) - selected.size)
  const selectionLabel = limit === undefined
    ? t('treeSelected').replace('{count}', String(selected.size))
    : t('treeSelectedLimited').replace('{count}', String(selected.size)).replace('{limit}', String(limit))

  function toggle(path: string) {
    setExpanded(current => {
      const next = new Set(current)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }

  function select(ids: readonly string[], checked: boolean) {
    if (!checked) {
      const removed = new Set(ids)
      onChange(selection.filter(id => !removed.has(id)))
    } else {
      onChange([...selection, ...ids.filter(id => !selected.has(id)).slice(0, remaining)])
    }
  }

  function renderNodes(nodes: ReadonlyMap<string, Node>, parents: string[]): ReactNode {
    return Array.from(nodes, ([key, node]) => {
      if ('id' in node) {
        const checked = selected.has(node.id)
        return h('li', { key, className: `${prefix}__tree-leaf` }, h(Checkbox, {
          label: node.label, title: node.id, checked, disabled: disabled || (!checked && !remaining),
          onChange: next => select([node.id], next),
        }))
      }
      const path = [...parents, key]
      const pathKey = JSON.stringify(path)
      const open = expanded.has(pathKey)
      return h(GroupRow, { key, t, label: node.label, open, toggle: () => toggle(pathKey), total: node.ids.length,
        selected: node.ids.filter(id => selected.has(id)).length, remaining, disabled,
        onChange: checked => select(node.ids, checked), children: open && renderNodes(node.children, path),
      })
    })
  }

  return h('div', { className: `${prefix}__tree` },
    h('ul', { className: `${prefix}__tree-branch`, 'aria-labelledby': labelledBy }, renderNodes(tree, [])),
    h('p', { role: 'status', className: `${prefix}__note` }, selectionLabel),
  )
}
