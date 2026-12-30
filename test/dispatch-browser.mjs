// Isolated browser exercise. All vehicle traffic is captured in memory.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chromium } from 'playwright-core'
import { Center } from '../server/center.mjs'
import { Observer, parseCatalog, feedback } from '../server/observer.mjs'
import { webServer } from '../server/http.mjs'

const serial = 'test-t280',
  model = 'wheeltec_4ws'
const c = new Center({
  file: ':memory:',
  discover: false,
  gateways: [
    {
      navigation: true,
      host: '192.168.10.9',
      httpPort: 8090,
      sshUser: 'test',
      hostFingerprint: 'test',
      serial,
      expectedModel: model,
    },
  ],
  makeObserver: (g, fn) => {
    const o = new Observer(g, fn)
    o.start = () => {}
    return o
  },
})
const o = [...c.connections.values()][0]
const nav = o.nav
clearInterval(nav.timer)
const packets = []
nav.ws = {
  readyState: 1,
  bufferedAmount: 0,
  send(raw) {
    packets.push(JSON.parse(raw))
  },
  terminate() {},
}
o.cat = parseCatalog({
  type: 'vehicles.state',
  boot_id: 'ctrl',
  seq: 1,
  revision: 1,
  busy: false,
  connected: true,
  active: model,
  models: [{ id: model, name: '轮趣 T280', manual_path: '/api/v1/manual/' + model, live: true }],
})
o.board.sample = { serial, can: 'up', at: Date.now(), uptime: 1 }
const fb = { en_flag: 1, mv: 24509, charge_mode: 0, x: 0, y: 0, w: 0 }
const channel = {
  model_id: model,
  healthy: true,
  can_feedback: true,
  claim_ready: true,
  radio_veto: false,
  bench: false,
  read_only: false,
  simulation: false,
  owner: 0,
  feedback: fb,
}
o.detail = feedback(
  { ...channel, boot_id: 'ctrl', revision: 1, seq: 1, peer: 1, type: 'manual.state' },
  o.cat,
)
o.lastSeen = o.detailAt = Date.now()
const initial = {
  type: 'navigation.state',
  boot_id: 'nav',
  map_id: 'area',
  execution_id: 'loc',
  seq: 1,
  running: false,
  loading: false,
  planning: false,
  located: true,
  localization: { valid: true, x: 0, y: 0, yaw: 0, phase: 'tracking' },
  maps: [
    { id: 'area', model_id: model, map_name: '测试用地图', calibrated: true, reference: 'base_footprint' },
  ],
  vehicle: { ...channel, available: true },
  path: [],
  phase: 'idle',
  preview_id: '',
}
nav.receive(initial)
nav.receive({
  type: 'navigation.map',
  boot_id: 'nav',
  map: {
    id: 'area',
    width: 10,
    height: 10,
    resolution: 1,
    goal_cells: 5,
    origin_x: 0,
    origin_y: 0,
    image:
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  },
})
function state(changes = {}) {
  o.board.sample.at = o.lastSeen = o.detailAt = Date.now()
  nav.receive({ ...nav.state, ...changes, seq: nav.state.seq + 1 })
}
const timer = setInterval(() => state(), 80)
// Browser and vehicle traffic stay on loopback. Represent a second device at
// the HTTP boundary only, so Chrome still exercises cookies, reloads and WS.
const transport = (_, port) => ({ url: () => 'http://192.168.0.106:' + port + '/', stop() {} })
const { server, shutdown } = webServer(c, 'dist', {}, transport)
function secondDevice(req) {
  if (req.headers['user-agent'] !== 'AGV-isolated-tablet') return
  const port = server.address().port
  assert.equal(req.headers.host, '127.0.0.1:' + port)
  req.headers.host = '192.168.0.106:' + port
  if (req.headers.origin === 'http://127.0.0.1:' + port) req.headers.origin = 'http://' + req.headers.host
  Object.defineProperties(req.socket, {
    localAddress: { value: '192.168.0.106', configurable: true },
    remoteAddress: { value: '192.168.0.24', configurable: true },
  })
}
server.prependListener('request', secondDevice)
server.prependListener('upgrade', secondDevice)
server.listen(0, '127.0.0.1')
await once(server, 'listening')
let browser
try {
  browser = await chromium.launch({ channel: process.env.BROWSER || 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1350, height: 950 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(3500)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.goto('http://127.0.0.1:' + server.address().port + '/#dispatch')
  await page.getByText('导航服务在线').waitFor()
  await page.getByText('24.509 V').first().waitFor()
  await button('放大地图').click()
  const chartHeight = async () => (await page.locator('svg.chart').boundingBox()).height
  const initialHeight = await chartHeight()
  await button('系统全屏').click()
  await button('退出系统全屏').waitFor()
  assert.ok(await page.evaluate(() => document.fullscreenElement === document.documentElement))
  assert.ok((await chartHeight()) > initialHeight)
  const expandedChart = await page.locator('svg.chart').boundingBox()
  assert.ok(expandedChart.y + expandedChart.height <= page.viewportSize().height)
  assert.equal(await button('缩小地图').isDisabled(), false)
  await page.locator('svg.chart').click()
  await page.locator('.target').waitFor()
  await page.evaluate(() => document.exitFullscreen())
  await button('系统全屏').waitFor()
  assert.equal(await chartHeight(), initialHeight)
  assert.equal(await button('缩小地图').isDisabled(), false)
  assert.equal(await page.locator('.target').count(), 1)
  assert.equal(packets.length, 0)
  await button('适应窗口').click()
  for (const [name, x] of [
    ['A', 4],
    ['B', 6],
  ]) {
    const svg = page.locator('svg.chart')
    const box = await svg.boundingBox()
    await svg.click({ position: { x: box.width / 2 + (x - 5) * 18, y: box.height / 2 } })
    await page.getByPlaceholder('新工位名称').fill(name)
    await button('保存工位').click()
    await button(name).waitFor()
  }
  // Existing two-stop orders must still honor the original handoff and stop checks.
  c.write('/orders', {
    target: serial,
    model,
    src: 'A',
    dst: 'B',
    priority: 2,
    boot_id: c.boot,
    request_id: 'legacy-two-stop',
  })
  await button('工单调度').click()
  assert.equal(packets.length, 0)
  for (const [i, name] of ['A', 'B'].entries()) {
    await button(i ? '确认交接并规划至终点' : '请求车端规划').click()
    const ack = async (op) => {
      for (let j = 0; j < 30 && packets.at(-1)?.op !== op; j++) await new Promise((r) => setTimeout(r, 12))
      const p = packets.at(-1)
      assert.equal(p?.op, op)
      nav.receive({ type: 'navigation.reply', request_id: p.request_id, error: '' })
      return p
    }
    const { x, y, yaw } = await ack('plan')
    assert.equal(x, c.jobs.station(serial, 'area', name).x)
    state({
      goal: { x, y, yaw },
      preview_id: 'prev' + i,
      can_start: true,
      length: 2,
      path: [
        [0, 0, 0],
        [x, y, yaw],
      ],
    })
    await button('复核并启动导航').click()
    assert.equal(packets.at(-1).op, 'plan')
    await button('确认实车启动').click()
    await ack('nav_start')
    state({ running: true, phase: 'tracking', owns_navigation: true, can_start: false })
    await button('取消导航并请求停车').waitFor()
    await page.locator('nav a[href="#maps"]').click()
    await button('留在调度').click()
    assert.ok(page.url().endsWith('#dispatch'))
    await page.waitForTimeout(240)
    assert.equal(packets.at(-1).op, 'heartbeat')
    state({ running: false, phase: 'arrived', owns_navigation: false, preview_id: '' })
  }
  assert.equal(c.jobs.get(1).state, 'done')
  await page.locator('nav a[href="#orders"]').click()
  c.jobs.save(serial, 'area', { name: 'C', x: 7, y: 4, yaw: 1 })
  nav.stations = c.jobs.stations(serial, 'area')
  for (const route of [
    { map: 'other', points: nav.stations },
    { map: 'area', points: [{ ...nav.stations[0], x: 9 }] },
    { map: 'area', points: [nav.stations[0], nav.stations[0]] },
  ]) {
    assert.throws(
      () =>
        c.write('/orders', {
          route,
          target: serial,
          model,
          priority: 2,
          request_id: 'invalid-route',
          boot_id: c.boot,
        }),
      { status: 409 },
    )
    assert.equal(c.snapshot().orders.length, 1)
  }
  const createRoute = async () => {
    await button('新建工单').click()
    await button('全选工位').click()
    await button('上移 C').click()
    assert.deepEqual(
      await page
        .locator('dialog ol li > div')
        .evaluateAll((rows) => rows.map((n) => n.firstChild.textContent.trim())),
      ['A', 'C', 'B'],
    )
  }
  const count = packets.length
  await createRoute()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(
    await page
      .locator('dialog[open]')
      .evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.querySelector('.body').scrollWidth <= el.querySelector('.body').clientWidth,
      ),
  )
  await page.setViewportSize({ width: 1350, height: 950 })
  if (process.env.AGV_ORDER_GUIDE)
    await page.locator('dialog[open]').screenshot({ path: 'docs/images/10-route-order.png' })
  await button('加入队列').click()
  await button('规划调度').waitFor()
  assert.deepEqual(c.jobs.route(2).names, ['A', 'C', 'B'])
  assert.equal(packets.length, count)
  await button('新建工单').click()
  await button('A').click()
  await page.getByText(/先完成工单 #2/).waitFor()
  assert.ok(await button('加入队列').isEnabled())
  assert.ok(await button('创建并规划').isDisabled())
  await page.getByLabel('优先级').selectOption('3')
  assert.ok(await button('创建并规划').isEnabled())
  await button('返回').click()
  assert.equal(c.snapshot().orders.length, 2)
  assert.equal(packets.length, count)
  await button('规划调度').click()
  for (const [i, name] of ['A', 'C', 'B'].entries()) {
    if (i) await button('规划至下一站 · ' + name).click()
    for (let k = 0; k < 80 && packets.at(-1)?.op !== 'plan'; k++) await page.waitForTimeout(25)
    const p = packets.at(-1)
    assert.equal(p.op, 'plan')
    const station = c.jobs.station(serial, 'area', name)
    assert.deepEqual([p.x, p.y, p.yaw], [station.x, station.y, station.yaw])
    nav.receive({ type: 'navigation.reply', request_id: p.request_id, error: '' })
    state({
      goal: p,
      preview_id: 'route-' + i,
      can_start: true,
      path: [
        [0, 0, 0],
        [p.x, p.y, p.yaw],
      ],
      length: 4,
    })
    await button('复核并启动导航').click()
    assert.equal(packets.at(-1), p)
    await button('确认实车启动').click()
    for (let k = 0; k < 35 && packets.at(-1)?.op !== 'nav_start'; k++) await page.waitForTimeout(20)
    const start = packets.at(-1)
    assert.equal(start.op, 'nav_start')
    assert.equal(start.preview_id, 'route-' + i)
    nav.receive({ type: 'navigation.reply', request_id: start.request_id, error: '' })
    state({ running: true, phase: 'tracking', owns_navigation: true, can_start: false })
    await button('取消导航并请求停车').waitFor()
    state({ running: false, phase: 'arrived', owns_navigation: false, preview_id: '' })
    assert.equal(c.jobs.route(2).completed, i + 1)
  }
  assert.equal(c.jobs.get(2).state, 'done')
  await page.locator('nav a[href="#orders"]').click()
  await page.getByText(/已到 3\/3/).waitFor()
  await createRoute()
  await button('清空').click()
  assert.ok(await button('创建并规划').isDisabled())
  await button('C').click()
  await button('创建并规划').click()
  for (let k = 0; k < 80 && packets.at(-1)?.op !== 'plan'; k++) await page.waitForTimeout(25)
  const single = packets.at(-1)
  assert.equal(single.op, 'plan')
  assert.equal(single.yaw, 1)
  nav.receive({ type: 'navigation.reply', request_id: single.request_id, error: '规划中止' })
  await page.reload()
  await page.getByText('导航服务在线').waitFor()
  assert.equal(packets.at(-1), single)
  c.write('/orders/cancel', { id: 3, rev: 1, request_id: 'cancel-single', boot_id: c.boot })
  // Create a normal two-stop route in place from a station selected on the dispatch page.
  await button('A').click()
  await button('新建工单').click()
  const editor = page.getByRole('dialog', { name: '新建地图工单' })
  await editor.locator('ol li').waitFor()
  assert.match(await editor.locator('ol li').innerText(), /A/)
  await editor.getByRole('button', { name: 'B', exact: true }).click()
  await editor.locator('svg.chart.picking').click()
  assert.ok(await button('创建并规划').isDisabled())
  assert.ok(await button('加入队列').isDisabled())
  await button('取消选点').click()
  const beforePair = packets.length
  await button('创建并规划').click()
  for (let i = 0; i < 60 && packets.length === beforePair; i++) await page.waitForTimeout(25)
  assert.equal(packets.length, beforePair + 1)
  const pair = packets.at(-1)
  assert.equal(pair.op, 'plan')
  assert.equal(pair.x, c.jobs.station(serial, 'area', 'A').x)
  const pairId = c.jobs.firstRoute(serial, 'area')
  assert.deepEqual(c.jobs.route(pairId).names, ['A', 'B'])
  assert.deepEqual(
    c.jobs.route(pairId).assignments.map((a) => a.target),
    [serial, serial],
  )
  nav.receive({ type: 'navigation.reply', request_id: pair.request_id, error: '结束测试' })
  c.write('/orders/cancel', { id: pairId, rev: 1, request_id: 'cancel-pair', boot_id: c.boot })
  console.log('Chrome unified two-stop route and same-page planning passed')
  console.log('Chrome ordered multi-stop dispatch, pose checks and one-shot plan passed')
  // A second isolated gateway in the same operating area. Both may plan; only one may start.
  const second = 'test-t280-b',
    otherKey = '192.168.10.10:8091'
  c.add({ ...o.config, host: '192.168.10.10', serial: second })
  const other = c.connections.get(otherKey),
    n = other.nav
  clearInterval(n.timer)
  const out = []
  n.ws = {
    readyState: 1,
    bufferedAmount: 0,
    send(raw) {
      out.push(JSON.parse(raw))
    },
    terminate() {},
  }
  other.cat = structuredClone(o.cat)
  other.board.sample = { ...o.board.sample, serial: second }
  other.detail = structuredClone(o.detail)
  const free = { armed: false, driveReady: false, drive_ready: false, auto_owner: false, owner: 0 }
  Object.assign(o.detail, free)
  Object.assign(other.detail, free)
  const secondSample = (delta = {}) => {
    other.board.sample.at = other.lastSeen = other.detailAt = Date.now()
    n.receive({
      ...initial,
      vehicle: { ...initial.vehicle, ...free },
      owns_navigation: false,
      localization: { ...initial.localization, x: 8, y: 8 },
      ...n.state,
      ...delta,
      seq: (n.state?.seq || 0) + 1,
    })
  }
  state({ ...initial, vehicle: { ...initial.vehicle, ...free }, owns_navigation: false, goal: null })
  nav.map.body_radius = 0.5
  secondSample()
  n.receive({ type: 'navigation.map', boot_id: 'nav', map: { ...nav.map } })
  const pulse2 = setInterval(() => secondSample(), 80)
  try {
    const station = { name: 'D', x: 8, y: 5, yaw: 1 }
    c.jobs.save(second, 'area', station)
    n.stations = c.jobs.stations(second, 'area')
    const submitOrder = (target, p, priority) =>
      c.write('/orders', {
        boot_id: c.boot,
        request_id: target,
        model,
        target,
        priority,
        route: { map: 'area', points: [p] },
      }).body.order_id
    const normal = submitOrder(serial, nav.stations[0], 2)
    const urgent = submitOrder(second, station, 3)
    const behind = c.write('/orders', {
      boot_id: c.boot,
      request_id: 'behind',
      model,
      target: serial,
      priority: 2,
      route: { map: 'area', points: [nav.stations[1]] },
    }).body.order_id
    const deferred = c.snapshot().orders.find((j) => j.id === behind)
    assert.equal(deferred.candidate, null)
    assert.match(deferred.reason, /排队/)
    c.write('/orders/cancel', { id: behind, rev: 1, request_id: 'cancel-behind', boot_id: c.boot })
    await page.locator('nav a[href="#orders"]').click()
    await button('多车调度').click()
    await page.locator('.lane:visible .other-vehicle').waitFor()
    await button('聚焦车队').first().click()
    assert.equal(await button('聚焦车队').count(), 1)
    assert.equal(await page.locator('svg.chart').count(), 1)
    await button('放大地图').click()
    const camera = () =>
      page
        .locator('svg.chart image.base')
        .evaluate((image) => [image.getAttribute('width'), image.parentElement.getAttribute('transform')])
    const original = await camera()
    for (const tab of [page.locator('.lane-head').last(), page.locator('.lane-head').first()]) {
      await tab.click()
      await page.locator('.lane:visible .other-vehicle').waitFor()
      assert.equal(await page.locator('svg.chart').count(), 1)
      assert.deepEqual(await camera(), original)
    }
    await button('规划各车首单').click()
    for (let k = 0; k < 40 && (!out.length || packets.at(-1) === pair); k++) await page.waitForTimeout(30)
    for (const [gateway, p, sendState] of [
      [nav, packets.at(-1), state],
      [n, out.at(-1), secondSample],
    ]) {
      assert.equal(p?.op, 'plan')
      gateway.receive({ type: 'navigation.reply', request_id: p.request_id, error: '' })
      const loc = gateway.state.localization
      sendState({
        goal: p,
        can_start: true,
        preview_id: gateway.serial,
        path: [
          [loc.x, loc.y, 0],
          [p.x, p.y, p.yaw],
        ],
        length: 4,
      })
    }
    const low = page.locator('.lane').first(),
      high = page.locator('.lane').last()
    const reviewButton = (lane) => lane.getByRole('button', { name: '复核并启动导航' })
    await page.locator('.lane-head').first().click()
    await low
      .getByText(new RegExp('等待工单 #' + urgent))
      .first()
      .waitFor()
    assert.equal(await reviewButton(low).isDisabled(), true)
    const tryStart = () => nav.command(nav.plan.client, { ...nav.state, op: 'nav_start', confirm: true })
    assert.throws(tryStart, /优先通行/)
    await page.locator('.lane-head').last().click()
    await reviewButton(high).click()
    await button('确认实车启动').click()
    for (let k = 0; k < 35 && out.at(-1)?.op !== 'nav_start'; k++) await page.waitForTimeout(20)
    const start = out.at(-1)
    assert.equal(start.op, 'nav_start')
    assert.throws(tryStart, /正在通行/)
    n.receive({ type: 'navigation.reply', request_id: start.request_id, error: '' })
    secondSample({ running: true, phase: 'tracking', owns_navigation: true, can_start: false })
    await button('请求停车').waitFor()
    secondSample({
      running: false,
      phase: 'arrived',
      owns_navigation: false,
      preview_id: '',
      localization: { ...initial.localization, x: 8, y: 5 },
    })
    assert.throws(tryStart, /停稳/)
    await page.waitForFunction(() =>
      document
        .querySelector('.lane .controls button.btn.primary:not(:disabled)')
        ?.textContent.includes('复核'),
    )
    assert.equal(c.jobs.get(urgent).state, 'done')
    assert.equal(c.jobs.get(normal), null)
    assert.equal(packets.at(-1).op, 'plan')
    await page.locator('nav a[href="#orders"]').click()
    await page.locator('.queue').waitFor()
    c.write('/orders/cancel', { id: normal, rev: 1, request_id: 'cancel-deferred', boot_id: c.boot })
    console.log('Chrome fleet priority, parallel planning and exclusive pre-ack reservation passed')
    const beforeShared = c.snapshot().orders.length
    await page.locator('nav a[href="#dispatch"]').click()
    await page.locator('.lane:visible .other-vehicle').waitFor()
    await button('新建工单').click()
    const baseCar = page.locator('dialog select[name=target]')
    assert.equal(await baseCar.inputValue(), second)
    await baseCar.selectOption(serial)
    await editor.getByRole('button', { name: 'A', exact: true }).click()
    await page.locator('dialog svg.chart.picking').click()
    await page.getByLabel('临时点名称').fill('查验区')
    await button('添加站点').click()
    await page.getByLabel('第 2 站执行车辆').selectOption(second)
    if (process.env.AGV_ORDER_GUIDE)
      await page.locator('dialog[open]').screenshot({ path: 'docs/images/14-shared-order.png' })
    const firstPlan = packets.at(-1)
    await button('创建并规划').click()
    await page.locator('.lane:visible .other-vehicle').waitFor()
    for (let i = 0; i < 60 && packets.at(-1) === firstPlan; i++) await page.waitForTimeout(25)
    const sharedId = c.jobs.firstRoute(serial, 'area')
    const firstPacket = packets.at(-1)
    assert.notEqual(firstPacket, firstPlan)
    assert.equal(firstPacket.op, 'plan')
    assert.equal(c.snapshot().orders.length, beforeShared + 1)
    assert.deepEqual(c.jobs.route(sharedId).names, ['A', '查验区'])
    nav.receive({ type: 'navigation.reply', request_id: firstPacket.request_id, error: '' })
    state({
      goal: firstPacket,
      preview_id: 'shared1',
      can_start: true,
      path: [
        [0, 0],
        [firstPacket.x, firstPacket.y],
      ],
      length: 7,
    })
    await reviewButton(low).click()
    await button('确认实车启动').click()
    for (let i = 0; i < 30 && packets.at(-1).op !== 'nav_start'; i++) await page.waitForTimeout(20)
    assert.equal(packets.at(-1).op, 'nav_start')
    nav.receive({ type: 'navigation.reply', request_id: packets.at(-1).request_id, error: '' })
    state({ running: true, phase: 'tracking', owns_navigation: true, can_start: false })
    await button('请求停车').waitFor()
    const last = out.at(-1)
    state({ running: false, phase: 'arrived', owns_navigation: false, preview_id: '' })
    await high.getByText('前往 查验区', { exact: true }).waitFor()
    assert.equal(out.at(-1), last)
    assert.equal(c.jobs.active(serial), null)
    assert.equal(c.jobs.firstRoute(second, 'area'), sharedId)
    await button('请求车端规划').click()
    for (let i = 0; i < 45 && out.at(-1) === last; i++) await page.waitForTimeout(20)
    assert.equal(out.at(-1).op, 'plan')
    assert.equal(out.at(-1).x, c.jobs.route(sharedId).current.x)
    n.receive({ type: 'navigation.reply', request_id: out.at(-1).request_id, error: '隔离测试结束' })
    await page.locator('nav a[href="#orders"]').click()
    await page
      .locator('#order-' + sharedId)
      .getByText(/已到 1\/2/)
      .waitFor()
    c.write('/orders/cancel', { id: sharedId, rev: 3, request_id: 'cancel-shared', boot_id: c.boot })
    console.log('Chrome single-map order, temporary point and explicit cross-vehicle handoff passed')
    state({ phase: 'idle', goal: null, path: [], preview_id: '', can_start: false })
    secondSample({ phase: 'idle', goal: null, path: [], preview_id: '', can_start: false })
    await page.locator('nav a[href="#dispatch"]').click()
    await page.locator('.lane:visible .other-vehicle').waitFor()
    await page.locator('.lane-head').first().click()
    await page.locator('svg.chart.picking').click()
    const startA = packets.length,
      startB = out.length
    await button('自动选车并规划').click()
    await page.locator('.queue').waitFor()
    const waitUntil = async (fn) => {
      for (let i = 0; i < 160 && !fn(); i++) await page.waitForTimeout(25)
      assert.ok(fn(), JSON.stringify(c.snapshot().orders.find((j) => j.auto)))
    }
    await waitUntil(() => packets.length > startA && out.length > startB)
    const autoOrder = c.snapshot().orders.find((j) => j.auto)
    assert.equal(autoOrder.target, '')
    function answer(gateway, packet, update, id, length) {
      assert.equal(packet.op, 'plan')
      gateway.receive({ type: 'navigation.reply', request_id: packet.request_id, error: '' })
      const pos = gateway.state.localization
      update({
        goal: packet,
        path: [
          [pos.x, pos.y],
          [packet.x, packet.y],
        ],
        preview_id: id,
        can_start: true,
        length,
      })
    }
    answer(nav, packets.at(-1), state, 'probe-a', 11)
    assert.throws(
      () => nav.command(nav.plan.client, { ...nav.state, op: 'nav_start', confirm: true }),
      /预览已失效/,
    )
    answer(n, out.at(-1), secondSample, 'probe-b', 6)
    await waitUntil(() => out.length > startB + 1)
    assert.equal(c.jobs.route(autoOrder.id).current.assigned.target, second)
    assert.equal(packets.length, startA + 1)
    assert.equal(out.length, startB + 2)
    answer(n, out.at(-1), secondSample, 'chosen-b', 6)
    await reviewButton(high).waitFor()
    assert.ok(await reviewButton(high).isEnabled())
    assert.equal(c.jobs.get(autoOrder.id), null)
    assert.ok([...packets.slice(startA), ...out.slice(startB)].every((p) => p.op === 'plan'))
    await page.locator('nav a[href="#orders"]').click()
    const autoRow = page.locator('#order-' + autoOrder.id)
    await autoRow.getByRole('button', { name: '详情' }).click()
    await autoRow.getByText(/6.00 m · 已选/).waitFor()
    c.write('/orders/cancel', { id: autoOrder.id, rev: 2, request_id: 'cancel-auto', boot_id: c.boot })
    await button('新建工单').click()
    await page.locator('dialog select[name=target]').selectOption(serial)
    await button('中控自动选车').click()
    await button('全选工位').click()
    await button('加入队列').click()
    await waitUntil(() => c.snapshot().orders.some((j) => j.auto && !j.cancelled))
    const queued = c.snapshot().orders.find((j) => j.auto && !j.cancelled)
    assert.equal(queued.route.names.length, 3)
    c.write('/orders/cancel', {
      id: queued.id,
      rev: queued.rev,
      request_id: 'cancel-auto-multi',
      boot_id: c.boot,
    })
    console.log(
      'Chrome automatic dispatch, private survey, winning vehicle preview and whole-order mode passed',
    )
  } finally {
    clearInterval(pulse2)
    n.close()
    c.connections.delete(otherKey)
  }
  // Retain the local fixture. No request from this page can open a vehicle connection.
  const mapping = nav.mapping
  const mapPackets = []
  mapping.socket = () => assert.fail('network access in browser fixture')
  mapping.ws = { readyState: 1, send: (raw) => mapPackets.push(JSON.parse(raw)), terminate() {} }
  const cloud = Buffer.alloc(12 + 12 * (120 + 3))
  cloud.writeUInt32LE(5, 0)
  cloud.writeUInt32LE(120, 4)
  cloud.writeUInt32LE(3, 8)
  for (let i = 0; i < 123; i++) {
    const xyz = i < 120 ? [i % 12, Math.floor(i / 12), (i % 7) / 2] : [i - 117, i - 118, 0]
    xyz.forEach((n, axis) => cloud.writeFloatLE(n, 12 + i * 12 + axis * 4))
  }
  mapping.preview = async (q) =>
    q.get('kind') === 'grid'
      ? { body: Buffer.from(nav.map.image.split(',')[1], 'base64'), type: 'image/png' }
      : { body: cloud, type: 'application/octet-stream' }
  const update = (changes) =>
    mapping.receive({
      type: 'mapping.state',
      boot_id: 'mapping',
      execution_id: '',
      phase: 'idle',
      conversion: { phase: 'idle' },
      ...mapping.state,
      seq: (mapping.state?.seq || 0) + 1,
      ...changes,
    })
  const currentImage = nav.map
  const maps = [
    ...initial.maps,
    {
      ...initial.maps[0],
      id: 'new',
      map_name: '新车间',
      grid: { version: 'g1', resolution: 0.05, min_z: 0.1, max_z: 0.6 },
    },
  ]
  const catalog = () => mapping.receive({ type: 'mapping.catalog', boot_id: 'mapping', maps, seq: 1 })
  const waitPacket = async (out, op) => {
    for (let i = 0; i < 40 && out.at(-1)?.op !== op; i++) await page.waitForTimeout(20)
    const last = out.at(-1)
    assert.equal(last?.op, op)
    const isMap = out === mapPackets
    const handler = isMap ? mapping : nav
    handler.receive({
      type: isMap ? 'mapping.reply' : 'navigation.reply',
      request_id: last.request_id,
      error: '',
    })
    return last
  }
  update({})
  state({ maps, located: false, localization: { phase: 'idle' } })
  page.on('dialog', (d) => d.accept())
  const pulse = setInterval(() => update({}), 250)
  try {
    // The last focused vehicle was removed with the second fixture. Select the remaining board explicitly.
    await page.goto(
      'http://127.0.0.1:' + server.address().port + '/#mapping?vehicle=' + encodeURIComponent(serial),
    )
    await page.getByPlaceholder('留空时使用车端时间命名').fill('新车间')
    await button('开始建图').click()
    assert.equal((await waitPacket(mapPackets, 'start')).map_name, '新车间')
    update({ execution_id: 'new', phase: 'mapping', frames: 5 })
    // Live frames share the viewer with saved maps. A distant return must not
    // move the camera after the operator has started to inspect the scene.
    const liveFrame = async (id, distance) => {
      const data = Buffer.from(cloud)
      data.writeUInt32LE(id, 0)
      data.writeFloatLE(distance, 12)
      for (const client of mapping.clients) client.send(data, { binary: true })
      await page
        .locator('.mapping-cloud .legend')
        .getByText('帧 ' + id, { exact: true })
        .waitFor()
    }
    await liveFrame(5, 0)
    await button('三维').click()
    await button('放大点云').click()
    await page.locator('.mapping-cloud .ratio').filter({ hasText: '125%' }).waitFor()
    const live = page.locator('.mapping-cloud canvas.ready')
    const beforeFrame = await live.evaluate((node) => node.toDataURL())
    await liveFrame(6, 400)
    await liveFrame(7, 0)
    assert.ok(beforeFrame === (await live.evaluate((node) => node.toDataURL())), '新帧不能重置手动视角')
    await button('结束并保存地图').click()
    assert.equal((await waitPacket(mapPackets, 'stop')).execution_id, 'new')
    update({ phase: 'saved' })
    catalog()
    await page.locator('a[href="#maps"]').first().click()
    await page.locator('.entry').filter({ hasText: '新车间' }).click()
    const prior = [packets.length, mapPackets.length]
    await button('系统全屏').click()
    await button('退出系统全屏').waitFor()
    await button('点云').click()
    const canvas = page.locator('.mapping-cloud canvas.ready')
    const ratio = page.locator('.mapping-cloud .ratio')
    const paint = () =>
      canvas.evaluate(
        (c) =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(c.toDataURL()))),
          ),
      )
    await button('三维').click()
    await canvas.scrollIntoViewIfNeeded()
    await paint()
    const box = await canvas.boundingBox()
    const x = box.x + box.width * 0.63,
      y = box.y + box.height * 0.42
    await page.mouse.move(x, y)
    await page.mouse.wheel(0, -130)
    await page.waitForFunction(
      () => parseInt(document.querySelector('.mapping-cloud .ratio')?.textContent) > 100,
    )
    const zoom = await ratio.innerText()
    let image = await paint()
    for (const mode of ['旋转', '平移']) {
      await button(mode).click()
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 35, y + 20, { steps: 4 })
      await page.mouse.up()
      const next = await paint()
      assert.ok(next !== image, mode + '应改变画面')
      assert.equal(await ratio.innerText(), zoom)
      image = next
    }
    await button('俯视').click()
    assert.ok((await paint()) !== image)
    assert.equal(await ratio.innerText(), '100%')
    await button('三维').click()
    assert.ok((await paint()) === image, '三维视角应保留平移和旋转')
    assert.equal(await ratio.innerText(), zoom)
    await button('全屏预览').click()
    await button('退出全屏').waitFor()
    await page.keyboard.press('Escape')
    await button('全屏预览').waitFor()
    await button('退出系统全屏').click()
    await button('系统全屏').waitFor()
    await paint()
    assert.equal(await ratio.innerText(), zoom)
    await button('栅格').click()
    assert.deepEqual([packets.length, mapPackets.length], prior)
    await button('重新转换栅格').click()
    await button('确认转换').click()
    assert.equal((await waitPacket(mapPackets, 'convert')).base_version, 'g1')
    update({})
    await button('加载地图并自动定位').click()
    const selection = await waitPacket(packets, 'select_map')
    assert.equal(selection.id, 'new')
    state({ loading: true })
    await page.waitForTimeout(110)
    assert.equal(packets.at(-1), selection)
    state({ map_id: 'new', loading: false, localization: {} })
    await page.waitForTimeout(100)
    assert.equal(packets.at(-1), selection)
    const newGrid = { type: 'navigation.map', boot_id: 'nav', map: { ...currentImage, id: 'new' } }
    nav.receive(newGrid)
    nav.receive(newGrid)
    const auto = await waitPacket(packets, 'loc_start')
    assert.equal(auto.map_id, 'new')
    await page.waitForURL('**/#navigation')
    await page.getByRole('link', { name: '导航', exact: true }).waitFor()
    await page.waitForTimeout(110)
    assert.equal(packets.at(-1), auto)
    state({ execution_id: 'loc2', localization: { phase: 'searching' } })
    await button('手动指定初始位姿').click()
    await page.locator('svg.chart').click()
    await button('提交初始位姿').click()
    await waitPacket(packets, 'seed')
    state({ located: true, localization: { phase: 'tracking', valid: true, x: 1, y: 2, yaw: 0 } })
    await button('全局重定位').click()
    await waitPacket(packets, 'loc_stop')
    state({ located: false, localization: { phase: 'idle' } })
    await waitPacket(packets, 'loc_start')
    assert.deepEqual(
      mapPackets.map((p) => p.op),
      ['start', 'stop', 'convert'],
    )
    assert.deepEqual(
      packets.slice(-5).map((p) => p.op),
      ['select_map', 'loc_start', 'seed', 'loc_stop', 'loc_start'],
    )
    // Refreshing the page and following old bookmarks must never trigger a command.
    state({
      execution_id: 'loc3',
      located: true,
      localization: { valid: true, phase: 'tracking', x: 1, y: 2, yaw: 0 },
    })
    const before = packets.length
    await page.goto('http://127.0.0.1:' + server.address().port + '/#relocate')
    await page.reload()
    await button('全局重定位').waitFor()
    assert.equal(packets.length, before)
    await page.locator('.sections a[href="#maps"]').click()
    const selectOld = async () => {
      await page.locator('.entry').filter({ hasText: '测试用地图' }).click()
      await button('加载地图并自动定位').click()
    }
    await selectOld()
    await waitPacket(packets, 'loc_stop')
    await page.waitForTimeout(120)
    assert.equal(packets.length, before + 1)
    state({ located: false, localization: { phase: 'idle' } })
    const rejected = await waitPacket(packets, 'select_map')
    state({ loading: true })
    state({ loading: false, message: '栅格生成失败' })
    await page.locator('.alert').filter({ hasText: '栅格生成失败' }).waitFor()
    assert.equal(packets.at(-1), rejected)
    await selectOld()
    for (let i = 0; i < 35 && packets.at(-1) === rejected; i++) await page.waitForTimeout(25)
    const cancelled = await waitPacket(packets, 'select_map')
    assert.notEqual(cancelled, rejected)
    state({ loading: true })
    await page.locator('.sections a[href="#navigation"]').click()
    await page.locator('.alert').filter({ hasText: '已取消后续操作' }).waitFor()
    state({ map_id: 'area', loading: false, localization: {} })
    nav.receive({ type: 'navigation.map', boot_id: 'nav', map: currentImage })
    await page.waitForTimeout(150)
    assert.equal(packets.at(-1), cancelled)
    await page.locator('.sections a[href="#maps"]').click()
    await page.locator('.entry').filter({ hasText: '测试用地图' }).click()
    await button('使用当前地图定位').click()
    const current = await waitPacket(packets, 'loc_start')
    assert.equal(current.map_id, 'area')
    assert.deepEqual(
      packets.slice(before).map((p) => p.op),
      ['loc_stop', 'select_map', 'select_map', 'loc_start'],
    )
    state({
      execution_id: 'loc4',
      located: true,
      localization: { valid: true, phase: 'tracking', x: 1, y: 2, yaw: 0 },
    })
    await page.waitForURL('**/#navigation')
    await page.locator('svg.chart.picking').waitFor()
    await page.locator('svg.chart').click()
    await button('带入目标并前往调度').click()
    await page.waitForURL('**/#dispatch')
    await page.waitForFunction(() =>
      [...document.querySelectorAll('button')].some(
        (b) => b.textContent.includes('请求车端规划') && !b.disabled,
      ),
    )
    assert.equal(packets.at(-1), current, 'transferring a goal is a draft only')
    state({ execution_id: 'different-session' })
    await page.getByText('未选点', { exact: true }).waitFor()
    assert.equal(await button('请求车端规划').isDisabled(), true)
    assert.equal(packets.at(-1), current)

    // A static floor fit is valid for localization and planning, not motion.
    const staticMap = { ...initial.maps[0], calibrated: false, calibration_source: 'static_floor' }
    o.board.sample.t280Rig = { kind: 'static_floor', matches: { area: true, new: false } }
    const entries = [staticMap, maps[1]]
    mapping.receive({ type: 'mapping.catalog', boot_id: 'mapping', maps: entries, seq: 2 })
    state({ maps: entries })
    await page.locator('.controls').waitFor()
    await page.locator('svg.chart').click()
    await button('请求车端规划').click()
    const goal = await waitPacket(packets, 'plan')
    state({
      preview_id: 'static-plan',
      goal,
      path: [
        [1, 2, 0],
        [goal.x, goal.y, goal.yaw],
      ],
      length: 1.6,
      can_start: false,
      start_block_reason: 'T280 前雷达外参尚未全部核实，仅可定位与规划',
      message: '路径已规划，请复核后点击一键导航',
    })
    await page.getByText('路径预览', { exact: true }).waitFor()
    assert.equal(await page.locator('.rig').count(), 0)
    assert.equal(await button('复核并启动导航').count(), 0)
    assert.equal(await page.getByText(/点击一键导航/).count(), 0)
    await page.locator('nav a[href="#maps"]').click()
    await page.getByText('地图类型', { exact: true }).waitFor()
    assert.equal(await page.locator('.rig').count(), 0)
    await page.locator('.entry').filter({ hasText: '新车间' }).click()
    await page
      .locator('.notices')
      .getByText(/请选择匹配的地图/)
      .waitFor()
    assert.equal(await button('加载地图并自动定位').isDisabled(), true)
    assert.equal(packets.at(-1), goal)
    console.log('Chrome T280 static calibration, plan-only dispatch and rig mismatch passed')
    const tablet = await browser.newPage({
      userAgent: 'AGV-isolated-tablet',
      viewport: { width: 390, height: 850 },
      hasTouch: true,
      isMobile: true,
    })
    tablet.on('pageerror', (e) => errors.push(e.message))
    tablet.setDefaultTimeout(5500)
    const press = (name) => tablet.getByRole('button', { name, exact: true })
    await tablet.addInitScript(() => Object.defineProperty(document, 'fullscreenEnabled', { value: false }))
    await tablet.goto('http://127.0.0.1:' + server.address().port + '/#navigation')
    await press('获取操作权限').waitFor()
    await press('系统全屏').tap()
    await press('退出系统全屏').waitFor()
    const chart = tablet.locator('svg.chart.picking')
    await chart.tap()
    assert.equal(await tablet.locator('.rig').count(), 0)
    await tablet.locator('.target').waitFor()
    await tablet.keyboard.press('Escape')
    await press('系统全屏').waitFor()
    assert.equal(await tablet.locator('.target').count(), 1)
    assert.equal(await press('请求车端规划').count(), 0)
    assert.equal(packets.at(-1), goal)
    await button('局域网授权').click()
    await button('生成授权码').click()
    const code = await page.locator('output.digits').innerText()
    await press('获取操作权限').click()
    await tablet.locator('#access-code').fill(code)
    await press('确认授权并刷新页面').click()
    await press('已授权 · 管理').waitFor()
    await press('平移模式').click()
    assert.equal(await chart.count(), 0)
    await press('选择目标点').click()
    await chart.tap()
    await tablet.locator('.selection-readout').filter({ hasText: '未规划' }).waitFor()
    assert.equal(packets.at(-1), goal)
    await press('请求车端规划').click()
    for (let i = 0; i < 30 && packets.at(-1) === goal; i++) await page.waitForTimeout(25)
    const requested = await waitPacket(packets, 'plan')
    assert.notEqual(requested, goal)
    state({
      goal: requested,
      preview_id: 'lan-plan',
      path: [
        [1, 2, 0],
        [requested.x, requested.y, requested.yaw],
      ],
      length: 5,
    })
    await tablet.locator('g.planned path').first().waitFor()
    await press('查看路线').click()
    await tablet.locator('g.current-vehicle').waitFor()
    await chart.tap({ position: { x: 150, y: 150 } })
    await tablet.locator('.selection-readout').filter({ hasText: '未规划' }).waitFor()
    assert.equal(await tablet.locator('g.planned').count(), 0)
    assert.equal(await tablet.locator('.access').count(), 1)
    await button('刷新列表').click()
    await button('撤销').click()
    await button('确认撤销').click()
    await press('获取操作权限').waitFor({ timeout: 8500 })
    assert.equal(packets.at(-1), requested)
    await tablet.close()
    console.log('Chrome LAN access, touch goal, planning, route indicators and revocation passed')
    console.log(
      'Chrome mapping, guarded map switch, automatic localization and goal handoff passed in isolation',
    )
  } finally {
    clearInterval(pulse)
  }
  assert.deepEqual(errors, [])
  console.log('Chrome T280 dispatch passed on isolated channels')
} finally {
  clearInterval(timer)
  await browser?.close()
  shutdown()
}
