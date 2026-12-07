import assert from 'node:assert/strict'
import test from 'node:test'
import { historyKey, parseBackupList, parseHistoryList, parseRestoreResult, restoreChangeCount, restoreOutcome } from '../src/client/recovery-model.ts'

const time = '2026-12-07T00:00:00.000Z'
const history = {
  id: 'operation-1', time, device: { id: 'device-1', name: '桌面电脑' }, direction: 'auto', result: 'partial',
  channel: 'auto', changes: [{ entryId: 'demo', path: ['group', 'enabled'], action: 'modified', direction: 'push' }],
  omittedChanges: 3, attemptedChanges: 7, credentials: { added: 1, replaced: 2 },
}

test('历史分别保留本机与服务器的记录，旧快照无远端记录也能读取', () => {
  const result = parseHistoryList({ local: [history], remote: [], warning: '远端历史不可用' })
  assert.ok(result)
  assert.equal(result.local[0].device.name, '桌面电脑')
  assert.equal(result.local[0].result, 'partial')
  assert.equal(result.local[0].omittedChanges, 3)
  assert.equal(result.local[0].attemptedChanges, 7)
  assert.equal(historyKey(result.local[0].changes[0]), 'demo:group.enabled')
  assert.deepEqual(result.remote, [])
  assert.equal(result.warning, '远端历史不可用')
  const both = parseHistoryList({ local: [history], remote: [history] })
  assert.deepEqual(both?.local, both?.remote) // 两组保留，不能合并为一个来源。
})

test('历史解析只保留键与计数，丢弃未知附带的配置值和凭据名称', () => {
  const record = { ...history, summary: 'private-text', changes: [{ ...history.changes[0], before: 'private-before', after: 'private-after' }],
    credentials: { ...history.credentials, names: ['private-credential-name'], values: ['private-secret'] },
  }
  const result = parseHistoryList({ local: [record], remote: [] })
  assert.ok(result)
  assert.equal(JSON.stringify(result).includes('private-'), false)
  assert.deepEqual(result.local[0].credentials, history.credentials)
  assert.deepEqual(result.local[0].changes, history.changes)
})

test('未记录的计数不能被误报，未知的结果、动作和格式都拒绝', () => {
  const noCounts = parseHistoryList({ local: [{ ...history, credentials: undefined, attemptedChanges: undefined, omittedChanges: undefined }], remote: [] })
  assert.equal(noCounts?.local[0].credentials, undefined)
  assert.equal(noCounts?.local[0].attemptedChanges, undefined)
  assert.equal(noCounts?.local[0].omittedChanges, 0)
  for (const bad of [ { ...history, time: 'not-a-time' }, { ...history, result: 'unknown' },
    { ...history, changes: [{ ...history.changes[0], action: 'overwrite' }] },
    { ...history, credentials: { added: -1, replaced: 0 } }, { ...history, attemptedChanges: 1.5 } ]) {
    assert.equal(parseHistoryList({ local: [bad], remote: [] }), undefined)
  }
  assert.equal(parseHistoryList({ local: [] }), undefined)
})

test('备份列表只接受合法目标和非负整数数量，不保留备份内容', () => {
  const backup = { id: 'test-backup', createdAt: time, direction: 'pull', target: 'local-config', changed: 2 }
  const list = parseBackupList({ backups: [{ ...backup, data: 'private-data' }], unavailable: 3 })
  assert.deepEqual(list, { backups: [backup], unavailable: 3 })
  assert.deepEqual(parseBackupList({ backups: [], unavailable: 0 }), { backups: [], unavailable: 0 })
  assert.equal(parseBackupList({ backups: [{ ...backup, target: 'invalid' }], unavailable: 0 }), undefined)
  assert.equal(parseBackupList({ backups: [{ ...backup, changed: -1 }], unavailable: 0 }), undefined)
  assert.equal(parseBackupList({ backups: [], unavailable: '3' }), undefined)
})

test('恢复预览与确认后的结果分类不同；没有确认值时才判断终结状态', () => {
  const result = { summary: 'demo:enabled', changed: ['demo:enabled'], applied: [] }
  const preview = parseRestoreResult({ ...result, confirmation: 'test-confirmation' }, 'local-config')
  assert.ok(preview)
  assert.equal(restoreOutcome(preview), 'preview')
  assert.equal(restoreOutcome(result), 'partial')
  assert.equal(restoreOutcome({ ...result, applied: result.changed }), 'success')
  assert.equal(restoreOutcome({ ...result, changed: [] }), 'noChanges')
  assert.equal(restoreOutcome({ ...result, changed: [], failed: true }), 'partial')
  assert.equal(parseRestoreResult({ ...result, confirmation: '' }, 'local-config'), undefined)
  assert.equal(parseRestoreResult({ ...result, target: 'remote' }, 'local-config'), undefined)
})

test('恢复凭据只保留文件标记；混合恢复按实际凭据项目数识别部分完成', () => {
  const response = { summary: '恢复凭据 3 项', target: 'local-credentials',
    changed: ['private-name-1', 'private-name-2', 'private-name-3'], applied: ['private-name-1'],
    credentialCounts: { changed: 3 }, appliedCount: 1 }
  const credentials = parseRestoreResult(response, 'local-credentials')
  assert.ok(credentials)
  assert.equal(JSON.stringify(credentials).includes('private-name'), false)
  assert.deepEqual(credentials.changed, ['凭据文件'])
  assert.deepEqual(credentials.applied, ['凭据文件'])
  assert.equal(restoreChangeCount(credentials), 3)
  assert.equal(restoreOutcome(credentials), 'partial')
  const mixed = { ...credentials, changed: ['demo:enabled', '凭据文件'], applied: ['demo:enabled', '凭据文件'] }
  assert.equal(restoreChangeCount(mixed), 4)
  assert.equal(restoreOutcome({ ...mixed, appliedCount: 3 }), 'partial')
  assert.equal(restoreOutcome({ ...mixed, appliedCount: 4 }), 'success')
})
