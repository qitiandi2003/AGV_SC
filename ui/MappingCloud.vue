<script setup>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import {
  Box,
  Layers,
  Minus,
  Plus,
  ScanLine,
  Orbit,
  Hand,
  Expand,
  Shrink,
  Focus,
  Scan,
  RotateCw,
  Crosshair,
} from '@lucide/vue'
import {
  fitCamera,
  resizeCamera,
  focusBounds,
  pan,
  orbit,
  project,
  pick,
  rebaseDepth,
  zoomAt,
  wheelFactor,
} from './cloud-view.mjs'

const props = defineProps({ frame: ArrayBuffer, state: Object, caption: String })
const offscreen = ref(false)
const canvas = ref(null)
const sample = shallowRef(null)
const invalid = ref(false)
const tilted = ref(false)
const showPath = ref(true)
const count = new Intl.NumberFormat('zh-CN')
const colors = [
  '#497bef',
  '#438eff',
  '#39aaff',
  '#32c5fa',
  '#30dcf2',
  '#2fe2cc',
  '#63e6ab',
  '#98eb8f',
  '#c4ed7d',
  '#e5ed7b',
  '#ffdb82',
]
const blank = computed(() => {
  if (invalid.value)
    return props.state?.phase === 'saved' ? '点云文件无效，请重新读取' : '点云帧无效，等待下一帧'
  if (props.state?.phase === 'aligning') return '传感器对齐中'
  if (props.state?.phase === 'idle') return '建图开始后显示点云和轨迹'
  if (props.state?.phase === 'failed') return '建图中断，暂无预览'
  if (props.state?.phase === 'saved') return '地图已保存，可在地图资产中查看'
  return '等待车端点云'
})

// /mapping/cloud sends independent little-endian frames, never incremental deltas.
function decode(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 12) return null
  const view = new DataView(buffer)
  const index = view.getUint32(0, true),
    points = view.getUint32(4, true),
    path = view.getUint32(8, true)
  const total = points + path
  if (!index || index > 0x7fffffff || points > 40000 || path > 2500 || buffer.byteLength !== 12 + total * 12)
    return null
  const xyz = new Float32Array(total * 3)
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < xyz.length; i++) {
    const value = view.getFloat32(12 + i * 4, true)
    if (!Number.isFinite(value)) return null
    xyz[i] = value
    const axis = i % 3
    min[axis] = Math.min(min[axis], value)
    max[axis] = Math.max(max[axis], value)
  }
  // Bin once per sample. Changing the camera does not re-parse or sort 40,000 points.
  const focus = focusBounds(xyz, points, min, max)
  const bins = colors.map(() => [])
  const dz = focus.max[2] - focus.min[2]
  for (let i = 0; i < points * 3; i += 3) {
    const t = dz ? (xyz[i + 2] - focus.min[2]) / dz : 0.35
    bins[Math.round(Math.max(0, Math.min(1, t)) * (colors.length - 1))].push(i)
  }
  return { index, points, path, xyz, bins, min, max, focus }
}

let job,
  resize,
  lastFrame = 0,
  needsDecode = false
const cameras = new Map()
const viewer = ref(null),
  expanded = ref(false),
  tool = ref('orbit'),
  percent = ref(100),
  gesture = ref('')
const pivot = ref(false)
let pivotTimer,
  tap,
  moved,
  pinching,
  width = 0,
  height = 0
const pointers = new Map()
const at = () => cameras.get(tilted.value)
const editing = () => sample.value && at()
function queue() {
  if (!job && canvas.value) job = requestAnimationFrame(draw)
}
function clearGesture() {
  const node = canvas.value
  for (const id of pointers.keys()) if (node?.hasPointerCapture(id)) node.releasePointerCapture(id)
  pointers.clear()
  gesture.value = ''
  tap = null
  queue()
}
function pulse() {
  clearTimeout(pivotTimer)
  pivot.value = true
  pivotTimer = setTimeout(() => (pivot.value = false), 700)
}
function reset(all = false) {
  clearGesture()
  cameras.delete(tilted.value)
  if (sample.value && width && height) prepare(width, height, all)
  queue()
}
function rotateStep() {
  if (!editing()) return
  at().azimuth -= Math.PI / 12
  at().framing = false
  queue()
}
function changeView(value) {
  if (tilted.value === value) return
  clearGesture()
  tilted.value = value
  tool.value = 'orbit'
  queue()
}
function prepare(w, h, all = false) {
  const data = sample.value
  if (!data) return
  let cam = at()
  if (!cam) {
    cam = fitCamera(data, tilted.value, w, h, all)
    cam.framing = true
    cam.width = w
    cam.height = h
    cameras.set(tilted.value, cam)
  } else if (cam.width !== w || cam.height !== h) {
    resizeCamera(cam, w, h)
    cam.width = w
    cam.height = h
  }
  // A live sample can expand the automatic view, but cannot take control
  // back from a user, shrink the world between frames or re-centre on noise.
  if (cam.framing && cam.index !== data.index && cam.index != null) {
    const fit = fitCamera(data, tilted.value, w, h, cam.all)
    const [x, y] = project(cam, fit.target)
    if (fit.scale < cam.base * 0.9 || Math.abs(x) > w * 0.12 || Math.abs(y) > h * 0.12) {
      const margin = fit.scale / Math.min(cam.scale, fit.scale) / 0.94
      cam.spanX = fit.spanX * margin
      cam.spanY = fit.spanY * margin
      resizeCamera(cam, w, h)
      cam.target = fit.target
    }
  }
  cam.index = data.index
  percent.value = Math.round((100 * cam.scale) / cam.base)
}
function decodeNext() {
  needsDecode = false
  const current = decode(props.frame)
  if (current && props.state?.phase !== 'saved' && current.index <= lastFrame) return
  invalid.value = !current
  if (current) lastFrame = current.index
  sample.value = current && (current.points || current.path) ? current : null
}
watch(
  [() => props.frame, () => props.state?.boot_id, () => props.state?.execution_id],
  ([frame, boot, id], [old, oldBoot, oldId]) => {
    const changed = boot !== oldBoot || id !== oldId
    if (changed || !frame) {
      clearGesture()
      if (changed) cameras.clear()
      lastFrame = 0
      sample.value = null
      invalid.value = false
    }
    needsDecode = !!frame && !(changed && frame === old)
    queue()
  },
  { immediate: true },
)
watch(showPath, queue)
onMounted(() => {
  resize = new ResizeObserver(queue)
  resize.observe(canvas.value)
  window.addEventListener('blur', clearGesture)
  queue()
})
onBeforeUnmount(() => {
  clearGesture()
  window.removeEventListener('blur', clearGesture)
  clearTimeout(pivotTimer)
  resize?.disconnect()
  if (job) cancelAnimationFrame(job)
})
function expand() {
  clearGesture()
  const panel = viewer.value
  panel.close()
  expanded.value = !expanded.value
  if (expanded.value) panel.showModal()
  else panel.show()
  panel.querySelector('.expand').focus({ preventScroll: true })
}
function local(e) {
  const r = canvas.value.getBoundingClientRect()
  return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 }
}
function magnify(factor, x = 0, y = 0) {
  const camera = at()
  if (!editing() || !zoomAt(camera, factor, x, y)) return false
  camera.framing = false
  if (x || y) camera.adjustDepth = true
  queue()
  return true
}
function wheel(e) {
  if (
    !editing() ||
    !e.deltaY ||
    e.ctrlKey ||
    e.metaKey ||
    Math.abs(e.deltaX) > Math.abs(e.deltaY) ||
    pointers.size
  )
    return
  const { x, y } = local(e)
  if (magnify(wheelFactor(e.deltaY, e.deltaMode, height), x, y)) e.preventDefault()
}
function focusPoint({ x, y }) {
  if (!editing()) return
  const cam = at()
  const point = pick(cam, sample.value, x, y, 24)
  if (point) cam.target = point
  else pan(cam, -x, -y)
  cam.framing = cam.adjustDepth = false
  pulse()
  queue()
}
function pinch() {
  const [a, b] = pointers.values()
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, gap: Math.hypot(a.x - b.x, a.y - b.y) }
}
function start(e) {
  if (!editing() || e.button > 2 || pointers.size >= 2) return
  e.preventDefault()
  canvas.value.focus({ preventScroll: true })
  if (!pointers.size) {
    moved = pinching = false
    gesture.value = tilted.value && tool.value === 'orbit' && e.button === 0 && !e.shiftKey ? 'orbit' : 'pan'
    if (gesture.value === 'orbit' && at().adjustDepth) {
      rebaseDepth(at(), pick(at(), sample.value, 0, 0, 42))
      at().adjustDepth = false
    }
  } else {
    gesture.value = 'pan'
    pinching = true
    tap = null
  }
  canvas.value.setPointerCapture(e.pointerId)
  pointers.set(e.pointerId, local(e))
}
function move(e) {
  const prev = pointers.get(e.pointerId)
  if (!prev || !editing()) return
  const cam = at(),
    p = local(e)
  if (pointers.size === 2) {
    const old = pinch()
    pointers.set(e.pointerId, p)
    const next = pinch()
    if (old.gap > 2 && next.gap > 2) zoomAt(cam, next.gap / old.gap, old.x, old.y)
    pan(cam, next.x - old.x, next.y - old.y)
    cam.adjustDepth = true
  } else {
    if (pinching) return
    const dx = p.x - prev.x,
      dy = p.y - prev.y
    if (!moved && Math.hypot(dx, dy) < 2) return
    pointers.set(e.pointerId, p)
    if (gesture.value === 'orbit') orbit(cam, dx, dy, width, height)
    else {
      pan(cam, dx, dy)
      cam.adjustDepth = true
    }
  }
  moved = true
  cam.framing = false
  queue()
}
function end(e) {
  if (!pointers.has(e.pointerId)) return
  pointers.delete(e.pointerId)
  if (!pointers.size) gesture.value = ''
  if (e.type === 'pointerup' && !moved && !pinching && e.button === 0) {
    const p = local(e)
    if (tap && e.timeStamp - tap.time < 350 && Math.hypot(tap.x - p.x, tap.y - p.y) < 8) {
      tap = null
      focusPoint(p)
    } else tap = { ...p, time: e.timeStamp }
  } else tap = null
  queue()
}
function keydown(e) {
  if (!editing() || e.metaKey || e.ctrlKey || e.altKey) return
  const cam = at()
  const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
  if (e.key === 'Home') reset()
  else if (e.key === '+' || e.key === '=') magnify(1.25)
  else if (e.key === '-') magnify(0.8)
  else if (directions[e.key]) {
    const [x, y] = directions[e.key]
    if (tilted.value && tool.value === 'orbit' && !e.shiftKey) orbit(cam, x * 18, y * 18, width, height)
    else {
      pan(cam, 32 * x, 32 * y)
      cam.adjustDepth = true
    }
    cam.framing = false
    queue()
  } else return
  e.preventDefault()
}
function draw() {
  job = null
  const node = canvas.value
  if (!node) return
  const w = node.clientWidth,
    h = node.clientHeight
  if (!w || !h) return
  const ratio = Math.min(2, window.devicePixelRatio || 1)
  width = w
  height = h
  const pixelsX = Math.round(w * ratio),
    pixelsY = Math.round(h * ratio)
  if (node.width !== pixelsX || node.height !== pixelsY) {
    node.width = pixelsX
    node.height = pixelsY
  }
  const ctx = node.getContext('2d')
  if (!ctx) return
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, w, h)
  if (needsDecode) decodeNext()
  const data = sample.value
  if (!data) return
  prepare(w, h)
  const {
    target: [cx, cy, cz],
    scale,
    azimuth,
    pitch,
  } = at()
  const c = Math.cos(azimuth),
    s = Math.sin(azimuth),
    cp = Math.cos(pitch),
    sp = Math.sin(pitch)
  const { xyz, points, path, bins } = data
  const ox = w / 2,
    oy = h / 2
  const x = (i) => ox + scale * (c * (xyz[i] - cx) - s * (xyz[i + 1] - cy))
  const y = (i) => oy - scale * (cp * (s * (xyz[i] - cx) + c * (xyz[i + 1] - cy)) + sp * (xyz[i + 2] - cz))
  let visible = 0
  const stride = gesture.value && moved && points > 22000 ? 2 : 1
  const size = Math.max(1.4, Math.min(3.2, scale * 0.046)) * (stride > 1 ? 1.15 : 1)
  bins.forEach((indices, bin) => {
    ctx.fillStyle = colors[bin]
    for (let j = 0; j < indices.length; j += stride) {
      const i = indices[j],
        px = x(i),
        py = y(i)
      if (px >= 0 && px <= w && py >= 0 && py <= h) {
        ctx.fillRect(px - size / 2, py - size / 2, size, size)
        visible++
      }
    }
  })
  offscreen.value = points > 0 && !visible
  if (showPath.value && path) {
    ctx.beginPath()
    ctx.lineJoin = 'round'
    ctx.moveTo(x(points * 3), y(points * 3))
    for (let i = points * 3 + 3; i < xyz.length; i += 3) ctx.lineTo(x(i), y(i))
    ctx.strokeStyle = '#172339'
    ctx.lineWidth = 5
    ctx.stroke()
    ctx.strokeStyle = '#ffb452'
    ctx.lineWidth = 2.5
    ctx.stroke()
    const end = xyz.length - 3
    ctx.beginPath()
    ctx.arc(x(end), y(end), 4.5, 0, Math.PI * 2)
    ctx.fillStyle = '#ff9d24'
    ctx.fill()
    ctx.strokeStyle = '#fff'
    ctx.lineWidth = 2
    ctx.stroke()
  }
  // Orthographic screen scale in metres and projected world axes.
  ctx.font = '12px Consolas, monospace'
  ctx.lineWidth = 1.5
  const unit = 10 ** Math.floor(Math.log10(80 / scale))
  const metres = [5, 2, 1].find((n) => n * unit <= 80 / scale) * unit
  const right = 16 + metres * scale
  ctx.fillStyle = '#101f36c0'
  ctx.fillRect(9, h - 39, Math.max(63, right - 2), 31)
  ctx.fillStyle = ctx.strokeStyle = '#e0eeff'
  ctx.beginPath()
  ctx.moveTo(16, h - 20)
  ctx.lineTo(16, h - 15)
  ctx.lineTo(right, h - 15)
  ctx.lineTo(right, h - 20)
  ctx.stroke()
  ctx.fillText(Number(metres.toPrecision(3)) + ' m', 16, h - 25)
  const axes = [
    [c, -s * cp, 'X', '#ff978f'],
    [-s, -c * cp, 'Y', '#7ce7b8'],
    [0, -sp, 'Z', '#85c6ff'],
  ]
  for (const [a, b, name, color] of axes) {
    if (Math.hypot(a, b) < 0.14) continue
    ctx.strokeStyle = ctx.fillStyle = color
    ctx.beginPath()
    ctx.moveTo(w - 40, h - 39)
    ctx.lineTo(w - 40 + 20 * a, h - 39 + 20 * b)
    ctx.stroke()
    ctx.fillText(name, w - 43 + 28 * a, h - 35 + 28 * b)
  }
}
</script>

<template>
  <dialog ref="viewer" open class="mapping-cloud cloud" aria-label="点云预览" @cancel.prevent="expand">
    <div class="tools">
      <b class="caption-name" v-if="expanded && caption">{{ caption }}</b>
      <div class="modes" role="group" aria-label="观察角度">
        <button type="button" :aria-pressed="!tilted" @click="changeView(false)">
          <Layers />
          俯视
        </button>
        <button type="button" :aria-pressed="tilted" @click="changeView(true)">
          <Box />
          三维
        </button>
      </div>
      <div v-if="tilted" class="modes interaction" role="group" aria-label="左键或单指操作">
        <button type="button" :aria-pressed="tool === 'orbit'" @click="tool = 'orbit'" title="左键或单指旋转">
          <Orbit />
          旋转
        </button>
        <button type="button" :aria-pressed="tool === 'pan'" @click="tool = 'pan'" title="左键或单指平移">
          <Hand />
          平移
        </button>
      </div>
      <div class="view">
        <button
          type="button"
          title="聚焦点云主体并恢复初始方向"
          aria-label="聚焦主体"
          :disabled="!sample"
          @click="reset()"
        >
          <Focus />
          <span>聚焦主体</span>
        </button>
        <button
          type="button"
          title="显示全部点云与轨迹"
          aria-label="查看全图"
          :disabled="!sample"
          @click="reset(true)"
        >
          <Scan />
          <span>全图</span>
        </button>
        <button
          type="button"
          class="expand"
          :title="expanded ? '退出全屏 (Esc)' : '全屏预览'"
          :aria-label="expanded ? '退出全屏' : '全屏预览'"
          @click="expand"
        >
          <component :is="expanded ? Shrink : Expand" />
        </button>
      </div>
    </div>
    <div class="scene">
      <canvas
        ref="canvas"
        :class="{ ready: sample, dragging: gesture }"
        tabindex="0"
        aria-label="点云按高程着色，橙色线为实测轨迹。双击设置中心，方向键调整视角，加减键缩放，Home 键复位。"
        @pointerdown="start"
        @pointermove="move"
        @pointerup="end"
        @pointercancel="end"
        @lostpointercapture="end"
        @contextmenu.prevent
        @auxclick.prevent
        @wheel="wheel"
        @keydown="keydown"
      />
      <div v-if="!sample" class="message">
        <ScanLine />
        {{ blank }}
      </div>
      <template v-else>
        <div class="legend">
          <span v-if="sample.points">
            Z {{ sample.focus.min[2].toFixed(1) }}
            <i />
            {{ sample.focus.max[2].toFixed(1) }} m
          </span>
          <span>{{ state?.phase === 'saved' ? '已保存 · ' : '' }}帧 {{ sample.index }}</span>
        </div>
        <div class="zoom-controls">
          <button title="放大" aria-label="放大点云" :disabled="percent >= 6400" @click="magnify(1.25)">
            <Plus />
          </button>
          <button title="回到初始倍率" class="ratio" @click="editing() && magnify(at().base / at().scale)">
            {{ percent }}%
          </button>
          <button title="缩小" aria-label="缩小点云" :disabled="percent <= 13" @click="magnify(0.8)">
            <Minus />
          </button>
          <button title="顺时针旋转 15°" @click="rotateStep"><RotateCw /></button>
        </div>
        <button v-if="offscreen && !gesture" class="recenter" @click="reset()">
          <Focus />
          点云已移出视野，重新居中
        </button>
        <Crosshair v-if="pivot || gesture === 'orbit'" class="pivot" aria-hidden="true" />
      </template>
    </div>
    <div class="info">
      <label>
        <input type="checkbox" v-model="showPath" />
        轨迹
        <span v-if="sample">{{ count.format(sample.path) }}</span>
      </label>
      <span v-if="sample">{{ count.format(sample.points) }} 点</span>
      <span class="help desktop" v-if="sample">
        {{ tilted ? (tool === 'orbit' ? '左键旋转 · 右键平移' : '左键平移') : '拖动平移' }} · 滚轮缩放 ·
        双击居中
      </span>
      <span class="help touch" v-if="sample">
        {{ tilted && tool === 'orbit' ? '单指旋转' : '单指平移' }} · 双指移动缩放 · 双击居中
      </span>
    </div>
  </dialog>
</template>

<style scoped>
.cloud {
  position: relative;
  inset: auto;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  margin: 0;
  padding: 0;
  width: 100%;
  min-width: 0;
  max-width: none;
  max-height: none;
  height: var(--preview-height, clamp(440px, 56vh, 780px));
  background: #fff;
  border: 1px solid var(--line);
  color: var(--gray);
  border-radius: 10px;
  overflow: hidden;
  container-type: inline-size;
}
dialog.cloud:modal {
  position: fixed;
  inset: 0;
  width: 100vw !important;
  height: 100dvh !important;
  border-radius: 0;
  border: 0;
}
:global(body:has(.mapping-cloud:modal)) {
  overflow: hidden;
}
.tools,
.info,
.modes,
.view,
button,
label,
.legend,
.legend span {
  display: flex;
  align-items: center;
}
.tools,
.info {
  padding: 10px 13px;
  gap: 12px;
}
.modes {
  padding: 3px;
  background: #edf2f9;
  border-radius: 9px;
}
button {
  height: 32px;
  justify-content: center;
  gap: 6px;
  color: #405979;
  background: transparent;
  border-radius: 6px;
  font-size: 14px;
  font-weight: 550;
  white-space: nowrap;
  padding: 0 10px;
}
button:not(:disabled):hover {
  color: var(--blue);
  background: #e1ecff;
}
.modes button[aria-pressed='true'] {
  background: white;
  color: var(--blue);
  box-shadow: 0 1px 5px #23416523;
}
.view {
  margin-left: auto;
  gap: 3px;
}
.view button {
  font-size: 13px;
}
.view .expand {
  width: 34px;
}
.scene {
  position: relative;
  min-height: 0;
  background: radial-gradient(ellipse at center, #142b47, #0b182b);
}
canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
canvas.ready {
  cursor: grab;
  touch-action: none;
  user-select: none;
  -webkit-touch-callout: none;
}
canvas.dragging {
  cursor: grabbing;
}
canvas:focus-visible {
  outline-offset: -3px;
}
.message {
  position: absolute;
  inset: 0;
  display: grid;
  justify-items: center;
  align-content: center;
  gap: 10px;
  color: #c4d5e9;
  pointer-events: none;
}
.message svg {
  width: 30px;
  height: 30px;
  color: #8faece;
}
.legend {
  position: absolute;
  top: 12px;
  left: 12px;
  right: 12px;
  gap: 8px;
  font-size: 12px;
  color: #dfedff;
  pointer-events: none;
}
.legend span {
  gap: 6px;
  padding: 4px 6px;
  background: #0a172ad9;
  border-radius: 5px;
}
.legend span:last-child {
  margin-left: auto;
}
.legend i {
  width: 52px;
  height: 6px;
  border-radius: 4px;
  background: linear-gradient(90deg, #497bef, #30dcf2, #63e6ab, #ffdb82);
}
.zoom-controls {
  position: absolute;
  right: 12px;
  top: 50%;
  transform: translateY(-50%);
  background: #142a46ea;
  box-shadow: 0 3px 12px #0002;
  border: 1px solid #ffffff30;
  border-radius: 9px;
  padding: 3px;
}
.zoom-controls button {
  width: 40px;
  height: 34px;
  color: #f3f7ff;
  padding: 0;
}
.zoom-controls button:hover:not(:disabled) {
  background: #385775;
  color: #fff;
}
.zoom-controls button:last-child {
  border-top: 1px solid #ffffff24;
}
.zoom-controls .ratio {
  font-size: 12px;
  height: 25px;
  color: #c8defb;
}
.pivot {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  color: #fff;
  filter: drop-shadow(0 1px 3px #081529);
  pointer-events: none;
  width: 23px !important;
  height: 23px !important;
}
.info {
  font-size: 13px;
  color: #465f7d;
  flex-wrap: wrap;
  gap: 8px 15px;
}
label {
  flex: none;
  flex-direction: row;
  font-size: 13px;
  gap: 6px;
  cursor: pointer;
}
input {
  width: 15px;
  height: 15px;
  margin: 0;
  accent-color: #ce6713;
}
.help {
  margin-left: auto;
  color: #556a85;
}
.touch {
  display: none;
}
.caption-name {
  color: #233e62;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 33%;
}
.recenter {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  background: #edf4ff;
  color: #2457a3;
}
@container (max-width:920px) {
  .caption-name {
    display: none;
  }
}
@container (max-width:650px) {
  .tools,
  .info {
    padding: 8px;
    gap: 6px;
  }
  .view button {
    width: 32px;
  }
  .view span {
    display: none;
  }
  .help {
    display: block;
    width: 100%;
    line-height: 1.45;
    margin-left: 0;
    font-size: 12px;
  }
  .touch {
    display: none;
  }
}
@media (pointer: coarse) {
  .desktop {
    display: none;
  }
  .touch {
    display: inline;
  }
}
@container (max-width:455px) {
  .modes button {
    padding: 0 8px;
    gap: 4px;
    font-size: 13px;
  }
  .modes svg {
    display: none;
  }
  .view {
    gap: 0;
  }
  .view button,
  .view .expand {
    width: 29px;
  }
  .zoom-controls {
    right: 8px;
    padding: 1px;
  }
  .info {
    gap: 5px 14px;
  }
}
@container (max-width:325px) {
  .tools {
    flex-wrap: wrap;
  }
  .view {
    margin-left: auto;
  }
  .modes button {
    padding: 0 6px;
  }
}
@media (max-width: 600px) {
  .cloud {
    height: var(--preview-height, clamp(370px, 56dvh, 550px));
  }
}
</style>
