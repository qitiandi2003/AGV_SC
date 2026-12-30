<script setup>
import { ref, shallowRef, computed, onBeforeUnmount, watch } from 'vue'
import {
  Route,
  LocateFixed,
  MapPin,
  Navigation,
  OctagonPause,
  TriangleAlert,
  Radio,
  ChevronRight,
  MapPinned,
  Layers,
  ScanLine,
} from '@lucide/vue'
import { online, orders, readOnly, toast, num, modelName, send as submitOrder, busy } from './store'
import NavMap from './NavMap.vue'
import VehicleWorkbench from './VehicleWorkbench.vue'

const props = defineProps({
  v: Object,
  initialOrder: Number,
  initialTarget: Object,
  planRequest: Object,
  fleet: Boolean,
  focused: Boolean,
  camera: Object,
})
const emit = defineEmits(['create', 'created', 'consumed', 'owning', 'planConsumed'])
let requestedPlan
watch(
  () => props.planRequest,
  (intent) => {
    if (!intent) return
    requestedPlan = intent
    emit('planConsumed')
  },
  { immediate: true },
)
let draft = props.initialTarget
const snapshot = shallowRef(null),
  image = shallowRef(null),
  point = ref(null),
  mode = ref('goal'),
  name = ref(''),
  orderId = ref(props.initialOrder || 0),
  awaitingOrder = ref(props.initialOrder || 0),
  error = ref(''),
  pending = ref(''),
  confirming = ref('')
const s = computed(() => snapshot.value?.state)
const model = computed(() => props.v.expected || props.v.modelId)
const calibration = computed(() => snapshot.value?.calibration)
const previewOnly = computed(() => !!calibration.value?.startBlock)
const tracer = computed(() => model.value === 'agilex_tracer_2')
const vehicleName = computed(() => props.v.catalog?.model?.name || modelName(model.value))
const obstructed = computed(() => online.value && s.value?.running === false && s.value.phase === 'blocked')
const map = computed(() =>
  image.value?.boot_id === s.value?.boot_id && image.value?.map?.id === s.value?.map_id
    ? image.value?.map
    : null,
)
const current = computed(() =>
  s.value?.maps?.find(
    (m) => m.id === s.value.map_id && m.model_id === model.value && m.reference === 'base_footprint',
  ),
)
const mapName = computed(() => map.value?.name || current.value?.map_name || s.value?.map_id || '尚未加载')
const mapBusy = computed(() => !!snapshot.value?.mapBusy)
const navigating = computed(
  () => !!(s.value?.running || snapshot.value?.owner || pending.value === 'nav_start'),
)
const loc = computed(() => s.value?.localization)
const locating = computed(
  () => s.value?.located === true || (!!loc.value?.phase && !['idle', 'failed'].includes(loc.value.phase)),
)
const trusted = computed(() => {
  const p = loc.value
  return s.value?.located === true && p?.valid === true && [p.x, p.y, p.yaw].every(Number.isFinite)
})
const locationSummary = computed(() => {
  const p = loc.value
  if (!trusted.value) {
    if (!s.value) return '等待连接'
    if (p?.phase === 'failed') return '定位失败'
    if (p?.phase === 'tracking') return '位姿待确认'
    return locating.value ? '定位中' : '尚未定位'
  }
  const quality = []
  if (Number.isFinite(p.fitness)) quality.push('匹配 ' + (p.fitness * 100).toFixed(1) + '%')
  if (Number.isFinite(p.rmse)) quality.push('残差 ' + (p.rmse * 100).toFixed(1) + ' cm')
  return quality.join(' · ') || '已确认位姿'
})
const stations = computed(() => snapshot.value?.stations || [])
const queue = computed(() =>
  orders.value.filter(
    (j) =>
      !j.cancelled &&
      !j.done &&
      (!j.auto || j.target) &&
      (!j.model || j.model === model.value) &&
      (!j.target || j.target === props.v.id) &&
      (!j.run || j.run.serial === props.v.id),
  ),
)
const job = computed(() => queue.value.find((j) => j.id === (snapshot.value?.active || orderId.value)))
const drop = computed(() => job.value?.run?.state === 'pickup_done' || job.value?.run?.leg === 'drop')
const route = computed(() => job.value?.route)
const wrongMap = computed(() => route.value && route.value.map !== s.value?.map_id)
const routeProgress = computed(() =>
  route.value
    ? '第 ' +
      (route.value.completed + 1) +
      ' / ' +
      route.value.names.length +
      ' 站 · ' +
      route.value.names[route.value.completed]
    : '',
)
const itinerary = (j) =>
  j.route ? j.route.names.length + ' 站 · ' + j.route.names.join(' → ') : j.src + ' → ' + j.dst
const dest = computed(() =>
  route.value ? route.value.names[route.value.completed] : drop.value ? job.value.dst : job.value?.src,
)
const target = computed(() =>
  mode.value === 'seed' || !job.value
    ? point.value
    : wrongMap.value
      ? null
      : route.value?.current || stations.value.find((t) => t.name === dest.value),
)
const missing = computed(
  () =>
    job.value &&
    !route.value?.current &&
    (route.value?.names || [job.value.src, job.value.dst])
      .filter((n) => !stations.value.some((t) => t.name === n))
      .join('、'),
)
const pendingOperation = computed(
  () =>
    readOnly ||
    !online.value ||
    !s.value ||
    pending.value ||
    navigating.value ||
    s.value.loading ||
    s.value.planning,
)
const locked = computed(() => !!pendingOperation.value || mapBusy.value)
const active = computed(() => !!(navigating.value || snapshot.value?.active || props.v.navigation?.active))
const preview = computed(() => {
  const p = snapshot.value?.preview
  if (
    !p ||
    p.order?.id !== job.value?.id ||
    p.order?.rev !== job.value?.rev ||
    mode.value !== 'goal' ||
    !target.value
  )
    return null
  return ['x', 'y', 'yaw'].every((k) => p.point?.[k] === target.value[k]) ? p : null
})
const reviewRequired = computed(() => job.value?.run?.state === 'review')
const retained = computed(() => !!snapshot.value?.active && !job.value)
const ready = computed(
  () =>
    !!preview.value &&
    !snapshot.value.block &&
    !previewOnly.value &&
    (!obstructed.value || s.value.can_start === true) &&
    trusted.value &&
    !locked.value &&
    !reviewRequired.value &&
    !retained.value &&
    snapshot.value.stopped === true,
)
const canPlan = computed(
  () =>
    !locked.value &&
    !missing.value &&
    !!target.value &&
    trusted.value &&
    !!map.value &&
    snapshot.value.stopped === true &&
    !reviewRequired.value &&
    !retained.value,
)
const showPoint = (p) =>
  p && [p.x, p.y, p.yaw].every(Number.isFinite)
    ? [
        'X ' + p.x.toFixed(2) + ' m',
        'Y ' + p.y.toFixed(2) + ' m',
        Math.round((p.yaw * 180) / Math.PI) + '°',
      ].join(' · ')
    : '未选点'
const phase = computed(
  () =>
    ({
      idle: '待命',
      preparing: '申请控制',
      settling: '确认停稳',
      recovering: '车端定位恢复',
      tracking: '导航中',
      stopping: '停车中',
      arrived: '已到达',
      cancelled: '已取消',
      failed: '执行失败',
      blocked: '路径受阻',
    })[s.value?.phase] || '等待连接',
)
const step = computed(() => {
  const nav = s.value,
    snap = snapshot.value
  if (!online.value || !nav) return ['等待连接', snap?.note || '正在同步车端地图和导航状态']
  if (navigating.value)
    return [
      nav.running ? phase.value : '等待车端确认',
      snap.owner || pending.value === 'nav_start'
        ? '保持页面在前台，失焦将中断导航。'
        : '其他终端正在执行，请在原终端操作。',
    ]
  if (obstructed.value && !preview.value && !nav.planning && !pending.value)
    return [
      '路径受阻',
      readOnly
        ? '请通知现场人员复核停车状态。'
        : reviewRequired.value
          ? '请现场复核停车状态和受阻路段，复核后再规划。'
          : '请现场核实车辆已停稳、检查地图及受阻路段，再重新选点规划。',
    ]
  if (readOnly) return ['浏览模式', '可在地图上标记目标。请点击「获取操作权限」后请求规划。']
  if (mapBusy.value) return ['调度暂停', '等待建图或转换完成']
  if (nav.loading) return ['加载地图', '正在接收车端栅格']
  if (pending.value || nav.planning)
    return [
      nav.planning || pending.value === 'plan' ? '路径规划中' : '等待操作确认',
      '等待车端返回结果，请勿重复操作。',
    ]
  if (retained.value) return ['工单已保留', '正在核对工单 #' + snap.active + ' 的执行状态']
  if (awaitingOrder.value) return ['同步工单', '正在读取工单 #' + awaitingOrder.value + '，收到后自动选中。']
  if (reviewRequired.value) return ['待现场复核', '请核对停车状态和交接进度，复核后重新规划。']
  if (!map.value) return ['等待地图', '在地图中心加载地图，加载成功后自动开始定位。']
  if (wrongMap.value) return ['地图不匹配', '请在地图中心加载工单地图「' + route.value.mapName + '」。']
  if (mode.value === 'seed')
    return [
      '校正定位',
      point.value ? '核对实车位置和车头朝向，再提交初始位姿。' : '在地图实车位置按下，向车头方向拖动。',
    ]
  if (missing.value) return ['工位缺失', '切换到单点导航，在当前地图登记 ' + missing.value + '。']
  if (!trusted.value)
    return [
      '等待定位',
      locating.value
        ? loc.value?.message || '等待定位可信，或在地图指定初始位姿。'
        : '请先开始定位，确认实车位置后再规划。',
    ]
  if (!target.value) return ['选择目标', '点击地图并拖动设置到达朝向，或选择已登记工位。']
  if (!snap.stopped)
    return [
      '等待停稳',
      tracer.value
        ? '请核实实车速度及左右轮转速，停稳后再操作。'
        : '请核实实车反馈与三轴速度，停稳后再操作。',
    ]
  if (confirming.value) return ['启动前复核', '核对本段目的地、朝向和现场通行条件。']
  if (preview.value && previewOnly.value)
    return ['路径预览', nav.start_block_reason || snap.block || '可查看规划路线，自动行驶待复核。']
  if (preview.value)
    return ready.value
      ? ['路径已生成', '核对地图上的蓝色路径和终点，再复核启动。']
      : ['暂不可启动', snap.block || '请等待车端确认执行条件。']
  if (job.value?.run?.state === 'pickup_done')
    return route.value
      ? [
          '到站停稳',
          '已到达 ' +
            route.value.names[route.value.completed - 1] +
            '，请核对现场后规划至 ' +
            dest.value +
            '。',
        ]
      : ['等待交接', '已到起点。完成现场交接后再规划至终点。']
  return [
    '等待规划',
    previewOnly.value
      ? '目标已选。可请求车端规划并查看路径。'
      : '目标已选。请求车端规划只生成预览，行驶需另行确认。',
  ]
})
const blocker = computed(() => {
  const text = snapshot.value?.block
  if (
    navigating.value ||
    !s.value ||
    !map.value ||
    !text ||
    text === step.value[1] ||
    text === calibration.value?.startBlock ||
    (!preview.value && text === '等待有效路径预览') ||
    (!trusted.value && text === '请先完成定位')
  )
    return ''
  return text
})
const selectedStation = computed(() => {
  const p = point.value
  return mode.value === 'goal' &&
    !job.value &&
    p?.name &&
    stations.value.some((t) => t.name === p.name && t.x === p.x && t.y === p.y && t.yaw === p.yaw)
    ? p.name
    : ''
})
function createOrder() {
  const initial =
    !job.value && mode.value === 'goal' && point.value && map.value
      ? { serial: props.v.id, map: map.value.id, boot: s.value.boot_id, point: { ...point.value } }
      : null
  emit('create', { vehicle: props.v, initial })
}
const submittingAuto = ref(false)
async function autoSelect() {
  if (
    !props.focused ||
    !props.fleet ||
    locked.value ||
    !point.value ||
    !map.value ||
    active.value ||
    job.value ||
    mode.value !== 'goal' ||
    submittingAuto.value ||
    busy.value
  )
    return
  const { x, y, yaw } = point.value
  const station = selectedStation.value
  const temp = stations.value.map((t) => t.name)
  let title = name.value.trim() || '临时目标'
  if (!station && temp.includes(title)) {
    if (name.value.trim()) return toast('名称与已保存工位重复，请更换名称或清空。')
    let i = 1
    while (temp.includes(title)) title = '临时目标 ' + i++
  }
  submittingAuto.value = true
  try {
    const result = await submitOrder('orders', {
      target: props.v.id,
      model: model.value,
      priority: 2,
      route: {
        auto: true,
        map: map.value.id,
        points: [{ x, y, yaw, name: station || title, temporary: !station }],
      },
    })
    if (result?.order_id && !disposed && props.focused)
      emit('created', { id: result.order_id, auto: true, planNow: true })
  } finally {
    submittingAuto.value = false
  }
}
function chooseOrder() {
  if (locked.value || snapshot.value?.active || !queue.value.length) return
  awaitingOrder.value = 0
  mode.value = 'goal'
  confirming.value = ''
  point.value = null
  name.value = ''
  orderId.value = job.value?.id || queue.value[0].id
}
let socket,
  retry,
  last = 0,
  disposed = false,
  sent = 0
function send(op, data = {}) {
  const t = s.value
  if (!t || readOnly || socket?.readyState !== 1) return
  if (!['leave', 'heartbeat', 'nav_cancel'].includes(op)) {
    if (!online.value || performance.now() - last > 400 || pending.value) return
    if (op !== 'loc_stop' && mapBusy.value) return
    if (op === 'nav_start' && (!ready.value || !document.hasFocus() || document.hidden)) return
    pending.value = op
    sent = performance.now()
    error.value = ''
  }
  const { boot_id, map_id, execution_id, seq } = t
  socket.send(JSON.stringify({ ...data, op, boot_id, map_id, execution_id, seq }))
}
function leave() {
  requestedPlan = null
  confirming.value = ''
  if (snapshot.value?.owner || pending.value === 'nav_start') send('leave')
}
function hidden() {
  if (document.hidden) leave()
}
function clear() {
  requestedPlan = null
  snapshot.value = image.value = point.value = null
  confirming.value = pending.value = ''
}
function connect() {
  const ws = (socket = new WebSocket(
    'ws://' + location.host + '/api/v1/navigation?key=' + encodeURIComponent(props.v.key),
  ))
  last = performance.now()
  ws.onmessage = ({ data }) => {
    if (socket !== ws) return
    const m = JSON.parse(data)
    if (m.type === 'result') {
      pending.value = ''
      error.value = m.error || ''
      if (!m.error && m.op === 'seed') {
        mode.value = 'goal'
        point.value = null
        toast('已提交初始位姿，等待车端确认定位')
      }
      if (!m.error && m.op === 'save') {
        toast('已保存地图工位')
        name.value = ''
      }
      if (!m.error && m.op === 'remove') {
        toast('已移除工位')
        point.value = null
        name.value = ''
      }
      return
    }
    if (m.type === 'navigation.map') {
      image.value = m
      return
    }
    if (m.type !== 'dispatch') return
    last = performance.now()
    if (
      m.state?.map_id !== s.value?.map_id ||
      m.state?.boot_id !== s.value?.boot_id ||
      m.state?.execution_id !== s.value?.execution_id
    ) {
      point.value = null
      name.value = ''
      confirming.value = ''
      mode.value = 'goal'
    }
    if (!m.state) {
      clear()
    }
    if (m.active) {
      awaitingOrder.value = 0
      orderId.value = m.active
    }
    snapshot.value = m
    if (draft) {
      const t = draft
      draft = null
      emit('consumed')
      if (
        !readOnly &&
        !m.active &&
        !awaitingOrder.value &&
        !m.mapBusy &&
        m.stopped &&
        !m.state?.running &&
        trusted.value &&
        props.v.key === t.key &&
        m.state.boot_id === t.boot_id &&
        m.state.map_id === t.map_id &&
        m.state.execution_id === t.execution_id
      )
        selectPoint(t.point)
      else error.value = '车辆、地图或定位状态已变化，请重新选择导航目标'
    }
  }
  ws.onerror = () => ws.close()
  ws.onclose = () => {
    if (socket !== ws) return
    clear()
    if (!disposed) retry = setTimeout(connect, 1800)
  }
}
connect()
const timer = setInterval(() => {
  const now = performance.now()
  if (now - last > 1200 && s.value) {
    leave()
    clear()
    socket?.close()
    return
  }
  if (pending.value && now - sent > 3500) {
    pending.value = ''
    error.value = '未收到操作确认，请核实车端状态'
  }
  if (!online.value || !document.hasFocus() || document.hidden) leave()
  else if (snapshot.value?.owner && now - last < 350) send('heartbeat')
}, 130)
window.addEventListener('blur', leave)
window.addEventListener('pagehide', leave)
document.addEventListener('visibilitychange', hidden)
onBeforeUnmount(() => {
  disposed = true
  leave()
  emit('owning', false)
  clearInterval(timer)
  clearTimeout(retry)
  socket?.close()
  window.removeEventListener('blur', leave)
  window.removeEventListener('pagehide', leave)
  document.removeEventListener('visibilitychange', hidden)
})
watch(
  () => !!(snapshot.value?.owner || pending.value === 'nav_start'),
  (value) => emit('owning', value),
)
watch(
  () => props.initialOrder,
  (id) => {
    if (!id || readOnly || active.value) return
    confirming.value = ''
    mode.value = 'goal'
    point.value = null
    name.value = ''
    awaitingOrder.value = orderId.value = id
  },
)
// The order response and the next SSE snapshot can arrive in either order.
watch(
  [orders, awaitingOrder, queue],
  () => {
    const id = awaitingOrder.value
    if (!id || !orders.value.some((j) => j.id === id)) return
    if (!queue.value.some((j) => j.id === id)) {
      orderId.value = 0
      error.value = '工单 #' + id + ' 不适用于当前车机，或已结束。'
    }
    awaitingOrder.value = 0
  },
  { immediate: true },
)
watch(ready, (v) => {
  if (!v) confirming.value = ''
})
watch(
  () => props.focused,
  () => {
    confirming.value = ''
  },
)
watch(
  () => preview.value?.id,
  () => {
    confirming.value = ''
  },
)
watch(
  () => job.value?.id,
  () => {
    confirming.value = ''
    point.value = null
    name.value = ''
    mode.value = 'goal'
  },
  { flush: 'sync' },
)
function selectPoint(t = null) {
  awaitingOrder.value = 0
  orderId.value = 0
  mode.value = 'goal'
  point.value = t
  name.value = t?.name || ''
  confirming.value = ''
}
function chooseSeed() {
  point.value = null
  name.value = ''
  confirming.value = ''
  mode.value = mode.value === 'seed' ? 'goal' : 'seed'
}
function seed() {
  send('seed', point.value)
}
function pick(p) {
  confirming.value = ''
  point.value = p
  name.value = p?.name || ''
}
function plan() {
  requestedPlan = null
  if (!canPlan.value || confirming.value) return
  const j = job.value
  send('plan', j ? { order: { id: j.id, rev: j.rev } } : target.value)
}
// Only an explicit planning click can request one preview. Never replay after reconnection.
watch([job, map, snapshot], () => {
  const intent = requestedPlan
  if (!intent || !s.value || !map.value || !job.value) return
  requestedPlan = null
  if (
    performance.now() - intent.at > 3500 ||
    document.hidden ||
    !document.hasFocus() ||
    (props.fleet && !props.focused) ||
    props.v.id !== intent.serial ||
    job.value.id !== intent.id ||
    job.value.rev !== intent.rev ||
    route.value?.map !== intent.map ||
    wrongMap.value ||
    !canPlan.value ||
    mode.value !== 'goal'
  ) {
    error.value = '当前条件未满足，未自动规划。请核对车辆、地图、定位和工单状态。'
    return
  }
  plan()
})
function start() {
  if (ready.value && confirming.value === preview.value.id)
    send('nav_start', { preview_id: confirming.value, confirm: true })
  confirming.value = ''
}
function review() {
  const { id, rev } = job.value
  if (
    window.confirm('请在现场核对车辆、货物与任务进度，确认该车已停稳且没有其他端执行。复核后仍需重新规划。')
  )
    send('review', { id, rev, confirm: true })
}
function remove(t) {
  if (window.confirm('确认从当前地图移除工位「' + t.name + '」？')) send('remove', { name: t.name })
}
function planHead() {
  const id = props.v.navigation?.traffic?.next
  const first = queue.value.find((j) => j.id === id && j.route && j.route.map === map.value?.id)
  if (
    !first ||
    locked.value ||
    confirming.value ||
    first.run?.state === 'review' ||
    (first.run && !['ready', 'pickup_done'].includes(first.run.state)) ||
    !trusted.value ||
    !snapshot.value?.stopped ||
    performance.now() - last > 400
  )
    return false
  selectPoint()
  orderId.value = id
  if (job.value?.id !== id || !canPlan.value) return false
  plan()
  return pending.value === 'plan'
}
function requestStop() {
  if (snapshot.value?.owner) send('nav_cancel')
  else if (pending.value === 'nav_start') leave()
}
defineExpose({ planHead, requestStop })
</script>
<template>
  <VehicleWorkbench v-if="!fleet" :v="v" :active="active || mapBusy" />
  <div class="desk">
    <section class="panel chart">
      <div class="title map-title">
        <h2>
          <MapPinned />
          {{ fleet ? '车队地图' : '导航地图' }}
          <span :title="mapName">{{ mapName }}</span>
        </h2>
        <span class="pill" :class="s ? 'online' : 'offline'">{{ s ? '导航服务在线' : '等待导航服务' }}</span>
      </div>
      <div class="map-tools" v-if="!navigating && !fleet">
        <div class="map-links" role="group" aria-label="地图与导航">
          <a href="#maps" class="btn" title="在地图中心选择地图，加载成功后自动开始全局定位">
            <Layers />
            地图中心
          </a>
          <a href="#mapping" class="btn">
            <ScanLine />
            实时建图
          </a>
          <a v-if="!mapBusy" href="#navigation" class="btn" title="查看当前地图和定位状态">
            <Navigation />
            导航
          </a>
          <span v-else class="inactive" title="建图或转换结束后可使用导航">
            <Navigation />
            导航
          </span>
        </div>
        <span class="map-busy" v-if="mapBusy">建图或转换进行中，完成后可继续调度。</span>
      </div>
      <NavMap
        v-if="!fleet || focused"
        :camera="camera"
        :map="map"
        :state="s"
        :nearby="snapshot?.nearby"
        :vehicle-label="fleet ? v.host : ''"
        :target="target"
        :mode="
          !map ||
          !online ||
          navigating ||
          s?.loading ||
          s?.planning ||
          pending ||
          confirming ||
          retained ||
          awaitingOrder ||
          (job && mode === 'goal')
            ? ''
            : mode
        "
        :stations="stations"
        @pick="pick"
      />
      <div class="mapinfo" v-if="map">
        <span>{{ map.resolution * 100 }} cm / 格 · 可选目标 {{ map.goal_cells ?? '—' }} 格</span>
        <span v-if="!navigating && target && !readOnly && !preview && s?.path?.length">
          请为当前目标重新规划
        </span>
      </div>
      <div class="callout" v-if="current && map?.goal_cells === 0">
        <TriangleAlert />
        <div>
          <strong>导航启动受限</strong>
          <div>地图没有可用目标区，请补采覆盖工位和通道的地面地图。</div>
        </div>
      </div>
    </section>
    <section class="panel controls">
      <div class="title">
        <h2>
          <Route />
          任务控制
        </h2>
        <span
          class="pill"
          :class="
            obstructed
              ? 'warning'
              : s?.running || ready
                ? 'online'
                : reviewRequired || error
                  ? 'warning'
                  : 'pending'
          "
        >
          {{ step[0] }}
        </span>
      </div>
      <div class="content">
        <div class="row ident">
          <b>{{ vehicleName }}</b>
          <span class="mono">{{ v.id || v.host }}</span>
        </div>
        <div class="tele">
          <div>
            电压
            <b>{{ online && v.detail?.voltage != null ? v.detail.voltage + ' V' : '—' }}</b>
          </div>
          <div>
            纵向速度
            <b>{{ online && v.detail?.vx != null ? num(v.detail.vx, 1000) + ' m/s' : '—' }}</b>
          </div>
          <div>
            剩余距离
            <b>{{ s?.running && Number.isFinite(s.remaining) ? s.remaining.toFixed(2) + ' m' : '—' }}</b>
          </div>
        </div>
        <button v-if="snapshot?.owner && !readOnly" class="btn stop" @click="send('nav_cancel')">
          <OctagonPause />
          取消导航并请求停车
        </button>
        <div class="status" :class="{ attention: navigating || reviewRequired || obstructed }" role="status">
          <TriangleAlert v-if="obstructed" />
          <Radio v-else />
          <div>
            <strong v-if="obstructed" role="alert">
              车端报告路径受阻 · {{ s.message || '请核实现场停车状态' }}
            </strong>
            <div>{{ step[1] }}</div>
            <div class="blocked" v-if="blocker && (!obstructed || blocker !== s.message)">
              启动限制 · {{ blocker }}
            </div>
            <div
              v-if="
                !obstructed &&
                s &&
                snapshot.note &&
                snapshot.note !== step[1] &&
                snapshot.note !== blocker &&
                snapshot.note !== error
              "
              class="reported"
            >
              车端 · {{ snapshot.note }}
            </div>
          </div>
        </div>
        <div v-if="error" class="issue" role="alert">
          <TriangleAlert />
          <span>{{ error }}</span>
          <button class="link" type="button" @click="error = ''">知道了</button>
        </div>
        <div class="row position-row">
          <b>
            <LocateFixed />
            当前位置
          </b>
          <span :class="{ trusted }" :title="loc?.message">{{ locationSummary }}</span>
          <button
            class="btn"
            v-if="!readOnly && !navigating && !confirming"
            :disabled="
              !!pendingOperation ||
              !map ||
              (!locating && (mapBusy || !snapshot?.stopped || !!calibration?.locationBlock))
            "
            :title="(!locating && calibration?.locationBlock) || undefined"
            @click="send(locating ? 'loc_stop' : 'loc_start')"
          >
            {{ locating ? '停止定位' : '开始定位' }}
          </button>
        </div>
        <small v-if="trusted" class="mono live-pose">{{ showPoint(loc) }}</small>
        <div v-if="job && (readOnly || navigating)" class="task">
          <b>#{{ job.id }} · {{ routeProgress || itinerary(job) }}</b>
          <div>{{ job.reason }}</div>
        </div>
        <template v-if="!readOnly && !navigating">
          <div class="tabs" v-if="!snapshot?.active && !confirming" role="group" aria-label="调度方式">
            <button
              :disabled="locked"
              :aria-pressed="mode === 'goal' && !job && !awaitingOrder"
              :class="{ chosen: mode === 'goal' && !job && !awaitingOrder }"
              @click="(job || mode === 'seed' || awaitingOrder) && selectPoint()"
            >
              单点导航
            </button>
            <button
              :disabled="locked || !queue.length || !!awaitingOrder"
              :aria-pressed="!!(job || awaitingOrder) && mode === 'goal'"
              :class="{ chosen: (job || awaitingOrder) && mode === 'goal' }"
              @click="chooseOrder"
            >
              工单调度
            </button>
            <button
              :disabled="locked || !locating || !!awaitingOrder"
              :class="{ chosen: mode === 'seed' }"
              :aria-pressed="mode === 'seed'"
              @click="chooseSeed"
            >
              指定初始位姿
            </button>
          </div>
          <button
            v-if="snapshot?.active && locating && !reviewRequired && !confirming && job"
            class="btn"
            :disabled="!!locked"
            @click="chooseSeed"
          >
            {{ mode === 'seed' ? '返回工单' : '指定初始位姿' }}
          </button>
          <div class="row" v-if="job && mode === 'goal' && !snapshot?.active && !confirming">
            <select v-model.number="orderId" aria-label="选择工单" :disabled="locked">
              <option :value="0">选择运输工单</option>
              <option v-for="j in queue" :key="j.id" :value="j.id">
                #{{ j.id }} · {{ itinerary(j) }} · {{ ['', '低', '普通', '紧急'][j.priority] }}
              </option>
            </select>
          </div>
          <div v-if="job && mode === 'goal' && !confirming" class="task">
            <b>#{{ job.id }} · {{ routeProgress || itinerary(job) }}</b>
            <div v-if="job.auto">中控选车 · {{ job.auto.reason }}</div>
            <div v-if="route" class="route-stops">
              <span
                v-for="(n, i) in route.names"
                :key="n"
                :class="{ past: i < route.completed, next: i === route.completed }"
              >
                {{ i + 1 }} · {{ n }} {{ route.assignments ? modelName(route.assignments[i].model) : '' }}
              </span>
            </div>
            <div v-else>{{ drop ? '第 2 段 · 终点' : '第 1 段 · 起点' }} · {{ job.reason }}</div>
          </div>
          <button
            v-if="reviewRequired"
            class="btn"
            :disabled="!!locked || !snapshot?.stopped"
            @click="review"
          >
            现场复核停车状态
          </button>
          <template v-else-if="!retained && !awaitingOrder">
            <div class="destination" v-if="!confirming">
              <div class="row">
                <b>
                  <MapPin />
                  {{
                    mode === 'seed'
                      ? '初始位姿'
                      : job
                        ? '前往 ' + dest
                        : selectedStation
                          ? '目标工位 · ' + selectedStation
                          : '目标位姿'
                  }}
                </b>
                <button
                  v-if="point && (!job || mode === 'seed')"
                  class="link"
                  :disabled="locked"
                  @click="pick(null)"
                >
                  清除选点
                </button>
              </div>
              <small class="mono">{{ showPoint(target) }}</small>
            </div>
            <button
              v-if="mode === 'seed'"
              class="btn primary"
              :disabled="!!locked || !point || !locating"
              @click="seed"
            >
              提交初始位姿
            </button>
            <template v-else>
              <div class="row" v-if="!job && !confirming && !selectedStation">
                <input
                  v-model.trim="name"
                  aria-label="新工位名称"
                  placeholder="新工位名称"
                  maxlength="50"
                  :disabled="locked"
                />
                <button
                  class="btn"
                  :disabled="!!locked || !name || !point"
                  @click="send('save', { ...point, name })"
                >
                  保存工位
                </button>
              </div>
              <button
                v-if="fleet && focused && !job && !confirming && !preview"
                class="btn primary"
                :disabled="!!locked || busy || !map || !point || submittingAuto || active"
                @click="autoSelect"
              >
                <Route />
                {{ submittingAuto ? '正在提交…' : '自动选车并规划' }}
              </button>
              <small v-if="fleet && focused && !job && !confirming && !preview" class="auto-tip">
                生成单站工单，比较空闲车辆到此处的路线。
              </small>
              <button
                v-if="!confirming"
                class="btn"
                :class="{ primary: !preview && (!fleet || job) }"
                :disabled="!canPlan || submittingAuto"
                @click="plan"
              >
                <Route />
                {{
                  job?.run?.state === 'pickup_done'
                    ? route
                      ? '规划至下一站 · ' + dest
                      : '确认交接并规划至终点'
                    : fleet && !job
                      ? '仅用当前车辆规划'
                      : '请求车端规划'
                }}
              </button>
              <div v-if="preview && Number.isFinite(s?.length)" class="row route-info">
                <b>车端规划路径</b>
                <b>{{ s.length.toFixed(2) }} m</b>
              </div>
              <div class="attention" v-if="confirming">
                <b>即将启动实车 · {{ v.host }}</b>
                <div>地图 · {{ mapName }}</div>
                <div>
                  {{ job ? '工单 #' + job.id + ' · ' + (routeProgress || dest) : '单点导航' }} ·
                  {{ showPoint(target) }}
                </div>
                <p>确认路线、现场净空和实体急停，保持页面前台。</p>
                <p v-if="job?.auto">中控按首站路线选车。请核实地图坐标对齐、车辆载荷能力与货物交接条件。</p>
                <p v-if="v.navigation?.traffic">
                  多车互斥模式。请在现场确认其他车辆停在本段路线及转弯范围之外。
                </p>
                <div class="row">
                  <button class="btn" @click="confirming = ''">返回</button>
                  <button class="btn stop" :disabled="!ready" @click="start">确认实车启动</button>
                </div>
              </div>
              <button
                v-else-if="preview && !previewOnly"
                class="btn primary"
                :disabled="!ready"
                @click="confirming = preview.id"
              >
                <Navigation />
                复核并启动导航
              </button>
            </template>
          </template>
        </template>
        <button
          v-if="(!fleet || focused) && !readOnly && !active && !confirming && !awaitingOrder"
          class="link new-order"
          :disabled="locked"
          @click="createOrder"
        >
          新建工单
          <ChevronRight />
        </button>
      </div>
    </section>
  </div>
  <section v-if="!fleet" class="panel">
    <div class="title">
      <h2>
        <MapPin />
        地图工位 · {{ stations.length }}
      </h2>
    </div>
    <div class="points" v-if="stations.length">
      <div class="row" v-for="t in stations" :key="t.name">
        <button
          class="link"
          :class="{ marked: selectedStation === t.name }"
          :disabled="locked || !!snapshot.active || !!confirming || !!awaitingOrder"
          @click="selectPoint(t)"
        >
          {{ t.name }}
        </button>
        <small class="mono">{{ showPoint(t) }}</small>
        <button
          class="link"
          v-if="!readOnly"
          :disabled="locked || !!confirming || !!snapshot?.active"
          @click="remove(t)"
        >
          移除
        </button>
      </div>
    </div>
    <div v-else class="note">
      工位按车机和地图保存。{{
        readOnly ? '暂无已登记工位。' : '在地图上点击或拖动指定朝向，填写工位名称后保存。'
      }}
    </div>
  </section>
</template>
<style scoped>
.auto-tip {
  color: #49617f;
  line-height: 1.55;
}
.route-stops {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  max-height: 110px;
  overflow: auto;
  margin-top: 8px;
}
.route-stops span {
  padding: 4px 8px;
  background: #e5edf8;
  border-radius: 5px;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.route-stops .past {
  background: #dcf7ed;
  color: #08604d;
}
.route-stops .next {
  background: var(--blue);
  color: white;
}
.desk {
  display: grid;
  grid-template-columns: minmax(0, 1.65fr) minmax(365px, 1fr);
  gap: 18px;
  align-items: start;
}
.row,
.mapinfo {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-content: space-between;
}
.map-title {
  gap: 10px;
}
.map-title h2 {
  white-space: nowrap;
  min-width: 0;
}
.map-title h2 span {
  border-left: 1px solid var(--line);
  padding-left: 10px;
  text-overflow: ellipsis;
  overflow: hidden;
  font-weight: 550;
  font-size: 14px;
  color: #405675;
}
.map-tools,
.mapinfo {
  padding: 10px 18px;
  flex-wrap: wrap;
}
.map-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 9px 12px;
}
.map-links {
  display: grid;
  flex: 1 1 310px;
  grid-template-columns: 1fr 1fr 0.8fr;
  gap: 6px;
}
.map-links .btn,
.map-links .inactive {
  color: #2259ba;
  border-color: #d5e4ff;
  background: #f3f7ff;
  padding: 0 6px;
  gap: 5px;
}
.map-links .btn:hover {
  border-color: #8daff0;
  background: #eaf1ff;
}
.map-links .inactive {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--gray);
  font-size: 13px;
  background: #f3f5f8;
  border-radius: 7px;
}
.map-busy {
  color: #945009;
  font-size: 13px;
}
.position-row span.trusted {
  color: #067d60;
}
.position-row span {
  line-height: 1.5;
}
.live-pose {
  margin-top: -7px;
}
.destination {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
  padding-top: 3px;
}
.destination svg {
  vertical-align: text-bottom;
}
.destination small.mono,
.live-pose.mono {
  font-size: 13px;
}
.route-info,
.new-order {
  font-size: 13px;
}
.new-order {
  justify-self: start;
  padding: 3px 0;
}
.marked {
  font-weight: 650;
  color: #134386;
  text-decoration: underline;
}
.row,
.status > div,
.row span,
.row b {
  overflow-wrap: anywhere;
  min-width: 0;
}
.row b {
  flex-shrink: 1;
}
.position-row b {
  flex-shrink: 0;
}
.row small {
  text-align: right;
}
.mapinfo,
.ident span,
small,
.row span {
  font-size: 13px;
  color: #607390;
}
.content,
.points {
  padding: 16px 19px;
  display: grid;
  gap: 12px;
  grid-template-columns: minmax(0, 1fr);
}
.points {
  grid-template-columns: repeat(auto-fit, minmax(min(310px, 100%), 1fr));
}
.points button,
.task {
  overflow-wrap: anywhere;
  white-space: normal;
}
.callout,
.status,
.issue {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  font-size: 13px;
  line-height: 1.65;
}
.callout,
.attention,
.status.attention {
  background: #fff6e6;
  color: #945009;
  padding: 13px 17px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.attention .row {
  margin-top: 10px;
}
.attention .btn {
  flex: 1;
}
.blocked {
  color: #995206;
}
.reported {
  color: #526883;
}
.issue {
  padding: 8px 10px;
  border-radius: 7px;
  background: #fff2ed;
  color: #9b3816;
  overflow-wrap: anywhere;
}
.issue button {
  margin-left: auto;
  line-height: 1.65;
}
.status,
.task {
  background: #eef5ff;
  border-radius: 8px;
  padding: 10px;
  color: #38567e;
}
.status svg,
.callout svg,
.issue svg {
  margin-top: 3px;
}
.tele,
.tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border-radius: 8px;
  background: #f3f6fb;
  padding: 5px;
  font-size: 13px;
  color: #647691;
}
.tele div {
  padding: 6px 8px;
}
.tele b {
  display: block;
  color: #243959;
  margin-top: 5px;
  font-size: 14px;
  overflow-wrap: anywhere;
}
.tabs button {
  padding: 7px 0;
}
.chosen {
  color: var(--blue);
  background: white;
  border-radius: 5px;
  box-shadow: 0 1px 4px #1b355a18;
  font-weight: 600;
}
.row input,
.row select {
  flex: 1;
  min-width: 0;
  width: 100%;
  height: 36px;
  border: 1px solid #d7e0ee;
  border-radius: 6px;
  background: #fff;
  padding: 0 9px;
}
.row b svg {
  color: var(--blue);
}
.stop {
  color: white;
  background: #c42e3d;
  border-color: #c42e3d;
}
.stop:hover {
  color: white;
  background: #a32431;
}
@media (max-width: 960px) {
  .desk {
    grid-template-columns: minmax(0, 1fr);
  }
  .row,
  .mapinfo {
    flex-wrap: wrap;
  }
  .content {
    padding: 14px;
  }
  .tele div {
    padding: 4px;
  }
}
@media (max-width: 520px) {
  .map-tools,
  .mapinfo {
    padding: 9px 12px;
  }
  .map-links .btn,
  .map-links .inactive {
    padding: 0 3px;
  }
  .map-links {
    gap: 4px;
  }
  .map-title h2 {
    gap: 6px;
  }
  .map-title h2 span {
    padding-left: 6px;
    font-size: 13px;
  }
  .position-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
  }
  .tabs button {
    font-size: 12px;
  }
}
@media (max-width: 380px) {
  .map-links svg,
  .map-title h2 svg {
    display: none;
  }
  .map-links .btn,
  .map-links .inactive {
    font-size: 12px;
  }
}
</style>
