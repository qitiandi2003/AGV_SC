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
const { server, shutdown } = webServer(c, 'dist')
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
  await button('新建运输工单').click()
  await page.getByLabel('起点').fill('A')
  await page.getByLabel('终点').fill('B')
  await button('确认登记').click()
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
  // Retain the local fixture. No request from this page can open a vehicle connection.
  const mapping = nav.mapping
  const mapPackets = []
  mapping.socket = () => assert.fail('network access in browser fixture')
  mapping.ws = { readyState: 1, send: (raw) => mapPackets.push(JSON.parse(raw)), terminate() {} }
  mapping.preview = async () => ({
    body: Buffer.from(nav.map.image.split(',')[1], 'base64'),
    type: 'image/png',
  })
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
    await page.goto('http://127.0.0.1:' + server.address().port + '/#mapping')
    await page.getByPlaceholder('留空时使用车端时间命名').fill('新车间')
    await button('开始建图').click()
    assert.equal((await waitPacket(mapPackets, 'start')).map_name, '新车间')
    update({ execution_id: 'new', phase: 'mapping', frames: 5 })
    await button('结束并保存地图').click()
    assert.equal((await waitPacket(mapPackets, 'stop')).execution_id, 'new')
    update({ phase: 'saved' })
    catalog()
    await page.locator('a[href="#maps"]').first().click()
    await page.locator('.entry').filter({ hasText: '新车间' }).click()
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
