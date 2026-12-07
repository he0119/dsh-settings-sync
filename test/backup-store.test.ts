import assert from 'node:assert/strict'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { backupDomainSpec, createBackupStore, MAX_BACKUP_BYTES, MAX_BACKUP_RECORDS, MAX_BACKUP_TOTAL_BYTES } from '../src/backup-store.ts'
import type { BackupInput } from '../src/backup-store.ts'
import { encodeSnapshot, emptyCredentials, MAX_SNAPSHOT_BYTES } from '../src/snapshot.ts'
import { openTestStorage } from './storage-fixture.ts'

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

const spec = backupDomainSpec('test_backups')

async function fixture(t: TestContext, backend: 'json' | 'sqlite' = 'json') {
  const storage = await openTestStorage(t, { backend })
  const domain = await storage.facility.open(spec)
  return { ...storage, domain, store: createBackupStore(domain) }
}

for (const backend of ['json', 'sqlite'] as const) {
  test(`${backend}：本机配置和凭据只保留密文，重启后恢复，列表不返回原值`, async t => {
    const { root, domain, store, close } = await fixture(t, backend)
    assert.deepEqual(await store.list(key, scope), { backups: [], unavailable: 0 })
    const config = await store.save(key, scope, configBackup)
    const credentials = await store.save(key, scope, credentialsBackup)
    const listed = await store.list(key, scope)
    assert.deepEqual(listed.backups, [credentials, config])
    assert.equal(listed.unavailable, 0)
    for (const info of listed.backups) {
      assert.deepEqual(Object.keys(info).sort(), ['changed', 'createdAt', 'direction', 'id', 'target'])
      assert.equal(new Date(info.createdAt).toISOString(), info.createdAt)
    }
    assert.doesNotMatch(JSON.stringify(listed), /pretend-|FAKE_KEY|@fake\/plugin|fake-user/)
    const saved = domain.global.get()
    assert.equal(saved.records.length, 2)
    for (const record of saved.records) {
      assert.deepEqual(Object.keys(record).sort(), ['id', 'scope', 'sealed'])
      assert.match(record.id, /^[0-9a-f]{32}$/)
      assert.match(record.scope, /^[0-9a-f]{64}$/)
      assert.doesNotMatch(Buffer.from(record.sealed, 'base64').toString(), /pretend-|FAKE_KEY|@fake\/plugin|fake-user/)
    }
    await close()
    const filename = backend === 'json' ? join(root, 'json', `${spec.name}.json`) : join(root, 'state.sqlite')
    assert.doesNotMatch((await readFile(filename)).toString(), /pretend-|FAKE_KEY|@fake\/plugin|fake-user/)
    const reopened = await openTestStorage(t, { backend, root })
    const reopenedDomain = await reopened.facility.open(spec)
    const restored = createBackupStore(reopenedDomain)
    assert.deepEqual(reopenedDomain.global.get(), saved)
    assert.deepEqual(await restored.list(key, scope), listed)
    assert.deepEqual(await restored.read(key, scope, config.id), { ...config, ...configBackup })
    assert.deepEqual(await restored.read(key, scope, credentials.id), { ...credentials, ...credentialsBackup })
    await reopened.close()
  })
}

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
  const { domain, store } = await fixture(t)
  const first = await store.save(key, scope, configBackup)
  const second = await store.save(key, scope, credentialsBackup)
  const other = await store.save(key, otherScope, credentialsBackup)
  const intact = domain.global.get()
  const [firstRecord, secondRecord, otherRecord] = intact.records
  const corrupt = Buffer.from(firstRecord.sealed, 'base64')
  corrupt[corrupt.length - 1] ^= 1
  const damaged = { records: [{ ...firstRecord, sealed: corrupt.toString('base64') }, secondRecord, otherRecord] }
  await domain.global.set(damaged)
  await assert.rejects(store.read(key, scope, first.id), /校验失败/)
  await assert.rejects(store.list(key, scope), /校验失败/)
  await assert.rejects(store.save(key, scope, configBackup), /校验失败/)
  assert.deepEqual(domain.global.get(), damaged)
  await domain.global.set({ records: [{ ...firstRecord, sealed: secondRecord.sealed }, secondRecord, otherRecord] })
  await assert.rejects(store.read(key, scope, first.id), /校验失败/)
  await domain.global.set({ records: [firstRecord, secondRecord, { ...otherRecord, sealed: firstRecord.sealed }] })
  // 不同同步目标派生出的密钥不一样，拷贝后的记录也无法打开。
  await assert.rejects(store.read(key, otherScope, other.id), /其他同步密钥|校验失败/)
  assert.deepEqual(await store.list(key, otherScope), { backups: [], unavailable: 1 })
  await domain.global.set(intact)
  assert.deepEqual(await store.read(key, scope, second.id), { ...second, ...credentialsBackup })
})

test('拒绝路径穿越和不合法配置、凭据及超大输入，不产生备份记录', async t => {
  const { domain, store } = await fixture(t)
  for (const id of ['../fake', '/tmp/fake', '0'.repeat(32) + '/x', 'z'.repeat(32), 'f'.repeat(32) + '\n', '']) {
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
  assert.deepEqual(domain.global.get(), { records: [] })
})

test('备份条数总上限跨越同步目标和密钥，按保存顺序清理最旧记录', async t => {
  const { store, domain } = await fixture(t)
  const first = await store.save(key, scope, configBackup)
  const all = [first]
  for (let index = 0; index < MAX_BACKUP_RECORDS + 2; index++) {
    all.push(await store.save(index % 2 ? otherKey : key, index % 2 ? otherScope : scope, credentialsBackup))
  }
  const saved = domain.global.get().records
  assert.deepEqual(saved.map(record => record.id), all.slice(-MAX_BACKUP_RECORDS).map(info => info.id))
  await assert.rejects(store.read(key, scope, first.id), /找不到此同步目标/)
  const newest = all.at(-1)!
  const last = await store.read(otherKey, otherScope, newest.id)
  assert.equal(last.id, newest.id)
})

test('备份总字节上限按加密字节而非 base64 长度跨目标生效', async t => {
  const { store, domain } = await fixture(t)
  const entry: BackupInput = { direction: 'push', target: 'local-config', changed: 1, entries: [
    { id: 'settings', before: {}, after: { text: 'x'.repeat(MAX_BACKUP_BYTES - 512) } },
  ] }
  const first = await store.save(key, scope, entry)
  for (let index = 0; index < MAX_BACKUP_TOTAL_BYTES / MAX_BACKUP_BYTES + 2; index++) await store.save(key, otherScope, entry)
  const saved = domain.global.get().records
  const total = saved.reduce((sum, record) => sum + Buffer.from(record.sealed, 'base64').length, 0)
  assert.ok(total <= MAX_BACKUP_TOTAL_BYTES)
  assert.equal(saved.length, MAX_BACKUP_TOTAL_BYTES / MAX_BACKUP_BYTES)
  assert.ok(saved.reduce((sum, record) => sum + record.sealed.length, 0) > MAX_BACKUP_TOTAL_BYTES)
  await assert.rejects(store.read(key, scope, first.id), /找不到此同步目标/)
})

test('多个适配器共用同领域时同时保存，记录不会丢失且数量仍有界', async t => {
  const { domain, store } = await fixture(t)
  const second = createBackupStore(domain)
  const results = await Promise.all(Array.from({ length: MAX_BACKUP_RECORDS + 3 }, (_, index) =>
    (index % 2 ? store : second).save(key, scope, configBackup)))
  assert.equal(new Set(results.map(item => item.id)).size, results.length)
  assert.deepEqual(domain.global.get().records.map(item => item.id), results.slice(-MAX_BACKUP_RECORDS).map(item => item.id))
  assert.deepEqual((await store.list(key, scope)).backups, results.slice(-MAX_BACKUP_RECORDS).reverse())
})

test('存储模式严格验证记录、格式、编号和容量，不让无效存储状态被覆盖', async t => {
  const { store, domain, facility } = await fixture(t)
  await store.save(key, scope, configBackup)
  const intact = domain.global.get()
  const [record] = intact.records
  const schema = spec.global.schema
  const largeBytes = Buffer.alloc(MAX_BACKUP_BYTES + 1)
  Buffer.from(record.sealed, 'base64').copy(largeBytes)
  const maxSized = largeBytes.subarray(0, MAX_BACKUP_BYTES).toString('base64')
  const oversized = largeBytes.toString('base64')
  for (const value of [
    { records: [], secret: 'pretend-private-value' },
    { records: [{ ...record, target: 'local-config' }] },
    { records: [{ ...record, id: 'f'.repeat(32) + '\n' }] },
    { records: [{ ...record, scope: scope }] },
    { records: [{ ...record, sealed: record.sealed + '\n' }] },
    { records: [{ ...record, sealed: Buffer.alloc(100).toString('base64') }] },
    { records: [{ ...record, sealed: oversized }] },
    { records: [record, record] },
    { records: Array.from({ length: MAX_BACKUP_RECORDS + 1 }, (_, i) => ({ ...record, id: i.toString(16).padStart(32, '0') })) },
    { records: Array.from({ length: MAX_BACKUP_TOTAL_BYTES / MAX_BACKUP_BYTES + 1 }, (_, i) =>
      ({ ...record, id: i.toString(16).padStart(32, '0'), sealed: maxSized })) },
  ]) {
    assert.equal(schema.safeParse(value).success, false)
  }
  // 官方 set 默认在重新打开时才校验；模拟错误写入后，适配器不能读、不能覆盖。
  const malformed = { records: [{ ...record, sealed: 'not base64' }] }
  await domain.global.set(malformed)
  await assert.rejects(store.read(key, scope, record.id), /无法读取或保存本机备份/)
  await assert.rejects(store.list(key, scope), /无法读取或保存本机备份/)
  await assert.rejects(store.save(key, scope, configBackup), /无法读取或保存本机备份/)
  assert.deepEqual(domain.global.get(), malformed)
  await domain.close()
  await assert.rejects(facility.open(spec), { code: 'invalid-record' })
})

test('真实存储后端写入失败不裁剪旧数据，恢复后重试可用', async t => {
  const { root, store, domain, close } = await fixture(t)
  const all = []
  for (let i = 0; i < MAX_BACKUP_RECORDS; i++) all.push(await store.save(key, scope, configBackup))
  const before = domain.global.get()
  const directory = join(root, 'json')
  const moved = join(root, 'json-original')
  const filename = join(directory, `${spec.name}.json`)
  const intact = await readFile(filename)
  await rename(directory, moved)
  await writeFile(directory, 'pretend-private-value')
  try {
    await assert.rejects(store.save(key, scope, configBackup), /无法读取或保存本机备份/)
    assert.deepEqual(domain.global.get(), before)
    assert.deepEqual(await readFile(join(moved, `${spec.name}.json`)), intact)
  } finally {
    await rm(directory)
    await rename(moved, directory)
  }
  assert.deepEqual(await store.read(key, scope, all[0].id), { ...all[0], ...configBackup })
  const newest = await store.save(key, scope, configBackup)
  assert.deepEqual(domain.global.get().records.map(item => item.id), [...all.slice(1), newest].map(item => item.id))
  await close()
  await assert.rejects(store.list(key, scope), /无法读取或保存本机备份/)
  await assert.rejects(store.save(key, scope, configBackup), /无法读取或保存本机备份/)
  const reopened = await openTestStorage(t, { root })
  const restarted = createBackupStore(await reopened.facility.open(spec))
  assert.deepEqual(await restarted.read(key, scope, newest.id), { ...newest, ...configBackup })
  await assert.rejects(restarted.read(key, scope, all[0].id), /找不到此同步目标/)
  await reopened.close()
})
