import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { BackendRegistry } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'

/** 真实官方存储后端；关闭后从相同目录重新打开，模拟重启。 */
export async function openTestStorage(t: TestContext, options: { backend?: 'json' | 'sqlite'; root?: string } = {}) {
  const root = options.root ?? await mkdtemp(join(await realpath(tmpdir()), 'dsh-sync-domain-test-'))
  const kind = options.backend ?? 'json'
  const backend = kind === 'json' ? new JsonStorageBackend(join(root, 'json')) :
    new SqliteStorageBackend({ path: join(root, 'state.sqlite'), journalMode: 'wal' })
  const ctx = new Context()
  ctx.provide('storage')
  const registry = new BackendRegistry()
  const unregister = registry.register(kind, backend)
  ctx.set('storage', { backend: registry })
  const facility = new DomainFacility(ctx, { backend: kind })
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    try { await facility.closeAll() } finally { unregister(); await backend.close() }
  })()
  t.after(async () => {
    await close()
    if (options.root === undefined) await rm(root, { recursive: true, force: true })
  })
  return { root, facility, close }
}
