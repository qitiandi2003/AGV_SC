import { test } from 'node:test'
import assert from 'node:assert/strict'
import { areaBlock, nearby, pathBlock, trafficBlock } from '../server/traffic.mjs'

function pair() {
  const center = { connections: new Map() }
  function car(serial, id) {
    const o = {
      config: { host: serial },
      cat: { busy: false },
      detail: { owner: 0, armed: false, driveReady: false },
    }
    const n = (o.nav = {
      o,
      center,
      serial,
      ws: { readyState: 1 },
      seen: 10000,
      restSince: 8000,
      stopped: () => true,
      state: {
        running: false,
        owns_navigation: false,
        located: true,
        localization: { x: 0, y: id === 1 ? 0 : 4, yaw: 0, valid: true },
        vehicle: { owner: 0, armed: false, drive_ready: false, auto_owner: false },
        path: [
          [0, id === 1 ? 0 : 4],
          [10, id === 1 ? 0 : 4],
        ],
        goal: { x: 10, y: id === 1 ? 0 : 4 },
        can_start: true,
        preview_id: 'p',
      },
      plan: { ack: true, at: 9700, preview: 'p', order: { id, rev: 1 }, controller: 'ctrl' },
      mapping: { busy: false },
      controllerSession: () => 'ctrl',
      localBlock: () => '',
      jobs: { rank: () => ({ priority: 2 }), route: () => null },
      map: {
        width: 120,
        height: 120,
        origin_x: 0,
        origin_y: 0,
        resolution: 0.1,
        body_radius: 0.4,
        padded_footprint: [[0.3, 0.4]],
      },
    })
    center.connections.set(serial, o)
    return n
  }
  return [car('T280', 1), car('TRACER', 2)]
}
test('折线段中部擦碰、端点占用和地图不匹配均不能放行', () => {
  const [a, b] = pair()
  assert.equal(pathBlock(a, 10000), '')
  b.state.localization.x = 5
  b.state.localization.y = 1
  assert.match(pathBlock(a, 10000), /停车范围/)
  b.state.localization.x = 10
  b.state.localization.y = 0
  assert.match(pathBlock(a, 10000), /停车范围/)
  b.map.origin_y += 0.1
  assert.match(pathBlock(a, 10000), /无法核对/)
  assert.equal(nearby(a, 10000)[0].position, null)
})
test('车辆离线、状态超时、控制占用、移动、停车观察期均禁止另一台发车', () => {
  for (const change of [
    (n) => (n.state = null),
    (n) => (n.seen = 9000),
    (n) => (n.o.detail.armed = true),
    (n) => (n.state.vehicle.auto_owner = true),
    (n) => (n.stopped = () => false),
    (n) => (n.run = {}),
    (n) => (n.state.running = true),
    (n) => (n.restSince = 9900),
  ]) {
    const [a, b] = pair()
    change(b)
    assert.ok(areaBlock(a, 10000))
    assert.ok(trafficBlock(a, 10000))
  }
})
test('同优先级按工单编号放行，超时预览不占用通道，车辆位置过期不显示', () => {
  const [a, b] = pair()
  assert.equal(trafficBlock(a, 10000), '')
  assert.match(trafficBlock(b, 10000), /#1/)
  a.plan.at = -51000
  assert.match(trafficBlock(a, 10000), /过期/)
  assert.equal(trafficBlock(b, 10000), '')
  assert.equal(nearby(a, 10000)[0].position.y, 4)
  assert.equal(nearby(a, 10500)[0].position, null)
  b.state.path = [
    [1, 2],
    [NaN, 3],
  ]
  assert.match(pathBlock(b, 10000), /有效定位/)
})
test('启动后持续检查其他车辆，停车位置进入路线或掉线即触发互锁', () => {
  const [a, b] = pair()
  a.run = { ack: true }
  a.state.running = true
  assert.equal(areaBlock(a, 10000), '')
  b.state.localization = { valid: true, x: 6, y: 0, yaw: 0 }
  assert.match(areaBlock(a, 10000), /停车范围/)
  b.state.located = false
  assert.match(areaBlock(a, 10000), /无法核对/)
  b.ws.readyState = 3
  assert.match(areaBlock(a, 10000), /离线/)
})
