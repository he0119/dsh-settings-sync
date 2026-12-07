import assert from 'node:assert/strict'
import test from 'node:test'
import { createConflictPlan, isConflictChoice } from '../src/conflict-plan.ts'
import type { ConflictChange, ConflictChoice, ConflictPlanInput } from '../src/conflict-plan.ts'
import { SyncError } from '../src/error.ts'
import { setPath } from '../src/patch-view.ts'
import type { PatchConfig } from '../src/patch-view.ts'

const entries = (configs: Record<string, PatchConfig>) => new Map(Object.entries(configs))
const choice = (id: string, path: string[], side: ConflictChoice['side']): ConflictChoice => ({ id, path, side })

function plan(local: Record<string, PatchConfig>, remote: Record<string, PatchConfig>, options: Partial<ConflictPlanInput> = {}) {
  const left = entries(local)
  const right = entries(remote)
  return createConflictPlan({ local: left, remote: right, rawLocal: left, rawRemote: right, ...options })
}

/** 按宿主已有的执行顺序模拟写入，确认混合决定不会覆盖其他键。 */
function applying(base: Map<string, PatchConfig>, changes: readonly ConflictChange[]) {
  const result = new Map(base)
  for (const change of [...changes.filter(change => change.after === undefined), ...changes.filter(change => change.after !== undefined)]) {
    result.set(change.id, setPath(result.get(change.id) ?? {}, change.path, change.after))
  }
  return Object.fromEntries(result)
}

test('mixed choices converge selected keys independently and leave others unchanged', () => {
  const local = { plugin: { nested: { a: 1, b: 'local private text', same: 9 }, ignored: false } }
  const remote = { plugin: { nested: { a: 2, b: 'remote private text', same: 9 }, ignored: true } }
  const result = plan(local, remote)
  assert.deepEqual(result.differences, [
    { id: 'plugin', path: ['ignored'], local: 'false', remote: 'true', canPush: true, canPull: true },
    { id: 'plugin', path: ['nested', 'a'], local: '1', remote: '2', canPush: true, canPull: true },
    { id: 'plugin', path: ['nested', 'b'], local: '文本值', remote: '文本值', canPush: true, canPull: true },
  ])
  assert.doesNotMatch(JSON.stringify(result.differences), /private text/)
  const choices = [choice('plugin', ['nested', 'a'], 'local'), choice('plugin', ['nested', 'b'], 'remote')]
  const resolved = result.resolve(choices)
  assert.deepEqual(result.resolve([...choices].reverse()), resolved)
  assert.deepEqual(resolved, {
    push: [{ id: 'plugin', path: ['nested', 'a'], before: 2, after: 1 }],
    pull: [{ id: 'plugin', path: ['nested', 'b'], before: 'local private text', after: 'remote private text' }],
  })
  assert.deepEqual(applying(entries(local), resolved.pull), { plugin: { nested: { a: 1, b: 'remote private text', same: 9 }, ignored: false } })
  assert.deepEqual(applying(entries(remote), resolved.push), { plugin: { nested: { a: 1, b: 'remote private text', same: 9 }, ignored: true } })
})

test('missing entries never count as clearing while an installed empty entry does', () => {
  const local = { uploadOnly: { enabled: true }, clearRemote: {}, clearLocal: { enabled: true } }
  const remote = { missingLocal: { enabled: false }, clearRemote: { enabled: true }, clearLocal: {} }
  const result = plan(local, remote)
  assert.deepEqual(result.differences.map(({ id, canPush, canPull }) => [id, canPush, canPull]), [
    ['clearLocal', true, true], ['clearRemote', true, true], ['missingLocal', false, false], ['uploadOnly', true, false],
  ])
  assert.throws(() => result.resolve([choice('uploadOnly', ['enabled'], 'remote')]), SyncError)
  for (const side of ['local', 'remote'] as const) {
    assert.throws(() => result.resolve([choice('missingLocal', ['enabled'], side)]), SyncError)
  }
  const resolved = result.resolve([choice('uploadOnly', ['enabled'], 'local'), choice('clearRemote', ['enabled'], 'local'),
    choice('clearLocal', ['enabled'], 'remote')])
  assert.deepEqual(applying(entries(local), resolved.pull), { uploadOnly: { enabled: true }, clearRemote: {}, clearLocal: {} })
  assert.deepEqual(applying(entries(remote), resolved.push), { missingLocal: { enabled: false }, clearRemote: {}, clearLocal: {}, uploadOnly: { enabled: true } })
})

test('object versus scalar or array is one choice, producing complete leaf changes', () => {
  const local = { plugin: { first: { a: 1, b: 2 }, second: ['list text'], keep: true } }
  const remote = { plugin: { first: 3, second: { x: 4, y: 5 }, keep: true } }
  const result = plan(local, remote)
  assert.deepEqual(result.differences, [
    { id: 'plugin', path: ['first'], local: '对象', remote: '3', canPush: true, canPull: true },
    { id: 'plugin', path: ['second'], local: '列表（1 项）', remote: '对象', canPush: true, canPull: true },
  ])
  for (const side of ['local', 'remote'] as const) {
    const resolved = result.resolve([choice('plugin', ['first'], side), choice('plugin', ['second'], side)])
    if (side === 'local') assert.deepEqual(applying(entries(remote), resolved.push), local)
    else assert.deepEqual(applying(entries(local), resolved.pull), remote)
  }
  const mixed = result.resolve([choice('plugin', ['first'], 'local'), choice('plugin', ['second'], 'remote')])
  const expected = { plugin: { first: { a: 1, b: 2 }, second: { x: 4, y: 5 }, keep: true } }
  assert.deepEqual(applying(entries(remote), mixed.push), expected)
  assert.deepEqual(applying(entries(local), mixed.pull), expected)
  assert.throws(() => result.resolve([choice('plugin', ['first'], 'local'), choice('plugin', ['first', 'a'], 'remote')]), SyncError)
  assert.throws(() => result.resolve([choice('plugin', ['second', 'x'], 'remote')]), SyncError)
})

test('objects missing from one side can be selected by child; arrays are atomic', () => {
  const local = { plugin: { first: { a: 1, b: 2 }, array: ['hidden A', 1], empty: {} } }
  const remote = { plugin: { array: ['hidden B', 1] } }
  const result = plan(local, remote)
  assert.deepEqual(result.differences.map(({ path }) => path), [['array'], ['first', 'a'], ['first', 'b']])
  assert.doesNotMatch(JSON.stringify(result.differences), /hidden/)
  const changes = result.resolve([choice('plugin', ['first', 'a'], 'local'), choice('plugin', ['first', 'b'], 'remote')])
  assert.deepEqual(applying(entries(remote), changes.push), { plugin: { array: ['hidden B', 1], first: { a: 1 } } })
  assert.deepEqual(applying(entries(local), changes.pull), { plugin: { first: { a: 1 }, array: ['hidden A', 1], empty: {} } })
  assert.throws(() => result.resolve([choice('plugin', ['array', '0'], 'remote')]), SyncError)
})

test('filtered fields and entire shape changes covering them are not choices', () => {
  const rawLocal = entries({ plugin: { blocked: { fixed: 'SECRET', safe: 1 }, normal: { secret: 'SECRET', safe: 1 },
    expr: { a: { __jsExpr: 'SECRET' }, b: 1 }, excluded: true } })
  const rawRemote = entries({ plugin: { blocked: 5, normal: { secret: 'OTHER', safe: 2 }, expr: 3, excluded: false } })
  const local = { plugin: { blocked: { safe: 1 }, normal: { safe: 1 } } }
  const remote = { plugin: { blocked: 5, normal: { safe: 2 }, expr: 3 } }
  const result = plan(local, remote, { rawLocal, rawRemote })
  assert.deepEqual(result.differences.map(({ path }) => path), [['normal', 'safe']])
  assert.doesNotMatch(JSON.stringify(result.differences), /secret|SECRET|OTHER|expr|blocked/)
  assert.throws(() => result.resolve([choice('plugin', ['blocked'], 'remote')]), SyncError)
  assert.throws(() => result.resolve([choice('plugin', ['normal', 'secret'], 'local')]), SyncError)
  const resolved = result.resolve([choice('plugin', ['normal', 'safe'], 'remote')])
  assert.deepEqual(applying(rawLocal, resolved.pull).plugin, { blocked: { fixed: 'SECRET', safe: 1 }, normal: { secret: 'SECRET', safe: 2 },
    expr: { a: { __jsExpr: 'SECRET' }, b: 1 }, excluded: true })
})

test('static protections cover unconfigured child paths and callbacks reject whole groups', () => {
  const result = plan({ plugin: { protectedGroup: 1, safe: 2, callback: 3, blocked: { a: 1, b: 2 } } },
    { plugin: { protectedGroup: { visible: 7 }, safe: 4, callback: 5, blocked: 9 } }, {
      protectedPaths: [{ id: 'plugin', path: ['protectedGroup', 'notCurrentlySet'] }],
      isProtected: (id, path) => id === 'plugin' && (path.join('.') === 'callback' || path.join('.') === 'blocked.a'),
    })
  assert.deepEqual(result.differences.map(({ path }) => path), [['safe']])
  assert.throws(() => result.resolve([choice('plugin', ['protectedGroup'], 'local')]), SyncError)
})

test('strict choices reject malformed, duplicate, unlisted and stale paths; dotted literal paths stay distinct', () => {
  const result = plan({ plugin: { 'a.b': 1, a: { b: 2 }, same: true } }, { plugin: { 'a.b': 3, a: { b: 4 }, same: true } })
  assert.deepEqual(result.differences.map(({ path }) => path), [['a', 'b'], ['a.b']])
  const nested = choice('plugin', ['a', 'b'], 'remote')
  const literal = choice('plugin', ['a.b'], 'local')
  assert.deepEqual(result.resolve([nested, literal]), {
    push: [{ id: 'plugin', path: ['a.b'], before: 3, after: 1 }],
    pull: [{ id: 'plugin', path: ['a', 'b'], before: 2, after: 4 }],
  })
  for (const invalid of [undefined, null, [], {}, [nested, nested], [{ ...nested, side: 'both' }],
    [{ ...nested, path: 'a.b' }], [{ ...nested, path: [] }], [{ ...nested, path: [1] }], [{ ...nested, extra: true }],
    [{ ...nested, id: 'unknown' }], [choice('plugin', ['same'], 'local')], [choice('plugin', ['a'], 'remote')],
    Array(1), [{ ...nested, path: Array(1) }]]) {
    assert.throws(() => result.resolve(invalid), SyncError)
  }
  assert.equal(isConflictChoice(literal), true)
  assert.equal(isConflictChoice({ ...literal, extra: true }), false)
})
