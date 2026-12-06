import { createElement as h, Fragment, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { localOnlyState, toggleLocalOnly } from '../local-only.ts'
import type { Translate } from './locales.ts'
import { prefix } from './styles.ts'
import { groupSelection, makeGroups } from './selection-tree-model.ts'
import type { TreeEntry } from './selection-tree-model.ts'
export type { TreeEntry } from './selection-tree-model.ts'

interface LeafRowProps {
  label: string
  title?: string
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  notes?: readonly string[]
  value?: string
}

function LeafRow({ notes, value, ...choice }: LeafRowProps) {
  const checkbox = useRef<HTMLSpanElement>(null)
  const noteId = useId()
  // 与分组同样使用官方控件内部的原生 input 关联说明，控件本身没有 describedBy 属性。
  useLayoutEffect(() => {
    const input = checkbox.current?.querySelector('input')
    if (!input) return
    if (notes?.length) input.setAttribute('aria-describedby', noteId)
    else input.removeAttribute('aria-describedby')
  })
  return h('li', { className: `${prefix}__tree-leaf` },
    h('span', { ref: checkbox }, h(Checkbox, choice)),
    Boolean(notes?.length) && h('span', { id: noteId, className: `${prefix}__note` }, notes?.join(' · ')),
    value !== undefined && h('span', { className: `${prefix}__value`, title: value }, value),
  )
}

interface GroupRowProps {
  t: Translate
  label: string
  open: boolean
  toggle: () => void
  total: number
  note: string
  ownNote?: string
  ownValue?: string
  checked: boolean
  mixed: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
}

function GroupRow({ t, label, open, toggle, total, note, ownNote, ownValue, checked, mixed, disabled, onChange, children }: GroupRowProps) {
  const checkbox = useRef<HTMLSpanElement>(null)
  const branchId = useId()
  const noteId = `${branchId}-note`
  const ownNoteId = `${branchId}-own-note`
  const disclosureLabel = t(open ? 'treeCollapse' : 'treeExpand').replace('{group}', () => label)
  // 控件库的复选框不接收混合态，只能写到原生 input 上。
  useLayoutEffect(() => {
    const input = checkbox.current?.querySelector('input')
    if (!input) return
    input.indeterminate = mixed
    const descriptions = [note && noteId, ownNote && ownNoteId].filter(Boolean).join(' ')
    if (descriptions) input.setAttribute('aria-describedby', descriptions)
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
        ownNote && h('span', { id: ownNoteId, className: `${prefix}__note` }, ownNote),
        ownValue !== undefined && h('span', { className: `${prefix}__value`, title: ownValue }, ownValue),
      ),
    ),
    h('ul', { id: branchId, className: `${prefix}__tree-branch`, hidden: !open }, open && children),
  )
}

interface CredentialGroupRowProps {
  t: Translate
  label: string
  open: boolean
  toggle: () => void
  total: number
  selected: number
  remaining: number
  disabled: boolean
  onSelect: () => void
  onClear: () => void
  children: ReactNode
}

function CredentialGroupRow({ t, label, open, toggle, total, selected, remaining, disabled, onSelect, onClear, children }: CredentialGroupRowProps) {
  const disclosure = useRef<HTMLButtonElement>(null)
  const branchId = useId()
  const labelId = `${branchId}-label`
  const countId = `${branchId}-count`
  const noteId = `${branchId}-limit`
  const [rejected, setRejected] = useState(false)
  const disclosureLabel = t(open ? 'treeCollapse' : 'treeExpand').replace('{group}', () => label)
  const count = t('credentialGroupCount').replace('{count}', String(selected)).replace('{total}', String(total))
  const exceedsLimit = total - selected > remaining
  let note = ''
  if (rejected && exceedsLimit) {
    note = remaining === 0
      ? t('credentialLimitReached')
      : t('credentialGroupLimit').replace('{remaining}', String(remaining))
  }

  return h('li', null,
    h('div', { className: `${prefix}__tree-row ${prefix}__tree-credential-row` },
      h(Button, { type: 'button', size: 'sm', variant: 'ghost', onClick: toggle,
        ref: disclosure,
        'aria-label': disclosureLabel, 'aria-expanded': open, 'aria-controls': branchId, 'aria-describedby': countId,
        className: `${prefix}__tree-credential-disclosure`,
      }, h('span', { 'aria-hidden': true }, open ? '▾' : '▸'), h('span', { id: labelId }, label)),
      h('span', { id: countId, className: `${prefix}__note` }, count),
      open && total > 1 && h('div', { className: `${prefix}__actions`, role: 'group', 'aria-labelledby': labelId },
        h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: disabled || selected === total,
          'aria-describedby': note ? noteId : undefined,
          onClick: () => {
            setRejected(exceedsLimit)
            if (!exceedsLimit) {
              disclosure.current?.focus()
              onSelect()
            }
          },
        }, t('credentialSelectGroup')),
        h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: disabled || selected === 0,
          onClick: () => {
            setRejected(false)
            disclosure.current?.focus()
            onClear()
          },
        }, t('credentialClearGroup')),
      ),
    ),
    open && h('div', { id: noteId, className: `${prefix}__note ${prefix}__tree-credential-limit`, role: 'status' }, note),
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
  /** 宿主算出的、在已读取的清单中找不到对应节点的规则。 */
  stale?: readonly string[]
  incomplete?: boolean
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
  const root = useMemo(() => makeGroups(entries, props.kind), [entries, props.kind])
  const [expansion, setExpansion] = useState(() => new Map<string, boolean>())
  const shortList = entries.length <= 8
  const state = useMemo(() => props.kind === 'localOnly' ? localOnlyState(props.rules) : undefined,
    [props.kind, props.kind === 'localOnly' ? props.rules : undefined])
  const picked = new Set(props.kind === 'credentials' ? props.selection : [])
  const remaining = props.kind === 'credentials' ? Math.max(0, props.limit - picked.size) : 0
  const stale = props.kind === 'localOnly' ? props.stale ?? [] : []

  function toggle(path: string) {
    setExpansion(current => {
      const open = current.get(path) ?? shortList
      const next = new Map(current)
      next.set(path, !open)
      return next
    })
  }

  function changeLeaf(id: string, checked: boolean) {
    if (props.kind === 'localOnly') {
      props.onChange(toggleLocalOnly(props.rules, id, checked))
      return
    }
    if (!checked) {
      props.onChange(props.selection.filter(entry => entry !== id))
    } else if (remaining > 0 && !picked.has(id)) {
      props.onChange([...props.selection, id])
    }
  }

  function renderNodes(nodes: ReturnType<typeof makeGroups>, parents: string[]): ReactNode {
    return Array.from(nodes, ([key, node]) => {
      if ('id' in node) {
        const excluded = state?.isLocalOnly(node.id) ?? false
        const title = props.kind === 'localOnly'
          ? [excluded ? `${t('localOnlyBadge')}：${state?.reasonFor(node.id) ?? node.id}` : node.id, ...(node.notes ?? [])].join('\n')
          : undefined
        const checked = props.kind === 'credentials' ? picked.has(node.id) : !excluded
        const value = props.kind === 'localOnly' ? props.values?.[node.id] : undefined
        return h(LeafRow, { key, label: node.label, title, checked, notes: node.notes, value,
          disabled: disabled || (props.kind === 'credentials' && !checked && remaining <= 0),
          onChange: next => changeLeaf(node.id, next),
        })
      }
      const path = [...parents, key]
      const pathKey = JSON.stringify(path)
      const open = expansion.get(pathKey) ?? shortList
      const group = {
        key, t, label: node.label, open, total: node.ids.length, disabled,
        toggle: () => toggle(pathKey), children: open && renderNodes(node.children, path),
      }
      if (props.kind === 'credentials') {
        const added = node.ids.filter(id => !picked.has(id))
        return h(CredentialGroupRow, { ...group, selected: group.total - added.length, remaining,
          onSelect: () => props.onChange([...props.selection, ...added]),
          onClear: () => {
            const removed = new Set(node.ids)
            props.onChange(props.selection.filter(id => !removed.has(id)))
          },
        })
      }
      const { excluded, checked, mixed } = groupSelection(node.ids, state)
      const note = excluded > 0
        ? t('treeGroupLocalOnly').replace('{count}', String(excluded)).replace('{total}', String(group.total))
        : ''
      const own = node.own
      const ownNote = own && t('treeOwnValue').replace('{description}', () => [
        ...(own.notes ?? []), state?.isLocalOnly(own.id) ? t('localOnlyBadge') : t('treeOwnValueSynced'),
      ].join(' · '))
      return h(GroupRow, { ...group, note, checked, mixed, ownNote, ownValue: own && props.values?.[own.id],
        onChange: next => props.onChange(toggleLocalOnly(props.rules, node.groupId, next)),
      })
    })
  }

  const summary = props.kind === 'localOnly'
    ? t('treeSelected').replace('{count}', String(entries.filter(entry => !state?.isLocalOnly(entry.id)).length)).replace('{total}', String(entries.length))
    : null
  return h(Fragment, null,
    entries.length > 0 && h('div', { className: `${prefix}__tree` },
      props.kind === 'localOnly' && props.incomplete && h('p', { className: `${prefix}__hint` }, t('treeIncompleteGroupHint')),
      h('ul', { className: `${prefix}__tree-branch`, 'aria-labelledby': labelledBy }, renderNodes(root, [])),
      summary && h('p', { role: 'status', className: `${prefix}__note` }, summary),
    ),
    stale.length > 0 && h('div', { className: `${prefix}__tree` },
      h('p', { className: `${prefix}__hint` }, t(props.kind === 'localOnly' && props.incomplete ? 'localOnlyUnmatched' : 'localOnlyStale')),
      h('ul', { className: `${prefix}__tree-branch` }, stale.map(raw =>
        h('li', { key: raw, className: `${prefix}__tree-leaf` }, h(Checkbox, {
          label: raw, checked: true, disabled,
          onChange: () => props.kind === 'localOnly' && props.onChange(props.rules.filter(rule => rule !== raw)),
        })),
      )),
    ),
  )
}
