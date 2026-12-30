<script setup>
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import {
  Box,
  Grid2X2,
  Layers,
  MapPinned,
  RefreshCw,
  Search,
  TriangleAlert,
  Plus,
  Minus,
  Maximize,
} from '@lucide/vue'
import { online, readOnly, stamp } from './store'
import MappingCloud from './MappingCloud.vue'
import { wheelFactor } from './cloud-view.mjs'

const props = defineProps({
  v: Object,
  maps: { type: Array, default: () => [] },
  activeId: String,
  locked: Boolean,
  busy: Boolean,
  locating: Boolean,
  reason: String,
  conversion: Object,
  selectedId: String,
})
const emit = defineEmits(['select', 'load', 'convert'])
const query = ref('')
const kind = ref('grid')
const attempt = ref(0)
const loading = ref(false)
const error = ref('')
const image = ref('')
const zoom = ref(1),
  dx = ref(0),
  dy = ref(0)
let drag
function resetView() {
  drag = null
  zoom.value = 1
  dx.value = dy.value = 0
}
const bound = (x, size) =>
  Math.max((-size * (zoom.value - 1)) / 2, Math.min((size * (zoom.value - 1)) / 2, x))
function scale(factor, x = 0, y = 0) {
  const next = Math.min(12, Math.max(1, zoom.value * factor))
  if (next === zoom.value) return false
  const ratio = next / zoom.value
  zoom.value = next
  const box = gridView.value
  dx.value = bound(x + (dx.value - x) * ratio, box.clientWidth)
  dy.value = bound(y + (dy.value - y) * ratio, box.clientHeight)
  return true
}
const gridView = ref(null)
watch(gridView, (viewport, _, cleanup) => {
  if (!viewport) return
  let previous = 0
  const img = viewport.querySelector('img')
  function updateSize() {
    if (!img?.naturalWidth || !img.naturalHeight) return
    const size = Math.min(viewport.clientWidth / img.naturalWidth, viewport.clientHeight / img.naturalHeight)
    if (!size) return
    if (previous) {
      drag = null
      dx.value = bound((dx.value * size) / previous, viewport.clientWidth)
      dy.value = bound((dy.value * size) / previous, viewport.clientHeight)
    }
    previous = size
  }
  const resize = new ResizeObserver(updateSize)
  img.addEventListener('load', updateSize)
  resize.observe(viewport)
  cleanup(() => {
    img.removeEventListener('load', updateSize)
    resize.disconnect()
  })
})
function wheel(e) {
  if (drag || !e.deltaY || e.ctrlKey || e.metaKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return
  const r = gridView.value.getBoundingClientRect()
  const factor = wheelFactor(e.deltaY, e.deltaMode, r.height)
  if (scale(factor, e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2)) e.preventDefault()
}
function pan(e) {
  if (!drag || drag.id !== e.pointerId) return
  const box = e.currentTarget
  dx.value = bound(drag.x + e.clientX, box.clientWidth)
  dy.value = bound(drag.y + e.clientY, box.clientHeight)
}
function begin(e) {
  if (zoom.value <= 1) return
  e.currentTarget.setPointerCapture(e.pointerId)
  drag = { id: e.pointerId, x: dx.value - e.clientX, y: dy.value - e.clientY }
}
const frame = shallowRef(null)
const cachedCloud = new Map()
const editing = ref(false)
const settings = reactive({ resolution: 0.05, min_z: 0.5, max_z: 2 })
const short = (id) => id?.slice(0, 8) || '—'
const title = (m) => m.map_name || '地图 ' + short(m.id)
const format = (n) => (Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—')
const model = (m) =>
  ({ wheeltec_4ws: '轮趣 T280', agilex_tracer_2: '松灵 TRACER 2.0' })[m.model_id] || m.model_id || '未知车型'
const list = computed(() =>
  props.maps.filter((m) =>
    [title(m), m.id, m.grid?.version, model(m), stamp(m.saved_at)]
      .join(' ')
      .toLowerCase()
      .includes(query.value.trim().toLowerCase()),
  ),
)
const item = computed(() => props.maps.find((m) => m.id === props.selectedId))
const grid = computed(() => item.value?.grid)
const calibration = computed(() => (vehicleModel.value === 'wheeltec_4ws' ? item.value?.calibration : null))
const loaded = computed(() => !!item.value && props.activeId === item.value.id)
const vehicleModel = computed(() => props.v?.expected || props.v?.modelId)
const compatible = computed(
  () =>
    ['wheeltec_4ws', 'agilex_tracer_2'].includes(vehicleModel.value) &&
    item.value?.model_id === vehicleModel.value &&
    item.value.reference === 'base_footprint',
)
const block = computed(() => {
  if (readOnly) return '局域网仅可浏览'
  if (!online.value || !props.v?.key) return '中控连接已断开'
  if (props.conversion?.phase === 'running') return '车端正在转换栅格'
  if (props.busy) return props.reason || '请等待车端作业结束'
  return ''
})
const conversionBlock = computed(() => block.value || (props.locating ? '转换栅格前请先停止定位' : ''))
const conversionNote = computed(() => {
  const c = props.conversion
  if (!c || c.map_id !== item.value?.id) return ''
  return (
    {
      running: '正在转换栅格',
      failed: '转换失败，未发布新版本',
      done: c.version === grid.value?.version ? '新栅格已发布' : '转换完成，等待目录更新',
    }[c.phase] || ''
  )
})
const validation = computed(() => {
  const { resolution, min_z, max_z } = settings
  if (!Number.isFinite(resolution) || resolution < 0.02 || resolution > 0.2)
    return '分辨率范围为 0.02 至 0.20 米 / 格'
  if (!Number.isFinite(min_z) || !Number.isFinite(max_z) || min_z < 0.05 || max_z > 5 || min_z >= max_z)
    return '离地高度应在 0.05 至 5 米之间，且下限小于上限'
  return ''
})
watch(
  [() => props.v?.key, () => item.value?.id, () => grid.value?.version],
  ([key, id], previous) => {
    if (previous[0] !== key || previous[1] !== id || !grid.value?.version)
      kind.value = grid.value?.version ? 'grid' : 'cloud'
    editing.value = false
    const g = grid.value
    Object.assign(settings, {
      resolution: g?.resolution ?? 0.05,
      min_z: g?.min_z ?? 0.5,
      max_z: g?.max_z ?? 2,
    })
  },
  { immediate: true },
)
const url = computed(() => {
  if (!online.value || !props.v?.key || !item.value) return ''
  const params = new URLSearchParams({ key: props.v.key, id: item.value.id, kind: kind.value })
  if (kind.value === 'grid') {
    if (!grid.value?.version) return ''
    params.set('version', grid.value.version)
  }
  return '/api/v1/map-preview?' + params
})
watch(
  [url, attempt],
  async ([src], previous, cleanup) => {
    resetView()
    frame.value = null
    image.value = ''
    error.value = ''
    loading.value = !!src
    if (!src) {
      cachedCloud.clear()
      return
    }
    if (src !== previous[0] && cachedCloud.has(src)) {
      frame.value = cachedCloud.get(src)
      loading.value = false
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)
    const gridMode = kind.value === 'grid'
    let stale = false
    const reader = new FileReader()
    cleanup(() => {
      stale = true
      clearTimeout(timer)
      controller.abort()
      reader.abort()
    })
    try {
      const res = await fetch(src, { signal: controller.signal, cache: 'no-store' })
      if (!res.ok) {
        const detail = await res.json().catch(() => null)
        throw Error(detail?.message || '车端未返回预览，请检查连接或地图版本')
      }
      const data = await res.arrayBuffer()
      if (stale) return
      if (!data.byteLength) throw Error('预览内容为空')
      if (gridMode) {
        // The dashboard allows data: images but excludes blob: URLs.
        const source = await new Promise((resolve, reject) => {
          reader.onload = () => resolve(reader.result)
          reader.onabort = reader.onerror = () => reject(Error('栅格图像无法读取'))
          reader.readAsDataURL(new Blob([data], { type: 'image/png' }))
        })
        if (!stale) image.value = source
      } else {
        frame.value = data
        cachedCloud.set(src, data)
        if (cachedCloud.size > 3) cachedCloud.delete(cachedCloud.keys().next().value)
      }
    } catch (e) {
      if (!stale)
        error.value = controller.signal.aborted
          ? '读取预览超时'
          : e instanceof TypeError
            ? '预览连接中断'
            : e.message
    } finally {
      clearTimeout(timer)
      if (!stale) loading.value = false
    }
  },
  { immediate: true },
)
function load() {
  if (
    !item.value ||
    block.value ||
    !compatible.value ||
    calibration.value?.locationBlock ||
    (loaded.value && props.locating)
  )
    return
  const name = '「' + title(item.value) + ' · ' + short(item.value.id) + '」'
  const prompt = loaded.value
    ? '确认在当前地图' + name + '上开始全局定位？'
    : (props.locating ? '将结束当前定位并清除路径预览。\n' : '') + '确认加载' + name + '并自动开始全局定位？'
  if (
    window.confirm(
      model(item.value) +
        ' · ' +
        props.v.host +
        '\n' +
        prompt +
        '\n请核对车辆和作业区域，保持车辆静止。定位不会启动车辆行驶。',
    )
  )
    emit('load', item.value.id)
}
function convert() {
  if (!item.value || conversionBlock.value || validation.value) return
  const { resolution, min_z, max_z } = settings
  if (
    !window.confirm(
      '确认在车端转换「' +
        title(item.value) +
        '」？\n分辨率 ' +
        resolution +
        ' 米 / 格，离地高度 ' +
        min_z +
        ' 至 ' +
        max_z +
        ' 米。\n转换成功后更新栅格版本，运行地图保持不变。',
    )
  )
    return
  emit('convert', {
    map_id: item.value.id,
    base_version: grid.value?.version ?? '',
    resolution,
    min_z,
    max_z,
  })
  editing.value = false
}
</script>

<template>
  <div class="assets">
    <section class="panel picker">
      <div class="title">
        <h2>
          <Layers />
          已保存地图
        </h2>
        <span>{{ list.length }} / {{ maps.length }}</span>
      </div>
      <div class="search">
        <Search />
        <input type="search" v-model="query" aria-label="搜索地图" placeholder="名称、编号、车型或日期" />
      </div>
      <div class="choices">
        <button
          v-for="m in list"
          :key="m.id"
          class="entry"
          :aria-pressed="selectedId === m.id"
          :disabled="locked"
          @click="emit('select', m.id)"
        >
          <span class="row">
            <strong :title="title(m)">{{ title(m) }}</strong>
            <small v-if="activeId === m.id" class="tag">已加载</small>
            <small v-else-if="m.calibration?.locationBlock" class="tag incompatible">仅预览</small>
          </span>
          <span class="row">
            <time>{{ stamp(m.saved_at) }}</time>
            <code>{{ short(m.id) }}</code>
          </span>
          <span class="row">
            <span>{{ model(m) }}</span>
            <span>{{ m.grid?.version ? '点云 + 栅格' : '仅点云' }}</span>
          </span>
        </button>
        <p v-if="!list.length" class="blank">
          {{ !online ? '中控连接中断' : maps.length ? '未找到匹配的地图' : '车端暂无已保存地图' }}
        </p>
      </div>
    </section>
    <section v-if="item" class="panel detail-card">
      <div class="headline">
        <div class="identity-block">
          <div class="row">
            <h2>{{ title(item) }}</h2>
            <small class="tag" :class="{ browsing: !loaded }">{{ loaded ? '已加载' : '浏览中' }}</small>
          </div>
          <p>{{ model(item) }} · {{ stamp(item.saved_at) }} 保存</p>
        </div>
        <a v-if="loaded && locating" class="btn primary" href="#navigation">
          <MapPinned />
          进入导航选点
        </a>
        <button
          v-else-if="!readOnly"
          class="btn primary"
          :disabled="!!block || !compatible || !!calibration?.locationBlock"
          @click="load"
        >
          <MapPinned />
          {{ loaded ? '使用当前地图定位' : '加载地图并自动定位' }}
        </button>
      </div>
      <div class="preview-bar">
        <div class="modes" role="group" aria-label="预览格式">
          <button :aria-pressed="kind === 'grid'" :disabled="!grid?.version" @click="kind = 'grid'">
            <Grid2X2 />
            栅格
          </button>
          <button :aria-pressed="kind === 'cloud'" @click="kind = 'cloud'">
            <Box />
            点云
          </button>
        </div>
        <a v-if="loaded" class="link" href="#navigation">前往导航查看定位状态</a>
        <span v-else>仅浏览不启动定位</span>
        <button class="icon" title="重新读取预览" :disabled="!url || loading" @click="attempt++">
          <RefreshCw />
        </button>
      </div>
      <div class="canvas-area" :class="{ 'cloud-area': kind === 'cloud' }">
        <p v-if="!online || !v?.key">中控连接已断开，等待恢复</p>
        <p v-else-if="loading" role="status">正在读取{{ kind === 'grid' ? '栅格' : '点云' }}…</p>
        <div v-else-if="error" class="preview-failure" role="alert">
          <p>{{ error }}</p>
          <button class="btn" @click="attempt++">重新读取</button>
        </div>
        <div v-else-if="image" class="grid-viewport" @wheel="wheel">
          <div
            ref="gridView"
            class="grid-pan"
            :class="{ zoomed: zoom > 1 }"
            @pointerdown="begin"
            @pointermove="pan"
            @pointerup="drag = null"
            @lostpointercapture="drag = null"
            @pointercancel="drag = null"
          >
            <img
              :key="image"
              :src="image"
              draggable="false"
              :style="{ transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + zoom + ')' }"
              :alt="title(item) + ' 栅格预览'"
              @error="error = '栅格图像无法解析'"
            />
          </div>
          <div class="grid-tools">
            <button class="icon" title="放大栅格" @click="scale(1.5)" :disabled="zoom >= 12"><Plus /></button>
            <button class="icon" title="缩小栅格" @click="scale(1 / 1.5)" :disabled="zoom <= 1">
              <Minus />
            </button>
            <button class="icon" title="适应窗口" @click="resetView"><Maximize /></button>
          </div>
          <span class="key">
            <i></i>
            空闲
            <i></i>
            占用
            <i></i>
            未知
          </span>
        </div>
        <p v-else-if="!frame">此地图暂无预览</p>
        <KeepAlive :max="3">
          <MappingCloud
            v-if="frame && kind === 'cloud' && online"
            :key="v.key + '|' + item.id"
            :frame="frame"
            :caption="title(item) + ' · ' + v.host"
            :state="{ boot_id: v.key, execution_id: item.id, phase: 'saved' }"
          />
        </KeepAlive>
      </div>
      <dl class="spec">
        <div>
          <dt>地图类型</dt>
          <dd>{{ grid ? '点云 + 栅格' : '仅点云' }}</dd>
        </div>
        <div>
          <dt>参考坐标系</dt>
          <dd>{{ item.reference || '—' }}</dd>
        </div>
        <div>
          <dt>点云文件</dt>
          <dd>{{ Number.isFinite(item.bytes) ? (item.bytes / 1048576).toFixed(2) + ' MiB' : '—' }}</dd>
        </div>
        <div>
          <dt>栅格版本</dt>
          <dd :title="grid?.version">{{ short(grid?.version) }}</dd>
        </div>
        <template v-if="grid">
          <div>
            <dt>栅格尺寸</dt>
            <dd>{{ grid.width }} × {{ grid.height }}</dd>
          </div>
          <div>
            <dt>分辨率</dt>
            <dd>{{ grid.resolution }} m / 格</dd>
          </div>
          <div>
            <dt>空闲格</dt>
            <dd>{{ format(grid.free) }}</dd>
          </div>
          <div>
            <dt>占用格</dt>
            <dd>{{ format(grid.occupied) }}</dd>
          </div>
        </template>
      </dl>
      <details class="more">
        <summary>地图编号与转换信息</summary>
        <p>地图 ID　{{ item.id }}</p>
        <template v-if="grid">
          <p>版本 ID　{{ grid.version }}</p>
          <p>离地高度　{{ grid.min_z }} 至 {{ grid.max_z }} m</p>
          <p v-if="grid.floor_supported && Number.isFinite(grid.floor_rmse)">
            地面拟合均方根误差　{{ (grid.floor_rmse * 1000).toFixed(1) }} mm
          </p>
        </template>
      </details>
      <div class="notices" aria-live="polite">
        <p v-if="!compatible">此地图与当前车型或 base_footprint 坐标系不匹配，无法加载。</p>
        <p v-else-if="calibration?.locationBlock">{{ calibration.locationBlock }}</p>
        <p v-if="!readOnly && compatible && !loaded && !calibration?.locationBlock">
          {{ locating ? '切图会结束原定位并清除路径预览。' : '' }}加载成功后自动定位。
        </p>
        <p v-if="grid && (!grid.floor_supported || grid.free < 50)">
          <TriangleAlert />
          {{ !grid.floor_supported ? '地面观测支撑不足' : '空闲格少于 50 个' }}，请人工核对。
        </p>
        <p v-if="conversionNote">{{ conversionNote }} {{ conversion.message }}</p>
        <p v-if="block && !(conversionNote && conversion?.phase === 'running')">{{ block }}</p>
      </div>
      <template v-if="!readOnly">
        <button
          class="btn"
          :disabled="!editing && !!conversionBlock"
          :title="conversionBlock"
          :aria-expanded="editing"
          @click="editing = !editing"
        >
          {{ editing ? '收起参数' : grid ? '重新转换栅格' : '点云转栅格' }}
        </button>
        <form v-if="editing" class="options" @submit.prevent="convert">
          <label>
            分辨率 (m / 格)
            <input
              type="number"
              required
              step="any"
              min="0.02"
              max="0.20"
              v-model.number="settings.resolution"
            />
          </label>
          <label>
            离地下限 (m)
            <input type="number" required step="any" min="0.05" max="5" v-model.number="settings.min_z" />
          </label>
          <label>
            离地上限 (m)
            <input type="number" required step="any" min="0.05" max="5" v-model.number="settings.max_z" />
          </label>
          <button class="btn primary" :disabled="!!conversionBlock || !!validation">确认转换</button>
          <p v-if="validation" role="alert">{{ validation }}</p>
        </form>
      </template>
    </section>
    <section v-else class="panel blank">
      <MapPinned />
      <p>
        {{ !online ? '等待中控重连' : maps.length ? '选择左侧地图查看资产' : '保存建图结果后可在这里浏览' }}
      </p>
    </section>
  </div>
</template>

<style scoped>
.assets {
  display: grid;
  grid-template-columns: minmax(280px, 27%) minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
.choices {
  display: grid;
  gap: 8px;
  max-height: clamp(360px, 62vh, 760px);
  overflow: auto;
  padding: 0 14px 14px;
}
.entry {
  text-align: left;
  display: grid;
  gap: 8px;
  padding: 13px;
  border: 1px solid var(--line);
  border-radius: 9px;
  color: #506582;
  font-size: 13px;
  min-width: 0;
}
.entry:hover {
  border-color: #91b4fe;
}
.entry[aria-pressed='true'] {
  background: #eff5ff;
  border-color: #5d94ff;
}
.entry strong {
  font-size: 15px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: #172a45;
}
.row,
.headline,
.preview-bar,
.modes,
.modes button {
  display: flex;
  align-items: center;
  gap: 9px;
}
.entry .row,
.headline {
  justify-content: space-between;
}
.entry .row {
  min-width: 0;
}
.tag.incompatible {
  color: #98500b;
  background: #fff1d8;
}
.tag {
  color: #087956;
  background: #dcf7ed;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 12px;
  white-space: nowrap;
}
.browsing {
  color: var(--blue);
  background: #eaf1ff;
}
.detail-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  justify-items: start;
  gap: 14px;
  padding: 18px 20px;
}
.headline,
.preview-bar,
.canvas-area,
.spec,
.options,
.more {
  width: 100%;
}
.identity-block {
  min-width: 0;
  overflow-wrap: anywhere;
}
.identity-block p {
  margin-top: 4px;
}
.preview-bar {
  color: #506582;
  font-size: 13px;
  flex-wrap: wrap;
}
.modes {
  margin-right: auto;
  background: #eef3fb;
  gap: 2px;
  padding: 3px;
  border-radius: 8px;
}
.modes button {
  padding: 7px 12px;
  border-radius: 6px;
  gap: 6px;
  font-weight: 600;
  font-size: 13px;
}
.modes button[aria-pressed='true'] {
  color: var(--blue);
  background: white;
  box-shadow: 0 1px 4px #09246319;
}
.canvas-area {
  display: grid;
  place-items: center;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  overflow: hidden;
  position: relative;
  height: var(--preview-height, clamp(350px, 49vh, 620px));
  background: #f1f5fb;
  border: 1px solid var(--line);
  border-radius: 10px;
}
.canvas-area.cloud-area {
  height: var(--preview-height, clamp(455px, 56vh, 780px));
  border: 0;
}
.grid-pan,
.grid-pan img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  user-select: none;
}
.grid-pan.zoomed {
  cursor: grab;
  touch-action: none;
}
.grid-pan.zoomed img {
  image-rendering: pixelated;
}
.grid-pan.zoomed:active {
  cursor: grabbing;
}
.grid-tools,
.key {
  position: absolute;
  display: flex;
  align-items: center;
  border-radius: 7px;
  background: #fffe;
  box-shadow: 0 1px 6px #172a4521;
  border: 1px solid var(--line);
}
.grid-tools {
  top: 12px;
  right: 12px;
  flex-direction: column;
  padding: 3px;
}
.grid-tools button {
  width: 32px;
  height: 32px;
  color: #234469;
}
.key {
  bottom: 10px;
  left: 10px;
  font-size: 13px;
  color: #233e5b;
  gap: 5px;
  padding: 6px 10px;
  pointer-events: none;
}
.key i {
  display: block;
  width: 12px;
  height: 12px;
  background: white;
  border: 1px solid #adbbcb;
  border-radius: 2px;
}
.key i + i {
  margin-left: 8px;
  background: black;
}
.key i:last-of-type {
  background: #cdcdcd;
}
.canvas-area > :not(p):not(.preview-failure) {
  width: 100%;
  height: 100%;
  min-height: 0;
}
.preview-failure,
.blank {
  display: grid;
  gap: 14px;
  justify-items: center;
  text-align: center;
  place-content: center;
  color: var(--gray);
  padding: 20px;
  min-height: 200px;
}
.spec {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin: 2px 0;
}
dt {
  color: #506582;
  font-size: 13px;
}
dd {
  margin: 5px 0 0;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.more {
  font-size: 13px;
  overflow-wrap: anywhere;
}
.more summary {
  display: list-item;
  color: var(--gray);
  cursor: pointer;
  padding: 3px 0;
}
.notices:empty {
  display: none;
}
.notices p,
.options p {
  color: #935008;
}
.options {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 12px;
}
.options label {
  min-width: 120px;
}
.options p {
  width: 100%;
}
@media (max-width: 960px) {
  .spec {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 800px) {
  .assets {
    grid-template-columns: minmax(0, 1fr);
  }
  .choices {
    max-height: 180px;
    grid-template-columns: minmax(0, 1fr);
  }
  .entry {
    width: 100%;
    padding: 9px 12px;
    gap: 4px;
  }
  .headline {
    flex-wrap: wrap;
  }
  .detail-card {
    padding: 14px;
  }
  .canvas-area {
    height: var(--preview-height, clamp(320px, 46dvh, 510px));
  }
  .canvas-area.cloud-area {
    height: var(--preview-height, clamp(390px, 57dvh, 590px));
  }
}
</style>
