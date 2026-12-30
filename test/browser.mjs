import { chromium } from 'playwright-core'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { webServer } from '../server/http.mjs'
import { Center } from '../server/center.mjs'
const center = new Center({ file: ':memory:', gateways: [], discover: false })
const { server, shutdown } = webServer(center, 'dist')
server.listen(0, '127.0.0.1')
await once(server, 'listening')
let b
const errors = []
try {
  mkdirSync('artifacts', { recursive: true })
  b = await chromium.launch({ channel: process.env.BROWSER || 'chrome' })
  const p = await b.newPage({ viewport: { width: 1280, height: 800 } })
  p.on('pageerror', (e) => errors.push(e.message))
  p.setDefaultTimeout(4000)
  const btn = (name) => p.getByRole('button', { name, exact: true })
  await p.goto('http://127.0.0.1:' + server.address().port)
  await p.getByText('中控在线').waitFor()
  assert.equal(await p.locator('.car').count(), 0)
  await btn('系统全屏').click()
  await btn('退出系统全屏').waitFor()
  await p.locator('nav a[href="#events"]').click()
  await p.waitForURL('**/#events')
  assert.equal(await p.evaluate(() => document.fullscreenElement === document.documentElement), true)
  await p.keyboard.press('Escape')
  await btn('系统全屏').waitFor()
  await p.locator('nav a[href="#fleet"]').click()
  const checkOrderEntry = async () => {
    await btn('新建工单').waitFor()
    assert.equal(await p.getByRole('button', { name: /新建工单|地图点位工单|登记第一张工单/ }).count(), 1)
    await btn('新建工单').click()
    const dialog = p.getByRole('dialog', { name: '新建地图工单' })
    await dialog.waitFor()
    assert.equal(await dialog.getByText('两点运输', { exact: true }).count(), 0)
    assert.equal(await dialog.locator('input[name=src], input[name=dst]').count(), 0)
    assert.ok(await btn('加入队列').isDisabled())
    await btn('返回').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(center.snapshot().orders.length, 0)
  }
  await checkOrderEntry()
  await p.locator('nav a[href="#orders"]').click()
  await p.locator('.queue').waitFor()
  await checkOrderEntry()
  // Historic two-stop orders remain searchable and cancellable after the editor is retired.
  center.write('/orders', {
    request_id: 'legacy-order',
    boot_id: center.boot,
    src: '装料区',
    dst: '卸料区',
    priority: 2,
  })
  await p.getByText('等待匹配车机').waitFor()
  await p.getByLabel('搜索工单').fill('找不到')
  await btn('清除筛选').click()
  await btn('详情').click()
  await btn('相关事件').click()
  await p.getByText('登记 #1 · 装料区 → 卸料区').waitFor()
  assert.equal(await p.getByLabel('搜索事件').inputValue(), '#1')
  await btn('暂停刷新').click()
  await btn('恢复刷新').click()
  await p.locator('nav a[href="#orders"]').click()
  await btn('撤销').click()
  await btn('确认撤销').click()
  await p.getByText('已撤销', { exact: true }).last().waitFor()
  await p.locator('nav a[href="#adapters"]').click()
  await btn('登记地址').click()
  await p.getByLabel('工控机内网 IPv4').fill('invalid')
  await btn('确认登记').click()
  await p.getByText('请输入工控机内网 IPv4 地址').waitFor()
  await btn('返回').click()
  await p.locator('nav a[href="#events"]').click()
  const download = p.waitForEvent('download')
  await p.getByText('导出记录').click()
  assert.equal(await (await download).failure(), null)
  if (process.env.AGV_REVIEW) {
    await p.goto('http://127.0.0.1:8210/')
    await p.locator('.car').first().waitFor()
    for (const [w, h, name] of [
      [1440, 960, 'main'],
      [390, 844, 'phone'],
      [1280, 800, 'compact'],
    ]) {
      await p.setViewportSize({ width: w, height: h })
      await p.screenshot({ path: 'artifacts/' + name + '.png', fullPage: true })
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    }
    await p.locator('.car').last().click()
    await p.screenshot({ path: 'artifacts/tracer.png', fullPage: true })
  }
  assert.deepEqual(errors, [])
  console.log('Chrome browser flow passed')
} finally {
  await b?.close()
  shutdown()
}
