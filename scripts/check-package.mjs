/**
 * 打包自检：把发布时真正会进包的内容过一遍。
 *
 * 判据取发布那一步同一个打包器（`pnpm pack --dry-run --json`）：`files` 的通配、总是包含的文件
 * （`package.json` / `README*` / `LICENSE`）与忽略规则的交互都有边角，复述一遍等于又写一份会和打包器
 * 漂移的实现。发布走 `pnpm publish`，这里与它只差最后那一下 PUT。
 *
 * 断言四类，另加本仓库自己的产物契约：
 * 1. 运行期文件一个都不少；
 * 2. `package.json` 里指向的每个路径都在包里——入口指着空气是「装进宿主才报错」的那类事故；
 * 3. `src/`、`test/`、`node_modules/` 没有被打进包；
 * 4. `cordis.patch.yml` 里 insert 的 `name` 等于本包名。
 *
 * ⚠️ 必须在 `pnpm run build` 之后跑。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')

// 跳过生命周期脚本：自检不该顺带跑一遍构建。packageManager 钉在 pnpm 12，这个旗标它认。
const manifest = JSON.parse(execFileSync('pnpm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
  encoding: 'utf8',
  env: { ...process.env },
}))
const shipped = new Set(manifest.files.map(file => file.path))

// 1. 运行期文件：装进宿主之后真的会被读到的那些。
const REQUIRED = [
  'lib/index.js',
  'lib/client.js',
  'lib/client.js.map',
  'lib/types/index.d.ts',
  'cordis.patch.yml',
  'locale/zh.json',
  'locale/en.json',
  'icon.svg',
  'README.md',
]
for (const path of REQUIRED) assert.ok(shipped.has(path), `包里缺少运行期文件：${path}（跑过 build 了吗？）`)

// 2. 入口自洽：package.json 里指向的每个路径都必须真的在包里。
function collectPaths(value, out = []) {
  if (typeof value === 'string') {
    if (value.startsWith('./')) out.push(value.slice(2))
  } else if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, out)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectPaths(item, out)
  }
  return out
}
/** `./locale/*.json` 这类条目按形状匹配：通配一条都匹配不到时，宿主会静默回退成包名。 */
function matchesWildcard(pattern, path) {
  const source = pattern
    .split('*')
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*')
  return new RegExp(`^${source}$`).test(path)
}
for (const path of collectPaths({ main: pkg.main, types: pkg.types, exports: pkg.exports, bin: pkg.bin, icon: pkg.icon, dsh: pkg.dsh?.bundle })) {
  if (path.includes('*')) {
    assert.ok([...shipped].some(file => matchesWildcard(path, file)), `package.json 的通配入口匹配不到包里任何文件：${path}`)
    continue
  }
  assert.ok(shipped.has(path), `package.json 指向了包外路径：${path}`)
}

// 3. 不该外泄的东西。
for (const file of shipped) {
  assert.ok(!/^(src|test|node_modules|\.agents)\//.test(file), `不该进包的目录被打进去了：${file}`)
}

// 4. bundle 补丁里 insert 的 name 必须等于包名，否则装进 profile 会「找不到模块」。
const patch = read(pkg.dsh.bundle.patch)
assert.match(patch, /- insert:/)
assert.ok(patch.includes(pkg.name), 'cordis.patch.yml 里没有本包名')

// 5. 产物契约：exports 指向哪、客户端产物是不是那个经典脚本。
assert.equal(pkg.exports['.'].default, './lib/index.js')
assert.equal(pkg.exports['.'].types, './lib/types/index.d.ts')
assert.equal(pkg.exports['./client'], './lib/client.js')
const host = await import(new URL('../lib/index.js', import.meta.url).href)
assert.equal(typeof host.apply, 'function')
assert.equal(typeof host.Config, 'function')

let clientModule
const client = read('lib/client.js')
assert.ok(client.startsWith('window.__ModuleLoader__.load('), '客户端产物不是 classic script 契约')
runInNewContext(client, { TextEncoder, window: { __ModuleLoader__: { load(value) { clientModule = value } } } })
assert.equal(clientModule?.id, pkg.name)
assert.equal(typeof clientModule.factory, 'function')
const loaded = clientModule.factory(id => {
  assert(['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client'].includes(id), `客户端产物引入了非基线模块：${id}`)
  return {}
})
assert.equal(typeof loaded.apply, 'function')
assert(Array.isArray(loaded.inject))

console.log(`check-package: ok（${shipped.size} 个文件）`)
