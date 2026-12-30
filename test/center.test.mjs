import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { Center, discoveryTarget } from '../server/center.mjs'
import { Observer, feedback, parseCatalog } from '../server/observer.mjs'
import { webServer } from '../server/http.mjs'
import { splitSamples } from '../server/board.mjs'
import { lanAddress, sameLan } from '../server/lan.mjs'

test('局域网仅允许配置网卡与网段，拒绝其他地址', () => {
  const cfg = { interface: 'WLAN', network: '192.168.0.0/24' }
  const adapter = { WLAN: [{ address: '192.168.0.106', family: 'IPv4', netmask: '255.255.255.0' }] }
  assert.equal(lanAddress(cfg, adapter), '192.168.0.106')
  assert.equal(lanAddress({ ...cfg, interface: 'VPN' }, adapter), null)
  assert.equal(lanAddress({ ...cfg, network: '192.168.1.0/24' }, adapter), null)
  assert.equal(lanAddress(null, adapter), null)
  assert.ok(sameLan('192.168.0.106', '192.168.0.107'))
  assert.ok(!sameLan('192.168.0.106', '192.168.1.107'))
  assert.ok(!sameLan('192.168.0.106', '127.0.0.1'))
})

test('主控心跳按行限长，合并到达和跨包拆分均可读取', () => {
  const sample = JSON.stringify({ serial: 'hw-1', uptime: 1000 })
  const batch = splitSamples((sample + '\n').repeat(180) + sample.slice(0, 6))
  assert.equal(batch.lines.length, 180)
  assert.deepEqual(splitSamples(batch.pending + sample.slice(6) + '\n'), { lines: [sample], pending: '' })
  assert.equal(splitSamples('a'.repeat(4097)), null)
  assert.equal(splitSamples('a'.repeat(4097) + '\n'), null)
})

const t280 = 'wheeltec_4ws'
const m = {
  id: t280,
  name: '轮趣 T280',
  live: true,
  drive: '四轮转向',
  manual_path: '/api/v1/manual/' + t280,
}
const f = {
  type: 'vehicles.state',
  models: [m],
  boot_id: 'session',
  revision: 1,
  seq: 1,
  busy: false,
  active: t280,
}
const d = {
  type: 'manual.state',
  model_id: t280,
  boot_id: 'session',
  revision: 1,
  seq: 1,
  peer: 1,
  bench: false,
  healthy: true,
  feedback: { voltage_v: 25.1, x: 0, w: 0 },
}
const opts = { file: ':memory:', gateways: [], discover: false }
const wait = async (pred) => {
  for (let i = 0; i < 100; i++) {
    if (pred()) return
    await sleep(15)
  }
  assert.fail('timeout')
}
test('空库无车、无工单，不向未适配设备分配任务', () => {
  const c = new Center(opts)
  try {
    const s = c.snapshot()
    assert.deepEqual(s.vehicles, [])
    assert.deepEqual(s.orders, [])
    const r = { request_id: 'r', boot_id: c.boot, priority: 2, src: 'A', dst: 'B', model: t280 }
    assert.throws(() => c.write('/orders', { ...r, target: 'unknown' }))
    const reply = c.write('/orders', r)
    assert.deepEqual(c.write('/orders', r), reply)
    assert.throws(() => c.write('/orders', { ...r, priority: 3 }), { code: 'ID_CONFLICT' })
    assert.equal(c.snapshot().orders.length, 1)
    assert.equal(c.snapshot().orders[0].reason, '等待匹配车机')
    c.write('/orders/cancel', { request_id: 'c', boot_id: c.boot, id: 1, rev: 1 })
    assert.equal(c.snapshot().orders[0].cancelled, 1)
    assert.throws(() => c.write('/drive', { ...r, request_id: 'other' }), { status: 404 })
  } finally {
    c.close()
  }
})
test('同车型工单优先匹配可执行车，静态标定车可接入规划预览', () => {
  const c = new Center(opts)
  try {
    c.write('/orders', { request_id: 'plan', boot_id: c.boot, priority: 2, src: 'A', dst: 'B', model: t280 })
    const add = (id, calibration) =>
      c.connections.set(id, {
        config: {},
        view: () => ({ id, online: true, status: 'online', catalog: { model: m, busy: false } }),
        nav: { summary: () => ({ online: true, calibration }) },
      })
    const order = () => c.snapshot().orders[0]
    add('preview', { startBlock: '静态地面标定' })
    assert.equal(order().candidate, 'preview')
    assert.equal(order().reason, '仅可规划路径')
    add('full', { startBlock: '' })
    assert.equal(order().candidate, 'full')
    assert.equal(order().reason, '待调度')
  } finally {
    c.connections.clear()
    c.close()
  }
})
test('车型、启动号、IP 不能用作车机 ID，允许未选车型', () => {
  for (const bad of [t280, 'session', '', null, '192.168.31.134', 'unknown'])
    assert.equal(parseCatalog({ ...f, device_id: bad }).id, null)
  assert.equal(parseCatalog({ ...f, active: '' }).model, null)
  assert.equal(parseCatalog({ ...f, controller_id: 'rk-18' }).id, 'rk-18')
  assert.equal(parseCatalog({ ...f, boot_id: 'next', vehicle_id: 'rk-18' }).id, 'rk-18')
})
test('只采集实测字段，拒绝验帧值和跨版本包', () => {
  const c = parseCatalog(f)
  assert.equal(feedback({ ...d, bench: true }, c).vx, null)
  assert.equal(feedback({ ...d, feedback: {}, x: 99, pct: 84 }, c).vx, null)
  assert.equal(feedback(d, c).vx, 0)
  assert.throws(() => feedback({ ...d, revision: 4 }, c))
})
test('局域网发现校验服务端口和来源地址', () => {
  const s = {
    addresses: ['192.168.10.1'],
    referer: { address: '192.168.10.1' },
    txt: { id: 'hw-17' },
    port: 8091,
  }
  assert.equal(discoveryTarget(s).advertised, 'hw-17')
  assert.equal(discoveryTarget({ ...s, port: 22 }), null)
  assert.equal(discoveryTarget({ ...s, addresses: ['192.168.20.3'] }), null)
  assert.equal(discoveryTarget({ ...s, txt: {} }), null)
})
test('重复身份不合并，硬件标识只绑定核对过的会话', () => {
  const config = { host: '192.168.20.1', httpPort: 8090, serial: 'verified', verifiedBoot: 'session' }
  const c = new Center({
    ...opts,
    gateways: [config, { ...config, host: '192.168.20.2' }],
    makeObserver: (g, fn) => {
      const o = new Observer(g, fn)
      o.start = () => {
        o.cat = parseCatalog(f)
        o.detail = feedback(d, o.cat)
      }
      return o
    },
  })
  try {
    assert.ok(c.snapshot().vehicles.every((v) => v.status === 'conflict' && !v.detail))
    const ob = [...c.connections.values()][1]
    ob.cat = parseCatalog({ ...f, boot_id: 'restarted' })
    assert.equal(c.snapshot().vehicles[1].id, null)
    assert.equal(c.snapshot().vehicles[0].id, 'verified')
  } finally {
    c.close()
  }
})
test('主控在线、网关离线分别显示，连接凭据不写回执和导出', () => {
  const c = new Center({
    ...opts,
    gateways: [{ host: '192.168.20.1', httpPort: 8090, sshUser: 'test', hostFingerprint: 'pin' }],
    makeObserver: (g, fn) => {
      const o = new Observer(g, fn)
      o.start = () => {}
      return o
    },
  })
  try {
    const o = [...c.connections.values()][0]
    o.board.start = () => {
      o.board.sample = { serial: 'hw-1', can: 'down', at: Date.now() }
    }
    c.write('/board', { key: o.key, password: 'only-in-memory', request_id: 'verify', boot_id: c.boot })
    assert.equal(c.snapshot().vehicles[0].id, 'hw-1')
    assert.equal(c.snapshot().vehicles[0].status, 'controller')
    assert.equal(c.snapshot().vehicles[0].detail, null)
    assert.ok(!JSON.stringify(c.export()).includes('only-in-memory'))
    assert.equal(c.db.prepare('SELECT * FROM receipts').all().length, 0)
  } finally {
    c.close()
  }
})
test('T280 登记需核对主控序列号及驱动，网关上报优先，断开后清空', () => {
  const o = new Observer(
    { host: '192.168.20.1', httpPort: 8090, expectedModel: t280, serial: 'board1' },
    () => {},
  )
  const sample = { serial: 'board1', can: 'down' }
  o.board = { sample }
  assert.equal(o.view().modelId, null)
  sample.t280Driver = t280
  assert.equal(o.view().modelId, t280)
  assert.equal(o.view().status, 'controller')
  assert.equal(o.view().online, false)
  assert.equal(o.view().detail, null)
  sample.serial = 'other'
  assert.equal(o.view().modelId, null)
  sample.serial = 'board1'
  o.cat = parseCatalog({ ...f, active: 'agilex_tracer_2', models: [{ ...m, id: 'agilex_tracer_2' }] })
  assert.equal(o.view().modelId, 'agilex_tracer_2')
  assert.equal(o.view().status, 'mismatch')
  o.cat = o.board.sample = null
  assert.equal(o.view().modelId, null)
})
test('仅同组同账号且已绑定的主控共用本次连接，断开互不影响', () => {
  const gateways = [
    {},
    {},
    { credentialGroup: 'other' },
    { sshUser: 'other' },
    { serial: null },
    { hostFingerprint: null },
  ].map((patch, i) => ({
    host: '192.168.20.' + (i + 1),
    httpPort: 8090,
    sshUser: 'test',
    credentialGroup: 'site',
    serial: 'hw-' + i,
    hostFingerprint: 'pin',
    ...patch,
  }))
  const c = new Center({
    ...opts,
    gateways,
    makeObserver: (g, fn) => {
      const o = new Observer(g, fn)
      o.start = () => {}
      return o
    },
  })
  try {
    const calls = []
    for (const o of c.connections.values())
      if (o.board)
        o.board.start = () => {
          calls.push(o.key)
          o.board.sample = { serial: o.config.serial, at: Date.now() }
        }
    const [a, b] = c.snapshot().vehicles
    assert.deepEqual(a.sharedHosts, [b.host])
    const req = { key: a.key, request_id: 'board', password: 'session-only', boot_id: c.boot }
    c.write('/board', req)
    assert.deepEqual(calls, [a.key])
    c.write('/board', { ...req, key: b.key, shared: true })
    assert.deepEqual(calls, [a.key, b.key])
    for (const key of [a.key, b.key]) c.write('/board', { ...req, key, disconnect: true })
    c.write('/board', { ...req, shared: true })
    assert.deepEqual(calls, [a.key, b.key, a.key, b.key])
    c.write('/board', { ...req, disconnect: true })
    assert.deepEqual(
      c
        .snapshot()
        .vehicles.slice(0, 2)
        .map((v) => v.id),
      [null, 'hw-1'],
    )
    assert.ok(!JSON.stringify(c.export()).includes('session-only'))
  } finally {
    c.close()
  }
})
test('从待适配自动切换到真实 T280 反馈，旧包忽略，失联清空，无控制输出', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const port = server.address().port
  const o = new Observer({ host: '127.0.0.1', httpPort: port - 1 }, () => {}, { watchdog: 550 })
  const calls = [],
    msgs = []
  t.after(async () => {
    o.stop()
    for (const ws of server.clients) ws.terminate()
    await new Promise((resolve) => server.close(resolve))
  })
  server.on('connection', (ws, req) => {
    calls.push({ ws, url: req.url, origin: req.headers.origin })
    ws.on('message', (msg) => msgs.push(msg))
  })
  o.start()
  await wait(() => calls.length === 1)
  assert.equal(calls[0].origin, 'http://127.0.0.1:' + (port - 1))
  const send = (frame) => calls[0].ws.send(JSON.stringify(frame))
  send({ ...f, models: [{ ...m, live: false, manual_path: '' }] })
  await wait(() => o.cat)
  assert.equal(o.view().status, 'pending')
  assert.equal(o.view().detail, null)
  assert.equal(calls.length, 1)
  send({ ...f, device_id: 'real-1', seq: 2, revision: 2 })
  await wait(() => calls.length === 2)
  assert.equal(calls[1].url, m.manual_path + '?boot_id=session&revision=2')
  calls[1].ws.send(JSON.stringify({ ...d, revision: 2 }))
  await wait(() => o.detail)
  assert.equal(o.view().detail.voltage, 25.1)
  send({ ...f, device_id: 'stale', seq: 1 })
  await sleep(50)
  assert.equal(o.view().id, 'real-1')
  await wait(() => !o.cat)
  assert.equal(o.view().id, null)
  assert.equal(o.view().lastId, 'real-1')
  assert.equal(o.view().detail, null)
  assert.equal(msgs.length, 0)
})
test('HTTP 关闭旧场景接口，拒绝跨源写入', async (t) => {
  const { server, shutdown } = webServer(new Center(opts))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    shutdown()
    await once(server, 'close')
  })
  const url = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  assert.equal((await fetch(url + '/map')).status, 404)
  assert.equal(
    (await fetch(url + '/orders', { method: 'POST', headers: { Origin: 'https://example.org' } })).status,
    403,
  )
})
