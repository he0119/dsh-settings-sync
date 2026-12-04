import { createElement as h, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, InputHTMLAttributes, MouseEvent } from 'react'
import { Button, Input, Pill, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { idSegments } from '../local-only.ts'
import type { ConfigChange, ConfigForm, Credentials, CredentialStatus } from './host.ts'
import type { Translate } from './locales.ts'
import { SelectionTree } from './SelectionTree.ts'
import type { TreeEntry } from './SelectionTree.ts'
import { prefix, styles } from './styles.ts'

type Direction = 'push' | 'pull'
type Scope = 'settings' | 'credentials'
type SyncTarget = { scope: Scope; direction: Direction }
type CredentialTarget = { scope: 'credentials'; direction: Direction }
type ListRequest = CredentialTarget & { action: 'list'; refresh?: boolean }
type PreviewRequest = { scope: 'settings'; direction: Direction } | (CredentialTarget & { selection: string[] })
type Pending = SyncTarget & { phase: 'applying' | 'previewing' | 'listingCredentials' }
type Preview = PreviewRequest & { summary: string; confirmation: string }
type CredentialPicker = CredentialTarget & { entries?: string[]; selection: string[] }
type Feedback = SyncTarget & { error: boolean; text: string; retry?: 'list' | 'preview' | 'verifyWrite' }
type AddressStatus = { error: boolean; message?: string }
type DraftFields = { url: string; username: string; auto: boolean; localOnly: string[] }
type Draft = DraftFields & { revision: number | undefined }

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
const maxCredentialSelection = 128

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function sameChoices(first: readonly string[], second: readonly string[]) {
  if (first === second) return true
  const choices = new Set(first)
  return choices.size === new Set(second).size && second.every(id => choices.has(id))
}

function credentialNodes(entries: readonly string[], t: Translate): TreeEntry[] {
  return entries.map(id => {
    if (id.startsWith('ref:')) return { id, path: [t('credentialRefs'), id.slice('ref:'.length)] }
    const key = id.slice('record:'.length)
    const separator = key.indexOf('/')
    const scope = separator === -1 ? t('credentialUnscoped') : key.slice(0, separator)
    return { id, path: [t('credentialRecords'), scope, separator === -1 ? key : key.slice(separator + 1)] }
  })
}

function credentialPreviewSummary(counts: unknown, direction: Direction, t: Translate) {
  if (!isObject(counts) || typeof counts.added !== 'number' || typeof counts.replaced !== 'number') return undefined
  const summary = t(direction === 'push' ? 'credentialChangesPush' : 'credentialChangesPull')
    .replace('{added}', String(counts.added)).replace('{replaced}', String(counts.replaced))
  return counts.replaced > 0 ? `${summary}\n${t('credentialOverwriteHint')}` : summary
}

function scopeNodes(entries: readonly string[]): TreeEntry[] {
  return entries.map(id => ({ id, path: idSegments(id) }))
}

function SettingRow({ id, label, hint, state, input }: SettingRowProps) {
  const hintId = `${id}-hint`
  const stateId = `${id}-state`
  return h('div', { className: `${prefix}__row` },
    h('div', { className: `${prefix}__row-text` },
      h('div', { className: `${prefix}__label` },
        h('label', { htmlFor: id }, label),
        state && h('span', { id: stateId, className: `${prefix}__tag`, 'data-configured': state.configured }, state.label),
      ),
      h('div', { className: `${prefix}__note`, id: hintId }, hint),
    ),
    h(Input, { ...input, id, 'aria-describedby': state ? `${stateId} ${hintId}` : hintId }),
  )
}

export function SyncPanel({ t, configForm, getCredentials, subscribeCredentials }: SyncPanelProps) {
  const [pending, setPending] = useState<Pending | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [picker, setPicker] = useState<CredentialPicker | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [snapshot, setSnapshot] = useState(() => configForm?.getSnapshot())
  const [draft, setDraft] = useState<Draft | null>(null)
  const [entries, setEntries] = useState<string[] | undefined>(undefined)
  const [values, setValues] = useState<Record<string, string>>({})
  const [staleRules, setStaleRules] = useState<string[]>([])
  const [entriesError, setEntriesError] = useState(false)
  const [entriesAttempt, setEntriesAttempt] = useState(0)
  const [password, setPassword] = useState('')
  const [syncKey, setSyncKey] = useState('')
  const [addressStatus, setAddressStatus] = useState<AddressStatus | null>(null)
  const [saving, setSaving] = useState(false)
  const [credentialInfo, setCredentialInfo] = useState<CredentialStatus | null>(null)
  const [credentialGeneration, setCredentialGeneration] = useState(0)
  const address = snapshot?.status === 'ready' ? snapshot.value?.sync ?? {} : null
  const credentials = useSyncExternalStore(subscribeCredentials, getCredentials)
  const ref = address?.passwordRef?.trim() || address?.passwordEnv?.trim() || 'DSH_SETTINGS_SYNC_PASSWORD'
  const keyRef = address?.keyEnv ?? 'DSH_SETTINGS_SYNC_KEY'
  const url = draft?.url ?? address?.url ?? ''
  const username = draft?.username ?? address?.username ?? ''
  const accountChanged = url.trim() !== (address?.url ?? '') || username.trim() !== (address?.username ?? '')
  const auto = draft?.auto ?? address?.auto ?? false
  const savedLocalOnly = useMemo(() => address?.localOnly ?? [], [address?.localOnly])
  const localOnly = draft?.localOnly ?? savedLocalOnly
  const rulesChanged = !sameChoices(localOnly, savedLocalOnly)
  const dirty = accountChanged || auto !== (address?.auto ?? false) || rulesChanged || password !== '' || syncKey !== ''
  const nodes = useMemo(() => scopeNodes(entries ?? []), [entries])
  const pickerEntries = picker?.entries
  const picks = useMemo(() => credentialNodes(pickerEntries ?? [], t), [pickerEntries, t])
  const [autoStatus, setAutoStatus] = useState('')
  const addressBusy = saving || snapshot?.status === 'loading'
  const active = useRef<{ controller: AbortController; scope: Scope; applying: boolean } | null>(null)
  const previewButton = useRef<HTMLButtonElement>(null)
  const previewHeading = useRef<HTMLHeadingElement>(null)
  const pickerPanel = useRef<HTMLDivElement>(null)
  const feedbackElement = useRef<HTMLParagraphElement>(null)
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
    let disposed = false
    const controller = new AbortController()
    setEntriesError(false)
    void (async () => {
      try {
        const response = await fetch(endpoint, {
          method: 'POST', credentials: 'same-origin', signal: controller.signal,
          headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1' },
          body: JSON.stringify({ direction: 'push', scope: 'settings', action: 'list' }),
        })
        const result: unknown = await response.json()
        if (!response.ok || !isObject(result) || !Array.isArray(result.entries) ||
          !result.entries.every(entry => typeof entry === 'string')) throw new Error('Invalid scope list')
        const listed = isObject(result.values)
          ? Object.fromEntries(Object.entries(result.values).filter(([, value]) => typeof value === 'string')) as Record<string, string>
          : {}
        const stale = Array.isArray(result.stale) ? result.stale.filter((rule): rule is string => typeof rule === 'string') : []
        if (!disposed) { setEntries([...new Set(result.entries as string[])]); setValues(listed); setStaleRules(stale) }
      } catch {
        if (!disposed && !controller.signal.aborted) { setEntries(undefined); setEntriesError(true) }
      }
    })()
    return () => { disposed = true; controller.abort() }
  }, [entriesAttempt, snapshot?.revision])
  useEffect(() => {
    if (active.current?.scope === 'credentials' && !active.current.applying) active.current.controller.abort()
    setPicker(null)
    setPreview(current => current?.scope === 'credentials' ? null : current)
  }, [configForm, snapshot?.revision, address?.url, address?.username, ref, keyRef, credentialGeneration])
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
    setPicker(null)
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
    if (!configForm || !address || !snapshot?.writable || addressBusy || active.current || !dirty) return
    setSaving(true)
    setAddressStatus(null)
    setPreview(null)
    setPicker(null)
    setFeedback(null)
    try {
      const rawUrl = url.trim()
      const parsed = rawUrl ? new URL(rawUrl) : undefined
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
    if (!pending && document.activeElement === document.body) {
      if (preview) previewHeading.current?.focus()
      else if (feedback) feedbackElement.current?.focus()
      else if (pickerEntries?.length) pickerPanel.current?.focus()
    }
  }, [pending, preview, pickerEntries, feedback])

  async function request(intent: ListRequest | PreviewRequest | Preview) {
    if (active.current || addressBusy || dirty || !address?.url) return
    if ('confirmation' in intent && intent !== preview) return
    const { scope, direction } = intent
    const target = { scope, direction }
    const confirmation = 'confirmation' in intent ? intent.confirmation : undefined
    const isCredentials = scope === 'credentials'
    if (configForm?.getSnapshot().revision !== snapshot?.revision) return
    const listing = 'action' in intent
    const refreshing = listing && intent.refresh && picker?.direction === direction
    const selection = 'selection' in intent ? intent.selection : undefined
    const verifyingWrite = isCredentials && !listing && (Boolean(confirmation) || feedback?.retry === 'verifyWrite')
    if (selection && (selection.length === 0 || selection.length > maxCredentialSelection)) return
    const controller = new AbortController()
    active.current = { controller, scope, applying: Boolean(confirmation) }
    setPending({ ...target, phase: listing ? 'listingCredentials' : confirmation ? 'applying' : 'previewing' })
    setFeedback(null)
    if (!isCredentials || !confirmation) setPreview(null)
    if (listing && !refreshing) setPicker({ scope: 'credentials', direction, selection: [] })
    else if (!isCredentials) setPicker(null)
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1' },
        body: JSON.stringify(listing ? { ...target, action: 'list' } : { ...target, selection, confirmation }),
      })
      const result: unknown = await response.json()
      if (!mounted.current || controller.signal.aborted) return
      if (listing) {
        const entries = isObject(result) ? result.entries : undefined
        if (!response.ok || !Array.isArray(entries) || !entries.every(entry =>
          typeof entry === 'string' && (entry.startsWith('ref:') || entry.startsWith('record:')),
        )) throw new Error('Invalid credential list')
        const listed = new Set<string>(entries)
        const retained = refreshing ? picker.selection.filter(id => listed.has(id)) : []
        const removed = refreshing ? picker.selection.length - retained.length : 0
        setPicker({ scope: 'credentials', direction, entries: [...listed], selection: retained })
        if (!listed.size) setFeedback({ ...target, error: false, text: t(direction === 'push' ? 'credentialsLocalEmpty' : 'credentialsRemoteEmpty') })
        else if (removed) setFeedback({ ...target, error: false, text: t('credentialSelectionRemoved').replace('{count}', String(removed)) })
      } else if (!response.ok) {
        // 凭据同步只使用固定提示，避免把宿主错误的内容展示在页面上。
        if (isCredentials) throw new Error('Credential request failed')
        const text = isObject(result) && typeof result.error === 'string' ? result.error : t('requestFailed')
        setFeedback({ ...target, error: true, text })
      } else {
        if (!isObject(result) || typeof result.summary !== 'string') throw new Error('Invalid sync response')
        const { summary } = result
        if (typeof result.confirmation === 'string' && result.confirmation) {
          const counts = isCredentials ? credentialPreviewSummary(result.credentialCounts, direction, t) : undefined
          setPreview({ ...intent, confirmation: result.confirmation, summary: counts ?? summary })
        } else if (confirmation) {
          if (!Array.isArray(result.applied) || !Array.isArray(result.changed)) throw new Error('Invalid sync result')
          setPreview(null)
          if (isCredentials) setPicker(null)
          setFeedback({ ...target, error: result.applied.length < result.changed.length, text: summary })
          if (mounted.current) { setEntries(undefined); setValues({}); setStaleRules([]) }
          setEntriesAttempt(value => value + 1)
        } else {
          const noChanges = isCredentials && Array.isArray(result.changed) && result.changed.length === 0
          setFeedback({ ...target, error: false, text: noChanges ? t('credentialsNoChanges') : summary })
        }
      }
    } catch {
      if (controller.signal.aborted || !mounted.current) return
      const message = isCredentials
        ? t(listing ? 'credentialsListFailed' : verifyingWrite ? 'credentialsOutcomeUnknown' : 'credentialsPreviewFailed')
        : t(confirmation ? 'outcomeUnknown' : 'requestFailed')
      setPreview(null)
      const retry: Feedback['retry'] = isCredentials ? (listing ? 'list' : verifyingWrite ? 'verifyWrite' : 'preview') : undefined
      setFeedback({ ...target, error: true, text: message, ...(retry && { retry }) })
    } finally {
      active.current = null
      if (mounted.current) setPending(null)
    }
  }

  function start(event: MouseEvent<HTMLButtonElement>, target: SyncTarget) {
    if (active.current) return
    previewButton.current = event.currentTarget
    const { scope, direction } = target
    if (scope === 'credentials') void request({ scope, direction, action: 'list' })
    else void request({ scope, direction })
  }

  function cancel() {
    setPreview(null)
    setPicker(null)
    setFeedback(null)
    previewButton.current?.focus()
  }

  const readOnly = !address || !snapshot?.writable
  const fieldDisabled = readOnly || Boolean(addressBusy || pending)
  const passwordDisabled = fieldDisabled || !credentials || credentialInfo?.[ref]?.writable === false
  const passwordHint = !credentials || credentialInfo?.[ref]?.writable === false ? 'passwordUnavailable' : 'passwordHint'

  function secretState(name: string) {
    const info = credentialInfo?.[name]
    return info ? { configured: info.configured, label: t(info.configured ? 'configured' : 'notConfigured') } : undefined
  }

  const syncDisabled = !address?.url || dirty || Boolean(addressBusy || pending)
  const actionButton = { type: 'button', variant: 'outline', size: 'sm' } as const

  function syncProgress(scope: Scope) {
    return pending?.scope === scope && h('div', { role: 'status' },
      h('p', null, t(pending.phase)), h('progress', { 'aria-label': t(pending.phase) }),
    )
  }

  function syncFeedback(status: Feedback) {
    return h('p', {
      ref: feedbackElement, tabIndex: -1,
      className: `${prefix}__summary` + (status.error ? ` ${prefix}__error` : ''),
      role: status.error ? 'alert' : 'status',
    }, status.text)
  }

  function settingsActions() {
    const scope = 'settings'
    const heading = `${prefix}-${scope}-actions`
    return h('section', { className: `${prefix}__group`, 'aria-labelledby': heading },
      h('h3', { id: heading }, t('operations')),
      h('p', { className: `${prefix}__hint` }, t('introduction')),
      address?.auto && autoStatus && h('p', { className: `${prefix}__summary`, role: 'status' }, autoStatus),
      h('div', { className: `${prefix}__actions` },
        ...(['push', 'pull'] as const).map(direction => h(Button, { ...actionButton, key: direction, disabled: syncDisabled,
          onClick: (event: MouseEvent<HTMLButtonElement>) => start(event, { scope, direction }),
        }, t(direction))),
      ),
      syncProgress(scope),
      preview?.scope === scope && h('div', { className: `${prefix}__preview` },
        h('h4', { tabIndex: -1, ref: previewHeading }, t('preview')),
        h('p', { className: `${prefix}__summary`, role: 'status' }, preview.summary),
        h('div', { className: `${prefix}__actions` },
          h(Button, { ...actionButton, onClick: cancel }, t('cancel')),
          h(Button, { ...actionButton, disabled: syncDisabled, onClick: () => void request(preview) },
            t(preview.direction === 'push' ? 'applyPush' : 'applyPull')),
        ),
      ),
      feedback?.scope === scope && syncFeedback(feedback),
    )
  }

  function credentialActions() {
    const scope = 'credentials'
    const heading = `${prefix}-${scope}-actions`
    const shownPreview = preview?.scope === scope ? preview : null
    const status = feedback?.scope === scope ? feedback : null
    const verifyingWrite = status?.retry === 'verifyWrite'
    const selectedDirection = picker?.direction ?? status?.direction
    const pickedCount = picker?.selection.length ?? 0
    const target = shownPreview?.direction === 'push' ? 'Upload' : 'Download'
    const directionId = (direction: Direction) => `${prefix}-credential-${direction}`
    return h('section', { className: `${prefix}__group`, 'aria-labelledby': heading },
      h('h3', { id: heading }, t('credentialsOperations')),
      h('p', { className: `${prefix}__hint` }, t('credentialsIntroduction')),
      h('div', { className: `${prefix}__preview` },
        h('div', { className: `${prefix}__actions`, role: 'group', 'aria-label': t('credentialDirection') },
          ...(['push', 'pull'] as const).map(direction => h(Pill, {
            id: directionId(direction), key: direction, active: selectedDirection === direction,
            'aria-pressed': selectedDirection === direction, disabled: syncDisabled,
            onClick: (event: MouseEvent<HTMLButtonElement>) => {
              if (direction !== selectedDirection || !picker?.entries?.length) start(event, { scope, direction })
            },
          }, t(direction === 'push' ? 'credentialsPush' : 'credentialsPull'))),
        ),
        !address?.url && h('p', { className: `${prefix}__hint` }, t('credentialsNeedsAddress')),
        address?.url && dirty && h('p', { className: `${prefix}__hint` }, t('dirtyAddress')),
        syncProgress(scope),
        status && syncFeedback(status),
        status?.retry === 'list' && h('div', { className: `${prefix}__actions` },
          h(Button, { ...actionButton, disabled: syncDisabled,
            onClick: () => void request({ scope, direction: status.direction, action: 'list', refresh: true }),
          }, t('retry')),
        ),
        verifyingWrite && picker && pickedCount > 0 && h('div', { className: `${prefix}__actions` },
          h(Button, { ...actionButton, disabled: syncDisabled, onClick: cancel }, t('cancel')),
          h(Button, { ...actionButton, variant: 'primary', disabled: syncDisabled,
            onClick: () => void request({ scope, direction: picker.direction, selection: picker.selection }),
          }, t('previewCredentialsAgain')),
        ),
        picker?.entries?.length ? h('div', {
          className: `${prefix}__credential-picker`, ref: pickerPanel, tabIndex: -1, hidden: Boolean(shownPreview || verifyingWrite),
          role: 'group', 'aria-label': t('credentialSelection'),
        },
          h(SelectionTree, { key: picker.direction, kind: 'credentials', t, entries: picks, selection: picker.selection,
            limit: maxCredentialSelection, disabled: syncDisabled, labelledBy: directionId(picker.direction),
            onChange: selection => {
              setPicker({ ...picker, selection })
              setFeedback(null)
            },
          }),
          h('div', { className: `${prefix}__actions` },
            h('p', { className: `${prefix}__note`, role: 'status' }, t('treeSelectedLimited')
              .replace('{count}', String(pickedCount)).replace('{limit}', String(maxCredentialSelection))),
            h(Button, { ...actionButton, disabled: syncDisabled, onClick: cancel }, t('cancel')),
            status?.retry === 'preview' && h(Button, { ...actionButton, disabled: syncDisabled,
              onClick: () => void request({ scope, direction: picker.direction, action: 'list', refresh: true }),
            }, t('credentialReloadList')),
            h(Button, { ...actionButton, variant: 'primary', disabled: syncDisabled || !pickedCount,
              onClick: () => void request({ scope, direction: picker.direction, selection: picker.selection }),
            }, t(status?.retry === 'preview' ? 'previewCredentialsAgain' : picker.direction === 'push' ? 'previewCredentialPush' : 'previewCredentialPull')),
          ),
          !pickedCount && h('p', { className: `${prefix}__hint` }, t('credentialPickOne')),
          pickedCount === maxCredentialSelection && h('p', { className: `${prefix}__hint` }, t('credentialLimitReached')),
        ) : null,
        shownPreview && h('div', { className: `${prefix}__credential-picker` },
          h('h4', { tabIndex: -1, ref: previewHeading }, t(`credentialReview${target}`)),
          h('p', { className: `${prefix}__summary`, role: 'status' }, shownPreview.summary),
          h('div', { className: `${prefix}__actions` },
            h(Button, { ...actionButton, disabled: syncDisabled, onClick: () => setPreview(null) }, t('credentialBack')),
            h(Button, { ...actionButton, variant: 'primary', disabled: syncDisabled,
              onClick: () => void request(shownPreview),
            }, t(`credentialConfirm${target}`)),
          ),
        ),
      ),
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
            onChange: event => { setPassword(event.currentTarget.value); setAddressStatus(null); setPreview(null); setPicker(null); setFeedback(null) },
          },
        }),
        h(SettingRow, { id: `${prefix}-key`, label: t('syncKey'),
          hint: t(!credentials || credentialInfo?.[keyRef]?.writable === false ? 'passwordUnavailable' : 'syncKeyHint'),
          state: secretState(keyRef),
          input: {
            type: 'password', autoComplete: 'new-password', value: syncKey,
            disabled: fieldDisabled || !credentials || credentialInfo?.[keyRef]?.writable === false,
            onChange: event => { setSyncKey(event.currentTarget.value); setAddressStatus(null); setPreview(null); setPicker(null); setFeedback(null) },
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
        h('section', { className: `${prefix}__preview`, 'aria-labelledby': `${prefix}-scope` },
          h('h4', { id: `${prefix}-scope` }, t('syncScope')),
          h('p', { className: `${prefix}__hint` }, t('syncScopeHint')),
          entries === undefined && !entriesError && h('p', { role: 'status' }, t('syncScopeLoading')),
          entriesError && h('div', { className: `${prefix}__actions` },
            h('p', { role: 'alert' }, t('syncScopeFailed')),
            h(Button, { type: 'button', size: 'sm', variant: 'outline',
              onClick: () => { setEntries(undefined); setEntriesAttempt(value => value + 1) },
            }, t('retry')),
          ),
          entries !== undefined && !entries.length && h('p', { role: 'status' }, t('syncScopeEmpty')),
          h(SelectionTree, { kind: 'localOnly', t, entries: nodes, values, stale: staleRules, rules: localOnly, disabled: fieldDisabled,
            labelledBy: `${prefix}-scope`, onChange: next => edit('localOnly', next),
          }),
        ),
        h('div', { className: `${prefix}__actions` },
          h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: fieldDisabled || !dirty }, t(saving ? 'saving' : 'save')),
          (dirty || addressStatus?.error) && h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: Boolean(addressBusy || pending), onClick: resetDraft }, t(addressStatus?.error ? 'reloadAddress' : 'discard')),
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
    credentialActions(),
  )
}
