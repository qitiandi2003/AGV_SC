<script setup>
import { ref, computed, onUnmounted, watch, nextTick } from 'vue'
import {
  LayoutGrid,
  RadioTower,
  ClipboardList,
  ScrollText,
  Network,
  Truck,
  Cpu,
  Search,
  Plus,
  ChevronRight,
  TriangleAlert,
  Download,
  Layers,
  Antenna,
  PlugZap,
  Route,
  Zap,
  MapPinned,
} from '@lucide/vue'
import {
  data,
  connect,
  readOnly,
  role,
  admin,
  vehicles,
  models,
  orders,
  toast,
  online,
  busy,
  notice,
  label,
  modelName,
  text,
  time,
  send,
} from './store'
import Vehicle from './Vehicle.vue'
import OrderQueue from './OrderQueue.vue'
import EventLog from './EventLog.vue'
import Forms from './Forms.vue'
import Dispatch from './Dispatch.vue'
import FleetDispatch from './FleetDispatch.vue'
import MapCenter from './MapCenter.vue'
import OperatorAccess from './OperatorAccess.vue'
import SystemFullscreen from './SystemFullscreen.vue'
const mapRoutes = ['maps', 'mapping', 'navigation']
const currentTab = () => {
  const path = location.hash.slice(1).split('?')[0]
  return path === 'relocate' ? 'navigation' : path
}
const mapTab = ref(currentTab())
const dispatchId = ref(0)
const planRequest = ref(null)
const navTarget = ref(null)
function dispatchTarget(draft) {
  navTarget.value = draft
  dispatchId.value = 0
  location.hash = 'dispatch'
}
const dispatchCars = computed(() => vehicles.value.filter((v) => v.navigation?.enabled))
const dispatchCar = computed(() =>
  key.value
    ? dispatchCars.value.find((v) => v.key === key.value)
    : dispatchCars.value.length === 1
      ? dispatchCars.value[0]
      : null,
)
const chosen = computed(() => vehicles.value.find((v) => v.key === key.value))
const owning = ref(false)
const multiCar = ref(false)
function showFleetDispatch() {
  if (owning.value) return
  dispatchId.value = 0
  navTarget.value = planRequest.value = null
  multiCar.value = true
  location.hash = 'dispatch'
}
const leaving = ref('')
const recent = ref(null)
const orderQuery = ref('')
const eventQuery = ref('')
const eventVehicle = ref('')
const fleetFilter = ref('all')
function clearEventFilters() {
  eventQuery.value = ''
  eventVehicle.value = ''
}
function orderEvents(j) {
  clearEventFilters()
  eventQuery.value = '#' + j.id
  location.hash = 'events'
}
const followAuto = ref(null)
function created(j) {
  recent.value = j.id
  filter.value = 'all'
  orderQuery.value = ''
  followAuto.value = null
  if (j.auto) {
    if (owning.value) return toast('已加入自动选车队列，工单 #' + j.id)
    location.hash = 'orders'
    if (j.planNow) followAuto.value = { id: j.id, until: performance.now() + 6500 }
    return
  }
  if (j.planNow) return dispatch(j)
  const v = dispatchCar.value
  if (
    page.value[0] === 'dispatch' &&
    v &&
    !v.navigation?.active &&
    (!j.target || j.target === v.id) &&
    (!j.model || j.model === v.modelId)
  ) {
    dispatchId.value = j.id
  } else if (page.value[0] !== 'dispatch') location.hash = 'orders'
  else toast('工单 #' + j.id + ' 已登记，请在工单队列查看')
}
function jump(tab, v) {
  if (!v) return
  key.value = v.key
  navTarget.value = null
  dispatchId.value = 0
  if (tab === 'events') {
    clearEventFilters()
    eventVehicle.value = v.key
  }
  location.hash = tab
}
function dispatch(j) {
  const car = dispatchCars.value.find((v) => v.id && v.id === (j.run?.serial || j.target || j.candidate))
  if (
    !car ||
    ['conflict', 'mismatch'].includes(car.status) ||
    (car.navigation.active && car.navigation.active !== j.id)
  )
    return toast('车机匹配或任务已变化，请重新核对队列')
  jump('dispatch', car)
  dispatchId.value = j.id
  multiCar.value =
    multiCar.value ||
    (!!j.auto && dispatchCars.value.length > 1) ||
    new Set(j.route?.assignments?.map((a) => a.target)).size > 1
  if (j.route && !['running', 'review'].includes(j.run?.state))
    planRequest.value = { id: j.id, rev: j.rev, map: j.route.map, serial: car.id, at: performance.now() }
}
function openSection(e, id) {
  if (owning.value && id !== 'dispatch') {
    e.preventDefault()
    leaving.value = id
    return
  }
  if (page.value[0] === 'fleet' && id === 'fleet') resetFleet()
  if (page.value[0] === 'fleet' && ['maps', 'dispatch'].includes(id) && selected.value)
    key.value = selected.value.key
  if (id === 'dispatch' && page.value[0] !== id && dispatchCars.value.length > 1 && dispatchCar.value)
    multiCar.value = true
  if (page.value[0] === 'events' && id === 'events') clearEventFilters()
}
function leaveDispatch() {
  location.hash = leaving.value
  leaving.value = ''
}
watch(owning, (state) => {
  if (!state) leaving.value = ''
})
const pages = [
  ['fleet', '车队总览', LayoutGrid],
  ['dispatch', '实车调度', Route],
  ['maps', '地图中心', MapPinned],
  ['adapters', '车机接入', RadioTower],
  ['orders', '工单队列', ClipboardList],
  ['events', '事件记录', ScrollText],
]
const route = () =>
  pages.find((p) => p[0] === (mapRoutes.includes(mapTab.value) ? 'maps' : mapTab.value)) || pages[0]
const page = ref(route()),
  key = ref(savedVehicle()),
  query = ref(''),
  modal = ref(null),
  now = ref(Date.now()),
  filter = ref('all')
// Follow only the current submitter's fresh intent. A queued task, background
// tab or restored session must never take the operator to another vehicle.
watch([orders, followAuto, page, online, modal], () => {
  const request = followAuto.value
  if (!request) return
  if (
    performance.now() > request.until ||
    location.hash !== '#orders' ||
    !online.value ||
    document.hidden ||
    !document.hasFocus() ||
    modal.value
  ) {
    followAuto.value = null
    return
  }
  const j = orders.value.find((o) => o.id === request.id)
  if (!j || page.value[0] !== 'orders') return
  if (j.cancelled || j.run || j.auto?.phase === 'review') followAuto.value = null
  else if (j.target && j.auto?.phase === 'assigned') {
    followAuto.value = null
    if (j.candidate && j.rev === 2) dispatch(j)
  }
})
function savedVehicle() {
  try {
    return sessionStorage.getItem('fleet.selected') || ''
  } catch {
    return ''
  }
}
// A shared vehicle link selects only the named serial. It never starts a command.
function applyLink() {
  const requested = new URLSearchParams(location.hash.split('?')[1]).get('vehicle')
  if (!requested || !['dispatch', ...mapRoutes].includes(mapTab.value)) return
  const matches = vehicles.value.filter(
    (v) =>
      v.id === requested &&
      v.board?.serial === requested &&
      v.navigation?.enabled &&
      !['mismatch', 'conflict'].includes(v.status),
  )
  key.value = matches.length === 1 ? matches[0].key : 'unavailable'
  if (matches.length !== 1) toast('未找到与链接匹配的主控，请核对车机 ID')
  navTarget.value = null
  dispatchId.value = 0
  history.replaceState(null, '', '#' + mapTab.value)
}
watch(
  vehicles,
  (cars) => {
    if (!key.value && cars.length) key.value = cars[0].key
    const direct = location.hash === '#dispatch'
    applyLink()
    if (direct && dispatchCars.value.length > 1 && dispatchCar.value) multiCar.value = true
  },
  { once: true },
)
watch(key, (value) => {
  try {
    sessionStorage.setItem('fleet.selected', value)
  } catch {
    /* Session storage is optional. */
  }
})
function nav() {
  mapTab.value = currentTab()
  if (data.value) applyLink()
  page.value = route()
  if (page.value[0] !== 'dispatch') {
    multiCar.value = false
    dispatchId.value = 0
    planRequest.value = null
    navTarget.value = null
    owning.value = false
    leaving.value = ''
  }
  modal.value = null
  window.scrollTo(0, 0)
}
window.addEventListener('hashchange', nav)
function navIssue(n) {
  if (!n?.online) return ''
  if (n.locating === 'failed') return '定位失败'
  if (n.mapping === 'failed') return '建图失败'
  if (!n.running && n.phase === 'blocked') return '路径受阻'
  if (!n.running && n.phase === 'failed') return '导航失败'
  return ''
}
function navLabel(n) {
  if (!n.online) return '导航未连接'
  if (n.running) return '导航执行中'
  if (['starting', 'mapping', 'aligning', 'stopping'].includes(n.mapping)) return '建图中'
  return navIssue(n) || (n.located ? '已定位' : '未定位')
}
function isAlert(v) {
  return (
    !!navIssue(v.navigation) ||
    ['warning', 'conflict', 'mismatch', 'disconnected', 'restricted'].includes(v.status)
  )
}
function identified(v) {
  return !!((v.online || v.board) && v.id && v.status !== 'conflict')
}
const fleetScopes = [
  ['all', '全部', () => true],
  ['online', '在线', (v) => v.online],
  ['warning', '异常', isAlert],
  ['waiting', '待接入', (v) => !v.online && !isAlert(v)],
  ['identified', '已识别', identified],
]
function resetFleet() {
  query.value = ''
  fleetFilter.value = 'all'
}
const stop = connect(),
  timer = setInterval(() => (now.value = Date.now()), 1000)
onUnmounted(() => {
  stop()
  clearInterval(timer)
  window.removeEventListener('hashchange', nav)
})
const rows = computed(() => {
  const match = fleetScopes.find(([id]) => id === fleetFilter.value)[2]
  const q = query.value.trim().toLowerCase()
  return vehicles.value.filter(
    (v) =>
      match(v) && [label(v), v.host, v.id, v.lastId, v.modelId, v.key].join(' ').toLowerCase().includes(q),
  )
})
const selected = computed(() => rows.value.find((v) => v.key === key.value) || rows.value[0])
const active = computed(() => orders.value.filter((j) => !j.cancelled && !j.done))
const metrics = computed(() => [
  [
    Cpu,
    '已识别车机',
    new Set(
      vehicles.value.filter((v) => (v.online || v.board) && v.id && v.status !== 'conflict').map((v) => v.id),
    ).size,
    'blue',
    'fleet',
  ],
  [Antenna, '网关在线', vehicles.value.filter((v) => v.online).length, 'green', 'fleet'],
  [TriangleAlert, '异常车机', vehicles.value.filter(isAlert).length, 'amber', 'fleet'],
  [ClipboardList, '待处理工单', active.value.length, 'purple', 'orders'],
])
function focusVehicle(v) {
  key.value = v.key
  if (window.innerWidth <= 960)
    document.querySelector('.detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}
function selectCar(e) {
  key.value = e.target.value
  navTarget.value = null
  dispatchId.value = 0
}
function select(v) {
  key.value = v.key
  resetFleet()
  location.hash = 'fleet'
}
function open(type, item) {
  if (type === 'order' && page.value[0] === 'orders') item = { vehicle: dispatchCar.value }
  if (
    type === 'order' &&
    !item &&
    page.value[0] === 'fleet' &&
    selected.value?.id &&
    !['conflict', 'mismatch'].includes(selected.value.status)
  )
    item = { vehicle: selected.value }
  modal.value = { type, item }
}
function selectMetric(name) {
  if (name === '待处理工单') {
    filter.value = 'open'
    orderQuery.value = ''
    return
  }
  const scope = { 异常车机: 'warning', 网关在线: 'online', 已识别车机: 'identified' }[name]
  fleetFilter.value = fleetFilter.value === scope ? 'all' : scope
  query.value = ''
  if (window.innerWidth <= 960)
    nextTick(() => document.querySelector('.sidebar')?.scrollIntoView({ block: 'start' }))
}
function inUse(v) {
  return !!(
    v.catalog?.busy ||
    v.navigation?.running ||
    v.navigation?.active ||
    ['starting', 'mapping', 'aligning', 'stopping'].includes(v.navigation?.mapping)
  )
}
async function reconnect(v) {
  if (await send('identify', { key: v.key })) toast('已请求重新识别 ' + v.host + '，请查看接入状态')
}
</script>
<template>
  <header>
    <div class="brand">
      <svg viewBox="0 0 42 42" width="38" height="38" aria-hidden="true">
        <path d="M6 9 21 1l15 8v8L21 9l-8 4v12l-7 4Z" fill="#91cfff" />
        <path d="M6 33 21 41l15-8V21l-7-4v12l-8 4-8-4Z" fill="#4986ff" />
        <path d="M17 16l7-4v12l-7 4Z" fill="#fff" />
      </svg>
      <strong>LUXI</strong>
      <span>AGV 中控</span>
    </div>
    <nav>
      <a
        v-for="[id, title, icon] in pages"
        :key="id"
        :href="'#' + id"
        :class="{ on: page[0] === id }"
        :aria-label="title"
        @click="openSection($event, id)"
        :aria-current="page[0] === id ? 'page' : null"
      >
        <component :is="icon" />
        <span class="wide-name">{{ title }}</span>
        <span class="short-name">
          {{
            {
              fleet: '总览',
              dispatch: '调度',
              maps: '地图',
              adapters: '接入',
              orders: '工单',
              events: '事件',
            }[id]
          }}
        </span>
      </a>
    </nav>
    <div class="live" :class="{ lost: !online }">
      <i></i>
      {{ online ? (readOnly ? '局域网只读' : admin ? '中控在线' : '已授权操作') : '中控断开' }}
      <b>{{ time(now) }}</b>
      <SystemFullscreen />
    </div>
  </header>
  <main v-if="data" :class="{ 'fleet-map': multiCar && page[0] === 'dispatch' }">
    <div class="bar">
      <div>
        <h1>{{ page[1] }}</h1>
        <span class="caption">
          <Network />
          <a v-if="data.lanUrl && admin" :href="data.lanUrl" target="_blank" rel="noopener">
            局域网 · {{ data.lanUrl }}
          </a>
          <template v-else>局域网自动发现 · {{ data.discovery }}</template>
        </span>
        <OperatorAccess
          v-if="data.lanUrl || role !== 'admin'"
          :active="owning || !!dispatchCar?.navigation?.running"
        />
      </div>
      <div v-if="['dispatch', 'maps'].includes(page[0])" class="actions vehicle-pick">
        <button
          v-if="page[0] === 'dispatch' && (dispatchCars.length > 1 || multiCar)"
          class="btn"
          :aria-pressed="multiCar"
          :disabled="owning"
          @click="multiCar ? (multiCar = false) : showFleetDispatch()"
        >
          <Truck />
          {{ multiCar ? '单车工作台' : '多车调度' }}
        </button>
        <button
          v-if="dispatchCar && !multiCar"
          class="link go-back"
          @click="select(dispatchCar)"
          :disabled="owning"
        >
          车辆详情
        </button>
        <select
          v-if="!multiCar"
          :value="dispatchCar?.key || ''"
          aria-label="调度车辆"
          :disabled="owning || dispatchCar?.navigation?.running || !dispatchCars.length"
          @change="selectCar"
        >
          <option v-if="!dispatchCar" value="" disabled>选择已适配的车辆</option>
          <option v-for="v in dispatchCars" :key="v.key" :value="v.key">{{ label(v) }} · {{ v.host }}</option>
        </select>
      </div>
      <div v-else-if="!readOnly" class="actions">
        <button v-if="page[0] === 'orders' && dispatchCars.length > 1" class="btn" @click="showFleetDispatch">
          <Truck />
          多车调度
        </button>
        <a
          v-if="page[0] === 'fleet' && selected?.navigation?.enabled"
          class="btn"
          href="#dispatch"
          @click.prevent="jump('dispatch', selected)"
        >
          <Route />
          实车调度
        </a>
        <a v-if="admin && ['events', 'orders'].includes(page[0])" class="btn" href="/api/v1/export" download>
          <Download />
          导出记录
        </a>
        <button
          v-if="admin && ['fleet', 'adapters'].includes(page[0])"
          class="btn"
          :disabled="!online"
          @click="open('add')"
        >
          <Plus />
          登记地址
        </button>
        <button
          v-if="['fleet', 'orders'].includes(page[0])"
          class="btn primary"
          :disabled="!online"
          @click="open('order')"
        >
          <Plus />
          新建工单
        </button>
      </div>
    </div>
    <div v-if="!online" class="warn hint">
      <TriangleAlert />
      中控连接中断，显示上次记录，正在重新同步。
    </div>
    <div v-if="leaving && owning" class="hint warn leave" role="alert">
      <TriangleAlert />
      离开调度将中断当前导航，并请求车辆停车。
      <button class="btn" @click="leaving = ''">留在调度</button>
      <button class="btn" @click="leaveDispatch">离开并中断导航</button>
    </div>
    <div
      v-if="['dispatch', 'maps'].includes(page[0]) && !dispatchCar && !multiCar"
      class="panel empty choose"
    >
      <Truck />
      <strong>{{ chosen ? label(chosen) + ' 尚未接入导航' : '请选择已接入导航的车辆' }}</strong>
      <span>{{ chosen ? chosen.host + ' · ' : '' }}当前未选择可用的导航通道</span>
      <button class="btn" v-for="v in dispatchCars" :key="v.key" @click="jump(mapTab, v)">
        选择 {{ label(v) }} · {{ v.host }}
      </button>
      <a class="link" href="#adapters">查看车机接入</a>
    </div>
    <template v-if="page[0] === 'maps'">
      <MapCenter
        v-if="dispatchCar"
        :key="dispatchCar.key"
        :v="dispatchCar"
        :tab="mapTab"
        @target="dispatchTarget"
      />
    </template>
    <template v-if="page[0] === 'dispatch'">
      <FleetDispatch
        v-if="multiCar"
        :cars="dispatchCars"
        :order-id="dispatchId"
        :initial-key="key"
        @focus-car="key = $event"
        @create="open('order', $event)"
        @created="created"
        :plan-request="planRequest"
        @plan-consumed="planRequest = null"
        @owning="owning = $event"
      />
      <Dispatch
        v-else-if="dispatchCar"
        :key="dispatchCar.key"
        :v="dispatchCar"
        :initial-order="dispatchId"
        :plan-request="planRequest"
        @plan-consumed="planRequest = null"
        :initial-target="navTarget"
        @created="created"
        @consumed="navTarget = null"
        @owning="owning = $event"
        @create="open('order', $event)"
      />
    </template>
    <template v-if="page[0] === 'fleet'">
      <div class="metrics">
        <a
          v-for="[icon, name, n, tone, path] in metrics"
          :key="name"
          :href="'#' + path"
          class="panel metric"
          :class="tone"
          @click="selectMetric(name)"
        >
          <span><component :is="icon" /></span>
          <div>
            {{ name }}
            <b>{{ online ? n : '—' }}</b>
          </div>
          <ChevronRight />
        </a>
      </div>
      <div class="split">
        <section class="panel sidebar">
          <div class="title">
            <h2>
              <Truck />
              车辆列表
            </h2>
            <span>{{ rows.length }} / {{ vehicles.length }} 个地址</span>
          </div>
          <div class="search">
            <Search />
            <input v-model="query" aria-label="搜索车辆" placeholder="搜索车机 ID、车型或 IP" type="search" />
          </div>
          <div class="scope" role="group" aria-label="车辆筛选">
            <button
              v-for="[id, title] in fleetScopes"
              :key="id"
              :aria-pressed="fleetFilter === id"
              @click="fleetFilter = id"
            >
              {{ title }}
            </button>
          </div>
          <div class="cards">
            <button
              v-for="v in rows"
              class="car"
              :key="v.key"
              :class="{ selected: selected?.key === v.key }"
              :aria-pressed="selected?.key === v.key"
              @click="focusVehicle(v)"
            >
              <div>
                <strong>{{ label(v) }}</strong>
                <span class="pill" :class="online ? v.status : 'offline'">
                  {{ online ? text[v.status] : '数据过期' }}
                </span>
              </div>
              <div class="identifier">
                {{ !v.id && v.lastId ? '上次 ID' : 'ID' }}
                <b>{{ v.id || v.lastId || '—' }}</b>
                <span class="volt" v-if="online && v.detail?.voltage != null" title="实测电池电压">
                  <Zap />
                  {{ v.detail.voltage }} V
                </span>
              </div>
              <div>
                <span class="address">{{ v.host }}</span>
                <small>{{ v.modelSource || (v.expected ? '登记车型' : v.origin) }}</small>
              </div>
              <div
                v-if="online && v.navigation?.enabled"
                class="nav-line"
                :class="{ issue: !!navIssue(v.navigation) }"
              >
                <span>{{ v.navigation.map || '未加载地图' }}</span>
                <b>
                  <TriangleAlert v-if="navIssue(v.navigation)" />
                  {{ navLabel(v.navigation) }}
                </b>
              </div>
            </button>
          </div>
          <div v-if="!rows.length" class="empty">
            <Search />
            {{ query || fleetFilter !== 'all' ? '没有匹配的车机' : '等待车端上线' }}
            <button v-if="query || fleetFilter !== 'all'" class="link" @click="resetFleet">清除筛选</button>
          </div>
          <a class="bottom" href="#adapters">
            查看接入与适配情况
            <ChevronRight />
          </a>
        </section>
        <Vehicle
          v-if="selected"
          :key="selected.key"
          :v="selected"
          @jump="jump"
          @connect="open('board', selected)"
        />
        <div v-else class="panel empty">
          <RadioTower />
          {{ query || fleetFilter !== 'all' ? '请调整筛选条件' : '暂无车机数据，等待车端广播或登记地址' }}
        </div>
      </div>
    </template>
    <template v-if="page[0] === 'adapters'">
      <section class="panel adapters">
        <div class="title">
          <h2>
            <PlugZap />
            接入地址
          </h2>
          <span>持续订阅 · 断开后自动重试</span>
        </div>
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th>网关地址</th>
                <th>车机 ID</th>
                <th>登记车型</th>
                <th>网关上报车型</th>
                <th>接入状态</th>
                <th>来源</th>
                <th v-if="admin">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="v in vehicles" :key="v.key" :class="{ marked: v.key === key }">
                <td data-label="网关地址">
                  <button class="link mono" @click="select(v)">{{ v.key }}</button>
                </td>
                <td data-label="车机 ID" class="mono">{{ v.id || '—' }}</td>
                <td data-label="登记车型">{{ modelName(v.expected) }}</td>
                <td data-label="网关上报">{{ v.catalog?.model?.name || '—' }}</td>
                <td data-label="状态">
                  <span class="pill" :class="online ? v.status : 'offline'">
                    {{ online ? text[v.status] : '过期' }}
                  </span>
                </td>
                <td data-label="来源">{{ v.origin }}</td>
                <td data-label="操作" v-if="admin">
                  <div class="adapter-buttons">
                    <button class="link" @click="jump('events', v)">事件</button>
                    <button
                      class="link"
                      :disabled="busy || !online || inUse(v)"
                      :title="inUse(v) ? '作业期间请保持连接' : '重新识别网关'"
                      @click="reconnect(v)"
                    >
                      重连
                    </button>
                    <button
                      class="link remove"
                      v-if="v.origin === '手动登记'"
                      :disabled="!online || inUse(v)"
                      @click="open('remove', v)"
                    >
                      移除
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="!vehicles.length" class="empty">尚未发现网关</div>
      </section>
      <section class="panel adapters">
        <div class="title">
          <h2>
            <Layers />
            车型适配
          </h2>
          <span>主控绑定与网关上报分开标注</span>
        </div>
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th>车型</th>
                <th>车型 ID</th>
                <th>已识别的车机 ID</th>
                <th>真实反馈通道</th>
                <th>自动任务接口</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="m in models" :key="m.id">
                <td data-label="车型">{{ m.name }}</td>
                <td data-label="车型 ID" class="mono">{{ m.id }}</td>
                <td data-label="已识别 ID" class="mono">
                  <template
                    v-if="
                      online && vehicles.some((v) => v.id && v.modelId === m.id && v.status !== 'conflict')
                    "
                  >
                    <div
                      v-for="v in vehicles.filter(
                        (v) => v.id && v.modelId === m.id && v.status !== 'conflict',
                      )"
                      :key="v.key"
                    >
                      <button class="link mono" @click="select(v)">{{ v.id }}</button>
                      · {{ v.modelSource }}
                    </div>
                  </template>
                  <template v-else>—</template>
                </td>
                <td data-label="真实反馈">
                  {{
                    online && vehicles.some((v) => v.catalog?.model?.id === m.id && v.detail) ? '已接入' : '—'
                  }}
                </td>
                <td data-label="自动任务">
                  <template
                    v-if="online && dispatchCars.some((v) => v.navigation?.online && v.modelId === m.id)"
                  >
                    <button
                      class="link"
                      v-for="v in dispatchCars.filter((v) => v.navigation?.online && v.modelId === m.id)"
                      :key="v.key"
                      @click="jump('dispatch', v)"
                    >
                      导航调度{{ dispatchCars.length > 1 ? ' · ' + v.host : '' }}
                    </button>
                  </template>
                  <span v-else>—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="note">
          车机 ID
          来自车端身份字段、主控序列号或局域网服务声明。未上报时保留空位，车型编号和进程启动号不会作为车机
          ID。
        </div>
      </section>
    </template>
    <OrderQueue
      v-if="page[0] === 'orders'"
      v-model:filter="filter"
      v-model:query="orderQuery"
      :recent="recent"
      @dispatch="dispatch"
      @cancel="open('cancel', $event)"
      @events="orderEvents"
      @vehicle="select"
    />
    <EventLog
      v-if="page[0] === 'fleet' || page[0] === 'events'"
      :key="page[0]"
      :compact="page[0] === 'fleet'"
      v-model:query="eventQuery"
      v-model:vehicle="eventVehicle"
      @clear="clearEventFilters"
      @vehicle-detail="select"
    />
    <Forms v-if="modal" :modal="modal" @created="created" @close="modal = null" />
  </main>
  <div v-else class="empty">等待本机中控连接…</div>
  <div v-if="notice" role="status" class="toast">{{ notice }}</div>
</template>
