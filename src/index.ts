import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider, resolveSpec } from '@deepseek-ai/dsh-credentials-local'
import Schema from '@deepseek-ai/schemastery'
import { dirname, isAbsolute, join } from 'node:path'
import { createFileBaselineStore } from './baseline-store.ts'
import { createBackupStore } from './backup-store.ts'
import type { BackupInput, BackupList } from './backup-store.ts'
import { createRestore } from './restore.ts'
import { appendHistory, createHistoryStore, historyTarget, makeHistoryRecord } from './history.ts'
import type { RestoreResult } from './restore.ts'
import { MissingEntryError, SyncError } from './error.ts'
import { createCredentialSync, credentialNames, readCredentialSource } from './credential-sync.ts'
import { isPrefix, localOnlyState, nodeId, parseRule } from './local-only.ts'
import { deepEqual, stripExpressions, stripPaths, stripWhere } from './patch-view.ts'
import type { PatchConfig } from './patch-view.ts'
import { registerSyncRoute } from './web.ts'
import type { ResolveRequest, RestoreRequest, HistoryList } from './web.ts'
import type { ConflictDifference } from './conflict-plan.ts'
import { decodeSnapshot, emptyCredentials, encodeSnapshot, encryptionKey } from './snapshot.ts'
import type { SnapshotCredentials } from './snapshot.ts'
import { createSync } from './sync.ts'
import type { ManualSyncInput, ManualSyncResult, PatchAccess, ResolveSyncInput, SyncChannel, SyncInput } from './sync.ts'
import { snapshotUrl, syncDirectoryUrl, webdav } from './webdav.ts'
import { credentialInScope, scopeCredentialNames } from './sync-scope.ts'
import { buildScopeList } from './scope-list.ts'
import type { RemoteScope, ScopeListResult } from './scope-list.ts'

export const inject = ['settings', 'configEditor']

type ProfileRow = ReturnType<Context['configEditor']['entries']>[number]
type RestoreInput = { direction: 'restore'; confirmation?: string; action?: 'list'; backupId?: string }
type HistoryInput = { direction: 'history'; confirmation?: undefined }

export const Config = Schema.object({
  sync: Schema.object({
    url: Schema.string().default('').description('HTTPS URL of the WebDAV directory or sync file').volatile(),
    auto: Schema.boolean().default(false).description('Automatically sync changes while DSH is running').volatile(),
    username: Schema.string().default('').description('WebDAV username, if required').volatile(),
    passwordRef: Schema.string().default('').description('WebDAV password credential reference').volatile(),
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
          // 空配置也代表本机有这个条目，删除最后一个键时才能区分「没有配置」和「没有安装」。
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue
          entries.set(id, structuredClone(value) as PatchConfig)
        }
        return entries
      },
      async write(id, next, expected) {
        const row = ctx.configEditor.entries().find(candidate => candidate.options.id === id)
        if (row === undefined || expected === undefined) throw new MissingEntryError(`本机没有条目「${id}」，这条配置已跳过。`)
        await ctx.configEditor.editRow(row, (_current, inherited) => {
          // 在宿主的 profile 写锁内核对实际补丁，而不是会包含继承值的生效配置。
          if (!deepEqual(patchAccess().read().get(id), expected)) throw new SyncError('本机配置已变化。请重新预览。')
          // 宿主会删除与继承值相同的配置补丁；不能把这种非空补丁当成已写入。
          if (Object.keys(next).length && deepEqual(next, inherited as PatchConfig)) {
            throw new SyncError('这份配置与本机继承值相同，DSH 无法保留显式补丁。请调整继承配置后重试。')
          }
          return next as Record<string, unknown>
        })
        if (!deepEqual(patchAccess().read().get(id), next)) {
          throw new SyncError('写入后本机补丁与预览不一致。请检查实际配置，重新预览。')
        }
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

  function secretIdentity(secrets: Map<string, string[][]>) {
    return [...secrets].map(([id, paths]) => [id, paths.map(path => JSON.stringify(path)).sort()]).sort(([left], [right]) =>
      String(left).localeCompare(String(right)))
  }

  /** 清单与同步共同的裁剪：去掉 !!js 表达式和设置接口标成秘密的字段。 */
  function visibleConfig(value: PatchConfig, id: string, secrets: Map<string, string[][]>) {
    if (id === OWN_ENTRY) return {}
    return stripPaths(stripExpressions(value), secrets.get(id) ?? [])
  }

  /** 同步时再叠上仅本机规则。 */
  function makeFilter(secrets = secretsByNamespace()) {
    const state = localOnlyState(config.sync.localOnly.get())
    return (value: PatchConfig, id: string) =>
      stripWhere(visibleConfig(value, id, secrets), path => !state.isLocalOnly(nodeId([id, ...path])))
  }

  function makeProtection(secrets: Map<string, string[][]>, rules: readonly string[]) {
    const state = localOnlyState(rules)
    const parsed = rules.map(parseRule).filter(rule => rule !== undefined)
    return (id: string, path: readonly string[]) => id === OWN_ENTRY ||
      state.isLocalOnly(nodeId([id, ...path])) ||
      parsed.some(rule => !rule.include && isPrefix([id, ...path], rule.segments)) ||
      (secrets.get(id) ?? []).some(secret => isPrefix(secret, path) || isPrefix(path, secret))
  }

  // 整轮手动同步由外层配置同步锁保护；凭据在锁内运行，不能再次获取同一把锁。
  const busy = { current: false }
  const documentPath = ctx.configEditor.documentPath
  const stateRoot = typeof documentPath === 'string' && isAbsolute(documentPath)
    ? join(dirname(documentPath), '.settings-sync-state') : undefined
  const sync = createSync(patchAccess(), busy, stateRoot === undefined ? undefined : createFileBaselineStore(join(stateRoot, 'baseline')))
  const backupStore = stateRoot === undefined ? undefined : createBackupStore(join(stateRoot, 'backups'))
  const historyStore = stateRoot === undefined ? undefined : createHistoryStore(join(stateRoot, 'history'))
  const restore = createRestore(busy)
  const syncCredentials = createCredentialSync()
  const unload = new AbortController()
  let autoStatus: { target: string; summary: string } | undefined
  const autoTarget = () => JSON.stringify([config.sync.url.get(), config.sync.username.get(), config.sync.localOnly.get()])
  let checking = false
  /** 统一同步里凭据那一行的摘要，和单独同步凭据时保持同一句话。 */
  const countsText = ({ added, replaced }: { added: number; replaced: number }) =>
    `凭据：新增 ${added} 项，覆盖同名凭据 ${replaced} 项。`
  function runSync(input: ManualSyncInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<ManualSyncResult>
  function runSync(input: ResolveSyncInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<ManualSyncResult | { differences: ConflictDifference[] }>
  function runSync(input: RestoreInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<RestoreResult | BackupList>
  function runSync(input: HistoryInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<HistoryList>
  function runSync(input: SyncInput, callerSignal: AbortSignal, channel: SyncChannel, listOnly: true): Promise<ScopeListResult>
  function runSync(input: SyncInput, callerSignal: AbortSignal, channel: SyncChannel): Promise<{ summary: string }>
  async function runSync(input: SyncInput | RestoreInput | HistoryInput, callerSignal: AbortSignal, channel: SyncChannel, listOnly = false)
    : Promise<ManualSyncResult | { summary: string } | ScopeListResult | { differences: ConflictDifference[] } | RestoreResult | BackupList | HistoryList> {
    const { direction, confirmation } = input
    const { url: configuredUrl, username: configuredUsername, passwordRef, keyEnv, localOnly } = config.sync
    const ref = passwordRef.get().trim() || 'DSH_SETTINGS_SYNC_PASSWORD'
    const configuredKeyRef = keyEnv.get()
    const username = configuredUsername.get()
    const signal = AbortSignal.any([callerSignal, unload.signal, AbortSignal.timeout(listOnly ? 5_000 : 30_000)])
    // 凭据文件只在能确认是本机凭据存储时才有意义；本地那一段远端部分来自同一份加密快照。
    const provider = ctx.get('credentials')
    const credentialStore = provider instanceof LocalCredentialProvider ? resolveSpec(provider.config).filename : undefined
    const readSource = async (direction: 'push' | 'pull', saved: SnapshotCredentials, runSignal?: AbortSignal) => {
      if (!credentialStore) throw new SyncError('凭据同步需要 DSH 的本地凭据存储。')
      const { entries } = await readCredentialSource({ direction, filename: credentialStore, saved,
        signal: runSignal ?? signal })
      return credentialNames(entries)
    }
    const destination = configuredUrl.get()
    const selection = JSON.stringify([localOnly.get()])
    const secrets = secretsByNamespace()
    const baselineFilterIdentity = secretIdentity(secrets)
    const checkActive = () => {
      if (JSON.stringify([config.sync.localOnly.get()]) !== selection) {
        throw new SyncError('同步范围已变化。请重新预览。')
      }
      if (JSON.stringify(secretIdentity(secretsByNamespace())) !== JSON.stringify(baselineFilterIdentity)) {
        throw new SyncError('受保护的配置范围已变化。请重新预览。')
      }
      if ((direction === 'auto' && !config.sync.auto.get()) || configuredUrl.get() !== destination ||
          configuredUsername.get() !== username || keyEnv.get() !== configuredKeyRef ||
          (passwordRef.get().trim() || 'DSH_SETTINGS_SYNC_PASSWORD') !== ref) {
        throw new SyncError('同步设置已更改，请重新预览。')
      }
    }
    const credentials = async () => {
      try {
        let password: string | undefined
        if (username) {
          password = await resolveCredentialRef(ctx, credentialRef(ref))
        }
        const secret = await resolveCredentialRef(ctx, credentialRef(configuredKeyRef))
        return { password, secret }
      } catch {
        throw new SyncError('读取同步凭据失败。请检查 passwordRef、keyEnv 及 DSH 凭据设置。')
      }
    }
    async function connection() {
      const url = snapshotUrl(destination)
      // 用户填的是上级目录；快照放在插件自己那一层，第一次写入前建出来。
      const directory = syncDirectoryUrl(destination)
      if (username && /[:\x00-\x1f\x7f]/.test(username)) throw new SyncError('WebDAV 用户名不能含冒号或控制字符。')
      const { password, secret } = await credentials()
      if (username && !password) throw new SyncError('WebDAV 密码未配置。请在插件的同步配置面板保存密码。')
      const key = encryptionKey(secret)
      signal.throwIfAborted()
      return { url, directory, password, key }
    }
    // 只读取已保存地址的远端快照；未配置或读取失败仍返回本机清单，不改动任何一端。
    if (listOnly) {
      const local = patchAccess().read()
      const installed = new Set(ctx.configEditor.entries().map(row => row.options.id))
      const secrets = secretsByNamespace()
      const rules = [...localOnly.get()]
      let localNames: string[] | undefined
      if (credentialStore) {
        try { localNames = await readSource('push', emptyCredentials()) } catch (error) {
          if (!(error instanceof SyncError)) throw error
        }
      }
      let remote: RemoteScope = { status: 'not-configured' }
      if (destination) {
        try {
          const { url, directory, password, key } = await connection()
          const snapshot = await webdav(url, { username, password, signal, directory }).read()
          signal.throwIfAborted()
          remote = { status: 'ready', contents: snapshot ? decodeSnapshot(snapshot.bytes, key) :
            { entries: new Map(), credentials: emptyCredentials() } }
        } catch (error) {
          remote = { status: 'unavailable', error: error instanceof SyncError ? error.message : '无法读取远端同步清单。' }
        }
      }
      return buildScopeList(local, localNames, remote, installed, rules, (value, id) => visibleConfig(value, id, secrets))
    }
    const { url, directory, password, key } = await connection()
    const transport = webdav(url, { username, password, signal, directory })
    const backupScope = JSON.stringify([url.href, username])
    const saveBackup = backupStore ? async (input: BackupInput) => { await backupStore.save(key, backupScope, input) } : undefined
    const historyScope = historyTarget(url.href, username, key)
    if (direction === 'history') {
      const local = await historyStore?.read(historyScope)
      try {
        const snapshot = await transport.read()
        const contents = snapshot ? decodeSnapshot(snapshot.bytes, key) : undefined
        return { local: local?.records ?? [], remote: contents?.history ?? [],
          warning: [local?.warning, contents?.historyWarning].filter(Boolean).join('\n') || undefined }
      } catch {
        return { local: local?.records ?? [], remote: [], warning: [local?.warning, '无法读取远端同步历史，请检查连接和密钥。'].filter(Boolean).join('\n') }
      }
    }
    if (direction === 'restore') {
      if (!backupStore) throw new SyncError('本机备份存储不可用。')
      if (input.action === 'list') return backupStore.list(key, backupScope)
      if (!input.backupId) throw new SyncError('请选择要恢复的备份。')
      const state = localOnlyState(localOnly.get())
      const identity = confirmation ? await historyStore?.device() : undefined
      const warnings = new Set<string>()
      const warn = (text: string | undefined) => { if (text) warnings.add(text) }
      warn(identity?.warning)
      const result = await restore({ backupId: input.backupId, confirmation, key, scope: backupScope, store: backupStore,
        access: patchAccess(), transport, filter: makeFilter(secrets), isProtected: makeProtection(secrets, localOnly.get()),
        credentialInScope: name => credentialInScope(state, name), credentialFilename: credentialStore,
        signal, checkActive, beforeWrite: sync.invalidateBaseline,
        decorateRemote: ({ before, after, changes, credentialCount }) => {
          warn(before.historyWarning)
          const remoteHistory = identity?.device ? appendHistory(before.history ?? [], makeHistoryRecord(identity.device, {
            direction: 'restore', result: 'success', channel, changes, attemptedChanges: changes.length,
            restoredCredentials: credentialCount || undefined,
          })) : before.history
          return encodeSnapshot({ entries: after.entries, credentials: after.credentials, history: remoteHistory }, key, warn)
        },
        onRestored: async (outcome, changes) => {
          if (!identity?.device || !historyStore || (!outcome.changed.length && !outcome.failed)) return
          const restoredCredentials = outcome.appliedCount - changes.length
          const record = makeHistoryRecord(identity.device, { direction: 'restore', channel,
            result: outcome.failed ? outcome.appliedCount ? 'partial' : 'failed' : 'success',
            changes, attemptedChanges: outcome.changed.filter(name => name !== '凭据文件').length,
            restoredCredentials: restoredCredentials || undefined })
          warn((await historyStore.append(historyScope, record)).warning)
        } })
      return warnings.size ? { ...result, summary: [result.summary, ...warnings].join('\n') } : result
    }
    if (direction === 'resolve') {
      return sync({ ...input, direction, url: url.href, username, transport,
        key, access: patchAccess(), localOnly: [...localOnly.get()], filter: makeFilter(secrets), baselineFilterIdentity,
        isProtected: makeProtection(secrets, localOnly.get()), retainRemote: (value, id) => visibleConfig(value, id, secrets),
        signal, channel, checkActive, backup: saveBackup, history: historyStore })
    }
    /** 这会儿在同步范围里的凭据名字；统一同步只搬这些。 */
    const scopedNames = (saved: SnapshotCredentials) => {
      const state = localOnlyState(localOnly.get())
      const entries = {
        refs: new Map(Object.entries(saved.refs)),
        records: new Map(Object.entries(saved.records)),
      } as Parameters<typeof scopeCredentialNames>[0]
      return scopeCredentialNames(entries, state)
    }
    /** 读远端快照里的凭据；远端还没有快照时就是空的一本。 */
    const remoteCredentials = async (): Promise<SnapshotCredentials> => {
      const remote = await webdav(url, { username, password, signal, directory }).read()
      return remote ? decodeSnapshot(remote.bytes, key).credentials : emptyCredentials()
    }
    // 手动同步把凭据一起带上，写进同一份加密快照；自动同步只碰配置，凭据只提示有几项有变化。
    const manual = input.direction !== 'auto'
    return sync({
      direction, confirmation, url: url.href, username,
      transport, key,
      access: patchAccess(), localOnly: [...localOnly.get()], filter: makeFilter(secrets), baselineFilterIdentity,
      retainRemote: (value, id) => visibleConfig(value, id, secrets),
      signal, channel, checkActive, backup: saveBackup, history: historyStore,
      ...manual && credentialStore
        ? { credentials: async ({ direction: runDirection, signal: runSignal, dryRun, saved, expectedRevision }) => {
          const names = await readSource(runDirection, saved)
          const state = localOnlyState(localOnly.get())
          const inScope = names.filter(name => credentialInScope(state, name))
          if (!inScope.length) {
            if (expectedRevision !== undefined) throw new SyncError('本机凭据或同步范围已变化。请重新预览。')
            return null
          }
          const outcome = await syncCredentials({ direction: runDirection, filename: credentialStore,
            saved, selection: inScope, describe: countsText, signal: runSignal ?? signal, dryRun, expectedRevision,
            beforeWrite: saveBackup && (async change => {
              checkActive()
              await saveBackup({ direction: 'pull', target: 'local-credentials', ...change })
              checkActive()
            }) })
          return { summary: outcome.summary, edited: outcome.edited, saved: outcome.saved, revision: outcome.revision, counts: outcome.counts }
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
     signal => runSync({ direction: 'push', scope: 'settings' }, signal, 'web', true),
      (input: ResolveRequest, signal) => runSync({ direction: 'resolve', ...input }, signal, 'web'),
       (input: RestoreRequest, signal) => runSync({ direction: 'restore', ...input }, signal, 'web'),
       signal => runSync({ direction: 'history' }, signal, 'web')), 'settings sync web route')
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
