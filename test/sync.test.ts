import assert from 'node:assert/strict'
import test from 'node:test'
import { MissingEntryError, SyncError } from '../src/error.ts'
import { decodeSnapshot, encodeSnapshot } from '../src/snapshot.ts'
import { createSync } from '../src/sync.ts'
import type { PatchAccess } from '../src/sync.ts'
import { stripPaths, stripWhere } from '../src/patch-view.ts'
import type { PatchConfig } from '../src/patch-view.ts'
import type { SnapshotTransport } from '../src/webdav.ts'
import { snapshotUrl, syncDirectoryUrl, webdav } from '../src/webdav.ts'

const key = Buffer.alloc(32, 1)

function fixture(initial: Record<string, PatchConfig>) {
  const files = new Map(Object.entries(structuredClone(initial)))
  const written: string[] = []
  const access: PatchAccess = {
    read: () => new Map([...files].map(([id, config]) => [id, structuredClone(config)])),
    async write(id, config) {
      written.push(id)
      files.set(id, structuredClone(config))
    },
  }
  return { access, files, written }
}

function transport(bytes?: Buffer) {
  const state = { bytes, writes: 0 }
  const value: SnapshotTransport = {
    read: async () => state.bytes ? { bytes: state.bytes, etag: '"version-1"' } : null,
    write: async next => { state.bytes = next; state.writes += 1 },
  }
  return { state, transport: value }
}

test('upload keeps entries the other device added and writes every selected entry', async () => {
  const local = {
    aperture: { baseUrl: 'https://gateway.test/', models: [{ id: 'm1' }] },
    'ui-theme': { preference: 'dark' },
  }
  const other = { locale: { preference: 'en' } }
  const { access } = fixture(local)
  const remote = transport(encodeSnapshot({ entries: new Map(Object.entries(other)), credentials: { refs: {}, records: {} } }, key))
  const sync = createSync(access)
  const args = { direction: 'push' as const, url: 'https://dav.test/settings.bin', key, access, transport: remote.transport }

  const preview = await sync(args)
  assert.equal(remote.state.writes, 0)
  assert.deepEqual(preview.changed.sort(), ['aperture:baseUrl', 'aperture:models', 'ui-theme:preference'])
  assert.match(preview.summary, /将上传到远端 3 项配置，涉及 2 个条目/)
  assert.ok(preview.confirmation)

  const result = await sync({ ...args, confirmation: preview.confirmation })
  assert.deepEqual(result.applied.sort(), preview.changed.sort())
  const saved = decodeSnapshot(remote.state.bytes as Buffer, key).entries
  assert.deepEqual([...saved.keys()].sort(), ['aperture', 'locale', 'ui-theme'])
  assert.equal((saved.get('locale') as PatchConfig).preference, 'en')
})

test('download merges into the patch and leaves keys marked local-only alone', async () => {
  const local = {
    'session-manager': {
      sync: { url: 'http://here.test/dav', machineId: 'here', mapping: { '/a': '/b' } },
    },
    'ui-theme': { preference: 'system' },
    worktree: { enabled: true },
  }
  const incoming = {
    'session-manager': { sync: { url: 'http://other.test/dav', machineId: 'other' } },
    'ui-theme': { preference: 'dark' },
    locale: { preference: 'en' },
  }
  const filter = (config: PatchConfig) => stripPaths(config, [['sync', 'machineId'], ['sync', 'mapping']])
  const { access, files, written } = fixture(local)
  const remote = transport(encodeSnapshot({ entries: new Map(Object.entries(incoming)), credentials: { refs: {}, records: {} } }, key))
  const sync = createSync(access)
  const args = { direction: 'pull' as const, url: 'https://dav.test/settings.bin', key, access,
    transport: remote.transport, filter }

  const preview = await sync(args)
  assert.deepEqual(preview.changed.sort(), ['locale:preference', 'session-manager:sync.url', 'ui-theme:preference'])
  assert.match(preview.summary, /本机有 1 个条目不在远端快照里，保持本机配置：worktree/)

  const result = await sync({ ...args, confirmation: preview.confirmation })
  assert.deepEqual(result.applied.sort(), preview.changed.sort())
  assert.deepEqual([...written].sort(), ['locale', 'session-manager', 'ui-theme'])
  assert.deepEqual(files.get('session-manager'), {
    sync: { url: 'http://other.test/dav', machineId: 'here', mapping: { '/a': '/b' } },
  })
  assert.deepEqual(files.get('ui-theme'), { preference: 'dark' })
  assert.deepEqual(files.get('locale'), { preference: 'en' })
})

test('a preview stops applying once the local patch changed', async () => {
  const { access, files } = fixture({ 'ui-theme': { preference: 'dark' } })
  const remote = transport()
  const sync = createSync(access)
  const args = { direction: 'push' as const, url: 'https://dav.test/settings.bin', key, access, transport: remote.transport }
  const preview = await sync(args)
  files.set('ui-theme', { preference: 'light' })
  await assert.rejects(sync({ ...args, confirmation: preview.confirmation }), /请重新预览/)
  assert.equal(remote.state.writes, 0)
})

test('manual upload and download previews list every changed key without exposing text values', async () => {
  const names = Array.from({ length: 25 }, (_, index) => `key${String(index).padStart(2, '0')}`)
  const settings = Object.fromEntries(names.map(name => [name, `private-text-${name}`]))
  for (const direction of ['push', 'pull'] as const) {
    const { access, written } = fixture({ demo: direction === 'push' ? settings : {} })
    const remote = transport(encodeSnapshot({ entries: new Map([['demo', direction === 'pull' ? settings : { unchanged: true }]]),
      credentials: { refs: {}, records: {} } }, key))
    const sync = createSync(access)
    const preview = await sync({ direction, url: 'https://dav.test/settings.bin', key, access, transport: remote.transport })
    assert.deepEqual(preview.changed, names.map(name => `demo:${name}`))
    assert.deepEqual(preview.summary.split('\n').filter(line => line.startsWith('- ')),
      names.map(name => `- demo:${name}（未设置 → 文本值）`))
    assert.doesNotMatch(preview.summary, /private-text|另有.*项/)
    assert.ok(preview.confirmation)
    assert.equal(remote.state.writes, 0)
    assert.deepEqual(written, [])
  }
})

test('automatic status still limits the number of displayed conflict keys', async () => {
  const names = Array.from({ length: 25 }, (_, index) => `key${String(index).padStart(2, '0')}`)
  const { access, written } = fixture({ demo: Object.fromEntries(names.map(name => [name, true])) })
  const remote = transport(encodeSnapshot({ entries: new Map([['demo', Object.fromEntries(names.map(name => [name, false]))]]),
    credentials: { refs: {}, records: {} } }, key))
  const sync = createSync(access)
  const status = await sync({ direction: 'auto', url: 'https://dav.test/settings.bin', key, access, transport: remote.transport })
  assert.match(status.summary, new RegExp(`需要手动确认：${names.slice(0, 20).map(name => `demo:${name}`).join('、')} 等。`))
  assert.doesNotMatch(status.summary, /demo:key20/)
  assert.equal(remote.state.writes, 0)
  assert.deepEqual(written, [])
})

test('automatic sync copies one-sided changes and reports conflicts', async () => {
  const { access, files } = fixture({
    'ui-theme': { preference: 'dark' },
    'dsh-notifications': { soundEnabled: true },
  })
  const remote = transport(encodeSnapshot({ entries: new Map<string, PatchConfig>([
    ['ui-theme', { preference: 'dark' }],
    ['dsh-notifications', { soundEnabled: true }],
  ]), credentials: { refs: {}, records: {} } }, key))
  const sync = createSync(access)
  const args = { direction: 'auto' as const, url: 'https://dav.test/settings.bin', key, access, transport: remote.transport }

  // 两边一致：不写任何东西，同时建立比较基准。
  assert.match((await sync(args)).summary, /上传 0 项，下载 0 项/)
  const calls = remote.state.writes
  assert.match((await sync(args)).summary, /上传 0 项，下载 0 项/)
  assert.equal(remote.state.writes, calls)

  // 本机改一处：自动上传。
  files.set('ui-theme', { preference: 'light' })
  assert.match((await sync(args)).summary, /上传 1 项，下载 0 项/)
  assert.equal(remote.state.writes, calls + 1)

  // 远端改另一处：自动下载。
  const saved = new Map(decodeSnapshot(remote.state.bytes as Buffer, key).entries)
  saved.set('dsh-notifications', { soundEnabled: false })
  remote.state.bytes = encodeSnapshot({ entries: saved, credentials: { refs: {}, records: {} } }, key)
  assert.match((await sync(args)).summary, /上传 0 项，下载 1 项/)
  assert.deepEqual(files.get('dsh-notifications'), { soundEnabled: false })

  // 两边改成不同值：交给人工确认。
  files.set('ui-theme', { preference: 'dark' })
  saved.set('ui-theme', { preference: 'system' })
  remote.state.bytes = encodeSnapshot({ entries: saved, credentials: { refs: {}, records: {} } }, key)
  assert.match((await sync(args)).summary, /需要手动确认：ui-theme:preference/)
})

test('tampered snapshots and oversized patches are refused', async () => {
  const bytes = encodeSnapshot({ entries: new Map([['ui-theme', { preference: 'dark' }]]), credentials: { refs: {}, records: {} } }, key)
  const tampered = Buffer.from(bytes)
  tampered[tampered.length - 1] ^= 32
  assert.throws(() => decodeSnapshot(tampered, key), /无法读取远端快照/)
  assert.throws(() => decodeSnapshot(bytes, Buffer.alloc(32)), /无法读取远端快照/)
  const huge = new Map([['ui-theme', { preference: 'a'.repeat(256 * 1024) }]])
  assert.throws(() => encodeSnapshot({ entries: huge, credentials: { refs: {}, records: {} } }, key), /超过 256 KiB/)
})

test('填的地址是上级目录，插件在它下面自建一层再放快照', () => {
  assert.equal(syncDirectoryUrl('https://dav.example.test/dav').href, 'https://dav.example.test/dav/dsh-settings-sync/')
  assert.equal(syncDirectoryUrl('https://dav.example.test/dav/').href, 'https://dav.example.test/dav/dsh-settings-sync/')
  assert.equal(snapshotUrl('https://dav.example.test/dav').href, 'https://dav.example.test/dav/dsh-settings-sync/dsh-settings.bin')
  assert.equal(snapshotUrl('https://dav.example.test/').href, 'https://dav.example.test/dsh-settings-sync/dsh-settings.bin')
  assert.throws(() => snapshotUrl('http://dav.example.test/dav'), /请输入 HTTPS 地址/)
  assert.throws(() => snapshotUrl('https://user:pw@dav.example.test/dav'), /请输入 HTTPS 地址/)
  assert.throws(() => snapshotUrl('https://dav.example.test/dav?a=1'), /请输入 HTTPS 地址/)
})

test('第一次写入遇到 409 时先建出自己那层目录，再重试一次', async () => {
  const calls: { method: string; path: string; headers: Record<string, string> }[] = []
  let putAttempts = 0
  const fetcher = async (target: string | URL, options: { method?: string; headers: Record<string, string> }) => {
    const url = new URL(String(target))
    calls.push({ method: options.method ?? 'GET', path: url.pathname, headers: options.headers })
    if (options.method === 'MKCOL') return new Response(null, { status: 201 })
    if (options.method === 'PUT') {
      putAttempts += 1
      // 第一次说目录不存在，建完之后成功。
      return new Response(null, { status: putAttempts === 1 ? 409 : 201 })
    }
    return new Response(null, { status: 404 })
  }
  const directory = syncDirectoryUrl('https://dav.example.test/dav')
  const client = webdav(snapshotUrl('https://dav.example.test/dav'), { directory, fetcher })
  await client.write(Buffer.from('x'), null)
  assert.deepEqual(calls.map(call => `${call.method} ${call.path}`), [
    'PUT /dav/dsh-settings-sync/dsh-settings.bin',
    'MKCOL /dav/',
    'MKCOL /dav/dsh-settings-sync/',
    'PUT /dav/dsh-settings-sync/dsh-settings.bin',
  ])
  assert.equal(putAttempts, 2)
})

test('建目录被拒绝时如实报错，不重试写入', async () => {
  const fetcher = async (_target: string | URL, options: { method?: string }) => {
    if (options.method === 'MKCOL') return new Response(null, { status: 403 })
    return new Response(null, { status: 409 })
  }
  const directory = syncDirectoryUrl('https://dav.example.test/dav')
  const client = webdav(snapshotUrl('https://dav.example.test/dav'), { directory, fetcher })
  await assert.rejects(client.write(Buffer.from('x'), null), /不允许在这个位置建同步文件夹/)
})

test('local-only filters never reach the snapshot', async () => {
  const local = { 'session-manager': { sync: { machineId: 'here', url: 'http://here.test' } } }
  const filter = (config: PatchConfig) => stripWhere(config, path => path.join('.') !== 'sync.machineId')
  const { access } = fixture(local)
  const remote = transport()
  const sync = createSync(access)
  const args = { direction: 'push' as const, url: 'https://dav.test/settings.bin', key, access,
    transport: remote.transport, filter }
  const preview = await sync(args)
  assert.deepEqual(preview.changed, ['session-manager:sync.url'])
  await sync({ ...args, confirmation: preview.confirmation })
  const saved = decodeSnapshot(remote.state.bytes as Buffer, key).entries
  assert.deepEqual(saved.get('session-manager'), { sync: { url: 'http://here.test' } })
})

test('manual and automatic uploads keep remote keys excluded by this device', async () => {
  const { access, files } = fixture({ demo: { normal: 1, machine: 'here' } })
  const remote = transport(encodeSnapshot({ entries: new Map<string, PatchConfig>([
    ['demo', { normal: 0, machine: 'other', hidden: 'secret' }], ['remote-only', { key: true }],
  ]), credentials: { refs: {}, records: {} } }, key))
  const retainRemote = (value: PatchConfig) => stripPaths(value, [['hidden']])
  const filter = (value: PatchConfig, id: string) => id === 'remote-only' ? {} : stripPaths(retainRemote(value), [['machine']])
  const sync = createSync(access)
  const args = { url: 'https://dav.test/settings.bin', key, access, transport: remote.transport, filter, retainRemote }
  const preview = await sync({ ...args, direction: 'push' })
  assert.deepEqual(preview.changed, ['demo:normal'])
  await sync({ ...args, direction: 'push', confirmation: preview.confirmation })
  const verify = (normal: number) => {
    const saved = decodeSnapshot(remote.state.bytes as Buffer, key).entries
    assert.deepEqual(saved.get('demo'), { normal, machine: 'other' })
    assert.deepEqual(saved.get('remote-only'), { key: true })
  }
  verify(1)
  await sync({ ...args, direction: 'auto' })
  files.set('demo', { normal: 2, machine: 'here' })
  assert.match((await sync({ ...args, direction: 'auto' })).summary, /上传 1 项/)
  verify(2)
})

test('manual preview reports no deletion for keys present only on the destination', async () => {
  const { access } = fixture({ demo: { common: true, local: 1 } })
  const remote = transport(encodeSnapshot({ entries: new Map(['demo'].map(id => [id, { common: true, remote: 2 }])),
    credentials: { refs: {}, records: {} } }, key))
  const sync = createSync(access)
  const args = { url: 'https://dav.test/settings.bin', key, access, transport: remote.transport }
  assert.deepEqual((await sync({ ...args, direction: 'push' })).changed, ['demo:local'])
  assert.deepEqual((await sync({ ...args, direction: 'pull' })).changed, ['demo:remote'])
})

test('a pull reports the entries it could not write', async () => {
  const { access } = fixture({ 'ui-theme': { preference: 'system' } })
  const failing: PatchAccess = {
    read: access.read,
    write: async () => { throw new SyncError('本机没有条目「locale」。') },
  }
  const incoming = new Map([['locale', { preference: 'en' }]])
  const remote = transport(encodeSnapshot({ entries: incoming, credentials: { refs: {}, records: {} } }, key))
  const sync = createSync(failing)
  const args = { direction: 'pull' as const, url: 'https://dav.test/settings.bin', key, access: failing, transport: remote.transport }
  const preview = await sync(args)
  const result = await sync({ ...args, confirmation: preview.confirmation })
  assert.deepEqual(result.applied, [])
  assert.match(result.summary, /同步停在「locale」/)
})

test('download skips entries this device does not have and writes the rest', async () => {
  const { access, files } = fixture({ 'ui-theme': { preference: 'system' } })
  const skipping: PatchAccess = {
    read: access.read,
    async write(id, config) {
      if (id === 'im-qqbot') throw new MissingEntryError(`本机没有条目「${id}」，这条配置已跳过。`)
      await access.write(id, config)
    },
  }
  const incoming: Record<string, PatchConfig> = {
    'im-qqbot': { appId: '1906267114' },
    'ui-theme': { preference: 'dark' },
  }
  const remote = transport(encodeSnapshot({ entries: new Map(Object.entries(incoming)), credentials: { refs: {}, records: {} } }, key))
  const sync = createSync(skipping)
  const args = { direction: 'pull' as const, url: 'https://dav.test/settings.bin', key, access: skipping, transport: remote.transport }

  const preview = await sync(args)
  assert.deepEqual(preview.changed.sort(), ['im-qqbot:appId', 'ui-theme:preference'])

  const result = await sync({ ...args, confirmation: preview.confirmation })
  assert.deepEqual(result.applied, ['ui-theme:preference'])
  assert.deepEqual(result.changed, ['ui-theme:preference'])
  assert.match(result.summary, /已应用 1 项配置。/)
  assert.match(result.summary, /本机没有 1 个条目，已跳过：im-qqbot。/)
  assert.deepEqual(files.get('ui-theme'), { preference: 'dark' })
  assert.equal(files.has('im-qqbot'), false)
})

test('手动同步把配置和凭据放在同一次预览里，确认值绑定两边', async () => {
  const local = { 'ui-theme': { preference: 'dark' } }
  const { access } = fixture(local)
  const remote = transport()
  const credentialWrites: boolean[] = []
  const credentials = async ({ dryRun }: { dryRun: boolean }) => {
    if (!dryRun) credentialWrites.push(true)
    return { summary: '凭据：新增 1 项，覆盖同名凭据 0 项。', edited: true, saved: { refs: { A_KEY: 'secret-a' }, records: {} } }
  }
  const sync = createSync(access)
  const args = { direction: 'push' as const, url: 'https://dav.test/settings.bin', key, access, transport: remote.transport, credentials }

  const preview = await sync(args)
  assert.match(preview.summary, /将上传到远端 1 项配置/)
  assert.match(preview.summary, /凭据：新增 1 项/)
  assert.match(preview.summary, /请确认后再应用。$/)
  assert.deepEqual([...preview.changed].sort(), ['ui-theme:preference', '凭据文件'])
  assert.ok(preview.confirmation)
  assert.match(preview.confirmation, /^[0-9a-f]{64}$/)
  assert.equal(remote.state.writes, 0)
  assert.deepEqual(credentialWrites, [])

  const result = await sync({ ...args, confirmation: preview.confirmation })
  assert.deepEqual([...result.applied].sort(), ['ui-theme:preference', '凭据文件'])
  assert.equal(remote.state.writes, 1)
  assert.deepEqual(credentialWrites, [true])
})

test('确认值对不上时配置和凭据都不写', async () => {
  const { access } = fixture({ 'ui-theme': { preference: 'dark' } })
  const remote = transport()
  const credentialWrites: boolean[] = []
  const credentials = async ({ dryRun }: { dryRun: boolean }) => {
    if (!dryRun) credentialWrites.push(true)
    return { summary: '凭据：新增 1 项，覆盖同名凭据 0 项。', edited: true, saved: { refs: { A_KEY: 'secret-a' }, records: {} } }
  }
  const sync = createSync(access)
  const args = { direction: 'push' as const, url: 'https://dav.test/settings.bin', key, access, transport: remote.transport, credentials }
  await sync(args)
  await assert.rejects(sync({ ...args, confirmation: 'c'.repeat(64) }), /请重新预览/)
  assert.equal(remote.state.writes, 0)
  assert.deepEqual(credentialWrites, [])
})

test('只有凭据要搬时预览也说清楚，配置这一边保持不动', async () => {
  const seed = encodeSnapshot({ entries: new Map([['ui-theme', { preference: 'dark' }]]), credentials: { refs: {}, records: {} } }, key)
  const { access } = fixture({ 'ui-theme': { preference: 'dark' } })
  const remote = transport(seed)
  const credentials = async () => ({ summary: '凭据：新增 2 项，覆盖同名凭据 0 项。', edited: true,
    saved: { refs: { A_KEY: 'secret-a', B_KEY: 'secret-b' }, records: {} } })
  const sync = createSync(access)
  const preview = await sync({ direction: 'push' as const, url: 'https://dav.test/settings.bin', key, access,
    transport: remote.transport, credentials })
  assert.match(preview.summary, /没有需要同步的配置/)
  assert.match(preview.summary, /凭据：新增 2 项/)
  assert.deepEqual(preview.changed, ['凭据文件'])
  assert.ok(preview.confirmation)
  assert.match(preview.summary, /请确认后再应用。$/)
  assert.equal(remote.state.writes, 0)
})

test('配置和凭据均无改动时，上传下载直接返回结果，不生成确认值也不写入', async () => {
  const { access, written } = fixture({ demo: { enabled: true } })
  const saved = { refs: { EXAMPLE: 'fake-key' }, records: {} }
  const remote = transport(encodeSnapshot({ entries: new Map([['demo', { enabled: true }]]), credentials: saved }, key))
  const sync = createSync(access)
  const args = { url: 'https://dav.test/settings.bin', key, access, transport: remote.transport }
  for (const direction of ['push', 'pull'] as const) {
    for (const credentials of [undefined, async () => null, async ({ dryRun }: { dryRun: boolean }) => {
      assert.equal(dryRun, true)
      return { summary: '凭据：新增 0 项，覆盖同名凭据 0 项。', edited: false, saved }
    }]) {
      assert.deepEqual(await sync({ ...args, direction, credentials }), {
        summary: '没有需要同步的内容。', changed: [], applied: [],
      })
    }
  }
  assert.equal(remote.state.writes, 0)
  assert.deepEqual(written, [])
})

test('预览后改动消失，拒绝旧确认值；空下载仍说明保留的本机条目', async () => {
  const { access, files, written } = fixture({ demo: { enabled: false }, extra: { enabled: true } })
  const remote = transport(encodeSnapshot({ entries: new Map([['demo', { enabled: true }]]), credentials: { refs: {}, records: {} } }, key))
  const sync = createSync(access)
  const args = { direction: 'pull' as const, url: 'https://dav.test/settings.bin', key, access, transport: remote.transport }
  const preview = await sync(args)
  assert.ok(preview.confirmation)
  files.set('demo', { enabled: true })
  await assert.rejects(sync({ ...args, confirmation: preview.confirmation }), /请重新预览/)
  const result = await sync(args)
  assert.equal(result.confirmation, undefined)
  assert.match(result.summary, /^没有需要同步的内容。/)
  assert.match(result.summary, /保持本机配置：extra/)
  assert.deepEqual(written, [])
  assert.equal(remote.state.writes, 0)
})

test('自动同步不搬凭据，只提示还有几项要手动处理', async () => {
  const { access } = fixture({ 'ui-theme': { preference: 'dark' } })
  const remote = transport(encodeSnapshot({ entries: new Map([['ui-theme', { preference: 'dark' }]]), credentials: { refs: {}, records: {} } }, key))
  let credentialCalls = 0
  const sync = createSync(access)
  const args = { direction: 'auto' as const, url: 'https://dav.test/settings.bin', key, access, transport: remote.transport,
    credentials: async () => { credentialCalls += 1; return null },
    pendingCredentials: async () => ['ref:A_KEY', 'record:testing/api'] }
  const result = await sync(args)
  assert.match(result.summary, /自动同步上传 0 项，下载 0 项。另有 2 项凭据有变化，凭据只随手动同步搬运/)
  assert.match(result.summary, /另有 2 项凭据有变化/)
  assert.deepEqual(result.credentialsPending, ['ref:A_KEY', 'record:testing/api'])
  assert.equal(credentialCalls, 0)
})

test('没有凭据要处理时预览里不出现凭据那一行', async () => {
  const { access } = fixture({ 'ui-theme': { preference: 'dark' } })
  const remote = transport()
  const sync = createSync(access)
  const preview = await sync({ direction: 'push' as const, url: 'https://dav.test/settings.bin', key, access,
    transport: remote.transport, credentials: async () => null })
  assert.doesNotMatch(preview.summary, /凭据/)
  assert.deepEqual(preview.changed, ['ui-theme:preference'])
})
