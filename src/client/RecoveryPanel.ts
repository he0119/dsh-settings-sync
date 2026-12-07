import { createElement as h, Fragment, useEffect, useId, useRef, useState } from 'react'
import { Button, IconArchiveOutlineRegular, IconClockOutlineRegular, Modal, SegmentedTabs, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { historyKey, isObject, parseBackupList, parseHistoryList, parseRestoreResult, restoreChangeCount, restoreOutcome } from './recovery-model.ts'
import type { Backup, BackupList, HistoryList, HistoryRecord, RestoreResult } from './recovery-model.ts'
import { prefix } from './styles.ts'
import { ActionMenu } from './ActionMenu.ts'

export interface RecoveryPanelProps {
  showHistory?: boolean
  locale?: string
  contextIdentity?: string
  disabled: boolean
  begin: () => boolean
  end: () => void
  onComplete: () => void
}

const zh = {
  management: '历史与备份',
  history: '同步历史', localHistory: '本机', remoteHistory: '远端',
  historyHint: '仅记录配置键和凭据数量，时间按浏览器时区显示。',
  localEmpty: '本机暂无同步记录。', remoteEmpty: '暂无远端上传记录（旧版快照可能没有历史）。',
  historyIncomplete: '未取得记录，无法确认是否为空。请刷新重试。',
  loadingHistory: '正在读取同步历史…', historyFailed: '无法读取同步历史，请检查同步设置后重试。',
  historyInvalid: '历史记录格式不正确，请刷新后重试。',
  recordCount: '{count} 条记录', configWritten: '已写入 {count} 个配置键', attempted: '尝试改动的配置键：{count} 个',
  credentialCount: '{count} 项凭据', omitted: '另有 {count} 个已写入的配置键未逐项列出。',
  credentialChanges: '凭据：新增 {added} 项，替换 {replaced} 项。', credentialsRestored: '凭据：恢复 {count} 项。',
  push: '上传', pull: '下载', auto: '自动同步', resolve: '解决冲突', restore: '恢复备份',
  success: '成功', partial: '部分完成', failed: '未完成', web: '手动操作',
  added: '新增', modified: '修改', deleted: '删除', details: '详情', collapse: '收起',
  backups: '备份与恢复',
  backupHint: '备份仅存本机。如果已有后续改动，恢复会被拒绝。建议恢复前关闭自动同步。',
  loadingBackups: '正在读取备份列表…', backupsFailed: '无法读取备份，请检查同步设置和加密密钥后重试。',
  backupsInvalid: '备份列表格式不正确，请刷新后重试。',
  backupsEmpty: '当前没有可用备份。', backupUnavailable: '有 {count} 份备份无法打开（可能使用了不同的同步密钥）。',
  remote: '服务器快照', 'local-config': '本机配置', 'local-credentials': '本机凭据',
  backupCount: '{count} 份备份', changed: '{count} 项改动', previewBackup: '预览恢复',
  previewing: '正在核对备份与当前内容…', applying: '正在恢复备份…',
  preview: '恢复预览', result: '恢复结果', previewHint: '请核对恢复目标和改动。确认后才会写入。',
  restorePlanned: '计划恢复：{count} 项。', restoreApplied: '已恢复：{count} 项。', restoreCredentialCount: '计划恢复的凭据：{count} 项。',
  credentialsFile: '凭据文件', confirm: '确认恢复', back: '返回备份列表', close: '关闭', refresh: '刷新', retry: '重试',
  restoreFailed: '无法预览或恢复这份备份，请检查同步设置后重新预览。', busy: '当前无法执行操作，请稍后重试。',
  unknown: '未收到可确认的恢复结果。请刷新备份和同步范围，核对当前状态后再决定是否重新预览。',
  noChanges: '没有需要恢复的改动。', restored: '恢复完成。',
  restorePartial: '备份只恢复了部分改动，请核对当前状态。', restoreNotApplied: '备份未能恢复，请核对当前状态。',
  closeBlocked: '恢复正在进行，暂不能关闭。',
} as const

const en = {
  management: 'History & backups',
  history: 'Sync history', localHistory: 'Local', remoteHistory: 'Remote',
  historyHint: 'Only configuration keys and credential counts are recorded. Times use your browser time zone.',
  localEmpty: 'No sync history on this device yet.', remoteEmpty: 'No remote upload history yet (older snapshots may lack history).',
  historyIncomplete: 'No records received; the history may not be empty. Refresh and try again.',
  loadingHistory: 'Loading sync history…', historyFailed: 'Could not load sync history. Check the sync settings and try again.',
  historyInvalid: 'The sync history response was invalid. Refresh and try again.',
  recordCount: '{count} records', configWritten: '{count} configuration keys written', attempted: 'Configuration keys attempted: {count}',
  credentialCount: '{count} credentials', omitted: '{count} other keys were written but are not individually listed.',
  credentialChanges: 'Credentials: {added} added, {replaced} replaced.', credentialsRestored: 'Credentials restored: {count}.',
  push: 'Upload', pull: 'Download', auto: 'Automatic sync', resolve: 'Resolve conflicts', restore: 'Restore backup',
  success: 'Successful', partial: 'Partially completed', failed: 'Failed', web: 'Manual operation',
  added: 'Add', modified: 'Modify', deleted: 'Delete', details: 'Details', collapse: 'Collapse',
  backups: 'Backups and recovery',
  backupHint: 'Backups are stored on this device. Recovery is refused if later changes would be overwritten. Consider turning off automatic sync first.',
  loadingBackups: 'Loading backups…', backupsFailed: 'Could not load backups. Check the sync settings and encryption key, then try again.',
  backupsInvalid: 'The backup list response was invalid. Refresh and try again.',
  backupsEmpty: 'No available backups.', backupUnavailable: '{count} backups could not be opened (they may use a different sync key).',
  remote: 'Server snapshot', 'local-config': 'Local configuration', 'local-credentials': 'Local credentials',
  backupCount: '{count} backups', changed: '{count} changes', previewBackup: 'Preview recovery',
  previewing: 'Checking the backup against current contents…', applying: 'Restoring backup…',
  preview: 'Recovery preview', result: 'Recovery result', previewHint: 'Review the destination and changes. Nothing is written until you confirm.',
  restorePlanned: 'Items to restore: {count}.', restoreApplied: 'Items restored: {count}.', restoreCredentialCount: 'Credentials to restore: {count}.',
  credentialsFile: 'Credential file', confirm: 'Confirm recovery', back: 'Back to backups', close: 'Close', refresh: 'Refresh', retry: 'Retry',
  restoreFailed: 'Could not preview or restore this backup. Check the sync settings and preview again.', busy: 'The operation is currently unavailable. Try again later.',
  unknown: 'The recovery result could not be confirmed. Refresh backups and sync scope, check the current state, then decide whether to preview again.',
  noChanges: 'There are no changes to restore.', restored: 'Recovery completed.',
  restorePartial: 'Only some changes were restored. Check the current state.', restoreNotApplied: 'The backup could not be restored. Check the current state.',
  closeBlocked: 'Recovery in progress; cannot close yet.',
} satisfies Record<keyof typeof zh, string>

type Words = Record<keyof typeof zh, string>
type Dialog = 'history' | 'backups'
type HistoryTab = 'local' | 'remote'
type Request = { kind: 'history' } | { kind: 'backups' } | { kind: 'preview'; backup: Backup } | { kind: 'apply'; backup: Backup; confirmation: string }
type Preview = RestoreResult & { confirmation: string }
type Feedback = { text: string; error: boolean; previewError?: boolean }
type ActiveRequest = { controller: AbortController; kind: Request['kind']; release: () => void }
const endpoint = '/api/dsh-settings-sync/run'
const button = { type: 'button', variant: 'outline', size: 'sm' } as const
const modalClass = `${prefix}__dialog ${prefix}__dialog-wide`

function message(template: string, values: Record<string, number>) {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => key in values ? String(values[key]) : match)
}

function status(text: string, state: StateDotState) {
  const error = state === 'error' || state === 'warning'
  return h('p', { className: `${prefix}__status${state === 'error' ? ` ${prefix}__error` : ''}`, role: error ? 'alert' : 'status' },
    h(StateDot, { state }), h('span', { className: `${prefix}__summary` }, text))
}

function HistoryRow({ record, words, date }: { record: HistoryRecord; words: Words; date: (value: string) => string }) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const credentials = record.restoredCredentials ?? (record.credentials ? record.credentials.added + record.credentials.replaced : undefined)
  const hasDetails = !!((record.channel && record.channel !== record.direction) || record.changes.length || record.omittedChanges || record.attemptedChanges !== undefined || credentials !== undefined)
  return h('li', { className: `${prefix}__list-row ${prefix}__history-row` },
    h('div', { className: `${prefix}__row-main` },
      h('div', { className: `${prefix}__row-heading` },
        h('time', { dateTime: record.time, title: record.time }, date(record.time)),
        h('span', null, words[record.direction]), h('span', { className: `${prefix}__note` }, record.device.name),
        h(Tag, { tone: record.result === 'success' ? 'success' : record.result === 'partial' ? 'warning' : 'danger' }, words[record.result]),
      ),
      h('div', { className: `${prefix}__note` }, [message(words.configWritten, { count: record.changes.length + record.omittedChanges }),
        credentials === undefined ? null : message(words.credentialCount, { count: credentials })].filter(Boolean).join(' · ')),
    ),
    hasDetails && h(Button, { ...button, variant: 'ghost', 'aria-expanded': expanded, 'aria-controls': id,
      'aria-label': `${expanded ? words.collapse : words.details} · ${date(record.time)} · ${words[record.direction]} · ${record.device.name}`,
      onClick: () => setExpanded(value => !value) },
      expanded ? words.collapse : words.details),
    hasDetails && (expanded ? h('div', { id, className: `${prefix}__row-details` },
      record.channel && record.channel !== record.direction && h('p', { className: `${prefix}__note` }, words[record.channel]),
      record.attemptedChanges !== undefined && h('p', null, message(words.attempted, { count: record.attemptedChanges })),
      record.changes.length > 0 && h('ul', { className: `${prefix}__tree-branch` }, ...record.changes.map((change, index) =>
        h('li', { key: index, className: `${prefix}__summary` }, `${words[change.direction]} · ${words[change.action]} · `, historyKey(change)))),
      record.omittedChanges > 0 && h('p', { className: `${prefix}__note` }, message(words.omitted, { count: record.omittedChanges })),
      record.credentials && h('p', null, message(words.credentialChanges, record.credentials)),
      record.restoredCredentials !== undefined && h('p', null, message(words.credentialsRestored, { count: record.restoredCredentials })),
    ) : h('div', { id, hidden: true })),
  )
}

/** 历史和备份分别按需读取，恢复写入只能由预览上的明确确认触发。 */
export function RecoveryPanel({ locale, disabled, begin, end, onComplete, showHistory = false, contextIdentity }: RecoveryPanelProps) {
  const chinese = !locale || locale.toLowerCase().startsWith('zh')
  const words: Words = chinese ? zh : en
  const format = new Intl.DateTimeFormat(chinese ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'medium' })
  const date = (value: string) => format.format(new Date(value))
  const id = `${prefix}-recovery-${useId()}`
  const [dialog, setDialog] = useState<Dialog>()
  const [historyTab, setHistoryTab] = useState<HistoryTab>('local')
  const [history, setHistory] = useState<HistoryList>()
  const [backups, setBackups] = useState<BackupList>()
  const [historyError, setHistoryError] = useState<string>()
  const [backupError, setBackupError] = useState<string>()
  const [selected, setSelected] = useState<Backup>()
  const [preview, setPreview] = useState<Preview>()
  const [feedback, setFeedback] = useState<Feedback>()
  const [pending, setPending] = useState<Request['kind']>()
  const active = useRef<ActiveRequest | null>(null)
  const mounted = useRef(false)
  const selectedId = useRef<string | undefined>(undefined)
  const stageHeading = useRef<HTMLDivElement>(null)
  const backupButton = useRef<HTMLButtonElement>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  const busy = disabled || pending !== undefined
  const applying = pending === 'apply'
  const lastContext = useRef(contextIdentity)
  useEffect(() => {
    if (lastContext.current === contextIdentity) return
    lastContext.current = contextIdentity
    if (active.current?.kind !== 'apply' && !(selected && feedback && !feedback.previewError)) closeDialog()
  }, [contextIdentity])

  // 读操作取消时立即释放父面板；旧响应及其 finally 不再有权改变新弹窗或解锁新请求。
  function cancelRead() {
    const operation = active.current
    if (!operation || operation.kind === 'apply') return
    active.current = null
    operation.controller.abort()
    operation.release()
    if (mounted.current) setPending(undefined)
  }

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // 已发送确认的请求不主动断开：仍需等待宿主结果或连接失败后通知父面板。
      cancelRead()
    }
  }, [])
  useEffect(() => {
    if (dialog !== 'backups' || document.activeElement !== document.body) return
    if (selected) stageHeading.current?.focus()
    else if (!pending) backupButton.current?.focus()
  }, [dialog, selected, pending, preview, feedback])

  function clearRestore() {
    setSelected(undefined)
    setPreview(undefined)
    setFeedback(undefined)
  }

  async function request(intent: Request) {
    if (busy || active.current) return
    // 不重用已取消、已消费或不属于当前预览的确认值。
    if (intent.kind === 'apply' && (selected !== intent.backup || preview?.confirmation !== intent.confirmation)) return
    if (!begin()) {
      if (intent.kind === 'history') setHistoryError(words.busy)
      else if (intent.kind === 'backups') setBackupError(words.busy)
      else if (intent.kind === 'preview') { setSelected(intent.backup); setPreview(undefined); setFeedback({ text: words.busy, error: true, previewError: true }) }
      // 没有发送确认；仍保留预览供用户检查。
      else setFeedback({ text: words.busy, error: true })
      return
    }
    const controller = new AbortController()
    const operation: ActiveRequest = { controller, kind: intent.kind, release: end }
    active.current = operation
    setPending(intent.kind)
    if (intent.kind === 'history') { setHistory(undefined); setHistoryError(undefined) }
    else if (intent.kind === 'backups') { setBackups(undefined); setBackupError(undefined); clearRestore() }
    else { setSelected(intent.backup); setPreview(undefined); setFeedback(undefined) }
    const writing = intent.kind === 'apply'
    // 确认一旦发出，历史及备份可能变化，不继续展示先前列表。
    if (writing) { setHistory(undefined); setHistoryError(undefined); setBackups(undefined); setBackupError(undefined) }
    let refresh = writing
    const current = () => mounted.current && active.current === operation && !controller.signal.aborted
    const body = intent.kind === 'history' ? { direction: 'history', action: 'list' } :
      intent.kind === 'backups' ? { direction: 'restore', action: 'list' } :
      intent.kind === 'preview' ? { direction: 'restore', backupId: intent.backup.id } :
      { direction: 'restore', backupId: intent.backup.id, confirmation: intent.confirmation }
    const fallback = intent.kind === 'history' ? words.historyFailed : intent.kind === 'backups' ? words.backupsFailed : words.restoreFailed
    function fail(text: string) {
      if (!current()) return
      if (intent.kind === 'history') setHistoryError(text)
      else if (intent.kind === 'backups') setBackupError(text)
      else setFeedback({ error: true, previewError: !writing, text: writing && text !== words.unknown ? `${text}\n${words.unknown}` : text })
    }
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1' },
        body: JSON.stringify(body),
      })
      const result: unknown = await response.json()
      if (!current()) return
      if (!response.ok) { fail(isObject(result) && typeof result.error === 'string' ? result.error : fallback); return }
      if (intent.kind === 'history') {
        const list = parseHistoryList(result)
        if (!list) { fail(words.historyInvalid); return }
        setHistory(list)
      } else if (intent.kind === 'backups') {
        const list = parseBackupList(result)
        if (!list) { fail(words.backupsInvalid); return }
        setBackups(list)
      } else {
        const restored = parseRestoreResult(result, intent.backup.target)
        if (!restored) { fail(writing ? words.unknown : fallback); return }
        if (restored.confirmation) {
          if (writing) { fail(words.unknown); return }
          setPreview({ ...restored, confirmation: restored.confirmation })
          return
        }
        if (!writing && (restored.changed.length || restored.applied.length || restored.appliedCount)) { fail(fallback); return }
        refresh = true
        const outcome = restoreOutcome(restored)
        const error = outcome === 'partial'
        const headline = outcome === 'noChanges' ? words.noChanges : error ?
          (restored.applied.length || restored.appliedCount ? words.restorePartial : words.restoreNotApplied) : words.restored
        if (restored.applied.length || restored.appliedCount) { setHistory(undefined); setBackups(undefined) }
        // 宿主 summary 只含配置键、分类计数和原因，不含配置值或凭据名称。
        const applied = restored.appliedCount === undefined ? undefined : message(words.restoreApplied, { count: restored.appliedCount })
        setFeedback({ error, text: [headline, applied, restored.summary].filter(Boolean).join('\n') })
      }
    } catch {
      fail(writing ? words.unknown : fallback)
    } finally {
      if (active.current === operation) {
        active.current = null
        if (mounted.current) setPending(undefined)
        // 即使确认失败或响应丢失，配置/凭据也可能部分写入；解锁后始终刷新父面板。
        try { operation.release() } finally { if (refresh) onComplete() }
      }
    }
  }

  function openDialog(kind: Dialog) {
    if (busy || active.current) return
    setDialog(kind)
    setHistory(undefined); setHistoryError(undefined); setHistoryTab('local')
    setBackups(undefined); setBackupError(undefined); clearRestore()
    selectedId.current = undefined
    void request({ kind })
  }

  function closeDialog() {
    // 官方 Modal 的关闭按钮、遮罩及 Escape 都走同一回调。
    if (applying || active.current?.kind === 'apply') return
    restoreFocus.current = Boolean(dialog)
    cancelRead()
    setDialog(undefined)
    setHistory(undefined); setHistoryError(undefined); setBackups(undefined); setBackupError(undefined); clearRestore()
    selectedId.current = undefined
  }
  useEffect(() => {
    if (!dialog && !busy && restoreFocus.current) {
      restoreFocus.current = false
      if (document.activeElement === document.body) menuButton.current?.focus()
    }
  }, [dialog, busy])

  function backToBackups() {
    if (applying || active.current?.kind === 'apply') return
    cancelRead()
    clearRestore()
    // 确认后旧列表已失效，返回时读取新列表。预览取消则直接回到原列表。
    if (!backups) {
      if (disabled) setBackupError(words.busy)
      else void request({ kind: 'backups' })
    }
  }

  function backupIdentity(backup: Backup) {
    return h('div', { className: `${prefix}__row-heading` },
      h('time', { dateTime: backup.createdAt, title: backup.createdAt }, date(backup.createdAt)),
      h('span', null, words[backup.target]), h(Tag, { tone: 'quiet' }, words[backup.direction]))
  }

  function historyBody() {
    const tabs = ['local', 'remote'] as const
    const records = history?.[historyTab]
    return h('div', { className: `${prefix}__dialog-body` },
      h('div', { className: `${prefix}__toolbar` }, h(SegmentedTabs<HistoryTab>, { size: 'sm', label: words.history, value: historyTab, onChange: setHistoryTab,
        items: [
          { value: 'local', label: words.localHistory, id: `${id}-local`, panelId: `${id}-local-panel` },
          { value: 'remote', label: words.remoteHistory, id: `${id}-remote`, panelId: `${id}-remote-panel` },
        ],
      })),
      h('p', { className: `${prefix}__note` }, words.historyHint),
      pending === 'history' && status(words.loadingHistory, 'ongoing'),
      historyError && status(historyError, 'error'),
      history?.warning && status(history.warning, 'warning'),
      ...tabs.map(tab => h('div', { key: tab, id: `${id}-${tab}-panel`, role: 'tabpanel', tabIndex: 0, 'aria-labelledby': `${id}-${tab}`, hidden: historyTab !== tab },
        historyTab === tab && records && (records.length ? h('ul', { className: `${prefix}__list` },
          ...[...records].sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).map(record => h(HistoryRow, { key: record.id, record, words, date }))) :
          status(history?.warning ? words.historyIncomplete : tab === 'local' ? words.localEmpty : words.remoteEmpty, 'idle')))),
    )
  }

  function backupsBody() {
    return h('div', { className: `${prefix}__dialog-body` },
      h('p', { className: `${prefix}__note` }, words.backupHint),
      pending === 'backups' && status(words.loadingBackups, 'ongoing'),
      backupError && status(backupError, 'error'),
      backups && h(Fragment, null,
        backups.unavailable > 0 && status(message(words.backupUnavailable, { count: backups.unavailable }), 'warning'),
        backups.backups.length ? h('ul', { className: `${prefix}__list` }, ...[...backups.backups]
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
          .map(backup => h('li', { key: backup.id, className: `${prefix}__list-row` },
            h('div', { className: `${prefix}__row-main` }, backupIdentity(backup),
              h('p', { className: `${prefix}__note` }, message(words.changed, { count: backup.changed }))),
            h(Button, { ...button, ref: selectedId.current === backup.id ? backupButton : undefined, disabled: busy,
              'aria-label': `${words.previewBackup} · ${words[backup.target]} · ${date(backup.createdAt)}`,
              onClick: () => { selectedId.current = backup.id; void request({ kind: 'preview', backup }) },
            }, words.previewBackup),
          ))) : status(words.backupsEmpty, 'idle'),
      ),
    )
  }

  function restoreBody(backup: Backup) {
    return h('div', { className: `${prefix}__dialog-body` },
      h('div', { ref: stageHeading, tabIndex: -1 }, backupIdentity(backup)),
      pending === 'preview' && status(words.previewing, 'ongoing'),
      applying && status(words.applying, 'ongoing'),
      feedback && status(feedback.text, feedback.error ? 'error' : 'done'),
      preview && h(Fragment, null,
        h('p', { className: `${prefix}__note` }, words.previewHint),
        h('p', null, message(words.restorePlanned, { count: restoreChangeCount(preview) })),
        preview.credentialCounts ? h('p', null, message(words.restoreCredentialCount, { count: preview.credentialCounts.changed })) :
          preview.changed.includes('凭据文件') && h('p', null, words.credentialsFile),
        h('ul', { className: `${prefix}__list` }, ...preview.changed.filter(key => key !== '凭据文件').map(key =>
          h('li', { key, className: `${prefix}__list-row ${prefix}__summary` }, h('span', { className: `${prefix}__row-main` }, key)))),
      ),
    )
  }

  function listFooter(kind: Dialog) {
    const count = kind === 'history' ? history?.[historyTab].length : backups?.backups.length
    const problem = kind === 'history' ? historyError || history?.warning : backupError || backups?.unavailable
    return h('div', { className: `${prefix}__dialog-footer` },
      count !== undefined && !(kind === 'history' && count === 0 && history?.warning) && h('span', { className: `${prefix}__footer-summary` }, message(kind === 'history' ? words.recordCount : words.backupCount, { count })),
      h(Button, { ...button, disabled: busy, onClick: () => void request({ kind }) }, problem ? words.retry : words.refresh),
      h(Button, { ...button, onClick: closeDialog }, words.close),
    )
  }

  function restoreFooter(backup: Backup) {
    if (applying) return h(Button, { ...button, disabled: true }, words.applying)
    return h('div', { className: `${prefix}__dialog-footer` },
      h(Button, { ...button, onClick: backToBackups }, words.back),
      preview ? h(Button, { ...button, variant: 'primary', disabled: busy, onClick: () => void request({ kind: 'apply', backup, confirmation: preview.confirmation }) }, words.confirm) :
        feedback?.previewError ? h(Button, { ...button, variant: 'primary', disabled: busy, onClick: () => void request({ kind: 'preview', backup }) }, words.retry) :
          h(Button, { ...button, onClick: closeDialog }, words.close),
    )
  }

  return h(Fragment, null,
    h(ActionMenu, { label: words.management, disabled: busy, buttonRef: menuButton,
      items: [...showHistory ? [{ id: 'history', label: words.history, icon: h(IconClockOutlineRegular, { size: 16 }) }] : [],
        { id: 'backups', label: words.backups, icon: h(IconArchiveOutlineRegular, { size: 16 }) }],
      onSelect: id => { if (id === 'history' || id === 'backups') openDialog(id) },
    }),
    h(Modal, { open: dialog === 'history', onClose: closeDialog, title: words.history, closeLabel: words.close,
      className: modalClass, contentClassName: `${prefix}__dialog-content`, footer: listFooter('history'),
    }, historyBody()),
    h(Modal, { open: dialog === 'backups', onClose: closeDialog, title: selected ? applying ? words.restore : feedback && !preview && !feedback.previewError ? words.result : words.preview : words.backups,
      closeLabel: applying ? words.closeBlocked : words.close, className: `${modalClass}${applying ? ` ${prefix}__dialog-locked` : ''}`, contentClassName: `${prefix}__dialog-content`,
      // 写入时没有可操作的按钮，保持键盘焦点在弹窗内，不能通过 Tab 离开。
      onKeyDownCapture: event => { if (applying && event.key === 'Tab') { event.preventDefault(); stageHeading.current?.focus() } },
      footer: selected ? restoreFooter(selected) : listFooter('backups'),
    }, selected ? restoreBody(selected) : backupsBody()),
  )
}
