<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { Plus, Minus, Maximize, Map as MapIcon, Hand, LocateFixed } from '@lucide/vue'

const props = defineProps({
  map: Object,
  state: Object,
  target: Object,
  mode: String,
  stations: { type: Array, default: () => [] },
})
const emit = defineEmits(['pick'])
const viewport = ref(null)
const width = ref(1),
  height = ref(1)
const zoom = ref(1),
  panX = ref(0),
  panY = ref(0)
const gesture = ref(null),
  pointer = ref(null),
  hand = ref(false)
const showGoals = ref(true),
  showTurns = ref(false),
  showScan = ref(true),
  loaded = ref(false),
  broken = ref(false)
const finite = Number.isFinite
const png = (src) => typeof src === 'string' && src.startsWith('data:image/png;base64,')
const pair = (a) => Array.isArray(a) && finite(a[0]) && finite(a[1])
const pose = (p) => p && finite(p.x) && finite(p.y) && finite(p.yaw)
const degrees = (a) => (a * 180) / Math.PI
const raster = computed(() => {
  const m = props.map
  if (!m || !m.id || (props.state && props.state.map_id !== m.id) || !png(m.image)) return null
  if (![m.width, m.height].every((n) => Number.isSafeInteger(n) && n > 0)) return null
  if (![m.origin_x, m.origin_y, m.resolution].every(finite) || m.resolution <= 0) return null
  return m
})
const picking = computed(() => ['goal', 'seed'].includes(props.mode) && !hand.value)
const vehicle = computed(() => {
  const p = props.state?.localization
  return props.state?.located === true && p?.valid === true && pose(p) ? p : null
})
const locationStatus = computed(() => {
  if (vehicle.value) return '定位可信'
  const phase = props.state?.localization?.phase
  return (
    {
      starting: '定位启动中',
      loading: '加载定位数据',
      aligning: '重力对齐中',
      searching: '全局重定位中',
      confirming: '确认重定位结果',
      tracking: '定位失效',
      failed: '定位失败',
      idle: '定位已停止',
    }[phase] || '等待定位'
  )
})
const locationInfo = computed(() => {
  const v = vehicle.value
  if (v) return 'X ' + v.x.toFixed(2) + ' m　Y ' + v.y.toFixed(2) + ' m　' + degrees(v.yaw).toFixed(1) + '°'
  const p = props.state?.localization
  if (p?.phase === 'idle' || !p?.phase) return ''
  return p.message || '等待车端确认位姿'
})
// The navigation service reports sampled x/y in the vehicle frame. Rotate by
// the measured yaw and translate once using the same transform as the body.
const scan = computed(() => {
  const loc = vehicle.value
  if (!Array.isArray(loc?.scan) || !loc.scan.length) return ''
  if (!finite(props.state.observed_at) || !finite(loc.scan_at) || loc.scan_at < 0) return ''
  const age = props.state.observed_at - loc.scan_at
  if (!finite(age) || age < 0 || age > 250) return ''
  const s = scale.value
  return loc.scan
    .filter(pair)
    .map(([x, y]) => 'M' + (x * s).toFixed(2) + ' ' + (-y * s).toFixed(2) + 'h0')
    .join('')
})
const blocker = computed(() => {
  const g = props.state?.goal
  return g?.space_ok === false && pair(g.blocker) ? g.blocker : null
})
const stops = computed(() => props.stations?.filter((s) => s && finite(s.x) && finite(s.y)) || [])
const route = computed(() => {
  const s = props.state
  if (!raster.value || (!s?.preview_id && !s?.running) || !Array.isArray(s.path) || !s.path.every(pair))
    return ''
  return s.path.map(([x, y]) => sx(x) + ',' + sy(y)).join(' ')
})
function polygon(shape) {
  if (!Array.isArray(shape) || shape.length < 3 || !shape.every(pair)) return ''
  return shape.map(([x, y]) => x * scale.value + ',' + -y * scale.value).join(' ')
}
const outline = computed(() => polygon(raster.value?.footprint))
const envelope = computed(() => polygon(raster.value?.padded_footprint))

// Map coordinates are meters from the lower left. The PNG's first row has the largest Y.
const scale = computed(() => {
  const m = raster.value
  if (!m) return 1
  return (
    (Math.min(Math.max(1, width.value - 40) / m.width, Math.max(1, height.value - 42) / m.height) *
      zoom.value) /
    m.resolution
  )
})
const pixelsX = computed(() =>
  raster.value ? raster.value.width * raster.value.resolution * scale.value : 0,
)
const pixelsY = computed(() =>
  raster.value ? raster.value.height * raster.value.resolution * scale.value : 0,
)
const left = computed(() => (width.value - pixelsX.value) / 2 + panX.value)
const top = computed(() => (height.value - pixelsY.value) / 2 + panY.value)
const sx = (x) => left.value + (x - raster.value.origin_x) * scale.value
const sy = (y) => top.value + pixelsY.value - (y - raster.value.origin_y) * scale.value
const transform = (p) => 'translate(' + sx(p.x) + ' ' + sy(p.y) + ') rotate(' + -degrees(p.yaw) + ')'
const ruler = computed(() => {
  const max = 84 / scale.value,
    unit = 10 ** Math.floor(Math.log10(max))
  return Number(([5, 2, 1].find((n) => n * unit <= max) * unit).toPrecision(3))
})
const touches = new Map()
function abort() {
  touches.clear()
  pointer.value = gesture.value = null
}
function fit() {
  zoom.value = 1
  panX.value = panY.value = 0
  abort()
}
function centerVehicle() {
  if (!vehicle.value || !raster.value) return
  abort()
  const m = raster.value
  panX.value = (m.origin_x + (m.width * m.resolution) / 2 - vehicle.value.x) * scale.value
  panY.value = (vehicle.value.y - m.origin_y - (m.height * m.resolution) / 2) * scale.value
}
let resize
onMounted(() => {
  resize = new ResizeObserver(([entry]) => {
    width.value = entry.contentRect.width
    height.value = entry.contentRect.height
    fit()
  })
  resize.observe(viewport.value)
})
onUnmounted(() => resize?.disconnect())
watch([() => raster.value?.id, () => raster.value?.image], () => {
  loaded.value = broken.value = false
  fit()
})
watch([() => props.mode, () => props.state?.execution_id, () => props.state?.boot_id], () => {
  abort()
  hand.value = false
})
function point(e) {
  const rect = e.currentTarget.getBoundingClientRect()
  const u = e.clientX - rect.left,
    v = e.clientY - rect.top
  const dx = u - left.value,
    dy = top.value + pixelsY.value - v
  return {
    u,
    v,
    x: raster.value.origin_x + dx / scale.value,
    y: raster.value.origin_y + dy / scale.value,
    inside: dx >= 0 && dx < pixelsX.value && dy >= 0 && dy < pixelsY.value,
  }
}
function offset(x, y) {
  const clamp = (n, max) => Math.max(-max, Math.min(max, n))
  panX.value = clamp(x, Math.max(0, (width.value + pixelsX.value) / 2 - 36))
  panY.value = clamp(y, Math.max(0, (height.value + pixelsY.value) / 2 - 36))
}
function magnify(factor, anchor) {
  if (!raster.value || gesture.value || !finite(factor)) return
  const next = Math.max(1, Math.min(24, zoom.value * factor))
  const ratio = next / zoom.value
  const u = anchor ? anchor.u - width.value / 2 : 0
  const v = anchor ? anchor.v - height.value / 2 : 0
  zoom.value = next
  if (next === 1) offset(0, 0)
  else offset(u + (panX.value - u) * ratio, v + (panY.value - v) * ratio)
  pointer.value = null
}
function pinch() {
  const [a, b] = touches.values()
  return { u: (a.u + b.u) / 2, v: (a.v + b.v) / 2, distance: Math.hypot(a.u - b.u, a.v - b.v) }
}
function down(e) {
  if (!loaded.value || e.button !== 0) return
  const p = point(e)
  e.currentTarget.setPointerCapture(e.pointerId)
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, p)
    // A two-finger gesture cancels the draft. Lifting either finger can never place a point.
    if (touches.size > 1) {
      gesture.value = pointer.value = null
      return
    }
  }
  if (!e.isPrimary) return
  const pick = picking.value && !e.shiftKey && p.inside
  gesture.value = { ...p, id: e.pointerId, pick, dx: panX.value, dy: panY.value, yaw: 0 }
}
function move(e) {
  if (!loaded.value) return
  const g = gesture.value
  if (g && e.pointerId !== g.id) return
  const p = point(e)
  if (touches.has(e.pointerId) && touches.size === 2) {
    const before = pinch()
    touches.set(e.pointerId, p)
    const after = pinch()
    magnify(after.distance / before.distance, before)
    offset(panX.value + after.u - before.u, panY.value + after.v - before.v)
    return
  }
  if (touches.has(e.pointerId)) touches.set(e.pointerId, p)
  pointer.value = p.inside ? p : null
  if (!g) return
  const dx = p.u - g.u,
    dy = p.v - g.v
  if (g.pick) {
    g.length = Math.hypot(dx, dy)
    g.yaw = g.length >= 5 ? Math.atan2(-dy, dx) : 0
  } else {
    offset(g.dx + dx, g.dy + dy)
    pointer.value = null
  }
}
function up(e) {
  touches.delete(e.pointerId)
  const g = gesture.value
  if (!g || g.id !== e.pointerId) return
  move(e)
  gesture.value = null
  if (g.pick && picking.value && loaded.value) emit('pick', { x: g.x, y: g.y, yaw: g.yaw })
}
function lost(e) {
  touches.delete(e.pointerId)
  if (gesture.value?.id === e.pointerId) gesture.value = null
}
const selected = computed(() =>
  gesture.value?.pick ? gesture.value : pose(props.target) ? props.target : null,
)
const goal = computed(() => (pose(props.state?.goal) ? props.state.goal : null))
function onImageError() {
  broken.value = true
  loaded.value = false
  abort()
}
</script>

<template>
  <div class="map-root">
    <div
      v-if="loaded"
      class="tracking"
      :class="{
        trusted: vehicle,
        failed: ['failed', 'tracking'].includes(state?.localization?.phase) && !vehicle,
      }"
    >
      <strong role="status">{{ locationStatus }}</strong>
      <span :title="locationInfo">{{ locationInfo }}</span>
      <b>缩放 {{ Math.round(zoom * 100) }}%</b>
    </div>
    <div class="viewport" ref="viewport">
      <svg
        v-if="raster && !broken"
        class="chart"
        :class="{ picking, moving: gesture && !gesture.pick }"
        aria-label="车端导航栅格与实时定位"
        @pointerdown="down"
        @pointermove="move"
        @pointerup="up"
        @pointerleave="pointer = null"
        @pointercancel="abort"
        @lostpointercapture="lost"
        @wheel.prevent="magnify($event.deltaY < 0 ? 1.2 : 1 / 1.2, point($event))"
      >
        <g :transform="'translate(' + left + ' ' + top + ')'">
          <image
            :key="raster.id"
            class="base"
            :href="raster.image"
            :width="pixelsX"
            :height="pixelsY"
            preserveAspectRatio="none"
            @load="loaded = true"
            @error="onImageError"
          />
          <image
            v-if="showGoals && png(raster.goal_area_image)"
            :href="raster.goal_area_image"
            :width="pixelsX"
            :height="pixelsY"
            preserveAspectRatio="none"
          />
          <image
            v-if="showTurns && png(raster.turn_area_image)"
            :href="raster.turn_area_image"
            :width="pixelsX"
            :height="pixelsY"
            preserveAspectRatio="none"
          />
        </g>
        <g v-if="loaded">
          <path
            v-if="vehicle && showScan && scan"
            :d="scan"
            :transform="transform(vehicle)"
            class="scan"
            fill="none"
            stroke="#00a6a2"
            stroke-linecap="round"
            stroke-width="3.2"
          />
          <polyline
            v-if="route"
            :points="route"
            fill="none"
            stroke="#245dff"
            stroke-width="3"
            stroke-linejoin="round"
          />
          <g v-for="s in stops" :key="s.name" :transform="'translate(' + sx(s.x) + ' ' + sy(s.y) + ')'">
            <rect
              x="-5"
              y="-5"
              width="10"
              height="10"
              rx="2"
              fill="#7546bd"
              stroke="white"
              stroke-width="2"
            />
            <text
              x="8"
              y="4"
              font-size="12"
              fill="#402272"
              stroke="white"
              stroke-width="3"
              paint-order="stroke"
            >
              {{ s.name }}
            </text>
          </g>
          <g v-if="vehicle" :transform="transform(vehicle)">
            <polygon v-if="outline" :points="outline" fill="#fcb63b60" stroke="#965303" stroke-width="1.5" />
            <path d="M15 0 -9 -8 -5 0 -9 8 Z" fill="#ffae13" stroke="#593500" stroke-width="1.7" />
          </g>
          <g
            v-if="goal"
            :transform="transform(goal)"
            :stroke="goal.space_ok === false ? '#da384c' : '#215fe5'"
            fill="none"
            stroke-width="2.5"
          >
            <circle r="7" fill="white" />
            <path d="M0 0H20M14 -5L20 0L14 5" />
          </g>
          <g v-if="selected" :transform="transform(selected)" fill="none" stroke="#b45309" stroke-width="2.5">
            <polygon
              v-if="mode === 'seed' ? outline : envelope"
              :points="mode === 'seed' ? outline : envelope"
              fill="#fab13424"
              stroke-width="1.5"
              stroke-dasharray="6 3"
            />
            <line
              v-if="gesture?.pick && gesture.length > 30"
              x1="30"
              y1="0"
              :x2="gesture.length"
              y2="0"
              stroke-width="1.5"
              stroke-dasharray="4 3"
            />
            <circle r="11" stroke-dasharray="4 3" />
            <path d="M-5 0H30M22 -6L30 0L22 6M0 -5V5" stroke="white" stroke-width="5" />
            <path d="M-5 0H30M22 -6L30 0L22 6M0 -5V5" />
          </g>
          <g v-if="blocker" :transform="'translate(' + sx(blocker[0]) + ' ' + sy(blocker[1]) + ')'">
            <circle r="7" fill="#d72a41" stroke="white" stroke-width="1.5" />
            <path d="M-3 -3L3 3M-3 3L3 -3" stroke="white" stroke-width="2" />
          </g>
        </g>
      </svg>
      <div v-if="!loaded" class="blank" role="status">
        <MapIcon />
        {{ broken ? '栅格图像无法读取' : state?.loading || raster ? '正在加载车端地图' : '等待车端地图' }}
      </div>
      <template v-else>
        <div class="tools">
          <button
            type="button"
            aria-label="放大地图"
            title="放大地图"
            :disabled="zoom >= 24"
            @click="magnify(1.4)"
          >
            <Plus />
          </button>
          <button
            type="button"
            aria-label="缩小地图"
            title="缩小地图"
            :disabled="zoom <= 1"
            @click="magnify(1 / 1.4)"
          >
            <Minus />
          </button>
          <button type="button" aria-label="适应窗口" title="适应窗口" @click="fit"><Maximize /></button>
          <button v-if="vehicle" type="button" aria-label="车体居中" title="车体居中" @click="centerVehicle">
            <LocateFixed />
          </button>
          <button
            v-if="mode"
            type="button"
            aria-label="平移模式"
            :aria-pressed="hand"
            title="平移模式"
            @click="hand = !hand"
          >
            <Hand />
          </button>
        </div>
        <span class="ruler">
          {{ ruler }} m
          <i :style="{ width: ruler * scale + 'px' }"></i>
        </span>
        <span class="coords" v-if="gesture?.pick">
          {{ gesture.x.toFixed(2) }}, {{ gesture.y.toFixed(2) }} m · {{ degrees(gesture.yaw).toFixed(1) }}°
        </span>
        <span class="coords" v-else-if="pointer">
          X {{ pointer.x.toFixed(2) }} · Y {{ pointer.y.toFixed(2) }} m
        </span>
      </template>
    </div>
    <div v-if="loaded && raster" class="legend">
      <button
        v-if="scan"
        type="button"
        :aria-pressed="showScan"
        title="显示已配准到地图的雷达采样点"
        @click="showScan = !showScan"
      >
        <i style="background: #00a6a2; border-radius: 50%"></i>
        雷达回波
      </button>
      <button
        v-if="png(raster.goal_area_image)"
        type="button"
        :aria-pressed="showGoals"
        title="切换目标参考区，实际朝向和路线以车端规划为准"
        @click="showGoals = !showGoals"
      >
        <i style="background: #18a979"></i>
        目标参考区
      </button>
      <button
        v-if="png(raster.turn_area_image)"
        type="button"
        :aria-pressed="showTurns"
        title="切换原地旋转参考区"
        @click="showTurns = !showTurns"
      >
        <i style="background: #50a8f9"></i>
        旋转区
      </button>
      <span v-if="vehicle">
        <i style="background: #f7a51e"></i>
        车体
      </span>
      <span v-if="stops.length">
        <i style="background: #7546bd"></i>
        工位
      </span>
      <span v-if="route">
        <i style="background: #245dff"></i>
        路径
      </span>
      <span v-if="blocker">
        <i style="background: #d72a41"></i>
        阻挡点
      </span>
      <span v-if="selected">
        <i style="background: #b45309"></i>
        {{ mode === 'seed' ? '初始位姿' : '选点' }}
      </span>
      <span class="guide">
        {{
          picking
            ? mode === 'seed'
              ? '按住车体位置，拖向车头方向'
              : '点击目标，拖动设置朝向'
            : '拖动平移 · 双指或滚轮缩放'
        }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.map-root {
  min-width: 0;
  color: var(--gray);
  font-size: 12px;
  container-type: inline-size;
}
.tracking {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 15px;
  color: #506887;
  background: #f5f8fc;
  border-top: 1px solid var(--line);
}
.tracking strong {
  white-space: nowrap;
  color: #365f9c;
}
.tracking strong::before {
  display: inline-block;
  content: '';
  width: 7px;
  height: 7px;
  background: currentColor;
  margin-right: 6px;
  border-radius: 50%;
}
.tracking.trusted strong {
  color: #067e63;
}
.tracking.failed strong {
  color: #b73d44;
}
.tracking span {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tracking b {
  margin-left: auto;
  color: #354f72;
  font-weight: 500;
}
.viewport {
  position: relative;
  overflow: hidden;
  height: clamp(350px, 50vh, 570px);
  background-color: #e9eff7;
  background-image: radial-gradient(#c1cfe2 0.85px, transparent 1px);
  background-size: 16px 16px;
  border-radius: 8px;
  user-select: none;
}
.chart,
.blank {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.chart {
  touch-action: none;
  cursor: grab;
}
.chart.moving {
  cursor: grabbing;
}
.chart.picking {
  cursor: crosshair;
}
image {
  image-rendering: pixelated;
}
.base {
  filter: contrast(1.2) drop-shadow(0 1px 3px #20335c26);
}
.scan {
  filter: drop-shadow(0 0 0.7px white);
}
.blank {
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 10px;
  pointer-events: none;
  font-size: 14px;
}
.blank svg {
  width: 32px;
  height: 32px;
  color: #8ba6ca;
}
.tools,
.ruler,
.coords {
  position: absolute;
  background: #ffffffed;
  border: 1px solid #d6e0ed;
  box-shadow: 0 2px 8px #20335c0b;
  border-radius: 7px;
  color: #304564;
}
.tools {
  top: 12px;
  right: 12px;
  display: grid;
  overflow: hidden;
}
.tools button {
  width: 34px;
  height: 34px;
}
.tools button + button {
  border-top: 1px solid var(--line);
}
.tools button:hover:not(:disabled),
.tools button[aria-pressed='true'] {
  color: var(--blue);
  background: #e8f1ff;
}
.ruler,
.coords {
  pointer-events: none;
  bottom: 10px;
  padding: 4px 8px;
  font-size: 11px;
}
.ruler {
  left: 10px;
  text-align: center;
}
.ruler i {
  display: block;
  height: 5px;
  border: 1px solid #425981;
  border-top: 0;
}
.coords {
  right: 10px;
}
.legend {
  display: flex;
  align-items: center;
  gap: 7px 12px;
  flex-wrap: wrap;
  padding: 10px 15px 0;
}
.legend i {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 2px;
  margin-right: 5px;
}
.legend button {
  border: 1px solid #cad8eb;
  background: #f7faff;
  border-radius: 5px;
  padding: 3px 7px;
  color: #304564;
}
.legend button[aria-pressed='false'] {
  background: white;
  color: var(--gray);
  border-style: dashed;
}
.legend button[aria-pressed='false'] i {
  opacity: 0.28;
}
.guide {
  margin-left: auto;
}
@container (max-width:480px) {
  .tracking {
    flex-wrap: wrap;
    gap: 4px;
    padding: 8px 12px;
  }
  .tracking span:not(:empty) {
    width: 100%;
    order: 1;
  }
  .coords {
    font-size: 10px;
    right: 5px;
  }
  .ruler {
    left: 5px;
  }
  .tools {
    right: 7px;
    top: 7px;
  }
  .legend {
    padding: 9px 12px 0;
  }
  .guide {
    margin-left: 0;
  }
}
@media (max-width: 600px) {
  .viewport {
    height: clamp(300px, 46vh, 440px);
  }
  .legend {
    gap: 6px 10px;
  }
  .guide {
    margin-left: 0;
  }
}
</style>
