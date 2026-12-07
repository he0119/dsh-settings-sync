import { createElement as h, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, InputHTMLAttributes } from 'react'
import { Button, IconDownloadOutlineRegular, IconRefreshOutlineRegular, IconUploadOutlineRegular, Input, Modal, StateDot, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { CREDENTIAL_ENTRY } from '../sync-scope.ts'
import { idSegments } from '../local-only.ts'
import type { ConfigChange, ConfigForm, Credentials, CredentialStatus } from './host.ts'
import { scopeSourceLabel } from './locales.ts'
import type { RemoteStatus, ScopeSource, Translate } from './locales.ts'
import { SelectionTree } from './SelectionTree.ts'
import { ConflictPanel } from './ConflictPanel.ts'
import { RecoveryPanel } from './RecoveryPanel.ts'
import { ActionMenu } from './ActionMenu.ts'
import type { TreeEntry } from './SelectionTree.ts'
import { prefix, styles } from './styles.ts'

type Direction = 'push' | 'pull'
type Scope = 'settings'
type SyncTarget = { scope: Scope; direction: Direction }
type PreviewRequest = SyncTarget
type Pending = SyncTarget & { phase: 'applying' | 'previewing' }
type Preview = PreviewRequest & { summary: string; confirmation: string }
type Feedback = SyncTarget & { error: boolean; text: string; noChanges?: boolean }
type AddressStatus = { error: boolean; message?: string }
type DraftFields = { url: string; username: string; auto: boolean; localOnly: string[] }
type Draft = DraftFields & { revision: number | undefined }
interface ScopeList {
  entries: string[]
  values: Record<string, string>
  stale: string[]
  sources: Record<string, ScopeSource>
  missingEntries: string[]
  remoteStatus: RemoteStatus
  remoteError?: string
  localCredentialsAvailable: boolean
}

interface SettingRowProps {
  id: string
  label: string
  hint: string
  state?: { configured: boolean; label: string }
  input: InputHTMLAttributes<HTMLInputElement>
}

interface SyncPanelProps {
  t: Translate
  configForm: ConfigForm | undefined
  getCredentials: () => Credentials | undefined
  subscribeCredentials: (listener: () => void) => () => void
}

const endpoint = '/api/dsh-settings-sync/run'

/** 用户写的是上级目录：统一补上结尾斜杠，写不出合法地址时返回 undefined。 */
function folderAddress(value: string): URL | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (!url.pathname.endsWith('/')) url.pathname += '/'
    return url
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 宿主写明的失败原因；响应不是约定的 JSON 时用页面自己的兜底文案。 */
function failureText(result: unknown, fallback: string): string {
  return isObject(result) && typeof result.error === 'string' ? result.error : fallback
}

function sameChoices(first: readonly string[], second: readonly string[]) {
  if (first === second) return true
  const choices = new Set(first)
  return choices.size === new Set(second).size && second.every(id => choices.has(id))
}

function isScopeCredential(id: string) {
  return id.startsWith(`${CREDENTIAL_ENTRY}:`)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/** 位置、缺失条目和当前值来自同一份清单，不能把两次读取的结果拼在一起。 */
function parseScopeList(result: unknown): ScopeList | undefined {
  if (!isObject(result) || !isStringArray(result.entries) || !isObject(result.values) ||
      !isStringArray(result.stale) || !isObject(result.sources) || !isStringArray(result.missingEntries) ||
      typeof result.localCredentialsAvailable !== 'boolean' ||
      (result.remoteStatus !== 'ready' && result.remoteStatus !== 'not-configured' && result.remoteStatus !== 'unavailable')) return undefined
  const entries = [...new Set(result.entries)]
  const sources: Record<string, ScopeSource> = Object.create(null)
  const values: Record<string, string> = Object.create(null)
  for (const id of entries) {
    const source = result.sources[id]
    if (source !== 'local' && source !== 'remote' && source !== 'both') return undefined
    sources[id] = source
    // 只保留本机配置值。凭据行即使响应里意外带了值也不显示。
    const value = result.values[id]
    if (!isScopeCredential(id) && source !== 'remote' && typeof value === 'string') values[id] = value
  }
  return { entries, values, stale: [...new Set(result.stale)], sources, missingEntries: [...new Set(result.missingEntries)],
    remoteStatus: result.remoteStatus, remoteError: typeof result.remoteError === 'string' ? result.remoteError : undefined,
    localCredentialsAvailable: result.localCredentialsAvailable }
}

/** 同步范围里的节点：配置行按条目和键分段，凭据行挂在「凭据」分组下。 */
function scopeNodes(list: ScopeList | undefined, t: Translate): TreeEntry[] {
  if (!list) return []
  const missing = new Set(list.missingEntries)
  return list.entries.map(id => {
    const credential = isScopeCredential(id)
    const path = credential ? [t('credentialScopeGroup'), id.slice(CREDENTIAL_ENTRY.length + 1)] : idSegments(id)
    const notes = [scopeSourceLabel(list.sources[id], list.remoteStatus, list.localCredentialsAvailable, credential, t)]
    if (!credential && missing.has(id)) notes.push(t('scopeDownloadBlocked'))
    return { id, path, notes }
  })
}

function SettingRow({ id, label, hint, state, input }: SettingRowProps) {
  const hintId = `${id}-hint`
  const stateId = `${id}-state`
  return h('div', { className: `${prefix}__row` },
    h('div', { className: `${prefix}__row-text` },
      h('div', { className: `${prefix}__label` },
        h('label', { htmlFor: id }, label),
        state && h('span', { id: stateId }, h(Tag, { tone: state.configured ? 'success' : 'neutral' }, state.label)),
      ),
      h('div', { className: `${prefix}__note`, id: hintId }, hint),
    ),
    h(Input, { ...input, id, 'aria-describedby': state ? `${stateId} ${hintId}` : hintId }),
  )
}

export function SyncPanel({ t, configForm, getCredentials, subscribeCredentials }: SyncPanelProps) {
  const [pending, setPending] = useState<Pending | null>(null)
  const [auxPending, setAuxPending] = useState(false)
  const auxBusy = useRef(false)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [operation, setOperation] = useState<Direction | null>(null)
  const [scopeDraft, setScopeDraft] = useState<string[] | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [snapshot, setSnapshot] = useState(() => configForm?.getSnapshot())
  const [draft, setDraft] = useState<Draft | null>(null)
  const [scopeList, setScopeList] = useState<ScopeList | undefined>(undefined)
  // 列范围失败时显示宿主说清的原因；拿不到原因才用这句兜底。
  const [entriesError, setEntriesError] = useState<string | null>(null)
  const [entriesAttempt, setEntriesAttempt] = useState(0)
  const [password, setPassword] = useState('')
  const [syncKey, setSyncKey] = useState('')
  const [addressStatus, setAddressStatus] = useState<AddressStatus | null>(null)
  const [saving, setSaving] = useState(false)
  const [credentialInfo, setCredentialInfo] = useState<CredentialStatus | null>(null)
  const [credentialGeneration, setCredentialGeneration] = useState(0)
  const address = snapshot?.status === 'ready' ? snapshot.value?.sync ?? {} : null
  const credentials = useSyncExternalStore(subscribeCredentials, getCredentials)
  const ref = address?.passwordRef?.trim() || 'DSH_SETTINGS_SYNC_PASSWORD'
  const keyRef = address?.keyEnv ?? 'DSH_SETTINGS_SYNC_KEY'
  const url = draft?.url ?? address?.url ?? ''
  const username = draft?.username ?? address?.username ?? ''
  const accountChanged = url.trim() !== (address?.url ?? '') || username.trim() !== (address?.username ?? '')
  const auto = draft?.auto ?? address?.auto ?? false
  const savedLocalOnly = useMemo(() => address?.localOnly ?? [], [address?.localOnly])
  const localOnly = draft?.localOnly ?? savedLocalOnly
  const rulesChanged = !sameChoices(localOnly, savedLocalOnly)
  const dirty = accountChanged || auto !== (address?.auto ?? false) || rulesChanged || password !== '' || syncKey !== ''
  const nodes = useMemo(() => scopeNodes(scopeList, t), [scopeList, t])
  const connectionIdentity = JSON.stringify([address?.url, address?.username, ref, keyRef, savedLocalOnly])
  const [autoStatus, setAutoStatus] = useState('')
  const addressBusy = saving || snapshot?.status === 'loading'
  const active = useRef<{ controller: AbortController; scope: Scope; applying: boolean } | null>(null)
  const feedbackElement = useRef<HTMLParagraphElement>(null)
  const stageElement = useRef<HTMLParagraphElement>(null)
  const operationTrigger = useRef<HTMLButtonElement>(null)
  const restoreOperationFocus = useRef(false)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (active.current && !active.current.applying) active.current.controller.abort()
    }
  }, [])
  useEffect(() => {
    if (!configForm) return undefined
    setSnapshot(configForm.getSnapshot())
    return configForm.subscribe(() => setSnapshot(configForm.getSnapshot()))
  }, [configForm])
  useEffect(() => {
    // 保存凭据时可能先改地址、再写密码和密钥，等保存结束后再读取。
    if (saving) return undefined
    let disposed = false
    const controller = new AbortController()
    setScopeList(undefined)
    setEntriesError(null)
    void (async () => {
      try {
        const response = await fetch(endpoint, {
          method: 'POST', credentials: 'same-origin', signal: controller.signal,
          headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1' },
          body: JSON.stringify({ direction: 'push', scope: 'settings', action: 'list' }),
        })
        const result: unknown = await response.json()
        if (!response.ok) {
          if (!disposed) setEntriesError(failureText(result, t('syncScopeFailed')))
          return
        }
        const list = parseScopeList(result)
        if (!disposed) {
          if (list) setScopeList(list)
          else setEntriesError(t('scopeListInvalid'))
        }
      } catch (error) {
        if (!disposed && !controller.signal.aborted) {
          setEntriesError(t(error instanceof SyntaxError ? 'scopeListInvalid' : 'syncScopeFailed'))
        }
      }
    })()
    return () => { disposed = true; controller.abort() }
  }, [entriesAttempt, snapshot?.revision, saving, credentials, credentialGeneration])
  useEffect(() => {
    // 连接和规则变化使预览失效；普通版本通知不会吞掉已完成的结果。
    if (active.current?.applying || feedback) return
    active.current?.controller.abort()
    setPreview(null)
    setOperation(null)
    setScopeDraft(null)
  }, [configForm, connectionIdentity, credentialGeneration])
  useEffect(() => {
    let disposed = false
    setCredentialInfo(null)
    if (credentials) {
      void credentials.describe([...new Set([ref, keyRef])]).then(result => {
        if (!disposed && result.ok) setCredentialInfo(result.value)
      }, () => {})
    }
    return () => { disposed = true }
  }, [credentials, ref, keyRef, credentialGeneration])

  useEffect(() => {
    if (!address?.auto) { setAutoStatus(''); return undefined }
    setAutoStatus('')
    const controller = new AbortController()
    async function refresh() {
      try {
        const response = await fetch(endpoint, {
          credentials: 'same-origin', signal: controller.signal, headers: { 'x-dsh-settings-sync': '1' },
        })
        const status: unknown = response.ok ? await response.json() : null
        if (!controller.signal.aborted) setAutoStatus(isObject(status) && typeof status.summary === 'string' ? status.summary : '')
      } catch { if (!controller.signal.aborted) setAutoStatus('') }
    }
    void refresh()
    const timer = setInterval(refresh, 15_000)
    return () => { clearInterval(timer); controller.abort() }
  }, [address?.auto, address?.url, address?.username])

  function edit<Field extends keyof DraftFields>(field: Field, value: DraftFields[Field]) {
    setDraft(current => ({
      url, username, auto, localOnly, revision: current ? current.revision : snapshot?.revision, [field]: value,
    }))
    setAddressStatus(null)
    setPreview(null)
    setFeedback(null)
  }

  function resetDraft() {
    setSnapshot(configForm?.getSnapshot())
    setDraft(null)
    setPassword('')
    setSyncKey('')
    setAddressStatus(null)
  }

  async function saveAddress(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!configForm || !address || !snapshot?.writable || addressBusy || active.current || auxBusy.current || !dirty) return
    setSaving(true)
    setAddressStatus(null)
    setPreview(null)
    setFeedback(null)
    try {
      const rawUrl = url.trim()
      // 地址一律当成文件夹：存的时候补上结尾斜杠，填写 …/dsh 和 …/dsh/ 存成同一个值。
      const parsed = folderAddress(rawUrl)
      if (parsed ? parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash
        : Boolean(address.url || (auto && !address.auto))) {
        throw new Error(t('addressHint'))
      }
      const user = username.trim()
      if (/[:\x00-\x1f\x7f]/.test(user)) throw new Error(t('invalidUsername'))
      if (password && !user) throw new Error(t('passwordNeedsUser'))
      const key = syncKey.trim()
      if (syncKey && !/^[a-fA-F0-9]{64}$/.test(key)) throw new Error(t('invalidKey'))
      if ((syncKey || password) && keyRef === ref) throw new Error(t('sameRef'))
      const expected = draft ? draft.revision : snapshot.revision
      if (configForm.getSnapshot().revision !== expected) throw new Error(t('settingsConflict'))
      const ops: ConfigChange[] = []
      if (parsed && parsed.href !== (address.url ?? '')) ops.push({ op: 'set', path: ['sync', 'url'], value: parsed.href })
      if (rulesChanged) ops.push({ op: 'set', path: ['sync', 'localOnly'], value: [...new Set(localOnly)].sort() })
      const autoChanged = auto !== (address.auto ?? false)
      const enableAfterCredentials = autoChanged && auto && Boolean(password || syncKey)
      const autoOp: ConfigChange = { op: 'set', path: ['sync', 'auto'], value: auto }
      if (autoChanged && !enableAfterCredentials) ops.push(autoOp)
      if (user !== (address.username ?? '')) ops.push({ op: 'set', path: ['sync', 'username'], value: user })
      if (ops.length) {
        if (!await configForm.mutate(ops, expected)) throw new Error(t('settingsConflict'))
        if (mounted.current) setDraft(null)
      }
      if (password) {
        if (!credentials || credentialInfo?.[ref]?.writable === false) throw new Error(t('passwordUnavailable'))
        const result = await credentials.set(ref, password)
        if (!result.ok) throw new Error(t('passwordWriteFailed'))
        if (mounted.current) setPassword('')
      }
      if (key) {
        if (!credentials || credentialInfo?.[keyRef]?.writable === false) throw new Error(t('passwordUnavailable'))
        const result = await credentials.set(keyRef, key)
        if (!result.ok) throw new Error(t('keyWriteFailed'))
        if (mounted.current) setSyncKey('')
      }
      if (enableAfterCredentials) {
        const latest = configForm.getSnapshot()
        if (latest.value?.sync?.url !== parsed?.href || (latest.value?.sync?.username ?? '') !== user ||
            !await configForm.mutate([autoOp], latest.revision)) throw new Error(t('settingsConflict'))
      }
      if (!mounted.current) return
      resetDraft()
      setCredentialGeneration(value => value + 1)
      setAddressStatus({ error: false })
    } catch (error) {
      if (mounted.current) setAddressStatus({ error: true, message: error instanceof TypeError ? t('addressHint') : error instanceof Error ? error.message : undefined })
    } finally {
      if (mounted.current) setSaving(false)
    }
  }
  useEffect(() => {
    if (!operation && !pending && restoreOperationFocus.current) {
      restoreOperationFocus.current = false
      if (document.activeElement === document.body) operationTrigger.current?.focus()
    }
    if (!operation) return
    if (pending || preview) stageElement.current?.focus()
    else if (feedback) feedbackElement.current?.focus()
  }, [pending, preview, feedback, operation])

  /**
   * 一次同步请求：预览、确认、范围列表都走它。凭据现在跟配置同一次走完，
   * 所以这里不再区分「先列凭据再挑」的旧流程。
   */
  async function request(intent: PreviewRequest | Preview) {
    if (active.current || auxBusy.current || addressBusy || dirty || !address?.url) return
    if ('confirmation' in intent && intent !== preview) return
    const { scope, direction } = intent
    const target = { scope, direction }
    const confirmation = 'confirmation' in intent ? intent.confirmation : undefined
    if (configForm?.getSnapshot().revision !== snapshot?.revision) return
    const controller = new AbortController()
    active.current = { controller, scope, applying: Boolean(confirmation) }
    setPending({ ...target, phase: confirmation ? 'applying' : 'previewing' })
    setFeedback(null)
    setPreview(null)
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1' },
        body: JSON.stringify({ ...target, confirmation }),
      })
      const result: unknown = await response.json()
      if (!mounted.current || controller.signal.aborted) return
      if (!response.ok) {
        const reason = failureText(result, t('requestFailed'))
        setFeedback({ ...target, error: true, text: confirmation ? `${reason}\n${t('outcomeUnknown')}` : reason })
        return
      }
      if (!isObject(result) || typeof result.summary !== 'string') throw new Error('Invalid sync response')
      const { summary } = result
      if (typeof result.confirmation === 'string' && result.confirmation) {
        if (confirmation) throw new Error('Unexpected confirmation')
        setPreview({ ...intent, confirmation: result.confirmation, summary })
        return
      }
      if (!Array.isArray(result.applied) || !Array.isArray(result.changed)) throw new Error('Invalid sync result')
      if (!confirmation && (result.changed.length || result.applied.length)) throw new Error('Missing confirmation')
      setPreview(null)
      setFeedback({ ...target, error: result.applied.length < result.changed.length, text: summary, noChanges: !confirmation && result.changed.length === 0 })
      // 写完一轮要重新列范围，本机配置和凭据都可能变了。
      setScopeList(undefined)
      setEntriesError(null)
      setEntriesAttempt(value => value + 1)
    } catch {
      if (controller.signal.aborted || !mounted.current) return
      setPreview(null)
      setFeedback({ ...target, error: true, text: t(confirmation ? 'outcomeUnknown' : 'requestFailed') })
    } finally {
      active.current = null
      if (mounted.current) {
        setPending(null)
        // 未收到完整结果也可能发生部分写入，重新读取，不把旧范围当成当前状态。
        if (confirmation) setEntriesAttempt(value => value + 1)
      }
    }
  }

  function start(target: SyncTarget) {
    if (active.current || auxBusy.current || addressBusy || dirty || !address?.url ||
        configForm?.getSnapshot().revision !== snapshot?.revision) return
    setOperation(target.direction)
    void request({ scope: 'settings', direction: target.direction })
  }

  function cancel() {
    if (active.current?.applying) return
    restoreOperationFocus.current = true
    active.current?.controller.abort()
    setPreview(null)
    setFeedback(null)
    setOperation(null)
  }

  function beginAux() {
    if (active.current || auxBusy.current || addressBusy || dirty || !address?.url ||
        configForm?.getSnapshot().revision !== snapshot?.revision) return false
    auxBusy.current = true
    setAuxPending(true)
    setPreview(null)
    setFeedback(null)
    setOperation(null)
    return true
  }
  function endAux() {
    auxBusy.current = false
    if (mounted.current) setAuxPending(false)
  }
  function refreshAfterAux() {
    if (!mounted.current) return
    setScopeList(undefined)
    setEntriesError(null)
    setEntriesAttempt(value => value + 1)
  }
  const readOnly = !address || !snapshot?.writable
  const fieldDisabled = readOnly || Boolean(addressBusy || pending || auxPending)
  const passwordDisabled = fieldDisabled || !credentials || credentialInfo?.[ref]?.writable === false
  const passwordHint = !credentials || credentialInfo?.[ref]?.writable === false ? 'passwordUnavailable' : 'passwordHint'

  function secretState(name: string) {
    const info = credentialInfo?.[name]
    return info ? { configured: info.configured, label: t(info.configured ? 'configured' : 'notConfigured') } : undefined
  }

  const syncDisabled = !address?.url || dirty || Boolean(addressBusy || pending || auxPending)
  const auxProps = { locale: t('title') === '同步配置' ? 'zh' : 'en', disabled: syncDisabled, contextIdentity: `${connectionIdentity}:${credentialGeneration}`,
    begin: beginAux, end: endAux, onComplete: refreshAfterAux }
  const actionButton = { type: 'button', variant: 'outline', size: 'sm' } as const

  function settingsActions() {
    const scope = 'settings'
    const heading = `${prefix}-${scope}-actions`
    return h('section', { className: `${prefix}__group`, 'aria-labelledby': heading },
      h('h3', { id: heading }, t('operations')),
      address?.auto && autoStatus && h('details', { className: `${prefix}__auto-status` },
        h('summary', null, t('autoStatus')), h('p', { className: `${prefix}__summary`, role: 'status' }, autoStatus)),
      h('div', { className: `${prefix}__actions` },
        h(ConflictPanel, { ...auxProps, renderTrigger: (open, ref) => h(ActionMenu, {
          label: t('syncNow'), primary: true, disabled: syncDisabled, buttonRef: ref,
          items: [
            { id: 'push', label: t('push'), icon: h(IconUploadOutlineRegular, { size: 16 }) },
            { id: 'pull', label: t('pull'), icon: h(IconDownloadOutlineRegular, { size: 16 }) },
            { id: 'resolve', label: t('selectDirections'), icon: h(IconRefreshOutlineRegular, { size: 16 }) },
          ],
          onSelect: id => {
            if (id === 'resolve') open()
            else if (id === 'push' || id === 'pull') { operationTrigger.current = ref.current; start({ scope, direction: id }) }
          },
        }) }),
        h(RecoveryPanel, { ...auxProps, showHistory: true }),
      ),
      (!address?.url || dirty) && h('p', { className: `${prefix}__hint` }, t(!address?.url ? 'syncNeedsAddress' : 'dirtyAddress')),
      h(Modal, { open: operation !== null, onClose: cancel,
        title: t(operation === 'push' ? 'uploadTitle' : 'downloadTitle'), closeLabel: t('close'),
        className: `${prefix}__dialog ${prefix}__dialog-wide${pending?.phase === 'applying' ? ` ${prefix}__dialog-locked` : ''}`, contentClassName: `${prefix}__dialog-content`,
        onKeyDownCapture: event => {
          if (active.current?.applying && event.key === 'Tab') { event.preventDefault(); stageElement.current?.focus() }
        },
        footer: pending ? h(Button, { variant: 'outline', disabled: pending.phase === 'applying', onClick: cancel }, t(pending.phase === 'applying' ? 'applying' : 'cancel'))
          : preview ? h('div', { className: `${prefix}__dialog-footer` },
            h(Button, { variant: 'outline', onClick: cancel }, t('cancel')),
            h(Button, { variant: 'primary', disabled: syncDisabled, onClick: () => void request(preview) }, t(preview.direction === 'push' ? 'applyPush' : 'applyPull')))
          : h(Button, { variant: 'primary', onClick: cancel }, t('close')),
      }, h('div', { className: `${prefix}__dialog-body` },
        pending && h('p', { ref: stageElement, tabIndex: -1, className: `${prefix}__status`, role: 'status' }, h(StateDot, { state: 'ongoing' }), t(pending.phase)),
        preview && h('p', { ref: stageElement, className: `${prefix}__summary`, tabIndex: -1 }, preview.summary),
        feedback && h('div', { className: `${prefix}__dialog-body` },
          h('p', { className: `${prefix}__status`, role: feedback.error ? 'alert' : 'status',
            ref: feedbackElement, tabIndex: -1 }, h(StateDot, { state: feedback.error ? 'error' : 'done' }), t(feedback.error ? 'syncIncomplete' : feedback.noChanges ? 'syncNoChanges' : 'syncFinished')),
          h('p', { className: `${prefix}__summary` }, feedback.text)),
      )),
    )
  }


  return h('section', { className: prefix, 'aria-label': t('title') },
    h('style', null, styles),
    h('section', { className: `${prefix}__group`, 'aria-labelledby': `${prefix}-connection` },
      h('h3', { id: `${prefix}-connection` }, t('connection')),
      h('form', { className: `${prefix}__form`, onSubmit: saveAddress },
        h(SettingRow, { id: `${prefix}-address`, label: t('address'), hint: t('addressHint'), input: {
          type: 'url', required: Boolean(address?.url || (auto && !address?.auto)), value: url,
          autoComplete: 'off', spellCheck: false, disabled: fieldDisabled,
          placeholder: 'https://dav.example.com/dsh/', onChange: event => edit('url', event.currentTarget.value),
        } }),
        h(SettingRow, { id: `${prefix}-username`, label: t('username'), hint: t('usernameHint'), input: {
          type: 'text', autoComplete: 'username', value: username, maxLength: 256, disabled: fieldDisabled,
          onChange: event => edit('username', event.currentTarget.value),
        } }),
        h(SettingRow, { id: `${prefix}-password`, label: t('password'), hint: t(passwordHint),
          state: secretState(ref),
          input: {
            type: 'password', autoComplete: 'new-password', value: password, maxLength: 1024, disabled: passwordDisabled,
            onChange: event => { setPassword(event.currentTarget.value); setAddressStatus(null); setPreview(null); setFeedback(null) },
          },
        }),
        h(SettingRow, { id: `${prefix}-key`, label: t('syncKey'),
          hint: t(!credentials || credentialInfo?.[keyRef]?.writable === false ? 'passwordUnavailable' : 'syncKeyHint'),
          state: secretState(keyRef),
          input: {
            type: 'password', autoComplete: 'new-password', value: syncKey,
            disabled: fieldDisabled || !credentials || credentialInfo?.[keyRef]?.writable === false,
            onChange: event => { setSyncKey(event.currentTarget.value); setAddressStatus(null); setPreview(null); setFeedback(null) },
          },
        }),
        h('div', { className: `${prefix}__row` },
          h('div', { className: `${prefix}__row-text` },
            h('div', { className: `${prefix}__label` }, t('auto')),
            h('div', { id: `${prefix}-auto-hint`, className: `${prefix}__note` }, t('autoHint')),
          ),
          h(Switch, {
            className: `${prefix}__switch`, checked: auto, disabled: fieldDisabled,
            label: t('auto'), describedBy: `${prefix}-auto-hint`,
           onChange: checked => edit('auto', checked),
          }),
        ),
        h('div', { className: `${prefix}__row` },
          h('div', { className: `${prefix}__row-text` }, h('div', { className: `${prefix}__label` }, t('syncScope')),
            h('div', { className: `${prefix}__note` }, localOnly.length ? t('scopeRuleCount').replace('{count}', String(localOnly.length)) : t('scopeAll'))),
          h('div', { className: `${prefix}__row-action` }, h(Button, { ...actionButton, 'aria-haspopup': 'dialog', disabled: Boolean(addressBusy || pending || auxPending), onClick: () => setScopeDraft([...localOnly]) }, t('scopeOpen'))),
        ),
        h(Modal, { open: scopeDraft !== null, onClose: () => setScopeDraft(null), title: t('syncScope'), closeLabel: t('close'),
          className: `${prefix}__dialog ${prefix}__dialog-wide`, contentClassName: `${prefix}__dialog-content`,
          footer: h('div', { className: `${prefix}__dialog-footer` },
            h(Button, { variant: 'outline', onClick: () => setScopeDraft(null) }, t('cancel')),
            h(Button, { variant: 'primary', disabled: fieldDisabled, onClick: () => { if (scopeDraft) edit('localOnly', scopeDraft); setScopeDraft(null) } }, t('scopeDone'))),
        }, h('section', { className: `${prefix}__dialog-body`, 'aria-label': t('syncScope') },
          h('div', { className: `${prefix}__scope-heading` },
           h('h4', { id: `${prefix}-scope` }, t('scopeItems')),
            h(Button, { ...actionButton, disabled: Boolean(addressBusy || pending || auxPending) || (!scopeList && !entriesError),
              onClick: () => { setScopeList(undefined); setEntriesError(null); setEntriesAttempt(value => value + 1) },
            }, t(entriesError || scopeList?.remoteStatus === 'unavailable' ? 'retry' : 'scopeRefresh')),
          ),
           h('p', { className: `${prefix}__hint` }, t('syncScopeHint')),
           h('p', { className: `${prefix}__hint` }, t('scopeDraftHint')),
          (accountChanged || password !== '' || syncKey !== '') && h('p', { className: `${prefix}__hint` }, t('scopeUsesSavedConnection')),
           !scopeList && !entriesError && h('p', { role: 'status', className: `${prefix}__status` }, h(StateDot, { state: 'ongoing' }), t('syncScopeLoading')),
          entriesError && h('p', { role: 'alert', className: `${prefix}__error ${prefix}__summary` }, entriesError),
          scopeList?.remoteStatus === 'not-configured' && h('p', { className: `${prefix}__hint`, role: 'status' }, t('scopeRemoteUnconfigured')),
          scopeList?.remoteStatus === 'unavailable' && h('p', { className: `${prefix}__hint ${prefix}__summary`, role: 'status' },
            t('scopeRemoteUnavailable'), scopeList.remoteError ? `\n${scopeList.remoteError}` : null),
          scopeList?.remoteStatus === 'ready' && !scopeList.entries.some(id => scopeList.sources[id] !== 'local') &&
            h('p', { className: `${prefix}__hint`, role: 'status' }, t('scopeRemoteEmpty')),
          scopeList && !scopeList.localCredentialsAvailable && h('p', { className: `${prefix}__hint`, role: 'status' }, t('scopeListPartial')),
          Boolean(scopeList?.missingEntries.length) && h('p', { className: `${prefix}__hint`, role: 'status' },
            t('scopeMissingCount').replace('{count}', String(scopeList?.missingEntries.length))),
          scopeList && !scopeList.entries.length && h('p', { role: 'status' },
            t(!scopeList.localCredentialsAvailable ? 'scopeListReadEmpty' : scopeList.remoteStatus === 'ready' ? 'syncScopeEmpty' : 'syncScopeLocalEmpty')),
          // 凭据行不显示具体值，只用同一套「勾选＝参与同步」的规则；勾掉写成本机规则，保存后生效。
          h(SelectionTree, { kind: 'localOnly', t, entries: nodes, values: scopeList?.values,
             stale: scopeList?.stale.filter(rule => scopeDraft?.includes(rule)),
            incomplete: scopeList?.remoteStatus !== 'ready' || !scopeList.localCredentialsAvailable,
             rules: scopeDraft ?? localOnly, disabled: fieldDisabled,
             labelledBy: `${prefix}-scope`, onChange: setScopeDraft,
          }),
        )),
        h('div', { className: `${prefix}__actions` },
          h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: fieldDisabled || !dirty }, t(saving ? 'saving' : 'save')),
          (dirty || addressStatus?.error) && h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: Boolean(addressBusy || pending || auxPending), onClick: resetDraft }, t(addressStatus?.error ? 'reloadAddress' : 'discard')),
          address && readOnly && h('span', { className: `${prefix}__hint` }, t('readOnly')),
          dirty && !addressStatus?.error && h('span', { className: `${prefix}__hint` }, t('dirtyAddress')),
        ),
        addressStatus && h('p', {
          role: addressStatus.error ? 'alert' : 'status',
          className: addressStatus.error ? `${prefix}__error` : undefined,
        }, addressStatus.error ? addressStatus.message || t('addressError') : t('saved')),
      ),
    ),
    settingsActions(),
  )
}
