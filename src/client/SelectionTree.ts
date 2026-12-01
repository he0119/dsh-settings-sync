import { createElement as h, Fragment, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { groupId, selectionState, updateSelection } from '../settings-selection.ts'
import type { SettingsSelection } from '../settings-selection.ts'
import type { Translate } from './locales.ts'
import { prefix } from './styles.ts'

export interface TreeEntry {
  id: string
  path: string[]
}

interface Group {
  label: string
  ruleId?: string
  children: Map<string, Node>
  ids: string[]
}

type Node = Group | { label: string; id: string }

function makeGroups(entries: readonly TreeEntry[], withRules: boolean) {
  const root = new Map<string, Node>()
  const groupIds = new Set<string>()
  for (const { id, path } of entries) {
    let children = root
    for (let depth = 0; depth < path.length - 1; depth++) {
      const label = path[depth]
      const key = `group:${label}`
      let group = children.get(key) as Group | undefined
      if (!group) {
        const ruleId = withRules ? groupId(path.slice(0, depth + 1)) : undefined
        group = { label, ruleId, children: new Map(), ids: [] }
        children.set(key, group)
        if (ruleId !== undefined) groupIds.add(ruleId)
      }
      group.ids.push(id)
      children = group.children
    }
    children.set(`entry:${id}`, { label: path.at(-1) ?? id, id })
  }
  return { root, groupIds }
}

interface TreeBaseProps {
  t: Translate
  entries: readonly TreeEntry[]
  disabled: boolean
  labelledBy: string
}

interface SettingsTreeProps extends TreeBaseProps {
  kind: 'settings'
  catalogReady: boolean
  selection: SettingsSelection
  savedSelection: SettingsSelection
  onChange: (selection: SettingsSelection) => void
}

interface CredentialTreeProps extends TreeBaseProps {
  kind: 'credentials'
  selection: readonly string[]
  limit: number
  onChange: (selection: string[]) => void
}

type TreeProps = SettingsTreeProps | CredentialTreeProps

interface GroupRowProps {
  t: Translate
  label: string
  open: boolean
  toggle: () => void
  total: number
  selected: number
  remaining: number
  includesNew?: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
}

function GroupRow({ t, label, open, toggle, total, selected, remaining, includesNew, disabled, onChange, children }: GroupRowProps) {
  const checkbox = useRef<HTMLSpanElement>(null)
  const branchId = useId()
  const noteId = `${branchId}-note`
  // Selecting every field individually leaves the group mixed until its default includes new fields.
  const checked = (includesNew ?? true) && selected === total
  const mixed = !checked && (selected > 0 || includesNew === true)
  const clearGroup = checked || (includesNew === undefined && selected > 0 && remaining === 0)
  let groupAction: 'treeClearGroup' | 'settingsFillGroup' | 'settingsSelectGroup' | 'treeSelectGroupLimited' | 'treeSelectGroup'
  if (clearGroup) groupAction = 'treeClearGroup'
  else if (includesNew) groupAction = 'settingsFillGroup'
  else if (includesNew === false) groupAction = 'settingsSelectGroup'
  else groupAction = remaining < total - selected ? 'treeSelectGroupLimited' : 'treeSelectGroup'
  const count = mixed ? t('treeGroupSelected').replace('{count}', String(selected)).replace('{total}', String(total)) : ''
  const rule = includesNew ? t('settingsGroupIncludesNew')
    : includesNew === false && selected === total ? t('settingsSelectGroup') : ''
  const note = [count, rule].filter(Boolean).join(' · ')
  const disclosureLabel = t(open ? 'treeCollapse' : 'treeExpand').replace('{group}', () => label)
  // The checkbox primitive does not take mixed state or a description as props.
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
        h('span', { ref: checkbox }, h(Checkbox, { label, checked, title: t(groupAction),
          disabled: disabled || (!selected && remaining <= 0),
          onChange: () => onChange(!clearGroup),
        })),
        note && h('span', { id: noteId, className: `${prefix}__note` }, note),
      ),
    ),
    h('ul', { id: branchId, className: `${prefix}__tree-branch`, hidden: !open }, open && children),
  )
}

function UnavailableSelections({ t, entries, catalogReady, selection, savedSelection, disabled, onChange, groupIds }: SettingsTreeProps & {
  groupIds: ReadonlySet<string>
}) {
  const headingId = useId()
  const fields = new Set(entries.map(entry => entry.id))
  const invalidRules = useMemo(() => new Set(selectionState({
    fields: [], groupRules: [...new Set([...savedSelection.groupRules, ...selection.groupRules])],
  }).invalidRules), [savedSelection.groupRules, selection.groupRules])

  function ruleHasAvailableTarget(id: string) {
    if (!id.startsWith('!')) return groupIds.has(id)
    const target = id.slice(1)
    return groupIds.has(target) || fields.has(target)
  }

  const unavailable = [
    { key: 'groupRules', message: 'settingsInvalidRules', matches: (id: string) => invalidRules.has(id) },
    { key: 'fields', message: 'settingsUnavailableFields', matches: (id: string) => catalogReady && !fields.has(id) },
    { key: 'groupRules', message: 'settingsUnavailableRules', matches: (id: string) =>
      catalogReady && !invalidRules.has(id) && !ruleHasAvailableTarget(id) },
  ] as const

  return unavailable.map(({ key, message, matches }) => {
    const selected = new Set(selection[key])
    // Keep removed entries visible until saved so the checkbox retains focus and can be toggled again.
    const ids = [...new Set([...savedSelection[key], ...selected])].filter(matches)
    if (!ids.length) return null
    const id = `${headingId}-${message}`
    const invalid = message === 'settingsInvalidRules'
    return h('div', { key: message, className: `${prefix}__tree` },
      h('p', { id, className: `${prefix}__${invalid ? 'error' : 'hint'}`, role: invalid ? 'alert' : undefined }, t(message)),
      h('ul', { className: `${prefix}__tree-branch`, 'aria-labelledby': id }, ids.map(value =>
        h('li', { key: value, className: `${prefix}__tree-leaf` }, h(Checkbox, {
          label: value.trim() ? value : t('settingsBlankSelection'), checked: selected.has(value), disabled,
          onChange: checked => onChange({
            ...selection,
            [key]: checked ? [...selection[key], value] : selection[key].filter(entry => entry !== value),
          }),
        })),
      )),
    )
  })
}

export function SelectionTree(props: TreeProps) {
  const { t, entries, disabled, labelledBy } = props
  const withRules = props.kind === 'settings'
  const { root, groupIds } = useMemo(() => makeGroups(entries, withRules), [entries, withRules])
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const rules = withRules ? selectionState(props.selection) : undefined
  const selected = new Set(withRules
    ? entries.map(entry => entry.id).filter(id => rules?.includesField(id)) : props.selection)
  const remaining = withRules ? Infinity : Math.max(0, props.limit - selected.size)
  const selectionLabel = withRules
    ? t('treeSelected').replace('{count}', String(selected.size))
    : t('treeSelectedLimited').replace('{count}', String(selected.size)).replace('{limit}', String(props.limit))

  function toggle(path: string) {
    setExpanded(current => {
      const next = new Set(current)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }

  function selectCredentials(ids: readonly string[], checked: boolean) {
    if (props.kind !== 'credentials') return
    const { selection, onChange } = props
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
          onChange: next => {
            if (props.kind === 'settings') props.onChange(updateSelection(props.selection, node.id, next))
            else selectCredentials([node.id], next)
          },
        }))
      }
      const path = [...parents, key]
      const pathKey = JSON.stringify(path)
      const open = expanded.has(pathKey)
      return h(GroupRow, { key, t, label: node.label, open, toggle: () => toggle(pathKey), total: node.ids.length,
        selected: node.ids.filter(id => selected.has(id)).length, remaining, disabled,
        includesNew: node.ruleId === undefined ? undefined : rules?.includesGroup(node.ruleId),
        onChange: checked => {
          if (props.kind === 'settings' && node.ruleId !== undefined) {
            props.onChange(updateSelection(props.selection, node.ruleId, checked))
          } else selectCredentials(node.ids, checked)
        },
        children: open && renderNodes(node.children, path),
      })
    })
  }

  return h(Fragment, null,
    entries.length > 0 && h('div', { className: `${prefix}__tree` },
      h('ul', { className: `${prefix}__tree-branch`, 'aria-labelledby': labelledBy }, renderNodes(root, [])),
      h('p', { role: 'status', className: `${prefix}__note` }, selectionLabel),
    ),
    withRules && h(UnavailableSelections, { ...props, groupIds }),
  )
}
