import assert from 'node:assert/strict'
import test from 'node:test'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendHistory, createHistoryStore, historyTarget, makeHistoryRecord, MAX_HISTORY_BYTES,
  MAX_HISTORY_CHANGES, MAX_HISTORY_RECORD_BYTES, MAX_HISTORY_RECORDS, parseHistory } from '../src/history.ts'
import type { HistoryDevice, HistoryRecord } from '../src/history.ts'
import { decodeSnapshot, encodeSnapshot, emptyCredentials, MAX_SNAPSHOT_BYTES } from '../src/snapshot.ts'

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

async function directory(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-settings-sync-history-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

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

test('device identity is private, random and stable across restarts, with independent device names', async t => {
  const root = await directory(t)
  const first = createHistoryStore(join(root, 'one'), '笔记本')
  const second = createHistoryStore(join(root, 'one'), '改名后')
  const separate = createHistoryStore(join(root, 'two'), '台式机')
  const [a, b, c] = await Promise.all([first.device(), second.device(), separate.device()])
  assert.ok(a.device && b.device && c.device)
  assert.equal(a.device.id, b.device.id)
  assert.notEqual(a.device.id, c.device.id)
  assert.equal(a.device.name, '笔记本')
  assert.equal(b.device.name, '改名后')
  assert.equal(c.device.name, '台式机')
  assert.deepEqual(JSON.parse(await readFile(join(root, 'one', 'device.json'), 'utf8')), { version: 1, id: a.device.id })
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(root, 'one'))).mode & 0o777, 0o700)
    assert.equal((await stat(join(root, 'one', 'device.json'))).mode & 0o777, 0o600)
  }
})

test('history stores only successful key metadata and credential counts, isolated by target', async t => {
  const root = await directory(t)
  const store = createHistoryStore(root, '工作电脑')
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
  assert.deepEqual(await createHistoryStore(root).read(target), { records: [saved] })
  for (const other of [historyTarget('https://other.test/sync.bin', username, key), historyTarget(url, 'other', key),
    historyTarget(url, username, Buffer.alloc(32, 2))]) {
    assert.notEqual(other, target)
    assert.deepEqual(await store.read(other), { records: [] })
  }
  const file = join(root, `history-${target}.json`)
  const text = await readFile(file, 'utf8')
  for (const forbidden of ['fixture-secret-value', 'fixture-private-credential', url, username, key.toString('hex')]) {
    assert.ok(!text.includes(forbidden))
  }
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.deepEqual((await readdir(root)).sort(), ['device.json', `history-${target}.json`].sort())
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

test('concurrent local appends do not lose any committed record or leave temporary files', async t => {
  const root = await directory(t)
  const first = createHistoryStore(root)
  const second = createHistoryStore(root)
  const records = Array.from({ length: 4 }, makeRecord)
  assert.deepEqual(await Promise.all(records.map((record, i) => (i % 2 ? first : second).append(target, record))), [{}, {}, {}, {}])
  assert.deepEqual(new Set((await first.read(target)).records.map(record => record.id)), new Set(records.map(record => record.id)))
  assert.deepEqual(await readdir(root), [`history-${target}.json`])
})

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
  const root = await directory(t)
  const store = createHistoryStore(root)
  for (const item of big) assert.deepEqual(await store.append(target, item), {})
  const saved = await store.read(target)
  assert.ok(saved.records.length < big.length)
  assert.deepEqual(saved.records[0], big.at(-1))
  assert.ok((await stat(join(root, `history-${target}.json`))).size <= MAX_HISTORY_BYTES)
})

test('corrupt local history and device identity do not throw or silently invent a new identity', async t => {
  const root = await directory(t)
  const store = createHistoryStore(root)
  assert.ok((await store.device()).device)
  const filename = join(root, `history-${target}.json`)
  const corrupt = '{secret-looking-invalid-json'
  await writeFile(filename, corrupt, { mode: 0o600 })
  const read = await store.read(target)
  assert.deepEqual(read.records, [])
  assert.match(read.warning!, /损坏或无法读取/)
  const append = await store.append(target, makeRecord())
  assert.match(append.warning!, /未保存/)
  assert.equal(await readFile(filename, 'utf8'), corrupt)
  await writeFile(filename, 'x'.repeat(MAX_HISTORY_BYTES + 1), { mode: 0o600 })
  assert.match((await store.read(target)).warning!, /损坏或无法读取/)
  const deviceFile = join(root, 'device.json')
  await writeFile(deviceFile, '{}')
  const identity = await store.device()
  assert.equal(identity.device, undefined)
  assert.match(identity.warning!, /设备标识/)
  assert.equal(await readFile(deviceFile, 'utf8'), '{}')
  assert.ok(!JSON.stringify({ read, append, identity }).includes(corrupt))
  assert.match((await store.read('../secret')).warning!, /损坏或无法读取/)
  if (process.platform !== 'win32') {
    await chmod(root, 0o755)
    assert.ok((await store.device()).warning)
  }
})

test('history refuses symbolic links as files or locks without touching the linked file', { skip: process.platform === 'win32' }, async t => {
  const root = await directory(t)
  const store = createHistoryStore(root)
  const other = join(root, 'other-file')
  const file = join(root, `history-${target}.json`)
  await writeFile(other, 'do-not-read-or-replace', { mode: 0o600 })
  await symlink(other, file)
  assert.match((await store.read(target)).warning!, /损坏或无法读取/)
  assert.match((await store.append(target, makeRecord())).warning!, /未保存/)
  await rm(file)
  await symlink(other, `${file}.lock`)
  assert.match((await store.append(target, makeRecord())).warning!, /未保存/)
  await symlink(other, join(root, 'device.json'))
  assert.match((await store.device()).warning!, /设备标识/)
  assert.equal(await readFile(other, 'utf8'), 'do-not-read-or-replace')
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
