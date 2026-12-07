import assert from 'node:assert/strict'
import test from 'node:test'
import {
  deepEqual, diffConfig, displayValue, flattenConfig, mergeConfig, previewValue, setPath, splitKey,
  stripExpressions, stripPaths, stripWhere,
} from '../src/patch-view.ts'

test('leaves are scalars and whole arrays, so a list is one unit', () => {
  const leaves = flattenConfig({ baseUrl: 'https://gw', models: [{ id: 'm1' }], nested: { count: 3 }, empty: {} })
  assert.deepEqual([...leaves.values()], ['https://gw', [{ id: 'm1' }], 3])
  assert.deepEqual([...leaves.keys()].map(splitKey), [['baseUrl'], ['models'], ['nested', 'count']])
})

test('diff reports added, removed and changed leaves', () => {
  const changes = diffConfig({ a: 1, b: { c: 2 }, gone: true }, { a: 2, b: { c: 2 }, added: 'x' })
  assert.deepEqual(changes.map(change => change.path), [['a'], ['added'], ['gone']])
  assert.deepEqual(changes.map(change => [change.before, change.after]), [[1, 2], [undefined, 'x'], [true, undefined]])
})

test('merge keeps keys from both sides and replaces arrays whole', () => {
  const merged = mergeConfig({ a: { one: 1, two: 2 }, list: [1, 2] }, { a: { two: 3 }, list: [9] })
  assert.deepEqual(merged, { a: { one: 1, two: 3 }, list: [9] })
  assert.equal(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true)
  assert.equal(deepEqual({ a: [1] }, { a: [2] }), false)
})

test('paths, expressions and predicates can be stripped before sync', () => {
  const config = { sync: { machineId: 'here', url: 'http://x' }, secret: 'token', script: { __jsExpr: 'process.cwd()' } }
  assert.deepEqual(stripPaths(config, [['sync', 'machineId']]), { sync: { url: 'http://x' }, secret: 'token', script: { __jsExpr: 'process.cwd()' } })
  assert.deepEqual(stripExpressions(config), { sync: { machineId: 'here', url: 'http://x' }, secret: 'token' })
  assert.deepEqual(stripWhere(config, path => path.join('.') !== 'secret'), { sync: { machineId: 'here', url: 'http://x' }, script: { __jsExpr: 'process.cwd()' } })
})

test('leaf filtering visits included descendants even if the group is excluded', () => {
  const config = { sync: { machineId: 'here', url: 'http://example.test' }, empty: {} }
  assert.deepEqual(stripWhere(config, path => path.join('.') === 'sync.url'), { sync: { url: 'http://example.test' } })
})

test('setPath writes a leaf without touching siblings', () => {
  const next = setPath({ a: { b: 1 }, c: 2 }, ['a', 'd'], 3)
  assert.deepEqual(next, { a: { b: 1, d: 3 }, c: 2 })
  assert.deepEqual(setPath({ a: 1 }, ['a'], undefined), {})
  assert.deepEqual(setPath({ providers: { old: { models: [] }, keep: true } }, ['providers', 'old', 'models'], undefined),
    { providers: { keep: true } })
  assert.deepEqual(setPath({ providers: { old: { models: [] } } }, ['providers', 'old', 'models'], undefined), {})
  assert.deepEqual(setPath({ a: 1 }, ['a', 'missing'], undefined), { a: 1 })
})

test('previews describe values without printing text bodies', () => {
  assert.equal(displayValue(undefined), '未设置')
  assert.equal(displayValue(true), 'true')
  assert.equal(displayValue(12), '12')
  assert.equal(displayValue('https://example.test'), '文本值')
  assert.equal(displayValue([1, 2, 3]), '列表（3 项）')
})
test('scope rows show a single-line value, truncated but readable', () => {
  assert.equal(previewValue(true), 'true')
  assert.equal(previewValue(12), '12')
  assert.equal(previewValue('system'), 'system')
  assert.equal(previewValue('line one\nline two'), 'line one line two')
  assert.equal(previewValue([{ id: 'm1' }, { id: 'm2' }]), '2 项：m1、m2')
  assert.equal(previewValue(['text', 'image']), '2 项：text、image')
  assert.equal(previewValue([{ name: 'no id' }]), '[{"name":"no id"}]')
  assert.equal(previewValue([]), '0 项：')
  assert.equal(previewValue(undefined), '')
  const long = previewValue('x'.repeat(400))
  assert.equal([...long].length, 300)
  assert.ok(long.endsWith('…'))
})
