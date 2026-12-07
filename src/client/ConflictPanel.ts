import { createElement as h, useEffect, useId, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConflictChoice, ConflictDifference } from '../conflict-plan.ts'
import { prefix } from './styles.ts'

export interface ConflictPanelProps {
  locale?: string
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
  empty: '没有需要选择的配置差异。', refresh: '重新读取差异', cancel: '取消', back: '返回选择',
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
  empty: 'There are no configuration differences to select.', refresh: 'Reload differences', cancel: 'Cancel', back: 'Back to selection',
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
  return list ? text.valueArray.replace('{count}', list[1]) : value
}

type Phase = 'listing' | 'previewing' | 'applying'
type ListIntent = { direction: 'resolve'; action: 'list' }
type ReviewIntent = { direction: 'resolve'; choices: ConflictChoice[]; confirmation?: string }
type Review = { choices: ConflictChoice[]; confirmation: string; summary: string }
type Feedback = { text: string; error: boolean }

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
    if (!isObject(row) || typeof row.id !== 'string' || !Array.isArray(row.path) || !row.path.length ||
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

export function ConflictPanel({ locale = 'zh', disabled, begin, end, onComplete }: ConflictPanelProps) {
  const text = locale.toLowerCase().startsWith('zh') ? zh : en
  const headingId = `${prefix}-conflicts-${useId()}`
  const [rows, setRows] = useState<ConflictDifference[] | null>(null)
  const [selection, setSelection] = useState<Record<string, ConflictChoice['side']>>({})
  const [review, setReview] = useState<Review | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [phase, setPhase] = useState<Phase | null>(null)
  const active = useRef<{ controller: AbortController; phase: Phase } | null>(null)
  const mounted = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const openButton = useRef<HTMLButtonElement>(null)
  const feedbackElement = useRef<HTMLParagraphElement>(null)
  const focusNext = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (active.current?.phase !== 'applying') active.current?.controller.abort()
    }
  }, [])
  useEffect(() => {
    if (phase || !focusNext.current) return
    focusNext.current = false
    if (feedback) feedbackElement.current?.focus()
    else if (rows || review) heading.current?.focus()
    else openButton.current?.focus()
  }, [phase, rows, review, feedback])

  async function request(intent: ListIntent | ReviewIntent) {
    if (disabled || active.current || !begin()) return
    const isList = 'action' in intent
    const isApply = !isList && Boolean(intent.confirmation)
    const nextPhase: Phase = isList ? 'listing' : isApply ? 'applying' : 'previewing'
    const controller = new AbortController()
    active.current = { controller, phase: nextPhase }
    setPhase(nextPhase)
    setFeedback(null)
    if (isList) { setRows(null); setSelection({}); setReview(null) }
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
        setFeedback({ error: true, text: isObject(result) && typeof result.error === 'string' ? result.error : fallback })
        return
      }
      if (isList) {
        const list = readDifferences(result)
        if (!list) throw new Error('Invalid difference list')
        setRows(list)
        return
      }
      if (!isObject(result) || typeof result.summary !== 'string') throw new Error('Invalid sync response')
      if (!isApply && typeof result.confirmation === 'string' && result.confirmation.length) {
        setReview({ choices: intent.choices, confirmation: result.confirmation, summary: result.summary })
        return
      }
      if (!Array.isArray(result.changed) || !Array.isArray(result.applied)) throw new Error('Invalid sync result')
      // 预览阶段没有写入凭据或配置；宿主只能在没有改动时直接返回结果。
      if (!isApply && (result.changed.length || result.applied.length)) throw new Error('Missing confirmation')
      setRows(null)
      setReview(null)
      setSelection({})
      setFeedback({ error: result.applied.length < result.changed.length, text: result.summary })
    } catch {
      if (!mounted.current || controller.signal.aborted) return
      if (isApply) { setReview(null); setRows(null); setSelection({}) }
      setFeedback({ error: true, text: isList ? text.listFailed : isApply ? text.outcomeUnknown : text.previewFailed })
    } finally {
      active.current = null
      if (mounted.current) {
        focusNext.current = true
        setPhase(null)
      }
      end()
      if (isApply) onComplete()
    }
  }

  function cancel() {
    if (active.current?.phase === 'applying') return
    active.current?.controller.abort()
    setRows(null); setReview(null); setSelection({}); setFeedback(null)
    if (active.current) focusNext.current = true
    else openButton.current?.focus()
  }

  const choices: ConflictChoice[] = (rows ?? []).flatMap(row => {
    const side = selection[rowKey(row)]
    return side ? [{ id: row.id, path: row.path, side }] : []
  })
  const push = choices.filter(choice => choice.side === 'local').length
  const busy = Boolean(phase)
  const controlsDisabled = disabled || busy
  function choose(row: ConflictDifference, side: ConflictChoice['side']) {
    if (controlsDisabled || !(side === 'local' ? row.canPush : row.canPull)) return
    const key = rowKey(row)
    setSelection(current => {
      const next = { ...current }
      if (next[key] === side) delete next[key]
      else next[key] = side
      return next
    })
    setFeedback(null)
  }

  return h('div', { className: `${prefix}__group`, 'aria-busy': busy },
    h('div', { className: `${prefix}__actions` },
      h(Button, { ...actionButton, ref: openButton, disabled: controlsDisabled,
        onClick: () => void request({ direction: 'resolve', action: 'list' }) }, rows || review ? text.refresh : text.open),
      (rows || review || (phase && phase !== 'applying')) && h(Button, { ...actionButton,
        disabled: phase === 'applying', onClick: cancel }, text.cancel),
    ),
    phase && h('div', { role: 'status' }, h('p', null, text[phase]), h('progress', { 'aria-label': text[phase] })),
    rows && !review && h('section', { className: `${prefix}__preview`, 'aria-labelledby': headingId },
      h('h4', { id: headingId, ref: heading, tabIndex: -1 }, text.title),
      h('p', { className: `${prefix}__hint` }, text.hint),
      !rows.length && h('p', { role: 'status' }, text.empty),
      Boolean(rows.length) && h('div', { className: `${prefix}__preview-scroll ${prefix}__group`, role: 'region',
        tabIndex: 0, 'aria-labelledby': headingId }, ...rows.map(row => {
        const key = rowKey(row)
        const path = [row.id, ...row.path].join(' › ')
        return h('div', { key, className: `${prefix}__group`, role: 'group', 'aria-label': path },
          h('p', { className: `${prefix}__summary` }, path),
          h('p', { className: `${prefix}__hint` }, `${text.local}: ${display(row.local, text)} · ${text.remote}: ${display(row.remote, text)}`),
          h('div', { className: `${prefix}__actions` }, ...(['local', 'remote'] as const).map(side => h(Button, {
            ...actionButton, key: side, variant: selection[key] === side ? 'primary' : 'outline',
            'aria-pressed': selection[key] === side,
            disabled: controlsDisabled || !(side === 'local' ? row.canPush : row.canPull),
            onClick: () => choose(row, side),
          }, side === 'local' ? text.keepLocal : text.keepRemote))),
          (!row.canPush && !row.canPull || row.canPush && !row.canPull) && h('p', { className: `${prefix}__hint` },
            row.canPush ? text.noPull : text.blocked),
        )
      })),
      Boolean(rows.length) && h('p', { className: `${prefix}__hint`, role: 'status' }, text.summary
        .replace('{count}', String(choices.length)).replace('{push}', String(push)).replace('{pull}', String(choices.length - push))),
      Boolean(rows.length) && h('div', { className: `${prefix}__actions` },
        h(Button, { ...actionButton, disabled: controlsDisabled || !choices.length,
          onClick: () => void request({ direction: 'resolve', choices }) }, text.preview)),
    ),
    review && h('section', { className: `${prefix}__preview`, 'aria-labelledby': headingId },
      h('h4', { id: headingId, ref: heading, tabIndex: -1 }, text.previewTitle),
      h('div', { className: `${prefix}__preview-scroll`, role: 'region', tabIndex: 0, 'aria-labelledby': headingId },
        h('p', { className: `${prefix}__summary` }, review.summary)),
      h('div', { className: `${prefix}__actions` },
        h(Button, { ...actionButton, disabled: controlsDisabled, onClick: () => { setReview(null); focusNext.current = true } }, text.back),
        h(Button, { ...actionButton, variant: 'primary', disabled: controlsDisabled,
          onClick: () => void request({ direction: 'resolve', choices: review.choices, confirmation: review.confirmation }) }, text.confirm),
      ),
    ),
    feedback && h('p', { ref: feedbackElement, tabIndex: -1, role: feedback.error ? 'alert' : 'status',
      className: `${prefix}__summary` + (feedback.error ? ` ${prefix}__error` : '') }, feedback.text),
  )
}
