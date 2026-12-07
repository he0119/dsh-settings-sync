import { createHash } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import type { Domain, DomainFacility, DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import { baselineDomainSpec, createDomainBaselineStore } from './baseline-store.ts'
import type { BaselineStore } from './baseline-store.ts'
import { backupDomainSpec, createBackupStore } from './backup-store.ts'
import type { BackupStore } from './backup-store.ts'
import { createHistoryStore, historyDomainSpec } from './history.ts'
import type { HistoryStore } from './history.ts'
import { SyncError } from './error.ts'

/** 后端可能被多个 profile 共用；用宿主给出的补丁路径区分所有本机状态，不把路径原文写入领域名。 */
export function syncDomainNames(documentPath: string) {
  if (typeof documentPath !== 'string' || !isAbsolute(documentPath)) {
    throw new SyncError('无法确定当前配置环境，不能打开同步状态存储。')
  }
  const profile = createHash('sha256').update(normalize(documentPath)).digest('hex')
  return { baseline: `settings_sync_baseline_${profile}`, backups: `settings_sync_backups_${profile}`,
    history: `settings_sync_history_${profile}` }
}

/** 每个领域只打开一次。卸载时关闭已打开的句柄及仍在打开的句柄，不直接触碰存储后端。 */
function slot<S extends DomainSpec, T>(facility: DomainFacility, spec: S, adapt: (domain: Domain<S>) => T) {
  let opened: Promise<{ domain: Domain<S>; store: T }> | undefined
  let closing: Promise<void> | undefined
  let closed = false
  async function get() {
    if (closed) throw new SyncError('同步状态存储已关闭。请重新加载插件。')
    const result = await (opened ??= facility.open(spec).then(async domain => {
      try { return { domain, store: adapt(domain) } } catch (error) { await domain.close(); throw error }
    }))
    if (closed) throw new SyncError('同步状态存储已关闭。请重新加载插件。')
    return result.store
  }
  return { get, close() {
    closed = true
    return closing ??= (async () => {
      if (!opened) return
      // 打开失败没有获得句柄，不需要再次关闭；关闭失败由宿主处理。
      const result = await opened.catch(() => undefined)
      await result?.domain.close()
    })()
  } }
}

/** 按需使用三个独立领域。历史损坏不影响配置备份和基准；关键持久状态不可用时禁止相应写入。 */
export function createSyncStorage(facility: DomainFacility, documentPath: string) {
  const names = syncDomainNames(documentPath)
  const base = slot(facility, baselineDomainSpec(names.baseline), createDomainBaselineStore)
  const backups = slot(facility, backupDomainSpec(names.backups), createBackupStore)
  const history = slot(facility, historyDomainSpec(names.history), createHistoryStore)
  const baseline: BaselineStore = {
    async read() { return (await base.get()).read() },
    async write(document) { await (await base.get()).write(document) },
  }
  async function backup<T>(run: (store: BackupStore) => Promise<T>) {
    let store: BackupStore
    try { store = await backups.get() } catch {
      throw new SyncError('无法打开本机备份存储。请检查 DSH 存储服务后重新加载插件。')
    }
    return run(store)
  }
  const backupStore: BackupStore = {
    save: (key, scope, input) => backup(store => store.save(key, scope, input)),
    list: (key, scope) => backup(store => store.list(key, scope)),
    read: (key, scope, id) => backup(store => store.read(key, scope, id)),
  }
  const historyStore: HistoryStore = {
    async device() {
      try { return await (await history.get()).device() } catch { return { warning: '无法读取本机设备标识，本轮无法记录同步历史。' } }
    },
    async read(target) {
      try { return await (await history.get()).read(target) } catch { return { records: [], warning: '无法读取本机同步历史，配置与凭据不受影响。' } }
    },
    async append(target, record) {
      try { return await (await history.get()).append(target, record) } catch { return { warning: '本机同步历史未保存，配置与凭据不受影响。' } }
    },
  }
  return { baseline, backupStore, historyStore, async close() {
    const results = await Promise.allSettled([base.close(), backups.close(), history.close()])
    if (results.some(result => result.status === 'rejected')) throw new SyncError('关闭同步状态存储失败。')
  } }
}
