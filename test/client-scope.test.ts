import assert from 'node:assert/strict'
import test from 'node:test'
import { dictionaries, scopeSourceLabel } from '../src/client/locales.ts'
import { groupSelection, makeGroups } from '../src/client/selection-tree-model.ts'
import { localOnlyState, toggleLocalOnly } from '../src/local-only.ts'

for (const [locale, dictionary] of Object.entries(dictionaries)) {
  const t = (key: keyof typeof dictionaries.zh) => dictionary[key]

  test(`${locale}：两端清单完整时的位置标注与排除规则不同`, () => {
    const locations = (['local', 'remote', 'both'] as const).map(source => scopeSourceLabel(source, 'ready', true, false, t))
    assert.deepEqual(locations, [t('scopeSourceLocal'), t('scopeSourceRemote'), t('scopeSourceBoth')])
    assert.equal(new Set([...locations, t('localOnlyBadge')]).size, 4)
  })

  test(`${locale}：未能读取远端时不声称条目仅存在于本机`, () => {
    for (const status of ['not-configured', 'unavailable'] as const) {
      for (const credential of [false, true]) {
        assert.equal(scopeSourceLabel('local', status, true, credential, t), t('scopeSourceLocalUnknown'))
      }
    }
    assert.notEqual(t('scopeSourceLocalUnknown'), t('scopeSourceLocal'))
  })

  test(`${locale}：本机凭据清单不完整时仅凭据的位置标注保留未知`, () => {
    assert.equal(scopeSourceLabel('remote', 'ready', false, true, t), t('scopeSourceRemoteUnknown'))
    assert.equal(scopeSourceLabel('remote', 'ready', false, false, t), t('scopeSourceRemote'))
    assert.equal(scopeSourceLabel('remote', 'ready', true, true, t), t('scopeSourceRemote'))
    assert.notEqual(t('scopeSourceRemote'), t('scopeSourceRemoteUnknown'))
  })
}

for (const order of ['自身值在前', '子键在前']) {
  test(`${order}：同一路径的自身值和子键只有一个分组复选框`, () => {
    const entries = [
      { id: 'demo:mode', path: ['demo', 'mode'], notes: ['本机独有'] },
      { id: 'demo:mode.enabled', path: ['demo', 'mode', 'enabled'], notes: ['远端独有'] },
    ]
    if (order === '子键在前') entries.reverse()
    const root = makeGroups(entries, 'localOnly').get('group:demo')
    assert.ok(root && 'groupId' in root)
    assert.equal(root.children.size, 1)
    const group = root.children.get('group:demo:mode')
    assert.ok(group && 'groupId' in group)
    assert.deepEqual(group.own, { label: 'mode', id: 'demo:mode', notes: ['本机独有'] })
    assert.deepEqual(group.children.get('entry:demo:mode.enabled'), { label: 'enabled', id: 'demo:mode.enabled', notes: ['远端独有'] })
    assert.deepEqual([...group.ids].sort(), ['demo:mode', 'demo:mode.enabled'])
    assert.deepEqual([...root.ids].sort(), ['demo:mode', 'demo:mode.enabled'])
    assert.deepEqual(groupSelection(group.ids, localOnlyState([])), { excluded: 0, checked: true, mixed: false })
    const childOnly = toggleLocalOnly([], 'demo:mode.enabled', false)
    assert.deepEqual(groupSelection(group.ids, localOnlyState(childOnly)), { excluded: 1, checked: false, mixed: true })
    const groupOnly = toggleLocalOnly([...childOnly, 'demo:mode.hidden'], group.groupId, false)
    assert.deepEqual(groupOnly, ['demo:mode'])
    assert.deepEqual(groupSelection(group.ids, localOnlyState(groupOnly)), { excluded: 2, checked: false, mixed: false })
    const restoredChild = toggleLocalOnly(groupOnly, 'demo:mode.enabled', true)
    assert.deepEqual(restoredChild, ['demo:mode', '+demo:mode.enabled'])
    assert.deepEqual(groupSelection(group.ids, localOnlyState(restoredChild)), { excluded: 1, checked: false, mixed: true })
  })
}

test('凭据分组的规则 ID 不使用显示名称，也不与同名插件分组合并', () => {
  const groups = makeGroups([
    { id: 'credentials:demo', path: ['Credentials', 'demo'] },
    { id: 'Credentials:enabled', path: ['Credentials', 'enabled'] },
  ], 'localOnly')
  assert.equal(groups.size, 2)
  const group = groups.get('group:credentials')
  assert.ok(group && 'groupId' in group)
  assert.equal(group.groupId, 'credentials')
  const rules = toggleLocalOnly([], group.groupId, false)
  assert.deepEqual(rules, ['credentials'])
  assert.equal(localOnlyState(rules).isLocalOnly('credentials:demo'), true)
  assert.equal(localOnlyState(rules).isLocalOnly('Credentials:enabled'), false)
})
