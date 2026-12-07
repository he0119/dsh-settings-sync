import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { createSyncStorage, syncDomainNames } from '../src/storage.ts'
import { baselineDigest, baselineScope, encodeBaseline } from '../src/baseline-store.ts'
import { historyTarget, makeHistoryRecord } from '../src/history.ts'
import { openTestStorage } from './storage-fixture.ts'

const key = Buffer.alloc(32, 12)
const url = 'https://dav.example.test/settings.bin'
const scope = JSON.stringify([url, 'fake-user'])
const target = historyTarget(url, 'fake-user', key)
const baselineTarget = baselineScope(key, url, 'fake-user', [], null)
const document = encodeBaseline(new Map([['demo', { complete: true, values: new Map([
  ['value', baselineDigest(key, baselineTarget, 'demo', 'value', 'private-config-value')],
]) }]]), key, baselineTarget)

for (const backend of ['json', 'sqlite'] as const) {
  test(`官方 ${backend} 后端保存全部状态，重开保留并隔离另一个配置环境`, async t => {
    const first = await openTestStorage(t, { backend })
    const path = join(first.root, 'web', 'cordis.patch.yml')
    const otherPath = join(first.root, 'desktop', 'cordis.patch.yml')
    const names = syncDomainNames(path)
    assert.notDeepEqual(names, syncDomainNames(otherPath))
    assert.deepEqual(names, syncDomainNames(join(first.root, 'web', '.', 'cordis.patch.yml')))
    const storage = createSyncStorage(first.facility, path)
    const other = createSyncStorage(first.facility, otherPath)
    assert.equal(await storage.baseline.read(), null)
    await storage.baseline.write(document)
    const identity = await storage.historyStore.device()
    assert.ok(identity.device)
    const record = makeHistoryRecord(identity.device, { direction: 'push', result: 'success', changes: [
      { id: 'demo', path: ['value'], before: 'private-config-value', after: 'new-secret-value' },
] })
    assert.deepEqual(await storage.historyStore.append(target, record), {})
    const info = await storage.backupStore.save(key, scope, { direction: 'pull', target: 'local-credentials', changed: 1,
      before: null, after: 'version: 1\nrefs: {FAKE_KEY: pretend-secret-value}\n' })
    assert.equal(await other.baseline.read(), null)
    assert.deepEqual(await other.backupStore.list(key, scope), { backups: [], unavailable: 0 })
    assert.deepEqual(await other.historyStore.read(target), { records: [] })
    const otherIdentity = await other.historyStore.device()
    assert.notEqual(otherIdentity.device?.id, identity.device.id)
    await Promise.all([storage.close(), other.close()])
    await assert.rejects(storage.baseline.read(), /关闭/)
    await first.close()
    const second = await openTestStorage(t, { backend, root: first.root })
    const reopened = createSyncStorage(second.facility, path)
    try {
      assert.equal(await reopened.baseline.read(), document)
      assert.deepEqual(await reopened.historyStore.device(), identity)
      assert.deepEqual(await reopened.historyStore.read(target), { records: [record] })
      assert.deepEqual(await reopened.backupStore.list(key, scope), { backups: [info], unavailable: 0 })
      assert.match((await reopened.backupStore.read(key, scope, info.id) as { after: string }).after, /pretend-secret-value/)
      assert.deepEqual(await reopened.backupStore.list(Buffer.alloc(32, 7), scope), { backups: [], unavailable: 1 })
    } finally { await reopened.close(); await second.close() }
    // 读取真正后端持久化的介质，检查原值和同步密钥没有落盘。
    const persisted = backend === 'json' ? await Promise.all((await readdir(join(first.root, 'json'), { recursive: true }))
      .filter(name => name.endsWith('.json')).map(name => readFile(join(first.root, 'json', name)))) :
      [await readFile(join(first.root, 'state.sqlite'))]
    const all = Buffer.concat(persisted).toString('utf8')
    assert.doesNotMatch(all, /private-config-value|new-secret-value|pretend-secret-value|FAKE_KEY|fake-user|dav\.example\.test|0c0c0c0c0c0c0c0c/)
  })
}

test('历史领域打开失败只提示；基准可用，备份领域失败则拒绝写入', async t => {
  const f = await openTestStorage(t)
  const path = join(f.root, 'cordis.patch.yml')
  const names = syncDomainNames(path)
  const original = f.facility.open.bind(f.facility)
  t.mock.method(f.facility, 'open', async (spec: Parameters<typeof original>[0]) => {
    if (spec.name === names.history || spec.name === names.backups) throw new Error('sensitive simulated backend failure')
    return original(spec)
  })
  const storage = createSyncStorage(f.facility, path)
  try {
    await storage.baseline.write(document)
    assert.equal(await storage.baseline.read(), document)
    const device = await storage.historyStore.device()
    assert.equal(device.device, undefined)
    assert.match(device.warning!, /无法读取/)
    const history = await storage.historyStore.read(target)
    assert.deepEqual(history.records, [])
    assert.doesNotMatch(history.warning!, /sensitive/)
    await assert.rejects(storage.backupStore.save(key, scope, { direction: 'pull', target: 'local-config', changed: 0, entries: [] }), /无法打开本机备份存储/)
  } finally { await storage.close() }
})

test('卸载关闭正在打开的领域后可以重新打开，不能借旧句柄写入', async t => {
  const f = await openTestStorage(t)
  const path = join(f.root, 'cordis.patch.yml')
  const storage = createSyncStorage(f.facility, path)
  const pending = storage.baseline.read()
  const closed = storage.close()
  await assert.rejects(pending, /关闭/)
  await closed
  const reopened = createSyncStorage(f.facility, path)
  try { assert.equal(await reopened.baseline.read(), null) } finally { await reopened.close() }
  assert.throws(() => syncDomainNames('relative/cordis.patch.yml'), /无法确定当前配置环境/)
})
