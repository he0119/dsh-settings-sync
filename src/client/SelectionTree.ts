import { createElement as h, Fragment, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { idSegments, isPrefix, localOnlyState, nodeId, parseRule, toggleLocalOnly } from '../local-only.ts'
import type { Translate } from './locales.ts'
import { prefix } from './styles.ts'

export interface TreeEntry {
  id: string
  path: string[]
}

interface Group {
  label: string
  groupId: string
  children: Map<string, Node>
  ids: string[]
}

type Node = Group | { label: string; id: string }

function makeGroups(entries: readonly TreeEntry[]) {
  const root = new Map<string, Node>()
  for (const { id, path } of entries) {
    let children = root
    for (let depth = 0; depth < path.length - 1; depth++) {
      const label = path[depth]
      const key = `group:${label}`
      let group = children.get(key) as Group | undefined
      if (!group) {
        group = { label, groupId: nodeId(path.slice(0, depth + 1)), children: new Map(), ids: [] }
        children.set(key, group)
      }
      group.ids.push(id)
      children = group.children
    }
    children.set(`entry:${id}`, { label: path.at(-1) ?? id, id })
  }
  return root
}

interface GroupRowProps {
  t: Translate
  label: string
  open: boolean
  toggle: () => void
  total: number
  note: string
  checked: boolean
  mixed: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
}

function GroupRow({ t, label, open, toggle, total, note, checked, mixed, disabled, onChange, children }: GroupRowProps) {
  const checkbox = useRef<HTMLSpanElement>(null)
  const branchId = useId()
  const noteId = `${branchId}-note`
  const disclosureLabel = t(open ? 'treeCollapse' : 'treeExpand').replace('{group}', () => label)
  // 控件库的复选框不接收混合态，只能写到原生 input 上。
  useLayoutEffect(() => {
    const input = checkbox.current?.querySelector('input')
    if (!input) return
    input.indeterminate = mixed
    if (note) input.setAttribute('aria-describedby', noteId)
    else input.removeAttribute('aria-describedby')
  })
  return h('li', null,
    h('div', { className: `${prefix}__tree-row` },
      h(Button, { type: 'button', size: 'sm', variant: 'ghost', onClick: toggle,
        'aria-label': disclosureLabel, 'aria-expanded': open, 'aria-controls': branchId,
        className: `${prefix}__tree-disclosure`,
      }, h('span', { 'aria-hidden': true }, open ? '▾' : '▸')),
      h('div', { className: `${prefix}__tree-choice` },
        h('span', { ref: checkbox }, h(Checkbox, { label, checked, title: t(checked ? 'treeClearGroup' : 'treeSelectGroup'),
          disabled: disabled || (mixed === false && total === 0), onChange: () => onChange(!checked),
        })),
        note && h('span', { id: noteId, className: `${prefix}__note` }, note),
      ),
    ),
    h('ul', { id: branchId, className: `${prefix}__tree-branch`, hidden: !open }, open && children),
  )
}

interface TreeBaseProps {
  t: Translate
  entries: readonly TreeEntry[]
  disabled: boolean
  labelledBy: string
  /** 叶子节点的当前值摘要；没有就不显示。 */
  values?: Readonly<Record<string, string>>
}

interface LocalOnlyTreeProps extends TreeBaseProps {
  kind: 'localOnly'
  rules: readonly string[]
  onChange: (rules: string[]) => void
}

interface CredentialTreeProps extends TreeBaseProps {
  kind: 'credentials'
  selection: readonly string[]
  limit: number
  onChange: (selection: string[]) => void
}

export type SelectionTreeProps = LocalOnlyTreeProps | CredentialTreeProps

export function SelectionTree(props: SelectionTreeProps) {
  const { t, entries, disabled, labelledBy } = props
  const root = useMemo(() => makeGroups(entries), [entries])
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const state = useMemo(() => props.kind === 'localOnly' ? localOnlyState(props.rules) : undefined,
    [props.kind, props.kind === 'localOnly' ? props.rules : undefined])
  const picked = new Set(props.kind === 'credentials' ? props.selection : [])
  const remaining = props.kind === 'credentials' ? Math.max(0, props.limit - picked.size) : 0
  const leaves = useMemo(() => entries.map(entry => idSegments(entry.id)), [entries])
  const stale = useMemo(() => props.kind !== 'localOnly' ? [] : props.rules.filter((raw) => {
    const rule = parseRule(raw)
    return rule !== undefined && !leaves.some(leaf => isPrefix(rule.segments, leaf))
  }), [props.kind, props.kind === 'localOnly' ? props.rules : undefined, leaves])

  function toggle(path: string) {
    setExpanded(current => {
      const next = new Set(current)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }

  function changeLeaf(id: string, checked: boolean) {
    if (props.kind === 'localOnly') {
      props.onChange(toggleLocalOnly(props.rules, id, checked))
      return
    }
    if (checked) props.onChange([...props.selection, id].slice(0, props.limit))
    else props.onChange(props.selection.filter(entry => entry !== id))
  }

  function changeGroup(ids: readonly string[], checked: boolean) {
    if (props.kind !== 'credentials') return
    if (!checked) {
      const removed = new Set(ids)
      props.onChange(props.selection.filter(id => !removed.has(id)))
      return
    }
    const next = [...props.selection]
    for (const id of ids) {
      if (next.length >= props.limit) break
      if (!next.includes(id)) next.push(id)
    }
    props.onChange(next)
  }

  function renderNodes(nodes: ReadonlyMap<string, Node>, parents: string[]): ReactNode {
    return Array.from(nodes, ([key, node]) => {
      if ('id' in node) {
        const excluded = state?.isLocalOnly(node.id) ?? false
        const title = excluded ? `${t('localOnlyBadge')}：${state?.reasonFor(node.id) ?? node.id}` : node.id
        const checked = props.kind === 'credentials' ? picked.has(node.id) : !excluded
        const value = props.kind === 'localOnly' ? props.values?.[node.id] : undefined
        return h('li', { key, className: `${prefix}__tree-leaf` },
          h(Checkbox, {
            label: node.label, title, checked,
            disabled: disabled || (props.kind === 'credentials' && !checked && remaining <= 0),
            onChange: next => changeLeaf(node.id, next),
          }),
          value ? h('span', { className: `${prefix}__value`, title: value }, value) : null,
        )
      }
      const path = [...parents, key]
      const pathKey = JSON.stringify(path)
      const open = expanded.has(pathKey)
      const excluded = node.ids.filter(id => state?.isLocalOnly(id)).length
      const selected = node.ids.filter(id => picked.has(id)).length
      const localOnlyMode = props.kind === 'localOnly'
      const checked = localOnlyMode ? excluded === 0 : selected === node.ids.length
      const mixed = localOnlyMode ? excluded > 0 && excluded < node.ids.length : selected > 0 && selected < node.ids.length
      const note = localOnlyMode
        ? (excluded > 0 ? t('treeGroupLocalOnly').replace('{count}', String(excluded)).replace('{total}', String(node.ids.length)) : '')
        : ''
      return h(GroupRow, { key, t, label: node.label, open, toggle: () => toggle(pathKey),
        total: node.ids.length, note, checked, mixed, disabled,
        onChange: next => localOnlyMode ? props.onChange(toggleLocalOnly(props.rules, node.groupId, next)) : changeGroup(node.ids, next),
        children: open && renderNodes(node.children, path),
      })
    })
  }

  const summary = props.kind === 'localOnly'
    ? t('treeSelected').replace('{count}', String(entries.filter(entry => !state?.isLocalOnly(entry.id)).length)).replace('{total}', String(entries.length))
    : t('treeSelectedLimited').replace('{count}', String(picked.size)).replace('{limit}', String(props.limit))
  return h(Fragment, null,
    entries.length > 0 && h('div', { className: `${prefix}__tree` },
      h('ul', { className: `${prefix}__tree-branch`, 'aria-labelledby': labelledBy }, renderNodes(root, [])),
      h('p', { role: 'status', className: `${prefix}__note` }, summary),
    ),
    stale.length > 0 && h('div', { className: `${prefix}__tree` },
      h('p', { className: `${prefix}__hint` }, t('localOnlyStale')),
      h('ul', { className: `${prefix}__tree-branch` }, stale.map(raw =>
        h('li', { key: raw, className: `${prefix}__tree-leaf` }, h(Checkbox, {
          label: raw, checked: true, disabled,
          onChange: () => props.kind === 'localOnly' && props.onChange(props.rules.filter(rule => rule !== raw)),
        })),
      )),
    ),
  )
}