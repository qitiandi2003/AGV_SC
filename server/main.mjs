import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, readFileSync, watchFile, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { Center } from './center.mjs'
import { webServer } from './http.mjs'

const local = (path) => fileURLToPath(new URL('../' + path, import.meta.url))
const config = (path) => JSON.parse(readFileSync(local('config/' + path), 'utf8'))
const port = Number(process.env.AGV_PORT || 8210)
const gateways = config(
  existsSync(local('config/gateways.local.json')) ? 'gateways.local.json' : 'gateways.example.json',
)
mkdirSync(local('data'), { recursive: true })
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('AGV_PORT 无效')
// This local signal also lets a background preview exit without an HTTP shutdown route.
const stopFile = local('data/stop-' + port + '.request')
if (process.argv.includes('--stop')) {
  writeFileSync(stopFile, String(Date.now()))
  process.exit(0)
}
const makeCenter = () =>
  new Center({
    gateways,
    file: process.env.AGV_DB || local('data/fleet.sqlite'),
    discover: process.env.AGV_MDNS !== '0',
  })
let sessionPassword
if (process.argv.includes('--session')) {
  const { createInterface } = await import('node:readline')
  const input = createInterface({ input: process.stdin, terminal: false })
  for await (const line of input) {
    sessionPassword = line
    break
  }
  input.close()
}
const { server, shutdown } = webServer(
  () => {
    const center = makeCenter()
    if (sessionPassword) {
      const o = [...center.connections.values()].find((o) => o.board)
      if (o) center.connectBoard(o, sessionPassword, true)
      sessionPassword = null
    }
    return center
  },
  local('dist'),
  existsSync(local('config/lan.local.json')) ? config('lan.local.json') : null,
)
const url = 'http://127.0.0.1:' + port + '/'
function openBrowser() {
  if (process.argv.includes('--open') && process.platform === 'win32') {
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
      windowsHide: true,
      stdio: 'ignore',
    }).unref()
  }
}
server.on('error', async (err) => {
  if (err.code === 'EADDRINUSE') {
    try {
      const response = await fetch(url + 'api/v1/health', {
        signal: AbortSignal.timeout(1500),
        redirect: 'error',
      })
      if (response.ok && (await response.json()).app === 'luxi-agv-center') {
        console.log('复用已启动的中控 ' + url)
        openBrowser()
        return
      }
    } catch {
      /* Another application owns this port. */
    }
  }
  console.error(err.code === 'EADDRINUSE' ? '端口已占用，请检查已运行的中控 ' + url : err)
  process.exitCode = 1
})
server.listen(port, '127.0.0.1', () => {
  console.log('LUXI AGV 车队中控   ' + url + '\n自动识别车机 · Ctrl+C 退出')
  const started = Date.now()
  watchFile(stopFile, { persistent: false, interval: 400 }, (stat) => {
    if (stat.mtimeMs >= started) shutdown()
  })
  openBrowser()
})
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
