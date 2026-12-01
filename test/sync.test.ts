import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { SyncError } from '../src/error.ts'
import { decodeSnapshot, encodeSnapshot, validateFields } from '../src/snapshot.ts'
import type { SnapshotValue } from '../src/snapshot.ts'
import { listSettingEntries } from '../src/settings-fields.ts'
import type { SettingsAccess } from '../src/sync.ts'
import type { SnapshotTransport } from '../src/webdav.ts'
import { createSync } from '../src/sync.ts'
import { snapshotUrl, webdav } from '../src/webdav.ts'

const key = Buffer.alloc(32, 1)
const field = 'agent-loop:maxParallelToolCalls'

test('settings picker lists only representable, nonsecret leaves and no values', () => {
  const entries = listSettingEntries([
    { ns: 'settings-sync', value: { auto: true } },
    {
      ns: 'example',
      value: { options: { count: 3, label: 'sample text', fits: '界'.repeat(1365) + 'x', tooLong: '界'.repeat(1366) },
        token: 'fake', nested: { password: 'fake' }, paths: ['fake'], 'invalid.key': true },
      secrets: [{ path: ['token'] }, { path: ['nested'] }],
    },
  ])
  assert.deepEqual(entries, ['example:options.count', 'example:options.fits', 'example:options.label'])
})

test('syncs more than 128 ordinary fields and still enforces the snapshot byte limit', async () => {
  const values = Object.fromEntries(Array.from({ length: 160 }, (_, i) => [`option${i}`, i]))
  const forms = [{ ns: 'example', revision: 0, value: values }]
  const fields = listSettingEntries(forms)
  const sync = createSync({
    describe: () => forms, mutate: async () => assert.fail('upload does not modify local settings'),
  })
  let uploaded: Buffer | undefined
  const transport: SnapshotTransport = {
    read: async () => null,
    write: async bytes => { uploaded = bytes },
  }
  const args = { direction: 'push' as const, url: 'https://example.test/settings.bin', key, fields, transport }
  const preview = await sync(args)
  assert.equal(preview.changed.length, 160)
  assert.equal(uploaded, undefined)
  assert.ok(preview.confirmation)
  const result = await sync({ ...args, confirmation: preview.confirmation })
  assert.deepEqual(result.applied, fields)
  assert.ok(uploaded)
  const bytes = uploaded
  assert.deepEqual([...decodeSnapshot(bytes, key).keys()], fields)

  const downloaded = Object.fromEntries(Object.keys(values).map(name => [name, -1]))
  const restore = createSync({
    describe: () => [{ ns: 'example', revision: 0, value: downloaded }],
    async mutate(ns, ops, expectedRevision) {
      assert.equal(ns, 'example')
      assert.equal(expectedRevision, 0)
      assert.equal(ops.length, 160)
      for (const { path, value } of ops) downloaded[path[0]] = Number(value)
    },
  })
  const downloadArgs = {
    ...args, direction: 'pull' as const,
    transport: {
      read: async () => ({ bytes, etag: '"version"' }),
      write: async () => assert.fail('download does not modify the snapshot'),
    },
  }
  const downloadPreview = await restore(downloadArgs)
  assert.deepEqual(downloadPreview.changed, fields)
  assert.ok(downloadPreview.confirmation)
  assert.equal(downloaded.option0, -1)
  const downloadResult = await restore({ ...downloadArgs, confirmation: downloadPreview.confirmation })
  assert.deepEqual(downloadResult.applied, fields)
  assert.deepEqual(downloaded, values)

  const oversized = new Map(fields.slice(0, 64).map(field => [field, 'a'.repeat(4096)]))
  assert.throws(() => encodeSnapshot(oversized, key), /超过 256 KiB/)
})

test('accepts both a WebDAV directory and an existing sync file', () => {
  assert.equal(snapshotUrl('https://dav.example.test/config/').href, 'https://dav.example.test/config/dsh-settings.bin')
  assert.equal(snapshotUrl('https://dav.example.test/custom.bin').href, 'https://dav.example.test/custom.bin')
})

function fixture(value: SnapshotValue | undefined) {
  let revision = 0
  const settings: SettingsAccess = {
    describe(options) {
      assert.equal(options.redactSecrets, true)
      return [{ ns: 'agent-loop', value: { maxParallelToolCalls: value }, revision, secrets: [{ path: ['password'] }] }]
    },
    async mutate(namespace, ops, expectedRevision) {
      assert.equal(namespace, 'agent-loop')
      assert.equal(expectedRevision, revision)
      assert.deepEqual(ops[0].path, ['maxParallelToolCalls'])
      value = ops[0].value
      revision++
    },
  }
  return { settings, value: () => value }
}

test('automatically propagates one-sided changes and leaves divergent changes alone', async () => {
  const home = fixture(2)
  const sync = createSync(home.settings)
  let remoteValue: SnapshotValue = 2
  let writes = 0
  const transport: SnapshotTransport = {
    read: async () => ({ bytes: encodeSnapshot(new Map([[field, remoteValue]]), key), etag: '"version"' }),
    async write(bytes) {
      const syncedValue = decodeSnapshot(bytes, key).get(field)
      assert.ok(syncedValue !== undefined)
      remoteValue = syncedValue
      writes++
    },
  }
  const args = { direction: 'auto' as const, url: 'https://dav.example.test/config.bin', transport, key, fields: [field] }
  await sync(args)
  await home.settings.mutate('agent-loop', [{ op: 'set', path: ['maxParallelToolCalls'], value: 4 }], 0)
  await sync(args)
  assert.equal(remoteValue, 4)
  remoteValue = 6
  await sync(args)
  assert.equal(home.value(), 6)
  await home.settings.mutate('agent-loop', [{ op: 'set', path: ['maxParallelToolCalls'], value: 7 }], 2)
  remoteValue = 9
  assert.match((await sync(args)).summary, /需要手动确认/)
  assert.match((await createSync(home.settings)(args)).summary, /需要手动确认/)
  assert.equal(home.value(), 7)
  assert.equal(remoteValue, 9)
  assert.equal(writes, 1)
})

test('group selection discovers new eligible fields and invalidates a preview before upload', async () => {
  const options = { timeout: 5, draft: false, future: undefined as number | undefined }
  const forms = [{
    ns: 'example', revision: 1, value: { options, password: 'fixture', list: [1] },
    secrets: [{ path: ['password'] }],
  }]
  let snapshot: Buffer | undefined
  const transport: SnapshotTransport = {
    read: async () => null,
    write: async bytes => { snapshot = bytes },
  }
  const sync = createSync({
    describe: options => {
      assert.equal(options.redactSecrets, true)
      return forms
    },
    mutate: async () => assert.fail('upload does not change local settings'),
  })
  const args = {
    direction: 'push' as const, url: 'https://example.test/snapshot.bin', key, transport,
    fields: [], groupRules: ['example:*', '!example:options.draft'],
  }
  const preview = await sync(args)
  assert.deepEqual(preview.changed, ['example:options.timeout'])
  assert.ok(preview.confirmation)
  options.future = 9
  await assert.rejects(sync({ ...args, confirmation: preview.confirmation }), /重新预览/)
  assert.equal(snapshot, undefined)
  const expanded = await sync(args)
  assert.deepEqual(expanded.changed, ['example:options.future', 'example:options.timeout'])
  assert.ok(expanded.confirmation)
  await assert.rejects(sync({
    ...args, groupRules: ['example:options.*', '!example:options.draft'], confirmation: expanded.confirmation,
  }), /重新预览/)
  await sync({ ...args, confirmation: expanded.confirmation })
  assert.ok(snapshot)
  assert.deepEqual([...decodeSnapshot(snapshot, key)], [
    ['example:options.future', 9], ['example:options.timeout', 5],
  ])
})

test('an added group member keeps existing automatic comparisons and requires a first manual sync', async () => {
  const value = { existing: 1, added: undefined as number | undefined }
  const sync = createSync({
    describe: () => [{ ns: 'example', revision: 1, value }],
    mutate: async () => assert.fail('only the local value changed'),
  })
  let remote = encodeSnapshot(new Map([['example:existing', 1]]), key)
  const transport: SnapshotTransport = {
    read: async () => ({ bytes: remote, etag: '"version"' }),
    write: async bytes => { remote = bytes },
  }
  const args = {
    direction: 'auto' as const, url: 'https://example.test/snapshot.bin', key, transport,
    fields: [], groupRules: ['example:*'],
  }
  await sync(args)
  value.existing = 2
  value.added = 3
  assert.match((await sync(args)).summary, /需要手动确认：example:added/)
  assert.deepEqual([...decodeSnapshot(remote, key)], [['example:existing', 2]])
})

test('rejects invalid group rules before reading or writing a snapshot', async () => {
  const sync = createSync(fixture(3).settings)
  await assert.rejects(sync({
    direction: 'push', url: 'https://example.test/snapshot.bin', key, fields: [field],
    groupRules: ['agent-loop:*', '!agent-loop:bad.*.key'],
    transport: {
      read: async () => assert.fail('invalid selection must not read'),
      write: async () => assert.fail('invalid selection must not write'),
    },
  }), /无效的分组规则/)
})

test('two devices preview, upload an encrypted snapshot, and apply the download', async t => {
  const state: { saved?: Buffer } = {}
  let version = 0
  const writes: (string | string[] | undefined)[] = []
  const server = createServer(async (req, res) => {
    const { saved } = state
    if (req.method === 'GET') {
      if (!saved) return res.writeHead(404).end()
      return res.writeHead(200, { etag: `"${version}"` }).end(saved)
    }
    writes.push(req.headers['if-match'] ?? req.headers['if-none-match'])
    if ((!saved && req.headers['if-none-match'] !== '*') || (saved && req.headers['if-match'] !== `"${version}"`)) {
      return res.writeHead(412).end()
    }
    const chunks: Buffer[] = []
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk)
    state.saved = Buffer.concat(chunks)
    version++
    res.writeHead(201).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/settings.bin`
  const source = fixture(8)
  const destination = fixture(2)
  const args = { url, transport: webdav(url, { signal: AbortSignal.timeout(5_000) }), key, fields: [field] }
  const push = createSync(source.settings)
  const pull = createSync(destination.settings)
  const first = await push({ ...args, direction: 'push' })
  assert.ok(first.confirmation)
  assert.equal(Boolean(state.saved), false)
  await push({ ...args, direction: 'push', confirmation: first.confirmation })
  assert.deepEqual(writes, ['*'])
  const initialSnapshot = state.saved
  assert.ok(initialSnapshot)
  assert.equal(decodeSnapshot(initialSnapshot, key).get(field), 8)
  assert.equal(initialSnapshot.includes(Buffer.from(field)), false)
  const next = await pull({ ...args, direction: 'pull' })
  assert.deepEqual(next.changed, [field])
  assert.match(next.summary, /2 → 8/)
  assert.equal(destination.value(), 2)
  const result = await pull({ ...args, direction: 'pull', confirmation: next.confirmation })
  assert.deepEqual(result.applied, [field])
  assert.equal(destination.value(), 8)
  assert.deepEqual((await pull({ ...args, direction: 'pull' })).changed, [])
  const update = createSync(fixture(12).settings)
  const updatePreview = await update({ ...args, direction: 'push' })
  await update({ ...args, direction: 'push', confirmation: updatePreview.confirmation })
  assert.deepEqual(writes, ['*', '"1"'])
  assert.ok(state.saved)
  assert.equal(decodeSnapshot(state.saved, key).get(field), 12)
})

test('refuses stale confirmation and preserves unselected fields on push', async () => {
  const other = 'another:enabled'
  let bytes = encodeSnapshot(new Map<string, SnapshotValue>([[field, 5], [other, false]]), key)
  const transport: SnapshotTransport = { read: async () => ({ bytes, etag: '"1"' }), write: async value => { bytes = value } }
  const sync = createSync(fixture(2).settings)
  const args = { url: 'https://example.test/settings.bin', direction: 'push' as const, transport, key, fields: [field] }
  const preview = await sync(args)
  bytes = encodeSnapshot(new Map<string, SnapshotValue>([[field, 6], [other, true]]), key)
  await assert.rejects(sync({ ...args, confirmation: preview.confirmation }), /已变化/)
  const fresh = await sync(args)
  await sync({ ...args, confirmation: fresh.confirmation })
  assert.equal(decodeSnapshot(bytes, key).get(other), true)
})

test('rejects secret fields, tampered snapshots, and unsafe field or URL inputs', async () => {
  const { settings } = fixture(3)
  const sync = createSync({ ...settings, describe: () => [{ ns: 'agent-loop', value: { password: 'secret' }, revision: 0, secrets: [{ path: ['password'] }] }] })
  await assert.rejects(sync({
    direction: 'push', url: 'https://example.test/settings.bin', key, fields: ['agent-loop:password'],
    transport: { read: async () => null, write: async () => assert.fail('cannot write a secret field') },
  }), /不可同步/)
  const bytes = encodeSnapshot(new Map([[field, 3]]), key)
  bytes[bytes.length - 1] ^= 1
  assert.throws(() => decodeSnapshot(bytes, key), /无法读取/)
  assert.throws(() => validateFields(['agent-loop:constructor']), /格式无效/)
  assert.throws(() => validateFields(['agent-loop:a', 'agent-loop:a-other', 'agent-loop:a.b']), /子字段/)
  assert.throws(() => snapshotUrl('https://user:secret@example.test/settings.bin'), /HTTPS/)
  assert.throws(() => snapshotUrl('http://example.test/settings.bin'), /HTTPS/)
})

test('WebDAV refuses weak file validators and reports a conditional write conflict', async () => {
  const calls: (RequestInit & { headers: Record<string, string> })[] = []
  const dav = webdav('https://example.test/settings.bin', { fetcher: async (_url, args) => {
    calls.push(args)
    return new Response(null, { status: 412 })
  } })
  await assert.rejects(dav.write(Buffer.alloc(1), { etag: 'W/"v1"' }), /强 ETag/)
  assert.equal(calls.length, 0)
  await assert.rejects(dav.write(Buffer.alloc(1), null), /重新预览/)
  assert.equal(calls[0].headers['if-none-match'], '*')
  assert.equal(calls[0].redirect, 'error')
})

test('weak remote ETag prevents a push preview but does not prevent a pull preview', async () => {
  const bytes = encodeSnapshot(new Map([[field, 5]]), key)
  const transport: SnapshotTransport = {
    read: async () => ({ bytes, etag: 'W/"1"' }),
    write: async () => assert.fail('cannot write with a weak ETag'),
  }
  const sync = createSync(fixture(2).settings)
  const args = { url: 'https://example.test/settings.bin', transport, key, fields: [field] }
  await assert.rejects(sync({ ...args, direction: 'push' }), /强 ETag/)
  const preview = await sync({ ...args, direction: 'pull' })
  assert.ok(preview.confirmation)
})

test('reports which fields were saved before a later namespace rejects a pull', async () => {
  const other = 'example:enabled'
  const bytes = encodeSnapshot(new Map<string, SnapshotValue>([[field, 5], [other, true]]), key)
  const { settings, value } = fixture(2)
  const sync = createSync({
    describe: options => [...settings.describe(options), { ns: 'example', value: { enabled: false }, revision: 0 }],
    mutate: async (ns, ...args) => {
      if (ns === 'example') throw new Error('private config details')
      await settings.mutate(ns, ...args)
    },
  })
  const args = {
    url: 'https://example.test/settings.bin', direction: 'pull' as const, key, fields: [field, other],
    transport: {
      read: async () => ({ bytes, etag: '"1"' }),
      write: async () => assert.fail('pull should not write the remote snapshot'),
    },
  }
  const preview = await sync(args)
  const result = await sync({ ...args, confirmation: preview.confirmation })
  assert.equal(value(), 5)
  assert.deepEqual(result.applied, [field])
  assert.match(result.summary, /已保存：agent-loop:maxParallelToolCalls/)
  assert.doesNotMatch(result.summary, /private config details/)
})

test('a group download stops and reports saved fields if the selection changes mid-write', async () => {
  const fields = ['alpha:enabled', 'beta:enabled']
  const bytes = encodeSnapshot(new Map(fields.map(name => [name, true])), key)
  const writes: string[] = []
  const sync = createSync({
    describe: () => ['alpha', 'beta'].map(ns => ({ ns, value: { enabled: false }, revision: 1 })),
    async mutate(ns) { writes.push(ns) },
  })
  const args = {
    direction: 'pull' as const, url: 'https://example.test/settings.bin', key,
    fields: [], groupRules: ['alpha:*', 'beta:*'],
    checkActive() {
      if (writes.length) throw new SyncError('同步范围已变化。请重新预览。')
    },
    transport: {
      read: async () => ({ bytes, etag: '"1"' }),
      write: async () => assert.fail('pull should not write the remote snapshot'),
    },
  }
  const preview = await sync(args)
  assert.deepEqual(preview.changed, fields)
  const result = await sync({ ...args, confirmation: preview.confirmation })
  assert.deepEqual(writes, ['alpha'])
  assert.deepEqual(result.applied, ['alpha:enabled'])
  assert.match(result.summary, /同步范围已变化。请重新预览。/)
})
