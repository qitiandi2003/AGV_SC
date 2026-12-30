<script setup>
import { computed, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  Plus,
  Minus,
  Maximize,
  Map as MapIcon,
  Hand,
  LocateFixed,
  Crosshair,
  Flag,
  Route,
  Truck,
} from '@lucide/vue'

const props = defineProps({
  map: Object,
  state: Object,
  target: Object,
  mode: String,
  stations: { type: Array, default: () => [] },
  nearby: { type: Array, default: () => [] },
  vehicleLabel: String,
  camera: Object,
  draftOnly: Boolean,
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
const selectable = computed(() => ['goal', 'seed'].includes(props.mode))
const picking = computed(() => selectable.value && !hand.value)
const outside = ref(false)
function chooseTool(pan) {
  abort()
  outside.value = false
  hand.value = pan
}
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
// A new draft must not inherit the previous goal's route or obstacle markers.
const selected = computed(() =>
  props.state?.running && !props.draftOnly
    ? null
    : gesture.value?.pick
      ? gesture.value
      : pose(props.target)
        ? props.target
        : null,
)
const goal = computed(() => {
  if (props.draftOnly) return null
  const g = props.state?.goal,
    p = selected.value
  if (!pose(g) || props.mode === 'seed') return null
  if (!p && !props.state?.running && !props.state?.preview_id) return null
  if (p && ['x', 'y', 'yaw'].some((k) => Math.abs(g[k] - p[k]) > 1e-6)) return null
  return g
})
const blocker = computed(() => {
  const g = goal.value
  return g?.space_ok === false && pair(g.blocker) ? g.blocker : null
})
const stops = computed(() => props.stations?.filter((s) => s && finite(s.x) && finite(s.y)) || [])
const peers = computed(() => props.nearby.filter((n) => pose(n.position)))
const peerRoute = (p) => p.path.map(([x, y]) => sx(x) + ',' + sy(y)).join(' ')
const path = computed(() => {
  if (props.draftOnly) return []
  const s = props.state
  if (
    !raster.value ||
    (!s?.preview_id && !s?.running) ||
    !Array.isArray(s.path) ||
    s.path.length < 2 ||
    !s.path.every(pair)
  )
    return []
  if (!s.running && (props.mode === 'seed' || s.planning || (selected.value && !goal.value))) return []
  return s.path.map(([x, y]) => [sx(x), sy(y)])
})
const route = computed(() => path.value.map(([x, y]) => x + ',' + y).join(' '))
// Arrowheads follow measured screen distances along the actual polyline.
const direction = computed(() => {
  const points = path.value
  if (points.length < 2) return []
  let total = 0
  const lengths = []
  for (let i = 1; i < points.length; i++) {
    const segment = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1])
    lengths.push(segment)
    total += segment
  }
  if (!finite(total) || total < 18) return []
  const interval = total / Math.max(1, Math.min(120, Math.round(total / 84)))
  let cursor = interval / 2
  const arrows = []
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i]
    if (!len) continue
    const [x, y] = points[i],
      dx = points[i + 1][0] - x,
      dy = points[i + 1][1] - y
    for (; cursor < len; cursor += interval) {
      const u = x + (dx * cursor) / len,
        v = y + (dy * cursor) / len
      if (u >= 0 && v >= 0 && u <= width.value && v <= height.value)
        arrows.push('translate(' + u + ' ' + v + ') rotate(' + degrees(Math.atan2(dy, dx)) + ')')
    }
    cursor -= len
  }
  return arrows
})
const marker = computed(() => selected.value || goal.value)
const direct = computed(() => {
  const v = vehicle.value,
    p = selected.value
  return v && p ? Math.hypot(p.x - v.x, p.y - v.y) : null
})
const metres = (n) => (finite(n) && n >= 0 ? n.toFixed(2) + ' m' : '—')
const guide = computed(() => {
  if (outside.value) return '已点到地图外，请在栅格范围内重新选择。'
  if (!picking.value) return selectable.value ? '拖动平移，切回选点后可指定位置' : '拖动平移 · 双指或滚轮缩放'
  if (props.mode === 'seed') return '按住车体位置，向车头方向拖动'
  return '点击选点，按住并拖动指定到达朝向'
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
let pinch = null,
  multi = false,
  wheelFrame = 0,
  wheelTarget = null
function cancelWheel() {
  if (wheelFrame) cancelAnimationFrame(wheelFrame)
  wheelFrame = 0
  wheelTarget = null
}
function abort() {
  cancelWheel()
  multi = false
  pinch = null
  touches.clear()
  pointer.value = gesture.value = null
}
function fit() {
  zoom.value = 1
  panX.value = panY.value = 0
  abort()
  outside.value = false
}
function centerVehicle() {
  if (!vehicle.value || !raster.value) return
  abort()
  const m = raster.value
  panX.value = (m.origin_x + (m.width * m.resolution) / 2 - vehicle.value.x) * scale.value
  panY.value = (vehicle.value.y - m.origin_y - (m.height * m.resolution) / 2) * scale.value
}
function frameTarget() {
  frame(false)
}
function frame(fleet) {
  const m = raster.value,
    end = fleet ? vehicle.value : marker.value
  if (!m || !end || gesture.value) return
  abort()
  let minX = end.x,
    maxX = end.x,
    minY = end.y,
    maxY = end.y
  function include(x, y) {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
  }
  if (vehicle.value) include(vehicle.value.x, vehicle.value.y)
  if (route.value) for (const [x, y] of props.state.path) include(x, y)
  if (fleet) {
    if (marker.value) include(marker.value.x, marker.value.y)
    for (const peer of peers.value) {
      include(peer.position.x, peer.position.y)
      for (const [x, y] of peer.path) include(x, y)
    }
  }
  const span = fleet ? 12 : 2.5
  const fitScale = Math.min(
    (width.value - 116) / Math.max(span, maxX - minX),
    (height.value - 128) / Math.max(span, maxY - minY),
  )
  zoom.value = limitZoom((fitScale * zoom.value) / scale.value)
  offset(
    (m.origin_x + (m.width * m.resolution - minX - maxX) / 2) * scale.value,
    ((minY + maxY - m.height * m.resolution) / 2 - m.origin_y) * scale.value,
  )
}
// The visible map changes chassis layers with the selected controller.
// Preserve only the camera on a matching grid, never a draft or command.
const grid = computed(() => {
  const m = raster.value
  return m && [m.width, m.height, m.resolution, m.origin_x, m.origin_y].join('/')
})
onBeforeUnmount(() => {
  if (!props.camera || !grid.value || !loaded.value || width.value <= 1 || height.value <= 1) return
  props.camera.set(grid.value, {
    zoom: zoom.value,
    x: panX.value / scale.value,
    y: panY.value / scale.value,
  })
})
watch(
  () => loaded.value && width.value > 1 && height.value > 1,
  (ready) => {
    if (!ready) return
    const view = props.camera?.get(grid.value)
    if (view) {
      zoom.value = view.zoom
      offset(view.x * scale.value, view.y * scale.value)
      props.camera.delete(grid.value)
    } else if (props.vehicleLabel && vehicle.value && peers.value.length) frame(true)
  },
)
// A short path can fit entirely behind the two markers at the overview scale.
// Frame it once on receipt, never on subsequent telemetry or manual zoom.
watch(
  () => props.state?.preview_id,
  (id, old) => {
    if (
      !id ||
      id === old ||
      !selected.value ||
      !goal.value ||
      !route.value ||
      !vehicle.value ||
      props.state.running
    )
      return
    if (direct.value * scale.value < 74) frameTarget()
  },
)
let resize
onMounted(() => {
  resize = new ResizeObserver(([entry]) => {
    if (!entry.contentRect.width || !entry.contentRect.height) return
    const previous = scale.value
    width.value = entry.contentRect.width
    height.value = entry.contentRect.height
    // Preserve the world point at the center and the user's zoom across display changes.
    const ratio = scale.value / previous
    abort()
    offset(panX.value * ratio, panY.value * ratio)
  })
  resize.observe(viewport.value)
  window.addEventListener('blur', abort)
})
onUnmounted(() => {
  abort()
  resize?.disconnect()
  window.removeEventListener('blur', abort)
})
watch([() => raster.value?.id, () => raster.value?.image], () => {
  loaded.value = broken.value = false
  fit()
})
watch([() => props.mode, () => props.state?.execution_id, () => props.state?.boot_id], () => {
  chooseTool(false)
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
const limitZoom = (n) => Math.max(1, Math.min(24, n))
function zoomAt(next, anchor) {
  const ratio = next / zoom.value
  const u = anchor ? anchor.u - width.value / 2 : 0
  const v = anchor ? anchor.v - height.value / 2 : 0
  zoom.value = next
  if (next === 1) offset(0, 0)
  else offset(u + (panX.value - u) * ratio, v + (panY.value - v) * ratio)
  pointer.value = null
}
function magnify(factor) {
  if (!raster.value || gesture.value || touches.size) return
  cancelWheel()
  zoomAt(limitZoom(zoom.value * factor))
}
function wheel(e) {
  if (
    !loaded.value ||
    !raster.value ||
    gesture.value ||
    touches.size ||
    e.ctrlKey ||
    e.metaKey ||
    e.shiftKey ||
    !e.deltaY ||
    Math.abs(e.deltaX) >= Math.abs(e.deltaY)
  )
    return
  const current = wheelTarget?.zoom ?? zoom.value
  const pixels = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height.value : 1)
  const next = limitZoom(current * Math.exp(-Math.max(-180, Math.min(180, pixels)) * 0.002))
  // At either zoom limit, leave scrolling to the page.
  if (current === next) return
  e.preventDefault()
  wheelTarget = { zoom: next, anchor: point(e) }
  if (!wheelFrame)
    wheelFrame = requestAnimationFrame(() => {
      zoomAt(wheelTarget.zoom, wheelTarget.anchor)
      wheelFrame = 0
      wheelTarget = null
    })
}
function fingers() {
  const [a, b] = touches.values()
  return { u: (a.u + b.u) / 2, v: (a.v + b.v) / 2, distance: Math.hypot(a.u - b.u, a.v - b.v) }
}
function beginPinch() {
  pinch = touches.size === 2 ? { ...fingers(), zoom: zoom.value, x: panX.value, y: panY.value } : null
}
function updatePinch() {
  if (!pinch || pinch.distance < 4) return beginPinch()
  const center = fingers()
  const next = limitZoom((pinch.zoom * center.distance) / pinch.distance)
  const ratio = next / pinch.zoom
  zoom.value = next
  offset(
    center.u - width.value / 2 + (pinch.x - pinch.u + width.value / 2) * ratio,
    center.v - height.value / 2 + (pinch.y - pinch.v + height.value / 2) * ratio,
  )
}
function down(e) {
  if (!loaded.value || !raster.value || (e.button !== 0 && e.button !== 2)) return
  if (e.pointerType !== 'touch' && (touches.size || gesture.value)) return
  cancelWheel()
  outside.value = false
  const p = point(e)
  e.currentTarget.setPointerCapture(e.pointerId)
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, p)
    if (touches.size > 1 || !e.isPrimary || multi) {
      // Suppress every remaining contact, even when one finger outlives the pinch.
      multi = true
      gesture.value = pointer.value = null
      beginPinch()
      return
    }
  }
  if (!e.isPrimary) return
  const wantsPoint = picking.value && !e.shiftKey && e.button === 0
  gesture.value = {
    ...p,
    id: e.pointerId,
    pick: wantsPoint && p.inside,
    missed: wantsPoint && !p.inside,
    dx: panX.value,
    dy: panY.value,
    yaw: 0,
  }
}
function move(e) {
  if (!loaded.value || !raster.value) return
  const g = gesture.value
  if (g && e.pointerId !== g.id) return
  const p = point(e)
  if (touches.has(e.pointerId)) touches.set(e.pointerId, p)
  if (multi) {
    if (touches.size === 2) updatePinch()
    return
  }
  pointer.value = p.inside ? p : null
  if (!g) return
  const dx = p.u - g.u,
    dy = p.v - g.v
  g.length = Math.hypot(dx, dy)
  if (g.pick) {
    g.yaw = g.length >= 5 ? Math.atan2(-dy, dx) : 0
  } else {
    offset(g.dx + dx, g.dy + dy)
    pointer.value = null
  }
}
function removeTouch(e) {
  if (!touches.delete(e.pointerId) || !multi) return false
  multi = touches.size > 0
  beginPinch()
  return true
}
function up(e) {
  if (removeTouch(e)) return
  const g = gesture.value
  if (!g || g.id !== e.pointerId) return
  move(e)
  gesture.value = null
  if (e.pointerType === 'touch') pointer.value = null
  if (g.missed && g.length < 5) outside.value = true
  if (g.pick && picking.value && loaded.value) emit('pick', { x: g.x, y: g.y, yaw: g.yaw })
}
function lost(e) {
  removeTouch(e)
  if (gesture.value?.id === e.pointerId) gesture.value = null
}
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
    <div v-if="loaded" class="interaction">
      <div v-if="selectable" class="switch-tools" role="group" aria-label="地图操作方式">
        <button
          type="button"
          :aria-pressed="picking"
          :aria-label="mode === 'seed' ? '在地图指定初始位姿' : '选择目标点'"
          @click="chooseTool(false)"
        >
          <Crosshair />
          {{ mode === 'seed' ? '指定初始位姿' : '选择目标点' }}
        </button>
        <button
          type="button"
          :aria-pressed="hand"
          aria-label="平移模式"
          title="平移模式"
          @click="chooseTool(true)"
        >
          <Hand />
          平移
        </button>
      </div>
      <span :class="{ outside }" role="status">{{ guide }}</span>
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
        @pointercancel="lost"
        @lostpointercapture="lost"
        @contextmenu.prevent
        @wheel="wheel"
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
          <g v-if="route" class="planned" fill="none" stroke-linejoin="round" stroke-linecap="round">
            <polyline :points="route" stroke="#fff" stroke-width="7" />
            <polyline :points="route" stroke="#245dff" stroke-width="4" />
            <path
              v-for="(arrow, i) in direction"
              :key="i"
              :transform="arrow"
              d="M-6 -6L6 0L-6 6L-3 0Z"
              fill="#1246ca"
              stroke="#fff"
              stroke-width="1.25"
            />
          </g>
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
          <g v-for="peer in peers" :key="peer.serial" class="other-vehicle" pointer-events="none">
            <polyline
              v-if="peer.path.length"
              :points="peerRoute(peer)"
              fill="none"
              stroke="#a53cba"
              stroke-width="3.5"
              stroke-dasharray="8 5"
            />
            <g :transform="transform(peer.position)">
              <circle
                :r="Math.max(15, peer.radius * scale)"
                fill="#a53cba22"
                stroke="#a53cba"
                stroke-dasharray="4 3"
              />
              <path d="M16 0 -10 -10 -5 0 -10 10 Z" fill="#a53cba" stroke="white" stroke-width="1.8" />
            </g>
            <text class="map-label" :x="sx(peer.position.x)" :y="sy(peer.position.y) + 27" fill="#812795">
              {{ peer.host }}
            </text>
          </g>
          <g v-if="vehicle" :transform="transform(vehicle)" class="current-vehicle">
            <circle r="17" fill="#fff7dc" fill-opacity=".78" stroke="#fff" stroke-width="2" />
            <polygon v-if="outline" :points="outline" fill="#fcb63b60" stroke="#965303" stroke-width="1.5" />
            <path d="M17 0 -10 -10 -6 0 -10 10 Z" fill="#ffae13" stroke="#593500" stroke-width="1.7" />
          </g>
          <text
            v-if="vehicle"
            class="map-label"
            :x="sx(vehicle.x)"
            :y="sy(vehicle.y) < 36 ? sy(vehicle.y) + 31 : sy(vehicle.y) - 22"
            fill="#713d00"
          >
            {{ vehicleLabel || '当前车位' }}
          </text>
          <g
            v-if="goal && !selected"
            :transform="transform(goal)"
            :stroke="goal.space_ok === false ? '#da384c' : '#215fe5'"
            fill="none"
            stroke-width="2.5"
          >
            <circle r="11" fill="white" />
            <path d="M0 0H30M22 -7L30 0L22 7" />
          </g>
          <g
            v-if="selected"
            class="target"
            :transform="transform(selected)"
            fill="none"
            :stroke="goal?.space_ok === false ? '#be1835' : route ? '#1747d4' : '#b45309'"
            stroke-width="2.5"
          >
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
            <circle r="13" stroke="white" stroke-width="5" fill="#ffffffb3" />
            <circle r="13" :stroke-dasharray="route ? 'none' : '4 3'" />
            <path d="M-5 0H30M22 -6L30 0L22 6M0 -5V5" stroke="white" stroke-width="5" />
            <path d="M-5 0H30M22 -6L30 0L22 6M0 -5V5" />
          </g>
          <text
            v-if="marker"
            class="map-label"
            :x="sx(marker.x)"
            :y="sy(marker.y) + 35 > height ? sy(marker.y) - 20 : sy(marker.y) + 31"
            :fill="goal?.space_ok === false ? '#be1835' : selected && !route ? '#964500' : '#1044c4'"
          >
            {{
              mode === 'seed'
                ? '初始位姿'
                : state?.running
                  ? '导航终点'
                  : selected && !route
                    ? '待规划目标'
                    : '目标点'
            }}
          </text>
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
          <button
            v-if="vehicle && peers.length"
            type="button"
            aria-label="聚焦车队"
            title="聚焦车队和规划路线"
            @click="frame(true)"
          >
            <Truck />
          </button>
          <button v-if="vehicle" type="button" aria-label="车体居中" title="车体居中" @click="centerVehicle">
            <LocateFixed />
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
    <div
      v-if="!draftOnly && loaded && raster && (marker || route)"
      class="selection-readout"
      :class="{ planned: route }"
    >
      <template v-if="route">
        <strong>
          <Route />
          {{ state?.running ? '导航中' : '车端已规划' }}
        </strong>
        <span>路径长度 {{ metres(state?.length) }}</span>
        <span v-if="state?.running">剩余 {{ metres(state.remaining) }}</span>
      </template>
      <template v-else-if="selected && mode === 'seed'">
        <strong>
          <Crosshair />
          初始位姿
        </strong>
      </template>
      <template v-else-if="selected">
        <strong>
          <Flag />
          {{ state?.planning ? '等待车端规划' : '已选目标 · 未规划' }}
        </strong>
        <span>直线距离 {{ metres(direct) }}</span>
      </template>
      <template v-if="marker">
        <span>X {{ marker.x.toFixed(2) }} · Y {{ marker.y.toFixed(2) }} m</span>
        <span>{{ mode === 'seed' ? '车头朝向' : '到达朝向' }} {{ degrees(marker.yaw).toFixed(1) }}°</span>
        <button
          v-if="mode !== 'seed' && !gesture"
          type="button"
          class="link frame-target"
          @click="frameTarget"
        >
          <LocateFixed />
          {{ route ? '查看路线' : '聚焦目标' }}
        </button>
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
      <span v-if="peers.length">
        <i style="background: #a53cba"></i>
        其他车辆及路径（参考）
      </span>
      <span v-if="peers.length < nearby.length">部分车辆地图不同或定位失效，已隐藏</span>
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
      <span v-if="selected && !route">
        <i style="background: #b45309"></i>
        {{ mode === 'seed' ? '初始位姿' : '选点' }}
      </span>
      <span class="guide" v-if="picking && !draftOnly">右键或 Shift 拖动平移 · 双指缩放</span>
    </div>
  </div>
</template>

<style scoped>
.frame-target {
  margin-left: auto;
  white-space: nowrap;
}
.map-root {
  min-width: 0;
  color: var(--gray);
  font-size: 12px;
  container-type: inline-size;
}
.interaction,
.selection-readout,
.switch-tools,
.switch-tools button,
.selection-readout strong {
  display: flex;
  align-items: center;
  gap: 7px;
}
.interaction,
.selection-readout {
  flex-wrap: wrap;
  gap: 8px 15px;
  padding: 10px 15px;
  font-size: 13px;
  line-height: 1.5;
}
.interaction {
  color: #506786;
  border-block: 1px solid var(--line);
}
.interaction .outside {
  color: #a0500b;
  font-weight: 600;
}
.switch-tools {
  background: #edf2f9;
  border-radius: 9px;
  padding: 3px;
  gap: 3px;
}
.switch-tools button {
  min-height: 33px;
  padding: 5px 11px;
  justify-content: center;
  font-weight: 600;
  border-radius: 6px;
  white-space: nowrap;
}
.switch-tools button[aria-pressed='true'] {
  color: white;
  background: var(--blue);
  box-shadow: 0 2px 4px #1739771f;
}
.switch-tools button[aria-pressed='false']:hover {
  color: var(--blue);
  background: white;
}
.selection-readout {
  color: #804109;
  background: #fff6e9;
  font-variant-numeric: tabular-nums;
}
.selection-readout.planned {
  color: #164cb3;
  background: #eaf3ff;
}
.selection-readout span {
  white-space: nowrap;
}
.map-label {
  font-weight: 700;
  font-size: 12px;
  text-anchor: middle;
  paint-order: stroke;
  stroke: #fff;
  stroke-width: 4px;
  stroke-linejoin: round;
  pointer-events: none;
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
  height: var(--nav-height, clamp(350px, 50vh, 570px));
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
  .interaction,
  .selection-readout {
    padding: 8px 12px;
    gap: 5px 12px;
    font-size: 12px;
  }
  .switch-tools {
    width: 100%;
  }
  .switch-tools button {
    flex: 1;
    min-height: 36px;
    font-size: 13px;
  }
  .selection-readout strong {
    width: 100%;
  }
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
    height: var(--nav-height, clamp(300px, 46vh, 440px));
  }
  .legend {
    gap: 6px 10px;
  }
  .guide {
    margin-left: 0;
  }
}
</style>
