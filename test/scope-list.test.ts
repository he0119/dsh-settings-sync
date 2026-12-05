/**
 * 网页端的「同步范围」只读本机的东西：补丁文件里的条目和本机凭据文件里的名字。
 *
 * 这条用例把插件装进一个假的宿主容器，模拟一台还没填 WebDAV 地址、也没配同步密钥的机器。
 * 列范围要能返回条目；真正预览时才要求先有地址。旧实现把地址算在列范围之前，页面只能显示
 * 「无法读取本机配置。」，看不出真正该做什么。
 *
 * @module dsh-settings-sync/test/scope-list
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { SyncRoute } from '../src/web.ts'
import * as plugin from '../src/index.ts'

interface Reply {
  status: number
  body: unknown
}

interface Harness {
  post(body: unknown): Promise<Reply>
  dispose(): Promise<void>
}

/** 假宿主：仅提供插件要用的三个服务，配置补丁里放一条两个键的条目。 */
async function harness(): Promise<Harness> {
  const ctx = new Context()
  for (const name of ['settings', 'configEditor', 'webServer']) ctx.provide(name)
  ctx.set('settings', { describe: () => [] })
  ctx.set('configEditor', {
    configuration: () => [{ entry: { options: { id: 'demo' } }, override: { enabled: true, name: 'demo-name' } }],
    entries: () => [],
  })
  let route: SyncRoute | undefined
  ctx.set("webServer", {
    register(value: SyncRoute) {
      route = value
      return () => { route = undefined }
    },
  })
  ctx.plugin(plugin, { sync: {} })
  for (let attempt = 0; attempt < 100 && route === undefined; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(route, '插件没有注册网页接口')

  const handler = (route as SyncRoute).handler
  const server = createServer((request, response) => void handler(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}${(route as SyncRoute).path}`

  return {
    async post(body) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-settings-sync': '1', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    },
    async dispose() {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
  }
}

test('没有地址和密钥也能列出同步范围', async t => {
  const host = await harness()
  t.after(() => host.dispose())
  const reply = await host.post({ direction: 'push', scope: 'settings', action: 'list' })
  assert.equal(reply.status, 200)
  assert.deepEqual((reply.body as { entries: string[] }).entries, ['demo:enabled', 'demo:name'])
})

test('预览上传仍然要求先保存 WebDAV 地址', async t => {
  const host = await harness()
  t.after(() => host.dispose())
  const reply = await host.post({ direction: 'push', scope: 'settings' })
  assert.equal(reply.status, 422)
  assert.equal((reply.body as { error: string }).error, '请在插件的「同步配置」面板填写并保存 WebDAV 地址。')
})
