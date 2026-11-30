import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, InputHTMLAttributes, MouseEvent } from 'react'
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigChange, ConfigForm, Credentials, CredentialStatus } from './host.ts'
import type { Translate } from './locales.ts'
import { prefix, styles } from './styles.ts'

type Direction = 'push' | 'pull'
type Pending = 'applying' | 'previewing'
type Preview = { direction: Direction; summary: string; confirmation: string }
type Feedback = { error: boolean; text: string }
type AddressStatus = { error: boolean; message?: string }
type DraftFields = { url: string; username: string; auto: boolean }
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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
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
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [snapshot, setSnapshot] = useState(() => configForm?.getSnapshot())
  const [draft, setDraft] = useState<Draft | null>(null)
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
  const dirty = accountChanged || auto !== (address?.auto ?? false) || password !== '' || syncKey !== ''
  const [autoStatus, setAutoStatus] = useState('')
  const addressBusy = saving ? 'saving' : snapshot?.status === 'loading' ? 'loadingAddress' : null
  const active = useRef<{ controller: AbortController; applying: boolean } | null>(null)
  const previewButton = useRef<HTMLButtonElement>(null)
  const previewHeading = useRef<HTMLHeadingElement>(null)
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
      url, username, auto, revision: current?.revision ?? snapshot?.revision, [field]: value,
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
    if (!configForm || !address || !snapshot?.writable || addressBusy || active.current || !dirty) return
    setSaving(true)
    setAddressStatus(null)
    setPreview(null)
    setFeedback(null)
    try {
      const parsed = new URL(url.trim())
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error(t('addressHint'))
      }
      const user = username.trim()
      if (/[:\x00-\x1f\x7f]/.test(user)) throw new Error(t('invalidUsername'))
      if (password && !user) throw new Error(t('passwordNeedsUser'))
      const key = syncKey.trim()
      if (syncKey && !/^[a-fA-F0-9]{64}$/.test(key)) throw new Error(t('invalidKey'))
      if ((syncKey || password) && keyRef === ref) throw new Error(t('sameRef'))
      const expected = draft?.revision ?? snapshot.revision
      if (configForm.getSnapshot().revision !== expected) throw new Error(t('settingsConflict'))
      const ops: ConfigChange[] = []
      if (parsed.href !== (address.url ?? '')) ops.push({ op: 'set', path: ['sync', 'url'], value: parsed.href })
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
        if (latest.value?.sync?.url !== parsed.href || (latest.value?.sync?.username ?? '') !== user ||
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
    }
  }, [pending, preview, feedback])

  async function request(direction: Direction, confirmation?: string) {
    if (active.current || addressBusy || dirty || !address?.url) return
    const controller = new AbortController()
    active.current = { controller, applying: Boolean(confirmation) }
    setPending(confirmation ? 'applying' : 'previewing')
    setFeedback(null)
    setPreview(null)
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1' },
        body: JSON.stringify({ direction, confirmation }),
      })
      const result: unknown = await response.json()
      if (!mounted.current) return
      if (!response.ok) {
        setFeedback({ error: true, text: isObject(result) && typeof result.error === 'string' ? result.error : t('requestFailed') })
      } else {
        if (!isObject(result) || typeof result.summary !== 'string') throw new Error('Invalid sync response')
        const { summary } = result
        if (typeof result.confirmation === 'string' && result.confirmation) {
          setPreview({ confirmation: result.confirmation, summary, direction })
        } else if (confirmation) {
          if (!Array.isArray(result.applied) || !Array.isArray(result.changed)) throw new Error('Invalid sync result')
          setFeedback({ error: result.applied.length < result.changed.length, text: summary })
        } else {
          setFeedback({ error: false, text: summary })
        }
      }
    } catch {
      if (mounted.current) setFeedback({ error: true, text: t(confirmation ? 'outcomeUnknown' : 'requestFailed') })
    } finally {
      active.current = null
      if (mounted.current) setPending(null)
    }
  }

  function start(event: MouseEvent<HTMLButtonElement>, direction: Direction) {
    previewButton.current = event.currentTarget
    void request(direction)
  }

  function cancel() {
    setPreview(null)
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

  return h('section', { className: prefix, 'aria-label': t('title') },
    h('style', null, styles),
    h('section', { className: `${prefix}__group`, 'aria-labelledby': `${prefix}-connection` },
      h('h3', { id: `${prefix}-connection` }, t('connection')),
      h('form', { className: `${prefix}__form`, onSubmit: saveAddress },
        h(SettingRow, { id: `${prefix}-address`, label: t('address'), hint: t('addressHint'), input: {
          type: 'url', required: true, value: url, autoComplete: 'off', spellCheck: false, disabled: fieldDisabled,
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
        h('div', { className: `${prefix}__actions` },
          h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: fieldDisabled || !dirty }, t(saving ? 'saving' : 'save')),
          (dirty || addressStatus?.error) && h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: Boolean(addressBusy || pending), onClick: resetDraft }, t(addressStatus?.error ? 'reloadAddress' : 'discard')),
          address && readOnly && h('span', { className: `${prefix}__hint` }, t('readOnly')),
          dirty && !addressStatus?.error && h('span', { className: `${prefix}__hint` }, t('dirtyAddress')),
        ),
        addressBusy === 'loadingAddress' && h('p', { role: 'status' }, t('loadingAddress')),
        addressStatus && h('p', {
          role: addressStatus.error ? 'alert' : 'status',
          className: addressStatus.error ? `${prefix}__error` : undefined,
        }, addressStatus.error ? addressStatus.message || t('addressError') : t('saved')),
      ),
    ),
    h('section', { className: `${prefix}__group`, 'aria-labelledby': `${prefix}-actions` },
      h('h3', { id: `${prefix}-actions` }, t('operations')),
      h('p', { className: 'dsh-settings-sync__hint' }, t('introduction')),
      address?.auto && autoStatus && h('p', { className: `${prefix}__summary`, role: 'status' }, autoStatus),
      h('div', { className: 'dsh-settings-sync__actions' },
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !address?.url || dirty || Boolean(addressBusy || pending), onClick: (event: MouseEvent<HTMLButtonElement>) => start(event, 'push') }, t('push')),
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !address?.url || dirty || Boolean(addressBusy || pending), onClick: (event: MouseEvent<HTMLButtonElement>) => start(event, 'pull') }, t('pull')),
      ),
      pending && h('div', { role: 'status' },
        h('p', null, t(pending)), h('progress', { 'aria-label': t(pending) }),
      ),
      preview && h('div', { className: 'dsh-settings-sync__preview' },
        h('h4', { tabIndex: -1, ref: previewHeading }, t('preview')),
        h('p', { className: 'dsh-settings-sync__summary', role: 'status' }, preview.summary),
        h('div', { className: 'dsh-settings-sync__actions' },
          h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: cancel }, t('cancel')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm',
            onClick: () => void request(preview.direction, preview.confirmation),
          }, t(preview.direction === 'push' ? 'applyPush' : 'applyPull')),
        ),
      ),
      feedback && h('p', {
        ref: feedbackElement, tabIndex: -1,
        className: 'dsh-settings-sync__summary' + (feedback.error ? ' dsh-settings-sync__error' : ''),
        role: feedback.error ? 'alert' : 'status',
      }, feedback.text),
    ),
  )
}
