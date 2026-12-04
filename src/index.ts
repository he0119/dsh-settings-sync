import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createHash } from 'node:crypto'
import { credentialKey, credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider, resolveSpec } from '@deepseek-ai/dsh-credentials-local'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { SyncError } from './error.ts'
import { createCredentialSync, listCredentialEntries } from './credential-sync.ts'
import { localOnlyState, nodeId, staleRules } from './local-only.ts'
import { flattenConfig, previewValue, splitKey, stripExpressions, stripPaths, stripWhere } from './patch-view.ts'
import type { PatchConfig } from './patch-view.ts'
import { registerSyncRoute } from './web.ts'
import { encryptionKey } from './snapshot.ts'
import { createSync } from './sync.ts'
import type { ManualSyncInput, ManualSyncResult, PatchAccess, SyncChannel, SyncInput } from './sync.ts'
import { snapshotUrl, webdav } from './webdav.ts'

export const inject = ['tools', 'settings', 'configEditor']

type ProfileRow = ReturnType<Context['configEditor']['entries']>[number]

export const Config = Schema.object({
  sync: Schema.object({
    url: Schema.string().default('').description('HTTPS URL of the WebDAV directory or sync file').volatile(),
    auto: Schema.boolean().default(false).description('Automatically sync changes while DSH is running').volatile(),
    username: Schema.string().default('').description('WebDAV username, if required').volatile(),
    passwordRef: Schema.string().default('').description('WebDAV password credential reference').volatile(),
    passwordEnv: Schema.string().default('').description('Legacy WebDAV password credential reference').volatile(),
    keyEnv: Schema.string().default('DSH_SETTINGS_SYNC_KEY').volatile(),
    localOnly: Schema.array(Schema.string()).default([])
      .description('Entries or key paths that stay on this machine, in entryId or entryId:key.path form').volatile(),
  }).default({}),
})

/** 同步插件自己的那条配置不能同步：两台设备的地址、用户名、范围各不相同。 */
const OWN_ENTRY = 'settings-sync'

export function apply(ctx: Context, config: ReturnType<typeof Config>) {
  function patchAccess(): PatchAccess {
    return {
      read() {
        const entries = new Map<string, PatchConfig>()
        for (const { entry, override } of ctx.configEditor.configuration()) {
          const id = entry.options.id
          if (id === OWN_ENTRY) continue
          const value = override as PatchConfig
          if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) continue
          entries.set(id, structuredClone(value) as PatchConfig)
        }
        return entries
      },
      async write(id, next) {
        const row = ctx.configEditor.entries().find(candidate => candidate.options.id === id)
        if (row === undefined) throw new SyncError(`本机没有条目「${id}」，这条配置已跳过。`)
        await ctx.configEditor.editRow(row, () => next as Record<string, unknown>)
      },
    }
  }

  function secretsByNamespace() {
    const secrets = new Map<string, string[][]>()
    for (const form of ctx.settings.describe({ redactSecrets: true })) {
      if (form.secrets?.length) secrets.set(form.ns, form.secrets.map(secret => [...secret.path]))
    }
    return secrets
  }

  /** 清单与同步共同的裁剪：去掉 !!js 表达式和设置接口标成秘密的字段。 */
  function visibleConfig(value: PatchConfig, id: string, secrets: Map<string, string[][]>) {
    return stripPaths(stripExpressions(value), secrets.get(id) ?? [])
  }

  /** 同步时再叠上仅本机规则。 */
  function makeFilter() {
    const state = localOnlyState(config.sync.localOnly.get())
    const secrets = secretsByNamespace()
    return (value: PatchConfig, id: string) =>
      stripWhere(visibleConfig(value, id, secrets), path => !state.isLocalOnly(nodeId([id, ...path])))
  }

  /**
   * 同步范围：本机补丁里的叶子节点、当前值的一行摘要，以及匹配不到任何节点的规则。
   * 这里不按仅本机规则裁剪——被排除的行要留在树里、显示为未勾选，否则取消勾选之后就没法再勾回来。
   */
  function listEntries() {
    const secrets = secretsByNamespace()
    const entries: string[] = []
    const values: Record<string, string> = {}
    const leaves: string[][] = []
    for (const [id, value] of patchAccess().read()) {
      for (const [key, leaf] of flattenConfig(visibleConfig(value, id, secrets))) {
        const segments = [id, ...splitKey(key)]
        const node = nodeId(segments)
        entries.push(node)
        values[node] = previewValue(leaf)
        leaves.push(segments)
      }
    }
    entries.sort()
    return { entries, values, stale: staleRules(config.sync.localOnly.get(), leaves) }
  }

  const sync = createSync(patchAccess())
  const syncCredentials = createCredentialSync()
  const unload = new AbortController()
  let autoStatus: { target: string; summary: string } | undefined
  const autoTarget = () => JSON.stringify([config.sync.url.get(), config.sync.username.get(), config.sync.localOnly.get()])
  let checking = false
  const passwordRecord = (url: string, username: string) => credentialKey('dsh-settings-sync',
    `webdav-${createHash('sha256').update(JSON.stringify([url, username])).digest('hex')}`)
  function runSync(input: ManualSyncInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<ManualSyncResult>
  function runSync(input: SyncInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<{ summary: string }>
  function runSync(input: ManualSyncInput, callerSignal: AbortSignal, channel: 'web', listOnly: true): Promise<{ entries: string[] }>
  async function runSync(input: SyncInput, callerSignal: AbortSignal, channel: SyncChannel, listOnly = false) {
    const { direction, confirmation } = input
    const { url: configuredUrl, username: configuredUsername, passwordRef, passwordEnv, keyEnv, localOnly } = config.sync
    const ref = passwordRef.get().trim() || passwordEnv.get().trim() || 'DSH_SETTINGS_SYNC_PASSWORD'
    const url = snapshotUrl(configuredUrl.get())
    const username = configuredUsername.get()
    const destination = configuredUrl.get()
    const selection = JSON.stringify([localOnly.get()])
    const checkActive = () => {
      if (JSON.stringify([config.sync.localOnly.get()]) !== selection) {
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
    if (listOnly) return listEntries()
    return sync({
      direction, confirmation, url: url.href, username,
      transport: webdav(url, { username, password, signal }), key,
      access: patchAccess(), localOnly: [...localOnly.get()], filter: makeFilter(),
      signal, channel, checkActive,
    })
  }

  const tool = defineTool({
    name: 'sync_settings',
    description: 'Preview syncing this profile\'s plugin configuration patch (every entry except the ones marked local-only) or the local credentials document over WebDAV. To apply, obtain user confirmation for the current scope and pass the confirmation value. Never ask for credentials in chat.',
    parameters: {
      direction: { type: 'string', enum: ['push', 'pull'], required: true, description: 'push uploads local configuration, pull imports remote configuration.' },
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
    () => listEntries()), 'settings sync web route')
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