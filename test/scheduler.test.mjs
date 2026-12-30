import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Center } from '../server/center.mjs'
import { Navigation } from '../server/navigation.mjs'
import { T280, TRACER } from '../server/chassis.mjs'
import { routeLength } from '../server/scheduler.mjs'

function fleet(t) {
  const center = new Center({ file: ':memory:', gateways: [], discover: false })
  const scheduler = center.scheduler
  clearInterval(scheduler.timer)
  t.after(() => center.close())
  function vehicle(serial, model, x) {
    const config = { serial, expectedModel: model, host: serial }
    const observer = {
      config,
      cat: { busy: false },
      detail: { owner: 0, armed: false, driveReady: false, claimReady: true },
      stop() {},
      view() {
        return {
          online: true,
          id: serial,
          status: 'online',
          key: serial,
          host: serial,
          catalog: { model: { id: model }, busy: false },
        }
      },
    }
    center.connections.set(serial, observer)
    const n = (observer.nav = new Navigation(observer, center))
    clearInterval(n.timer)
    n.trusted = () => true
    n.stopped = () => true
    n.feedbackOK = () => true
    n.calibration = () => null
    n.packets = []
    n.ws = {
      readyState: 1,
      terminate() {},
      send(bytes) {
        n.packets.push(JSON.parse(bytes))
      },
    }
    const id = 'map-' + serial
    n.receive({
      type: 'navigation.state',
      boot_id: 'test',
      execution_id: 'loc',
      map_id: id,
      seq: 1,
      running: false,
      owns_navigation: false,
      located: true,
      phase: 'idle',
      planning: false,
      loading: false,
      vehicle: { owner: 0, armed: false, drive_ready: false, auto_owner: false, claim_ready: true },
      localization: { valid: true, x, y: 1, yaw: 0 },
      path: [],
      maps: [{ id, model_id: model, calibrated: true, reference: 'base_footprint' }],
    })
    n.receive({
      type: 'navigation.map',
      boot_id: 'test',
      map: {
        id,
        image: 'data:image/png;base64,AA==',
        width: 100,
        height: 100,
        origin_x: 0,
        origin_y: 0,
        resolution: 0.1,
        body_radius: 0.4,
        goal_cells: 4,
      },
    })
    n.restSince = Date.now() - 2000
    n.answer = (length, path, error = '') => {
      const p = n.packets.at(-1)
      assert.equal(p.op, 'plan')
      n.receive({ type: 'navigation.reply', request_id: p.request_id, error })
      if (!error)
        n.receive({
          ...n.state,
          seq: n.state.seq + 1,
          preview_id: p.request_id,
          goal: p,
          path: path || [
            [x, 1],
            [p.x, p.y],
          ],
          can_start: true,
          length,
        })
    }
    return n
  }
  const a = vehicle('A', T280, 1),
    b = vehicle('B', TRACER, 7)
  const points = [
    { name: '取货', temporary: true, x: 2, y: 2, yaw: 0 },
    { name: '送达', temporary: true, x: 5, y: 6, yaw: 0.4 },
  ]
  let i = 0
  const write = (path, data) =>
    center.write('/orders' + path, { request_id: 'order-' + ++i, boot_id: center.boot, ...data })
  const submit = (priority = 2) =>
    write('', { target: 'A', model: T280, priority, route: { auto: true, map: a.map.id, points } }).body
      .order_id
  const order = (id) => center.snapshot().orders.find((j) => j.id === id)
  const tick = () => {
    scheduler.next = 0
    scheduler.tick()
  }
  return { a, b, points, submit, tick, order, write, center }
}
test('按首站可行路线而非直线距离选车，多站同车并保留原地图来源', (t) => {
  const { a, b, submit, tick, order, center } = fleet(t)
  const id = submit()
  tick()
  a.answer(12, [
    [1, 1],
    [1, 7],
    [2, 7],
    [2, 2],
  ])
  b.answer(5.2)
  tick()
  const j = order(id)
  assert.equal(j.target, 'B')
  assert.equal(j.model, TRACER)
  assert.deepEqual(
    j.route.assignments.map((c) => c.target),
    ['B', 'B'],
  )
  assert.equal(j.route.current.source, 'A')
  assert.equal(j.route.map, b.map.id)
  assert.equal(j.rev, 2)
  assert.equal(center.jobs.get(id), null)
  assert.equal(a.plan, null)
  assert.equal(b.plan, null)
  assert.equal(a.packets.length + b.packets.length, 2)
  assert.throws(() => center.jobs.target('A', a.map.id, id, 2, T280))
  assert.equal(center.jobs.target('B', b.map.id, id, 2, TRACER).name, '取货')
})
test('短路线穿过另一辆车停车范围时排除该车', (t) => {
  const { a, b, submit, tick, order } = fleet(t)
  const id = submit()
  tick()
  a.answer(17)
  b.answer(8, [
    [7, 1],
    [1, 1],
    [2, 2],
  ])
  tick()
  assert.equal(order(id).target, 'A')
  assert.match(order(id).auto.candidates[1].reason, /停车范围/)
})
test('自动选车优先处理紧急工单，撤销时丢弃迟到回执', (t) => {
  const { a, b, submit, tick, order, write } = fleet(t)
  const low = submit(1),
    urgent = submit(3)
  tick()
  assert.equal(order(urgent).auto.phase, 'checking')
  assert.equal(order(low).auto.phase, 'waiting')
  write('/cancel', { id: urgent, rev: 1 })
  a.answer(3)
  b.answer(6)
  tick()
  assert.equal(order(urgent).target, '')
  assert.ok(order(urgent).cancelled)
  assert.equal(order(low).auto.phase, 'checking')
  assert.equal(a.packets.length, 2)
})
test('全部不可达进入复核，重新选车检查版本、执行记录和地图', (t) => {
  const { a, b, submit, tick, order, write, center } = fleet(t)
  const id = submit()
  tick()
  a.answer(0, null, '受阻')
  b.answer(0, null, '超出可行区域')
  tick()
  assert.equal(order(id).auto.phase, 'review')
  tick()
  assert.equal(a.packets.length, 1)
  assert.throws(() => write('/retry', { id, rev: 2 }))
  write('/retry', { id, rev: 1 })
  tick()
  a.answer(2)
  b.answer(6)
  tick()
  assert.equal(order(id).target, 'A')
  center.jobs.begin('A', a.map.id, id, 3)
  assert.throws(() => write('/retry', { id, rev: 4 }))
})
test('车辆正在通行时不请求选车规划，恢复停稳后排队任务重新比较，不覆盖人工预览', (t) => {
  const { a, b, submit, tick, order } = fleet(t)
  const id = submit()
  b.state.running = true
  tick()
  assert.equal(order(id).auto.phase, 'waiting')
  assert.equal(a.packets.length + b.packets.length, 0)
  b.state.running = false
  a.state.can_start = true
  a.state.preview_id = 'manual'
  tick()
  assert.equal(a.packets.length, 0)
  b.answer(6)
  tick()
  assert.equal(order(id).target, 'B')
})
test('比较期间来源地图切换使所有候选结果失效', (t) => {
  const { a, b, submit, tick, order } = fleet(t)
  const id = submit()
  tick()
  a.answer(2)
  b.answer(6)
  a.map.id = 'other'
  tick()
  assert.equal(order(id).target, '')
  assert.equal(order(id).auto.phase, 'review')
})
test('路线缺失和异常值不能作为零距离胜出，缺少总长时按折线累计', () => {
  const path = [
    [0, 0],
    [3, 4],
    [6, 8],
  ]
  assert.equal(routeLength({ path }), 10)
  for (const s of [
    { path: [] },
    { path, length: -1 },
    { path, length: NaN },
    {
      path: [
        [0, 0],
        [0, Infinity],
      ],
    },
  ])
    assert.ok(Number.isNaN(routeLength(s)))
})
