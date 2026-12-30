import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { Jobs } from '../server/jobs.mjs'
import { Navigation } from '../server/navigation.mjs'

const serial = 'unit-t280'
const map = 'workshop-v1'
const model = 'wheeltec_4ws'
const pickup = { x: 1, y: 2, yaw: 0 }
const drop = { x: 3, y: 4, yaw: 1 }
class Channel extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  sent = []
  send(payload) {
    assert.equal(this.readyState, 1)
    this.sent.push(JSON.parse(payload))
  }
  terminate() {
    if (this.readyState !== 1) return
    this.readyState = 3
    this.emit('close')
  }
}

function setup(t, { calibrated = true, cells = 50, orderModel = model } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE orders(id INTEGER PRIMARY KEY,src TEXT,dst TEXT,model TEXT,target TEXT,rev INTEGER,cancelled INTEGER);
  INSERT INTO orders VALUES(1,'取件','放件','wheeltec_4ws','',1,0)`)
  db.prepare('UPDATE orders SET model=? WHERE id=1').run(orderModel)
  const jobs = new Jobs(db)
  jobs.save(serial, map, { name: '取件', ...pickup })
  jobs.save(serial, map, { name: '放件', ...drop })
  const now = Date.now()
  const observer = {
    config: { serial, expectedModel: model },
    identity: () => ({ id: serial }),
    board: { sample: { serial, can: 'up', at: now } },
    cat: {
      boot: 'gw',
      revision: 1,
      connected: true,
      model: { id: model, live: true },
      busy: false,
      locked: false,
      error: '',
    },
    detail: {
      bench: false,
      simulation: false,
      healthy: true,
      canFeedback: true,
      readOnly: false,
      radio: false,
      faults: 0,
      chargeMode: 0,
      enFlag: 1,
      voltage: 25.5,
      vx: 0,
      vy: 0,
      yaw: 0,
      owner: 0,
      claimReady: true,
    },
    lastSeen: now,
    detailAt: now,
  }
  const center = { jobs, connections: new Map([[serial, observer]]), log() {} }
  const nav = new Navigation(observer, center)
  // All transitions, including timeouts, are invoked synchronously on in-memory channels.
  clearInterval(nav.timer)
  nav.mapping.tick = () => {}
  nav.connect = () => assert.fail('Unexpected navigation connection')
  const upstream = (nav.ws = new Channel())
  const client = new Channel()
  t.after(() => {
    nav.close()
    db.close()
  })
  const ctx = { boot_id: 'nav-boot', map_id: map, execution_id: 'localization-1' }
  nav.receive({
    type: 'navigation.state',
    ...ctx,
    seq: 1,
    running: false,
    phase: 'idle',
    loading: false,
    planning: false,
    maps: [{ id: map, model_id: model, reference: 'base_footprint', calibrated }],
    vehicle: {
      model_id: model,
      available: true,
      healthy: true,
      simulation: false,
      bench: false,
      read_only: false,
      can_feedback: true,
      radio_veto: false,
      claim_ready: true,
      feedback: { charge_mode: 0, en_flag: 1, mv: 25500, x: 0, y: 0, w: 0 },
    },
    located: true,
    localization: { valid: true },
    owns_navigation: false,
    preview_id: '',
    can_start: false,
    path: [],
  })
  nav.receive({
    type: 'navigation.map',
    ...ctx,
    map: {
      id: map,
      name: '车间',
      origin_x: 0,
      origin_y: 0,
      width: 10,
      height: 10,
      resolution: 1,
      goal_cells: cells,
      image: 'data:image/png;base64,AA==',
    },
  })
  nav.attach(client, true)
  const order = () => db.prepare('SELECT id,rev FROM orders WHERE id=1').get()
  const state = (delta) => nav.receive({ ...nav.state, seq: nav.state.seq + 1, ...delta })
  const command = (op, body = {}, source = client) =>
    nav.command(source, { op, ...ctx, seq: nav.state.seq, ...body })
  function reply(op, error = '') {
    const last = upstream.sent.at(-1)
    assert.equal(last.op, op)
    nav.receive({
      type: 'navigation.reply',
      ...ctx,
      seq: nav.state.seq,
      request_id: last.request_id,
      error,
      op,
    })
  }
  function plan(point = pickup, preview = 'path-A') {
    command('plan', { order: order() })
    const packet = upstream.sent.at(-1)
    assert.deepEqual({ x: packet.x, y: packet.y, yaw: packet.yaw }, point)
    reply('plan')
    state({
      goal: point,
      preview_id: preview,
      path: [{ x: 0, y: 0 }, point],
      can_start: true,
      phase: 'ready',
    })
    assert.equal(client.sent.at(-1).preview?.id, preview)
  }
  function start(preview = nav.state.preview_id) {
    command('nav_start', { confirm: true, preview_id: preview })
    reply('nav_start')
    state({ running: true, phase: 'running', owns_navigation: true, can_start: false })
    assert.equal(jobs.get(1).state, 'running')
  }
  const terminal = (phase) => state({ phase, running: false, owns_navigation: false, can_start: false })
  return { nav, jobs, observer, order, state, command, reply, plan, start, terminal, upstream, client }
}

function tracerSetup(t, orderModel = 'agilex_tracer_2') {
  const fixture = setup(t, { orderModel })
  const { nav, observer: o, state } = fixture
  const id = 'agilex_tracer_2'
  nav.model = o.config.expectedModel = o.cat.model.id = id
  o.cat.model.path = '/api/v1/tracer'
  Object.assign(o.detail, {
    vy: null,
    rpm: [0, 0],
    statusAgeMs: 22,
    chassisState: 0,
    canFeedback: null,
    chargeMode: null,
    enFlag: null,
    readOnly: null,
    simulation: null,
  })
  state({
    maps: [{ id: map, model_id: id, reference: 'base_footprint' }],
    observed_at: 550,
    vehicle: {
      observed_at: 540,
      available: true,
      bench: false,
      healthy: true,
      radio_veto: false,
      claim_ready: true,
      owner: 0,
      feedback: { rpm: [0, 0], x: 0, w: 0, voltage_v: 26.1, status_age_ms: 20, faults: 0, state: 0 },
    },
  })
  return fixture
}

test('松灵按原生差速协议执行两段工单，地图无 T280 标定字段', (t) => {
  const { nav, plan, start, terminal, jobs } = tracerSetup(t)
  assert.equal(nav.summary().calibrated, null)
  assert.equal(nav.stopped(), true)
  plan()
  assert.equal(nav.block(), '')
  start()
  terminal('arrived')
  plan(drop, 'path-B')
  start()
  terminal('arrived')
  assert.equal(jobs.get(1).state, 'done')
})
test('松灵拒绝轮趣地图和轮趣工单', (t) => {
  const { nav, command, state, order, upstream } = tracerSetup(t, model)
  assert.throws(() => command('plan', { order: order() }), /车型/)
  nav.mapping.ws = new Channel()
  nav.mapping.state = { phase: 'idle' }
  nav.mapping.last = Date.now()
  state({
    maps: [{ id: 'wheel-only', model_id: model, reference: 'base_footprint' }],
    located: false,
    localization: { phase: 'idle' },
  })
  assert.throws(() => command('select_map', { id: 'wheel-only' }), /地图不匹配/)
  assert.equal(upstream.sent.length, 0)
})
for (const [why, change] of [
  ['左轮仍在转动', (f) => (f.observer.detail.rpm[0] = 1)],
  ['导航右轮仍在转动', (f) => (f.nav.state.vehicle.feedback.rpm[1] = -1)],
  ['缺失轮速', (f) => (f.nav.state.vehicle.feedback.rpm = [])],
  ['旧控制通道', (f) => (f.observer.cat.model.path = '/api/v1/manual/wheeltec_4ws')],
  ['车端帧已过期', (f) => (f.nav.state.vehicle.observed_at = 10)],
  ['底盘状态过期', (f) => (f.observer.detail.statusAgeMs = 5000)],
  ['遥控接管', (f) => (f.nav.state.vehicle.radio_veto = true)],
  ['故障字非零', (f) => (f.nav.state.vehicle.feedback.faults = 1)],
  ['模拟反馈', (f) => (f.observer.detail.simulation = true)],
  ['底盘速度缺失', (f) => (f.nav.state.vehicle.feedback.x = null)],
  ['身份不匹配', (f) => (f.observer.board.sample.serial = 'other')],
])
  test('松灵拒绝调度 · ' + why, (t) => {
    const f = tracerSetup(t)
    change(f)
    assert.equal(f.nav.stopped(), false)
    assert.throws(() => f.command('plan', { order: f.order() }))
    assert.equal(f.upstream.sent.length, 0)
  })

test('T280 两程分别预览并确认，收到车端执行与停稳回执后才完成', (t) => {
  const { nav, plan, start, terminal, jobs, order, upstream, command } = setup(t)
  assert.equal(nav.summary().calibrated, true)
  plan()
  assert.equal(jobs.active(serial), null)
  start()
  command('heartbeat')
  assert.equal(upstream.sent.at(-1).op, 'heartbeat')
  terminal('arrived')
  assert.equal(jobs.get(1).state, 'pickup_done')
  assert.equal(jobs.active(serial), 1)
  assert.equal(order().rev, 3)
  terminal('arrived')
  assert.equal(order().rev, 3)
  plan(drop, 'path-B')
  start()
  assert.equal(jobs.get(1).leg, 'drop')
  terminal('arrived')
  assert.equal(jobs.get(1).state, 'done')
  assert.equal(order().rev, 5)
  assert.equal(jobs.active(serial), null)
  assert.deepEqual(
    upstream.sent.map((p) => p.op),
    ['plan', 'nav_start', 'heartbeat', 'plan', 'nav_start'],
  )
})
for (const [name, fields, expected, reason] of [
  ['仅静态地面校正', { calibration_source: 'static_floor', calibrated: false }, false, /地面/],
  ['地图未上报标定字段', {}, null, /标定/],
  ['静态地面校正与完成标志冲突', { calibration_source: 'static_floor', calibrated: true }, undefined, /.+/],
]) {
  test('T280 预览后重新核对当前地图，拒绝启动 · ' + name, (t) => {
    const { nav, state, plan, start, jobs, upstream } = setup(t)
    plan()
    const current = { id: map, model_id: model, reference: 'base_footprint' }
    state({
      maps: [
        { ...current, id: 'other-map', calibrated: true },
        { ...current, ...fields },
      ],
    })
    if (expected !== undefined) assert.equal(nav.summary().calibrated, expected)
    assert.match(nav.block(), reason)
    assert.throws(() => start(), { status: 422 })
    assert.equal(jobs.active(serial), null)
    assert.deepEqual(
      upstream.sent.map((p) => p.op),
      ['plan'],
    )
  })
}
test('T280 地图快照不同，切换前提示更换地图，旧预览不能启动', (t) => {
  const { nav, observer, state, plan, start, command, upstream } = setup(t)
  observer.board.sample.t280Rig = { kind: 'confirmed', matches: { [map]: true } }
  plan()
  assert.equal(nav.block(), '')
  observer.board.sample.t280Rig.matches[map] = false
  assert.match(nav.block(), /不一致/)
  assert.throws(() => start(), /不一致/)
  nav.mapping.ws = new Channel()
  nav.mapping.state = { phase: 'idle' }
  nav.mapping.last = Date.now()
  state({ located: false, localization: { phase: 'idle' } })
  assert.throws(() => command('select_map', { id: map }), /不一致/)
  assert.throws(() => command('loc_start'), /不一致/)
  assert.deepEqual(
    upstream.sent.map((p) => p.op),
    ['plan'],
  )
})
test('T280 静态标定与地图相符，可请求定位和路径，保留车端拒绝原因', (t) => {
  const { nav, observer, state, command, reply, plan, start, upstream } = setup(t)
  observer.board.sample.t280Rig = { kind: 'static_floor', matches: { [map]: true } }
  nav.mapping.ws = new Channel()
  nav.mapping.state = { phase: 'idle' }
  nav.mapping.last = Date.now()
  state({
    maps: [{ ...nav.state.maps[0], calibrated: false, calibration_source: 'static_floor' }],
    located: false,
    localization: { phase: 'idle' },
  })
  assert.equal(nav.summary().calibration.match, true)
  command('loc_start')
  reply('loc_start')
  state({ located: true, localization: { phase: 'tracking', valid: true } })
  plan()
  state({ can_start: false, start_block_reason: '车端仅允许预览' })
  assert.equal(nav.block(), '车端仅允许预览')
  assert.throws(() => start(), /车端仅允许预览/)
  assert.deepEqual(
    upstream.sent.map((p) => p.op),
    ['loc_start', 'plan'],
  )
})
test('调度和车辆摘要优先显示新的定位进度，保留定位失败和路径受阻原因', (t) => {
  const { nav, client, state } = setup(t)
  state({
    message: '请保持静止，等待重力对齐和地图匹配',
    localization: { valid: true, phase: 'tracking', message: '定位可信，可选择目标点' },
  })
  assert.equal(nav.summary().note, '定位可信，可选择目标点')
  assert.equal(client.sent.at(-1).note, nav.summary().note)
  state({ phase: 'blocked', message: '当前位置受阻' })
  assert.equal(nav.summary().note, '当前位置受阻')
})
test('T280 完整标定仍需车端独立放行', (t) => {
  const { nav, state, plan, start, jobs, upstream } = setup(t)
  plan()
  state({ can_start: false, start_block_reason: '车端禁止启动' })
  assert.equal(nav.summary().calibrated, true)
  assert.match(nav.block(), /车端禁止启动/)
  assert.throws(() => start(), { status: 422 })
  assert.equal(jobs.active(serial), null)
  assert.deepEqual(
    upstream.sent.map((p) => p.op),
    ['plan'],
  )
})
for (const [name, options] of [
  ['雷达未标定', { calibrated: false }],
  ['无可用目标格', { cells: 0 }],
]) {
  test(name + '时禁止启动，不占用工单', (t) => {
    const { plan, start, upstream, jobs } = setup(t, options)
    plan()
    assert.throws(() => start(), { status: 422 })
    assert.equal(jobs.active(serial), null)
    assert.ok(!upstream.sent.some((p) => p.op === 'nav_start'))
  })
}
test('过期预览、异页、过期上下文或工位变化均不可启动', (t) => {
  const { plan, start, upstream, jobs, command, nav } = setup(t)
  plan()
  assert.throws(() => start('older'), { status: 422 })
  const request = { preview_id: 'path-A', confirm: true }
  assert.throws(() => command('nav_start', request, new Channel()), { status: 422 })
  assert.throws(() => command('nav_start', { ...request, execution_id: 'other' }), { status: 422 })
  nav.plan.at -= 61000
  assert.throws(() => start(), { status: 422 })
  plan(pickup, 'path-B')
  jobs.remove(serial, map, '取件')
  jobs.save(serial, map, { name: '取件', ...pickup, x: 2 })
  assert.throws(() => start(), { status: 422 })
  assert.ok(!upstream.sent.some((p) => p.op === 'nav_start'))
  assert.equal(jobs.active(serial), null)
})
for (const [name, interrupt] of [
  ['操作页断线', (f) => f.client.terminate()],
  ['操作页离开前台', (f) => f.command('leave')],
  ['导航服务中断', (f) => f.nav.reset('掉线')],
  ['车端路径受阻', (f) => f.terminal('blocked')],
  ['会话重启', (f) => f.state({ boot_id: 'next-boot' })],
  [
    '底盘健康状态失效',
    (f) => {
      f.observer.detail.healthy = false
      f.nav.tick()
    },
  ],
  [
    '执行心跳超时',
    (f) => {
      f.nav.run.pulse -= 500
      f.nav.tick()
    },
  ],
  [
    '到达时仍在移动',
    (f) => {
      f.observer.detail.vx = 1
      f.terminal('arrived')
    },
  ],
]) {
  test(name + '后冻结当前段，不自动重发', (t) => {
    const f = setup(t)
    f.plan()
    f.start()
    interrupt(f)
    assert.equal(f.jobs.active(serial), 1)
    assert.equal(f.jobs.get(1).state, 'review')
    assert.equal(f.order().rev, 3)
    assert.equal(f.upstream.sent.filter((p) => p.op === 'nav_start').length, 1)
    assert.throws(() => f.jobs.begin(serial, map, 1, 3), { status: 409 })
  })
}
for (const [name, interrupt] of [
  ['确认前取消', (f) => f.command('nav_cancel')],
  ['车端拒绝启动', (f) => f.reply('nav_start', '未获授权')],
  [
    '未观察到执行就收到到达',
    (f) => {
      f.reply('nav_start')
      f.terminal('arrived')
    },
  ],
]) {
  test(name + '需要复核，不能标记到达', (t) => {
    const f = setup(t)
    f.plan()
    f.command('nav_start', { preview_id: 'path-A', confirm: true })
    interrupt(f)
    assert.equal(f.jobs.get(1).state, 'review')
    assert.equal(f.order().rev, 3)
  })
}
test('只有本页递增心跳可以续期，取消后收到到达仍需复核', (t) => {
  const { plan, start, command, reply, upstream, terminal, jobs } = setup(t)
  plan()
  start()
  command('heartbeat', {}, new Channel())
  command('heartbeat')
  command('heartbeat')
  assert.equal(upstream.sent.filter((p) => p.op === 'heartbeat').length, 1)
  assert.throws(() => command('nav_cancel', {}, new Channel()), { status: 422 })
  command('nav_cancel')
  reply('nav_cancel')
  terminal('arrived')
  assert.equal(jobs.get(1).state, 'review')
})
test('局域网只读连接提交命令即断开', (t) => {
  const { nav, upstream, order } = setup(t)
  const remote = new Channel()
  nav.attach(remote, false)
  remote.emit('message', JSON.stringify({ op: 'plan', order: order() }), false)
  assert.equal(remote.readyState, 3)
  assert.deepEqual(upstream.sent, [])
})
