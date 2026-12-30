import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { readFileSync, readdirSync } from 'node:fs'
import { extname, join } from 'node:path'
import { check, Problem } from './errors.mjs'
import { sameLan, serveLan } from './lan.mjs'
import { OperatorSessions } from './operator-sessions.mjs'

const types = { '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html', '.svg': 'image/svg+xml' }
function respond(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' })
  res.end(type === 'application/json' ? JSON.stringify(body) : body)
}
async function parse(req, limit = 16384) {
  check(
    req.headers['content-type']?.split(';')[0] === 'application/json',
    '仅接受 JSON',
    415,
    'JSON_REQUIRED',
  )
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    check(size < limit, '内容过长', 413, 'LIMIT')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new Problem(400, 'JSON_INVALID', 'JSON 格式错误')
  }
}

export function webServer(createCenter, dist, lanConfig, startLan = serveLan) {
  let center, lan
  const clients = new Set(),
    assets = new Map()
  if (dist) {
    assets.set('/', readFileSync(join(dist, 'index.html')))
    for (const file of readdirSync(join(dist, 'assets'))) {
      if (types[extname(file)]) assets.set('/assets/' + file, readFileSync(join(dist, 'assets', file)))
    }
  }
  const snapshot = () => ({ ...center.snapshot(), lanUrl: lan?.url() || null })
  const frame = () => 'data: ' + JSON.stringify(snapshot()) + '\n\n'
  function broadcast() {
    if (!clients.size) return
    const data = frame()
    center.dirty = false
    for (const res of clients) {
      if (res.writableLength > 512 * 1024) res.destroy()
      else res.write(data)
    }
  }
  const controls = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false })
  const sessions = new OperatorSessions()
  const remoteControls = new Map()
  const tokenOf = (req) => /(?:^|;\s*)agv_operator=([\w-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1]
  const operator = (req) => sessions.lookup(req.socket.remoteAddress, tokenOf(req))
  const sessionCookie = (token, age) =>
    'agv_operator=' + token + '; Path=/api/v1/; HttpOnly; SameSite=Strict; Max-Age=' + age
  function closeExpired() {
    for (const [ws, allowed] of remoteControls) {
      if (!allowed()) {
        remoteControls.delete(ws)
        ws.terminate()
      }
    }
  }
  function permissions(req, res, local, body) {
    const ip = req.socket.remoteAddress
    const session = local ? null : operator(req)
    if (req.method === 'GET') {
      if (local) return respond(res, 200, { role: 'admin', sessions: sessions.list() })
      return respond(
        res,
        200,
        session ? { role: 'operator', expiresAt: session.expiresAt } : { role: 'viewer' },
      )
    }
    if (local && body?.action === 'issue') return respond(res, 200, sessions.issue())
    if (local && body?.action === 'revoke') {
      check(sessions.revoke(body.id), '设备授权已失效', 404, 'SESSION_GONE')
      closeExpired()
      return respond(res, 200, { ok: true })
    }
    if (!local && body?.action === 'logout') {
      if (session) sessions.revoke(session.id)
      closeExpired()
      res.setHeader('Set-Cookie', sessionCookie('', 0))
      return respond(res, 200, { role: 'viewer' })
    }
    if (!local && !session && body?.action === 'redeem') {
      const grant = sessions.redeem(ip, body.code)
      res.setHeader(
        'Set-Cookie',
        sessionCookie(grant.token, Math.floor((grant.expiresAt - Date.now()) / 1000)),
      )
      return respond(res, 200, { role: 'operator', expiresAt: grant.expiresAt })
    }
    throw new Problem(403, 'ACCESS_DENIED', '当前设备没有此操作权限')
  }
  function access(req) {
    const { localAddress, remoteAddress, localPort } = req.socket,
      host = req.headers.host
    if (localAddress === '127.0.0.1' && remoteAddress === '127.0.0.1') {
      check(
        ['127.0.0.1', 'localhost'].some((h) => host === h + ':' + localPort),
        '本机地址不匹配',
        403,
        'HOST',
      )
      return true
    }
    check(
      lan?.url() === 'http://' + host + '/' &&
        host === localAddress + ':' + localPort &&
        sameLan(localAddress, remoteAddress),
      '仅允许指定局域网访问',
      403,
      'LAN_ONLY',
    )
    // Visits from the host itself may also use its advertised LAN URL.
    // Never infer the peer from forwarding headers or the URL alone.
    return localAddress === remoteAddress
  }
  function upgrade(req, socket, head) {
    try {
      const local = access(req)
      check(req.headers.origin === 'http://' + req.headers.host, '来源不匹配')
      const path = new URL(req.url, 'http://' + req.headers.host)
      const nav = center.connections.get(path.searchParams.get('key'))?.nav
      check(path.pathname === '/api/v1/navigation' && nav && controls.clients.size < 24, '无可用调度通道')
      const peer = req.socket.remoteAddress,
        token = tokenOf(req)
      const allowed = () => !!sessions.lookup(peer, token)
      controls.handleUpgrade(req, socket, head, (ws) => {
        const remote = !local && allowed()
        if (remote) {
          remoteControls.set(ws, allowed)
          ws.once('close', () => remoteControls.delete(ws))
        }
        nav.attach(ws, remote ? allowed : local, path.searchParams.get('view') === 'maps')
      })
    } catch {
      socket.destroy()
    }
  }
  const handle = async (req, res) => {
    let body
    const path = req.url
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      const host = req.headers.host
      const local = access(req)
      const frames = local
        ? [...center.connections.values()]
            .filter((o) => o.nav)
            .map((o) => 'http://' + o.config.host + ':' + o.config.httpPort)
            .join(' ')
        : ''
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; connect-src 'self' ws://" +
          host +
          "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src " +
          (frames || "'none'") +
          "; frame-ancestors 'none'; base-uri 'none'",
      )
      check(!req.headers.origin || req.headers.origin === 'http://' + host, '来源不匹配', 403, 'ORIGIN')
      if (path === '/api/v1/access' && ['GET', 'POST'].includes(req.method)) {
        if (req.method === 'POST') {
          check(req.headers.origin === 'http://' + host, '请在中控页面操作', 403, 'ORIGIN')
          body = await parse(req)
        }
        return permissions(req, res, local, body)
      }
      if (!local) {
        const order =
          req.method === 'POST' &&
          ['/api/v1/orders', '/api/v1/orders/cancel', '/api/v1/orders/retry'].includes(path)
        check(
          (req.method === 'GET' && path !== '/api/v1/export') ||
            (order && req.headers.origin === 'http://' + host && operator(req)),
          '该操作需要授权或仅限中控本机',
          403,
          'READ_ONLY',
        )
      }
      if (req.method === 'GET') {
        if (path.startsWith('/api/v1/map-preview?')) {
          const q = new URL(path, 'http://' + host).searchParams
          const mapping = center.connections.get(q.get('key'))?.nav?.mapping
          check(mapping, '未登记该车地图服务', 404)
          if (res.destroyed) return
          // A GET request can finish reading long before its response is ready.
          // Only the response closing while waiting cancels this one preview.
          const controller = new AbortController()
          const cancel = () => controller.abort()
          res.once('close', cancel)
          try {
            const { body, type } = await mapping.preview(q, controller.signal)
            if (res.destroyed || controller.signal.aborted) return
            res.writeHead(200, { 'Content-Type': type })
            return res.end(body)
          } catch (err) {
            if (!res.destroyed && !controller.signal.aborted) throw err
            return
          } finally {
            res.off('close', cancel)
          }
        }
        if (assets.has(path)) return respond(res, 200, assets.get(path), types[extname(path)] || 'text/html')
        if (path === '/api/v1/health') return respond(res, 200, { app: 'luxi-agv-center', version: 2 })
        if (path === '/api/v1/state') return respond(res, 200, snapshot())
        if (path === '/api/v1/stream') {
          check(clients.size < 24, '订阅过多', 503, 'LIMIT')
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' })
          clients.add(res)
          res.on('close', () => clients.delete(res))
          res.write('retry: 1500\n' + frame())
          return
        }
        if (path === '/api/v1/export') {
          res.setHeader('Content-Disposition', 'attachment; filename="agv-records.json"')
          return respond(res, 200, center.export())
        }
      }
      if (req.method === 'POST' && path.startsWith('/api/v1/')) {
        body = await parse(req, path === '/api/v1/orders' ? 131072 : 16384)
        if (!local) check(operator(req), '授权已失效', 403, 'READ_ONLY')
        if (path === '/api/v1/board')
          check(req.headers.origin === 'http://' + host, '请在本机页面连接主控', 403, 'ORIGIN')
        const result = center.write(path.slice(7), body)
        respond(res, result.status, result.body)
        broadcast()
        return
      }
      throw new Problem(404, 'NOT_FOUND', '接口不存在')
    } catch (e) {
      if (!(e instanceof Problem)) console.error(e)
      if (!res.headersSent)
        respond(res, e.status || 500, {
          code: e.code || 'ERROR',
          message: e instanceof Problem ? e.message : '本地服务异常，请查看终端',
          request_id: body?.request_id ?? null,
        })
    }
  }
  const server = createServer(handle)
  server.on('upgrade', upgrade)
  let push, sent
  server.once('listening', () => {
    // Reserve the loopback port before touching the single-writer database.
    center = typeof createCenter === 'function' ? createCenter() : createCenter
    if (lanConfig) lan = startLan(lanConfig, server.address().port, handle, upgrade)
    sent = performance.now()
    push = setInterval(() => {
      const now = performance.now()
      if (remoteControls.size) closeExpired()
      if (center.dirty || now - sent >= 500) {
        broadcast()
        sent = now
      }
    }, 300)
  })
  server.once('close', () => {
    clearInterval(push)
    center?.close()
  })
  return {
    server,
    shutdown() {
      for (const c of controls.clients) c.terminate()
      lan?.stop()
      for (const res of clients) res.end()
      server.close()
    },
  }
}
