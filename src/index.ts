import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createHash } from 'node:crypto'
import { credentialKey, credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider, resolveSpec } from '@deepseek-ai/dsh-credentials-local'
import Schema from '@deepseek-ai/schemastery'
import { SyncError } from './error.ts'
import { createCredentialSync, credentialNames, eligibleEntries, readCredentialSource } from './credential-sync.ts'
import { localOnlyState, nodeId, staleRules } from './local-only.ts'
import { flattenConfig, previewValue, splitKey, stripExpressions, stripPaths, stripWhere } from './patch-view.ts'
import type { PatchConfig } from './patch-view.ts'
import { registerSyncRoute } from './web.ts'
import { decodeSnapshot, emptyCredentials, encryptionKey } from './snapshot.ts'
import type { SnapshotCredentials } from './snapshot.ts'
import { createSync } from './sync.ts'
import type { ManualSyncInput, ManualSyncResult, PatchAccess, SyncChannel, SyncInput } from './sync.ts'
import { snapshotUrl, syncDirectoryUrl, webdav } from './webdav.ts'
import { CREDENTIAL_ENTRY, scopeCredentialNames, stripCredentialTag } from './sync-scope.ts'

export const inject = ['settings', 'configEditor']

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
  async function listEntries(credentials: readonly string[] = []) {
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
    // 凭据和配置排在同一个范围里：名字就是网页上的 `credentials:凭据名`，值只写进不写内容。
    for (const name of credentials) {
      const node = `${CREDENTIAL_ENTRY}:${stripCredentialTag(name)}`
      entries.push(node)
      values[node] = ''
      leaves.push([CREDENTIAL_ENTRY, stripCredentialTag(name)])
    }
    entries.sort()
    return { entries, values, stale: staleRules(config.sync.localOnly.get(), leaves) }
  }

  // 配置和凭据是同一次手动同步，共用一把锁，避免两条请求同时写远端。
  const busy = { current: false }
  const sync = createSync(patchAccess(), busy)
  const syncCredentials = createCredentialSync(busy)
  const unload = new AbortController()
  let autoStatus: { target: string; summary: string } | undefined
  const autoTarget = () => JSON.stringify([config.sync.url.get(), config.sync.username.get(), config.sync.localOnly.get()])
  let checking = false
  /** 统一同步里凭据那一行的摘要，和单独同步凭据时保持同一句话。 */
  const countsText = ({ added, replaced }: { added: number; replaced: number }) =>
    `凭据：新增 ${added} 项，覆盖同名凭据 ${replaced} 项。`
  const passwordRecord = (url: string, username: string) => credentialKey('dsh-settings-sync',
    `webdav-${createHash('sha256').update(JSON.stringify([url, username])).digest('hex')}`)
  function runSync(input: ManualSyncInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<ManualSyncResult>
  function runSync(input: SyncInput, callerSignal: AbortSignal, channel: SyncChannel, listOnly: true): Promise<{ entries: string[] }>
  function runSync(input: SyncInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<{ summary: string }>
  async function runSync(input: SyncInput, callerSignal: AbortSignal, channel: SyncChannel, listOnly = false)
    : Promise<ManualSyncResult | { summary: string } | { entries: string[] }> {
    const { direction, confirmation } = input
    const { url: configuredUrl, username: configuredUsername, passwordRef, passwordEnv, keyEnv, localOnly } = config.sync
    const ref = passwordRef.get().trim() || passwordEnv.get().trim() || 'DSH_SETTINGS_SYNC_PASSWORD'
    const url = snapshotUrl(configuredUrl.get())
    // 用户填的是上级目录；快照放在插件自己那一层，第一次写入前建出来。
    const directory = syncDirectoryUrl(configuredUrl.get())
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
    // 凭据文件只在能确认是本机凭据存储时才有意义；本地那一段远端部分来自同一份加密快照。
    const provider = ctx.get('credentials')
    const credentialStore = provider instanceof LocalCredentialProvider ? resolveSpec(provider.config).filename : undefined
    const protectedRefs = [ref, passwordRef.get().trim(), passwordEnv.get().trim(), keyEnv.get(),
      'DSH_SETTINGS_SYNC_PASSWORD', 'DSH_SETTINGS_SYNC_KEY']
    /** 这会儿在同步范围里、又不属于保护名单的凭据名字；统一同步只搬这些。 */
    const scopedNames = (saved: SnapshotCredentials) => {
      const state = localOnlyState(localOnly.get())
      const entries = {
        refs: new Map(Object.entries(saved.refs)),
        records: new Map(Object.entries(saved.records)),
      } as Parameters<typeof scopeCredentialNames>[0]
      return scopeCredentialNames(entries, new Set(protectedRefs), state)
    }
    const readSource = async (direction: 'push' | 'pull', saved: SnapshotCredentials, runSignal?: AbortSignal) => {
      if (!credentialStore) throw new SyncError('凭据同步需要 DSH 的本地凭据存储。')
      const { entries } = await readCredentialSource({ direction, filename: credentialStore, saved,
        protectedRefs, signal: runSignal ?? signal })
      return credentialNames(eligibleEntries(entries, new Set(protectedRefs)))
    }
    /** 读远端快照里的凭据；远端还没有快照时就是空的一本。 */
    const remoteCredentials = async (): Promise<SnapshotCredentials> => {
      const remote = await webdav(url, { username, password, signal, directory }).read()
      return remote ? decodeSnapshot(remote.bytes, key).credentials : emptyCredentials()
    }
    if (listOnly) {
      // 同步范围列出配置和凭据两边可选项；读不到凭据时只列配置。
      const config = await listEntries()
      if (!credentialStore) return config
      try {
        const saved = await remoteCredentials()
        const listed = scopedNames(saved)
        const names = await readSource('push', saved)
        return listEntries(names.filter(name => listed.includes(name)))
      } catch (error) {
        if (!(error instanceof SyncError)) throw error
        return config
      }
    }
    // 手动同步把凭据一起带上，写进同一份加密快照；自动同步只碰配置，凭据只提示有几项有变化。
    const manual = input.direction !== 'auto'
    return sync({
      direction, confirmation, url: url.href, username,
      transport: webdav(url, { username, password, signal, directory }), key,
      access: patchAccess(), localOnly: [...localOnly.get()], filter: makeFilter(),
      signal, channel, checkActive,
      ...manual && credentialStore
        ? { credentials: async ({ direction: runDirection, signal: runSignal, dryRun }: { direction: 'push' | 'pull'; signal?: AbortSignal; dryRun: boolean }) => {
          const saved = await remoteCredentials()
          const names = await readSource(runDirection, saved)
          const inScope = names.filter(name => scopedNames(saved).includes(name))
          if (!inScope.length) return null
          const outcome = await syncCredentials({ direction: runDirection, filename: credentialStore,
            saved, selection: inScope, describe: countsText, running: busy, signal: runSignal ?? signal, dryRun })
          return { summary: outcome.summary, edited: outcome.edited, saved: outcome.saved }
        } }
        : {},
      ...manual || !credentialStore
        ? {}
        : { pendingCredentials: async () => {
          try {
            return scopedNames(await remoteCredentials()).filter(name => name !== '')
          } catch (error) {
            if (!(error instanceof SyncError)) throw error
            return []
          }
        } },
    })
  }

  ctx.inject(['webServer'], webCtx => {
    webCtx.effect(() => registerSyncRoute(webCtx.webServer, runSync, () => {
      if (!config.sync.auto.get()) return '自动同步已关闭。'
      return autoStatus?.target === autoTarget() ? autoStatus.summary : '等待第一次自动检查。'
    }, (direction, signal) => runSync({ scope: 'credentials', direction }, signal, 'web', true),
    () => runSync({ direction: 'push', scope: 'settings' }, AbortSignal.timeout(10_000), 'web', true)), 'settings sync web route')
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
    return () => {
      clearInterval(timer)
      unload.abort()
    }
  }, 'settings auto sync')
}
