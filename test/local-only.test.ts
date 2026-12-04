import assert from 'node:assert/strict'
import test from 'node:test'
import { invalidRules, localOnlyState, nodeId, parseRule, staleRules, toggleLocalOnly } from '../src/local-only.ts'

test('rules can keep a whole entry or one key on this machine', () => {
  const state = localOnlyState(['session-manager', 'ui-theme:preference'])
  assert.equal(state.isLocalOnly('session-manager'), true)
  assert.equal(state.isLocalOnly('session-manager:sync.machineId'), true)
  assert.equal(state.isLocalOnly('ui-theme:preference'), true)
  assert.equal(state.isLocalOnly('ui-theme:appearance'), false)
  assert.equal(state.isLocalOnly('locale'), false)
  assert.deepEqual(state.invalid, [])
  assert.equal(state.reasonFor('session-manager:sync.machineId'), 'session-manager')
})

test('the nearest rule wins and an exception can put one key back', () => {
  const state = localOnlyState(['session-manager', '+session-manager:sync.machineId'])
  assert.equal(state.isLocalOnly('session-manager:sync.url'), true)
  assert.equal(state.isLocalOnly('session-manager:sync.machineId'), false)
  assert.equal(localOnlyState(['!bad']).invalid.length, 1)
})

test('bad rules are reported instead of silently ignored', () => {
  assert.deepEqual(invalidRules(['ok', 'ok:', 'has space', 'a:b..c']), ['ok:', 'has space', 'a:b..c'])
  assert.equal(parseRule('ui-theme:preference')?.segments.join('.'), 'ui-theme.preference')
  assert.equal(nodeId(['ui-theme', 'preference']), 'ui-theme:preference')
})

test('toggling a node rewrites rules for that subtree', () => {
  assert.deepEqual(toggleLocalOnly([], 'ui-theme', false), ['ui-theme'])
  assert.deepEqual(toggleLocalOnly(['ui-theme'], 'ui-theme', true), [])
  assert.deepEqual(toggleLocalOnly(['ui-theme'], 'ui-theme:preference', true), ['ui-theme', '+ui-theme:preference'])
  assert.deepEqual(toggleLocalOnly(['ui-theme:preference'], 'ui-theme', true), [])
  assert.deepEqual(toggleLocalOnly(['ui-theme:preference'], 'ui-theme:preference', false), ['ui-theme:preference'])
})
test('rules that match no local node are reported instead of silently kept', () => {
  const leaves = [['session-manager', 'sync', 'machineId'], ['ui-theme', 'preference']]
  assert.deepEqual(staleRules(['session-manager', 'ui-theme:preference'], leaves), [])
  assert.deepEqual(staleRules(['session-manager', 'gone-entry', 'ui-theme:appearance', '+gone-entry'], leaves),
    ['gone-entry', 'ui-theme:appearance', '+gone-entry'])
  assert.deepEqual(staleRules(['bad rule'], leaves), ['bad rule'])
})
