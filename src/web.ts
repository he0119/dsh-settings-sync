import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ManualSyncInput, ManualSyncResult } from './sync.ts'
import { SyncError } from './error.ts'
import { MAX_CREDENTIAL_SELECTION } from './credential-sync.ts'
import type { ScopeListResult } from './scope-list.ts'
import { isConflictChoice } from './conflict-plan.ts'
import type { ConflictChoice, ConflictDifference } from './conflict-plan.ts'
import type { BackupList } from './backup-store.ts'
import type { RestoreResult } from './restore.ts'
import type { HistoryRecord } from './history.ts'

const PATH = '/api/dsh-settings-sync/run'
const MAX_BODY_BYTES = 1024
const MAX_CREDENTIAL_BODY_BYTES = 256 * 1024

function json(res: ServerResponse, status: number,
  body: ManualSyncResult | { summary: string } | { error: string } | ScopeListResult | { entries: string[] } | { differences: ConflictDifference[] } | BackupList | RestoreResult | HistoryList) {
  if (res.destroyed) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<{ input: unknown; size: number }> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_CREDENTIAL_BODY_BYTES) return { input: undefined, size }
    chunks.push(chunk)
  }
  try {
    return { input: JSON.parse(Buffer.concat(chunks).toString()) as unknown, size }
  } catch {
    return { input: undefined, size }
  }
}

export interface SyncRoute {
  kind: 'exact'
  path: string
  auth: 'required'
  handler(req: IncomingMessage, res: ServerResponse): Promise<void>
}

export type RunWebSync = (input: ManualSyncInput, signal: AbortSignal, channel: 'web') => Promise<ManualSyncResult>
type ListCredentials = (direction: ManualSyncInput['direction'], signal: AbortSignal) => Promise<{ entries: string[] }>
type ListSettings = (signal: AbortSignal) => Promise<ScopeListResult> | ScopeListResult
export type ResolveRequest = { action: 'list' } | { choices: ConflictChoice[]; confirmation?: string }
export type RunResolve = (input: ResolveRequest, signal: AbortSignal) => Promise<ManualSyncResult | { differences: ConflictDifference[] }>
export type RestoreRequest = { action: 'list' } | { backupId: string; confirmation?: string }
export type RunRestore = (input: RestoreRequest, signal: AbortSignal) => Promise<BackupList | RestoreResult>
export interface HistoryList { local: HistoryRecord[]; remote: HistoryRecord[]; warning?: string }
type ListHistory = (signal: AbortSignal) => Promise<HistoryList>

export function registerSyncRoute(webServer: { register(route: SyncRoute): () => void },
  runSync: RunWebSync, autoStatus?: () => string, listCredentials?: ListCredentials,
  listSettings?: ListSettings, runResolve?: RunResolve, runRestore?: RunRestore, listHistory?: ListHistory) {
  return webServer.register({
    kind: 'exact', path: PATH, auth: 'required',
    async handler(req, res) {
      const readStatus = req.method === 'GET' && autoStatus !== undefined
      if (req.method !== 'POST' && !readStatus) {
        res.setHeader('allow', autoStatus ? 'GET, POST' : 'POST')
        return json(res, 405, { error: '请求方式无效。' })
      }
      const site = req.headers['sec-fetch-site']
      if ((site && site !== 'same-origin') || req.headers['x-dsh-settings-sync'] !== '1') {
        return json(res, 403, { error: '请从 DSH 插件详情页发起同步。' })
      }
      if (readStatus) return json(res, 200, { summary: autoStatus() })
      if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        return json(res, 415, { error: '同步请求需要使用 JSON。' })
      }
      const cancellation = new AbortController()
      res.once('close', () => cancellation.abort())
      try {
        const { input, size } = await readJson(req)
        const direction = input && typeof input === 'object' && 'direction' in input ? input.direction : undefined
        const confirmation = input && typeof input === 'object' && 'confirmation' in input ? input.confirmation : undefined
        const scope = input && typeof input === 'object' && 'scope' in input ? input.scope : undefined
        const action = input && typeof input === 'object' && 'action' in input ? input.action : undefined
        const selection = input && typeof input === 'object' && 'selection' in input ? input.selection : undefined
        if (direction === 'history' && listHistory) {
          if (size > MAX_BODY_BYTES || action !== 'list' || confirmation !== undefined || scope !== undefined || selection !== undefined) {
            return json(res, 400, { error: '历史请求格式无效。' })
          }
          return json(res, 200, await listHistory(cancellation.signal))
        }
        if (direction === 'restore' && runRestore) {
          const backupId = input && typeof input === 'object' && 'backupId' in input ? input.backupId : undefined
          if (size > MAX_BODY_BYTES || scope !== undefined || selection !== undefined || (confirmation !== undefined &&
              (typeof confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(confirmation)))) {
            return json(res, 400, { error: '恢复请求格式无效。' })
          }
          if (action === 'list' && backupId === undefined && confirmation === undefined) {
            return json(res, 200, await runRestore({ action: 'list' }, cancellation.signal))
          }
          if (action !== undefined || typeof backupId !== 'string' || !/^[a-f0-9]{32}$/.test(backupId)) {
            return json(res, 400, { error: '恢复请求格式无效。' })
          }
          return json(res, 200, await runRestore({ backupId, confirmation }, cancellation.signal))
        }
        if (direction === 'resolve' && runResolve) {
          const choices = input && typeof input === 'object' && 'choices' in input ? input.choices : undefined
          if (scope !== undefined || selection !== undefined || (confirmation !== undefined &&
              (typeof confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(confirmation)))) {
            return json(res, 400, { error: '逐项同步请求格式无效。' })
          }
          if (action === 'list' && choices === undefined && confirmation === undefined && size <= MAX_BODY_BYTES) {
            return json(res, 200, await runResolve({ action: 'list' }, cancellation.signal))
          }
          if (action !== undefined || !Array.isArray(choices) || !choices.length || !choices.every(isConflictChoice)) {
            return json(res, 400, { error: '逐项同步请求格式无效。' })
          }
          return json(res, 200, await runResolve({ choices, confirmation }, cancellation.signal))
        }
        if ((direction !== 'push' && direction !== 'pull') ||
            (scope !== undefined && scope !== 'settings' && scope !== 'credentials') ||
            (action !== undefined && action !== 'list') ||
            (action === 'list' && (confirmation !== undefined || selection !== undefined ||
              (scope === 'credentials' ? !listCredentials : scope !== 'settings' || !listSettings || direction !== 'push'))) ||
            (action === undefined && scope === 'credentials' && (!Array.isArray(selection) || selection.length < 1 ||
              selection.length > MAX_CREDENTIAL_SELECTION || !selection.every((item: unknown) => typeof item === 'string'))) ||
            (scope !== 'credentials' && selection !== undefined) ||
            (scope !== 'credentials' && size > MAX_BODY_BYTES) ||
            (confirmation !== undefined && (typeof confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(confirmation)))) {
          return json(res, 400, { error: '同步请求格式无效。' })
        }
        if (action === 'list' && scope === 'settings' && listSettings) return json(res, 200, await listSettings(cancellation.signal))
        if (action === 'list' && listCredentials) {
          return json(res, 200, await listCredentials(direction, cancellation.signal))
        }
        const result = await runSync({ direction, confirmation, scope, selection: Array.isArray(selection) ? selection : undefined }, cancellation.signal, 'web')
        return json(res, 200, result)
      } catch (error) {
        if (!cancellation.signal.aborted) {
          const message = error instanceof SyncError ? error.message : '同步请求未能完成。请检查设置后重新预览。'
          return json(res, error instanceof SyncError ? 422 : 500, { error: message })
        }
      }
    },
  })
}
