import assert from 'node:assert/strict'
import test from 'node:test'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { appendHistory, createHistoryStore, historyDomainSpec, historyTarget, makeHistoryRecord, MAX_HISTORY_BYTES,
  MAX_HISTORY_CHANGES, MAX_HISTORY_RECORD_BYTES, MAX_HISTORY_RECORDS, parseHistory } from '../src/history.ts'
import type { HistoryDevice, HistoryRecord } from '../src/history.ts'
import { decodeSnapshot, encodeSnapshot, emptyCredentials, MAX_SNAPSHOT_BYTES } from '../src/snapshot.ts'
import { openTestStorage } from './storage-fixture.ts'

const key = Buffer.alloc(32, 1)
const url = 'https://dav.example.test/private-sync-target.bin'
const username = 'fixture-private-account'
const target = historyTarget(url, username, key)
const changes = [
  { id: 'demo', path: ['theme', 'scheme'], before: undefined, after: 'fixture-secret-value-new' },
  { id: 'demo', path: ['theme', 'alias'], before: 'fixture-secret-value-before', after: 'fixture-secret-value-after' },
  { id: 'demo', path: ['old.key'], before: { private: 'fixture-secret-value-old' }, after: undefined },
]
const device: HistoryDevice = { id: '26429eb8-a722-4398-a36f-9fdaefd7ac8a', name: '测试设备' }
const makeRecord = () => makeHistoryRecord(device, { direction: 'push', result: 'success', changes })

const spec = historyDomainSpec('sync_history')

// 模拟 v1 的独立写入器，直接构造历史字段不符合约定但密文完好的快照。
const header = Buffer.from('DSH-settings-sync/1\n')
function rawSnapshot(document: unknown) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(header)
  const content = Buffer.concat([cipher.update(JSON.stringify(document)), cipher.final()])
  return Buffer.concat([header, iv, cipher.getAuthTag(), content])
}
function rawDocument(bytes: Buffer) {
  const offset = header.length + 12 + 16
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(header.length, header.length + 12))
  decipher.setAAD(header)
  decipher.setAuthTag(bytes.subarray(header.length + 12, offset))
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(offset)), decipher.final()]).toString())
}

for (const backend of ['json', 'sqlite'] as const) {
  test(`${backend}: device identity and per-target records survive backend restart; domains are isolated`, async t => {
    const storage = await openTestStorage(t, { backend })
    const domain = await storage.facility.open(spec)
    assert.deepEqual(domain.global.get(), { id: null })
    const first = createHistoryStore(domain, '笔记本')
    const second = createHistoryStore(domain, '改名后')
    const otherDomain = await storage.facility.open(historyDomainSpec('separate_sync_history'))
    const separate = createHistoryStore(otherDomain, '台式机')
    const [a, b, c] = await Promise.all([first.device(), second.device(), separate.device()])
    assert.ok(a.device && b.device && c.device)
    assert.match(a.device.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(a.device.id, b.device.id)
    assert.notEqual(a.device.id, c.device.id)
    assert.equal(a.device.name, '笔记本')
    assert.equal(b.device.name, '改名后')
    assert.equal(c.device.name, '台式机')
    assert.deepEqual(domain.global.get(), { id: a.device.id })
    const saved = makeRecord()
    assert.deepEqual(await first.append(target, saved), {})
    assert.deepEqual(await separate.read(target), { records: [] })
    await storage.close()
    const reopened = await openTestStorage(t, { backend, root: storage.root })
    try {
      const after = await reopened.facility.open(spec)
      const store = createHistoryStore(after, '重启后')
      assert.deepEqual(await store.device(), { device: { id: a.device.id, name: '重启后' } })
      assert.deepEqual(await store.read(target), { records: [saved] })
      const otherAfter = await reopened.facility.open(historyDomainSpec('separate_sync_history'))
      assert.deepEqual(otherAfter.global.get(), { id: c.device.id })
      assert.deepEqual(await createHistoryStore(otherAfter).read(target), { records: [] })
    } finally { await reopened.close() }
  })
}

test('history stores only successful key metadata and credential counts, isolated by target', async t => {
  const storage = await openTestStorage(t)
  const domain = await storage.facility.open(spec)
  const store = createHistoryStore(domain, '工作电脑')
  const identity = await store.device()
  assert.ok(identity.device)
  const counts = { added: 2, replaced: 1, name: 'fixture-private-credential-name', value: 'fixture-private-credential-value' }
  const saved = makeHistoryRecord(identity.device, { direction: 'push', result: 'success', channel: 'web', changes, credentials: counts })
  assert.deepEqual(saved.changes, [
    { entryId: 'demo', path: ['theme', 'scheme'], action: 'added', direction: 'push' },
    { entryId: 'demo', path: ['theme', 'alias'], action: 'modified', direction: 'push' },
    { entryId: 'demo', path: ['old.key'], action: 'deleted', direction: 'push' },
  ])
  assert.deepEqual(saved.credentials, { added: 2, replaced: 1 })
  assert.deepEqual(await store.append(target, saved), {})
  assert.deepEqual(await createHistoryStore(domain).read(target), { records: [saved] })
  for (const other of [historyTarget('https://other.test/sync.bin', username, key), historyTarget(url, 'other', key),
    historyTarget(url, username, Buffer.alloc(32, 2))]) {
    assert.notEqual(other, target)
    assert.deepEqual(await store.read(other), { records: [] })
  }
  const text = await readFile(join(storage.root, 'json', `${spec.name}.json`), 'utf8')
  for (const forbidden of ['fixture-secret-value', 'fixture-private-credential', url, username, key.toString('hex')]) {
    assert.ok(!text.includes(forbidden))
  }
  assert.deepEqual([...domain.table('records').entries()], [[target, { records: [saved] }]])
  // 历史表的值和读出的历史都不应受调用者随后修改原记录的影响。
  const original = structuredClone(saved)
  saved.changes[0].path.push('mutated-input')
  const read = await store.read(target)
  read.records[0].changes[0].path.push('mutated-output')
  assert.deepEqual(await store.read(target), { records: [original] })
})

test('partial and failed operations distinguish successful changes from attempted counts', () => {
  const partial = makeHistoryRecord(device, { direction: 'resolve', result: 'partial', attemptedChanges: 4, channel: 'web',
    changes: [{ ...changes[0], direction: 'push' }, { ...changes[1], direction: 'pull' }] })
  assert.equal(partial.attemptedChanges, 4)
  assert.equal(partial.changes.length, 2)
  assert.deepEqual(partial.changes.map(change => change.direction), ['push', 'pull'])
  assert.ok(!Object.hasOwn(partial, 'credentials'))
  const failed = makeHistoryRecord(device, { direction: 'auto', result: 'failed', attemptedChanges: 3, changes,
    credentials: { added: 0, replaced: 0 } })
  assert.equal(failed.attemptedChanges, 3)
  assert.deepEqual(failed.changes, [])
  assert.equal(failed.omittedChanges, 0)
  assert.ok(!Object.hasOwn(failed, 'credentials'))
  const restored = makeHistoryRecord(device, { direction: 'restore', result: 'success', changes: [changes[0]] })
  assert.equal(restored.changes[0].direction, 'pull')
  assert.deepEqual(parseHistory([restored, failed, partial]), [restored, failed, partial])
})

for (const backend of ['json', 'sqlite'] as const) {
  test(`${backend}: concurrent adapters do not lose committed records or replace the first device identity`, async t => {
    const { facility } = await openTestStorage(t, { backend })
    const domain = await facility.open(spec)
    const stores = Array.from({ length: 10 }, () => createHistoryStore(domain))
    const records = Array.from({ length: 20 }, makeRecord)
    const [identities, results] = await Promise.all([
      Promise.all(stores.map(store => store.device())),
      Promise.all(records.map((record, i) => stores[i % stores.length].append(target, record))),
    ])
    assert.ok(identities.every(result => result.device && !result.warning))
    assert.equal(new Set(identities.map(result => result.device!.id)).size, 1)
    assert.deepEqual(domain.global.get(), { id: identities[0].device!.id })
    assert.deepEqual(results, records.map(() => ({})))
    assert.deepEqual((await stores[0].read(target)).records, [...records].reverse())
  })
}

test('history is bounded by both record count and serialized bytes, with old records removed first', async t => {
  let records: HistoryRecord[] = []
  const ordered = Array.from({ length: MAX_HISTORY_RECORDS + 5 }, () => makeHistoryRecord(device, { direction: 'pull', result: 'success', changes: [] }))
  for (const record of ordered) records = appendHistory(records, record)
  assert.equal(records.length, MAX_HISTORY_RECORDS)
  assert.deepEqual(records, ordered.slice(-MAX_HISTORY_RECORDS).reverse())
  const many = Array.from({ length: MAX_HISTORY_CHANGES * 2 }, (_, i) => ({ id: 'demo', path: [`${i}-${'键'.repeat(90)}`],
    before: undefined, after: true }))
  const big = Array.from({ length: 10 }, () => makeHistoryRecord(device, { direction: 'push', result: 'success', changes: many }))
  assert.ok(big[0].changes.length < MAX_HISTORY_CHANGES)
  assert.equal(big[0].changes.length + big[0].omittedChanges, many.length)
  assert.ok(Buffer.byteLength(JSON.stringify(big[0])) <= MAX_HISTORY_RECORD_BYTES)
  const { facility } = await openTestStorage(t)
  const domain = await facility.open(spec)
  const store = createHistoryStore(domain)
  const countTarget = historyTarget(url, 'count-limit', key)
  await domain.table('records').put(countTarget, { records: ordered.slice(0, MAX_HISTORY_RECORDS).reverse() })
  for (const item of ordered.slice(MAX_HISTORY_RECORDS)) assert.deepEqual(await store.append(countTarget, item), {})
  assert.deepEqual((await store.read(countTarget)).records, records)
  for (const item of big) assert.deepEqual(await store.append(target, item), {})
  const saved = await store.read(target)
  assert.ok(saved.records.length < big.length)
  assert.deepEqual(saved.records[0], big.at(-1))
  assert.ok(Buffer.byteLength(JSON.stringify({ version: 1, records: saved.records })) <= MAX_HISTORY_BYTES)
  assert.deepEqual((await store.read(countTarget)).records, records)
})

test('domain schemas reject extra fields, invalid metadata and all history size limits', () => {
  assert.ok(spec.global.schema.safeParse({ id: null }).success)
  assert.ok(spec.global.schema.safeParse({ id: device.id }).success)
  assert.equal(spec.global.schema.safeParse({ id: device.id, name: device.name }).success, false)
  const schema = spec.tables.records.valueSchema
  const record = makeRecord()
  assert.ok(schema.safeParse({ records: [record] }).success)
  const oversized = { ...record, changes: Array.from({ length: 100 }, (_, i) => ({ ...record.changes[0],
    path: [`${i}-${'键'.repeat(100)}`] })) }
  const large = Array.from({ length: 10 }, () => makeHistoryRecord(device, { direction: 'push', result: 'success',
    changes: oversized.changes.map(change => ({ id: change.entryId, path: change.path, before: undefined, after: true })) }))
  assert.ok(large.every(item => schema.safeParse({ records: [item] }).success))
  assert.ok(Buffer.byteLength(JSON.stringify(large)) > MAX_HISTORY_BYTES)
  for (const invalid of [
    { records: [], secretValue: 'unexpected' },
    { records: [{ ...record, device: { ...record.device, secretValue: 'unexpected' } }] },
    { records: [{ ...record, changes: [{ ...record.changes[0], after: 'unexpected' }] }] },
    { records: [{ ...record, result: 'failed' }] },
    { records: [record, record] },
    { records: Array.from({ length: MAX_HISTORY_RECORDS + 1 }, makeRecord) },
    { records: [oversized] },
    { records: large },
  ]) assert.equal(schema.safeParse(invalid).success, false)
})

for (const backend of ['json', 'sqlite'] as const) {
  test(`${backend}: invalid history and device state return generic warnings and fail schema validation on reopen`, async t => {
    const storage = await openTestStorage(t, { backend })
    const domain = await storage.facility.open(spec)
    const store = createHistoryStore(domain)
    const badRecord = { ...makeRecord(), privateValue: 'secret-looking-invalid-record' }
    assert.match((await store.append(target, badRecord)).warning!, /未保存/)
    assert.deepEqual(await store.read(target), { records: [] })
    // 官方 domain 只在打开时校验，直接写坏值模拟损坏的持久状态。
    const corrupt = { records: [badRecord] }
    await domain.table('records').put(target, corrupt)
    const read = await store.read(target)
    assert.deepEqual(read.records, [])
    assert.match(read.warning!, /损坏或无法读取/)
    const append = await store.append(target, makeRecord())
    assert.match(append.warning!, /未保存/)
    assert.deepEqual(domain.table('records').get(target), corrupt)
    assert.ok(!JSON.stringify({ read, append }).includes(badRecord.privateValue))
    assert.match((await store.read('../secret')).warning!, /损坏或无法读取/)
    assert.match((await store.append('../secret', makeRecord())).warning!, /未保存/)
    // 另外一个 domain 的损坏设备标识不能被本轮悄悄替换。
    const identitySpec = historyDomainSpec('corrupt_device')
    const identityDomain = await storage.facility.open(identitySpec)
    await identityDomain.global.set({ id: 'secret-looking-invalid-id' })
    const identity = await createHistoryStore(identityDomain).device()
    assert.equal(identity.device, undefined)
    assert.match(identity.warning!, /设备标识/)
    assert.deepEqual(identityDomain.global.get(), { id: 'secret-looking-invalid-id' })
    assert.ok(!JSON.stringify(identity).includes('secret-looking-invalid-id'))
    await storage.close()
    const reopened = await openTestStorage(t, { backend, root: storage.root })
    try {
      await assert.rejects(reopened.facility.open(spec), { code: 'invalid-record' })
      await assert.rejects(reopened.facility.open(identitySpec), { code: 'invalid-record' })
    } finally { await reopened.close() }
  })
}

test('a failed domain write returns only a generic warning and does not stop later history calls', async t => {
  const { facility } = await openTestStorage(t)
  const domain = await facility.open(spec)
  const store = createHistoryStore(domain)
  const secret = 'secret-looking-storage-error'
  const globalWrite = t.mock.method(domain.global, 'set', async () => { throw new Error(secret) })
  const failedIdentity = await store.device()
  assert.equal(failedIdentity.device, undefined)
  assert.match(failedIdentity.warning!, /设备标识/)
  assert.deepEqual(domain.global.get(), { id: null })
  globalWrite.mock.restore()
  assert.ok((await store.device()).device)
  const recordsWrite = t.mock.method(domain.table('records'), 'put', async () => { throw new Error(secret) })
  const failedAppend = await store.append(target, makeRecord())
  assert.match(failedAppend.warning!, /未保存/)
  assert.deepEqual(await store.read(target), { records: [] })
  recordsWrite.mock.restore()
  const saved = makeRecord()
  assert.deepEqual(await store.append(target, saved), {})
  assert.deepEqual(await store.read(target), { records: [saved] })
  assert.ok(!JSON.stringify({ failedIdentity, failedAppend }).includes(secret))
  await domain.close()
  assert.match((await store.device()).warning!, /设备标识/)
  assert.match((await store.read(target)).warning!, /损坏或无法读取/)
  assert.match((await store.append(target, makeRecord())).warning!, /未保存/)
})

test('v1 history is encrypted together with data and old client snapshots retain the previous shape', () => {
  const entries = new Map([['demo', { enabled: true, text: 'private-setting-value' }]])
  const credentials = emptyCredentials()
  const old = rawSnapshot({ entries: [...entries] })
  assert.deepEqual(decodeSnapshot(old, key), { entries, credentials })
  assert.deepEqual(decodeSnapshot(encodeSnapshot({ entries, credentials }, key), key), { entries, credentials })
  const history = [makeRecord()]
  const bytes = encodeSnapshot({ entries, credentials, history }, key)
  assert.ok(bytes.subarray(0, header.length).equals(header))
  for (const forbidden of [history[0].device.name, history[0].id, 'private-setting-value', 'history']) {
    assert.ok(!bytes.includes(Buffer.from(forbidden)))
  }
  assert.deepEqual(decodeSnapshot(bytes, key), { entries, credentials, history })
  const independentlyDecoded = rawDocument(bytes)
  assert.deepEqual(independentlyDecoded.history, history)
  assert.ok(!JSON.stringify(independentlyDecoded.history).includes('fixture-secret-value'))
  // 旧客户端只取自己认识的字段重写，历史可以消失，但不得虚构旧客户端的设备或时间。
  const rewritten = rawSnapshot({ entries: independentlyDecoded.entries, credentials: independentlyDecoded.credentials })
  assert.deepEqual(decodeSnapshot(rewritten, key), { entries, credentials })
})

test('malformed authenticated history is ignored without discarding valid settings or leaking unknown fields', () => {
  const entries = new Map([['demo', { enabled: true }]])
  const credentials = emptyCredentials()
  const damaged = { ...makeRecord(), privateValue: 'fixture-secret-value-unexpected' }
  const bytes = rawSnapshot({ entries: [...entries], credentials, history: [damaged] })
  const decoded = decodeSnapshot(bytes, key)
  assert.deepEqual(decoded.entries, entries)
  assert.deepEqual(decoded.credentials, credentials)
  assert.ok(!Object.hasOwn(decoded, 'history'))
  assert.match(decoded.historyWarning!, /历史格式无效/)
  assert.ok(!JSON.stringify(decoded).includes(damaged.privateValue))
  const warnings: string[] = []
  const rewritten = encodeSnapshot({ entries, credentials, history: [damaged] }, key, warning => warnings.push(warning))
  assert.deepEqual(decodeSnapshot(rewritten, key), { entries, credentials })
  assert.equal(warnings.length, 1)
})

test('near-full snapshots crop old history, then omit keys, then omit all history without losing data', () => {
  const latest = makeHistoryRecord(device, { direction: 'auto', result: 'success', changes: Array.from({ length: 20 }, (_, i) => ({
    id: 'demo', path: [`key${i}-${'abc'.repeat(6)}`], before: undefined, after: true, direction: 'push' })) })
  const history = [latest, makeRecord(), makeRecord()]
  const credentials = emptyCredentials()
  const data = (bytesAvailable: number) => {
    const contentSize = encodeSnapshot({ entries: new Map([['demo', { text: '' }]]), credentials }, key).length
    return new Map([['demo', { text: 'x'.repeat(MAX_SNAPSHOT_BYTES - contentSize - bytesAvailable) }]])
  }
  const availableForLatest = Buffer.byteLength(JSON.stringify([latest])) + Buffer.byteLength(',"history":')
  for (const available of [availableForLatest, availableForLatest - 400, 0]) {
    const entries = data(available)
    const warnings: string[] = []
    const bytes = encodeSnapshot({ entries, credentials, history }, key, warning => warnings.push(warning))
    assert.ok(bytes.length <= MAX_SNAPSHOT_BYTES)
    const decoded = decodeSnapshot(bytes, key)
    assert.deepEqual(decoded.entries, entries)
    assert.deepEqual(decoded.credentials, credentials)
    assert.equal(warnings.length, 1)
    if (available === availableForLatest) assert.deepEqual(decoded.history, [latest])
    else if (available === 0) {
      assert.ok(!Object.hasOwn(decoded, 'history'))
      assert.match(warnings[0], /未携带同步历史/)
    } else {
      assert.ok(decoded.history && decoded.history.length === 1)
      const reduced = decoded.history[0]
      assert.equal(reduced.id, latest.id)
      assert.ok(reduced.changes.length < latest.changes.length)
      assert.equal(reduced.changes.length + reduced.omittedChanges, latest.changes.length + latest.omittedChanges)
    }
  }
  assert.equal(latest.changes.length, 20)
  assert.equal(latest.omittedChanges, 0)
})
