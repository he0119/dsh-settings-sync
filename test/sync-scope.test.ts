import assert from 'node:assert/strict'
import test from 'node:test'
import { localOnlyState } from '../src/local-only.ts'
import { CREDENTIAL_ENTRY, credentialInScope, scopeCredentialNames, stripCredentialTag } from '../src/sync-scope.ts'

const entries = {
  refs: new Map([['A_KEY', 'secret-a'], ['DAV_PASSWORD', 'secret-password'], ['B_KEY', 'secret-b']]),
  records: new Map([['testing/api', { kind: 'api-key' }], ['dsh-settings-sync/internal', { kind: 'api-key' }]]),
}

test('凭据名里的身份标签去掉后就是同步范围里的名字', () => {
  assert.equal(stripCredentialTag('ref:A_KEY'), 'A_KEY')
  assert.equal(stripCredentialTag('record:testing/api'), 'testing/api')
  assert.equal(stripCredentialTag('A_KEY'), 'A_KEY')
})

test('没有规则时全部凭据都在同步范围里', () => {
  const state = localOnlyState([])
  assert.equal(credentialInScope(state, 'ref:A_KEY'), true)
  assert.equal(credentialInScope(state, 'record:testing/api'), true)
})

test('规则按网页上显示的 credentials:名字 写法生效，也支持用 + 放回', () => {
  const state = localOnlyState([`${CREDENTIAL_ENTRY}:A_KEY`])
  assert.equal(credentialInScope(state, 'ref:A_KEY'), false)
  assert.equal(credentialInScope(state, 'ref:B_KEY'), true)
  const restored = localOnlyState([`${CREDENTIAL_ENTRY}:A_KEY`, `+${CREDENTIAL_ENTRY}:A_KEY`])
  assert.equal(credentialInScope(restored, 'ref:A_KEY'), true)
})

test('名字里带冒号的记录条目也能对上规则', () => {
  const state = localOnlyState([`${CREDENTIAL_ENTRY}:testing/api`])
  assert.equal(credentialInScope(state, 'record:testing/api'), false)
  assert.equal(credentialInScope(state, 'ref:A_KEY'), true)
})

test('保护名单和同步范围一起过滤，结果排好序', () => {
  const state = localOnlyState([`${CREDENTIAL_ENTRY}:B_KEY`])
  const names = scopeCredentialNames(entries, new Set(['DAV_PASSWORD']), state)
  assert.deepEqual(names, ['record:dsh-settings-sync/internal', 'record:testing/api', 'ref:A_KEY'])
  assert.deepEqual(scopeCredentialNames(entries, new Set(['A_KEY', 'B_KEY', 'DAV_PASSWORD']), state),
    ['record:dsh-settings-sync/internal', 'record:testing/api'])
  assert.deepEqual(scopeCredentialNames({ refs: new Map(), records: new Map() }, new Set(), state), [])
})
