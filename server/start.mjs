import { spawn } from 'node:child_process'
import { mkdirSync, openSync, closeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const here = fileURLToPath(new URL('../', import.meta.url))
const session = process.argv.includes('--session')
const port = Number(process.env.AGV_PORT || 8210)
const url = 'http://127.0.0.1:' + port + '/'
const ready = async () => {
  try {
    const r = await fetch(url + 'api/v1/health', { redirect: 'error', signal: AbortSignal.timeout(800) })
    return r.ok && (await r.json()).app === 'luxi-agv-center'
  } catch {
    return false
  }
}
if (!(await ready())) {
  mkdirSync(new URL('../data/', import.meta.url), { recursive: true })
  const log = openSync(new URL('../data/center.log', import.meta.url), 'a')
  const child = spawn(process.execPath, ['server/main.mjs', ...(session ? ['--session'] : [])], {
    detached: true,
    windowsHide: true,
    cwd: here,
    stdio: [session ? 'pipe' : 'ignore', log, log],
  })
  closeSync(log)
  if (session) process.stdin.pipe(child.stdin)
  child.unref()
  for (let n = 0; n < 40 && child.exitCode === null; n++) {
    await delay(200)
    if (await ready()) break
  }
}
if (!(await ready())) {
  console.error('中控启动失败，请查看 data/center.log')
  process.exitCode = 1
} else if (process.argv.includes('--open') && process.platform === 'win32') {
  spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true, stdio: 'ignore' }).unref()
} else console.log('中控已启动 ' + url)
