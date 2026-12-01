import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createHash } from 'node:crypto'
import { credentialKey, credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider, resolveSpec } from '@deepseek-ai/dsh-credentials-local'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { SyncError } from './error.ts'
import { createCredentialSync, listCredentialEntries } from './credential-sync.ts'
import { registerSyncRoute } from './web.ts'
import { encryptionKey } from './snapshot.ts'
import { listSettingEntries } from './settings-fields.ts'
import { createSync } from './sync.ts'
import type { ManualSyncInput, ManualSyncResult, SyncChannel, SyncInput } from './sync.ts'
import { snapshotUrl, webdav } from './webdav.ts'

export const inject = ['settings', 'tools']

export const Config = Schema.object({
  sync: Schema.object({
    url: Schema.string().default('').description('HTTPS URL of the WebDAV directory or sync file').volatile(),
    auto: Schema.boolean().default(false).description('Automatically sync changes while DSH is running').volatile(),
    username: Schema.string().default('').description('WebDAV username, if required').volatile(),
    passwordRef: Schema.string().default('').description('WebDAV password credential reference').volatile(),
    passwordEnv: Schema.string().default('').description('Legacy WebDAV password credential reference').volatile(),
    keyEnv: Schema.string().default('DSH_SETTINGS_SYNC_KEY').volatile(),
    fields: Schema.array(Schema.string()).default([]).description('Settings to sync, in entryId:field form').volatile(),
    groupRules: Schema.array(Schema.string()).default([]).description('Groups to sync, including future fields, and exceptions').volatile(),
  }).default({}),
})

export function apply(ctx: Context, config: ReturnType<typeof Config>) {
  const sync = createSync(ctx.settings)
  const syncCredentials = createCredentialSync()
  const unload = new AbortController()
  let autoStatus: { target: string; summary: string } | undefined
  const autoTarget = () => JSON.stringify([config.sync.url.get(), config.sync.username.get()])
  let checking = false
  const passwordRecord = (url: string, username: string) => credentialKey('dsh-settings-sync',
    `webdav-${createHash('sha256').update(JSON.stringify([url, username])).digest('hex')}`)
  function runSync(input: ManualSyncInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<ManualSyncResult>
  function runSync(input: SyncInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<{ summary: string }>
  function runSync(input: ManualSyncInput, callerSignal: AbortSignal, channel: 'web', listOnly: true): Promise<{ entries: string[] }>
  async function runSync(input: SyncInput, callerSignal: AbortSignal, channel: SyncChannel, listOnly = false) {
    const { direction, confirmation } = input
    const { url: configuredUrl, username: configuredUsername, passwordRef, passwordEnv, keyEnv, fields, groupRules } = config.sync
    const ref = passwordRef.get().trim() || passwordEnv.get().trim() || 'DSH_SETTINGS_SYNC_PASSWORD'
    const url = snapshotUrl(configuredUrl.get())
    const username = configuredUsername.get()
    const destination = configuredUrl.get()
    const selectedFields = [...fields.get()]
    const selectedGroups = [...groupRules.get()]
    const selection = JSON.stringify([selectedFields, selectedGroups])
    const checkActive = () => {
      if (JSON.stringify([fields.get(), groupRules.get()]) !== selection) {
        throw new SyncError('同步范围已变化。请重新预览。')
      }
      if (direction === 'auto' && (!config.sync.auto.get() || configuredUrl.get() !== destination ||
          configuredUsername.get() !== username ||
          (passwordRef.get().trim() || passwordEnv.get().trim() || 'DSH_SETTINGS_SYNC_PASSWORD') !== ref)) {
        throw new SyncError('同步设置已更改，本轮自动同步已停止。')
      }
    }
    if (username && /[:\x00-\x1f\x7f]/.test(username)) throw new SyncError('WebDAV 用户名不能含冒号或控制字符。')
    const signal = AbortSignal.any([callerSignal, unload.signal, AbortSignal.timeout(30_000)])
    const credentials = async () => {
      try {
        let password: string | undefined
        if (username) {
          const provider = ctx.get('credentials')
          const name = credentialRef(ref)
          const configured = await provider?.resolve(name)
          if (configured?.source === 'file' || passwordRef.get().trim()) {
            password = configured?.value ?? await resolveCredentialRef(ctx, name)
          } else {
            const record = await provider?.readRecord(passwordRecord(url.href, username))
            const payload = record?.kind === 'grant' ? record.payload : undefined
            const legacy = payload && typeof payload === 'object' && 'password' in payload ? payload.password : undefined
            password = typeof legacy === 'string' ? legacy : configured?.value ?? await resolveCredentialRef(ctx, name)
          }
        }
        const secret = await resolveCredentialRef(ctx, credentialRef(keyEnv.get()))
        return { password, secret }
      } catch {
        throw new SyncError('读取同步凭据失败。请检查 passwordRef、keyEnv 及 DSH 凭据设置。')
      }
    }
    const { password, secret } = await credentials()
    if (username && !password) throw new SyncError('WebDAV 密码未配置。请在插件的同步配置面板保存密码。')
    const key = encryptionKey(secret)
    signal.throwIfAborted()
    if (input.direction !== 'auto' && input.scope === 'credentials') {
      const provider = ctx.get('credentials')
      if (!(provider instanceof LocalCredentialProvider)) {
        throw new SyncError('凭据同步需要 DSH 的本地凭据存储。')
      }
      const filename = resolveSpec(provider.config).filename
      const remote = new URL(url)
      remote.pathname += '.credentials.bin'
      const options = {
        direction: input.direction, confirmation, url: remote.href, username,
        filename, transport: webdav(remote, { username, password, signal }),
        protectedRefs: [ref, passwordRef.get().trim(), passwordEnv.get().trim(), keyEnv.get(),
          'DSH_SETTINGS_SYNC_PASSWORD', 'DSH_SETTINGS_SYNC_KEY'],
        key, channel, signal,
      }
      if (listOnly) return { entries: await listCredentialEntries(options) }
      return syncCredentials({ ...options, selection: input.selection ?? [] })
    }
    if (listOnly) throw new SyncError('此操作需要选择凭据同步。')
    return sync({
      direction, confirmation, url: url.href, username,
      transport: webdav(url, { username, password, signal }), key, fields: selectedFields, groupRules: selectedGroups,
      signal, channel, checkActive,
    })
  }

  const tool = defineTool({
    name: 'sync_settings',
    description: 'Preview syncing selected DSH settings or the local credentials document over WebDAV. To apply, obtain user confirmation for the current scope and pass the confirmation value. Never ask for credentials in chat.',
    parameters: {
      direction: { type: 'string', enum: ['push', 'pull'], required: true, description: 'push uploads local settings, pull imports remote settings.' },
      scope: { type: 'string', enum: ['settings', 'credentials'], description: 'settings by default; credentials selects the local credentials document.' },
      selection: { type: 'array', items: { type: 'string' }, description: 'Required for credentials. Choose exact IDs such as ref:NAME or record:scope/id. Keep the same selection for confirmation.' },
      confirmation: { type: 'string', description: 'Omit for preview. Pass the previous result’s confirmation after the user approves the displayed changes.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          summary: { type: 'string', required: true },
          changed: { type: 'array', items: { type: 'string' }, required: true },
          applied: { type: 'array', items: { type: 'string' }, required: true },
          confirmation: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text', text: value.confirmation ? `${value.summary}\n确认值：${value.confirmation}` : value.summary,
      }],
    },
    async execute({ direction, confirmation, scope, selection }, exec) {
      return runSync({ direction, confirmation, scope, selection }, exec.signal, 'tool')
    },
  })
  ctx.effect(() => {
    const dispose = ctx.tools.register(tool)
    return () => {
      unload.abort()
      dispose()
    }
  }, 'settings sync tool')
  ctx.inject(['webServer'], webCtx => {
    webCtx.effect(() => registerSyncRoute(webCtx.webServer, runSync, () => {
      if (!config.sync.auto.get()) return '自动同步已关闭。'
      return autoStatus?.target === autoTarget() ? autoStatus.summary : '等待第一次自动检查。'
    }, (direction, signal) => runSync({ scope: 'credentials', direction }, signal, 'web', true),
    () => ({ entries: listSettingEntries(ctx.settings.describe({ redactSecrets: true })) })), 'settings sync web route')
  })
  ctx.effect(() => {
    const timer = setInterval(async () => {
      if (!config.sync.auto.get()) { autoStatus = undefined; return }
      if (checking) return
      const target = autoTarget()
      checking = true
      try {
        const result = await runSync({ direction: 'auto' }, unload.signal, 'auto')
        autoStatus = { target, summary: result.summary }
      } catch (error) {
        autoStatus = { target, summary: error instanceof SyncError ? error.message : '自动同步失败，请检查设置。' }
      } finally {
        checking = false
      }
    }, 60_000)
    timer.unref()
    return () => clearInterval(timer)
  }, 'settings auto sync')
}
