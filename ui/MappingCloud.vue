<script setup>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { Box, Layers, Maximize, Minus, Plus, RotateCw, ScanLine } from '@lucide/vue'

const props = defineProps({ frame: ArrayBuffer, state: Object })
const canvas = ref(null)
const sample = shallowRef(null)
const invalid = ref(false)
const tilted = ref(false)
const showPath = ref(true)
const count = new Intl.NumberFormat('zh-CN')
const colors = ['#5788ff', '#439fff', '#24baff', '#2ad5f3', '#40e3d1', '#65e8a8', '#aae987', '#e2ef80']
const blank = computed(() => {
  if (invalid.value)
    return props.state?.phase === 'saved' ? '点云文件无效，请重新读取' : '点云帧无效，等待下一帧'
  if (props.state?.phase === 'aligning') return '传感器对齐中'
  if (props.state?.phase === 'idle') return '建图开始后显示点云和轨迹'
  if (props.state?.phase === 'failed') return '建图中断，暂无预览'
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
  const bins = colors.map(() => [])
  const dz = max[2] - min[2]
  for (let i = 0; i < points * 3; i += 3) {
    const bin = dz ? Math.round(((xyz[i + 2] - min[2]) / dz) * (colors.length - 1)) : 0
    bins[bin].push(i)
  }
  return { index, points, path, xyz, bins, min, max }
}

let job,
  resize,
  lastFrame = 0
let azimuth = 0,
  pitch = 0,
  zoom = 1,
  panX = 0,
  panY = 0,
  drag = null
let viewBox = null
function queue() {
  if (!job && canvas.value) job = requestAnimationFrame(draw)
}
function endDrag() {
  const previous = drag
  drag = null
  if (previous && canvas.value?.hasPointerCapture(previous.id))
    canvas.value.releasePointerCapture(previous.id)
}
function fit(mode = tilted.value) {
  endDrag()
  tilted.value = mode
  pitch = mode ? Math.PI * 0.28 : 0
  azimuth = mode ? -Math.PI / 5 : 0
  zoom = 1
  panX = panY = 0
  viewBox = null
  queue()
}
watch(
  [() => props.frame, () => props.state?.boot_id, () => props.state?.execution_id],
  ([frame, boot, id], [old, prevBoot, prevId]) => {
    const changed = boot !== prevBoot || id !== prevId
    if (changed || !frame) {
      lastFrame = 0
      sample.value = null
      invalid.value = false
      fit()
    }
    if (!frame || (changed && frame === old)) return
    const current = decode(frame)
    if (current && current.index < lastFrame) return
    invalid.value = !current
    if (current) lastFrame = current.index
    sample.value = current && (current.points || current.path) ? current : null
    queue()
  },
  { immediate: true },
)
watch(showPath, queue)
onMounted(() => {
  resize = new ResizeObserver(queue)
  resize.observe(canvas.value)
  queue()
})
onBeforeUnmount(() => {
  endDrag()
  resize?.disconnect()
  if (job) cancelAnimationFrame(job)
})

function pinView() {
  if (!viewBox && sample.value) viewBox = { min: sample.value.min, max: sample.value.max }
}
function rotate() {
  pinView()
  azimuth -= Math.PI / 12
  queue()
}
function wheel(event) {
  if (!sample.value || !event.deltaY || event.ctrlKey) return
  event.preventDefault()
  magnify(event.deltaY < 0 ? 1.15 : 1 / 1.15, event)
}
function magnify(factor, event) {
  if (!sample.value) return
  pinView()
  const next = Math.min(40, Math.max(0.25, zoom * factor))
  const rect = canvas.value.getBoundingClientRect()
  const x = event ? event.clientX - rect.left - rect.width / 2 : 0
  const y = event ? event.clientY - rect.top - rect.height / 2 : 0
  panX = x + ((panX - x) * next) / zoom
  panY = y + ((panY - y) * next) / zoom
  zoom = next
  queue()
}
function start(event) {
  if (!sample.value || drag || !event.isPrimary) return
  pinView()
  canvas.value.setPointerCapture(event.pointerId)
  drag = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    orbit: tilted.value && !event.shiftKey && event.button === 0,
  }
}
function move(event) {
  if (event.pointerId !== drag?.id) return
  const dx = event.clientX - drag.x,
    dy = event.clientY - drag.y
  drag.x = event.clientX
  drag.y = event.clientY
  if (drag.orbit) {
    azimuth -= dx * 0.008
    pitch = Math.max(0.05, Math.min(Math.PI / 2, pitch + dy * 0.008))
  } else {
    panX += dx
    panY += dy
  }
  queue()
}
function draw() {
  job = null
  const node = canvas.value
  if (!node) return
  const w = node.clientWidth,
    h = node.clientHeight
  if (!w || !h) return
  const ratio = Math.min(2, window.devicePixelRatio || 1)
  const width = Math.round(w * ratio),
    height = Math.round(h * ratio)
  if (node.width !== width || node.height !== height) {
    node.width = width
    node.height = height
  }
  const ctx = node.getContext('2d')
  if (!ctx) return
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, w, h)
  const data = sample.value
  if (!data) return
  const { min, max } = viewBox || data
  const [cx, cy, cz] = min.map((v, i) => (v + max[i]) / 2)
  const [dx, dy, dz] = min.map((v, i) => max[i] - v)
  const c = Math.cos(azimuth),
    s = Math.sin(azimuth),
    cp = Math.cos(pitch),
    sp = Math.sin(pitch)
  const spanX = Math.abs(c) * dx + Math.abs(s) * dy
  const spanY = cp * (Math.abs(s) * dx + Math.abs(c) * dy) + sp * dz
  const scale =
    zoom * Math.min(Math.max(1, w - 44) / Math.max(spanX, 1), Math.max(1, h - 70) / Math.max(spanY, 1))
  const { xyz, points, path, bins } = data
  const ox = w / 2 + panX,
    oy = h / 2 + panY
  const x = (i) => ox + scale * (c * (xyz[i] - cx) - s * (xyz[i + 1] - cy))
  const y = (i) => oy - scale * (cp * (s * (xyz[i] - cx) + c * (xyz[i + 1] - cy)) + sp * (xyz[i + 2] - cz))
  const size = Math.max(1.55, Math.min(3.5, scale * 0.045))
  bins.forEach((indices, bin) => {
    ctx.fillStyle = colors[bin]
    for (const i of indices) {
      const px = x(i),
        py = y(i)
      if (px >= 0 && px <= w && py >= 0 && py <= h) ctx.fillRect(px - size / 2, py - size / 2, size, size)
    }
  })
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
  <section class="mapping-cloud cloud" aria-label="建图点云预览">
    <div class="tools">
      <div class="modes">
        <button type="button" :aria-pressed="!tilted" @click="fit(false)">
          <Layers />
          俯视
        </button>
        <button type="button" :aria-pressed="tilted" @click="fit(true)">
          <Box />
          三维
        </button>
      </div>
      <div class="view">
        <button type="button" title="顺时针旋转 15°" :disabled="!sample" @click="rotate"><RotateCw /></button>
        <button type="button" title="缩小" :disabled="!sample" @click="magnify(0.8)"><Minus /></button>
        <button type="button" title="放大" :disabled="!sample" @click="magnify(1.25)"><Plus /></button>
        <button type="button" title="复位视角并适应点云" :disabled="!sample" @click="fit()">
          <Maximize />
        </button>
      </div>
    </div>
    <div class="scene">
      <canvas
        ref="canvas"
        :class="{ ready: sample }"
        aria-label="点云按高程着色，橙色线为车端实测轨迹"
        @pointerdown="start"
        @pointermove="move"
        @pointerup="endDrag"
        @pointercancel="endDrag"
        @lostpointercapture="endDrag"
        @contextmenu.prevent
        @wheel="wheel"
      />
      <div v-if="!sample" class="message">
        <ScanLine />
        {{ blank }}
      </div>
      <div v-else class="legend">
        <span v-if="sample.points">
          Z {{ sample.min[2].toFixed(1) }}
          <i />
          {{ sample.max[2].toFixed(1) }} m
        </span>
        <span>{{ state?.phase === 'saved' ? '已保存 · ' : '' }}帧 {{ sample.index }}</span>
      </div>
    </div>
    <div class="info">
      <span>预览 {{ sample ? count.format(sample.points) : '—' }} 点</span>
      <label>
        <input type="checkbox" v-model="showPath" />
        轨迹 {{ sample ? count.format(sample.path) : '—' }} 点
      </label>
      <span class="help">{{ tilted ? '拖动旋转 · Shift + 拖动平移' : '拖动平移' }} · 滚轮缩放</span>
    </div>
  </section>
</template>

<style scoped>
.cloud {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  height: 400px;
  background: white;
  border: 1px solid var(--line);
  border-radius: 10px;
  overflow: hidden;
  min-width: 0;
  container-type: inline-size;
}
.tools,
.modes,
.view,
button,
.info,
label,
.legend,
.legend span {
  display: flex;
  align-items: center;
}
.tools,
.info {
  padding: 9px 12px;
  justify-content: space-between;
  gap: 6px;
}
.modes {
  background: #eef3fa;
  border-radius: 7px;
  padding: 3px;
}
button {
  justify-content: center;
  font-size: 13px;
  border-radius: 5px;
  gap: 5px;
  height: 28px;
  color: #486180;
}
button:not(:disabled):hover {
  color: var(--blue);
  background: #eff5ff;
}
.modes button {
  padding: 0 10px;
}
button[aria-pressed='true'] {
  color: var(--blue);
  background: white;
  box-shadow: 0 1px 4px #1a355422;
}
.view button {
  width: 32px;
}
.scene {
  position: relative;
  background: #101f36;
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
}
canvas.ready:active {
  cursor: grabbing;
}
.message {
  position: absolute;
  inset: 0;
  display: grid;
  justify-items: center;
  align-content: center;
  gap: 10px;
  color: #b3c6e1;
  pointer-events: none;
}
.message svg {
  width: 32px;
  height: 32px;
  color: #85a6ce;
}
.legend {
  position: absolute;
  top: 10px;
  left: 12px;
  right: 12px;
  gap: 8px;
  font-size: 12px;
  color: #dfedff;
  pointer-events: none;
}
.legend span {
  gap: 6px;
  padding: 3px 5px;
  background: #101f36cc;
  border-radius: 4px;
}
.legend span:last-child {
  margin-left: auto;
}
.legend i {
  width: 50px;
  height: 6px;
  border-radius: 4px;
  background: linear-gradient(90deg, #5788ff, #24baff, #40e3d1, #e2ef80);
}
.info {
  justify-content: flex-start;
  gap: 16px;
  color: #435b79;
  font-size: 12px;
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
  accent-color: #d67716;
}
.help {
  margin-left: auto;
  color: var(--gray);
}
@container (max-width:510px) {
  .help {
    display: none;
  }
  .tools,
  .info {
    padding: 8px;
  }
  .modes button {
    padding: 0 7px;
  }
  .view button {
    width: 29px;
  }
}
@container (max-width:295px) {
  .modes svg {
    display: none;
  }
  .info {
    gap: 6px;
    flex-wrap: wrap;
  }
}
</style>
