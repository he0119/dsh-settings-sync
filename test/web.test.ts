import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { SyncError } from '../src/error.ts'
import { encodeSnapshot, emptyCredentials } from '../src/snapshot.ts'
import type { ManualSyncInput, SyncChannel } from '../src/sync.ts'
import { createSync } from '../src/sync.ts'
import type { SyncRoute } from '../src/web.ts'
import { registerSyncRoute } from '../src/web.ts'

test('web preview requires an authenticated route and only a fresh web confirmation can write', async t => {
  const key = Buffer.alloc(32, 7)
  let credentialPreviews = 0
  let credentialLists = 0
  let writes = 0
  const access = {
    read: () => new Map([['example', { enabled: true }]]),
    write: async () => assert.fail('push should not mutate local configuration'),
  }
  const sync = createSync(access)
  const run = async (input: ManualSyncInput, signal: AbortSignal | undefined, channel: SyncChannel) => {
    if (input.scope === 'credentials') {
      assert.deepEqual(input.selection, ['ref:EXAMPLE'])
      credentialPreviews++
      return { summary: 'credentials preview', changed: [], applied: [] }
    }
    return sync({
      ...input, signal, channel, key,
      url: 'https://example.test/snapshot.bin', access,
      transport: { read: async () => null, write: async () => { writes += 1 } },
    })
  }
  const registry: { route?: SyncRoute } = {}
  const release = registerSyncRoute({ register(value) { registry.route = value; return () => { delete registry.route } } }, run, undefined, async direction => {
    assert.equal(direction, 'pull')
    credentialLists++
    return { entries: ['ref:EXAMPLE'] }
  }, signal => {
    assert.equal(signal.aborted, false)
    return { entries: ['example:enabled'], values: { 'example:enabled': 'true' }, stale: [],
      sources: { 'example:enabled': 'local' }, missingEntries: [], remoteStatus: 'not-configured', localCredentialsAvailable: true }
  })
  const { route } = registry
  assert.ok(route)
  assert.equal(route.auth, 'required')
  const server = createServer(route.handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve, reject) => {
    release()
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}${route.path}`
  const headers = { 'content-type': 'application/json', 'x-dsh-settings-sync': '1', 'sec-fetch-site': 'same-origin' }
  const post = (body: unknown, extra: Record<string, string> = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) })

  assert.equal((await fetch(url)).status, 405)
  assert.equal((await post({ direction: 'push' }, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await post({ direction: 'push' }, { 'x-dsh-settings-sync': '0' })).status, 403)
  assert.equal((await post({ direction: 'push', confirmation: 'invalid' })).status, 400)
  assert.equal((await post({ direction: 'push', scope: 'invalid' })).status, 400)
  assert.equal((await post({ direction: 'push', scope: 'credentials' })).status, 400)
  assert.equal((await post({ direction: 'push', scope: 'credentials', selection: [] })).status, 400)
  assert.equal((await post({ direction: 'push', scope: 'credentials', selection: [0] })).status, 400)
  assert.equal((await post({ direction: 'push', selection: ['ref:EXAMPLE'] })).status, 400)
  assert.equal((await post({ direction: 'pull', scope: 'credentials', action: 'list', confirmation: '0'.repeat(64) })).status, 400)
  const list = await post({ direction: 'pull', scope: 'credentials', action: 'list' })
  assert.equal(list.status, 200)
  assert.equal(list.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await list.json(), { entries: ['ref:EXAMPLE'] })
  assert.equal(credentialLists, 1)
  const settingsList = await post({ direction: 'push', scope: 'settings', action: 'list' })
  assert.equal(settingsList.status, 200)
  assert.deepEqual(await settingsList.json(), { entries: ['example:enabled'], values: { 'example:enabled': 'true' }, stale: [],
    sources: { 'example:enabled': 'local' }, missingEntries: [], remoteStatus: 'not-configured', localCredentialsAvailable: true })
  assert.equal((await post({ direction: 'pull', scope: 'settings', action: 'list' })).status, 400)
  assert.equal((await post({ direction: 'push', scope: 'credentials', selection: ['ref:EXAMPLE'] })).status, 200)
  assert.equal(credentialPreviews, 1)
  assert.equal((await post({ direction: 'push', padding: 'x'.repeat(1024) })).status, 400)
  assert.equal((await post({ direction: 'push' }, { 'content-type': 'text/plain' })).status, 415)
  // 确认值里带着发起入口：换一个入口算出来的值，网页接口不认。
  const otherChannel = await run({ direction: 'push' }, undefined, 'auto')
  assert.equal((await post({ direction: 'push', confirmation: otherChannel.confirmation })).status, 422)
  const response = await post({ direction: 'push' })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const preview: unknown = await response.json()
  assert.ok(preview && typeof preview === 'object' && 'confirmation' in preview && 'changed' in preview)
  const { confirmation, changed } = preview
  assert.ok(typeof confirmation === 'string')
  assert.deepEqual(changed, ['example:enabled'])
  assert.equal(writes, 0)
  await assert.rejects(run({ direction: 'push', confirmation }, undefined, 'auto'), SyncError)
  const apply = await post({ direction: 'push', confirmation })
  assert.equal(apply.status, 200)
  const applied: unknown = await apply.json()
  assert.ok(applied && typeof applied === 'object' && 'applied' in applied)
  assert.deepEqual(applied.applied, ['example:enabled'])
  assert.equal(writes, 1)
})

test('网页同步接口只有确实存在改动时才发确认值', async t => {
  const key = Buffer.alloc(32, 7)
  const access = {
    read: () => new Map([['example', { enabled: true }]]),
    write: async () => assert.fail('预览不能写配置'),
  }
  const bytes = encodeSnapshot({ entries: access.read(), credentials: emptyCredentials() }, key)
  const sync = createSync(access)
  let credentialEdited = false
  let route: SyncRoute | undefined
  const release = registerSyncRoute({ register(value) { route = value; return () => {} } }, (input, signal, channel) => sync({
    ...input, signal, channel, key, url: 'https://example.test/snapshot.bin', access,
    transport: { read: async () => ({ bytes, etag: null }), write: async () => assert.fail('预览不能上传') },
    credentials: async ({ dryRun }) => {
      assert.equal(dryRun, true)
      return { summary: credentialEdited ? '凭据：新增 1 项。' : '凭据：新增 0 项。', edited: credentialEdited, saved: emptyCredentials() }
    },
  }))
  assert.ok(route)
  const server = createServer((request, response) => void route!.handler(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve, reject) => {
    release()
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  for (const direction of ['push', 'pull']) {
    const post = async () => {
      const response = await fetch(`http://127.0.0.1:${address.port}${route!.path}`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify({ direction, scope: 'settings' }) })
      assert.equal(response.status, 200)
      return response.json()
    }
    credentialEdited = false
    assert.deepEqual(await post(), { summary: '没有需要同步的内容。', changed: [], applied: [] })
    credentialEdited = true
    const preview = await post()
    assert.ok(preview && typeof preview === 'object' && 'confirmation' in preview && 'changed' in preview && 'applied' in preview)
    assert.ok(typeof preview.confirmation === 'string')
    assert.match(preview.confirmation, /^[a-f0-9]{64}$/)
    assert.deepEqual(preview.changed, ['凭据文件'])
    assert.deepEqual(preview.applied, [])
  }
})
