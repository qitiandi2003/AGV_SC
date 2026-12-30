<script setup>
import { computed, ref, watch, nextTick } from 'vue'
import { Inbox, Search, ArrowRight, ChevronDown, ListFilter } from '@lucide/vue'
import { orders, vehicles, online, readOnly, busy, stamp, label, modelName, send, toast } from './store'
const props = defineProps({ recent: Number })
const filter = defineModel('filter', { required: true })
const query = defineModel('query', { required: true })
const emit = defineEmits(['dispatch', 'cancel', 'events', 'vehicle'])
const expanded = ref(null)
const status = (j) =>
  j.cancelled ? 'closed' : j.done ? 'done' : j.run?.state || (j.auto?.phase === 'review' ? 'review' : 'ready')
async function retry(j) {
  if (j.target && !window.confirm('将解除工单 #' + j.id + ' 当前的车辆分配，重新比较其他可用车辆。继续吗？'))
    return
  if (await send('orders/retry', { id: j.id, rev: j.rev })) toast('正在重新选车 #' + j.id)
}
const filters = [
  ['all', '全部', () => true],
  ['open', '待处理', (j) => !j.cancelled && !j.done],
  ['review', '待复核', (j) => status(j) === 'review' || status(j) === 'pickup_done'],
  ['running', '执行中', (j) => status(j) === 'running'],
  ['done', '已完成', (j) => j.done],
  ['closed', '已撤销', (j) => !!j.cancelled],
]
const serial = (j) => j.run?.serial || j.target || j.candidate
const fleet = computed(
  () =>
    new Map(
      vehicles.value
        .filter((v) => v.id && !['conflict', 'mismatch'].includes(v.status))
        .map((v) => [v.id, v]),
    ),
)
const assigned = (j) => fleet.value.get(serial(j))
const searched = computed(() => {
  const term = query.value.trim().toLowerCase()
  return orders.value.filter(
    (j) =>
      !term ||
      [
        '#' + j.id,
        j.src,
        j.dst,
        j.route?.mapName,
        j.route?.names.join(' '),
        j.route?.assignments
          ?.map((a) => [a.target, modelName(a.model), fleet.value.get(a.target)?.host].join(' '))
          .join(' '),
        j.reason,
        j.auto && '自动选车 ' + j.auto.reason,
        j.model,
        modelName(j.model),
        serial(j),
        assigned(j)?.host,
        assigned(j) && label(assigned(j)),
      ]
        .join(' ')
        .toLowerCase()
        .includes(term),
  )
})
const tabs = computed(() =>
  filters.map(([id, name, test]) => ({ id, name, items: searched.value.filter(test) })),
)
const rows = computed(() => tabs.value.find((t) => t.id === filter.value)?.items || [])
const clear = () => {
  filter.value = 'all'
  query.value = ''
}
function block(j) {
  if (!online.value) return '等待中控重连'
  const v = assigned(j)
  if (!v || !v.navigation?.enabled) return '等待车机及导航通道匹配'
  if (v.navigation.active && v.navigation.active !== j.id) return '该车正在处理另一张工单'
  if (j.route && !j.run && v.navigation.mapId !== j.route.map) return '请先加载工单绑定的地图'
  return ''
}
watch(
  () => rows.value.find((j) => j.id === props.recent)?.id,
  async (id) => {
    if (!id) return
    await nextTick()
    document.getElementById('order-' + id)?.scrollIntoView({ block: 'nearest' })
  },
  { immediate: true },
)
</script>
<template>
  <section class="panel queue">
    <div class="title">
      <div class="filters" role="group" aria-label="工单状态">
        <button v-for="t in tabs" :key="t.id" :aria-pressed="filter === t.id" @click="filter = t.id">
          {{ t.name }}
          <small>{{ t.items.length }}</small>
        </button>
      </div>
      <div class="search">
        <Search />
        <input aria-label="搜索工单" v-model="query" type="search" placeholder="搜索单号、工位、车辆或状态" />
      </div>
    </div>
    <div class="heading" aria-hidden="true">
      <span>编号与优先级</span>
      <span>运输路线</span>
      <span>执行车辆</span>
      <span>当前状态</span>
      <span>操作</span>
    </div>
    <article v-for="j in rows" :id="'order-' + j.id" :key="j.id" :class="{ marked: recent === j.id }">
      <div class="row">
        <div class="id">
          <b>#{{ j.id }}</b>
          <small :class="['level', 'p' + j.priority]">{{ ['', '低', '普通', '紧急'][j.priority] }}</small>
        </div>
        <div class="path">
          <template v-if="j.route">
            <div class="itinerary">
              <strong>
                {{ j.route.names.length <= 3 ? j.route.names.join(' → ') : j.src + ' → … → ' + j.dst }}
              </strong>
              <small>
                已到 {{ j.route.completed }}/{{ j.route.names.length }} 站 · {{ j.route.mapName }}
              </small>
              <span v-if="!j.cancelled && !j.done && j.route.names.length > 1">
                第 {{ j.route.completed + 1 }} 站 · {{ j.route.names[j.route.completed] }}
              </span>
            </div>
          </template>
          <template v-else>
            <strong>{{ j.src }}</strong>
            <ArrowRight />
            <strong>{{ j.dst }}</strong>
          </template>
        </div>
        <div class="car-info">
          <template v-if="serial(j)">
            <span>
              {{ !j.target && !j.run ? '推荐 · ' : '' }}
              {{ assigned(j) ? label(assigned(j)) : j.model ? modelName(j.model) : '待连接' }}
            </span>
            <button
              class="link mono"
              v-if="assigned(j)"
              title="查看车辆详情"
              @click="emit('vehicle', assigned(j))"
            >
              {{ assigned(j).host || serial(j) }}
            </button>
            <span v-else class="mono">{{ serial(j) }}</span>
            <small v-if="j.auto">自动分配 · {{ j.auto.reason }}</small>
          </template>
          <span v-else-if="j.auto">中控自动选车</span>
          <span v-else>{{ j.model ? modelName(j.model) : '不限车型' }}</span>
        </div>
        <div class="status">
          <span class="pill" :class="status(j)">{{ j.reason }}</span>
        </div>
        <div class="actions">
          <template v-if="!readOnly && !j.cancelled && !j.done">
            <button
              class="btn primary"
              v-if="j.run || j.candidate"
              :disabled="!!block(j)"
              :title="block(j)"
              @click="emit('dispatch', j)"
            >
              {{
                j.route && !['review', 'running'].includes(j.run?.state)
                  ? '规划调度'
                  : ['review', 'pickup_done'].includes(j.run?.state)
                    ? '复核'
                    : j.run?.state === 'running'
                      ? '查看'
                      : '调度'
              }}
            </button>
            <button
              class="link cancel"
              v-if="!['review', 'running'].includes(j.run?.state)"
              :disabled="busy || !online"
              @click="emit('cancel', j)"
            >
              撤销
            </button>
          </template>
          <button
            class="link toggle"
            :aria-expanded="expanded === j.id"
            @click="expanded = expanded === j.id ? null : j.id"
          >
            {{ expanded === j.id ? '收起' : '详情' }}
            <ChevronDown />
          </button>
        </div>
      </div>
      <div class="extra" v-if="expanded === j.id">
        <span>登记于 {{ stamp(j.created) }}</span>
        <span v-if="serial(j)">车机 ID　{{ serial(j) }}</span>
        <span v-else-if="!j.auto">车型要求　{{ j.model ? modelName(j.model) : '不限' }}</span>
        <div v-if="j.auto" class="decision">
          <strong>首站选车记录</strong>
          <span v-for="c in j.auto.candidates" :key="c.host">
            {{ c.host }} ·
            {{ c.reason || (Number.isFinite(c.distance) ? c.distance.toFixed(2) + ' m' : '规划中')
            }}{{ j.target === c.serial ? ' · 已选' : '' }}
          </span>
          <button
            v-if="!readOnly && !j.cancelled && !j.run && ['review', 'assigned'].includes(j.auto.phase)"
            class="btn"
            :disabled="!online || busy"
            @click="retry(j)"
          >
            重新选车
          </button>
        </div>
        <span v-if="j.route || j.run?.map">地图 ID　{{ j.route?.map || j.run.map }}</span>
        <div v-if="j.route" class="stops">
          <span
            v-for="(name, i) in j.route.names"
            :key="name"
            :class="{ past: i < j.route.completed, next: i === j.route.completed && !j.cancelled }"
          >
            {{ i + 1 }} · {{ name }}{{ i < j.route.completed ? ' ✓' : '' }}
            <template v-if="j.route.assignments">
              · {{ modelName(j.route.assignments[i].model) }} ·
              {{ fleet.get(j.route.assignments[i].target)?.host || j.route.assignments[i].target }}
            </template>
          </span>
        </div>
        <b v-if="!j.cancelled && !j.done">
          {{
            (!j.target && j.auto?.reason) ||
            block(j) ||
            (j.route
              ? j.run?.reason || '规划调度将请求当前站路径，确认后才会行驶'
              : j.run?.state === 'pickup_done'
                ? '请先核对现场交接，再规划至终点'
                : j.run?.reason || '在实车调度中复核工位并请求规划')
          }}
        </b>
        <button class="link" @click="emit('events', j)">相关事件</button>
      </div>
    </article>
    <div v-if="!rows.length" class="empty">
      <component :is="orders.length ? ListFilter : Inbox" />
      {{ orders.length ? '没有符合条件的工单' : '暂无工单' }}
      <button v-if="orders.length" class="link" @click="clear">清除筛选</button>
      <span v-else-if="!readOnly">点击「新建工单」，在地图上按顺序添加站点。</span>
    </div>
    <div v-if="rows.length" class="note">
      优先级高的工单先执行，同级按单号排序。规划后需复核路线并确认启动。
    </div>
  </section>
</template>
<style scoped>
.decision {
  display: flex;
  flex-wrap: wrap;
  width: 100%;
  align-items: center;
  gap: 10px 18px;
}
.car-info small {
  color: #526989;
  font-size: 12px;
}
.queue {
  align-self: start;
}
.title {
  height: auto;
  min-height: 62px;
  gap: 10px;
  padding-block: 12px;
  flex-wrap: wrap;
}
.search {
  margin: 0;
  width: min(310px, 100%);
}
.filters,
.id,
.path,
.actions,
.extra {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.filters {
  gap: 5px;
}
.filters button {
  color: #48617e;
  font-weight: 550;
  border-radius: 7px;
  padding: 8px 12px;
}
.filters button:hover {
  background: #f6f8fd;
}
.filters button[aria-pressed='true'] {
  background: #eaf2ff;
  color: #1552c7;
}
.filters small {
  font-size: 13px;
  margin-left: 4px;
}
.row,
.heading {
  display: grid;
  grid-template-columns:
    minmax(110px, 0.65fr) minmax(155px, 1.7fr) minmax(145px, 1.1fr) minmax(154px, 1fr)
    204px;
  align-items: center;
  gap: 15px;
  padding: 17px 21px;
  overflow-wrap: anywhere;
}
.heading {
  background: #f5f8fc;
  font-size: 13px;
  color: #586f8b;
  padding-block: 11px;
}
.heading span:last-child {
  text-align: right;
}
article {
  border-bottom: 1px solid var(--line);
}
.marked {
  background: #f4f8ff;
  box-shadow: inset 3px 0 #3474ea;
}
.row:hover {
  background: #f8fbff;
}
.level {
  background: #edf2f8;
  font-size: 12px;
  color: #49617d;
  padding: 3px 6px;
  border-radius: 5px;
}
.p3 {
  background: #ffebe7;
  color: #b93424;
}
.path {
  color: #1d3657;
  gap: 8px;
}
.path svg {
  color: #7189ae;
}
.itinerary {
  display: grid;
  gap: 4px;
}
.itinerary small {
  color: var(--gray);
}
.itinerary span {
  color: #1c57bf;
  font-size: 13px;
}
.stops {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  width: 100%;
}
.stops span {
  padding: 5px 9px;
  border-radius: 6px;
  background: #e7edf5;
}
.stops .past {
  background: #daf5e9;
  color: #09724e;
}
.stops .next {
  background: #215fe5;
  color: white;
}
.car-info {
  display: grid;
  justify-items: start;
  gap: 4px;
  font-size: 14px;
  font-weight: 550;
  color: #1d3657;
}
.mono {
  font-size: 13px;
  white-space: normal;
  text-align: left;
}
.actions {
  justify-content: flex-end;
  gap: 12px;
}
.btn {
  height: 32px;
  padding: 0 11px;
}
.cancel {
  color: #ae393f;
}
.link {
  min-height: 26px;
}
.toggle {
  gap: 2px;
}
.toggle[aria-expanded='true'] svg {
  transform: rotate(180deg);
}
.extra {
  color: #486182;
  background: #f6f9fd;
  font-size: 13px;
  padding: 12px 20px;
  gap: 9px 20px;
  overflow-wrap: anywhere;
}
.extra .link {
  margin-left: auto;
}
.pill {
  white-space: normal;
  line-height: 1.5;
}
.running,
.ready {
  background: #eaf2ff;
  color: #2159ac;
}
.done {
  background: #dcf7ed;
  color: #08604d;
}
.review,
.pickup_done {
  background: #fff1dc;
  color: #934809;
}
@media (max-width: 950px) {
  .heading {
    display: none;
  }
  article {
    border-top: 1px solid var(--line);
    border-bottom: 0;
  }
  .row {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 10px 15px;
    padding: 14px;
  }
  .id {
    grid-area: 1/1;
  }
  .status {
    grid-area: 1/2;
    text-align: right;
  }
  .path {
    grid-area: 2/1/3/3;
  }
  .car-info {
    grid-area: 3/1;
  }
  .actions {
    grid-area: 3/2;
  }
  .title {
    padding-inline: 12px;
  }
  .filters button {
    padding: 7px 9px;
  }
}
@media (max-width: 520px) {
  .title .search {
    width: 100%;
  }
  .filters {
    flex-wrap: nowrap;
    overflow-x: auto;
    max-width: 100%;
  }
  .filters button {
    white-space: nowrap;
  }
  .filters button {
    font-size: 13px;
  }
  .car-info {
    grid-column: 1/-1;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 8px;
  }
  .actions {
    grid-area: 4/1/5/3;
    justify-content: flex-start;
    gap: 20px;
  }
  .actions button {
    min-height: 34px;
    font-size: 14px;
  }
}
</style>
