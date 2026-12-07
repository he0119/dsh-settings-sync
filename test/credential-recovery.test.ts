import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import assert from 'node:assert/strict'
import { chmod, link, lstat, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createCredentialSync, planRestoreCredentials, readCredentialFileRevision, restoreCredentials } from '../src/credential-sync.ts'
import type { CredentialFileChange } from '../src/credential-sync.ts'
import { MAX_SNAPSHOT_BYTES } from '../src/snapshot.ts'

const before = '# keep-comment\nversion: 1\nrefs: {FAKE_KEY: pretend-old, LOCAL: pretend-local}\n'
  + 'records:\n  testing/api: {kind: api-key, key: pretend-existing}\nforeign: 9007199254740993\n'
const saved = { refs: { FAKE_KEY: 'pretend-new', FAKE_ADDED: 'pretend-added' }, records: {} }

async function fixture(t: TestContext, original: string | null = before) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-credential-recovery-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const filename = join(directory, '.credentials.yaml')
  if (original !== null) await writeFile(filename, original, { mode: 0o600 })
  const run = createCredentialSync()
  const args = { direction: 'pull' as const, filename, saved, selection: ['ref:FAKE_KEY', 'ref:FAKE_ADDED'] }
  return { directory, filename, run, args }
}

async function writeDownload(t: TestContext, original: string | null = before) {
  const f = await fixture(t, original)
  let backup: CredentialFileChange | undefined
  await f.run({ ...f.args, beforeWrite: change => { backup = change } })
  assert.ok(backup)
  return { ...f, backup, restoreArgs: { filename: f.filename, before: backup.before, after: backup.after } }
}

test('下载只在真有写入时持锁保存完整备份，恢复逐字还原原文件', async t => {
  const { directory, filename, run, args } = await fixture(t, `\uFEFF${before.replaceAll('\n', '\r\n')}`)
  const original = await readFile(filename, 'utf8')
  const captured: CredentialFileChange[] = []
  const preview = await run({ ...args, dryRun: true, beforeWrite: () => assert.fail() })
  assert.deepEqual(preview.counts, { added: 1, replaced: 1 })
  assert.equal(preview.revision, await readCredentialFileRevision(filename))
  const written = await run({ ...args, expectedRevision: preview.revision, beforeWrite: async change => {
    assert.match(await readFile(`${filename}.lock`, 'utf8'), new RegExp(`^${process.pid}\\n$`))
    assert.equal(await readFile(filename, 'utf8'), original)
    // 留给回调的对象是副本，回调错误修改也不能影响真正要写的原文。
    captured.push({ ...change })
    change.after = 'not-written'
  } })
  assert.deepEqual(captured, [{ before: original, after: written.file, changed: 2 }])
  assert.equal(await readFile(filename, 'utf8'), written.file)
  assert.match(written.file!, /keep-comment/)
  assert.match(written.file!, /foreign: 9007199254740993/)
  const noop = await run({ ...args, beforeWrite: () => assert.fail() })
  assert.equal(noop.edited, false)
  const restoreArgs = { filename, before: captured[0].before, after: captured[0].after }
  const plan = await planRestoreCredentials(restoreArgs)
  assert.equal(plan.changed, 2)
  assert.deepEqual(plan.names, ['ref:FAKE_ADDED', 'ref:FAKE_KEY'])
  assert.doesNotMatch(JSON.stringify(plan), /pretend-|keep-comment|foreign/)
  const restored = await restoreCredentials({ ...restoreArgs, expectedRevision: plan.revision, beforeWrite: async change => {
    assert.ok((await lstat(`${filename}.lock`)).isFile())
    assert.equal(await readFile(filename, 'utf8'), captured[0].after)
    captured.push(change)
  } })
  assert.deepEqual(restored, { edited: true, changed: 2, revision: plan.revision })
  assert.deepEqual(captured[1], { before: captured[0].after, after: original, changed: 2 })
  assert.equal(await readFile(filename, 'utf8'), original)
  assert.equal(await readCredentialFileRevision(filename), preview.revision)
  await assert.rejects(restoreCredentials({ ...restoreArgs, expectedRevision: plan.revision, beforeWrite: () => assert.fail() }), /已变化/)
  const repeated = await restoreCredentials({ ...restoreArgs, beforeWrite: () => assert.fail() })
  assert.equal(repeated.edited, false)
  assert.equal(repeated.changed, 0)
  const repeatedPlan = await planRestoreCredentials(restoreArgs)
  assert.equal(repeatedPlan.changed, 0)
  assert.deepEqual(repeatedPlan.names, plan.names) // 已恢复也仍可核对备份涉及的范围。
  assert.equal((await restoreCredentials({ ...restoreArgs, expectedRevision: repeatedPlan.revision })).edited, false)
  assert.deepEqual(await readdir(directory), ['.credentials.yaml'])
})

test('保存备份失败则下载和恢复都不写文件、不泄露原值且释放锁', async t => {
  const { filename, run, args } = await fixture(t)
  const failBackup = async () => { throw new Error('pretend-backup-failure-sensitive') }
  const expected = { message: '无法保存写入前的本机凭据备份，已停止写入。' }
  await assert.rejects(run({ ...args, beforeWrite: failBackup }), expected)
  assert.equal(await readFile(filename, 'utf8'), before)
  await assert.rejects(stat(`${filename}.lock`), { code: 'ENOENT' })
  const outcome = await run(args)
  const restoreArgs = { filename, before, after: outcome.file! }
  await assert.rejects(restoreCredentials({ ...restoreArgs, beforeWrite: failBackup }), expected)
  assert.equal(await readFile(filename, 'utf8'), outcome.file)
  await assert.rejects(stat(`${filename}.lock`), { code: 'ENOENT' })
  assert.equal((await restoreCredentials(restoreArgs)).edited, true)
})

test('预览后文件中任何字节改变即拒绝下载确认和恢复，不只比较条目数量', async t => {
  const { filename, run, args, backup, restoreArgs } = await writeDownload(t)
  const plan = await planRestoreCredentials(restoreArgs)
  const downloadPreview = await run({ ...args, dryRun: true })
  const later = `${backup.after}# pretend-later-edit\n`
  await writeFile(filename, later)
  await assert.rejects(planRestoreCredentials(restoreArgs), /已变化/)
  await assert.rejects(restoreCredentials({ ...restoreArgs, expectedRevision: plan.revision, beforeWrite: () => assert.fail() }), /已变化/)
  await assert.rejects(run({ ...args, expectedRevision: downloadPreview.revision, beforeWrite: () => assert.fail() }), /已变化/)
  assert.equal(await readFile(filename, 'utf8'), later)
})

test('恢复等待其他凭据写入者释放锁之后，重新核对当前文件，拒绝覆盖', async t => {
  const { filename, backup, restoreArgs } = await writeDownload(t)
  const plan = await planRestoreCredentials(restoreArgs)
  let signalAcquired!: () => void
  let release!: () => void
  const acquired = new Promise<void>(resolve => { signalAcquired = resolve })
  const waiting = new Promise<void>(resolve => { release = resolve })
  const later = backup.after.replace('pretend-new', 'pretend-updated')
  const holder = withFileLock(filename, async () => {
    signalAcquired()
    await waiting
    await writeFile(filename, later)
  })
  await acquired
  const restoring = restoreCredentials({ ...restoreArgs, expectedRevision: plan.revision, beforeWrite: () => assert.fail() })
  const rejected = assert.rejects(restoring, /已变化/)
  release()
  await holder
  await rejected
  assert.equal(await readFile(filename, 'utf8'), later)
})

test('写入前等待备份时被直接编辑，下载和恢复再次核对并保留新值', async t => {
  const { filename, run, args } = await fixture(t)
  const later = `${before}# pretend-later\n`
  await assert.rejects(run({ ...args, beforeWrite: async () => { await writeFile(filename, later) } }), /已变化/)
  assert.equal(await readFile(filename, 'utf8'), later)
  const written = await run(args)
  const next = `${written.file}# pretend-more\n`
  await assert.rejects(restoreCredentials({ filename, before: later, after: written.file!,
    beforeWrite: async () => { await writeFile(filename, next) } }), /已变化/)
  assert.equal(await readFile(filename, 'utf8'), next)
})

test('原文件不存在时恢复为有效空文件，再次恢复无改动，恢复备份也可撤销', async t => {
  const { filename, backup, restoreArgs } = await writeDownload(t, null)
  assert.equal(backup.before, null)
  const preview = await planRestoreCredentials(restoreArgs)
  assert.equal(preview.changed, 2)
  let undo: CredentialFileChange | undefined
  const restored = await restoreCredentials({ ...restoreArgs, expectedRevision: preview.revision, beforeWrite: change => { undo = change } })
  assert.equal(restored.edited, true)
  const empty = await readFile(filename, 'utf8')
  const { refs, records } = parseCredentialsDocument(empty, 'fixture')
  assert.equal(refs.size + records.size, 0)
  if (process.platform !== 'win32') assert.equal((await stat(filename)).mode & 0o777, 0o600)
  assert.ok(undo)
  assert.deepEqual(undo, { before: backup.after, after: empty, changed: 2 })
  assert.equal((await restoreCredentials({ ...restoreArgs, beforeWrite: () => assert.fail() })).edited, false)
  await restoreCredentials({ filename, before: undo.before, after: undo.after })
  assert.equal(await readFile(filename, 'utf8'), backup.after)
  // 用户已把文件删除，也不能再建起原来没有的凭据文件。
  await rm(filename)
  assert.equal((await restoreCredentials({ ...restoreArgs, beforeWrite: () => assert.fail() })).edited, false)
  await assert.rejects(stat(filename), { code: 'ENOENT' })
  const missing = await readCredentialFileRevision(filename)
  await writeFile(filename, '', { mode: 0o600 })
  assert.notEqual(await readCredentialFileRevision(filename), missing)
})

test('凭据损坏、备份无效、无效 UTF-8 和超限文件拒绝恢复，错误不含原值', async t => {
  const { filename, backup, restoreArgs } = await writeDownload(t)
  const invalid = 'version: 1\nrefs: { PRIVATE: pretend-sensitive\n'
  for (const malformed of [invalid, 'a'.repeat(MAX_SNAPSHOT_BYTES + 1), '\ud800']) {
    for (const args of [{ ...restoreArgs, before: malformed }, { ...restoreArgs, after: malformed }]) {
      await assert.rejects(planRestoreCredentials(args), { message: '凭据备份格式无效，无法恢复。' })
      await assert.rejects(restoreCredentials({ ...args, beforeWrite: () => assert.fail() }), { message: '凭据备份格式无效，无法恢复。' })
    }
  }
  assert.equal(await readFile(filename, 'utf8'), backup.after)
  for (const malformed of [Buffer.from(invalid), Buffer.from([0xff, 0xf0]), Buffer.alloc(MAX_SNAPSHOT_BYTES + 1)]) {
    await writeFile(filename, malformed)
    await assert.rejects(planRestoreCredentials(restoreArgs), /无法解析|超过 256 KiB/)
    await assert.rejects(restoreCredentials({ ...restoreArgs, beforeWrite: () => assert.fail() }), /无法解析|超过 256 KiB/)
    assert.deepEqual(await readFile(filename), malformed)
  }
})

test('恢复拒绝权限过宽、符号链接、硬链接和异常写入锁', { skip: process.platform === 'win32' }, async t => {
  const { directory, filename, backup, restoreArgs } = await writeDownload(t)
  const linkedFile = join(directory, 'linked-file')
  const linkedDirectory = join(directory, 'linked-directory')
  await symlink(filename, linkedFile)
  await symlink(directory, linkedDirectory, 'dir')
  for (const path of [linkedFile, join(linkedDirectory, '.credentials.yaml')]) {
    await assert.rejects(planRestoreCredentials({ ...restoreArgs, filename: path }), /符号链接/)
    await assert.rejects(restoreCredentials({ ...restoreArgs, filename: path }), /符号链接/)
  }
  const hardlink = join(directory, 'hardlink')
  await link(filename, hardlink)
  await assert.rejects(restoreCredentials(restoreArgs), /硬链接/)
  await rm(hardlink)
  await chmod(filename, 0o644)
  await assert.rejects(restoreCredentials(restoreArgs), /只允许所有者访问/)
  await chmod(filename, 0o600)
  await symlink(filename, `${filename}.lock`)
  await assert.rejects(restoreCredentials(restoreArgs), /写入锁无效/)
  await rm(`${filename}.lock`)
  await writeFile(`${filename}.lock`, `${process.pid}\n`, { mode: 0o644 })
  await chmod(`${filename}.lock`, 0o644)
  await assert.rejects(restoreCredentials(restoreArgs), /写入锁无效/)
  assert.equal(await readFile(filename, 'utf8'), backup.after)
})
