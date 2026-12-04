import assert from 'node:assert/strict'
import test from 'node:test'
import { groupId, selectionState, updateSelection } from '../src/settings-selection.ts'
import type { SettingsSelection } from '../src/settings-selection.ts'

const empty: SettingsSelection = { fields: [], groupRules: [] }
const root = groupId(['example'])
const inputs = groupId(['example', 'inputs'])
const timeout = 'example:inputs.timeout'
const delay = 'example:inputs.delay'
const retry = 'example:inputs.retry'

test('selecting a group includes later fields, while selecting every current field preserves the exact list', () => {
  assert.equal(root, 'example:*')
  assert.equal(inputs, 'example:inputs.*')
  const exact = updateSelection(updateSelection(empty, timeout, true), delay, true)
  assert.deepEqual(exact, { fields: [timeout, delay], groupRules: [] })
  assert.equal(selectionState(exact).includesGroup(inputs), false)
  assert.equal(selectionState(exact).includesField(retry), false)

  const group = updateSelection(exact, inputs, true)
  assert.deepEqual(group, { fields: [], groupRules: [inputs] })
  assert.equal(selectionState(group).includesGroup(inputs), true)
  assert.equal(selectionState(group).includesField(retry), true)
  assert.equal(selectionState(group).includesField('example:inputsExtra.retry'), false)
  assert.equal(selectionState(group).includesField('another:inputs.retry'), false)
  assert.deepEqual(updateSelection(group, inputs, false), empty)
})

test('a group can exclude a field or subtree, then include an individual field again', () => {
  let selection = updateSelection(empty, root, true)
  selection = updateSelection(selection, timeout, false)
  assert.deepEqual(selection.groupRules, [root, `!${timeout}`])
  assert.equal(selectionState(selection).includesField(timeout), false)
  assert.equal(selectionState(selection).includesField(retry), true)

  selection = updateSelection(selection, inputs, false)
  assert.deepEqual(selection.groupRules, [root, `!${inputs}`])
  assert.equal(selectionState(selection).includesField(retry), false)
  selection = updateSelection(selection, delay, true)
  assert.deepEqual(selection.fields, [delay])
  assert.equal(selectionState(selection).includesField(delay), true)
  assert.equal(selectionState(selection).includesField(timeout), false)
  assert.equal(selectionState(selection).includesField('example:newSection.enabled'), true)
  assert.deepEqual(updateSelection(selection, inputs, true), { fields: [], groupRules: [root] })
})

test('the nearest rule takes priority regardless of order and invalid rules are detected', () => {
  const child = groupId(['example', 'inputs', 'child'])
  const childField = 'example:inputs.child.enabled'
  const invalid = ['example:plain', '!example:inputs.*.delay', 'constructor:*', '!']
  const groupRules = [root, `!${inputs}`, child, `!${timeout}`, ...invalid]
  for (const rules of [groupRules, [...groupRules].reverse()]) {
    const state = selectionState({ fields: [timeout], groupRules: rules })
    assert.equal(state.includesField(delay), false)
    assert.equal(state.includesField(timeout), false)
    assert.equal(state.includesField(childField), true)
    assert.deepEqual([...state.invalidRules].sort(), [...invalid].sort())
  }
})
