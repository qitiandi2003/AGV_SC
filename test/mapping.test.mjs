import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import { Mapping, checkCloud, mapRequest } from '../server/mapping.mjs'
import { Navigation } from '../server/navigation.mjs'
import { webServer } from '../server/http.mjs'

// All channels are in-memory, including the upstream mapping, cloud and preview sockets.
class Channel extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  sent = []
  send(data, options) {
    assert.equal(this.readyState, 1)
    this.sent.push(options?.binary ? data : JSON.parse(data))
  }
  incoming(data, binary = false) {
    this.emit('message', binary ? data : Buffer.from(JSON.stringify(data)), binary)
  }
  terminate() {
    if (this.readyState !== 1) return
    this.readyState = 3
    this.emit('close')
  }
}

const state = {
  type: 'mapping.state',
  boot_id: 'mapper-A',
  seq: 5,
  execution_id: '',
  phase: 'idle',
  conversion: { phase: 'idle' },
}
const maps = [{ id: 'map-A', grid: { version: 'v1' } }, { id: 'map-B' }]
const start = {
  op: 'mapping.start',
  mapping_boot: state.boot_id,
  mapping_session: '',
  map_name: '  车间  ',
  boot_id: 'nav-A',
  map_id_context: 'loaded-map',
  execution_id: 'nav-session',
}
const convert = {
  ...start,
  op: 'mapping.convert',
  map_id: 'map-A',
  base_version: 'v1',
  resolution: 0.05,
  min_z: 0.1,
  max_z: 1.5,
}
const capture = { ...state, seq: 6, execution_id: 'lidar-1', phase: 'mapping', frames: 12 }
const stop = { ...start, op: 'mapping.stop', mapping_session: capture.execution_id }
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const query = (kind = 'grid', version = 'v1', id = 'map-A') => new URLSearchParams({ id, kind, version })
function cloud(n = 2, m = 1, saved = false, frame = 12) {
  const b = Buffer.alloc(12 + (n + m) * 12 + (saved ? 4 : 0))
  b.writeUInt32LE(frame, 0)
  b.writeUInt32LE(n, 4)
  b.writeUInt32LE(m, 8)
  if (n) b.writeFloatLE(-2.25, 12)
  if (saved) b.writeFloatLE(1.57, b.length - 4)
  return b
}
function setup(t) {
  const audit = []
  const nav = {
    serial: 'test-controller',
    state: {
      boot_id: start.boot_id,
      map_id: start.map_id_context,
      execution_id: start.execution_id,
      loading: false,
      planning: false,
      located: false,
      running: false,
      localization: { phase: 'idle' },
    },
    o: { cat: { busy: false }, detail: { owner: 0 } },
    jobs: { active: () => false },
    trusted: () => true,
    stopped: () => true,
    seen: Date.now(),
    audit: (msg) => audit.push(msg),
  }
  const mapping = new Mapping(nav)
  const sockets = []
  mapping.socket = (path = '') => {
    const socket = new Channel()
    socket.path = path
    sockets.push(socket)
    return socket
  }
  mapping.tick()
  const upstream = sockets[0]
  const catalog = (seq, entries = maps) =>
    upstream.incoming({ type: 'mapping.catalog', boot_id: state.boot_id, seq, maps: entries })
  upstream.incoming(state)
  catalog(1)
  const client = new Channel()
  mapping.attach(client, true)
  t.after(() => {
    client.terminate()
    mapping.reset('test cleanup')
  })
  return { nav, mapping, client, sockets, upstream, catalog, audit }
}

test('建图请求绑定独立车端会话，过滤客户端附加字段及非法名称', () => {
  const pkt = mapRequest(
    { ...start, request_id: 'injected', host: 'invalid', map_id: 'injected' },
    state,
    maps,
  )
  assert.deepEqual(pkt, {
    op: 'start',
    request_id: pkt.request_id,
    boot_id: 'mapper-A',
    execution_id: '',
    map_name: '车间',
  })
  assert.ok(pkt.request_id && pkt.request_id !== 'injected')
  assert.notEqual(mapRequest(start, state, maps).request_id, pkt.request_id)
  assert.equal(mapRequest({ ...start, map_name: '🚗'.repeat(32) }, state, maps).map_name.length, 64)
  for (const map_name of ['.', '  ..', 'a/b', 'a\\b', 'a\n', '\u2067xx', '\u2028', '车'.repeat(33), 2]) {
    assert.throws(() => mapRequest({ ...start, map_name }, state, maps))
  }
  for (const patch of [
    { mapping_boot: 'old' },
    { mapping_session: 'old' },
    { op: 'mapping.delete' },
    { op: 'invalid.start' },
    { op: 'mappingXstart' },
  ]) {
    assert.throws(() => mapRequest({ ...start, ...patch }, state, maps))
  }
  assert.equal(mapRequest(stop, capture, maps).execution_id, capture.execution_id)
  assert.throws(() => mapRequest(stop, { ...capture, phase: 'stopping' }, maps))
  assert.throws(() => mapRequest({ ...stop, mapping_session: '' }, state, maps))
})

test('转换只允许当前目录版本及有限参数，首次转换的基准版本必须为空', () => {
  assert.equal(mapRequest(convert, state, maps).base_version, 'v1')
  const first = { ...convert, map_id: 'map-B', base_version: '', resolution: 0.02, min_z: 0.05, max_z: 5 }
  assert.equal(mapRequest(first, state, maps).map_id, 'map-B')
  for (const patch of [
    { base_version: '' },
    { base_version: 'old' },
    { map_id: 'unknown' },
    { map_id: 'map-B' },
    { resolution: 0.019 },
    { resolution: 0.21 },
    { min_z: 0 },
    { min_z: 1.5 },
    { max_z: 6 },
    { resolution: '0.05' },
    { max_z: Infinity },
    { min_z: NaN },
  ]) {
    assert.throws(() => mapRequest({ ...convert, ...patch }, state, maps))
  }
  for (const op of [start, convert]) {
    assert.throws(() => mapRequest(op, { ...state, conversion: { phase: 'running' } }, maps))
    assert.throws(() => mapRequest({ ...op, mapping_session: capture.execution_id }, capture, maps))
  }
})

test('身份、页面、定位、控制权、工单、时效或导航上下文异常时不向车端发包', (t) => {
  const { mapping, nav, client, upstream } = setup(t)
  assert.throws(() => mapping.command(new Channel(), start))
  for (const patch of [{ boot_id: 'old' }, { map_id_context: 'old' }, { execution_id: 'old' }])
    assert.throws(() => mapping.command(client, { ...start, ...patch }))
  for (const [obj, key, value] of [
    [nav, 'trusted', () => false],
    [nav, 'stopped', () => false],
    [nav, 'run', {}],
    [nav, 'pending', {}],
    [nav, 'seen', Date.now() - 1000],
    [mapping, 'last', Date.now() - 1900],
    [nav.jobs, 'active', () => true],
    [nav.state, 'located', true],
    [nav.state, 'running', true],
    [nav.state, 'planning', true],
    [nav.state, 'loading', true],
    [nav.state.localization, 'phase', 'searching'],
    [nav.o.cat, 'busy', true],
    [nav.o.detail, 'owner', 12],
  ]) {
    const old = obj[key]
    obj[key] = value
    assert.throws(() => mapping.command(client, start))
    obj[key] = old
  }
  assert.deepEqual(upstream.sent, [])
  upstream.incoming(capture)
  nav.stopped = () => false
  nav.seen = 0
  mapping.command(client, stop)
  assert.equal(upstream.sent[0].op, 'stop')
})

test('局域网只读、非建图页、二进制请求不能建图，仅接受本机建图页的显式请求', (t) => {
  const { mapping, nav, upstream } = setup(t)
  // Exercise the same role gate as the WS upgrade handler, without creating a timer or a real socket.
  const entry = Object.assign(Object.create(Navigation.prototype), nav, {
    mapping,
    center: { connections: new Map() },
    clients: new Set(),
    block: () => '',
  })
  function attach(local, maps) {
    const socket = new Channel()
    entry.attach(socket, local, maps)
    t.after(() => socket.terminate())
    return socket
  }
  const remote = attach(false, true)
  assert.ok(remote.sent.some((x) => x.type === 'mapping'))
  remote.incoming(start)
  assert.equal(remote.readyState, 3)
  const wrong = attach(true, false)
  wrong.incoming(start)
  assert.ok(wrong.sent.some((x) => x.type === 'result' && x.error))
  const binary = attach(true, true)
  binary.incoming(Buffer.from(JSON.stringify(start)), true)
  assert.equal(binary.readyState, 3)
  assert.deepEqual(upstream.sent, [])
  attach(true, true).incoming(start)
  assert.equal(upstream.sent.length, 1)
  assert.equal(upstream.sent[0].op, 'start')
})

test('会话和目录各自拒绝旧序号，重启或身份丢失清空状态且不自动重放', (t) => {
  const { mapping, nav, client, upstream, sockets, catalog } = setup(t)
  upstream.incoming({ ...state, seq: 4, phase: 'saved' })
  catalog(3, [maps[1]])
  catalog(2)
  assert.equal(mapping.state.phase, 'idle')
  assert.deepEqual(client.sent.at(-1).maps, [maps[1]])
  assert.throws(() => mapping.command(client, convert))
  mapping.command(client, start)
  upstream.incoming({ ...state, boot_id: 'mapper-reboot', seq: 1 })
  assert.equal(mapping.state, null)
  assert.equal(mapping.pending, null)
  assert.deepEqual(client.sent.at(-1).maps, [])
  assert.ok(client.sent.some((r) => r.type === 'result' && r.error))
  mapping.next = 0
  mapping.tick()
  const fresh = sockets.at(-1)
  assert.notEqual(fresh, upstream)
  fresh.incoming({ ...state, boot_id: 'mapper-reboot', seq: 1 })
  assert.equal(mapping.state.boot_id, 'mapper-reboot')
  upstream.incoming(capture)
  assert.equal(mapping.state.phase, 'idle')
  assert.deepEqual(fresh.sent, [])
  nav.trusted = () => false
  mapping.tick()
  assert.equal(fresh.readyState, 3)
  assert.equal(mapping.state, null)
})

test('请求互斥，错号与重复回执忽略，接受回执不等于地图已保存', (t) => {
  const { mapping, client, upstream, audit } = setup(t)
  mapping.command(client, start)
  const id = upstream.sent[0].request_id
  assert.ok(mapping.busy)
  assert.throws(() => mapping.command(client, start))
  const reply = (request_id, error = '') =>
    upstream.incoming({ type: 'mapping.reply', request_id, execution_id: 'lidar-1', error })
  reply('unknown')
  assert.ok(mapping.pending)
  reply(id)
  assert.equal(mapping.pending, null)
  assert.equal(mapping.state.phase, 'idle')
  assert.equal(client.sent.filter((m) => m.type === 'result').length, 1)
  reply(id)
  assert.equal(client.sent.filter((m) => m.type === 'result').length, 1)
  upstream.incoming(capture)
  assert.ok(mapping.busy)
  mapping.command(client, stop)
  reply(upstream.sent.at(-1).request_id, '采集会话已结束')
  assert.equal(client.sent.filter((m) => m.type === 'result').at(-1).error, '采集会话已结束')
  assert.ok(audit.some((s) => s.includes('采集会话已结束')))
  assert.equal(mapping.state.phase, 'mapping')
})

test('非法目录标识、错误回执和非文本状态包会使上游断开，禁用本地操作', (t) => {
  for (const bad of [
    ({ catalog }) => catalog(2, [{ id: '../outside' }]),
    ({ upstream }) =>
      upstream.incoming({ type: 'mapping.reply', request_id: upstream.sent[0].request_id, error: 1 }),
    ({ upstream }) => upstream.incoming(cloud(), true),
  ]) {
    const f = setup(t)
    f.mapping.command(f.client, start)
    bad(f)
    assert.equal(f.upstream.readyState, 3)
    assert.equal(f.mapping.state, null)
    assert.equal(f.mapping.pending, null)
    assert.throws(() => f.mapping.command(f.client, start))
  }
})

test('命令超时与快照超时分别断开，延迟回执不再生效', (t) => {
  const { mapping, client, upstream } = setup(t)
  mapping.command(client, start)
  mapping.pending.sent = Date.now() - 4000
  mapping.tick()
  assert.equal(mapping.pending, null)
  assert.equal(upstream.readyState, 3)
  upstream.incoming({ type: 'mapping.reply', request_id: upstream.sent[0].request_id, error: '' })
  assert.ok(!client.sent.some((m) => m.type === 'result' && !m.error))
  const other = setup(t)
  other.mapping.last = Date.now() - 2200
  other.mapping.tick()
  assert.equal(other.mapping.state, null)
  assert.equal(other.upstream.readyState, 3)
})

test('实时与封存点云分别校验头部、点数、轨迹长度、尾部航向与边界', () => {
  const b = cloud()
  assert.ok(checkCloud(b))
  assert.ok(checkCloud(cloud(40000, 2500, true), true))
  assert.ok(!checkCloud(cloud(40001, 1)))
  assert.ok(!checkCloud(cloud(1, 2501)))
  assert.ok(!checkCloud(b, true))
  assert.ok(!checkCloud(cloud(2, 1, true)))
  assert.ok(!checkCloud(b.subarray(0, -1)))
  assert.ok(!checkCloud(b.subarray(0, 11)))
  assert.ok(!checkCloud('invalid'))
  assert.ok(checkCloud(cloud(1, 1, false, 2147483647)))
  assert.ok(!checkCloud(cloud(1, 1, false, 0)))
  assert.ok(!checkCloud(cloud(1, 1, true, 2147483648), true))
  for (const [saved, index, invalid] of [
    [false, 12, Infinity],
    [false, 44, -Infinity],
    [true, 48, NaN],
  ]) {
    const bad = cloud(2, 1, saved)
    bad.writeFloatLE(invalid, index)
    assert.ok(!checkCloud(bad, saved))
  }
})

test('只转发当前会话的实时二进制点云，丢弃不完整和积压数据，关闭页面不结束采集', (t) => {
  const { mapping, client, upstream } = setup(t)
  upstream.incoming(capture)
  mapping.tick()
  const old = mapping.cloud
  assert.equal(old.path, '/cloud?id=lidar-1')
  old.incoming(cloud().subarray(0, 8), true)
  old.incoming({ op: 'ignore' })
  client.bufferedAmount = 200000
  old.incoming(cloud(2, 1, false, 10), true)
  client.bufferedAmount = 0
  old.incoming(cloud(), true)
  old.incoming(cloud(2, 1, false, 11), true)
  old.incoming(cloud(), true)
  assert.equal(client.sent.filter(Buffer.isBuffer).length, 1)
  upstream.incoming({ ...capture, seq: 7, execution_id: 'lidar-2' })
  assert.equal(old.readyState, 3)
  old.incoming(cloud(), true)
  mapping.tick()
  assert.equal(mapping.cloud.path, '/cloud?id=lidar-2')
  assert.equal(client.sent.filter(Buffer.isBuffer).length, 1)
  mapping.cloud.incoming(cloud(2, 1, false, 1), true)
  assert.deepEqual(
    client.sent.filter(Buffer.isBuffer).map((b) => b.readUInt32LE(0)),
    [12, 1],
  )
  client.terminate()
  assert.equal(mapping.cloud, null)
  assert.equal(mapping.state.phase, 'mapping')
  assert.deepEqual(upstream.sent, [])
})

test('历史点云按 UUID 读取并剥离尾部航向，栅格只返回指定版本的 PNG', async (t) => {
  const { mapping, sockets } = setup(t)
  const result = mapping.preview(query('cloud', ''))
  const source = sockets.at(-1)
  assert.equal(source.path, '/plan?id=map-A&source=cloud')
  source.incoming(cloud(2, 1, true), true)
  assert.deepEqual((await result).body, cloud())
  const grid = mapping.preview(query())
  assert.equal(sockets.at(-1).path, '/grid?id=map-A&version=v1')
  sockets.at(-1).incoming(png, true)
  assert.equal((await grid).type, 'image/png')
  assert.equal(mapping.inflight.size, 0)
  assert.equal(sockets.at(-1).readyState, 3)
})

test('预览在发送前和响应时都核对目录、版本及权限，拒绝错误类型和无效载荷', async (t) => {
  const { mapping, sockets, catalog, nav } = setup(t)
  await assert.rejects(mapping.preview(query('grid', 'old')), { status: 409 })
  await assert.rejects(mapping.preview(query('grid', 'v1', 'missing')), { status: 404 })
  await assert.rejects(mapping.preview(query('other')), { status: 409 })
  assert.equal(sockets.length, 1)
  const bad = mapping.preview(query())
  sockets.at(-1).incoming(cloud(), true)
  await assert.rejects(bad, { status: 502 })
  const grid = mapping.preview(query())
  catalog(2, [{ id: 'map-A', grid: { version: 'v2' } }])
  sockets.at(-1).incoming(png, true)
  await assert.rejects(grid, { status: 409 })
  const history = mapping.preview(query('cloud'))
  catalog(3, [])
  sockets.at(-1).incoming(cloud(2, 1, true), true)
  await assert.rejects(history, { status: 409 })
  catalog(4)
  const pending = mapping.preview(query())
  nav.trusted = () => false
  sockets.at(-1).incoming(png, true)
  await assert.rejects(pending, { status: 409 })
  await assert.rejects(mapping.preview(query()), { status: 404 })
  assert.equal(mapping.inflight.size, 0)
})

test('建图通道重置会关闭并释放全部在途预览', async (t) => {
  const { mapping } = setup(t)
  const reads = Array.from({ length: 4 }, () => mapping.preview(query()))
  await assert.rejects(mapping.preview(query()), { status: 429 })
  const failures = reads.map((r) => assert.rejects(r, { status: 503 }))
  mapping.reset('失联')
  await Promise.all(failures)
  assert.equal(mapping.inflight.size, 0)
})

test('快速切图只取消相应预览，立即可用新请求替换，保留其余请求和并发上限', async (t) => {
  const { mapping, sockets, upstream } = setup(t)
  const already = AbortSignal.abort()
  await assert.rejects(mapping.preview(query(), already), { name: 'AbortError' })
  assert.equal(sockets.length, 1)
  const others = Array.from({ length: 3 }, () => mapping.preview(query()))
  for (let i = 0; i < 10; i++) {
    const controller = new AbortController()
    const read = mapping.preview(query('cloud'), controller.signal)
    const socket = sockets.at(-1)
    assert.equal(mapping.inflight.size, 4)
    await assert.rejects(mapping.preview(query()), { status: 429 })
    controller.abort()
    assert.equal(mapping.inflight.size, 3)
    assert.equal(socket.readyState, 3)
    assert.equal(socket.listenerCount('message'), 0)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    socket.incoming(cloud(1, 1, true), true)
    await assert.rejects(read, { name: 'AbortError' })
  }
  const replacement = mapping.preview(query())
  assert.equal(mapping.inflight.size, 4)
  for (const socket of [...mapping.inflight]) socket.incoming(png, true)
  for (const read of [...others, replacement]) assert.deepEqual((await read).body, png)
  assert.equal(mapping.inflight.size, 0)
  assert.equal(upstream.readyState, 1)
  assert.deepEqual(upstream.sent, [])
})

test('建连中取消不等待关闭事件，迟到的错误不会影响同图新预览', async (t) => {
  const { mapping, sockets } = setup(t)
  const controller = new AbortController()
  const read = mapping.preview(query(), controller.signal)
  const opening = sockets.at(-1)
  opening.readyState = 0
  opening.terminate = () => {
    opening.readyState = 2
  }
  controller.abort()
  assert.equal(opening.readyState, 2)
  assert.equal(mapping.inflight.size, 0)
  const next = mapping.preview(query())
  opening.emit('error', new Error('closed before handshake'))
  opening.emit('close')
  assert.equal(mapping.inflight.size, 1)
  sockets.at(-1).incoming(png, true)
  assert.deepEqual((await next).body, png)
  await assert.rejects(read, { name: 'AbortError' })
})

test('HTTP 响应提前关闭仅释放当前车辆的本次预览，正常读完 GET 仍等待车端结果', async (t) => {
  const a = setup(t),
    b = setup(t)
  const center = {
    connections: new Map(
      [a, b].map(({ mapping }, i) => [
        String(i),
        { nav: { mapping }, config: { host: '192.168.8.' + (i + 1), httpPort: 8090 } },
      ]),
    ),
    close() {},
  }
  // Exercise the HTTP handler in memory without binding a port or contacting a device.
  const { server } = webServer(center)
  server.emit('listening')
  t.after(() => server.emit('close'))
  const [handle] = server.listeners('request')
  function request(key) {
    const req = Object.assign(new EventEmitter(), {
      socket: { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1', localPort: 8210 },
      method: 'GET',
      headers: { host: '127.0.0.1:8210' },
      url: '/api/v1/map-preview?key=' + key + '&' + query(),
    })
    const res = Object.assign(new EventEmitter(), {
      setHeader() {},
      writeHead(status) {
        this.status = status
      },
      end(body) {
        this.body = body
      },
    })
    const done = handle(req, res)
    req.emit('close')
    return { res, done }
  }
  const first = request(0),
    sameCar = request(0),
    otherCar = request(1)
  assert.equal(a.mapping.inflight.size, 2)
  assert.equal(b.mapping.inflight.size, 1)
  first.res.destroyed = true
  first.res.emit('close')
  await first.done
  assert.equal(first.res.status, undefined)
  assert.equal(a.mapping.inflight.size, 1)
  assert.equal(b.mapping.inflight.size, 1)
  assert.equal(a.sockets[1].readyState, 3)
  for (const f of [a, b]) f.sockets.at(-1).incoming(png, true)
  for (const { res, done } of [sameCar, otherCar]) {
    await done
    assert.equal(res.status, 200)
    assert.equal(res.listenerCount('close'), 0)
    assert.deepEqual(res.body, png)
  }
  const bad = request(0)
  a.sockets.at(-1).incoming(cloud(), true)
  await bad.done
  assert.equal(bad.res.status, 502)
  assert.equal(bad.res.listenerCount('close'), 0)
})
