import test from 'node:test'
import assert from 'node:assert/strict'
import {
  axes,
  project,
  orbit,
  pan,
  zoomAt,
  wheelFactor,
  pick,
  rebaseDepth,
  focusBounds,
  fitCamera,
  resizeCamera,
} from '../ui/cloud-view.mjs'

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} should equal ${expected}`)
}
function vector(actual, expected) {
  assert.equal(actual.length, expected.length)
  actual.forEach((value, i) => near(value, expected[i]))
}
function camera() {
  return { target: [-6, 2, 3], azimuth: -0.65, pitch: 0.86, base: 28, scale: 42 }
}
test('旋转及平移后进出横竖屏，实际比例和世界中心均可复原', () => {
  const c = fitCamera({ focus: { min: [-15, -8, -2], max: [15, 20, 3] } }, true, 915, 267)
  zoomAt(c, 1.5, 90, -48)
  orbit(c, 64, -18, 915, 267)
  pan(c, 41, 53)
  const before = project(c, [2, -5, 8]),
    scale = c.scale,
    center = c.target.slice()
  for (const [w, h] of [
    [1440, 820],
    [360, 680],
    [915, 267],
  ])
    resizeCamera(c, w, h)
  near(c.scale, scale)
  vector(c.target, center)
  vector(project(c, [2, -5, 8]), before)
})
const examples = [
  [-2, 4, 0],
  [10, -1, 3],
  [-6, 2, 3],
  [0, 0, 0],
  [-5, 3, 6],
]

test('倾斜视角以非中心光标缩放，锚点不移动，反向缩放恢复原镜头', () => {
  const c = camera()
  const anchor = examples[0]
  const [x, y] = project(c, anchor)
  assert.ok(Math.abs(x) > 20 && Math.abs(y) > 20)
  const before = examples.map((p) => project(c, p))
  assert.ok(zoomAt(c, 1.75, x, y))
  vector(project(c, anchor), [x, y])
  for (const [i, p] of examples.entries()) {
    const [u, v] = before[i]
    vector(project(c, p), [x + (u - x) * 1.75, y + (v - y) * 1.75])
  }
  assert.ok(zoomAt(c, 1 / 1.75, x, y))
  vector(c.target, camera().target)
  near(c.scale, camera().scale)
  examples.forEach((p, i) => vector(project(c, p), before[i]))
})
test('无效倍率不改变相机，放大和缩小极限仍围绕同一锚点', () => {
  const c = camera()
  for (const factor of [0, -1, NaN, Infinity]) assert.equal(zoomAt(c, factor, 10, 30), false)
  assert.deepEqual(c, camera())
  const p = examples[1],
    anchor = project(c, p)
  zoomAt(c, 1e6, ...anchor)
  vector(project(c, p), anchor)
  const high = c.scale
  assert.ok(high > camera().scale)
  assert.equal(zoomAt(c, 2, ...anchor), false)
  zoomAt(c, 1e-8, ...anchor)
  assert.ok(c.scale > 0 && c.scale < camera().scale)
  assert.equal(zoomAt(c, 0.5, ...anchor), false)
  vector(project(c, p), anchor)
})
test('旋转围绕当前画面中心，近表面随手势移动且始终保持倍率', () => {
  const c = camera()
  pan(c, 71, -16)
  const pivot = c.target.slice(),
    scale = c.scale
  const nearPoint = axes(c).front.map((d, i) => pivot[i] + d * 5)
  vector(project(c, nearPoint), [0, 0])
  orbit(c, 10, 8, 720, 480)
  const [x, y] = project(c, nearPoint)
  assert.ok(x > 0 && y > 0)
  for (const [dx, dy] of [
    [-12, 70],
    [45, -11],
    [4000, -7000],
    [-4300, 7500],
  ]) {
    orbit(c, dx, dy, 720, 480)
    vector(c.target, pivot)
    vector(project(c, pivot), [0, 0])
    near(c.scale, scale)
    assert.ok(c.pitch > 0 && c.pitch <= Math.PI / 2)
  }
})
test('俯视与倾斜视角拖动的方向和像素距离一致，不受倍率影响', () => {
  for (const tilted of [false, true]) {
    const c = tilted ? camera() : { ...camera(), pitch: 0, azimuth: 0 }
    for (const factor of [1, 3, 0.1]) {
      zoomAt(c, factor)
      const before = examples.map((p) => project(c, p))
      const [dx, dy] = [-137.25, 52.5]
      pan(c, dx, dy)
      examples.forEach((p, i) => vector(project(c, p), [before[i][0] + dx, before[i][1] + dy]))
      pan(c, -dx, -dy)
      vector(c.target, camera().target)
    }
  }
})
test('深度重定位移动旋转中心，不改变任何点的屏幕投影', () => {
  const c = camera(),
    p = examples[4]
  const before = examples.map((v) => project(c, v))
  rebaseDepth(c, null)
  assert.deepEqual(c, camera())
  rebaseDepth(c, p)
  assert.notDeepEqual(c.target, camera().target)
  const { front } = axes(c)
  near(
    front.reduce((sum, d, i) => sum + d * (c.target[i] - p[i]), 0),
    0,
  )
  examples.forEach((v, i) => vector(project(c, v), before[i]))
})
test('光标拾取优先最近屏幕点，重叠时选择近表面，超出半径返回空值', () => {
  const c = { ...camera(), pitch: 0, azimuth: 0, target: [0, 0, 0] }
  const data = { xyz: new Float32Array([1, 1, 2, 1, 1, 5, 2, 1, 9]) }
  assert.deepEqual(pick(c, data, 42, -42), [1, 1, 5])
  assert.deepEqual(pick(c, data, 80, -45, 60), [2, 1, 9])
  assert.equal(pick(c, data, 10, -42, 20), null)
})
test('聚焦忽略离群回波但完整保留轨迹，全图视角仍覆盖全部原始边界', () => {
  const path = [
    [-20, 7, 5],
    [24, -11, -3],
  ]
  const points = [
    [1000, 1000, 100],
    [-1000, -1000, -100],
  ]
  for (let i = 0; i < 10000; i++) points.push([i % 7, i % 5, i % 3])
  const xyz = new Float32Array([...points, ...path].flat())
  const min = [-1000, -1000, -100],
    max = [1000, 1000, 100]
  const focus = focusBounds(xyz, points.length, min, max)
  assert.deepEqual(focus, { min: [-20, -11, -3], max: [24, 7, 5] })
  assert.deepEqual(min, [-1000, -1000, -100])
  assert.deepEqual(max, [1000, 1000, 100])
  assert.deepEqual(Array.from(xyz.slice(0, 6)), [...max, ...min])
  const data = { min, max, focus }
  for (const tilted of [false, true]) {
    for (const [width, height] of [
      [900, 500],
      [340, 520],
    ]) {
      const normal = fitCamera(data, tilted, width, height)
      const full = fitCamera(data, tilted, width, height, true)
      assert.ok(normal.scale > full.scale)
      vector(project(full, [0, 0, 0]), [0, 0])
      for (const p of path) {
        const [x, y] = project(normal, p)
        assert.ok(Math.abs(x) < width / 2 && Math.abs(y) < height / 2)
      }
      for (const x of [min[0], max[0]])
        for (const y of [min[1], max[1]])
          for (const z of [min[2], max[2]]) {
            const [u, v] = project(full, [x, y, z])
            assert.ok(Math.abs(u) < width / 2 && Math.abs(v) < height / 2)
          }
    }
  }
})
test('稀疏小点云不裁剪，单点和极小画布的缩放仍然有限', () => {
  const p = [1, 2, 3]
  const focus = focusBounds(new Float32Array(p), 1, p, p)
  assert.deepEqual(focus, { min: p, max: p })
  assert.notEqual(focus.min, p)
  const c = fitCamera({ min: p, max: p, focus }, true, 1, 1)
  assert.ok(Number.isFinite(c.scale) && c.scale > 0)
  vector(project(c, p), [0, 0])
})
test('滚轮按像素细调，行和页单位等价，正反互逆且极大滚动限幅', () => {
  const wheel = (delta, mode = 0) => wheelFactor(delta, mode, 800)
  assert.equal(wheel(0), 1)
  assert.ok(wheel(-0.25) > 1 && wheel(-0.25) < wheel(-1) && wheel(-1) < 1.01)
  assert.ok(wheel(0.5) < 1 && wheel(1) > 0.99)
  near(wheel(1, 1), wheel(16))
  near(wheel(-0.1, 2), wheel(-80))
  near(wheel(-10) * wheel(-10), wheel(-20))
  near(wheel(120) * wheel(-120), 1)
  near(wheel(20000), wheel(200))
  near(wheel(-20000), wheel(-200))
})
