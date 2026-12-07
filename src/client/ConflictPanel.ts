import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { Button, Input, Modal, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConflictChoice, ConflictDifference } from '../conflict-plan.ts'
import { prefix } from './styles.ts'

export interface ConflictPanelProps {
  locale?: string
  contextIdentity?: string
  renderTrigger?: (open: () => void, ref: RefObject<HTMLButtonElement | null>) => ReactNode
  /** 地址未保存、父面板忙碌等外部条件；请求期间由本组件另外禁用操作。 */
  disabled: boolean
  /** 同步取得父面板的互斥锁，取得失败时不发请求。 */
  begin: () => boolean
  end: () => void
  /** 确认请求结束后刷新范围；即使结果未知也需要重新读取。 */
  onComplete: () => void
}

const zh = {
  open: '逐项选择同步方向', title: '配置差异',
  hint: '为需要同步的差异选择保留本机还是远端值。再次点击可取消选择；没有选择的项保持原状。凭据不参与这次同步。',
  local: '本机', remote: '远端', keepLocal: '保留本机（上传）', keepRemote: '保留远端（下载）',
  blocked: '当前没有可用的同步方向（本机没有这个条目）。',
  noPull: '远端没有这个条目，不能以远端缺失为由清空本机配置。',
  listing: '正在读取配置差异…', previewing: '正在预览所选改动…', applying: '正在应用所选改动…',
  empty: '没有需要选择的配置差异。', refresh: '重新读取差异', retry: '重试', cancel: '取消', close: '关闭', back: '返回选择',
  search: '按配置路径搜索', noMatches: '没有匹配的配置差异。', count: '显示 {visible} / {total} 项差异',
  resultTitle: '逐项同步结果', finish: '完成', previewHint: '请核对以下改动；只有确认后才会写入。',
  applyingHint: '正在写入配置，请等待结果。此时不能取消。',
  reloadClears: '重新读取后需重新选择同步方向。',
  stale: '同步设置或状态已变化，请重新读取差异。',
  unknownValue: '值未显示',
  preview: '预览所选改动', previewTitle: '所选改动预览', confirm: '确认同步所选改动',
  summary: '已选择 {count} 项（上传 {push} 项，下载 {pull} 项）。',
  listFailed: '无法读取配置差异。请检查同步设置后重试。',
  previewFailed: '无法预览所选改动。请重新读取配置差异后重试。',
  outcomeUnknown: '未收到完整的写入结果。请重新读取差异，核对哪些配置已经同步。',
  valueUnset: '未设置', valueText: '文本值', valueObject: '对象', valueArray: '列表（{count} 项）',
}
const en: typeof zh = {
  open: 'Sync selected differences', title: 'Configuration differences',
  hint: 'Choose which value to keep for each difference you want to sync. Click again to clear a selection. Unselected differences are left unchanged. Credentials are not included.',
  local: 'This device', remote: 'Remote', keepLocal: 'Keep local (upload)', keepRemote: 'Keep remote (download)',
  blocked: 'Neither direction is available because this entry is missing on this device.',
  noPull: 'This entry is missing on the server, so downloading cannot clear the local configuration.',
  listing: 'Reading configuration differences…', previewing: 'Previewing selected changes…', applying: 'Applying selected changes…',
  empty: 'There are no configuration differences to select.', refresh: 'Reload differences', retry: 'Retry', cancel: 'Cancel', close: 'Close', back: 'Back to selection',
  search: 'Search configuration paths', noMatches: 'No matching configuration differences.', count: 'Showing {visible} of {total} differences',
  resultTitle: 'Selected sync result', finish: 'Done', previewHint: 'Review these changes. Nothing is written until you confirm.',
  applyingHint: 'Writing configuration. Wait for the result; this operation cannot be canceled now.',
  reloadClears: 'After reloading, select the sync directions again.',
  stale: 'The sync settings or state have changed. Reload the differences.',
  unknownValue: 'Value hidden',
  preview: 'Preview selected changes', previewTitle: 'Preview of selected changes', confirm: 'Confirm selected changes',
  summary: '{count} selected ({push} to upload, {pull} to download).',
  listFailed: 'Could not read configuration differences. Check sync settings and try again.',
  previewFailed: 'Could not preview the selected changes. Reload the differences and try again.',
  outcomeUnknown: 'The full write result was not received. Reload the differences to check which values were synced.',
  valueUnset: 'Not set', valueText: 'Text value', valueObject: 'Object', valueArray: 'List ({count} items)',
}

function display(value: string, text: typeof zh) {
  if (value === '未设置') return text.valueUnset
  if (value === '文本值') return text.valueText
  if (value === '对象') return text.valueObject
  const list = /^列表（(\d+) 项）$/.exec(value)
  if (list) return text.valueArray.replace('{count}', list[1])
  // 宿主只返回占位描述、布尔值、数字或 null；未知格式不直接显示。
  if (value === 'true' || value === 'false' || value === 'null' || /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) return value
  return text.unknownValue
}

type Phase = 'listing' | 'previewing' | 'applying'
type ListIntent = { direction: 'resolve'; action: 'list' }
type ReviewIntent = { direction: 'resolve'; choices: ConflictChoice[]; confirmation?: string }
type Review = { choices: ConflictChoice[]; confirmation: string; summary: string }
type Feedback = { text: string; state: 'done' | 'error' | 'warning'; result?: boolean }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// 此处只在浏览器使用键路径，不导入宿主的计划计算。
function rowKey(row: Pick<ConflictDifference, 'id' | 'path'>) {
  return JSON.stringify([row.id, ...row.path])
}

function readDifferences(result: unknown): ConflictDifference[] | undefined {
  if (!isObject(result) || !Array.isArray(result.differences)) return undefined
  const keys = new Set<string>()
  const rows: ConflictDifference[] = []
  for (const row of result.differences) {
    if (!isObject(row) || typeof row.id !== 'string' || !row.id || !Array.isArray(row.path) || !row.path.length ||
        !row.path.every(segment => typeof segment === 'string') || typeof row.local !== 'string' ||
        typeof row.remote !== 'string' || typeof row.canPush !== 'boolean' || typeof row.canPull !== 'boolean') return undefined
    const item = { id: row.id, path: row.path as string[], local: row.local, remote: row.remote,
      canPush: row.canPush, canPull: row.canPull }
    const key = rowKey(item)
    if (keys.has(key)) return undefined
    keys.add(key)
    rows.push(item)
  }
  return rows
}

const endpoint = '/api/dsh-settings-sync/run'
const actionButton = { type: 'button', variant: 'outline', size: 'sm' } as const
const footerButton = { type: 'button', variant: 'outline' } as const
const listIntent = { direction: 'resolve', action: 'list' } as const

function rowPath(row: ConflictDifference) {
  return [row.id, ...row.path].join(' › ')
}

export function ConflictPanel({ locale = 'zh', disabled, begin, end, onComplete, contextIdentity, renderTrigger }: ConflictPanelProps) {
  const text = locale.toLowerCase().startsWith('zh') ? zh : en
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<ConflictDifference[] | null>(null)
  const [selection, setSelection] = useState<Record<string, ConflictChoice['side']>>({})
  const [search, setSearch] = useState('')
  const [review, setReview] = useState<Review | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [phase, setPhase] = useState<Phase | null>(null)
  const active = useRef<{ controller: AbortController; phase: Phase } | null>(null)
  const mounted = useRef(false)
  const openButton = useRef<HTMLButtonElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const stageElement = useRef<HTMLDivElement>(null)
  const restoreFocus = useRef(false)
  const lastContext = useRef(contextIdentity)
  useEffect(() => {
    if (lastContext.current === contextIdentity) return
    lastContext.current = contextIdentity
    if (active.current?.phase !== 'applying' && !feedback?.result) cancel()
  }, [contextIdentity])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (active.current?.phase !== 'applying') active.current?.controller.abort()
    }
  }, [])
  useEffect(() => {
    if (!phase && !disabled && !open && restoreFocus.current) {
      restoreFocus.current = false
      const button = openButton.current
      // 取消读取时，入口按钮可能要等父面板释放互斥锁才能恢复焦点。
      // 若用户在等待期间已经操作别处，不抢回焦点。
      if (button?.ownerDocument.activeElement === button?.ownerDocument.body) button?.focus()
    }
    if (!open) return
    // Modal 自己管理进入和退出的焦点；异步替换内容后聚焦当前阶段。
    if (phase || review || feedback) stageElement.current?.focus()
    else searchInput.current?.focus()
  }, [open, phase, disabled, rows, review, feedback])

  async function request(intent: ListIntent | ReviewIntent) {
    if (disabled || active.current) return
    if (!begin()) {
      setReview(null)
      setFeedback({ state: 'error', text: text.stale })
      return
    }
    const isList = 'action' in intent
    const isApply = !isList && Boolean(intent.confirmation)
    const nextPhase: Phase = isList ? 'listing' : isApply ? 'applying' : 'previewing'
    const controller = new AbortController()
    active.current = { controller, phase: nextPhase }
    setPhase(nextPhase)
    setFeedback(null)
    if (isList) { setRows(null); setSelection({}); setReview(null); setSearch('') }
    else if (!isApply) setReview(null)
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1' },
        body: JSON.stringify(intent),
      })
      const result: unknown = await response.json()
      if (!mounted.current || controller.signal.aborted) return
      if (!response.ok) {
        if (isApply) { setReview(null); setRows(null); setSelection({}) }
        const fallback = isList ? text.listFailed : isApply ? text.outcomeUnknown : text.previewFailed
        const detail = isObject(result) && typeof result.error === 'string' ? result.error : ''
        setFeedback({ state: 'error', text: [fallback, detail].filter(Boolean).join('\n'), result: isApply })
        return
      }
      if (isList) {
        const list = readDifferences(result)
        if (!list) throw new Error('Invalid difference list')
        setRows(list)
        return
      }
      if (!isObject(result) || typeof result.summary !== 'string') throw new Error('Invalid sync response')
      if (!isApply && typeof result.confirmation === 'string' && /^[a-f0-9]{64}$/.test(result.confirmation)) {
        setReview({ choices: intent.choices, confirmation: result.confirmation, summary: result.summary })
        return
      }
      if (!Array.isArray(result.changed) || !Array.isArray(result.applied)) throw new Error('Invalid sync result')
      // 预览阶段没有写入凭据或配置；宿主只能在没有改动时直接返回结果。
      if (!isApply && (result.changed.length || result.applied.length)) throw new Error('Missing confirmation')
      setRows(null)
      setReview(null)
      setSelection({})
      setFeedback({ state: result.applied.length < result.changed.length ? 'warning' : 'done', text: result.summary, result: true })
    } catch {
      if (!mounted.current || controller.signal.aborted) return
      if (isApply) { setReview(null); setRows(null); setSelection({}) }
      setFeedback({ state: 'error', text: isList ? text.listFailed : isApply ? text.outcomeUnknown : text.previewFailed, result: isApply })
    } finally {
      active.current = null
      if (mounted.current) setPhase(null)
      end()
      if (isApply) onComplete()
    }
  }

  function cancel() {
    if (active.current?.phase === 'applying') return
    restoreFocus.current = true
    active.current?.controller.abort()
    setOpen(false)
    setRows(null); setReview(null); setSelection({}); setFeedback(null); setSearch('')
  }

  function openDialog() {
    if (open || disabled || active.current) return
    setOpen(true)
    restoreFocus.current = false
    void request(listIntent)
  }

  function backToSelection() {
    if (active.current?.phase === 'applying') return
    if (active.current?.phase === 'previewing') active.current.controller.abort()
    setReview(null)
    setFeedback(null)
  }

  const choices: ConflictChoice[] = (rows ?? []).flatMap(row => {
    const side = selection[rowKey(row)]
    return side ? [{ id: row.id, path: row.path, side }] : []
  })
  const push = choices.filter(choice => choice.side === 'local').length
  const busy = Boolean(phase)
  const controlsDisabled = disabled || busy
  const applying = phase === 'applying'
  const reviewing = Boolean(review || phase === 'previewing' || applying)
  const query = search.trim().toLowerCase()
  const visibleRows = (rows ?? []).filter(row => !query || rowPath(row).toLowerCase().includes(query) ||
    [row.id, ...row.path].join('.').toLowerCase().includes(query))
  const selectedSummary = text.summary.replace('{count}', String(choices.length)).replace('{push}', String(push))
    .replace('{pull}', String(choices.length - push))
  function choose(row: ConflictDifference, side: ConflictChoice['side']) {
    if (controlsDisabled || !(side === 'local' ? row.canPush : row.canPull)) return
    const key = rowKey(row)
    setSelection(current => {
      const next = { ...current }
      if (next[key] === side) delete next[key]
      else next[key] = side
      return next
    })
  }

  function status(state: Feedback['state'] | 'ongoing', message: string) {
    return h('div', { className: `${prefix}__status`, role: state === 'error' ? 'alert' : 'status',
      tabIndex: -1, ref: stageElement },
      h(StateDot, { state }), h('span', { className: `${prefix}__summary` }, message))
  }

  function differenceRow(row: ConflictDifference) {
    const key = rowKey(row)
    const path = rowPath(row)
    return h('div', { key, className: `${prefix}__list-row ${prefix}__conflict-row`, role: 'listitem' },
      h('div', { className: `${prefix}__row-main ${prefix}__summary` }, path),
      h('div', { className: `${prefix}__conflict-values`, role: 'group', 'aria-label': path },
        ...(['local', 'remote'] as const).map(side => h('div', { key: side, className: `${prefix}__conflict-side` },
          h('div', { className: `${prefix}__row-main` },
            h('span', { className: `${prefix}__hint` }, `${text[side]}: `),
            h('span', null, display(row[side], text))),
          h(Button, { ...actionButton, variant: selection[key] === side ? 'primary' : 'outline',
            'aria-pressed': selection[key] === side,
            disabled: controlsDisabled || !(side === 'local' ? row.canPush : row.canPull),
            onClick: () => choose(row, side),
          }, side === 'local' ? text.keepLocal : text.keepRemote),
        ))),
      !row.canPull && h('p', { className: `${prefix}__hint` }, row.canPush ? text.noPull : text.blocked),
    )
  }

  function dialogBody() {
    if (feedback?.result) return status(feedback.state, feedback.text)
    if (applying) return status('ongoing', text.applyingHint)
    if (phase === 'listing' || phase === 'previewing') return status('ongoing', text[phase])
    if (review) return h(Fragment, null,
      h('div', { className: `${prefix}__hint`, ref: stageElement, tabIndex: -1 }, text.previewHint),
      h('div', { className: `${prefix}__summary` }, review.summary),
    )
    if (!rows) return feedback ? status(feedback.state, feedback.text) : null
    if (!rows.length) return status('done', text.empty)
    return h(Fragment, null,
      h('p', { className: `${prefix}__hint` }, text.hint),
      feedback && h(Fragment, null,
        status(feedback.state, feedback.text),
        h('div', { className: `${prefix}__toolbar` },
          h(Button, { ...actionButton, disabled: controlsDisabled, onClick: () => void request(listIntent) }, text.refresh),
          h('span', { className: `${prefix}__hint` }, text.reloadClears))),
      h('div', { className: `${prefix}__toolbar` },
        h(Input, { className: `${prefix}__conflict-search`, type: 'search', ref: searchInput, value: search,
          'aria-label': text.search, placeholder: text.search, disabled: controlsDisabled,
          onChange: event => setSearch(event.currentTarget.value) }),
        h('span', { className: `${prefix}__hint`, role: 'status' }, text.count
          .replace('{visible}', String(visibleRows.length)).replace('{total}', String(rows.length)))),
      visibleRows.length ? h('div', { className: `${prefix}__list`, role: 'list', 'aria-label': text.title }, visibleRows.map(differenceRow))
        : h('p', { role: 'status', className: `${prefix}__hint` }, text.noMatches),
    )
  }

  function dialogFooter() {
    if (applying) return h(Button, { ...footerButton, disabled: true }, text.applying)
    if (feedback?.result) return h(Fragment, null,
      h(Button, { ...footerButton, disabled: controlsDisabled, onClick: () => void request(listIntent) }, text.refresh),
      h(Button, { ...footerButton, variant: 'primary', onClick: cancel }, text.finish))
    if (phase === 'listing') return h(Button, { ...footerButton, onClick: cancel }, text.cancel)
    if (!rows && !reviewing) return h(Fragment, null,
      h(Button, { ...footerButton, onClick: cancel }, text.cancel),
      h(Button, { ...footerButton, variant: 'primary', disabled: controlsDisabled, onClick: () => void request(listIntent) }, text.retry))
    if (rows && !rows.length) return h(Button, { ...footerButton, variant: 'primary', onClick: cancel }, text.finish)
    return h(Fragment, null,
      h('span', { className: `${prefix}__footer-summary`, role: 'status' }, selectedSummary),
      h(Button, { ...footerButton, onClick: reviewing ? backToSelection : cancel }, reviewing ? text.back : text.cancel),
      reviewing ? h(Button, { ...footerButton, variant: 'primary', disabled: controlsDisabled || !review,
        onClick: () => { if (review) void request({ direction: 'resolve', choices: review.choices, confirmation: review.confirmation }) } }, text.confirm)
        : h(Button, { ...footerButton, variant: 'primary', disabled: controlsDisabled || !choices.length,
          onClick: () => void request({ direction: 'resolve', choices }) }, text.preview),
    )
  }

  return h(Fragment, null,
    renderTrigger ? renderTrigger(openDialog, openButton) : h(Button, { ...actionButton, ref: openButton, disabled: controlsDisabled, 'aria-haspopup': 'dialog',
      onClick: openDialog }, text.open),
    h(Modal, { open, onClose: cancel, title: feedback?.result ? text.resultTitle : reviewing ? text.previewTitle : text.title,
      closeLabel: applying ? text.applyingHint : text.close,
      className: `${prefix}__dialog ${prefix}__dialog-wide${applying ? ` ${prefix}__dialog-locked` : ''}`,
      contentClassName: `${prefix}__dialog-content`,
      // 写入时关闭按钮隐藏、页脚按钮停用，把 Tab 焦点留在当前进度提示。
      onKeyDownCapture: event => {
        if (active.current?.phase === 'applying' && event.key === 'Tab') {
          event.preventDefault()
          stageElement.current?.focus()
        }
      },
      footer: h('div', { className: `${prefix}__dialog-footer` }, dialogFooter()),
    }, h('div', { className: `${prefix}__dialog-body` }, dialogBody())),
  )
}
