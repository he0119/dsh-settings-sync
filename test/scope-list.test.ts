/**
 * 网页端的「同步范围」合并本机与远端清单，远端不可用时仍返回本机条目。
 *
 * 这条用例把插件装进一个假的宿主容器，模拟一台还没填 WebDAV 地址、也没配同步密钥的机器。
 * 列范围要能返回条目；真正预览时才要求先有地址。旧实现把地址算在列范围之前，页面只能显示
 * 「无法读取本机配置。」，看不出真正该做什么。
 *
 * @module dsh-settings-sync/test/scope-list
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import type { SyncRoute } from '../src/web.ts'
import * as plugin from '../src/index.ts'
import { decodeSnapshot, encodeSnapshot, emptyCredentials } from '../src/snapshot.ts'
import { buildScopeList } from '../src/scope-list.ts'
import type { ScopeListResult } from '../src/scope-list.ts'
import type { PatchConfig } from '../src/patch-view.ts'
import { openTestStorage } from './storage-fixture.ts'
import { syncDomainNames } from '../src/storage.ts'

const key = Buffer.alloc(32, 7)
const remoteUrl = 'https://dav.example.test/dsh/'
const listRequest = { direction: 'push', scope: 'settings', action: 'list' }

interface Reply {
  status: number
  body: unknown
}

interface Harness {
  post(body: unknown): Promise<Reply>
  dispose(): Promise<void>
}

/** 假宿主：配置编辑器为测试替身，插件状态用真正的 DSH 领域服务。 */
async function harness(t: TestContext, sync: { url?: string; localOnly?: string[] } = {}, filename?: string,
  configs?: Map<string, PatchConfig>, documentPath?: string, inherited?: Map<string, PatchConfig>): Promise<Harness> {
  const ctx = new Context()
  const storage = await openTestStorage(t)
  const patchPath = documentPath ?? join(storage.root, 'cordis.patch.yml')
  for (const name of ['settings', 'configEditor', 'webServer', 'credentials', 'storageDomain']) ctx.provide(name)
  ctx.set('storageDomain', storage.facility)
  const credentialProvider = { resolve: async () => ({ value: key.toString('hex'), source: 'test' }) }
  // 只模拟提供者的身份和连接密钥解析；同步读写仍走真实的临时凭据文件。
  ctx.set('credentials', filename ? Object.assign(Object.create(LocalCredentialProvider.prototype),
    credentialProvider, { config: { path: filename } }) : credentialProvider)
  ctx.set('settings', { describe: () => [{ ns: 'demo', secrets: [{ path: ['secret'] }] }] })
  ctx.set('configEditor', {
    documentPath: patchPath,
    configuration: () => configs ? [...configs].map(([id, override]) => ({ entry: { options: { id } }, override })) :
      [{ entry: { options: { id: 'demo' } }, override: { enabled: true, name: 'demo-name',
      secret: 'local-secret', computed: { __jsExpr: 'local-expression' } } }],
    entries: () => (configs ? [...configs.keys()] : ['demo', 'empty-plugin']).map(id => ({ options: { id } })),
    editRow: async (row: { options: { id: string } }, change: (current: PatchConfig, inherited: PatchConfig) => PatchConfig) => {
      assert.ok(configs, '列范围不能写本机')
      const id = row.options.id
      configs.set(id, change(configs.get(id) ?? {}, inherited?.get(id) ?? {}))
    },
  })
  let route: SyncRoute | undefined
  ctx.set("webServer", {
    register(value: SyncRoute) {
      route = value
      return () => { route = undefined }
    },
  })
  const fiber = ctx.plugin(plugin, { sync })
  for (let attempt = 0; attempt < 100 && route === undefined; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(route, '插件没有注册网页接口')

  const handler = (route as SyncRoute).handler
  const server = createServer((request, response) => void handler(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}${(route as SyncRoute).path}`
  let disposed = false

  return {
    async post(body) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    },
    async dispose() {
      if (disposed) return
      disposed = true
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
      await fiber.dispose()
      for (const name of Object.values(syncDomainNames(patchPath))) assert.equal(storage.facility.get(name), undefined)
    },
  }
}

test('没有地址和密钥也能列出同步范围', async t => {
  const host = await harness(t)
  t.after(() => host.dispose())
  const reply = await host.post({ direction: 'push', scope: 'settings', action: 'list' })
  assert.equal(reply.status, 200)
  assert.deepEqual((reply.body as { entries: string[] }).entries, ['demo:enabled', 'demo:name'])
  assert.equal((reply.body as ScopeListResult).remoteStatus, 'not-configured')
})

test('预览上传仍然要求先保存 WebDAV 地址', async t => {
  const host = await harness(t)
  t.after(() => host.dispose())
  const reply = await host.post({ direction: 'push', scope: 'settings' })
  assert.equal(reply.status, 422)
  assert.equal((reply.body as { error: string }).error, '请在插件的「同步配置」面板填写并保存 WebDAV 地址。')
})

test('读取远端快照时合并两端键、保留规则并隐藏秘密值，不写任何一端', async t => {
  const bytes = encodeSnapshot({ entries: new Map<string, PatchConfig>([
    ['demo', { enabled: false, remoteOnly: 'remote-text-value', secret: 'remote-secret' }],
    ['empty-plugin', { foo: true }], ['missing-plugin', { foo: 1 }],
    ['settings-sync', { url: 'remote-sync-address' }],
  ]), credentials: { refs: { REMOTE_REF: 'remote-credential-secret' }, records: {} } }, key)
  const fetcher = globalThis.fetch
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options?: RequestInit) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetcher(url, options)
    assert.equal(String(url), `${remoteUrl}dsh-settings-sync/dsh-settings.bin`)
    assert.equal(options?.method, 'GET')
    calls++
    return new Response(bytes, { status: 200 })
  })
  const host = await harness(t, { url: remoteUrl, localOnly: ['demo:remoteOnly', 'missing-plugin', 'removed'] })
  t.after(() => host.dispose())
  const reply = await host.post(listRequest)
  assert.equal(reply.status, 200)
  const result = reply.body as ScopeListResult
  assert.deepEqual(result.entries, ['credentials:REMOTE_REF', 'demo:enabled', 'demo:name', 'demo:remoteOnly',
    'empty-plugin:foo', 'missing-plugin:foo'])
  assert.deepEqual(result.sources, { 'credentials:REMOTE_REF': 'remote', 'demo:enabled': 'both', 'demo:name': 'local',
    'demo:remoteOnly': 'remote', 'empty-plugin:foo': 'remote', 'missing-plugin:foo': 'remote' })
  assert.deepEqual(result.missingEntries, ['missing-plugin:foo'])
  assert.deepEqual(result.values, { 'demo:enabled': 'true', 'demo:name': 'demo-name' })
  assert.deepEqual(result.stale, ['removed'])
  assert.equal(result.remoteStatus, 'ready')
  assert.equal(calls, 1)
  assert.doesNotMatch(JSON.stringify(reply.body), /remote-text-value|remote-secret|remote-credential-secret|local-secret|local-expression/)
})

test('WebDAV 读取失败或解密失败仍返回本机清单并说明原因，无快照则确认远端为空', async t => {
  const fetcher = globalThis.fetch
  let response = () => new Response(null, { status: 503 })
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options?: RequestInit) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetcher(url, options)
    assert.equal(options?.method, 'GET')
    return response()
  })
  const host = await harness(t, { url: remoteUrl, localOnly: ['demo:remoteOnly'] })
  t.after(() => host.dispose())
  for (const status of [503, 200, 404]) {
    response = () => new Response(status === 200 ? 'invalid snapshot' : null, { status })
    const reply = await host.post(listRequest)
    assert.equal(reply.status, 200)
    const result = reply.body as ScopeListResult
    assert.deepEqual(result.entries, ['demo:enabled', 'demo:name'])
    assert.deepEqual(result.stale, ['demo:remoteOnly'])
    assert.equal(result.remoteStatus, status === 404 ? 'ready' : 'unavailable')
    if (status !== 404) assert.ok(result.remoteError)
    else assert.equal(result.remoteError, undefined)
  }
})

test('两端凭据同名合并，独有凭据仍可选择，响应只带名称', () => {
  const result = buildScopeList(new Map(), ['ref:LOCAL', 'ref:BOTH'], { status: 'ready', contents: { entries: new Map(),
    credentials: { ...emptyCredentials(), refs: { BOTH: 'secret-one', REMOTE: 'secret-two' } } } },
  new Set(), ['credentials:REMOTE'], value => value)
  assert.deepEqual(result.entries, ['credentials:BOTH', 'credentials:LOCAL', 'credentials:REMOTE'])
  assert.deepEqual(result.sources, { 'credentials:BOTH': 'both', 'credentials:LOCAL': 'local', 'credentials:REMOTE': 'remote' })
  assert.deepEqual(result.stale, [])
  assert.deepEqual(result.values, {})
  assert.equal(result.localCredentialsAvailable, true)
  assert.doesNotMatch(JSON.stringify(result), /secret-one|secret-two/)
})

test('本机独有凭据按同步范围上传，排除项留在本机', async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-scope-credential-upload-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const filename = join(directory, 'credentials.yaml')
  const local = 'version: 1\nrefs: {LOCAL_REF: fake-local, EXCLUDED: fake-excluded}\n'
  await writeFile(filename, local, { mode: 0o600 })
  let bytes: Buffer | undefined
  let writes = 0
  const fetcher = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options?: RequestInit) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetcher(url, options)
    if (options?.method === 'GET') return bytes ? new Response(new Uint8Array(bytes), { status: 200, headers: { etag: '"v1"' } }) : new Response(null, { status: 404 })
    assert.equal(options?.method, 'PUT')
    bytes = Buffer.from(options!.body as Uint8Array)
    writes++
    return new Response(null, { status: 201 })
  })
  const host = await harness(t, { url: remoteUrl, localOnly: ['credentials:EXCLUDED'] }, filename)
  t.after(() => host.dispose())
  const list = (await host.post(listRequest)).body as ScopeListResult
  assert.equal(list.localCredentialsAvailable, true)
  assert.equal(list.sources['credentials:LOCAL_REF'], 'local')
  const request = { direction: 'push', scope: 'settings' }
  const preview = await host.post(request)
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  const result = preview.body as { summary: string; confirmation: string }
  assert.match(result.summary, /凭据：新增 1 项/); assert.equal(writes, 0)
  assert.doesNotMatch(JSON.stringify(preview.body), /fake-local|fake-excluded/)
  assert.equal((await host.post({ ...request, confirmation: result.confirmation })).status, 200)
  assert.equal(writes, 1)
  assert.deepEqual(decodeSnapshot(bytes!, key).credentials.refs, { LOCAL_REF: 'fake-local' })
  assert.equal(await readFile(filename, 'utf8'), local)
})

test('宿主经网页预览和确认传播最后一个 provider 的删除', async t => {
  const provider = { models: [{ id: 'old-model' }], baseUrl: 'https://old.example.test' }
  const original = { providers: { old: provider } }
  const source = new Map<string, PatchConfig>([['demo', {}]])
  const target = new Map<string, PatchConfig>([['demo', { ...original, machine: 'local-only', secret: 'local-secret',
    computed: { __jsExpr: 'local-expression' } }]])
  const before = structuredClone(target.get('demo'))
  let bytes = encodeSnapshot({ entries: new Map([['demo', original]]), credentials: emptyCredentials() }, key)
  let writes = 0
  const fetcher = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options?: RequestInit) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetcher(url, options)
    assert.equal(String(url), `${remoteUrl}dsh-settings-sync/dsh-settings.bin`)
    if (options?.method === 'GET') return new Response(bytes, { status: 200, headers: { etag: `"v${writes}"` } })
    assert.equal(options?.method, 'PUT')
    assert.equal(new Headers(options?.headers).get('if-match'), `"v${writes}"`)
    bytes = Buffer.from(options!.body as Uint8Array)
    writes++
    return new Response(null, { status: 204 })
  })
  const upload = await harness(t, { url: remoteUrl }, undefined, source)
  t.after(() => upload.dispose())
  const download = await harness(t, { url: remoteUrl, localOnly: ['demo:machine'] }, undefined, target)
  t.after(() => download.dispose())
  const deleted = ['demo:providers.old.baseUrl', 'demo:providers.old.models']
  for (const [host, direction] of [[upload, 'push'], [download, 'pull']] as const) {
    const request = { direction, scope: 'settings' }
    const preview = await host.post(request)
    assert.equal(preview.status, 200, JSON.stringify(preview.body))
    const result = preview.body as { summary: string; changed: string[]; confirmation: string }
    assert.deepEqual(result.changed, deleted)
    assert.match(result.summary, /其中 2 项将被删除/)
    assert.doesNotMatch(JSON.stringify(result), /old\.example|old-model|local-secret|local-expression/)
    assert.equal(writes, direction === 'push' ? 0 : 1)
    assert.deepEqual(target.get('demo'), before)
    const confirmed = await host.post({ ...request, confirmation: result.confirmation })
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
    assert.deepEqual((confirmed.body as { applied: string[] }).applied, deleted)
  }
  assert.deepEqual(decodeSnapshot(bytes, key).entries.get('demo'), {})
  assert.equal(writes, 1)
  assert.deepEqual(target.get('demo'), { machine: 'local-only', secret: 'local-secret', computed: { __jsExpr: 'local-expression' } })
  assert.deepEqual(((await download.post(listRequest)).body as ScopeListResult).entries, ['demo:machine'])
})

test('网页逐项同步可以同时上传一个键、下载另一个键，仅确认后写入', async t => {
  const local = new Map<string, PatchConfig>([['demo', { upload: 'local-text', download: 1, secret: 'local-secret', machine: 3 }]])
  let bytes = encodeSnapshot({ entries: new Map([['demo', { upload: 'remote-text', download: 2, secret: 'other-secret', machine: 4 }]]),
    credentials: emptyCredentials() }, key)
  let writes = 0
  const fetcher = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options?: RequestInit) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetcher(url, options)
    if (options?.method === 'GET') return new Response(bytes, { status: 200, headers: { etag: `"v${writes}"` } })
    assert.equal(options?.method, 'PUT')
    assert.equal(new Headers(options?.headers).get('if-match'), `"v${writes}"`)
    bytes = Buffer.from(options!.body as Uint8Array)
    writes++
    return new Response(null, { status: 204 })
  })
  const host = await harness(t, { url: remoteUrl, localOnly: ['demo:machine'] }, undefined, local)
  t.after(() => host.dispose())
  const before = structuredClone(local.get('demo'))
  const list = await host.post({ direction: 'resolve', action: 'list' })
  assert.equal(list.status, 200, JSON.stringify(list.body))
  const rows = (list.body as { differences: {id:string;path:string[]}[] }).differences
  assert.deepEqual(rows.map(row => row.path), [['download'], ['upload']])
  assert.doesNotMatch(JSON.stringify(list.body), /local-text|remote-text|local-secret|other-secret/)
  const request = { direction: 'resolve', choices: [{ id: 'demo', path: ['upload'], side: 'local' },
    { id: 'demo', path: ['download'], side: 'remote' }] }
  const preview = await host.post(request)
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  const result = preview.body as { confirmation: string; changed: string[] }
  assert.equal(result.changed.length, 2)
  assert.match(result.confirmation, /^[a-f0-9]{64}$/)
  assert.equal(writes, 0)
  assert.deepEqual(local.get('demo'), before)
  const confirmed = await host.post({ ...request, confirmation: result.confirmation })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  assert.equal((confirmed.body as { applied: string[] }).applied.length, 2)
  assert.equal(writes, 1)
  assert.deepEqual(local.get('demo'), { upload: 'local-text', download: 2, secret: 'local-secret', machine: 3 })
  assert.deepEqual(decodeSnapshot(bytes, key).entries.get('demo'), { upload: 'local-text', download: 2, machine: 4 })
  assert.deepEqual((await host.post({ direction: 'resolve', action: 'list' })).body, { differences: [] })
})

test('真实宿主接口先备份上传和下载，随后通过预览确认恢复', async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-sync-recovery-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configs = new Map<string, PatchConfig>([['demo', { value: 2, secret: 'fake-secret' }]])
  let bytes = encodeSnapshot({ entries: new Map([['demo', { value: 1 }]]), credentials: emptyCredentials() }, key)
  let writes = 0
  const fetcher = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options?: RequestInit) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetcher(url, options)
    if (options?.method === 'GET') return new Response(bytes, { status: 200, headers: { etag: `"v${writes}"` } })
    assert.equal(options?.method, 'PUT')
    assert.equal(new Headers(options?.headers).get('if-match'), `"v${writes}"`)
    bytes = Buffer.from(options!.body as Uint8Array); writes++
    return new Response(null, { status: 204 })
  })
  const host = await harness(t, { url: remoteUrl }, undefined, configs, join(directory, 'cordis.patch.yml'))
  t.after(() => host.dispose())
  const list = async () => {
    const reply = await host.post({ direction: 'restore', action: 'list' })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    return (reply.body as { backups: { id: string; target: string; direction: string }[] }).backups
  }
  async function confirm(request: unknown) {
    const preview = await host.post(request)
    assert.equal(preview.status, 200, JSON.stringify(preview.body))
    const body = preview.body as { confirmation: string }
    assert.match(body.confirmation, /^[a-f0-9]{64}$/)
    const result = await host.post({ ...request as object, confirmation: body.confirmation })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body as { applied: string[]; failed?: boolean }
  }
  assert.deepEqual(await list(), [])
  assert.deepEqual((await host.post({ direction: 'history', action: 'list' })).body, { local: [], remote: [] })
  await confirm({ direction: 'push' })
  assert.deepEqual(decodeSnapshot(bytes, key).entries.get('demo'), { value: 2 })
  const remote = (await list()).find(item => item.target === 'remote')!
  assert.ok(remote)
  let history = (await host.post({ direction: 'history', action: 'list' })).body as { local: import('../src/history.ts').HistoryRecord[]; remote: import('../src/history.ts').HistoryRecord[] }
  assert.equal(history.local.length, 1)
  assert.equal(history.remote.length, 1)
  assert.equal(history.local[0].device.id, history.remote[0].device.id)
  assert.deepEqual(history.remote[0].changes, [{ entryId: 'demo', path: ['value'], action: 'modified', direction: 'push' }])
  await confirm({ direction: 'restore', backupId: remote.id })
  assert.deepEqual(decodeSnapshot(bytes, key).entries.get('demo'), { value: 1 })
  await confirm({ direction: 'pull' })
  assert.deepEqual(configs.get('demo'), { value: 1, secret: 'fake-secret' })
  const local = (await list()).find(item => item.target === 'local-config')!
  assert.ok(local)
  configs.set('demo', { ...configs.get('demo')!, unrelated: true })
  const restored = await confirm({ direction: 'restore', backupId: local.id })
  assert.deepEqual(restored.applied, ['demo:value'])
  assert.equal(restored.failed, undefined)
  assert.deepEqual(configs.get('demo'), { value: 2, secret: 'fake-secret', unrelated: true })
  assert.doesNotMatch(JSON.stringify(await list()), /fake-secret/)
  history = (await host.post({ direction: 'history', action: 'list' })).body as typeof history
  assert.deepEqual(history.local.map(record => record.direction), ['restore', 'pull', 'restore', 'push'])
  assert.deepEqual(history.remote.map(record => record.direction), ['restore', 'push'])
  assert.doesNotMatch(JSON.stringify(history), /fake-secret|unrelated/)
  // 在官方存储设施仍然挂载时卸载插件，确认它自己释放三份数据句柄。
  await host.dispose()
})

test('下载非空配置与宿主继承值相同时明确拒绝，不建立虚假的基准', async t => {
  const configs = new Map<string, PatchConfig>([['demo', { value: 2 }]])
  const bytes = encodeSnapshot({ entries: new Map([['demo', { value: 1 }]]), credentials: emptyCredentials() }, key)
  const fetcher = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options?: RequestInit) => {
    if (String(url).startsWith('http://127.0.0.1:')) return fetcher(url, options)
    assert.equal(options?.method, 'GET')
    return new Response(bytes, { status: 200, headers: { etag: '"v1"' } })
  })
  const host = await harness(t, { url: remoteUrl }, undefined, configs, undefined, new Map([['demo', { value: 1 }]]))
  t.after(() => host.dispose())
  const preview = await host.post({ direction: 'pull' })
  const result = await host.post({ direction: 'pull', confirmation: (preview.body as { confirmation: string }).confirmation })
  assert.equal(result.status, 200)
  assert.deepEqual((result.body as { applied: string[] }).applied, [])
  assert.match((result.body as { summary: string }).summary, /无法保留显式补丁/)
  assert.deepEqual(configs.get('demo'), { value: 2 })
})
