import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { backupDomainSpec, createBackupStore } from '../src/backup-store.ts'
import type { BackupInput } from '../src/backup-store.ts'
import { createRestore } from '../src/restore.ts'
import type { RestoreOptions, RestoredChange } from '../src/restore.ts'
import { decodeSnapshot, emptyCredentials, encodeSnapshot } from '../src/snapshot.ts'
import type { SnapshotCredentials } from '../src/snapshot.ts'
import { stripExpressions, stripPaths } from '../src/patch-view.ts'
import type { PatchConfig } from '../src/patch-view.ts'
import type { RemoteSnapshot, SnapshotTransport } from '../src/webdav.ts'
import { openTestStorage } from './storage-fixture.ts'

const key = Buffer.alloc(32, 23)
const scope = JSON.stringify(['https://example.test/sync/dsh-settings.bin', ''])
const snapshot = (entries: Record<string, PatchConfig>, credentials: SnapshotCredentials = emptyCredentials()) =>
  encodeSnapshot({ entries: new Map(Object.entries(entries)), credentials }, key)

async function fixture(t: TestContext, backup: BackupInput, local: Record<string, PatchConfig> = {}, remote: Buffer | null = null) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-settings-restore-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { facility } = await openTestStorage(t)
  const store = createBackupStore(await facility.open(backupDomainSpec('restore_backups')))
  const { id: backupId } = await store.save(key, scope, backup)
  const files = new Map(Object.entries(structuredClone(local)))
  const written: string[] = []
  const busy = { current: false }
  const state = { bytes: remote, etag: '"version-1"' as string | null, writes: 0, precondition: null as RemoteSnapshot | null }
  const transport: SnapshotTransport = {
    read: async () => state.bytes === null ? null : { bytes: state.bytes, etag: state.etag },
    write: async (bytes, previous) => {
      assert.ok(previous)
      assert.equal(previous.etag, state.etag)
      assert.ok(previous.bytes.equals(state.bytes!))
      state.precondition = previous
      state.bytes = bytes
      state.writes++
      state.etag = '"version-2"'
    },
  }
  const args: RestoreOptions = { key, scope, store, backupId, transport, filter: value => value,
    credentialInScope: () => true, access: {
      read: () => new Map([...files].map(([id, config]) => [id, structuredClone(config)])),
      write: async (id, next, expected?: PatchConfig) => {
        assert.deepEqual(files.get(id), expected)
        assert.equal(busy.current, true)
        written.push(id)
        files.set(id, structuredClone(next))
      },
    } }
  const restore = createRestore(busy)
  return { restore, args, files, written, busy, state, directory, backupId, store }
}

const configBackup = (before: PatchConfig, after: PatchConfig): BackupInput => ({
  target: 'local-config', direction: 'pull', changed: 1, entries: [{ id: 'demo', before, after }],
})

test('预览只列受影响的键，确认后恢复，保留新兄弟、仅本机和秘密及表达式', async t => {
  const before = { text: 'fictional-before', group: { removed: true }, unchanged: 'before' }
  const after = { text: 'fictional-after', group: { added: true }, unchanged: 'before' }
  const local = { text: 'fictional-after', group: { added: true, local: 5, later: true }, unchanged: 'changed-later',
    hidden: 'fictional-secret', expr: { __jsExpr: 'fake.expression()' } }
  const { args, restore, files, written, store, busy } = await fixture(t, configBackup(before, after), { demo: local })
  args.filter = value => stripPaths(stripExpressions(value), [['hidden'], ['group', 'local']])
  args.isProtected = (_id, path) => path[0] === 'hidden'
  let observed: readonly RestoredChange[] = []
  let invalidated = 0
  args.beforeWrite = async () => {
    assert.equal(busy.current, true)
    assert.equal(written.length, 0)
    assert.equal((await store.list(key, scope)).backups.length, 2)
    invalidated++
  }
  args.onRestored = (_result, changes) => { observed = changes }
  const preview = await restore(args)
  assert.deepEqual(preview.changed, ['demo:group.added', 'demo:group.removed', 'demo:text'])
  assert.ok(preview.confirmation)
  assert.equal(preview.appliedCount, 0)
  assert.doesNotMatch(JSON.stringify(preview), /fictional-|fake.expression|changed-later/)
  assert.equal(written.length, 0)
  assert.equal((await store.list(key, scope)).backups.length, 1)
  assert.equal(invalidated, 0)
  const result = await restore({ ...args, confirmation: preview.confirmation })
  assert.deepEqual(result.applied, preview.changed)
  assert.equal(result.appliedCount, 3)
  assert.equal(invalidated, 1)
  assert.deepEqual(files.get('demo'), { ...local, text: 'fictional-before', group: { local: 5, later: true, removed: true } })
  assert.deepEqual(observed.map(change => change.direction), ['pull', 'pull', 'pull'])
  const backup = (await store.list(key, scope)).backups.find(item => item.direction === 'restore')!
  const record = await store.read(key, scope, backup.id)
  assert.equal(record.target, 'local-config')
  if (record.target === 'local-config') {
    assert.deepEqual(record.entries[0].before.group, { added: true, later: true })
    assert.deepEqual(record.entries[0].after.group, { later: true, removed: true })
    assert.doesNotMatch(JSON.stringify(record), /fictional-secret|fake.expression/)
  }
  assert.equal(busy.current, false)
  await assert.rejects(restore({ ...args, confirmation: preview.confirmation }), /重新预览/)
  const again = await restore(args)
  assert.equal(again.confirmation, undefined)
  assert.deepEqual(again.changed, [])
})

test('本机预览确认绑定当前状态、实例、备份和过滤结果', async t => {
  const { args, restore, files, written, store } = await fixture(t, configBackup({ x: 1 }, { x: 2 }), { demo: { x: 2, unrelated: true } })
  const first = await restore(args)
  assert.ok(first.confirmation)
  await assert.rejects(createRestore()({ ...args, confirmation: first.confirmation }), /重新预览/)
  const another = await store.save(key, scope, configBackup({ x: 1 }, { x: 2 }))
  await assert.rejects(restore({ ...args, backupId: another.id, confirmation: first.confirmation }), /重新预览/)
  files.set('demo', { x: 2, unrelated: false })
  await assert.rejects(restore({ ...args, confirmation: first.confirmation }), /重新预览/)
  const second = await restore(args)
  await assert.rejects(restore({ ...args, confirmation: second.confirmation, filter: value => stripPaths(value, [['unrelated']]) }), /重新预览/)
  files.set('demo', { x: 3 })
  await assert.rejects(restore(args), /重新预览/)
  assert.deepEqual(written, [])
})

test('本机恢复拒绝当前被排除的叶子、静态秘密、表达式和缺失条目', async t => {
  const { args, restore, files, written } = await fixture(t, configBackup({ x: 1 }, { x: 2 }), { demo: { x: 2 } })
  await assert.rejects(restore({ ...args, filter: () => ({}) }), /不参与同步|受保护/)
  await assert.rejects(restore({ ...args, isProtected: () => true }), /受保护/)
  files.delete('demo')
  await assert.rejects(restore(args), /本机没有/)
  assert.deepEqual(written, [])
  const nested = await fixture(t, configBackup({ group: { x: 1 } }, { group: { x: 2 } }),
    { demo: { group: { x: 2, expr: { __jsExpr: 'fake.expression()' } } } })
  await assert.rejects(nested.restore(nested.args), /受保护/)
  assert.deepEqual(nested.written, [])
})

test('对象和标量互换只覆盖与备份一致的整组，不删除新兄弟', async t => {
  const { args, restore, files, written } = await fixture(t, configBackup({ group: 1 }, { group: { x: 2 } }),
    { demo: { group: { x: 2, later: 3 } } })
  await assert.rejects(restore(args), /重新预览/)
  files.set('demo', { group: { x: 2 } })
  const preview = await restore(args)
  assert.deepEqual(preview.changed, ['demo:group', 'demo:group.x'])
  const done = await restore({ ...args, confirmation: preview.confirmation })
  assert.deepEqual(done.applied, preview.changed)
  assert.deepEqual(files.get('demo'), { group: 1 })
  assert.deepEqual(written, ['demo'])
  const reverse = await fixture(t, configBackup({ group: { x: 2 } }, { group: 1 }), { demo: { group: 1 } })
  const reversed = await reverse.restore(reverse.args)
  await reverse.restore({ ...reverse.args, confirmation: reversed.confirmation })
  assert.deepEqual(reverse.files.get('demo'), { group: { x: 2 } })
  const deleted = await fixture(t, configBackup({ group: { x: 2 } }, {}), { demo: { group: 3 } })
  await assert.rejects(deleted.restore(deleted.args), /重新预览/)
})

test('部分写入报告实际保存项，失败的写入仍先保存备份', async t => {
  const { restore, args, files, store } = await fixture(t, { target: 'local-config', direction: 'auto', changed: 2, entries: [
    { id: 'b', before: { x: 1 }, after: { x: 2 } }, { id: 'a', before: { x: 1 }, after: { x: 2 } },
  ] }, { a: { x: 2 }, b: { x: 2 } })
  const write = args.access.write
  args.access.write = async (id, next, expected?: PatchConfig) => {
    assert.equal((await store.list(key, scope)).backups.length, id === 'a' ? 2 : 3)
    if (id === 'b') throw new Error('fictional private details')
    return write(id, next, expected)
  }
  let history: readonly RestoredChange[] = []
  args.onRestored = (_result, changes) => { history = changes }
  const preview = await restore(args)
  const done = await restore({ ...args, confirmation: preview.confirmation })
  assert.equal(done.failed, true)
  assert.deepEqual(done.changed, ['a:x', 'b:x'])
  assert.deepEqual(done.applied, ['a:x'])
  assert.equal(done.appliedCount, 1)
  assert.deepEqual(history.map(change => change.id), ['a'])
  assert.deepEqual([...files], [['a', { x: 1 }], ['b', { x: 2 }]])
  assert.doesNotMatch(done.summary, /private details/)
})

test('备份失败或保存备份期间原配置变化均不写目标', async t => {
  const { restore, args, files, written, store } = await fixture(t, configBackup({ x: 1 }, { x: 2 }), { demo: { x: 2 } })
  const preview = await restore(args)
  const failed = await restore({ ...args, confirmation: preview.confirmation, store: { ...store, save: async () => { throw new Error('save failed') } } })
  assert.equal(failed.failed, true)
  assert.equal(failed.appliedCount, 0)
  const raced = await restore({ ...args, confirmation: preview.confirmation, beforeWrite: () => { files.set('demo', { x: 3 }) } })
  assert.equal(raced.failed, true)
  assert.match(raced.summary, /重新预览/)
  assert.deepEqual(written, [])
})

test('远端恢复校验旧快照与当前版本，实际写入前保存新的完整加密备份', async t => {
  const oldBytes = snapshot({ demo: { x: 'fictional-old' } }, { refs: { FAKE_SECRET: 'fictional-old-value' }, records: {} })
  const currentBytes = snapshot({ demo: { x: 'fictional-new' } }, { refs: { FAKE_SECRET: 'fictional-new-value' }, records: {} })
  const { restore, args, state, store, busy } = await fixture(t, { target: 'remote', direction: 'push', changed: 2, before: oldBytes, after: currentBytes }, {}, currentBytes)
  let decorated = 0
  args.decorateRemote = ({ before, after, changed }) => {
    assert.equal(busy.current, true)
    assert.equal(before.entries.get('demo')?.x, 'fictional-new')
    assert.equal(changed, 2)
    decorated++
    return encodeSnapshot(after, key)
  }
  args.beforeWrite = async () => { assert.equal((await store.list(key, scope)).backups.length, 2); assert.equal(state.writes, 0) }
  const preview = await restore(args)
  assert.deepEqual(preview.changed, ['demo:x', '凭据文件'])
  assert.deepEqual(preview.credentialCounts, { changed: 1 })
  assert.doesNotMatch(JSON.stringify(preview), /fictional-|FAKE_SECRET/)
  assert.equal(decorated, 0)
  assert.equal(state.writes, 0)
  state.etag = '"version-later"'
  await assert.rejects(restore({ ...args, confirmation: preview.confirmation }), /重新预览/)
  const renewed = await restore(args)
  const applied = await restore({ ...args, confirmation: renewed.confirmation })
  assert.deepEqual(applied.applied, renewed.changed)
  assert.equal(applied.appliedCount, 2)
  assert.equal(decorated, 1)
  assert.equal(state.writes, 1)
  assert.equal(state.precondition?.etag, '"version-later"')
  assert.deepEqual(decodeSnapshot(state.bytes!, key).entries, decodeSnapshot(oldBytes, key).entries)
  const newBackup = (await store.list(key, scope)).backups.find(item => item.direction === 'restore')!
  const record = await store.read(key, scope, newBackup.id)
  assert.equal(record.target, 'remote')
  if (record.target === 'remote') { assert.deepEqual(record.before, currentBytes); assert.deepEqual(record.after, state.bytes) }
  await assert.rejects(restore(args), /重新预览/)
})

test('远端拒绝弱版本、后续上传、缺失旧快照、受保护字段及凭据', async t => {
  const before = snapshot({ demo: { x: 1 } }, { refs: { FAKE: 'fictional-old' }, records: {} })
  const after = snapshot({ demo: { x: 2 } }, { refs: { FAKE: 'fictional-new' }, records: {} })
  const { args, restore, state } = await fixture(t, { target: 'remote', direction: 'push', changed: 2, before, after }, {}, after)
  state.etag = 'W/"1"'
  await assert.rejects(restore(args), /强 ETag/)
  state.etag = '"1"'
  await assert.rejects(restore({ ...args, filter: (_value, id) => id === 'demo' ? {} : _value }), /受保护/)
  await assert.rejects(restore({ ...args, credentialInScope: () => false }), /受保护/)
  state.bytes = snapshot({ demo: { x: 2 } }, { refs: { FAKE: 'fictional-new' }, records: {} })
  await assert.rejects(restore(args), /重新预览/)
  assert.equal(state.writes, 0)
  const first = await fixture(t, { target: 'remote', direction: 'push', changed: 2, before: null, after }, {}, after)
  await assert.rejects(first.restore(first.args), /不支持删除整个远端文件/)
})

test('远端历史装饰不能改变已确认的配置或凭据', async t => {
  const before = snapshot({ demo: { x: 1 } })
  const after = snapshot({ demo: { x: 2 } })
  const { args, restore, state } = await fixture(t, { target: 'remote', direction: 'push', changed: 1, before, after }, {}, after)
  const preview = await restore(args)
  const done = await restore({ ...args, confirmation: preview.confirmation, decorateRemote: ({ after }) => {
    after.entries.set('demo', { x: 3 })
    return encodeSnapshot(after, key)
  } })
  assert.equal(done.failed, true)
  assert.equal(state.writes, 0)
})

test('远端恢复重新检查同步范围，旧密文损坏或没有实际写后文件时拒绝', async t => {
  const before = snapshot({ demo: { x: 1 } })
  const after = snapshot({ demo: { x: 2 } })
  const stateful = await fixture(t, { target: 'remote', direction: 'push', changed: 1, before, after }, {}, after)
  let allow = true
  stateful.args.filter = value => allow ? value : {}
  const preview = await stateful.restore(stateful.args)
  const stopped = await stateful.restore({ ...stateful.args, confirmation: preview.confirmation, beforeWrite: () => { allow = false } })
  assert.equal(stopped.failed, true)
  assert.equal(stateful.state.writes, 0)
  const corrupt = Buffer.from(before)
  corrupt[corrupt.length - 1] ^= 1
  const invalid = await fixture(t, { target: 'remote', direction: 'push', changed: 1, before: corrupt, after }, {}, after)
  await assert.rejects(invalid.restore(invalid.args), /无法读取远端快照/)
  const noAfter = await fixture(t, { target: 'remote', direction: 'push', changed: 1, before, after: null })
  await assert.rejects(noAfter.restore(noAfter.args), /没有写入后的远端快照/)
})

test('本机凭据恢复只有数量与占位，预览不写，备份在文件锁内完成', async t => {
  const before = 'version: 1\nrefs: {FICTIONAL_KEY: pretend-old}\n'
  const after = 'version: 1\nrefs: {FICTIONAL_KEY: pretend-new, FICTIONAL_ADDED: pretend-added}\n'
  const { args, restore, store, directory, busy } = await fixture(t, { target: 'local-credentials', direction: 'pull', changed: 2, before, after })
  const filename = join(directory, 'credentials.yaml')
  await writeFile(filename, after, { mode: 0o600 })
  args.credentialFilename = filename
  args.beforeWrite = async () => {
    assert.equal(busy.current, true)
    assert.ok((await stat(`${filename}.lock`)).isFile())
    assert.equal((await store.list(key, scope)).backups.length, 2)
    assert.equal(await readFile(filename, 'utf8'), after)
  }
  const preview = await restore(args)
  assert.deepEqual(preview.changed, ['凭据文件'])
  assert.deepEqual(preview.credentialCounts, { changed: 2 })
  assert.doesNotMatch(JSON.stringify(preview), /FICTIONAL_|pretend-/)
  assert.equal(await readFile(filename, 'utf8'), after)
  await assert.rejects(restore({ ...args, credentialInScope: name => name !== 'ref:FICTIONAL_ADDED' }), /受保护/)
  const done = await restore({ ...args, confirmation: preview.confirmation })
  assert.equal(done.appliedCount, 2)
  assert.deepEqual(done.applied, ['凭据文件'])
  assert.equal(await readFile(filename, 'utf8'), before)
  assert.doesNotMatch(JSON.stringify(done), /FICTIONAL_|pretend-/)
  assert.equal((await restore(args)).confirmation, undefined)
  await assert.rejects(restore({ ...args, credentialInScope: () => false }), /受保护/)
})

test('本机凭据在确认之前或备份之后被修改则拒绝覆盖', async t => {
  const before = 'version: 1\nrefs: {FICTIONAL_KEY: pretend-old}\n'
  const after = 'version: 1\nrefs: {FICTIONAL_KEY: pretend-new}\n'
  const later = 'version: 1\nrefs: {FICTIONAL_KEY: pretend-later}\n'
  const { args, restore, directory } = await fixture(t, { target: 'local-credentials', direction: 'pull', changed: 1, before, after })
  const filename = join(directory, 'credentials.yaml')
  args.credentialFilename = filename
  await writeFile(filename, after, { mode: 0o600 })
  const preview = await restore(args)
  await writeFile(filename, later, { mode: 0o600 })
  await assert.rejects(restore({ ...args, confirmation: preview.confirmation }), /重新预览/)
  assert.equal(await readFile(filename, 'utf8'), later)
  await writeFile(filename, after, { mode: 0o600 })
  const result = await restore({ ...args, confirmation: preview.confirmation, beforeWrite: () => writeFile(filename, later, { mode: 0o600 }) })
  assert.equal(result.failed, true)
  assert.deepEqual(result.applied, [])
  assert.equal(await readFile(filename, 'utf8'), later)
})

test('首次写入凭据的备份恢复为空凭据文件，缺少写后原文则拒绝', async t => {
  const after = 'version: 1\nrefs: {FICTIONAL_KEY: pretend-new}\n'
  const { args, restore, directory } = await fixture(t, { target: 'local-credentials', direction: 'pull', changed: 1, before: null, after })
  const filename = join(directory, 'credentials.yaml')
  args.credentialFilename = filename
  await writeFile(filename, after, { mode: 0o600 })
  const preview = await restore(args)
  const result = await restore({ ...args, confirmation: preview.confirmation })
  assert.equal(result.appliedCount, 1)
  assert.equal(await readFile(filename, 'utf8'), 'version: 1\nrefs: {}\nrecords: {}\n')
  const invalid = await fixture(t, { target: 'local-credentials', direction: 'pull', changed: 1, before: after, after: null })
  await assert.rejects(invalid.restore({ ...invalid.args, credentialFilename: filename }), /没有写入后的本机凭据文件/)
})

test('共享运行锁拒绝同时操作，并在异常后释放', async t => {
  const { args, restore, busy } = await fixture(t, configBackup({ x: 1 }, { x: 2 }), { demo: { x: 2 } })
  busy.current = true
  await assert.rejects(restore(args), /仍在运行/)
  assert.equal(busy.current, true)
  busy.current = false
  await assert.rejects(restore({ ...args, backupId: 'invalid' }), /ID 无效/)
  assert.equal(busy.current, false)
  assert.ok((await restore(args)).confirmation)
})
