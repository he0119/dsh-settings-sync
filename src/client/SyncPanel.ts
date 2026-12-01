import { createElement as h, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, InputHTMLAttributes, MouseEvent } from 'react'
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { listSettingEntries } from '../settings-fields.ts'
import { selectionState } from '../settings-selection.ts'
import type { SettingsSelection } from '../settings-selection.ts'
import type { ConfigChange, ConfigForm, Credentials, CredentialStatus, SettingsMirror } from './host.ts'
import type { Translate } from './locales.ts'
import { SelectionTree } from './SelectionTree.ts'
import type { TreeEntry } from './SelectionTree.ts'
import { prefix, styles } from './styles.ts'

type Direction = 'push' | 'pull'
type Scope = 'settings' | 'credentials'
type SyncTarget = { scope: Scope; direction: Direction }
type CredentialTarget = { scope: 'credentials'; direction: Direction }
type ListRequest = CredentialTarget & { action: 'list' }
type PreviewRequest = { scope: 'settings'; direction: Direction } | (CredentialTarget & { selection: string[] })
type Pending = SyncTarget & { phase: 'applying' | 'previewing' | 'listingCredentials' }
type Preview = PreviewRequest & { summary: string; confirmation: string }
type CredentialPicker = CredentialTarget & { entries: string[]; selection: string[] }
type Feedback = SyncTarget & { error: boolean; text: string }
type AddressStatus = { error: boolean; message?: string }
type DraftFields = { url: string; username: string; auto: boolean; selection: SettingsSelection }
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
  settingsMirror: SettingsMirror
  getCredentials: () => Credentials | undefined
  subscribeCredentials: (listener: () => void) => () => void
}

const endpoint = '/api/dsh-settings-sync/run'
const maxCredentialSelection = 128
const emptySelection: readonly string[] = []

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function sameChoices(first: readonly string[], second: readonly string[]) {
  if (first === second) return true
  const choices = new Set(first)
  return choices.size === new Set(second).size && second.every(id => choices.has(id))
}

function settingsTreeEntries(entries: readonly string[]): TreeEntry[] {
  return entries.map(id => {
    const separator = id.indexOf(':')
    return { id, path: [id.slice(0, separator), ...id.slice(separator + 1).split('.')] }
  })
}

function credentialsTreeEntries(entries: readonly string[], t: Translate): TreeEntry[] {
  return entries.map(id => {
    if (id.startsWith('ref:')) return { id, path: [t('credentialRefs'), id.slice('ref:'.length)] }
    const key = id.slice('record:'.length)
    const separator = key.indexOf('/')
    const scope = separator === -1 ? t('credentialUnscoped') : key.slice(0, separator)
    return { id, path: [t('credentialRecords'), scope, separator === -1 ? key : key.slice(separator + 1)] }
  })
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

export function SyncPanel({ t, configForm, settingsMirror, getCredentials, subscribeCredentials }: SyncPanelProps) {
  const [pending, setPending] = useState<Pending | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [picker, setPicker] = useState<CredentialPicker | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [snapshot, setSnapshot] = useState(() => configForm?.getSnapshot())
  const [draft, setDraft] = useState<Draft | null>(null)
  const settingsStore = useMemo(() => ({
    subscribe: settingsMirror.subscribe.bind(settingsMirror),
    getSnapshot: settingsMirror.getSnapshot.bind(settingsMirror),
  }), [settingsMirror])
  const settingsList = useSyncExternalStore(settingsStore.subscribe, settingsStore.getSnapshot)
  const settingsView = settingsList.view
  const settingsListLoading = !settingsView && (settingsList.status === 'loading' || settingsList.error === null)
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
  const savedSelection = useMemo<SettingsSelection>(() => ({
    fields: address?.fields ?? emptySelection,
    groupRules: address?.groupRules ?? emptySelection,
  }), [address?.fields, address?.groupRules])
  const selection = draft?.selection ?? savedSelection
  const selectionChanged = !sameChoices(selection.fields, savedSelection.fields) ||
    !sameChoices(selection.groupRules, savedSelection.groupRules)
  const dirty = accountChanged || auto !== (address?.auto ?? false) || selectionChanged || password !== '' || syncKey !== ''
  const settingEntries = useMemo(() => settingsView ? listSettingEntries(settingsView.namespaces) : [], [settingsView])
  const settingNodes = useMemo(() => settingsTreeEntries(settingEntries), [settingEntries])
  const savedState = useMemo(() => selectionState(savedSelection), [savedSelection])
  const hasSavedSelection = useMemo(() => savedSelection.fields.some(savedState.includesField) ||
    (savedSelection.groupRules.length > 0 && settingEntries.some(savedState.includesField)),
  [savedSelection, settingEntries, savedState])
  const validSavedRules = savedState.invalidRules.length === 0
  const canPreviewSettings = validSavedRules && hasSavedSelection
  const credentialNodes = useMemo(() => credentialsTreeEntries(picker?.entries ?? [], t), [picker?.entries, t])
  const [autoStatus, setAutoStatus] = useState('')
  const addressBusy = saving || snapshot?.status === 'loading'
  const active = useRef<{ controller: AbortController; scope: Scope; applying: boolean } | null>(null)
  const previewButton = useRef<HTMLButtonElement>(null)
  const previewHeading = useRef<HTMLHeadingElement>(null)
  const pickerHeading = useRef<HTMLHeadingElement>(null)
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
    void settingsMirror.ensure()
  }, [settingsMirror])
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
      url, username, auto, selection, revision: current ? current.revision : snapshot?.revision, [field]: value,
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
      if (selectionChanged) {
        ops.push({ op: 'set', path: ['sync', 'fields'], value: [...new Set(selection.fields)].sort() })
        ops.push({ op: 'set', path: ['sync', 'groupRules'], value: [...new Set(selection.groupRules)].sort() })
      }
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
      else if (picker) pickerHeading.current?.focus()
      else if (feedback) feedbackElement.current?.focus()
    }
  }, [pending, preview, picker, feedback])

  async function request(intent: ListRequest | PreviewRequest | Preview) {
    if (active.current || addressBusy || dirty || !address?.url) return
    if ('confirmation' in intent && intent !== preview) return
    const { scope, direction } = intent
    const target = { scope, direction }
    const confirmation = 'confirmation' in intent ? intent.confirmation : undefined
    const isCredentials = scope === 'credentials'
    if (configForm?.getSnapshot().revision !== snapshot?.revision || (!isCredentials && !canPreviewSettings)) return
    const listing = 'action' in intent
    const selection = 'selection' in intent ? intent.selection : undefined
    if (selection && (selection.length === 0 || selection.length > maxCredentialSelection)) return
    const controller = new AbortController()
    active.current = { controller, scope, applying: Boolean(confirmation) }
    setPending({ ...target, phase: listing ? 'listingCredentials' : confirmation ? 'applying' : 'previewing' })
    setFeedback(null)
    setPreview(null)
    setPicker(null)
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1' },
        body: JSON.stringify(listing ? intent : { ...target, selection, confirmation }),
      })
      const result: unknown = await response.json()
      if (!mounted.current || controller.signal.aborted) return
      if (listing) {
        const entries = isObject(result) ? result.entries : undefined
        if (!response.ok || !Array.isArray(entries) || !entries.every(entry =>
          typeof entry === 'string' && (entry.startsWith('ref:') || entry.startsWith('record:')),
        )) throw new Error('Invalid credential list')
        if (entries.length) setPicker({ scope: 'credentials', direction, entries: [...new Set<string>(entries)], selection: [] })
        else setFeedback({ ...target, error: false, text: t('credentialsListEmpty') })
      } else if (!response.ok) {
        // Credential errors use fixed text. Successful responses contain only a summary and counts.
        setFeedback({ ...target, error: true, text: isCredentials
          ? t('credentialsRequestFailed')
          : isObject(result) && typeof result.error === 'string' ? result.error : t('requestFailed') })
      } else {
        if (!isObject(result) || typeof result.summary !== 'string') throw new Error('Invalid sync response')
        const { summary } = result
        if (typeof result.confirmation === 'string' && result.confirmation) {
          setPreview({ ...intent, confirmation: result.confirmation, summary })
        } else if (confirmation) {
          if (!Array.isArray(result.applied) || !Array.isArray(result.changed)) throw new Error('Invalid sync result')
          setFeedback({ ...target, error: result.applied.length < result.changed.length, text: summary })
        } else {
          setFeedback({ ...target, error: false, text: summary })
        }
      }
    } catch {
      if (controller.signal.aborted) return
      const message = isCredentials
        ? t(listing ? 'credentialsListFailed' : confirmation ? 'credentialsOutcomeUnknown' : 'credentialsRequestFailed')
        : t(confirmation ? 'outcomeUnknown' : 'requestFailed')
      if (mounted.current) setFeedback({ ...target, error: true, text: message })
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

  function syncActions(scope: Scope) {
    const isCredentials = scope === 'credentials'
    const heading = `${prefix}-${scope}-actions`
    const disabled = !address?.url || dirty || Boolean(addressBusy || pending) || (!isCredentials && !canPreviewSettings)
    const button = { type: 'button', variant: 'outline', size: 'sm' } as const
    return h('section', { key: scope, className: `${prefix}__group`, 'aria-labelledby': heading },
      h('h3', { id: heading }, t(isCredentials ? 'credentialsOperations' : 'operations')),
      h('p', { className: `${prefix}__hint` }, t(isCredentials ? 'credentialsIntroduction' : 'introduction')),
      !isCredentials && validSavedRules && !hasSavedSelection && h('p', { className: `${prefix}__hint` }, t('settingsNoneSelected')),
      !isCredentials && address?.auto && autoStatus && h('p', { className: `${prefix}__summary`, role: 'status' }, autoStatus),
      h('div', { className: `${prefix}__actions` },
        h(Button, { ...button, disabled,
          onClick: (event: MouseEvent<HTMLButtonElement>) => start(event, { scope, direction: 'push' }),
        }, t(isCredentials ? 'credentialsPush' : 'push')),
        h(Button, { ...button, disabled,
          onClick: (event: MouseEvent<HTMLButtonElement>) => start(event, { scope, direction: 'pull' }),
        }, t(isCredentials ? 'credentialsPull' : 'pull')),
      ),
      pending?.scope === scope && h('div', { role: 'status' },
        h('p', null, t(pending.phase)), h('progress', { 'aria-label': t(pending.phase) }),
      ),
      isCredentials && picker && h('div', { className: `${prefix}__preview` },
        h('h4', { id: `${prefix}-credential-picker`, tabIndex: -1, ref: pickerHeading },
          t(picker.direction === 'push' ? 'credentialsPush' : 'credentialsPull')),
        h('p', { className: `${prefix}__hint` }, t('credentialsSelectionHint')),
        h(SelectionTree, { kind: 'credentials', t, entries: credentialNodes, selection: picker.selection, limit: maxCredentialSelection, disabled,
          labelledBy: `${prefix}-credential-picker`, onChange: selection => setPicker({ ...picker, selection }),
        }),
        h('div', { className: `${prefix}__actions` },
          h(Button, { ...button, onClick: cancel }, t('cancel')),
          h(Button, { ...button, disabled: disabled || !picker.selection.length,
            onClick: () => void request({ scope: picker.scope, direction: picker.direction, selection: picker.selection }),
          }, t(picker.direction === 'push' ? 'previewCredentialPush' : 'previewCredentialPull')),
        ),
      ),
      preview?.scope === scope && h('div', { className: `${prefix}__preview` },
        h('h4', { tabIndex: -1, ref: previewHeading }, t('preview')),
        h('p', { className: `${prefix}__summary`, role: 'status' }, preview.summary),
        h('div', { className: `${prefix}__actions` },
          h(Button, { ...button, onClick: cancel }, t('cancel')),
          h(Button, { ...button, disabled, onClick: () => void request(preview) },
            t(preview.direction === 'push' ? 'applyPush' : 'applyPull')),
        ),
      ),
      feedback?.scope === scope && h('p', {
        ref: feedbackElement, tabIndex: -1,
        className: `${prefix}__summary` + (feedback.error ? ` ${prefix}__error` : ''),
        role: feedback.error ? 'alert' : 'status',
      }, feedback.text),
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
        h('section', { className: `${prefix}__preview`, 'aria-labelledby': `${prefix}-settings-fields` },
          h('h4', { id: `${prefix}-settings-fields` }, t('settingsSelection')),
          h('p', { className: `${prefix}__hint` }, t('settingsSelectionHint')),
          settingsListLoading && h('p', { role: 'status' }, t('settingsListLoading')),
          !settingsView && !settingsListLoading && h('div', { className: `${prefix}__actions` },
            h('p', { role: 'alert' }, t('settingsListFailed')),
            h(Button, { type: 'button', size: 'sm', variant: 'outline',
              onClick: () => { void settingsMirror.ensure() },
            }, t('retry')),
          ),
          settingsView && !settingNodes.length && h('p', { role: 'status' }, t('settingsListEmpty')),
          h(SelectionTree, { kind: 'settings', catalogReady: Boolean(settingsView), t, entries: settingNodes, selection, savedSelection,
            disabled: fieldDisabled, labelledBy: `${prefix}-settings-fields`, onChange: next => edit('selection', next),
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
    syncActions('settings'),
    syncActions('credentials'),
  )
}
