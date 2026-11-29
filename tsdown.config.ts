import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsdown'

const { name } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { name: string }

const clientExternals = ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client']

export default defineConfig([
  {
    name: 'host', entry: { index: 'src/index.ts' }, outDir: 'lib',
    format: 'esm', platform: 'node', target: 'es2023', fixedExtension: false, clean: false,
    dts: false, deps: { neverBundle: true },
  },
  {
    name: 'types', entry: ['src/**/*.ts', '!src/client/**'], root: 'src', outDir: 'lib/types',
    format: 'esm', platform: 'node', target: 'es2023', fixedExtension: false, clean: false,
    unbundle: true, dts: { dtsOnly: true }, deps: { neverBundle: true, dts: { neverBundle: true } },
  },
  {
    name: 'client', entry: { client: 'src/client/index.ts' }, outDir: 'lib',
    tsconfig: 'tsconfig.client.json', format: 'cjs', platform: 'neutral', target: 'es2023',
    inputOptions: { platform: 'browser' },
    fixedExtension: false, clean: false, dts: false, sourcemap: true,
    deps: { neverBundle: clientExternals, alwaysBundle: specifier => !clientExternals.includes(specifier) },
    outputOptions: {
      entryFileNames: 'client.js',
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(name)}, factory: (require) => {`,
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
])
