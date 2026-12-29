import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('..', import.meta.url))
const release = join(root, 'release')
const artifacts = join(root, 'artifacts')
mkdirSync(release, { recursive: true })
mkdirSync(artifacts, { recursive: true })
const stage = mkdtempSync(join(artifacts, 'build-'))
const name = 'LUXI-AGV-Center'
const target = join(stage, name)
const output = join(release, name + '-0.2-Windows-x64.zip')
for (const item of [
  'start.cmd',
  'stop.cmd',
  'dist',
  'server',
  'runtime/node.exe',
  'runtime/NODE-LICENSE.txt',
  'config/gateways.example.json',
  'tools/announce.sh',
  'docs/使用指南.md',
  'docs/接入与维护.md',
  'docs/images',
]) {
  cpSync(join(root, item), join(target, item), { recursive: true })
}
const copied = new Set()
function dep(name) {
  if (copied.has(name)) return
  copied.add(name)
  const from = join(root, 'node_modules', name)
  const info = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'))
  cpSync(from, join(target, 'node_modules', name), {
    recursive: true,
    filter: (p) => !['test', 'examples', '.github'].includes(p.split(/[\\/]/).at(-1)),
  })
  for (const key of Object.keys(info.dependencies || {})) dep(key)
}
for (const name of ['ssh2', 'bonjour-service', 'ws']) dep(name)
for (const name of [
  'vue',
  '@vue/shared',
  '@vue/runtime-dom',
  '@vue/runtime-core',
  '@vue/reactivity',
  '@lucide/vue',
])
  cpSync(join(root, 'node_modules', name, 'LICENSE'), join(target, 'licenses', name + '.txt'))
if (!existsSync(join(target, 'dist/index.html'))) throw Error('请先构建 UI')
execFileSync('tar.exe', ['-a', '-cf', output, '-C', stage, name])
console.log(output)
