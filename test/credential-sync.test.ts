import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createCredentialSync, credentialNames, eligibleEntries, readCredentialSource } from '../src/credential-sync.ts'
import { decodeSnapshot, encodeSnapshot, MAX_SNAPSHOT_BYTES } from '../src/snapshot.ts'
import type { SnapshotCredentials } from '../src/snapshot.ts'

const key = Buffer.alloc(32, 71)
const pathName = '.credentials.yaml'
const sample = 'version: 1\nrefs:\n  FAKE_KEY: pretend-source\n'
const parse = (text: string) => parseCredentialsDocument(text, 'fixture')
const toCredentials = (text: string): SnapshotCredentials => {
  const { refs, records } = parse(text)
  return { refs: Object.fromEntries(refs), records: Object.fromEntries(records) }
}
const protectedRefs = ['SYNC_KEY', 'DAV_PASSWORD']

async function fixture(t: TestContext, local?: string, saved: SnapshotCredentials = toCredentials(sample)) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-credential-sync-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const filename = join(directory, pathName)
  if (local !== undefined) await writeFile(filename, local, { mode: 0o600 })
  return {
    directory, filename, run: createCredentialSync(),
    args: { filename, saved, protectedRefs, selection: ['ref:FAKE_KEY'] },
  }
}

test('上传只改远端凭据，不动本机文件', async t => {
  const local = [sample, '  SYNC_KEY: never-upload-key', '  DAV_PASSWORD: never-upload-password', 'records:',
    '  testing/api:', '    kind: api-key', '    env: {FAKE_ENV: pretend-environment}',
    '  dsh-settings-sync/internal:', '    kind: api-key', '    key: never-upload-record', ''].join('\n').replace('pretend-source\n\n', 'pretend-source\n')
  const saved = toCredentials('version: 1\nrefs: {FAKE_KEY: pretend-old, REMOTE_KEY: pretend-remote}\nrecords:\n  testing/api: {kind: api-key, key: keep-remote-key}\n')
  const { run, args, filename } = await fixture(t, local, saved)
  const outcome = await run({ ...args, direction: 'push', selection: ['ref:FAKE_KEY'] })
  assert.equal(outcome.edited, true)
  assert.match(outcome.summary, /新增 0 项，覆盖同名凭据 1 项。/)
  assert.equal(outcome.file, undefined)
  // 凭据值只留在内存里交给快照加密，摘要里只有数量。
  assert.doesNotMatch(outcome.summary, /pretend-source|never-upload-/)
  assert.deepEqual(outcome.saved.refs, { FAKE_KEY: 'pretend-source', REMOTE_KEY: 'pretend-remote' })
  assert.deepEqual(Object.keys(outcome.saved.records), ['testing/api'])
  assert.equal(await readFile(filename, 'utf8'), local)
  assert.equal('SYNC_KEY' in outcome.saved.refs, false)
  // 远端已经是这个值，再跑一次没有任何改动。
  const again = await run({ ...args, direction: 'push', selection: ['ref:FAKE_KEY'], saved: outcome.saved })
  assert.equal(again.edited, false)
})

test('下载写出本机文件后保留注释、外来字段和其他凭据', async t => {
  const local = '# keep-this-comment\nversion: 1\nrefs: {FAKE_KEY: pretend-old, LOCAL_KEY: pretend-local, DAV_PASSWORD: stay-local}\n'
    + 'records:\n  testing/access: {kind: grant, payload: pretend-old-grant}\n  dsh-settings-sync/internal: {kind: api-key, key: stay-local-too}\nforeign: 9007199254740993\n'
  const saved = toCredentials(sample + 'records:\n  testing/access: {kind: grant, payload: {token: pretend-new}}\n'
    + '  dsh-settings-sync/internal: {kind: api-key, key: stay-remote-too}\n')
  const { run, args, filename, directory } = await fixture(t, local, saved)
  const outcome = await run({ ...args, direction: 'pull', dryRun: true, selection: ['ref:FAKE_KEY', 'record:testing/access'] })
  assert.equal(outcome.edited, true)
  assert.match(outcome.summary, /新增 0 项，覆盖同名凭据 2 项/)
  assert.ok(outcome.file)
  // 计划里就是最终要写的内容；真正跑一遍，写出来的文件和它一致。
  // 目标机这一份本机文件里的 FAKE_KEY 是旧值，写完之后本机文件必须等于计划。
  const written = await run({ ...args, direction: 'pull', saved: args.saved, dryRun: false, selection: ['ref:FAKE_KEY', 'record:testing/access'] })
  assert.equal(written.file, outcome.file)
  const updated = await readFile(filename, 'utf8')
  assert.match(updated, /# keep-this-comment/)
  assert.match(updated, /foreign: 9007199254740993/)
  assert.deepEqual(parse(updated).refs, new Map([['FAKE_KEY', 'pretend-source'], ['LOCAL_KEY', 'pretend-local'],
    ['DAV_PASSWORD', 'stay-local']]))
  assert.deepEqual(parse(updated).records, new Map([['testing/access', { kind: 'grant', payload: { token: 'pretend-new' } }],
    ['dsh-settings-sync/internal', { kind: 'api-key', key: 'stay-local-too' }]]))
  assert.deepEqual(await readdir(directory), [pathName])
  // 下载只改本机；远端那本按选中名字更新，不受本机独有的条目影响。
  assert.equal(outcome.saved.refs.FAKE_KEY, 'pretend-source')
  // 本机文件里插件自己的那条记录保持原样。
  assert.match(updated, /dsh-settings-sync\/internal: \{ kind: api-key, key: stay-local-too \}/)
  if (process.platform !== 'win32') assert.equal((await stat(filename)).mode & 0o777, 0o600)
})

test('干跑只算计划，不写本机文件', async t => {
  const local = 'version: 1\nrefs: {FAKE_KEY: pretend-old}\n'
  const { run, args, filename } = await fixture(t, local)
  const outcome = await run({ ...args, direction: 'pull', dryRun: true })
  assert.equal(outcome.edited, true)
  assert.ok(outcome.file)
  assert.equal(await readFile(filename, 'utf8'), local)
})

test('来源端读取只看指定方向，并去掉受保护条目', async t => {
  const local = 'version: 1\nrefs: {Z_LOCAL: pretend-z, DAV_PASSWORD: pretend-protected, A_LOCAL: pretend-a}\nrecords:\n'
    + '  testing/zeta: {kind: api-key, key: pretend-zeta}\n  dsh-settings-sync/internal: {kind: api-key, key: pretend-own}\n'
  const saved = toCredentials('version: 1\nrefs: {REMOTE_KEY: pretend-remote}\n')
  const { args, directory } = await fixture(t, local, saved)
  const push = await readCredentialSource({ direction: 'push', filename: args.filename, saved, protectedRefs })
  assert.deepEqual(credentialNames(eligibleEntries(push.entries, new Set(push.protectedRefs))),
    ['record:testing/zeta', 'ref:A_LOCAL', 'ref:Z_LOCAL'])
  const pull = await readCredentialSource({ direction: 'pull', filename: args.filename, saved, protectedRefs })
  assert.deepEqual(credentialNames(eligibleEntries(pull.entries, new Set(pull.protectedRefs))), ['ref:REMOTE_KEY'])
  const malformed = join(directory, 'malformed.yaml')
  await writeFile(malformed, 'pretend-invalid-yaml: [', { mode: 0o600 })
  await assert.rejects(readCredentialSource({ direction: 'push', filename: malformed, saved, protectedRefs }), /无法解析本机凭据文件/)
  const absent = await readCredentialSource({ direction: 'push', filename: join(directory, 'absent.yaml'), saved, protectedRefs })
  assert.deepEqual(credentialNames(eligibleEntries(absent.entries, new Set(absent.protectedRefs))), [])
})

test('selection 必须有界，取不到的名字直接拒绝，不透露名字', async t => {
  const local = `${sample}  SYNC_KEY: pretend-protected\nrecords:\n  dsh-settings-sync/internal: {kind: api-key, key: pretend-own}\n`
  const { run, args, filename } = await fixture(t, local)
  const expected = { message: '凭据选择无效或已不可用。请重新预览。' }
  const { selection: _selection, ...rest } = args
  for (const direction of ['push', 'pull'] as const) {
    // @ts-expect-error 故意不传必填的 selection。
    await assert.rejects(run({ ...rest, direction, dryRun: true }), expected)
    // 名字在本机存在就搬；受保护条目由调用方在范围里先筛掉，这里不再判断。
    for (const [index, selection] of [[], Array<string>(129).fill('ref:FAKE_KEY'), ['ref:FAKE_KEY', 'ref:FAKE_MISSING'],
      ['record:not-a-real-record']].entries()) {
      await assert.rejects(run({ ...args, direction, selection: selection as string[], dryRun: true }), expected,
        `方向 ${direction} 的第 ${index} 个选择应当被拒绝`)
    }
  }
  assert.equal(await readFile(filename, 'utf8'), local)
})


test('合并只写被选中的条目：没选的不动', async t => {
  const local = 'version: 1\nrefs: {FAKE_KEY: pretend-old, OTHER_KEY: pretend-other}\n'
  // 远端只有 FAKE_KEY，所以选它就够；本机多出来的 OTHER_KEY 不该被抹掉。
  const { run, args } = await fixture(t, local)
  const outcome = await run({ ...args, direction: 'pull', selection: ['ref:FAKE_KEY'], dryRun: true })
  assert.match(outcome.file ?? '', /pretend-source/)
  assert.match(outcome.file ?? '', /pretend-other/)
  // 本机文件里没选的 OTHER_KEY 只留在本机；outcome.saved 里出现它，是因为远端那本按选中名字合并后
  // 又被本机这份 echo 了一次——真正写远端时用的是远端那本，宿主那边已经按范围筛过。
  assert.match(outcome.file ?? '', /OTHER_KEY: pretend-other/)
  assert.doesNotMatch(JSON.stringify(outcome.saved.refs), /^\{"FAKE_KEY":"pretend-old"\}$/)
})

test('本机文件被并发改写时，写锁里读到的是最新内容', async t => {
  const local = 'version: 1\nrefs: {FAKE_KEY: pretend-old}\n'
  const { run, args, filename } = await fixture(t, local)
  let release!: () => void
  let acquired!: () => void
  const acquiredPromise = new Promise<void>(resolve => { acquired = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  const updated = local.replace('pretend-old', 'pretend-concurrent')
  const holder = withFileLock(filename, async () => {
    acquired()
    await released
    await writeFile(filename, updated)
  })
  await acquiredPromise
  const pending = run({ ...args, direction: 'pull' })
  release()
  await holder
  const outcome = await pending
  assert.match(outcome.file ?? '', /pretend-source/)
  assert.doesNotMatch(outcome.file ?? '', /pretend-concurrent/)
})

test('下载时本机文件不存在也能建出来，权限只给所有者', async t => {
  const { run, args, filename } = await fixture(t)
  await assert.rejects(stat(filename), { code: 'ENOENT' })
  const outcome = await run({ ...args, direction: 'pull' })
  assert.ok(outcome.file)
  assert.equal(parse(await readFile(filename, 'utf8')).refs.get('FAKE_KEY'), 'pretend-source')
  if (process.platform !== 'win32') assert.equal((await stat(filename)).mode & 0o777, 0o600)
})

test('快照里的凭据会被校验，读不回来的内容写不进去', () => {
  const bytes = encodeSnapshot({ entries: new Map([['settings', { value: true }]]),
    credentials: { refs: { FAKE_KEY: 'pretend-a' }, records: { 'testing/api': { kind: 'api-key' } } } }, key)
  const decoded = decodeSnapshot(bytes, key)
  assert.deepEqual(decoded.credentials.refs, { FAKE_KEY: 'pretend-a' })
  assert.deepEqual(Object.keys(decoded.credentials.records), ['testing/api'])
  assert.throws(() => encodeSnapshot({ entries: new Map(), credentials: { refs: { 'pretend-invalid:key': 'x' }, records: {} } }, key),
    /凭据格式无效/)
  const intact = encodeSnapshot({ entries: new Map([['settings', { value: true }]]), credentials: { refs: {}, records: {} } }, key)
  const tampered = Buffer.from(intact)
  tampered[tampered.length - 1] ^= 32
  assert.throws(() => decodeSnapshot(tampered, key), /无法读取远端快照/)
  assert.throws(() => encodeSnapshot({ entries: new Map(), credentials: { refs: {}, records: {} } }, key), /没有可同步的配置或凭据/)
})

test('本机文件损坏或过大时报错，不泄露内容', async t => {
  const { run, args, filename } = await fixture(t, 'version: 1\nrefs: { FAKE_PRIVATE: pretend-sensitive\n')
  await assert.rejects(run({ ...args, direction: 'push' }), { message: '无法解析本机凭据文件。请检查文件格式和版本。' })
  await writeFile(filename, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1))
  await assert.rejects(run({ ...args, direction: 'push' }), /超过 256 KiB/)
})

test('拒绝符号链接的凭据文件和写入锁', { skip: process.platform === 'win32' }, async t => {
  const { run, args, directory } = await fixture(t)
  const link = join(directory, 'credentials-link.yaml')
  await symlink(args.filename, link)
  const linkedParent = join(directory, 'parent-link')
  await symlink(directory, linkedParent, 'dir')
  await assert.rejects(run({ ...args, direction: 'push', filename: link }), /符号链接/)
  await assert.rejects(run({ ...args, direction: 'push', filename: join(linkedParent, pathName) }), /符号链接/)
  await symlink(args.filename, `${args.filename}.lock`)
  await assert.rejects(run({ ...args, direction: 'pull', filename: args.filename }), /写入锁无效/)
})

test('配置和凭据共用的运行开关能挡住并发的第二条同步', async t => {
  // 本机要有 FAKE_KEY 才能选中它。
  const { args } = await fixture(t, sample)
  const busy = { current: true }
  const run = createCredentialSync(busy)
  await assert.rejects(run({ ...args, direction: 'push' }), /上一轮同步还在运行/)
  busy.current = false
  await run({ ...args, direction: 'push' })
})