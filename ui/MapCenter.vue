<script setup>
import { computed, ref, shallowRef, watch, onBeforeUnmount } from 'vue'
import {
  Layers,
  ScanLine,
  LocateFixed,
  ArrowRight,
  CircleStop,
  Play,
  MapPin,
  Radio,
  CheckCircle2,
  TriangleAlert,
  Crosshair,
  Compass,
  Navigation,
  Camera,
  FileCheck2,
} from '@lucide/vue'
import { online, readOnly, toast } from './store'
import MapAssets from './MapAssets.vue'
import NavMap from './NavMap.vue'
import MappingCloud from './MappingCloud.vue'
import VehicleWorkbench from './VehicleWorkbench.vue'

const props = defineProps({ v: Object, tab: String })
const emit = defineEmits(['target'])
const tabs = [
  ['maps', '地图资产', Layers],
  ['mapping', '实时建图', ScanLine],
  ['navigation', '导航', Navigation],
]
const feed = shallowRef(null),
  catalog = shallowRef(null),
  image = shallowRef(null),
  cloud = shallowRef(null)
const selected = ref(''),
  name = ref(''),
  error = ref(''),
  pending = ref(''),
  seed = ref(false),
  point = ref(null),
  flow = ref(null)
const nav = computed(() => feed.value?.state)
const vehicleModel = computed(() => props.v.expected || props.v.modelId)
const chassis = computed(() =>
  vehicleModel.value === 'wheeltec_4ws'
    ? 'T280'
    : vehicleModel.value === 'agilex_tracer_2'
      ? 'TRACER 2.0'
      : '',
)
const blocked = computed(() => nav.value?.phase === 'blocked' && nav.value.running === false)
const state = computed(() => catalog.value?.state)
const maps = computed(() => catalog.value?.maps || [])
const active = computed(() => maps.value.find((m) => m.id === nav.value?.map_id && fitsVehicle(m)))
const calibration = computed(() => feed.value?.calibration)
const map = computed(() =>
  image.value?.boot_id === nav.value?.boot_id && image.value?.map?.id === nav.value?.map_id
    ? image.value?.map
    : null,
)
const loc = computed(() => nav.value?.localization || {})
const located = computed(
  () =>
    nav.value?.located === true &&
    loc.value.valid === true &&
    [loc.value.x, loc.value.y, loc.value.yaw].every(Number.isFinite),
)
const locating = computed(
  () => nav.value?.located === true || !['', 'idle', 'failed'].includes(loc.value.phase || ''),
)
const progress = computed(() => {
  if (flow.value?.step === 'stop')
    return flow.value.target ? '正在结束旧定位，准备切换地图' : '正在结束旧定位，准备重新匹配'
  if (flow.value?.step === 'load') return '正在加载地图，导航栅格就绪后将自动定位'
  if (pending.value === 'loc_start') return '正在请求全局定位，请保持车辆静止'
  return ''
})
const navStatus = computed(() => {
  const s = nav.value
  if (!s) return '等待连接'
  if (s.loading) return '加载地图'
  if (s.planning) return '规划中'
  if (s.running) return s.phase === 'stopping' ? '正在停车' : s.phase === 'preparing' ? '准备启动' : '导航中'
  if (point.value && !seed.value && !goalMatches.value) return '目标已选'
  if (blocked.value) return '路径受阻'
  if (s.preview_id) return '路径预览'
  return (
    { arrived: '已到达', cancelled: '已取消', failed: '导航失败', blocked: '路径受阻' }[s.phase] ||
    (located.value ? '可规划' : map.value ? '地图就绪' : '待加载')
  )
})
const recording = computed(() => ['starting', 'aligning', 'mapping', 'stopping'].includes(state.value?.phase))
const converting = computed(() => state.value?.conversion?.phase === 'running')
const current = computed(
  () => map.value?.name || active.value?.map_name || nav.value?.map_id?.slice(0, 8) || '未加载',
)
const mappingPhase = computed(
  () =>
    ({
      idle: '等待建图',
      starting: '正在启动',
      aligning: '传感器对齐',
      mapping: '正在采集',
      stopping: '正在保存',
      saved: '已保存',
      failed: '建图失败',
    })[state.value?.phase] || '等待连接',
)
const locStatus = computed(() =>
  located.value
    ? '定位可信'
    : loc.value.ambiguous
      ? '匹配有歧义'
      : {
          starting: '启动定位',
          loading: '加载地图',
          aligning: '重力对齐',
          searching: '全局搜索',
          confirming: '连续核验',
          tracking: '等待新扫描',
          failed: '定位异常',
        }[loc.value.phase] || '未定位',
)
const fmt = (n, d = 0, unit = '') => (Number.isFinite(n) ? n.toFixed(d) + unit : '—')
const angles = (p) => (p && Number.isFinite(p.yaw) ? fmt((p.yaw * 180) / Math.PI, 1, '°') : '—')
const hold = computed(
  () => !!(nav.value?.running || feed.value?.owner || feed.value?.active || props.v.navigation?.active),
)
const unavailable = computed(() => {
  if (!online.value || !nav.value || !state.value) return '等待主控、建图及导航服务连接'
  if (
    !chassis.value ||
    props.v.catalog?.model?.id !== vehicleModel.value ||
    ['conflict', 'mismatch'].includes(props.v.status)
  )
    return '请核对车机身份和车型'
  if (pending.value || catalog.value?.pending || flow.value) return '等待车端确认'
  if (nav.value.running || nav.value.loading || nav.value.planning) return '请等待导航作业结束'
  if (recording.value || converting.value) return '建图或转换进行中'
  if (!feed.value?.stopped || props.v.catalog?.busy || props.v.detail?.owner !== 0)
    return '请确认实车反馈正常、车辆停稳且控制已释放'
  return ''
})
const loadBlock = computed(() => unavailable.value || (hold.value ? '该车有未完成工单' : ''))
const reason = computed(() => loadBlock.value || (locating.value ? '请先停止定位' : ''))
const pickMode = computed(() => {
  if (
    props.tab !== 'navigation' ||
    !map.value ||
    !online.value ||
    flow.value ||
    pending.value ||
    nav.value?.loading ||
    nav.value?.planning ||
    nav.value?.running
  )
    return ''
  if (seed.value && locating.value && !readOnly) return 'seed'
  return !hold.value && !seed.value ? 'goal' : ''
})
const goalMatches = computed(
  () =>
    !!point.value && ['x', 'y', 'yaw'].every((k) => Math.abs(nav.value?.goal?.[k] - point.value[k]) <= 1e-6),
)
const planBlock = computed(() => {
  if (readOnly) return '当前仅在本页标记。请点击「获取操作权限」后请求规划。'
  if (unavailable.value) return unavailable.value
  if (!located.value) return '等待定位可信后即可规划。'
  if (hold.value) return '该车有未完成工单。'
  return ''
})
function planTarget() {
  if (pickMode.value !== 'goal' || planBlock.value || !point.value) return
  if (!request('plan', point.value)) fail('未发出规划请求，请核对连接。')
}
function transferTarget() {
  if (pickMode.value !== 'goal' || planBlock.value || !point.value) return
  const { boot_id, map_id, execution_id } = nav.value
  emit('target', { key: props.v.key, boot_id, map_id, execution_id, point: { ...point.value } })
}
const invalidName = computed(
  () =>
    [...name.value.trim()].length > 32 ||
    ['.', '..'].includes(name.value.trim()) ||
    /[\\/\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name.value),
)
const canStop = computed(
  () =>
    state.value &&
    online.value &&
    !pending.value &&
    !catalog.value.pending &&
    ['starting', 'mapping', 'aligning'].includes(state.value.phase),
)
let picked = false
function chooseAsset(id) {
  if (flow.value || pending.value === 'select_map') return
  picked = !!id
  selected.value = id
}
let ws,
  retry,
  disposed = false,
  last = 0,
  sent = 0,
  cloudAt = 0
function reset() {
  feed.value = catalog.value = image.value = cloud.value = point.value = flow.value = null
  pending.value = ''
  seed.value = false
}
function request(op, params = {}) {
  const s = nav.value,
    m = state.value
  if (
    readOnly ||
    pending.value ||
    ws?.readyState !== 1 ||
    !online.value ||
    !m ||
    (!s && op !== 'mapping.stop')
  )
    return false
  error.value = ''
  pending.value = op
  sent = performance.now()
  ws.send(
    JSON.stringify({
      op,
      boot_id: s?.boot_id,
      map_id: s?.map_id,
      map_id_context: s?.map_id,
      execution_id: s?.execution_id,
      seq: s?.seq,
      mapping_boot: m.boot_id,
      mapping_session: m.execution_id,
      ...params,
    }),
  )
  return true
}
function fail(message) {
  error.value = message
  flow.value = null
  pending.value = ''
}
function receive(m) {
  if (m.type === 'mapping') {
    const prev = state.value
    if (
      m.state?.execution_id !== prev?.execution_id ||
      m.state?.boot_id !== prev?.boot_id ||
      m.state?.phase === 'idle'
    )
      cloud.value = null
    catalog.value = m
    if (!m.state) {
      if (flow.value) fail('建图服务已断开，已取消后续操作')
      return
    }
    if (maps.value.length && !maps.value.some((t) => t.id === selected.value)) {
      picked = false
      selected.value = maps.value.find((t) => t.id === nav.value?.map_id)?.id || maps.value[0].id
    }
    if (m.state.phase === 'saved' && prev && prev.phase !== 'saved') {
      if (props.tab === 'mapping' && maps.value.some((t) => t.id === m.state.execution_id))
        chooseAsset(m.state.execution_id)
      toast('车端已保存地图，可在地图资产中查看')
    }
    return
  }
  if (m.type === 'result') {
    pending.value = ''
    if (m.error) return fail(m.error)
    if (flow.value && m.op === (flow.value.step === 'stop' ? 'loc_stop' : 'select_map')) flow.value.ack = true
    if (m.op === 'mapping.start') name.value = ''
    if (m.op === 'seed') {
      point.value = null
      seed.value = false
    }
    return
  }
  if (m.type === 'navigation.map') {
    image.value = m
    const f = flow.value
    if (f?.step === 'load' && f.ack && m.boot_id === f.boot && m.map?.id === f.target) f.freshGrid = true
    return
  }
  if (m.type !== 'dispatch') return
  last = performance.now()
  const s = m.state
  if (
    !s ||
    nav.value?.map_id !== s.map_id ||
    nav.value?.execution_id !== s.execution_id ||
    nav.value?.boot_id !== s.boot_id
  ) {
    seed.value = false
    point.value = null
    if (!s || s.map_id !== nav.value?.map_id) image.value = null
  }
  if (!picked && !nav.value && s?.map_id && maps.value.some((t) => t.id === s.map_id))
    selected.value = s.map_id
  feed.value = m
  if (!locating.value) seed.value = false
  if (!seed.value && hold.value) point.value = null
  if (!s) {
    if (flow.value || pending.value) fail('导航连接中断，请重新核对地图和定位状态')
    return
  }
  advance(s)
}
function connect() {
  last = performance.now()
  const socket = (ws = new WebSocket(
    'ws://' + location.host + '/api/v1/navigation?view=maps&key=' + encodeURIComponent(props.v.key),
  ))
  socket.binaryType = 'arraybuffer'
  socket.onmessage = ({ data }) => {
    if (disposed || socket !== ws) return
    if (data instanceof ArrayBuffer) {
      if (recording.value) {
        cloud.value = data
        cloudAt = performance.now()
      }
      return
    }
    receive(JSON.parse(data))
  }
  socket.onerror = () => socket.close()
  socket.onclose = () => {
    if (ws !== socket) return
    reset()
    if (!disposed) retry = setTimeout(connect, 1800)
  }
}
connect()
const timer = setInterval(() => {
  const now = performance.now()
  if (nav.value && now - last > 1500) {
    reset()
    ws.close()
  }
  if (pending.value && now - sent > 4400) fail('未收到车端回执，请核实当前状态。操作不会重发。')
  const f = flow.value
  if (f && now - f.at > (f.step === 'stop' ? 6500 : 45000))
    fail(f.step === 'stop' ? '旧定位会话未如期结束，请核对车端' : '未收到目标地图的导航栅格，未自动定位')
  if (cloud.value && now - cloudAt > 3000) cloud.value = null
}, 400)
function cancelFlow() {
  if (!flow.value) return
  flow.value = null
  error.value = '页面已离开，已取消后续操作。请核对车端地图和定位状态。'
}
function hidden() {
  if (document.hidden) cancelFlow()
}
window.addEventListener('blur', cancelFlow)
document.addEventListener('visibilitychange', hidden)
watch(
  () => props.tab,
  () => {
    if (flow.value) cancelFlow()
    else if (!pending.value && props.tab !== 'navigation') error.value = ''
    seed.value = false
    point.value = null
  },
)
onBeforeUnmount(() => {
  disposed = true
  clearInterval(timer)
  clearTimeout(retry)
  window.removeEventListener('blur', cancelFlow)
  document.removeEventListener('visibilitychange', hidden)
  ws?.close()
})
function startMap() {
  if (
    !reason.value &&
    !invalidName.value &&
    window.confirm('确认车辆停稳，使用 ' + chassis.value + ' 前雷达开始采集新地图？本操作不会驱动车辆。')
  )
    request('mapping.start', { map_name: name.value.trim() })
}
function stopMap() {
  if (canStop.value && window.confirm('结束当前车端建图会话并请求保存？有效帧不足时车端将不生成地图。'))
    request('mapping.stop')
}
// Only a foreground, confirmed operation can progress from stop → load → locate.
function beginFlow(target = '') {
  if (unavailable.value || (target && hold.value) || readOnly) return
  const n = nav.value,
    m = state.value
  const f = {
    step: locating.value ? 'stop' : 'load',
    target,
    tab: props.tab,
    at: performance.now(),
    boot: n.boot_id,
    original: n.map_id,
    session: n.execution_id,
    mappingBoot: m.boot_id,
    mappingSession: m.execution_id,
  }
  flow.value = f
  const sent = f.step === 'stop' ? request('loc_stop') : request('select_map', { id: target })
  if (!sent) fail('操作未发出，请核对车端连接')
}
function advance(s) {
  const f = flow.value
  if (!f) return
  const m = state.value
  if (
    f.boot !== s.boot_id ||
    f.session !== s.execution_id ||
    f.tab !== props.tab ||
    f.mappingBoot !== m?.boot_id ||
    f.mappingSession !== m?.execution_id ||
    document.hidden ||
    !document.hasFocus() ||
    (s.map_id !== f.original && !(f.step === 'load' && s.map_id === f.target))
  )
    return fail('页面、地图或车端会话已变化，已取消后续操作')
  if (!f.ack || pending.value) return
  if (f.step === 'stop') {
    if (loc.value.phase !== 'idle' || s.located) return
  } else {
    if (s.loading) return
    if (s.map_id !== f.target) return fail(s.message || '地图加载失败，未自动定位')
    // The first ready state precedes navigation.map. Never reuse a cached grid.
    if (!f.freshGrid || !map.value) return
  }
  flow.value = null
  const block = f.target ? loadBlock.value : unavailable.value
  if (block || locating.value) return fail('已取消后续操作。' + (block || '车端已有定位会话'))
  if (f.step === 'stop' && f.target) return beginFlow(f.target)
  startLocation()
}
function startLocation() {
  if (calibration.value?.locationBlock) return fail(calibration.value.locationBlock)
  if (!map.value || !fitsVehicle(active.value) || !request('loc_start'))
    return fail('未能发起定位，请核对当前地图与车端连接')
  location.hash = 'navigation'
}
function fitsVehicle(asset) {
  return !!chassis.value && asset?.model_id === vehicleModel.value && asset.reference === 'base_footprint'
}
function load(id) {
  const item = maps.value.find((m) => m.id === id)
  if (loadBlock.value || !id || !fitsVehicle(item) || item.calibration?.locationBlock) return
  if (id === nav.value.map_id && map.value && !locating.value) return startLocation()
  beginFlow(id)
}
function relocate() {
  if (!map.value || unavailable.value || calibration.value?.locationBlock) return
  if (locating.value) {
    if (
      !window.confirm('结束当前定位，清除旧路径并在「' + current.value + '」上重新全局匹配？请保持车辆静止。')
    )
      return
    beginFlow()
  } else startLocation()
}
function stopLoc() {
  if (window.confirm('停止定位并清除当前路径预览？')) request('loc_stop')
}
function toggleSeed() {
  point.value = null
  seed.value = !seed.value
}
</script>

<template>
  <div class="mapbar">
    <div class="sections">
      <a
        v-for="[id, title, icon] in tabs"
        :key="id"
        :href="'#' + id"
        :class="{ chosen: tab === id }"
        :aria-current="tab === id ? 'page' : null"
      >
        <component :is="icon" />
        {{ title }}
        <small v-if="id === 'maps'">{{ maps.length }}</small>
        <i v-if="(id === 'mapping' && recording) || (id === 'navigation' && located)"></i>
      </a>
    </div>
    <span class="using">
      运行地图
      <b>{{ current }}</b>
    </span>
  </div>
  <div v-if="error || !nav || !state || progress" class="alert" :class="{ bad: !!error }" role="status">
    <Radio />
    {{ error || progress || catalog?.note || feed?.note || '正在连接车端地图服务' }}
  </div>
  <MapAssets
    v-if="tab === 'maps'"
    :v="v"
    :maps="maps"
    :selected-id="selected"
    :active-id="nav?.map_id"
    :busy="!!loadBlock"
    :reason="loadBlock"
    :locating="locating"
    :conversion="state?.conversion"
    :locked="!!flow"
    @select="chooseAsset"
    @load="load"
    @convert="request('mapping.convert', $event)"
  />
  <template v-else-if="tab === 'mapping'">
    <div class="layout">
      <section class="panel">
        <div class="title">
          <h2>
            <ScanLine />
            实时点云与轨迹
          </h2>
          <span class="pill" :class="recording ? 'online' : 'pending'">{{ mappingPhase }}</span>
        </div>
        <MappingCloud
          :state="state"
          :frame="cloud"
          :caption="[chassis, state?.map_name, mappingPhase].filter(Boolean).join(' · ')"
        />
        <div class="foot">
          前雷达 LAN1 · FAST-LIO2
          <span>{{ recording ? '切换页面不会停止采集' : '车端采集，手动结束保存' }}</span>
        </div>
      </section>
      <section class="panel">
        <div class="title">
          <h2>
            <Camera />
            建图采集
          </h2>
          <span class="mono">{{ v.host }}</span>
        </div>
        <div class="body">
          <div class="namefield" v-if="recording || readOnly">
            <b>{{ state?.map_name || mappingPhase }}</b>
          </div>
          <label v-else>
            新地图名称
            <input v-model="name" maxlength="64" placeholder="留空时使用车端时间命名" />
          </label>
          <div class="stats">
            <div>
              已采集帧
              <b>{{ fmt(state?.frames) }}</b>
            </div>
            <div>
              点云数量
              <b>{{ fmt(state?.points) }}</b>
            </div>
            <div>
              匹配点数
              <b>{{ fmt(state?.matches) }}</b>
            </div>
            <div>
              计算耗时
              <b>{{ fmt(state?.compute_ms, 1, ' ms') }}</b>
            </div>
            <div>
              高度 Z
              <b>{{ fmt(state?.z, 2, ' m') }}</b>
            </div>
            <div>
              航向
              <b>{{ angles(state) }}</b>
            </div>
          </div>
          <div class="info">
            {{ state?.message || '等待建图状态' }}
            <div v-if="!recording && reason">{{ reason }}</div>
            <div v-if="invalidName">请使用不含路径符号的 32 字以内名称。</div>
          </div>
          <template v-if="!readOnly">
            <button v-if="recording" class="btn stop" :disabled="!canStop" @click="stopMap">
              <CircleStop />
              结束并保存地图
            </button>
            <button v-else class="btn primary" :disabled="!!reason || invalidName" @click="startMap">
              <Play />
              开始建图
            </button>
          </template>
          <a
            v-if="state?.phase === 'saved'"
            href="#maps"
            class="link"
            @click="chooseAsset(state.execution_id)"
          >
            <FileCheck2 />
            查看已保存地图
          </a>
          <a v-else-if="locating" href="#navigation" class="link">
            前往导航
            <ArrowRight />
          </a>
          <p>开始后先保持静止，待车端完成重力对齐。采集过程中由现场人员控制车辆，结束后请核对资产列表。</p>
        </div>
      </section>
    </div>
    <VehicleWorkbench :v="v" :active="hold" />
  </template>
  <template v-else>
    <div class="layout">
      <section class="panel">
        <div class="title">
          <h2>
            <Compass />
            导航地图
            <span class="pill" :class="blocked ? 'warning' : nav?.running || located ? 'online' : 'pending'">
              {{ navStatus }}
            </span>
          </h2>
          <a class="link" href="#maps">
            选择地图
            <ArrowRight />
          </a>
        </div>
        <NavMap
          :state="nav"
          :map="map"
          :mode="pickMode"
          :stations="feed?.stations || []"
          :target="point"
          @pick="point = $event"
        />
        <div class="foot">
          <b>{{ current }}</b>
          <template v-if="point && !seed && !nav?.running">
            <button class="link" :disabled="!!pending || nav?.planning" @click="point = null">
              清除选点
            </button>
            <button v-if="!readOnly" class="btn primary" :disabled="!!planBlock" @click="planTarget">
              <Navigation />
              {{ nav?.planning || pending === 'plan' ? '规划中…' : '请求车端规划' }}
            </button>
            <span v-if="planBlock">{{ planBlock }}</span>
            <span v-else-if="goalMatches && !nav?.preview_id && nav?.goal?.message" role="status">
              {{ nav.goal.message }}
            </span>
          </template>
          <span v-else-if="nav?.running">剩余 {{ fmt(nav.remaining, 2, ' m') }}</span>
          <span v-else-if="nav?.preview_id">路径 {{ fmt(nav.length, 2, ' m') }}</span>
          <span v-else>{{ map ? fmt(map.resolution * 100, 1, ' cm / 格') : '尚无栅格' }}</span>
        </div>
      </section>
      <section class="panel">
        <div class="title">
          <h2>
            <LocateFixed />
            车辆定位
          </h2>
          <span class="pill" :class="located ? 'online' : 'pending'">{{ locStatus }}</span>
        </div>
        <div class="body">
          <div v-if="blocked" class="warnline" role="status">
            <TriangleAlert />
            <div>
              <b>路径受阻</b>
              <div>{{ nav.message || '请在车端核实车辆状态与周围环境。' }}</div>
            </div>
          </div>
          <div class="info" :class="{ ok: located }">
            {{
              nav?.running
                ? nav.message
                : loc.message ||
                  (located
                    ? '当前位姿已确认，请核对车头朝向。'
                    : locating
                      ? '正在匹配地图，请保持车辆静止。'
                      : map
                        ? '当前地图已就绪，请保持车辆静止后开始定位。'
                        : '请先到地图资产加载地图，加载后将自动定位。')
            }}
            <div v-if="unavailable">{{ unavailable }}</div>
          </div>
          <div class="stats">
            <div>
              匹配率
              <b>
                {{ fmt(loc.pairs !== 0 && Number.isFinite(loc.fitness) ? 100 * loc.fitness : null, 1, ' %') }}
              </b>
            </div>
            <div>
              匹配残差
              <b>{{ fmt(loc.pairs !== 0 && Number.isFinite(loc.rmse) ? 100 * loc.rmse : null, 2, ' cm') }}</b>
            </div>
            <div>
              对应点
              <b>{{ fmt(loc.pairs) }}</b>
            </div>
            <div>
              连续确认
              <b>{{ fmt(loc.confirmed) }}</b>
            </div>
          </div>
          <div v-if="located" class="position">
            <CheckCircle2 />
            X {{ fmt(loc.x, 2, ' m') }} · Y {{ fmt(loc.y, 2, ' m') }} · {{ angles(loc) }}
          </div>
          <template v-if="!readOnly">
            <button
              class="btn"
              :class="{ primary: !located }"
              :disabled="!!unavailable || !map || !fitsVehicle(active) || !!calibration?.locationBlock"
              :title="calibration?.locationBlock || undefined"
              @click="relocate"
            >
              <LocateFixed />
              {{ locating ? '全局重定位' : '开始定位' }}
            </button>
            <div class="buttons" v-if="locating">
              <button
                class="btn"
                :disabled="!!unavailable || !map || ['starting', 'loading', 'aligning'].includes(loc.phase)"
                @click="toggleSeed"
              >
                <Crosshair />
                {{ seed ? '取消选点' : '手动指定初始位姿' }}
              </button>
              <button class="btn" :disabled="!!pending || !online || nav?.running || !!flow" @click="stopLoc">
                停止定位
              </button>
            </div>
            <div class="info" v-if="seed && locating">
              在地图按下车体中心，向车头方向拖动。
              <div v-if="point">
                X {{ fmt(point.x, 2, ' m') }} · Y {{ fmt(point.y, 2, ' m') }} · {{ angles(point) }}
              </div>
            </div>
            <button
              v-if="seed && locating"
              class="btn"
              :disabled="!!unavailable || !point"
              @click="request('seed', point)"
            >
              <MapPin />
              提交初始位姿
            </button>
          </template>
          <p v-if="loc.ambiguous">存在多个相似位置。请核对现场环境后手动指定初始位姿。</p>
          <button
            v-if="!readOnly && pickMode === 'goal' && point"
            class="btn"
            :disabled="!!planBlock"
            @click="transferTarget"
          >
            <Navigation />
            带入目标并前往调度
            <ArrowRight />
          </button>
          <a v-else class="btn" :class="{ primary: located }" href="#dispatch">
            <Navigation />
            {{ !readOnly && located && !nav?.running ? '前往调度选点规划' : '查看实车调度' }}
            <ArrowRight />
          </a>
        </div>
      </section>
    </div>
  </template>
</template>
<style scoped>
.mapbar,
.sections,
.sections a,
.foot,
.buttons,
.using,
.position,
.alert,
.warnline {
  display: flex;
  align-items: center;
  gap: 9px;
}
.mapbar,
.foot,
.buttons {
  justify-content: space-between;
  flex-wrap: wrap;
}
.sections {
  border-radius: 11px;
  background: #e5ebf5;
  padding: 4px;
  gap: 4px;
}
.sections a {
  font-size: 15px;
  font-weight: 600;
  color: #435978;
  border-radius: 8px;
  padding: 11px 19px;
  justify-content: center;
}
.sections a.chosen {
  color: #144fc6;
  background: white;
  box-shadow: 0 1px 5px #2544671a;
}
.sections small {
  font-size: 12px;
  padding: 1px 6px;
  border-radius: 5px;
  background: #dae7fe;
}
.sections i {
  width: 7px;
  height: 7px;
  background: #09996d;
  border-radius: 50%;
}
.using,
.foot,
p,
.stats div {
  color: #506585;
  line-height: 1.65;
}
.using b,
.foot b {
  color: #1b3458;
  overflow-wrap: anywhere;
}
.layout {
  display: grid;
  grid-template-columns: minmax(0, 1.8fr) minmax(355px, 1fr);
  gap: 18px;
  align-items: start;
}
.body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 15px;
  padding: 19px 21px;
}
.stats {
  display: grid;
  grid-template-columns: 1fr 1fr;
  background: #f4f7fc;
  border-radius: 10px;
  gap: 14px;
  padding: 16px 18px;
}
.stats b {
  display: block;
  color: #132f54;
  font-size: 19px;
  font-weight: 600;
  line-height: 1.4;
}
.foot {
  padding: 12px 20px;
  border-top: 1px solid var(--line);
}
.body label {
  font-weight: 600;
  display: grid;
  gap: 7px;
}
.body input {
  border: 1px solid #cdd8e8;
  padding: 10px;
  border-radius: 8px;
  width: 100%;
  font-weight: 400;
}
.body .btn {
  height: 41px;
  font-size: 14px;
}
.buttons .btn {
  flex: 1;
}
.info,
.alert,
.warnline {
  background: #eaf2ff;
  line-height: 1.65;
  padding: 12px 15px;
  color: #284f87;
  border-radius: 8px;
  overflow-wrap: anywhere;
}
.info.ok,
.position {
  background: #e7faf1;
  color: #08654f;
}
.warnline,
.alert.bad {
  color: #895214;
  background: #fff3dd;
  align-items: baseline;
}
.stop {
  color: white;
  background: #bd343b;
}
.position {
  padding: 10px;
  border-radius: 8px;
}
.namefield {
  overflow-wrap: anywhere;
}
@media (max-width: 940px) {
  .layout {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 690px) {
  .sections {
    width: 100%;
    justify-content: space-between;
  }
  .sections a {
    padding: 10px 4px;
    font-size: 14px;
    flex: 1;
    gap: 5px;
    white-space: nowrap;
  }
  .sections svg,
  .sections small {
    display: none;
  }
  .using {
    font-size: 13px;
    margin: 0 3px;
  }
  .body {
    padding: 15px;
  }
  .foot {
    font-size: 13px;
  }
}
</style>
