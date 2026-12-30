import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import WebSocket from 'ws'
import { webServer } from '../server/http.mjs'

const loopback = '127.0.0.1'
const hostIP = '192.168.0.106'
const peer = '192.168.0.12'
const other = '192.168.0.13'
const foreign = 'https://other.invalid'

async function setup(t) {
  const writes = []
  const nav = {
    attach(ws, allowed, maps) {
      ws.send(JSON.stringify({ allowed: typeof allowed === 'function' ? allowed() : allowed, maps }))
    },
  }
  const center = {
    connections: new Map([['test', { nav, config: { host: loopback, httpPort: 80 } }]]),
    write(path) {
      writes.push(path)
      return { status: 200, body: { ok: true } }
    },
    snapshot: () => ({}),
    export: () => ({}),
    close() {},
  }
  // No LAN listener, board, database or production Center. Only the test server
  // translates the test header into a simulated socket peer on loopback.
  const transport = (_, port) => ({ url: () => 'http://' + hostIP + ':' + port + '/', stop() {} })
  const { server, shutdown } = webServer(center, null, {}, transport)
  function setAddresses(req) {
    const ip = req.headers['x-test-peer']
    if (!ip) return
    delete req.headers['x-test-peer']
    Object.defineProperties(req.socket, {
      localAddress: { value: hostIP },
      remoteAddress: { value: ip },
    })
  }
  server.prependListener('request', setAddresses)
  server.prependListener('upgrade', setAddresses)
  server.listen(0, loopback)
  await once(server, 'listening')
  const port = server.address().port
  t.after(async () => {
    const closed = once(server, 'close')
    shutdown()
    await closed
  })

  function headers(ip, cookie, origin) {
    const Host = (ip === loopback ? 'localhost' : hostIP) + ':' + port
    return {
      Host,
      ...(ip !== loopback && { 'x-test-peer': ip }),
      ...(origin !== null && { Origin: origin || 'http://' + Host }),
      ...(cookie && { Cookie: cookie }),
    }
  }
  function call(ip, path = 'access', { body, cookie, origin, extra } = {}) {
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: loopback,
        port,
        path: '/api/v1/' + path,
        method: body ? 'POST' : 'GET',
        agent: false,
        headers: { ...headers(ip, cookie, origin), 'Content-Type': 'application/json', ...extra },
      })
      req.on('error', reject)
      req.on('response', (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('error', reject)
        res.on('data', (data) => (text += data))
        res.on('end', () =>
          resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0], data: JSON.parse(text) }),
        )
      })
      req.end(body && JSON.stringify(body))
    })
  }
  async function grant() {
    const issued = await call(loopback, 'access', { body: { action: 'issue' } })
    assert.equal(issued.status, 200)
    assert.ok(/^\d{8}$/.test(issued.data.code) && issued.data.expiresAt > Date.now())
    const body = { action: 'redeem', code: issued.data.code }
    const response = await call(peer, 'access', { body })
    assert.equal(response.status, 200)
    assert.equal(response.data.role, 'operator')
    assert.ok(response.data.expiresAt > issued.data.expiresAt)
    assert.deepEqual(Object.keys(response.data).sort(), ['expiresAt', 'role'])
    assert.ok(/;\s*HttpOnly\b/i.test(response.cookie))
    assert.ok(/;\s*SameSite=Strict\b/i.test(response.cookie))
    assert.equal((await call(other, 'access', { body })).status, 403)
    return response.cookie.split(';')[0]
  }
  async function channel(ip, cookie, allowed, origin) {
    const ws = new WebSocket('ws://' + loopback + ':' + port + '/api/v1/navigation?key=test&view=maps', {
      headers: headers(ip, cookie, origin),
      handshakeTimeout: 2000,
    })
    const [data] = await once(ws, 'message', { signal: AbortSignal.timeout(2500) })
    assert.deepEqual(JSON.parse(data), { allowed, maps: true })
    return ws
  }
  return { call, grant, channel, writes }
}

test('本机两种地址均有管理权限，局域网未授权设备只读，授权码管理要求本机同源', async (t) => {
  const { call, channel, writes } = await setup(t)
  for (const ip of [loopback, hostIP]) {
    assert.deepEqual((await call(ip)).data, { role: 'admin', sessions: [] })
    const body = { action: 'issue' }
    for (const origin of [foreign, null])
      assert.equal((await call(ip, 'access', { body, origin })).status, 403)
    assert.equal((await call(ip, 'access', { body })).status, 200)
  }
  assert.deepEqual((await call(peer, 'access', { extra: { 'X-Forwarded-For': hostIP } })).data, {
    role: 'viewer',
  })
  assert.equal((await call('192.168.1.12')).status, 403)
  assert.equal((await call(peer, 'state')).status, 200)
  assert.equal((await call(peer, 'access', { body: { action: 'issue' } })).status, 403)
  for (const path of ['orders', 'orders/cancel', 'board'])
    assert.equal((await call(peer, path, { body: {} })).status, 403)
  assert.deepEqual(writes, [])
  await channel(peer, null, false)
  await channel(hostIP, null, true)
})

test('授权绑定设备地址，允许同源工单操作，禁止管理授权、连接主控及导出', async (t) => {
  const { call, grant, channel, writes } = await setup(t)
  const cookie = await grant()
  const access = (await call(peer, 'access', { cookie })).data
  assert.equal(access.role, 'operator')
  assert.deepEqual((await call(other, 'access', { cookie })).data, { role: 'viewer' })
  const { sessions } = (await call(hostIP)).data
  assert.equal(sessions.length, 1)
  assert.deepEqual(sessions[0], { id: sessions[0].id, ip: peer, expiresAt: access.expiresAt })
  for (const action of ['issue', 'revoke'])
    assert.equal((await call(peer, 'access', { cookie, body: { action, id: sessions[0].id } })).status, 403)
  for (const path of ['orders', 'orders/cancel']) {
    const options = { body: {}, cookie }
    for (const origin of [foreign, null])
      assert.equal((await call(peer, path, { ...options, origin })).status, 403)
    assert.equal((await call(other, path, options)).status, 403)
    assert.equal((await call(peer, path, options)).status, 200)
  }
  assert.equal((await call(peer, 'board', { cookie, body: {} })).status, 403)
  assert.equal((await call(peer, 'export', { cookie })).status, 403)
  assert.deepEqual(writes, ['/orders', '/orders/cancel'])
  await channel(other, cookie, false)
  await assert.rejects(
    channel(peer, cookie, true, foreign),
    (e) => e.code === 'ECONNRESET' || /Unexpected server response: 403/.test(e.message),
  )
})

test('本机撤销与设备退出均断开既有调度通道，同 IP 另一设备保持独立', async (t) => {
  const { call, grant, channel } = await setup(t)
  const first = await grant()
  const ws = await channel(peer, first, true)
  const [{ id }] = (await call(loopback)).data.sessions
  const second = await grant()
  const remaining = await channel(peer, second, true)
  const revoked = once(ws, 'close', { signal: AbortSignal.timeout(2000) })
  assert.equal((await call(hostIP, 'access', { body: { action: 'revoke', id } })).status, 200)
  await revoked
  assert.equal((await call(peer, 'orders', { body: {}, cookie: first })).status, 403)
  assert.equal((await call(peer, 'access', { cookie: first })).data.role, 'viewer')
  assert.equal((await call(peer, 'access', { cookie: second })).data.role, 'operator')
  assert.equal(remaining.readyState, WebSocket.OPEN)
  const loggedOut = once(remaining, 'close', { signal: AbortSignal.timeout(2000) })
  const result = await call(peer, 'access', { body: { action: 'logout' }, cookie: second })
  assert.equal(result.status, 200)
  assert.ok(/;\s*Max-Age=0\b/i.test(result.cookie))
  await loggedOut
  assert.equal((await call(peer, 'access', { cookie: second })).data.role, 'viewer')
  assert.deepEqual((await call(loopback)).data.sessions, [])
})
