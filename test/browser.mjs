import { chromium } from 'playwright-core'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { webServer } from '../server/http.mjs'
import { Center } from '../server/center.mjs'
const { server, shutdown } = webServer(
  new Center({ file: ':memory:', gateways: [], discover: false }),
  'dist',
)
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
  await btn('新建工单').click()
  await p.getByLabel('起点').fill('装料区')
  await p.getByLabel('终点').fill('卸料区')
  await btn('交换工位').click()
  assert.equal(await p.getByLabel('起点').inputValue(), '卸料区')
  await btn('交换工位').click()
  await btn('确认登记').click()
  await p.waitForURL('**/#orders')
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
