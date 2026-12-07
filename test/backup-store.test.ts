import assert from 'node:assert/strict'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createBackupStore, MAX_BACKUP_BYTES, MAX_BACKUP_RECORDS, MAX_BACKUP_TOTAL_BYTES } from '../src/backup-store.ts'
import type { BackupInput } from '../src/backup-store.ts'
import { encodeSnapshot, emptyCredentials, MAX_SNAPSHOT_BYTES } from '../src/snapshot.ts'

const key = Buffer.alloc(32, 81)
const otherKey = Buffer.alloc(32, 82)
const scope = JSON.stringify(['https://example.test/dav/dsh-settings-sync/dsh-settings.bin', 'fake-user'])
const otherScope = JSON.stringify(['https://other.example.test/dsh-settings-sync/dsh-settings.bin', 'fake-user'])
const configBackup: BackupInput = { direction: 'pull', target: 'local-config', changed: 3, entries: [
  { id: 'settings', before: { group: { text: 'pretend-original', array: [1, null] } }, after: { group: { text: 'pretend-new' } } },
  { id: '@fake/plugin', before: {}, after: { enabled: false } },
] }
const credentialsBackup: BackupInput = { direction: 'pull', target: 'local-credentials', changed: 1, before: null,
  after: '# fake comment\nversion: 1\nrefs: {FAKE_KEY: pretend-private-value}\n' }

async function fixture(t: TestContext) {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'dsh-backup-store-test-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const directory = join(parent, 'nested', 'backups')
  return { parent, directory, store: createBackupStore(directory) }
}

async function files(directory: string) {
  return (await readdir(directory)).map(name => join(directory, name))
}

test('本机配置和凭据只保存在加密文件，列表不返回原值', async t => {
  const { directory, store } = await fixture(t)
  assert.deepEqual(await store.list(key, scope), { backups: [], unavailable: 0 })
  await assert.rejects(stat(directory), { code: 'ENOENT' })
  const config = await store.save(key, scope, configBackup)
  const credentials = await store.save(key, scope, credentialsBackup)
  const listed = await store.list(key, scope)
  assert.deepEqual(new Set(listed.backups), new Set([config, credentials]))
  assert.equal(listed.unavailable, 0)
  for (const info of listed.backups) {
    assert.deepEqual(Object.keys(info).sort(), ['changed', 'createdAt', 'direction', 'id', 'target'])
    assert.equal(new Date(info.createdAt).toISOString(), info.createdAt)
  }
  assert.deepEqual(await createBackupStore(directory).read(key, scope, config.id), { ...config, ...configBackup })
  assert.deepEqual(await store.read(key, scope, credentials.id), { ...credentials, ...credentialsBackup })
  assert.doesNotMatch(JSON.stringify(listed), /pretend-|FAKE_KEY|@fake\/plugin|fake-user/)
  const savedFiles = await files(directory)
  assert.equal(savedFiles.length, 2)
  for (const filename of savedFiles) {
    assert.match(basename(filename), /^[0-9a-f]{64}-[0-9a-f]{32}\.backup$/)
    assert.doesNotMatch((await readFile(filename)).toString(), /pretend-|FAKE_KEY|@fake\/plugin|fake-user/)
    if (process.platform !== 'win32') assert.equal((await stat(filename)).mode & 0o777, 0o600)
  }
  if (process.platform !== 'win32') assert.equal((await stat(directory)).mode & 0o777, 0o700)
})

test('保存远端原密文字节和缺失标记，恢复备份也支持原值为文件、目标缺失', async t => {
  const { store } = await fixture(t)
  const snapshot = encodeSnapshot({ entries: new Map([['settings', { enabled: true }]]), credentials: emptyCredentials() }, key)
  const previous = encodeSnapshot({ entries: new Map([['settings', { enabled: false }]]), credentials: emptyCredentials() }, key)
  for (const input of [
    { direction: 'push', target: 'remote', changed: 1, before: null, after: snapshot },
    { direction: 'restore', target: 'remote', changed: 1, before: snapshot, after: previous },
    { direction: 'restore', target: 'local-credentials', changed: 1, before: credentialsBackup.after, after: null },
  ] as const) {
    const info = await store.save(key, scope, input)
    assert.deepEqual(await store.read(key, scope, info.id), { ...info, ...input })
  }
})

test('换密钥后旧备份明确提示不可打开，其他同步目标的备份不会列出', async t => {
  const { store } = await fixture(t)
  const old = await store.save(key, scope, configBackup)
  const newer = await store.save(otherKey, scope, credentialsBackup)
  const elsewhere = await store.save(key, otherScope, credentialsBackup)
  assert.deepEqual(await store.list(key, scope), { backups: [old], unavailable: 1 })
  assert.deepEqual(await store.list(otherKey, scope), { backups: [newer], unavailable: 1 })
  assert.deepEqual(await store.list(key, otherScope), { backups: [elsewhere], unavailable: 0 })
  await assert.rejects(store.read(otherKey, scope, old.id), /其他同步密钥/)
  await assert.rejects(store.read(key, otherScope, old.id), /找不到此同步目标/)
})

test('内容损坏、替换其他 ID 的密文和跨目标拷贝不能冒充有效备份', async t => {
  const { directory, store } = await fixture(t)
  const first = await store.save(key, scope, configBackup)
  const second = await store.save(key, scope, credentialsBackup)
  const other = await store.save(key, otherScope, credentialsBackup)
  const find = async (id: string) => (await files(directory)).find(filename => filename.endsWith(`${id}.backup`))!
  const firstFile = await find(first.id)
  const secondFile = await find(second.id)
  const otherFile = await find(other.id)
  const intact = await readFile(firstFile)
  const corrupt = Buffer.from(intact)
  corrupt[corrupt.length - 1] ^= 1
  await writeFile(firstFile, corrupt)
  await assert.rejects(store.read(key, scope, first.id), /校验失败/)
  await assert.rejects(store.list(key, scope), /校验失败/)
  await writeFile(firstFile, intact)
  await copyFile(secondFile, firstFile)
  await assert.rejects(store.read(key, scope, first.id), /校验失败/)
  await writeFile(firstFile, intact)
  await copyFile(firstFile, otherFile)
  // 不同同步目标派生出的密钥不一样，拷贝后的文件也无法打开。
  await assert.rejects(store.read(key, otherScope, other.id), /其他同步密钥|校验失败/)
})

test('拒绝路径穿越和不合法配置、凭据及超大输入，不产生备份文件', async t => {
  const { directory, store } = await fixture(t)
  for (const id of ['../fake', '/tmp/fake', '0'.repeat(32) + '/x', 'z'.repeat(32), '']) {
    await assert.rejects(store.read(key, scope, id), /ID 无效/)
  }
  await assert.rejects(store.save(key, scope, { direction: 'push', target: 'remote', changed: 1, before: null,
    after: Buffer.alloc(MAX_SNAPSHOT_BYTES + 1) }), /备份内容无效/)
  await assert.rejects(store.save(key, scope, { direction: 'pull', target: 'local-credentials', changed: 1, before: null,
    after: 'x'.repeat(MAX_SNAPSHOT_BYTES + 1) }), /备份内容无效/)
  await assert.rejects(store.save(key, scope, { direction: 'pull', target: 'local-config', changed: 1, entries: [
    { id: 'settings', before: {}, after: { expression: { __jsExpr: 'pretend-expression' } } },
  ] }), /备份内容无效/)
  await assert.rejects(store.save(key, scope, { direction: 'pull', target: 'local-config', changed: 1, entries: [
    { id: 'settings', before: {}, after: { huge: 'x'.repeat(MAX_BACKUP_BYTES) } },
  ] }), /超过 2 MiB/)
  await assert.rejects(stat(directory), { code: 'ENOENT' })
})

test('备份条数总上限跨越同步目标和密钥，旧记录被清理', async t => {
  const { store, directory } = await fixture(t)
  const first = await store.save(key, scope, configBackup)
  let newest = first
  for (let index = 0; index < MAX_BACKUP_RECORDS + 2; index++) {
    newest = await store.save(index % 2 ? otherKey : key, index % 2 ? otherScope : scope, credentialsBackup)
  }
  assert.equal((await files(directory)).length, MAX_BACKUP_RECORDS)
  await assert.rejects(store.read(key, scope, first.id), /找不到此同步目标/)
  const last = await store.read(otherKey, otherScope, newest.id)
  assert.equal(last.id, newest.id)
})

test('备份总字节上限跨目标生效，清理原子写崩溃留下的临时文件', async t => {
  const { store, directory } = await fixture(t)
  const entry: BackupInput = { direction: 'push', target: 'local-config', changed: 1, entries: [
    { id: 'settings', before: {}, after: { text: 'x'.repeat(MAX_BACKUP_BYTES - 512) } },
  ] }
  const first = await store.save(key, scope, entry)
  const [filename] = await files(directory)
  const orphan = `${filename}.0123456789ab.tmp`
  await copyFile(filename, orphan)
  for (let index = 0; index < MAX_BACKUP_TOTAL_BYTES / MAX_BACKUP_BYTES + 2; index++) await store.save(key, otherScope, entry)
  const saved = await files(directory)
  const total = (await Promise.all(saved.map(async filename => (await stat(filename)).size))).reduce((a, b) => a + b, 0)
  assert.ok(total <= MAX_BACKUP_TOTAL_BYTES)
  assert.ok(saved.every(filename => filename.endsWith('.backup')))
  await assert.rejects(store.read(key, scope, first.id), /找不到此同步目标/)
})

test('多实例同时保存由目录锁串行，记录不会丢失且数量仍有界', async t => {
  const { directory, store } = await fixture(t)
  const second = createBackupStore(directory)
  const results = await Promise.all(Array.from({ length: 6 }, (_, index) => (index % 2 ? store : second).save(key, scope, configBackup)))
  assert.equal(new Set(results.map(item => item.id)).size, 6)
  assert.deepEqual(new Set((await store.list(key, scope)).backups), new Set(results))
  assert.equal((await files(directory)).length, 6)
})

test('拒绝符号链接、非独占权限和硬链接备份文件，不改写链接的目标', { skip: process.platform === 'win32' }, async t => {
  const { parent, directory, store } = await fixture(t)
  const outside = join(parent, 'outside')
  await mkdir(outside, { mode: 0o700 })
  const parentLink = join(parent, 'parent-link')
  await symlink(outside, parentLink, 'dir')
  await assert.rejects(createBackupStore(join(parentLink, 'backups')).save(key, scope, configBackup), /符号链接/)
  await assert.rejects(createBackupStore(parentLink).list(key, scope), /符号链接/)
  assert.deepEqual(await readdir(outside), [])
  const info = await store.save(key, scope, configBackup)
  const [filename] = await files(directory)
  await chmod(directory, 0o755)
  await assert.rejects(store.list(key, scope), /独占/)
  await chmod(directory, 0o700)
  await chmod(filename, 0o644)
  await assert.rejects(store.read(key, scope, info.id), /独占/)
  await assert.rejects(store.save(key, scope, configBackup), /独占/)
  await chmod(filename, 0o600)
  const moved = join(outside, 'saved')
  await rename(filename, moved)
  const original = await readFile(moved)
  await symlink(moved, filename)
  await assert.rejects(store.read(key, scope, info.id), /符号链接/)
  await assert.rejects(store.save(key, scope, configBackup), /符号链接/)
  assert.deepEqual(await readFile(moved), original)
  await rm(filename)
  const { link } = await import('node:fs/promises')
  await link(moved, filename)
  await assert.rejects(store.read(key, scope, info.id), /独占/)
  await rm(filename)
  await symlink(moved, join(directory, 'store.lock'))
  await assert.rejects(store.save(key, scope, configBackup), /符号链接/)
  assert.deepEqual(await readFile(moved), original)
})
