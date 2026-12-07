import { createElement as h, Fragment, useEffect, useId, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { historyKey, isObject, parseBackupList, parseHistoryList, parseRestoreResult, restoreChangeCount, restoreOutcome } from './recovery-model.ts'
import type { Backup, BackupList, HistoryList, HistoryRecord, RestoreResult } from './recovery-model.ts'
import { prefix } from './styles.ts'

export interface RecoveryPanelProps {
  showHistory?: boolean
  locale?: string
  disabled: boolean
  begin: () => boolean
  end: () => void
  onComplete: () => void
}

const zh = {
  history: '同步历史',
  historyHint: '本机操作与服务器上的上传记录分别显示。时间按浏览器时区显示；只记录改动的配置键和凭据数量，不记录配置值或凭据名称。',
  localHistory: '本机操作记录', remoteHistory: '远端上传记录',
  localEmpty: '本机暂无同步记录。',
  remoteEmpty: '暂无远端上传记录。旧版同步快照可能没有历史，旧版客户端上传时也可能丢失历史记录。',
  loadHistory: '加载历史', refreshHistory: '刷新历史',
  loadingHistory: '正在读取同步历史…', historyFailed: '无法读取同步历史，请检查同步设置后重试。',
  historyInvalid: '历史记录格式不正确，请刷新后重试。',
  configWritten: '实际写入的配置键：{count} 个', attempted: '尝试改动的配置键：{count} 个',
  omitted: '另有 {count} 个已写入的配置键未逐项列出。',
  credentialChanges: '凭据：新增 {added} 项，替换 {replaced} 项。',
  credentialsRestored: '凭据：恢复 {count} 项。',
  push: '上传', pull: '下载', auto: '自动同步', resolve: '解决冲突', restore: '恢复备份',
  success: '成功', partial: '部分完成', failed: '未完成', web: '手动操作',
  added: '新增', modified: '修改', deleted: '删除',
  backups: '同步备份与恢复',
  backupHint: '备份保存在本机。恢复前会先核对当前内容；如果备份产生后已有后续改动，恢复会被拒绝。首次上传没有旧快照可恢复。自动同步可能与恢复产生冲突，建议先关闭自动同步。',
  loadBackups: '加载备份', refreshBackups: '刷新备份',
  loadingBackups: '正在读取备份列表…', backupsFailed: '无法读取备份，请检查同步设置和加密密钥后重试。',
  backupsInvalid: '备份列表格式不正确，请刷新后重试。',
  backupsEmpty: '当前没有可用备份。', backupUnavailable: '有 {count} 份备份无法打开（可能使用了不同的同步密钥）。',
  remote: '服务器快照', 'local-config': '本机配置', 'local-credentials': '本机凭据',
  changed: '备份涉及 {count} 项改动。', previewBackup: '预览恢复',
  previewing: '正在核对备份与当前内容…', applying: '正在恢复备份…',
  preview: '恢复预览', previewHint: '请核对恢复目标和将改动的项目。确认后才会写入。',
  restorePlanned: '计划恢复：{count} 项。', restoreApplied: '已恢复：{count} 项。', restoreCredentialCount: '计划恢复的凭据：{count} 项。',
  confirm: '确认恢复', cancel: '取消',
  restoreFailed: '无法预览或恢复这份备份，请检查同步设置后重新预览。',
  unknown: '未收到可确认的恢复结果。请刷新备份和同步范围，核对当前状态后再决定是否重新预览。',
  noChanges: '没有需要恢复的改动。', restored: '恢复完成。',
  restorePartial: '备份只恢复了部分改动，请核对当前状态。',
  restoreNotApplied: '备份未能恢复，请核对当前状态。',
} as const

const en = {
  history: 'Sync history',
  historyHint: 'Operations on this device and uploads recorded on the server are shown separately. Times use your browser time zone. Only configuration keys and credential counts are recorded, never configuration values or credential names.',
  localHistory: 'Operations on this device', remoteHistory: 'Upload history on the server',
  localEmpty: 'No sync history on this device yet.',
  remoteEmpty: 'No upload history on the server yet. Older snapshots may have no history, and uploads by older clients may discard history.',
  loadHistory: 'Load history', refreshHistory: 'Refresh history',
  loadingHistory: 'Loading sync history…', historyFailed: 'Could not load sync history. Check the sync settings and try again.',
  historyInvalid: 'The sync history response was invalid. Refresh and try again.',
  configWritten: 'Configuration keys written: {count}', attempted: 'Configuration keys attempted: {count}',
  omitted: '{count} other keys were written but are not individually listed.',
  credentialChanges: 'Credentials: {added} added, {replaced} replaced.',
  credentialsRestored: 'Credentials restored: {count}.',
  push: 'Upload', pull: 'Download', auto: 'Automatic sync', resolve: 'Resolve conflicts', restore: 'Restore backup',
  success: 'Successful', partial: 'Partially completed', failed: 'Failed', web: 'Manual operation',
  added: 'Add', modified: 'Modify', deleted: 'Delete',
  backups: 'Sync backups and recovery',
  backupHint: 'Backups are stored on this device. Recovery checks the current contents first and is refused if later changes would be overwritten. The first upload has no previous snapshot to restore. Automatic sync may conflict with recovery; consider turning it off first.',
  loadBackups: 'Load backups', refreshBackups: 'Refresh backups',
  loadingBackups: 'Loading backups…', backupsFailed: 'Could not load backups. Check the sync settings and encryption key, then try again.',
  backupsInvalid: 'The backup list response was invalid. Refresh and try again.',
  backupsEmpty: 'No available backups.', backupUnavailable: '{count} backups could not be opened (they may use a different sync key).',
  remote: 'Server snapshot', 'local-config': 'Local configuration', 'local-credentials': 'Local credentials',
  changed: 'Backup involves {count} changes.', previewBackup: 'Preview recovery',
  previewing: 'Checking the backup against current contents…', applying: 'Restoring backup…',
  preview: 'Recovery preview', previewHint: 'Review the destination and the items to change. Nothing is written until you confirm.',
  restorePlanned: 'Items to restore: {count}.', restoreApplied: 'Items restored: {count}.', restoreCredentialCount: 'Credentials to restore: {count}.',
  confirm: 'Confirm recovery', cancel: 'Cancel',
  restoreFailed: 'Could not preview or restore this backup. Check the sync settings and preview again.',
  unknown: 'The recovery result could not be confirmed. Refresh backups and sync scope, check the current state, then decide whether to preview again.',
  noChanges: 'There are no changes to restore.', restored: 'Recovery completed.',
  restorePartial: 'Only some changes were restored. Check the current state.',
  restoreNotApplied: 'The backup could not be restored. Check the current state.',
} satisfies Record<keyof typeof zh, string>

type Words = Record<keyof typeof zh, string>
type Request = { kind: 'history' } | { kind: 'backups' } | { kind: 'preview'; backup: Backup } | { kind: 'apply'; backup: Backup; confirmation: string }
type Preview = { backup: Backup; result: RestoreResult & { confirmation: string } }
type Feedback = { text: string; error: boolean }
const endpoint = '/api/dsh-settings-sync/run'
const button = { type: 'button', variant: 'outline', size: 'sm' } as const

function message(template: string, values: Record<string, number>) {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => key in values ? String(values[key]) : match)
}

function status(text: string, error = false) {
  return h('p', { className: `${prefix}__summary${error ? ` ${prefix}__error` : ''}`, role: error ? 'alert' : 'status' }, text)
}

function progress(text: string) {
  return h('div', { role: 'status' }, h('p', null, text), h('progress', { 'aria-label': text }))
}

function scrollList(label: string, items: ReturnType<typeof h>[]) {
  return h('div', { className: `${prefix}__preview-scroll`, role: 'region', tabIndex: 0, 'aria-labelledby': label },
    h('ul', { className: `${prefix}__tree-branch ${prefix}__group` }, ...items))
}

function historyRecord(record: HistoryRecord, words: Words, date: (value: string) => string) {
  return h('li', { key: record.id, className: `${prefix}__preview` },
    h('h4', { className: `${prefix}__summary` },
      h('time', { dateTime: record.time, title: record.time }, date(record.time)), ' · ', record.device.name),
    h('p', { className: record.result === 'success' ? `${prefix}__note` : `${prefix}__error` },
      [words[record.direction], words[record.result], record.channel && record.channel !== record.direction ? words[record.channel] : null].filter(Boolean).join(' · ')),
    h('p', null, message(words.configWritten, { count: record.changes.length + record.omittedChanges })),
    record.attemptedChanges !== undefined && h('p', { className: `${prefix}__note` }, message(words.attempted, { count: record.attemptedChanges })),
    record.changes.length > 0 && h('ul', { className: `${prefix}__tree-branch` }, ...record.changes.map((change, index) =>
      h('li', { key: index }, h('p', { className: `${prefix}__summary` },
        `${words[change.direction]} · ${words[change.action]} · `, historyKey(change))))),
    record.omittedChanges > 0 && h('p', { className: `${prefix}__note` }, message(words.omitted, { count: record.omittedChanges })),
    record.credentials && h('p', null, message(words.credentialChanges, record.credentials)),
    record.restoredCredentials !== undefined && h('p', null, message(words.credentialsRestored, { count: record.restoredCredentials })),
  )
}

/** 历史和备份分别按需读取，恢复写入只能由预览上的明确确认触发。 */
export function RecoveryPanel({ locale, disabled, begin, end, onComplete, showHistory = false }: RecoveryPanelProps) {
  const chinese = !locale || locale.toLowerCase().startsWith('zh')
  const words: Words = chinese ? zh : en
  const format = new Intl.DateTimeFormat(chinese ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'medium' })
  const date = (value: string) => format.format(new Date(value))
  const id = `${prefix}-recovery-${useId()}`
  const [history, setHistory] = useState<HistoryList>()
  const [backups, setBackups] = useState<BackupList>()
  const [historyError, setHistoryError] = useState<string>()
  const [backupError, setBackupError] = useState<string>()
  const [preview, setPreview] = useState<Preview>()
  const [feedback, setFeedback] = useState<Feedback>()
  const [pending, setPending] = useState<Request['kind']>()
  const active = useRef<{ controller: AbortController; applying: boolean } | null>(null)
  const mounted = useRef(false)
  const previewButton = useRef<HTMLButtonElement>(null)
  const previewHeading = useRef<HTMLHeadingElement>(null)
  const feedbackElement = useRef<HTMLParagraphElement>(null)
  const busy = disabled || pending !== undefined

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // 确认已经发送时不主动断开请求：仍需等到宿主结果或连接失败，再通知父面板刷新。
      if (active.current && !active.current.applying) active.current.controller.abort()
    }
  }, [])
  useEffect(() => {
    if (pending || (document.activeElement !== document.body && document.activeElement !== previewButton.current)) return
    if (preview) previewHeading.current?.focus()
    else if (feedback) feedbackElement.current?.focus()
  }, [pending, preview, feedback])

  async function request(intent: Request) {
    if (busy || active.current) return
    // 不重用已取消、已消费或不属于当前预览的确认值。
    if (intent.kind === 'apply' && (preview?.backup !== intent.backup || preview.result.confirmation !== intent.confirmation)) return
    if (!begin()) return
    const controller = new AbortController()
    const applying = intent.kind === 'apply'
    active.current = { controller, applying }
    setPending(intent.kind)
    if (intent.kind === 'history') { setHistory(undefined); setHistoryError(undefined) }
    else if (intent.kind === 'backups') { setBackups(undefined); setBackupError(undefined); setPreview(undefined); setFeedback(undefined) }
    else { setPreview(undefined); setFeedback(undefined) }
    // 确认一旦发出，历史及备份可能变化；不继续展示先前读取的清单。
    if (applying) { setHistory(undefined); setHistoryError(undefined); setBackups(undefined); setBackupError(undefined) }
    let refresh = applying
    const body = intent.kind === 'history' ? { direction: 'history', action: 'list' } :
      intent.kind === 'backups' ? { direction: 'restore', action: 'list' } :
      intent.kind === 'preview' ? { direction: 'restore', backupId: intent.backup.id } :
      { direction: 'restore', backupId: intent.backup.id, confirmation: intent.confirmation }
    const fallback = intent.kind === 'history' ? words.historyFailed : intent.kind === 'backups' ? words.backupsFailed : words.restoreFailed
    function fail(text: string) {
      if (!mounted.current || controller.signal.aborted) return
      if (intent.kind === 'history') setHistoryError(text)
      else if (intent.kind === 'backups') setBackupError(text)
      else setFeedback({ error: true, text: applying && text !== words.unknown ? `${text}\n${words.unknown}` : text })
    }
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1' },
        body: JSON.stringify(body),
      })
      const result: unknown = await response.json()
      if (!response.ok) { fail(isObject(result) && typeof result.error === 'string' ? result.error : fallback); return }
      if (intent.kind === 'history') {
        const list = parseHistoryList(result)
        if (!list) { fail(words.historyInvalid); return }
        if (mounted.current && !controller.signal.aborted) setHistory(list)
      } else if (intent.kind === 'backups') {
        const list = parseBackupList(result)
        if (!list) { fail(words.backupsInvalid); return }
        if (mounted.current && !controller.signal.aborted) setBackups(list)
      } else {
        const restored = parseRestoreResult(result, intent.backup.target)
        if (!restored) { fail(applying ? words.unknown : fallback); return }
        if (restored.confirmation) {
          if (applying) { fail(words.unknown); return }
          if (mounted.current && !controller.signal.aborted) setPreview({ backup: intent.backup, result: { ...restored, confirmation: restored.confirmation } })
          return
        }
        refresh = true
        const outcome = restoreOutcome(restored)
        const error = outcome === 'partial'
        const headline = outcome === 'noChanges' ? words.noChanges : error ?
          (restored.applied.length || restored.appliedCount ? words.restorePartial : words.restoreNotApplied) : words.restored
        if (mounted.current && !controller.signal.aborted) {
          if (restored.applied.length || restored.appliedCount) { setHistory(undefined); setBackups(undefined) }
          // 宿主 summary 只含配置键、分类计数和原因，不含配置值或凭据名称。
          const applied = restored.appliedCount === undefined ? undefined : message(words.restoreApplied, { count: restored.appliedCount })
          setFeedback({ error, text: [headline, applied, restored.summary].filter(Boolean).join('\n') })
        }
      }
    } catch {
      fail(applying ? words.unknown : fallback)
    } finally {
      active.current = null
      if (mounted.current) setPending(undefined)
      // 即使确认失败或响应丢失，配置/凭据可能已经部分写入。解锁后刷新父面板。
      try { end() } finally { if (refresh) onComplete() }
    }
  }

  function selectBackup(event: MouseEvent<HTMLButtonElement>, backup: Backup) {
    previewButton.current = event.currentTarget
    void request({ kind: 'preview', backup })
  }

  function cancel() {
    setPreview(undefined)
    previewButton.current?.focus()
  }

  function historySection(label: string, records: HistoryRecord[], empty: string, name: string) {
    const heading = `${id}-${name}`
    return h('div', { className: `${prefix}__group` },
      h('h4', { id: heading }, label),
      records.length ? scrollList(heading, records.map(record => historyRecord(record, words, date))) : h('p', { className: `${prefix}__hint` }, empty),
    )
  }

  return h(Fragment, null,
    showHistory && h('section', { className: `${prefix}__group`, 'aria-labelledby': `${id}-history` },
      h('div', { className: `${prefix}__scope-heading` },
        h('h3', { id: `${id}-history` }, words.history),
        h(Button, { ...button, disabled: busy, onClick: () => void request({ kind: 'history' }) }, history || historyError ? words.refreshHistory : words.loadHistory),
      ),
      h('p', { className: `${prefix}__hint` }, words.historyHint),
      pending === 'history' && progress(words.loadingHistory),
      historyError && status(historyError, true),
      history && h(Fragment, null,
        history.warning && status(history.warning, true),
        historySection(words.localHistory, history.local, words.localEmpty, 'local-history'),
        historySection(words.remoteHistory, history.remote, words.remoteEmpty, 'remote-history'),
      ),
    ),
    h('section', { className: `${prefix}__group`, 'aria-labelledby': `${id}-backups` },
      h('div', { className: `${prefix}__scope-heading` },
        h('h3', { id: `${id}-backups` }, words.backups),
        h(Button, { ...button, disabled: busy, onClick: () => void request({ kind: 'backups' }) }, backups || backupError ? words.refreshBackups : words.loadBackups),
      ),
      h('p', { className: `${prefix}__hint` }, words.backupHint),
      pending === 'backups' && progress(words.loadingBackups),
      backupError && status(backupError, true),
      backups && h(Fragment, null,
        backups.unavailable > 0 && status(message(words.backupUnavailable, { count: backups.unavailable }), true),
        backups.backups.length ? scrollList(`${id}-backups`, backups.backups.map(backup => h('li', { key: backup.id, className: `${prefix}__preview` },
          h('div', { className: `${prefix}__scope-heading` },
            h('h4', null, h('time', { dateTime: backup.createdAt, title: backup.createdAt }, date(backup.createdAt))),
            h(Button, { ...button, disabled: busy, 'aria-label': `${words.previewBackup} · ${words[backup.target]} · ${date(backup.createdAt)}`,
              onClick: (event: MouseEvent<HTMLButtonElement>) => selectBackup(event, backup),
            }, words.previewBackup),
          ),
          h('p', { className: `${prefix}__summary` }, `${words[backup.direction]} · ${words[backup.target]}`),
          h('p', { className: `${prefix}__note` }, message(words.changed, { count: backup.changed })),
        ))) : h('p', { className: `${prefix}__hint` }, words.backupsEmpty),
      ),
      pending === 'preview' && progress(words.previewing),
      pending === 'apply' && progress(words.applying),
      preview && h('div', { className: `${prefix}__preview` },
        h('h4', { id: `${id}-preview`, ref: previewHeading, tabIndex: -1 }, `${words.preview} · ${words[preview.backup.target]}`),
        h('p', { className: `${prefix}__note` }, h('time', { dateTime: preview.backup.createdAt }, date(preview.backup.createdAt)), ' · ', words[preview.backup.direction]),
        h('p', { className: `${prefix}__hint` }, words.previewHint),
        h('p', null, message(words.restorePlanned, { count: restoreChangeCount(preview.result) })),
        preview.result.credentialCounts && h('p', null, message(words.restoreCredentialCount, { count: preview.result.credentialCounts.changed })),
        h('div', { className: `${prefix}__preview-scroll`, role: 'region', tabIndex: 0, 'aria-labelledby': `${id}-preview` },
          h('p', { className: `${prefix}__summary` }, preview.result.summary)),
        h('div', { className: `${prefix}__actions` },
          h(Button, { ...button, disabled: pending !== undefined, onClick: cancel }, words.cancel),
          h(Button, { ...button, disabled: busy, onClick: () => void request({ kind: 'apply', backup: preview.backup, confirmation: preview.result.confirmation }) }, words.confirm),
        ),
      ),
      feedback && h('div', { className: `${prefix}__preview-scroll`, tabIndex: 0, role: 'region', 'aria-label': words.restore },
        h('p', { ref: feedbackElement, tabIndex: -1, className: `${prefix}__summary${feedback.error ? ` ${prefix}__error` : ''}`,
          role: feedback.error ? 'alert' : 'status',
        }, feedback.text),
      ),
    ),
  )
}
