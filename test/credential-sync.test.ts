import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createCredentialSync, decodeCredentialSnapshot, encodeCredentialSnapshot, listCredentialEntries } from '../src/credential-sync.ts'
import { encodeSnapshot, MAX_SNAPSHOT_BYTES } from '../src/snapshot.ts'
import type { RemoteSnapshot, SnapshotTransport } from '../src/webdav.ts'

const key = Buffer.alloc(32, 71)
const marker = ['凭据文件']
const pathName = '.credentials.yaml'
const sample = 'version: 1\nrefs:\n  FAKE_KEY: pretend-source\n'
const parse = (text: string) => parseCredentialsDocument(text, 'fixture')
const snapshot = (text = sample, etag = '"v1"'): RemoteSnapshot => ({ bytes: encodeCredentialSnapshot(parse(text), key), etag })

async function fixture(t: TestContext, local?: string, remote: RemoteSnapshot | null = null) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-credential-sync-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const filename = join(directory, pathName)
  if (local !== undefined) await writeFile(filename, local, { mode: 0o600 })
  let writes = 0
  const transport: SnapshotTransport = {
    async read() { return remote },
    async write(bytes, previous) {
      assert.equal(previous, remote)
      remote = { bytes, etag: `"write-${++writes}"` }
    },
  }
  return {
    directory, filename, run: createCredentialSync(), readRemote: () => remote, writes: () => writes,
    setRemote: (next: RemoteSnapshot | null) => { remote = next },
    args: { url: 'https://dav.example.test/credentials.bin', username: 'fixture-user', transport, key, filename,
      protectedRefs: ['SYNC_KEY', 'DAV_PASSWORD'], channel: 'web', selection: ['ref:FAKE_KEY'] },
  }
}

test('push previews only counts and merges selected credentials into encrypted remote data', async t => {
  const local = [sample, '  SYNC_KEY: never-upload-key', '  DAV_PASSWORD: never-upload-password', 'records:',
    '  testing/api:', '    kind: api-key', '    env: {FAKE_ENV: pretend-environment}',
    '  testing/access:', '    kind: grant', '    payload: {token: pretend-token, scopes: [read, write]}',
    '  dsh-settings-sync/internal:', '    kind: api-key', '    key: never-upload-record', 'foreign: ignore-source-field', ''].join('\n').replace('pretend-source\n\n', 'pretend-source\n')
  const remote = snapshot('version: 1\nrefs: {FAKE_KEY: pretend-old, REMOTE_KEY: pretend-remote, SYNC_KEY: old-protected}\nrecords:\n  testing/api: {kind: api-key, key: keep-remote-key}\n  dsh-settings-sync/internal: {kind: api-key, key: keep-own-record}\n')
  const { run, args, writes, readRemote, filename } = await fixture(t, local, remote)
  const push = { ...args, direction: 'push' as const, selection: ['ref:FAKE_KEY', 'record:testing/access'] }
  const preview = await run(push)
  assert.deepEqual(preview.changed, marker)
  assert.deepEqual(preview.applied, [])
  assert.deepEqual(preview.credentialCounts, { added: 1, replaced: 1 })
  assert.match(preview.summary, /新增 1 项，覆盖同名凭据 1 项。/)
  assert.doesNotMatch(JSON.stringify(preview), /FAKE_KEY|testing\/access|pretend-|never-upload-/)
  assert.equal(writes(), 0)
  assert.ok(preview.confirmation)
  const applied = await run({ ...push, confirmation: preview.confirmation })
  assert.deepEqual(applied.applied, marker)
  assert.equal(writes(), 1)
  assert.equal(await readFile(filename, 'utf8'), local)
  const bytes = readRemote()!.bytes
  for (const text of ['pretend-source', 'FAKE_KEY', 'pretend-token', 'ignore-source-field']) {
    assert.equal(bytes.includes(text), false)
  }
  const saved = decodeCredentialSnapshot(bytes, key)
  const previous = decodeCredentialSnapshot(remote.bytes, key)
  assert.deepEqual(saved.refs, new Map([...previous.refs, ['FAKE_KEY', 'pretend-source']]))
  assert.deepEqual(saved.records, new Map([...previous.records, ['testing/access', parse(local).records.get('testing/access')!]]))
  assert.deepEqual((await run(push)).changed, [])
})

test('pull preserves protected and local-only entries and atomically updates refs and records', async t => {
  const local = '# keep-this-comment\nversion: 1\nrefs: {FAKE_KEY: pretend-old, LOCAL_KEY: pretend-local, DAV_PASSWORD: stay-local}\n' +
    'records:\n  testing/access: {kind: grant, payload: pretend-old-grant}\n' +
    '  dsh-settings-sync/internal: {kind: api-key, key: stay-local-too}\nforeign: 9007199254740993\n'
  const remote = snapshot(sample + '  REMOTE_KEY: pretend-remote\n  LOCAL_KEY: stay-remote-local-key\n  DAV_PASSWORD: stay-remote\nrecords:\n' +
    '  testing/access: {kind: grant, payload: {token: pretend-new}}\n' +
    '  dsh-settings-sync/internal: {kind: api-key, key: stay-remote-too}\n')
  const { run, args, filename, directory, writes } = await fixture(t, local, remote)
  const pull = { ...args, direction: 'pull' as const, selection: ['ref:FAKE_KEY', 'record:testing/access'] }
  const preview = await run(pull)
  assert.deepEqual(preview.changed, marker)
  assert.deepEqual(preview.applied, [])
  assert.match(preview.summary, /新增 0 项，覆盖同名凭据 2 项/)
  assert.doesNotMatch(JSON.stringify(preview), /FAKE_KEY|pretend-|stay-/)
  assert.equal(await readFile(filename, 'utf8'), local)
  assert.ok(preview.confirmation)
  assert.deepEqual((await run({ ...pull, confirmation: preview.confirmation })).applied, marker)
  const updated = await readFile(filename, 'utf8')
  assert.match(updated, /# keep-this-comment/)
  assert.match(updated, /foreign: 9007199254740993/)
  assert.deepEqual(parse(updated).refs, new Map([['FAKE_KEY', 'pretend-source'], ['LOCAL_KEY', 'pretend-local'],
    ['DAV_PASSWORD', 'stay-local']]))
  assert.deepEqual(parse(updated).records, new Map([['testing/access', { kind: 'grant', payload: { token: 'pretend-new' } }],
    ['dsh-settings-sync/internal', { kind: 'api-key', key: 'stay-local-too' }]]))
  assert.equal(writes(), 0)
  assert.deepEqual(await readdir(directory), [pathName])
  if (process.platform !== 'win32') assert.equal((await stat(filename)).mode & 0o777, 0o600)
  assert.deepEqual((await run(pull)).changed, [])
})

test('name listing reads only the selected source and sorts eligible names without values', async t => {
  const local = 'version: 1\nrefs: {Z_LOCAL: pretend-z, DAV_PASSWORD: pretend-protected, A_LOCAL: pretend-a}\nrecords:\n' +
    '  testing/zeta: {kind: api-key, key: pretend-zeta}\n  dsh-settings-sync/internal: {kind: api-key, key: pretend-own}\n'
  const remote = snapshot('version: 1\nrefs: {SYNC_KEY: pretend-protected, REMOTE_KEY: pretend-remote}\nrecords:\n' +
    '  testing/alpha: {kind: grant, payload: pretend-alpha}\n  dsh-settings-sync/internal: {kind: api-key, key: pretend-own}\n')
  const { args, directory, writes, setRemote } = await fixture(t, local, remote)
  const transport = { ...args.transport, async read() { assert.fail('push listing contacted the remote') } }
  assert.deepEqual(await listCredentialEntries({ ...args, direction: 'push', transport }),
    ['record:testing/zeta', 'ref:A_LOCAL', 'ref:Z_LOCAL'])
  const unreadableLocal = join(directory, 'malformed.yaml')
  await writeFile(unreadableLocal, 'pretend-invalid-yaml: [', { mode: 0o600 })
  const pull = { ...args, direction: 'pull' as const, filename: unreadableLocal }
  assert.deepEqual(await listCredentialEntries(pull), ['record:testing/alpha', 'ref:REMOTE_KEY'])
  setRemote(null)
  assert.deepEqual(await listCredentialEntries(pull), [])
  assert.deepEqual(await listCredentialEntries({ ...args, direction: 'push', filename: join(directory, 'absent.yaml') }), [])
  assert.equal(writes(), 0)
})

test('sync requires an explicit bounded selection and rejects unavailable names without disclosing them', async t => {
  const local = `${sample}  SYNC_KEY: pretend-protected\nrecords:\n  dsh-settings-sync/internal: {kind: api-key, key: pretend-own}\n`
  const { run, args, writes, filename, setRemote } = await fixture(t, local, snapshot(local))
  const { selection: _selection, ...rest } = args
  const expected = { message: '凭据选择无效或已不可用。请重新列出并选择凭据。' }
  for (const direction of ['push', 'pull'] as const) {
    // @ts-expect-error Deliberately omit the required selection.
    await assert.rejects(run({ ...rest, direction }), expected)
    for (const selection of [[], Array<string>(129).fill('ref:FAKE_KEY'), ['ref:FAKE_KEY', 'ref:FAKE_MISSING'],
      ['ref:SYNC_KEY'], ['record:dsh-settings-sync/internal']]) {
      await assert.rejects(run({ ...args, direction, selection }), expected)
    }
  }
  setRemote(null)
  await assert.rejects(run({ ...args, direction: 'pull' }), expected)
  assert.equal(writes(), 0)
  assert.equal(await readFile(filename, 'utf8'), local)
})

test('confirmation rejects any added, removed or substituted selection and accepts reordered duplicates', async t => {
  const local = `${sample}  SECOND_KEY: pretend-second\n  THIRD_KEY: pretend-third\n`
  const { run, args, writes, readRemote } = await fixture(t, local)
  const push = { ...args, direction: 'push' as const, selection: ['ref:FAKE_KEY', 'ref:SECOND_KEY'] }
  const { confirmation } = await run(push)
  assert.ok(confirmation)
  for (const selection of [['ref:FAKE_KEY'], ['ref:FAKE_KEY', 'ref:SECOND_KEY', 'ref:THIRD_KEY'],
    ['ref:FAKE_KEY', 'ref:THIRD_KEY']]) {
    await assert.rejects(run({ ...push, selection, confirmation }), /请重新预览/)
  }
  assert.equal(writes(), 0)
  const selection = ['ref:SECOND_KEY', 'ref:FAKE_KEY', 'ref:SECOND_KEY']
  assert.deepEqual((await run({ ...push, selection, confirmation })).applied, marker)
  assert.deepEqual(decodeCredentialSnapshot(readRemote()!.bytes, key).refs,
    new Map([['FAKE_KEY', 'pretend-source'], ['SECOND_KEY', 'pretend-second']]))
})

test('the confirmation binds all local bytes, both remote bytes and version, path, target, channel and direction', async t => {
  const remote = snapshot('version: 1\nrefs: {FAKE_KEY: pretend-other}\n')
  const { run, args, filename, directory, setRemote, writes } = await fixture(t, sample, remote)
  const push = { ...args, direction: 'push' as const }
  const { confirmation } = await run(push)
  assert.ok(confirmation)
  const confirm = { ...push, confirmation }
  const alternate = join(directory, 'alternative.yaml')
  await writeFile(alternate, sample, { mode: 0o600 })
  for (const changed of [{ direction: 'pull' as const }, { url: 'https://dav.example.test/elsewhere.bin' },
    { username: 'alternate-user' }, { channel: 'auto' }, { filename: alternate }, { protectedRefs: ['OTHER_KEY'] },
    { key: Buffer.alloc(32, 80) }, { confirmation: '' }]) {
    await assert.rejects(run({ ...confirm, ...changed }), /请重新预览/)
  }
  await writeFile(filename, `${sample}# unrelated comment\n`)
  await assert.rejects(run(confirm), /请重新预览/)
  await writeFile(filename, sample)
  setRemote({ ...remote, etag: '"v2"' })
  await assert.rejects(run(confirm), /请重新预览/)
  setRemote(snapshot('version: 1\nrefs: {FAKE_KEY: pretend-other}\n'))
  await assert.rejects(run(confirm), /请重新预览/)
  assert.equal(writes(), 0)
})

test('confirmed pull waits for the official writer lock and rejects a file rewritten during the wait', async t => {
  const { run, args, filename } = await fixture(t, sample, snapshot('version: 1\nrefs: {FAKE_KEY: pretend-other}\n'))
  const pull = { ...args, direction: 'pull' as const }
  const { confirmation } = await run(pull)
  assert.ok(confirmation)
  let markAcquired!: () => void
  let release!: () => void
  const acquired = new Promise<void>(resolve => { markAcquired = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  const updated = sample.replace('pretend-source', 'pretend-concurrent')
  const holder = withFileLock(filename, async () => {
    markAcquired()
    await released
    await writeFile(filename, updated)
  })
  await acquired
  const pending = assert.rejects(run({ ...pull, confirmation }), /请重新预览/)
  release()
  await holder
  await pending
  assert.equal(await readFile(filename, 'utf8'), updated)
})

test('the confirmed pull reads the network before taking the local writer lock', async t => {
  const remote = snapshot()
  const { run, args, filename } = await fixture(t, undefined, remote)
  const pull = { ...args, direction: 'pull' as const, transport: {
    ...args.transport,
    read: () => withFileLock(filename, async () => remote, { waitMs: 100 }),
  } }
  const { confirmation } = await run(pull)
  assert.ok(confirmation)
  assert.deepEqual((await run({ ...pull, confirmation })).applied, marker)
})

test('pull creates a missing private credentials file after confirmation', async t => {
  const { run, args, filename } = await fixture(t, undefined, snapshot())
  const pull = { ...args, direction: 'pull' as const }
  const { confirmation } = await run(pull)
  assert.ok(confirmation)
  await assert.rejects(stat(filename), { code: 'ENOENT' })
  assert.deepEqual((await run({ ...pull, confirmation })).applied, marker)
  assert.equal(parse(await readFile(filename, 'utf8')).refs.get('FAKE_KEY'), 'pretend-source')
  if (process.platform !== 'win32') assert.equal((await stat(filename)).mode & 0o777, 0o600)
})

test('snapshots are separate from settings, authenticated, bounded and error text omits plaintext', () => {
  const a = snapshot().bytes
  const b = snapshot().bytes
  assert.notDeepEqual(a, b)
  const tampered = Buffer.from(a)
  tampered[tampered.length - 1] ^= 32
  const expected = { message: '无法读取远端凭据快照。请检查同步密钥和快照格式。' }
  assert.throws(() => decodeCredentialSnapshot(tampered, key), expected)
  assert.throws(() => decodeCredentialSnapshot(a, Buffer.alloc(32)), expected)
  assert.throws(() => decodeCredentialSnapshot(encodeSnapshot(new Map([['settings', { value: true }]]), key), key), expected)
  assert.throws(() => decodeCredentialSnapshot(Buffer.alloc(MAX_SNAPSHOT_BYTES + 1), key), expected)
  assert.throws(() => encodeCredentialSnapshot({ refs: new Map([['pretend-invalid:key', 'fake-private']]), records: new Map() }, key), expected)
})

test('invalid local data and oversized local files fail without quoting names or values', async t => {
  const { run, args, filename } = await fixture(t, 'version: 1\nrefs: { FAKE_PRIVATE: pretend-sensitive\n', snapshot())
  const push = { ...args, direction: 'push' as const }
  await assert.rejects(run(push), { message: '无法解析本机凭据文件。请检查文件格式和版本。' })
  await writeFile(filename, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1))
  await assert.rejects(run(push), /超过 256 KiB/)
})

test('refuses credential file and directory symlinks and a symlink at the writer lock', { skip: process.platform === 'win32' }, async t => {
  const { run, args, directory } = await fixture(t, sample, snapshot())
  const link = join(directory, 'credentials-link.yaml')
  await symlink(args.filename, link)
  const linkedParent = join(directory, 'parent-link')
  await symlink(directory, linkedParent, 'dir')
  const push = { ...args, direction: 'push' as const }
  await assert.rejects(run({ ...push, filename: link }), /符号链接/)
  await assert.rejects(run({ ...push, filename: join(linkedParent, pathName) }), /符号链接/)
  const pull = { ...args, direction: 'pull' as const, filename: join(directory, 'absent.yaml') }
  const { confirmation } = await run(pull)
  assert.ok(confirmation)
  await symlink(args.filename, `${pull.filename}.lock`)
  await assert.rejects(run({ ...pull, confirmation }), /写入锁无效/)
})

test('push requires a strong remote version and cancellation leaves both stores untouched', async t => {
  const { run, args, writes, setRemote, filename } = await fixture(t, sample, { ...snapshot('version: 1\n'), etag: 'W/"weak"' })
  const push = { ...args, direction: 'push' as const }
  await assert.rejects(run(push), /强 ETag/)
  setRemote(null)
  const { confirmation } = await run(push)
  assert.ok(confirmation)
  await assert.rejects(run({ ...push, confirmation, signal: AbortSignal.abort('pretend-sensitive-abort') }), /已取消/)
  assert.equal(writes(), 0)
  assert.equal(await readFile(filename, 'utf8'), sample)
})

test('同步范围之外的名字即使被点名也不搬，范围名单和勾选一起决定搬什么', async t => {
  const local = [sample, '  SECOND_KEY: pretend-second', 'records:',
    '  testing/api: {kind: api-key, key: pretend-key}', ''].join('\n').replace('pretend-source\n\n', 'pretend-source\n')
  const { run, args, writes, readRemote } = await fixture(t, local)
  const push = { ...args, direction: 'push' as const, selection: ['ref:FAKE_KEY', 'ref:SECOND_KEY'] }
  // 只允许 FAKE_KEY 进同步范围；SECOND_KEY 虽被选中，但不在范围内。
  await assert.rejects(run({ ...push, eligible: new Set(['ref:FAKE_KEY']) }), /选择无效或已不可用/)
  const preview = await run({ ...push, eligible: new Set(['ref:FAKE_KEY', 'ref:SECOND_KEY']) })
  assert.ok(preview.confirmation)
  await run({ ...push, eligible: new Set(['ref:FAKE_KEY', 'ref:SECOND_KEY']), confirmation: preview.confirmation })
  assert.equal(writes(), 1)
  const saved = decodeCredentialSnapshot(readRemote()!.bytes, key)
  assert.deepEqual([...saved.refs.keys()].sort(), ['FAKE_KEY', 'SECOND_KEY'])
})

test('统一同步传入摘要写法时，预览里的计数由它决定', async t => {
  const { run, args } = await fixture(t, sample)
  const push = { ...args, direction: 'push' as const, selection: ['ref:FAKE_KEY'],
    describe: ({ added, replaced }: { added: number; replaced: number }) => `凭据：新增 ${added} 项，覆盖同名凭据 ${replaced} 项。` }
  const preview = await run(push)
  assert.match(preview.summary, /凭据：新增 1 项，覆盖同名凭据 0 项。/)
  assert.equal(preview.credentialCounts, undefined)
})

test('配置和凭据共用的运行开关能挡住并发的第二条同步', async t => {
  const { args } = await fixture(t, sample)
  const busy = { current: false }
  const run = createCredentialSync(busy)
  busy.current = true
  await assert.rejects(run({ ...args, direction: 'push' as const, selection: ['ref:FAKE_KEY'] }), /上一轮同步还在运行/)
  busy.current = false
})
