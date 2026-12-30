<script setup>
import { ref, shallowRef, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { X, Check, Route, Info, Eye, EyeOff, TriangleAlert } from '@lucide/vue'
import { vehicles, orders, send, toast, online, busy, label, notice, readOnly } from './store'
import RoutePoints from './RoutePoints.vue'

const props = defineProps({ modal: Object })
const emit = defineEmits(['close', 'created'])
const { type, item } = props.modal
const title = {
  board: '连接主控',
  add: '登记车端地址',
  order: '新建地图工单',
  cancel: '撤销工单',
  remove: '移除车端地址',
}
const action = {
  board: '确认连接',
  add: '确认登记',
  order: '加入队列',
  cancel: '确认撤销',
  remove: '确认移除',
}
const destructive = type === 'cancel' || type === 'remove'
const dialog = ref(null),
  error = ref(''),
  invalid = ref(''),
  submitting = ref(false)
const ip = ref(''),
  password = ref(''),
  reveal = ref(false),
  shared = ref(true)
const inactive = computed(() => readOnly || !online.value || busy.value || submitting.value)
let composing = false
const isOrder = type === 'order'
const selected = ref([])
const automatic = ref(false)
const pendingPoint = ref(null)
let initial = item?.initial
const modelOf = (v) => v.catalog.model.id
const allowed = computed(() =>
  vehicles.value.filter(
    (v) => v.online && v.id && v.status === 'online' && v.catalog?.model?.id && v.navigation?.enabled,
  ),
)
const source = isOrder && allowed.value.find((v) => v.id === item?.vehicle?.id)
const f = ref({
  target: source?.id || (isOrder && !item?.vehicle && allowed.value.length === 1 ? allowed.value[0].id : ''),
  priority: 2,
})
const assigned = computed(() => allowed.value.find((v) => v.id === f.value.target))
const staleTarget = computed(() => !!f.value.target && !assigned.value)
const peers = computed(() => vehicles.value.find((v) => v.key === item?.key)?.sharedHosts || [])
const peersChanged = computed(
  () =>
    shared.value && item?.sharedHosts?.length && peers.value.some((host) => !item.sharedHosts.includes(host)),
)

const suggestions = ref(null)
const stationMap = ref('')
const raster = shallowRef(null)
const feed = shallowRef(null)
const disconnected = ref(false)
const reconnect = ref(0)
const stationKey = computed(() =>
  type === 'order' && !readOnly && online.value && assigned.value?.navigation?.online
    ? assigned.value.key
    : '',
)
watch(
  [stationKey, reconnect],
  ([key], _, cleanup) => {
    disconnected.value = false
    raster.value = feed.value = null
    pendingPoint.value = null
    function update(map = '', points = null) {
      if (stationMap.value === map && JSON.stringify(suggestions.value) === JSON.stringify(points)) return
      const changed =
        stationMap.value !== map ||
        selected.value.some((s) => {
          const saved = points?.find((p) => p.name === s.name)
          return s.temporary ? !!saved : !saved || !samePose(saved, s)
        })
      if (changed && (selected.value.length || pendingPoint.value)) {
        pendingPoint.value = null
        selected.value = []
        error.value = '车机、地图或点位已变化，请重新选择。'
      }
      stationMap.value = map
      suggestions.value = points
    }
    update()
    if (!key) return
    const socket = new WebSocket(
      'ws://' + location.host + '/api/v1/navigation?key=' + encodeURIComponent(key),
    )
    socket.onmessage = ({ data }) => {
      if (stationKey.value !== key || typeof data !== 'string') return
      try {
        const msg = JSON.parse(data)
        if (msg.type === 'navigation.map') raster.value = msg
        if (msg.type === 'dispatch') {
          feed.value = msg
          if (msg.state?.map_id && !msg.state.loading && Array.isArray(msg.stations))
            update(msg.state.map_id, msg.stations)
          else update()
        }
      } catch {
        update()
        socket.close()
      }
    }
    socket.onclose = () => {
      disconnected.value = true
      update()
    }
    cleanup(() => {
      socket.onclose = socket.onmessage = null
      socket.close()
    })
  },
  { immediate: true },
)
const mapReady = computed(() => !!stationMap.value && stationMap.value === assigned.value?.navigation?.mapId)
const mapImage = computed(() =>
  raster.value?.boot_id === feed.value?.state?.boot_id && raster.value?.map?.id === stationMap.value
    ? raster.value?.map
    : null,
)
const recipients = computed(() =>
  allowed.value
    .filter(
      (v) =>
        v.navigation?.online &&
        v.navigation.mapId &&
        (v.id === assigned.value?.id ||
          feed.value?.nearby?.some((n) => n.serial === v.id && n.mapId === v.navigation.mapId)),
    )
    .map((v) => ({
      target: v.id,
      model: modelOf(v),
      map: v.navigation.mapId,
      label: label(v) + ' · ' + v.host,
    })),
)
function samePose(a, b) {
  return a.x === b.x && a.y === b.y && a.yaw === b.yaw
}
watch([mapReady, mapImage], () => {
  if (!mapReady.value || !mapImage.value || !initial) return
  const t = initial
  initial = null
  const car = recipients.value.find((c) => c.target === t.serial)
  if (
    !car ||
    t.serial !== f.value.target ||
    t.map !== stationMap.value ||
    t.boot !== feed.value.state.boot_id
  )
    return warn('', '车辆或地图已变化，请重新选点。')
  const saved = suggestions.value.find(
    (p) => samePose(p, t.point) && (!t.point.name || t.point.name === p.name),
  )
  if (saved) selected.value = [{ ...saved, car }]
  else if (t.point.name) warn('', '原工位已变化，请重新选点。')
  else pendingPoint.value = t.point
})
const routeReady = computed(
  () =>
    !pendingPoint.value &&
    mapReady.value &&
    !!mapImage.value &&
    !!selected.value.length &&
    (automatic.value ||
      selected.value.every((p) =>
        recipients.value.some(
          (v) => v.target === p.car.target && v.map === p.car.map && v.model === p.car.model,
        ),
      )),
)
const firstCar = computed(() => vehicles.value.find((v) => v.id === selected.value[0]?.car?.target))
const ahead = computed(() => {
  const v = firstCar.value
  if (!v) return null
  // The server still rechecks the queue at planning and start time.
  return (
    v.navigation?.active ||
    orders.value.find(
      (j) =>
        j.route &&
        !j.cancelled &&
        !j.done &&
        j.target === v.id &&
        j.route.map === v.navigation?.mapId &&
        j.priority >= f.value.priority,
    )?.id
  )
})
const canPreview = computed(() => {
  if (automatic.value) return routeReady.value
  const v = firstCar.value
  return (
    routeReady.value && v && !ahead.value && !v.catalog?.busy && !v.navigation.running && v.navigation.located
  )
})
const crossVehicle = computed(() => selected.value.some((p) => p.car.target !== f.value.target))
const orderHint = computed(() => {
  if (staleTarget.value) return '地图来源车辆已离线，请重新选择。'
  if (!allowed.value.length) return '暂无可用地图。请先接入车辆并连接导航服务。'
  if (!assigned.value) return '请选择一台车辆，读取当前地图和已保存的工位。'
  if (!stationKey.value) return '导航服务未连接，请检查车机或选择其他地图。'
  if (disconnected.value) return '地图连接已断开。'
  if (!assigned.value.navigation.mapId) return '该车尚未加载地图。请先在地图中心加载地图。'
  if (!mapReady.value || !mapImage.value) return '正在读取地图和工位…'
  if (pendingPoint.value) return '请先添加或取消地图上的临时点。'
  if (automatic.value) return '按首站可行路线选车。请核实地图对齐和载荷，每站启动前需确认。'
  if (selected.value.length && !routeReady.value) return '车辆或地图已变化，请重新分配标红的站点。'
  if (ahead.value) return '首站车辆需先完成工单 #' + ahead.value + '，本单可先排队。'
  if (selected.value.length && !firstCar.value?.navigation?.located) return '首站车辆尚未定位，可先加入队列。'
  if (selected.value.length && !canPreview.value) return '首站车辆正在作业，可先加入队列。'
  if (crossVehicle.value) return '跨车沿用同一组坐标。请核对地图对齐、目标和朝向。'
  return '规划只预览路线。每站出发前需单独确认。'
})
function focus(name) {
  dialog.value?.querySelector('[name="' + name + '"]')?.focus()
}
onMounted(() => {
  dialog.value.showModal()
  focus(isOrder ? 'target' : destructive ? 'back' : type === 'board' ? 'password' : 'ip')
})
onBeforeUnmount(() => {
  password.value = ''
  dialog.value?.close()
})
function close() {
  if (submitting.value || composing) return
  emit('close')
}
function escape(e) {
  if (e.isComposing || composing || e.keyCode === 229) return
  e.preventDefault()
  close()
}
function clearError() {
  invalid.value = error.value = ''
}
function warn(key, message) {
  invalid.value = key
  error.value = message
  if (key) nextTick(() => focus(key))
}
function privateIP(host) {
  const octets = host.split('.')
  if (octets.length !== 4 || !octets.every((s) => /^(?:0|[1-9]\d{0,2})$/.test(s) && +s <= 255)) return false
  const [a, b] = octets.map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}
async function submit(event) {
  if (inactive.value || composing) return
  clearError()
  let path, body
  const planNow = event.submitter?.value === 'plan'
  if (isOrder) {
    if (planNow && !canPreview.value) return warn('', orderHint.value)
    if (!routeReady.value) return warn('', '请从当前地图选择点位。')
    path = 'orders'
    body = {
      target: assigned.value.id,
      model: modelOf(assigned.value),
      priority: f.value.priority,
      route: {
        map: stationMap.value,
        points: selected.value.map(({ name, x, y, yaw, temporary }) => ({ name, x, y, yaw, temporary })),
        ...(automatic.value
          ? { auto: true }
          : {
              assignments: selected.value.map(({ car: { target, map, model } }) => ({ target, map, model })),
            }),
      },
    }
  } else if (type === 'add') {
    const host = ip.value.trim()
    if (!privateIP(host)) return warn('ip', '请输入工控机内网 IPv4 地址')
    if (vehicles.value.some((v) => v.key === host + ':8091'))
      return warn('ip', '该地址已登记，请在车机接入页查看。')
    path = 'endpoints'
    body = { host }
  } else if (type === 'board') {
    if (!password.value) return warn('password', '请输入 SSH 密码。')
    if (peersChanged.value) return warn('shared', '同时连接的主控列表已变化，请重新打开或取消勾选。')
    path = 'board'
    body = { key: item.key, password: password.value, shared: !!item.sharedHosts?.length && shared.value }
    password.value = ''
    reveal.value = false
  } else if (type === 'cancel') {
    path = 'orders/cancel'
    body = { id: item.id, rev: item.rev }
  } else if (type === 'remove') {
    path = 'endpoints/remove'
    body = { key: item.key }
  } else return
  submitting.value = true
  try {
    const result = await send(path, body)
    if (!result)
      return warn(type === 'board' ? 'password' : '', notice.value || '未收到操作确认，请核对记录后再试。')
    toast(
      result.order_id
        ? '已登记工单 #' + result.order_id
        : {
            board: '正在连接主控，请查看主控状态',
            add: '地址已登记，等待车端上报',
            cancel: '工单已撤销',
            remove: '地址已移除',
          }[type],
    )
    if (type === 'order' && result.order_id) {
      const first = body.route.assignments?.[0]
      if (body.route.auto) emit('created', { id: result.order_id, auto: true, planNow })
      else
        emit('created', {
          id: result.order_id,
          ...body,
          target: first.target,
          model: first.model,
          route: { ...body.route, map: first.map },
          planNow,
          rev: 1,
        })
    }
    emit('close')
  } finally {
    submitting.value = false
  }
}
</script>
<template>
  <dialog
    ref="dialog"
    :class="{ order: isOrder }"
    aria-labelledby="form-title"
    @cancel.prevent="close"
    @keydown.esc.stop="escape"
    @compositionstart="composing = true"
    @compositionend="composing = false"
  >
    <form
      class="panel"
      novalidate
      autocomplete="off"
      :aria-busy="submitting"
      @submit.prevent="submit"
      @input="clearError"
    >
      <div class="title">
        <h2 id="form-title">{{ title[type] }}</h2>
        <button class="icon" type="button" aria-label="关闭" :disabled="submitting" @click="close">
          <X />
        </button>
      </div>
      <div class="body">
        <fieldset :disabled="submitting">
          <template v-if="isOrder">
            <div class="order-settings">
              <label>
                工单地图
                <select
                  name="target"
                  v-model="f.target"
                  :aria-invalid="staleTarget"
                  :disabled="!!selected.length || pendingPoint || !allowed.length"
                  :title="selected.length || pendingPoint ? '清空站点并取消选点后可切换地图' : ''"
                >
                  <option value="" disabled>
                    {{ allowed.length ? '选择车辆的当前地图' : '暂无可用地图' }}
                  </option>
                  <option v-if="staleTarget" :value="f.target" disabled>{{ f.target }} · 不可用</option>
                  <option v-for="v in allowed" :key="v.id" :value="v.id">
                    {{ v.navigation.map || '未加载地图' }} · {{ label(v) }} · {{ v.host }}
                  </option>
                </select>
              </label>
              <label>
                优先级
                <select v-model="f.priority">
                  <option :value="3">紧急</option>
                  <option :value="2">普通</option>
                  <option :value="1">低</option>
                </select>
              </label>
            </div>
            <RoutePoints
              v-if="mapReady && mapImage"
              :key="stationMap"
              :raster="mapImage"
              :feed="feed"
              :base="assigned"
              :cars="recipients"
              :stations="suggestions"
              v-model:automatic="automatic"
              v-model="selected"
              v-model:pending="pendingPoint"
              @update:model-value="clearError"
            />
            <p v-else-if="!staleTarget" class="hintbox">
              <Info />
              {{ orderHint }}
              <button v-if="disconnected" type="button" class="link" @click="reconnect++">重新连接</button>
            </p>
          </template>
          <template v-else-if="type === 'board'">
            <label for="board-password">{{ item.host }} · SSH 密码</label>
            <div class="password">
              <input
                id="board-password"
                name="password"
                v-model="password"
                :type="reveal ? 'text' : 'password'"
                maxlength="256"
                :aria-invalid="invalid === 'password'"
                autocomplete="off"
                autocapitalize="none"
                spellcheck="false"
                required
                placeholder="输入本次连接密码"
              />
              <button
                class="icon"
                type="button"
                :aria-label="reveal ? '隐藏密码' : '显示密码'"
                @click="reveal = !reveal"
              >
                <EyeOff v-if="reveal" />
                <Eye v-else />
              </button>
            </div>
            <label v-if="item.sharedHosts?.length" class="shared">
              <input name="shared" v-model="shared" type="checkbox" />
              同时连接已登记主控 {{ item.sharedHosts.join('、') }}
            </label>
            <p class="hintbox">
              <Info />
              密码仅用于本次连接和自动重连。可分别断开，退出中控后清除。
            </p>
          </template>
          <template v-else-if="type === 'add'">
            <label>
              工控机内网 IPv4
              <input
                name="ip"
                v-model="ip"
                required
                :aria-invalid="invalid === 'ip'"
                placeholder="输入车端地址"
                inputmode="decimal"
                spellcheck="false"
              />
            </label>
            <p class="hintbox">
              <Info />
              只填内网 IP，无需端口。中控通过 8091 订阅网关，上报后自动识别车机 ID 和车型。
            </p>
          </template>
          <template v-else-if="type === 'remove'">
            <strong>{{ item.key }}</strong>
            <p>移除后，中控将停止订阅此地址。车端服务保持运行。</p>
          </template>
          <template v-else>
            <strong>
              工单 #{{ item.id }}　{{
                item.route ? item.route.names.join(' → ') : item.src + ' → ' + item.dst
              }}
            </strong>
            <p>撤销后退出队列。此操作不会向车辆发送停车指令。</p>
          </template>
        </fieldset>
      </div>
      <div v-if="error || !online || (type === 'order' && staleTarget)" class="form-error" role="alert">
        <TriangleAlert />
        {{ !online ? '中控断开，恢复连接后可继续提交。' : error || orderHint }}
      </div>
      <footer>
        <span v-if="isOrder && mapReady && mapImage" class="summary" role="status">
          <strong v-if="selected.length">{{ selected.length }} 站</strong>
          <Info v-else />
          {{ orderHint }}
        </span>
        <button name="back" type="button" class="btn" :disabled="submitting" @click="close">返回</button>
        <button
          type="submit"
          class="btn"
          :class="{ destructive, primary: !isOrder || (routeReady && !canPreview) }"
          :disabled="inactive || (isOrder && !routeReady)"
        >
          <Check />
          {{ submitting ? '正在提交…' : action[type] }}
        </button>
        <button
          v-if="isOrder"
          class="btn primary"
          value="plan"
          type="submit"
          :disabled="inactive || !canPreview"
        >
          <Route />
          创建并规划
        </button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
dialog {
  width: min(430px, calc(100% - 28px));
  max-width: 100%;
  max-height: none;
  padding: 0;
  border: 0;
  border-radius: 13px;
  background: white;
  color: inherit;
  box-shadow: 0 18px 70px #0d25434a;
}
dialog.order {
  width: min(1260px, calc(100% - 24px));
}
.order fieldset {
  gap: 14px;
}
.order .body {
  padding: 14px 18px;
}
.order-settings {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(152px, 18%);
  gap: 20px;
}
.order-settings label {
  min-width: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  font-size: 14px;
}
.order footer {
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px 18px;
}
.order footer button {
  padding-inline: 10px;
}
.summary {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #456080;
  flex: 1 1 300px;
  font-size: 13px;
  line-height: 1.5;
}
.summary strong {
  color: #1954c9;
  background: #edf4ff;
  white-space: nowrap;
  padding: 4px 8px;
  border-radius: 6px;
}
.order select {
  font-size: 14px;
}
@media (max-width: 740px) {
  .order-settings label {
    grid-template-columns: minmax(0, 1fr);
  }
  .order-settings {
    gap: 8px;
    grid-template-columns: minmax(0, 1fr) 86px;
  }
  .order .body,
  .order footer {
    padding: 10px;
  }
  .order footer {
    gap: 5px;
  }
  .order footer button {
    padding-inline: 8px;
  }
  .order footer button svg {
    display: none;
  }
  .summary {
    flex-basis: 100%;
  }
}
dialog::backdrop {
  background: #0f223c72;
}
form.panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-height: calc(100dvh - 32px);
}
.title,
footer {
  flex: none;
}
.body {
  display: block;
  overflow-y: auto;
  overscroll-behavior: contain;
}
fieldset {
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 17px;
  border: 0;
  padding: 0;
  margin: 0;
}
label {
  font-weight: 550;
  overflow-wrap: anywhere;
}
input,
select {
  width: 100%;
  color: #172a45;
  font-weight: 400;
}
input:focus,
select:focus {
  outline: 3px solid #e5eeff;
  border-color: #6594ef;
}
[aria-invalid='true'] {
  border-color: #d45154;
}
.password {
  position: relative;
  margin-top: -9px;
}
.password input {
  padding-right: 44px;
}
.password button {
  position: absolute;
  right: 5px;
  top: 4px;
}
.shared {
  flex-direction: row;
  align-items: center;
  line-height: 1.55;
  font-weight: 400;
}
.shared input {
  flex: none;
  width: 16px;
  height: 16px;
  margin: 0;
  accent-color: var(--blue);
}
.hintbox,
.form-error {
  display: flex;
  align-items: flex-start;
  line-height: 1.65;
  gap: 8px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.hintbox {
  padding: 10px 12px;
  background: #f3f7fe;
  color: #43618b;
  border-radius: 7px;
}
.hintbox svg,
.form-error svg {
  margin: 2px 0 0;
}
.form-error {
  padding: 0 22px 14px;
  color: #ad2736;
}
strong {
  overflow-wrap: anywhere;
}
.btn.primary.destructive {
  background: #b92d40;
  border-color: #b92d40;
}
.btn.primary.destructive:hover {
  background: #a31d30;
}
@media (max-width: 480px) {
  .body {
    padding: 16px;
  }
  fieldset {
    gap: 14px;
  }
  footer {
    padding: 12px 16px;
  }
  .form-error {
    padding: 0 16px 12px;
  }
  input,
  select {
    font-size: 16px;
    padding: 0 7px;
  }
}
</style>
