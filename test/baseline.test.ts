import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { baselineDigest, baselineDomainSpec, baselineScope, createDomainBaselineStore } from '../src/baseline-store.ts'
import type { BaselineStore } from '../src/baseline-store.ts'
import { MissingEntryError, SyncError } from '../src/error.ts'
import { stripExpressions } from '../src/patch-view.ts'
import type { PatchConfig } from '../src/patch-view.ts'
import { decodeSnapshot, emptyCredentials, encodeSnapshot } from '../src/snapshot.ts'
import { createSync } from '../src/sync.ts'
import type { PatchAccess, SyncOptions } from '../src/sync.ts'
import type { SnapshotTransport } from '../src/webdav.ts'
import { openTestStorage } from './storage-fixture.ts'

const key = Buffer.alloc(32, 0x12)
const url = 'https://dav.test/private/target.bin'
const username = 'fake-user'
type Configs = Record<string, PatchConfig>
const spec = baselineDomainSpec('settings_sync_baseline')
const backends = ['json', 'sqlite'] as const

async function fixture(t: TestContext, initial: Configs, incoming: Configs = initial, backend: 'json' | 'sqlite' = 'json') {
  let storage: Awaited<ReturnType<typeof openTestStorage>>
  // 测试可能多次重开，清理目录前先关闭最后打开的后端。
  t.after(async () => { await storage?.close() })
  storage = await openTestStorage(t, { backend })
  let domain = await storage.facility.open(spec)
  async function reopen() {
    await domain.close()
    await storage.close()
    storage = await openTestStorage(t, { backend, root: storage.root })
    domain = await storage.facility.open(spec)
  }
  const store = () => createDomainBaselineStore(domain)
  const local = new Map(Object.entries(structuredClone(initial)))
  const written: string[] = []
  const access: PatchAccess = {
    read: () => new Map([...local].map(([id, config]) => [id, structuredClone(config)])),
    async write(id, config) { written.push(id); local.set(id, structuredClone(config)) },
  }
  let bytes: Buffer | undefined
  let remoteKey = key
  let writes = 0
  function replaceRemote(config: Configs | undefined, nextKey = key) {
    remoteKey = nextKey
    bytes = config && encodeSnapshot({ entries: new Map(Object.entries(config)), credentials: emptyCredentials() }, nextKey)
  }
  replaceRemote(incoming)
  const transport: SnapshotTransport = {
    async read() { return bytes ? { bytes, etag: '"version"' } : null },
    async write(next) { bytes = next; writes += 1 },
  }
  const options: SyncOptions = { access, transport, url, key, username }
  const start = (source = access, persistence = store()) => createSync(source, undefined, persistence)
  const auto = (extra: Partial<SyncOptions> = {}) => start()({ ...options, direction: 'auto', ...extra })
  const remote = () => decodeSnapshot(bytes!, remoteKey).entries
  return { get domain() { return domain }, reopen, store, local, access, written, options, start, auto, remote, replaceRemote, writes: () => writes }
}

test('官方 JSON 和 SQLite 只存摘要；重启后双向传播修改、删除及重新添加', async t => {
  for (const backend of backends) await t.test(backend, async sub => {
    const initial = { demo: { remove: 'private-text-value', preference: 'original-value', items: [{ b: 2, a: 1 }] } }
    const f = await fixture(sub, initial, initial, backend)
    assert.equal(await f.store().read(), null)
    assert.match((await f.auto()).summary, /上传 0 项，下载 0 项/)
    const document = f.domain.global.get().document
    assert.ok(document)
    assert.doesNotMatch(document, /private-text-value|original-value|dav\.test|fake-user|1212121212121212/)
    await f.reopen()
    assert.equal(await f.store().read(), document)
    f.local.set('demo', { preference: 'original-value', items: [{ a: 1, b: 2 }] })
    assert.match((await f.auto()).summary, /上传 1 项，下载 0 项/)
    assert.deepEqual(f.remote().get('demo'), f.local.get('demo'))
    await f.reopen()
    f.replaceRemote({ demo: { preference: 'remote-change', items: [{ b: 2, a: 1 }] } })
    assert.match((await f.auto()).summary, /上传 0 项，下载 1 项/)
    assert.equal(f.local.get('demo')?.preference, 'remote-change')
    f.replaceRemote({ demo: { preference: 'remote-change', items: [{ a: 1, b: 2 }], remove: 'different-new-value' } })
    assert.match((await f.auto()).summary, /上传 0 项，下载 1 项/)
    assert.equal(f.local.get('demo')?.remove, 'different-new-value')
    f.replaceRemote({ demo: { preference: 'remote-change', items: [{ a: 1, b: 2 }] } })
    assert.match((await f.auto()).summary, /上传 0 项，下载 1 项/)
    assert.equal(Object.hasOwn(f.local.get('demo')!, 'remove'), false)
    f.local.set('demo', { ...f.local.get('demo')!, remove: null })
    assert.match((await f.auto()).summary, /上传 1 项，下载 0 项/)
    assert.equal(f.remote().get('demo')?.remove, null)
  })
})

test('已经比较过的条目能传播真正新增的键，但首次差异跨重启仍然需要确认', async t => {
  const f = await fixture(t, { demo: { unchanged: true, firstDifference: 1 } }, { demo: { unchanged: true, firstDifference: 2 } })
  assert.match((await f.auto()).summary, /需要手动确认：demo:firstDifference/)
  assert.equal(f.writes(), 0)
  await f.reopen()
  f.local.set('demo', { ...f.local.get('demo')!, newLocal: true })
  f.replaceRemote({ demo: { unchanged: true, firstDifference: 2, newRemote: false } })
  const result = await f.auto()
  assert.match(result.summary, /上传 1 项，下载 1 项/)
  assert.match(result.summary, /需要手动确认：demo:firstDifference/)
  assert.deepEqual(f.local.get('demo'), { unchanged: true, firstDifference: 1, newLocal: true, newRemote: false })
  assert.deepEqual(f.remote().get('demo'), { unchanged: true, firstDifference: 2, newLocal: true, newRemote: false })
  f.local.set('local-new-entry', { value: true })
  f.replaceRemote({ demo: f.remote().get('demo')!, 'remote-new-entry': { value: false } })
  assert.match((await f.auto()).summary, /上传 0 项，下载 0 项/)
  assert.equal(f.remote().has('local-new-entry'), false)
  assert.equal(f.local.has('remote-new-entry'), false)
})

test('两边同时修改或删除与修改冲突时不自动覆盖，空条目不同于未安装', async t => {
  const f = await fixture(t, { demo: { v: 1 }, empty: {} })
  await f.auto()
  f.local.set('demo', { v: 2 })
  f.replaceRemote({ demo: { v: 3 }, empty: {} })
  assert.match((await f.auto()).summary, /需要手动确认：demo:v/)
  f.local.set('demo', {})
  assert.match((await f.auto()).summary, /需要手动确认：demo:v/)
  assert.equal(f.local.get('demo')?.v, undefined)
  f.local.set('empty', { newKey: 3 })
  assert.match((await f.auto()).summary, /上传 1 项，下载 0 项/)
  assert.equal(f.remote().get('empty')?.newKey, 3)
  f.local.delete('empty')
  assert.match((await f.auto()).summary, /上传 0 项，下载 0 项/)
  assert.equal(f.remote().get('empty')?.newKey, 3)
  f.local.set('empty', {})
  assert.match((await f.auto()).summary, /上传 1 项，下载 0 项/)
  assert.deepEqual(f.remote().get('empty'), {})
})

test('两端独立新增互相重叠的父子键时不自动交换或覆盖值', async t => {
  const f = await fixture(t, { demo: {} })
  await f.auto()
  f.local.set('demo', { x: 1 })
  f.replaceRemote({ demo: { x: { y: 2 } } })
  const status = await f.auto()
  assert.match(status.summary, /上传 0 项，下载 0 项/)
  assert.match(status.summary, /需要手动确认：/)
  assert.match(status.summary, /demo:x.y/)
  assert.deepEqual(f.local.get('demo'), { x: 1 })
  assert.deepEqual(f.remote().get('demo'), { x: { y: 2 } })
})

test('远端完整条目消失不当作删除，重新出现不借用先前基准', async t => {
  const f = await fixture(t, { demo: { v: 1 }, keep: { v: 2 } })
  await f.auto()
  f.replaceRemote({ keep: { v: 2 } })
  assert.match((await f.auto()).summary, /上传 0 项，下载 0 项/)
  f.replaceRemote({ demo: {}, keep: { v: 2 } })
  assert.match((await f.auto()).summary, /需要手动确认：demo:v/)
  assert.deepEqual(f.local.get('demo'), { v: 1 })
})

test('手动首次上传、无实际改动直接返回的相同配置均建立可跨次使用的基准', async t => {
  const f = await fixture(t, { demo: { v: 1 } })
  f.replaceRemote(undefined)
  const sync = f.start()
  const input = { ...f.options, direction: 'push' as const }
  const preview = await sync(input)
  assert.equal(f.writes(), 0)
  await sync({ ...input, confirmation: preview.confirmation })
  f.local.set('demo', { v: 2 })
  assert.match((await f.auto()).summary, /上传 1 项，下载 0 项/)
  await f.start().invalidateBaseline()
  const confirmationOnly = f.start()
  const equal = await confirmationOnly(input)
  assert.deepEqual(equal.changed, [])
  assert.equal(equal.confirmation, undefined)
  f.replaceRemote({ demo: { v: 3 } })
  assert.match((await f.auto()).summary, /上传 0 项，下载 1 项/)
  assert.deepEqual(f.local.get('demo'), { v: 3 })
})

test('手动下载部分成功与跳过时，只记住已写入的键', async t => {
  const f = await fixture(t, { a: { v: 1 }, b: { v: 1 }, c: { v: 1 } }, { a: { v: 2 }, b: { v: 2 }, c: { v: 2 } })
  const access: PatchAccess = {
    read: f.access.read,
    async write(id, next) {
      if (id === 'b') throw new MissingEntryError('条目没有安装。')
      if (id === 'c') throw new SyncError('写入失败。')
      await f.access.write(id, next)
    },
  }
  const sync = f.start(access)
  const input = { ...f.options, access, direction: 'pull' as const }
  const preview = await sync(input)
  const result = await sync({ ...input, confirmation: preview.confirmation })
  assert.deepEqual(result.applied, ['a:v'])
  assert.match(result.summary, /同步停在「c」/)
  assert.match(result.summary, /已跳过：b/)
  f.local.set('a', { v: 3 })
  assert.match((await f.auto()).summary, /上传 1 项，下载 0 项/)
  assert.equal(f.remote().get('a')?.v, 3)
  assert.equal(f.local.get('b')?.v, 1)
  assert.equal(f.local.get('c')?.v, 1)
})

test('更改同步地址、账号、范围、密钥或秘密过滤身份时不会借用旧基准', async t => {
  for (const [label, extra] of Object.entries({ url: { url: 'https://dav.test/other.bin' }, username: { username: 'other-user' },
    localOnly: { localOnly: ['demo:other'] }, filter: { baselineFilterIdentity: [['demo', [['v']]]] }, key: { key: Buffer.alloc(32, 0x45) } })) {
    await t.test(label, async sub => {
      const f = await fixture(sub, { demo: { v: 1 } })
      await f.auto()
      f.replaceRemote({ demo: { v: 2 } }, 'key' in extra ? extra.key : key)
      assert.match((await f.auto(extra)).summary, /需要手动确认：demo:v/)
      assert.deepEqual(f.local.get('demo'), { v: 1 })
      assert.equal(f.writes(), 0)
    })
  }
})

test('含表达式的父键移除保护后不将未见过的子键视为新键', async t => {
  const f = await fixture(t, { demo: { common: 1, group: { computed: { __jsExpr: 'local-expression' } } } }, { demo: { common: 1 } })
  await f.auto({ filter: stripExpressions })
  f.local.set('demo', { common: 1 })
  f.replaceRemote({ demo: { common: 1, group: { computed: true, newKey: true } } })
  assert.match((await f.auto({ filter: stripExpressions })).summary, /需要手动确认/)
  assert.deepEqual(f.local.get('demo'), { common: 1 })
  assert.equal(f.writes(), 0)
})

test('远端快照缺失、恢复前主动失效和基准文档缺失都不能触发旧值删除', async t => {
  for (const action of ['missing-snapshot', 'restore', 'missing-document']) {
    await t.test(action, async sub => {
      const f = await fixture(sub, { demo: { v: 1 } })
      await f.auto()
      if (action === 'missing-snapshot') {
        f.replaceRemote(undefined)
        assert.match((await f.auto()).summary, /远端还没有配置快照/)
      } else if (action === 'restore') await f.start().invalidateBaseline()
      else await f.domain.global.set({ document: null })
      await f.reopen()
      f.replaceRemote({ demo: {} })
      assert.match((await f.auto()).summary, /需要手动确认：demo:v/)
      assert.deepEqual(f.local.get('demo'), { v: 1 })
    })
  }
})

test('损坏、旧格式和摘要签名错误的文档都降级为首次比较并提示', async t => {
  for (const backend of backends) await t.test(backend, async sub => {
    for (const action of ['broken-json', 'old-format', 'wrong-tag']) await sub.test(action, async scenario => {
      const initial = { demo: { v: 1 } }
      const f = await fixture(scenario, initial, initial, backend)
      await f.auto()
      const data = JSON.parse(f.domain.global.get().document!)
      if (action === 'wrong-tag') data.tag = '0'.repeat(64)
      if (action === 'old-format') data.version = 0
      await f.domain.global.set({ document: action === 'broken-json' ? '{' : JSON.stringify(data) })
      await f.reopen()
      f.replaceRemote({ demo: { v: 2 } })
      const result = await f.auto()
      assert.match(result.summary, /基准已损坏或格式过旧/)
      assert.match(result.summary, /需要手动确认：demo:v/)
      assert.deepEqual(f.local.get('demo'), { v: 1 })
      assert.match((await f.auto()).summary, /需要手动确认：demo:v/)
    })
  })
})

test('读取失败、写前失效保存失败不会进行同步；成功写配置后基准保存失败也不借用旧基准', async t => {
  const f = await fixture(t, { demo: { v: 1 } })
  await f.auto()
  f.local.set('demo', { v: 2 })
  const persistence = f.store()
  const readFail: BaselineStore = { read: async () => { throw new Error('disk failure') }, write: persistence.write }
  const input = { ...f.options, direction: 'auto' as const }
  await assert.rejects(f.start(f.access, readFail)(input), /读取自动同步基准失败/)
  const writeFail: BaselineStore = { read: persistence.read, write: async () => { throw new Error('disk failure') } }
  await assert.rejects(f.start(f.access, writeFail)(input), /保存自动同步基准失败/)
  assert.equal(f.writes(), 0)
  let writes = 0
  const afterWriteFail: BaselineStore = { read: persistence.read, async write(next) {
    if (++writes > 1) throw new Error('disk failure')
    await persistence.write(next)
  } }
  await assert.rejects(f.start(f.access, afterWriteFail)(input), /保存自动同步基准失败/)
  assert.equal(f.writes(), 1)
  assert.equal(f.remote().get('demo')?.v, 2)
  // 配置写成功、基准保存失败后，若下一次比较前本机改回旧值，绝不能凭旧基准自动下载。
  await f.reopen()
  f.local.set('demo', { v: 1 })
  assert.match((await f.auto()).summary, /需要手动确认：demo:v/)
  assert.deepEqual(f.local.get('demo'), { v: 1 })
})

test('官方记录关闭后读取和写入都失败，不能自动同步或将其视为空基准', async t => {
  for (const backend of backends) await t.test(backend, async sub => {
    const initial = { demo: { v: 1 } }
    const f = await fixture(sub, initial, initial, backend)
    await f.auto()
    const store = f.store()
    const original = await store.read()
    f.local.set('demo', { v: 2 })
    await f.domain.close()
    await assert.rejects(store.read(), /读取自动同步基准失败/)
    await assert.rejects(store.write('test'), /保存自动同步基准失败/)
    await assert.rejects(f.auto(), /读取自动同步基准失败/)
    assert.equal(f.writes(), 0)
    assert.deepEqual(f.written, [])
    await f.reopen()
    assert.equal(await f.store().read(), original)
  })
})

test('手动下载成功后基准保存失败会列出实际已写键并停止后续写入', async t => {
  const f = await fixture(t, { a: { v: 1 }, b: { v: 1 } }, { a: { v: 2 }, b: { v: 2 } })
  const persistence = f.store()
  let writes = 0
  const failing: BaselineStore = { read: persistence.read, async write(next) {
    if (++writes > 1) throw new Error('disk failure')
    await persistence.write(next)
  } }
  const sync = f.start(f.access, failing)
  const args = { ...f.options, direction: 'pull' as const }
  const preview = await sync(args)
  const result = await sync({ ...args, confirmation: preview.confirmation })
  assert.deepEqual(result.applied, ['a:v'])
  assert.match(result.summary, /保存自动同步基准失败/)
  assert.deepEqual(f.local.get('a'), { v: 2 })
  assert.deepEqual(f.local.get('b'), { v: 1 })
})

test('官方存储按记录名称和各自的根目录隔离基准', async t => {
  for (const backend of backends) await t.test(backend, async sub => {
    const a = await openTestStorage(sub, { backend })
    const b = await openTestStorage(sub, { backend })
    const first = createDomainBaselineStore(await a.facility.open(spec))
    const another = createDomainBaselineStore(await a.facility.open(baselineDomainSpec('settings_sync_baseline_other')))
    const separate = createDomainBaselineStore(await b.facility.open(spec))
    await first.write('first')
    assert.equal(await another.read(), null)
    assert.equal(await separate.read(), null)
    await another.write('another')
    await separate.write('separate')
    assert.equal(await first.read(), 'first')
    assert.equal(await another.read(), 'another')
    assert.equal(await separate.read(), 'separate')
  })
})

test('官方存储拒绝不符合基准结构的记录，不能当作缺失', async t => {
  for (const backend of backends) await t.test(backend, async sub => {
    const storage = await openTestStorage(sub, { backend })
    // 用同名的宽松结构模拟不符合本插件格式的已持久化记录。
    const incompatible = defineDomain({ ...spec, global: {
      schema: z.object({ document: z.string(), extra: z.boolean() }),
      initial: { document: '', extra: true },
    } })
    const domain = await storage.facility.open(incompatible)
    await domain.global.set({ document: 'test', extra: true })
    await domain.close()
    await storage.close()
    const reopened = await openTestStorage(sub, { backend, root: storage.root })
    try {
      await assert.rejects(reopened.facility.open(spec), { code: 'invalid-record' })
    } finally { await reopened.close() }
  })
})

test('基准结构拒绝多余字段及超出 UTF-8 字节上限的文档，写入失败保留旧值', async t => {
  const f = await fixture(t, { demo: { v: 1 } })
  await f.auto()
  const original = await f.store().read()
  const schema = spec.global.schema
  assert.equal(schema.safeParse({ document: null }).success, true)
  assert.equal(schema.safeParse({}).success, false)
  assert.equal(schema.safeParse({ document: 1 }).success, false)
  assert.equal(schema.safeParse({ document: null, extra: true }).success, false)
  const limit = 32 * 1024 * 1024
  const withinLimit = 'a'.repeat(limit - 3) + '界'
  assert.equal(Buffer.byteLength(withinLimit), limit)
  assert.equal(schema.safeParse({ document: withinLimit }).success, true)
  const overLimit = withinLimit + 'a'
  assert.equal(overLimit.length < limit, true)
  assert.equal(schema.safeParse({ document: overLimit }).success, false)
  await assert.rejects(f.store().write(overLimit), /保存自动同步基准失败/)
  await f.reopen()
  assert.equal(await f.store().read(), original)
})

test('损坏基准在手动预览时只提示，确认或自动检查才修复', async t => {
  const f = await fixture(t, { demo: { v: 1 } })
  await f.auto()
  await f.domain.global.set({ document: 'invalid' })
  await f.reopen()
  f.replaceRemote({ demo: { v: 2 } })
  const sync = f.start()
  const input = { ...f.options, direction: 'pull' as const }
  const preview = await sync(input)
  assert.match(preview.summary, /基准已损坏或格式过旧/)
  assert.equal(await f.store().read(), 'invalid')
  assert.deepEqual(f.local.get('demo'), { v: 1 })
  await sync({ ...input, confirmation: preview.confirmation })
  assert.notEqual(await f.store().read(), 'invalid')
  f.local.set('demo', { v: 3 })
  assert.match((await f.auto()).summary, /上传 1 项，下载 0 项/)
})

test('摘要使用稳定 JSON 和密钥，区分不存在、null、列表顺序及不同键', () => {
  const scope = baselineScope(key, url, username, [], { b: 1, a: 2 })
  assert.equal(scope, baselineScope(key, url, username, [], { a: 2, b: 1 }))
  const digest = (value: Parameters<typeof baselineDigest>[4]) => baselineDigest(key, scope, 'demo', 'v', value)
  assert.equal(digest([{ a: 1, b: 2 }]), digest([{ b: 2, a: 1 }]))
  assert.notEqual(digest([1, 2]), digest([2, 1]))
  assert.notEqual(digest(null), digest(undefined))
  assert.notEqual(digest(1), digest('1'))
  assert.notEqual(digest('private'), baselineDigest(key, scope, 'demo', 'other', 'private'))
  assert.notEqual(digest('private'), baselineDigest(Buffer.alloc(32), scope, 'demo', 'v', 'private'))
})
