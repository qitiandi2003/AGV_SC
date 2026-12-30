<script setup>
import { computed, ref, watch } from 'vue'
import { Route, OctagonPause } from '@lucide/vue'
import { label, online, readOnly, orders, toast } from './store'
import Dispatch from './Dispatch.vue'

const props = defineProps({ cars: Array, orderId: Number, initialKey: String, planRequest: Object })
const emit = defineEmits(['owning', 'planConsumed', 'focusCar', 'create', 'created'])
const panels = new Map()
const camera = new Map()
const owners = ref(new Set())
const focus = ref(props.cars.some((v) => v.key === props.initialKey) ? props.initialKey : props.cars[0]?.key)
watch(focus, (key) => emit('focusCar', key), { immediate: true })
const tracked = ref(props.orderId)
watch(
  () => props.orderId,
  (id) => {
    tracked.value = id
    if (id && !owners.value.size && props.initialKey) focus.value = props.initialKey
  },
)
const task = computed(() => orders.value.find((j) => j.id === tracked.value && !j.done && !j.cancelled))
watch(
  [() => task.value?.target, () => owners.value.size],
  ([target, count]) => {
    if (!target || count) return
    const car = props.cars.find((v) => v.id === target)
    if (car) focus.value = car.key
  },
  { immediate: true },
)
function ownership(key, value) {
  if (value) owners.value.add(key)
  else owners.value.delete(key)
  emit('owning', owners.value.size > 0)
}
const nextOrders = computed(() =>
  orders.value.filter(
    (j) =>
      j.route &&
      !j.done &&
      !j.cancelled &&
      props.cars.some((v) => v.id === j.target && v.navigation.traffic?.next === j.id),
  ),
)
const unassigned = computed(() => orders.value.filter((j) => j.auto && !j.target && !j.cancelled && !j.done))
function planAll() {
  let count = 0
  let first
  for (const j of nextOrders.value) {
    const v = props.cars.find((v) => v.id === j.target)
    if (panels.get(v.key)?.planHead()) {
      first ||= j
      count++
    }
  }
  if (first) {
    tracked.value = first.id
    focus.value = props.cars.find((v) => v.id === first.target)?.key
  }
  toast(
    count
      ? '已请求 ' + count + ' 台车的路径规划，未启动车辆'
      : '暂无可规划的点位工单，请核对地图、定位和停车状态',
  )
}
function stop() {
  for (const key of owners.value) panels.get(key)?.requestStop()
}
function status(v) {
  const n = v.navigation,
    t = n.traffic
  if (!online.value || !n.online) return '等待导航连接'
  if (t?.reserved || n.running) return '正在占用通行区'
  if (t?.reason) return t.reason
  if (!n.located) return '等待可信定位'
  if (t?.waiting) return '工单 #' + t.waiting + ' · 待复核启动'
  return t?.next ? '队首工单 #' + t.next : '暂无点位工单'
}
</script>
<template>
  <section class="panel rules">
    <div class="car-tabs" role="group" aria-label="切换当前地图控制车辆">
      <button
        v-for="car in cars"
        :key="car.key"
        class="lane-head"
        :aria-pressed="focus === car.key"
        :disabled="owners.size > 0 && focus !== car.key"
        @click="focus = car.key"
      >
        <strong>{{ label(car) }} · {{ car.host }}</strong>
        <span>{{ status(car) }}</span>
      </button>
    </div>
    <div class="policy">
      <strong>互斥放行 · 按优先级和单号排队</strong>
      <span>紫色车位和路线仅供参考，请核对现场净空</span>
    </div>
    <button
      v-if="!readOnly"
      class="btn primary"
      :disabled="!online || !nextOrders.length || owners.size > 0"
      @click="planAll"
    >
      <Route />
      规划各车首单
    </button>
    <div v-if="nextOrders.length || unassigned.length" class="line">
      <a v-if="unassigned.length && !owners.size" href="#orders" class="link">
        自动选车 · {{ unassigned.length }} 单待分配
      </a>
      <span v-for="j in nextOrders" :key="j.id">
        #{{ j.id }} · {{ ['', '低', '普通', '紧急'][j.priority] }} · {{ j.route.names[j.route.completed] }}
        {{ j.auto ? ' · 自动分配给 ' + (cars.find((v) => v.id === j.target)?.host || j.target) : '' }}
      </span>
    </div>
  </section>
  <div v-if="owners.size" class="stop-line">
    当前页面正在控制 {{ [...owners].map((k) => cars.find((v) => v.key === k)?.host).join('、') }}
    <button class="btn" @click="stop">
      <OctagonPause />
      请求停车
    </button>
  </div>
  <div class="fleet-panels">
    <section
      v-for="car in cars"
      :key="car.key"
      v-show="focus === car.key"
      class="lane"
      :aria-label="car.host + ' 调度'"
    >
      <Dispatch
        fleet
        :camera="camera"
        :v="car"
        :focused="focus === car.key"
        :initial-order="(task ? task.target === car.id : car.key === props.initialKey) ? tracked : 0"
        :plan-request="planRequest?.serial === car.id ? planRequest : null"
        @create="emit('create', $event)"
        @created="emit('created', $event)"
        @plan-consumed="emit('planConsumed')"
        :ref="(node) => (node ? panels.set(car.key, node) : panels.delete(car.key))"
        @owning="ownership(car.key, $event)"
      />
    </section>
  </div>
</template>
<style scoped>
.rules,
.stop-line,
.line {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.rules {
  padding: 8px 12px;
}
.policy {
  display: grid;
  color: #536887;
  font-size: 12px;
  gap: 4px;
  margin: 0 6px;
}
.policy strong {
  color: #254876;
  font-size: 13px;
}
.line {
  width: 100%;
  border-top: 1px solid var(--line);
  padding-top: 10px;
}
.line span {
  background: #ecf3ff;
  padding: 6px 10px;
  border-radius: 6px;
  color: #2357b2;
  overflow-wrap: anywhere;
}
.stop-line {
  position: sticky;
  top: 6px;
  z-index: 4;
  background: #8d1e28;
  color: white;
  justify-content: space-between;
  border-radius: 9px;
  padding: 9px 14px;
}
.stop-line .btn {
  color: #a12229;
}
.car-tabs {
  flex: 1 1 490px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 235px), 1fr));
  gap: 8px;
}
.lane {
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  --nav-height: max(370px, 100dvh - 365px);
}
.lane-head {
  display: grid;
  text-align: left;
  gap: 4px;
  background: #f8fafd;
  border: 1px solid #cfdaeb;
  border-radius: 8px;
  color: #18365e;
  padding: 7px 12px;
  overflow-wrap: anywhere;
}
.lane-head strong::before {
  display: inline-block;
  content: '';
  width: 10px;
  height: 10px;
  margin-right: 7px;
  border-radius: 50%;
  background: #a53cba;
}
.lane-head[aria-pressed='true'] strong::before {
  background: #ffae13;
}
.lane-head:hover:enabled {
  border-color: #3971e8;
}
.lane-head[aria-pressed='true'] {
  color: white;
  background: #18365e;
  border-color: #18365e;
}
.lane-head span {
  font-size: 12px;
  opacity: 0.88;
  padding-left: 17px;
}
.lane :deep(.desk) {
  gap: 10px;
}
.lane :deep(.title) {
  height: 44px;
}
.lane :deep(.tracking),
.lane :deep(.interaction) {
  padding-block: 5px;
}
@media (min-width: 961px) {
  .lane :deep(.desk) {
    grid-template-columns: minmax(0, 1fr) clamp(350px, 24vw, 415px);
  }
}
@media (max-width: 960px) {
  .lane {
    --nav-height: max(310px, 49dvh);
  }
  .policy {
    flex: 1;
  }
}
.lane :deep(.controls .content) {
  padding: 14px;
}
</style>
