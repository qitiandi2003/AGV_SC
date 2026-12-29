<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { X, Check, ArrowLeftRight, Info, Eye, EyeOff, TriangleAlert } from '@lucide/vue'
import { vehicles, models, send, toast, online, busy, label, notice, readOnly } from './store'

const props = defineProps({ modal: Object })
const emit = defineEmits(['close', 'created'])
const { type, item } = props.modal
const title = {
  board: '连接主控',
  add: '登记车端地址',
  order: '登记运输工单',
  cancel: '撤销工单',
  remove: '移除车端地址',
}
const action = {
  board: '确认连接',
  add: '确认登记',
  order: '确认登记',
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
const car = type === 'order' ? item?.vehicle : null
const modelOf = (v) => v?.catalog?.model?.id || v?.modelId || v?.expected || ''
const available = (v) => v?.online && v.id && v.status === 'online' && !!v.catalog?.model?.id
const f = ref({
  src: item?.src || '',
  dst: item?.dst || '',
  model: modelOf(car),
  target: available(car) ? car.id : '',
  priority: [1, 2, 3].includes(item?.priority) ? item.priority : 2,
})
const allowed = computed(() =>
  vehicles.value.filter((v) => available(v) && (!f.value.model || f.value.model === modelOf(v))),
)
const assigned = computed(() => allowed.value.find((v) => v.id === f.value.target))
const staleTarget = computed(() => !!f.value.target && !assigned.value)
const peers = computed(() => vehicles.value.find((v) => v.key === item?.key)?.sharedHosts || [])
const peersChanged = computed(
  () =>
    shared.value && item?.sharedHosts?.length && peers.value.some((host) => !item.sharedHosts.includes(host)),
)

// Dispatch already passes its stations. Other entry points only need to read
// the selected vehicle's current map through the existing local gateway.
const sourceStations = computed(
  () =>
    Array.isArray(item?.stations) &&
    car?.id &&
    (!f.value.target || f.value.target === car.id) &&
    (!f.value.model || f.value.model === modelOf(car)),
)
const suggestions = ref(null)
const stationKey = computed(() =>
  type === 'order' && !sourceStations.value && !readOnly && online.value && assigned.value?.navigation?.online
    ? assigned.value.key
    : '',
)
watch(
  stationKey,
  (key, _, cleanup) => {
    suggestions.value = null
    if (!key) return
    const socket = new WebSocket(
      'ws://' + location.host + '/api/v1/navigation?key=' + encodeURIComponent(key),
    )
    socket.onmessage = ({ data }) => {
      if (stationKey.value !== key || typeof data !== 'string') return
      try {
        const msg = JSON.parse(data)
        if (msg.type === 'dispatch')
          suggestions.value = msg.state?.map_id && Array.isArray(msg.stations) ? msg.stations : null
      } catch {
        suggestions.value = null
        socket.close()
      }
    }
    socket.onclose = () => {
      suggestions.value = null
    }
    cleanup(() => {
      socket.onclose = socket.onmessage = null
      socket.close()
    })
  },
  { immediate: true },
)
const stationNames = computed(() => {
  const options = sourceStations.value ? item.stations : suggestions.value
  return options?.map((t) => t.name).filter(Boolean) || []
})
const field = ref(f.value.src ? 'dst' : 'src')
function choose(name) {
  const key = field.value
  f.value[key] = name
  clearError()
  if (key === 'src' && !f.value.dst) field.value = 'dst'
  focus(field.value)
}
function swap() {
  const src = f.value.src
  f.value.src = f.value.dst
  f.value.dst = src
  clearError()
}
function changeModel() {
  if (staleTarget.value) f.value.target = ''
  clearError()
}
const orderHint = computed(() => {
  if (staleTarget.value) return '目标车机已不可用，请重新选择或改为待匹配。'
  if (assigned.value && !assigned.value.navigation?.enabled)
    return '该车暂无自动导航接口。工单可登记，需等待车端接入。'
  if (assigned.value?.catalog?.busy || assigned.value?.navigation?.active)
    return '该车正在作业。工单登记后将等待车辆空闲。'
  if (
    stationNames.value.length &&
    [f.value.src, f.value.dst].some((v) => v.trim() && !stationNames.value.includes(v.trim()))
  )
    return '有工位名称未匹配。可先登记，规划前请在对应地图补齐工位。'
  return '登记后进入队列。需在实车调度页复核路线并确认启动。'
})
function focus(name) {
  dialog.value?.querySelector('[name="' + name + '"]')?.focus()
}
onMounted(() => {
  dialog.value.showModal()
  focus(type === 'order' ? field.value : destructive ? 'back' : type === 'board' ? 'password' : 'ip')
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
async function submit() {
  if (inactive.value || composing) return
  clearError()
  let path, body
  if (type === 'order') {
    const src = f.value.src.trim(),
      dst = f.value.dst.trim()
    if (!src || !dst) return warn(!src ? 'src' : 'dst', '请填写起点和终点。')
    if (src === dst) return warn('dst', '起点和终点不能相同。')
    if (staleTarget.value) return warn('target', orderHint.value)
    path = 'orders'
    body = { ...f.value, src, dst }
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
    if (type === 'order' && result.order_id) emit('created', { id: result.order_id, ...body })
    emit('close')
  } finally {
    submitting.value = false
  }
}
</script>
<template>
  <dialog
    ref="dialog"
    :class="{ wide: type === 'order' }"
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
          <template v-if="type === 'order'">
            <div class="pair">
              <label>
                起点
                <input
                  name="src"
                  v-model="f.src"
                  list="station-names"
                  maxlength="50"
                  required
                  :aria-invalid="invalid === 'src'"
                  @focus="field = 'src'"
                  placeholder="输入现场工位"
                />
              </label>
              <button
                class="swap icon"
                type="button"
                title="交换工位"
                aria-label="交换工位"
                :disabled="!f.src && !f.dst"
                @click="swap"
              >
                <ArrowLeftRight />
              </button>
              <label>
                终点
                <input
                  name="dst"
                  v-model="f.dst"
                  list="station-names"
                  maxlength="50"
                  required
                  :aria-invalid="invalid === 'dst'"
                  @focus="field = 'dst'"
                  placeholder="输入现场工位"
                />
              </label>
            </div>
            <datalist id="station-names">
              <option v-for="name in stationNames" :key="name" :value="name" />
            </datalist>
            <div v-if="stationNames.length" class="stations">
              <span>填入{{ field === 'src' ? '起点' : '终点' }}</span>
              <button
                v-for="name in stationNames"
                :key="name"
                type="button"
                :title="name"
                @click="choose(name)"
              >
                {{ name }}
              </button>
            </div>
            <div class="pair">
              <label>
                所需车型
                <select v-model="f.model" @change="changeModel">
                  <option value="">不限车型</option>
                  <option v-for="m in models" :value="m.id" :key="m.id">{{ m.name }}</option>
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
            <label>
              目标车机
              <select name="target" v-model="f.target" :aria-invalid="staleTarget">
                <option value="">待匹配</option>
                <option v-if="staleTarget" :value="f.target" disabled>{{ f.target }} · 不可用</option>
                <option v-for="v in allowed" :key="v.id" :value="v.id">
                  {{ label(v) }} · {{ v.id }} · {{ v.host }}
                </option>
              </select>
            </label>
            <p class="hintbox" v-if="!staleTarget">
              <Info />
              {{ orderHint }}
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
            <strong>工单 #{{ item.id }}　{{ item.src }} → {{ item.dst }}</strong>
            <p>撤销后退出队列。此操作不会向车辆发送停车指令。</p>
          </template>
        </fieldset>
      </div>
      <div v-if="error || !online || (type === 'order' && staleTarget)" class="form-error" role="alert">
        <TriangleAlert />
        {{ !online ? '中控断开，恢复连接后可继续提交。' : error || orderHint }}
      </div>
      <footer>
        <button name="back" type="button" class="btn" :disabled="submitting" @click="close">返回</button>
        <button
          type="submit"
          class="btn primary"
          :class="{ destructive }"
          :disabled="inactive || (type === 'order' && staleTarget)"
        >
          <Check />
          {{ submitting ? '正在提交…' : action[type] }}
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
dialog.wide {
  width: min(525px, calc(100% - 28px));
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
.swap {
  margin-top: 24px;
  color: var(--blue);
}
.stations {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  overflow-y: auto;
  max-height: 90px;
  margin-top: -6px;
  font-size: 12px;
  color: var(--gray);
}
.stations button {
  background: #f2f6fd;
  border: 1px solid #d9e5fa;
  border-radius: 5px;
  padding: 4px 9px;
  color: #365d96;
  overflow-wrap: anywhere;
  max-width: 100%;
}
.stations button:hover {
  color: var(--blue);
  border-color: var(--blue);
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
  .pair {
    gap: 6px;
  }
  input,
  select {
    font-size: 16px;
    padding: 0 7px;
  }
  .swap {
    flex: none;
  }
}
</style>
