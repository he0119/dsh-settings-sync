import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const [archive] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' }))
const files = new Set(archive.files.map(({ path }) => path))

for (const path of [
  'lib/index.js', 'lib/client.js', 'lib/client.js.map', 'lib/types/index.d.ts',
  'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'icon.svg', 'README.md',
]) {
  assert(files.has(path), `Package is missing ${path}`)
}
assert.equal(manifest.exports['.'].default, './lib/index.js')
assert.equal(manifest.exports['.'].types, './lib/types/index.d.ts')
assert.equal(manifest.exports['./client'], './lib/client.js')
const host = await import(new URL('../lib/index.js', import.meta.url).href)
assert.equal(typeof host.apply, 'function')
assert.equal(typeof host.Config, 'function')
for (const path of files) {
  assert(!/^(src|test|node_modules|\.agents)\//.test(path), `Unexpected package entry ${path}`)
}

let clientModule
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
runInNewContext(source, { window: { __ModuleLoader__: { load(value) { clientModule = value } } } })
assert.equal(clientModule?.id, manifest.name)
assert.equal(typeof clientModule.factory, 'function')
const client = clientModule.factory(id => {
  assert(['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client'].includes(id),
    `Undeclared browser module ${id}`)
  return {}
})
assert.equal(typeof client.apply, 'function')
assert(Array.isArray(client.inject))

console.log(`Checked ${files.size} package files and the DSH client entry.`)
