<script setup>
import { computed, ref, watch, nextTick } from 'vue'
import { ClipboardList, Inbox, Search, ArrowRight, ChevronDown, ListFilter } from '@lucide/vue'
import { orders, vehicles, online, readOnly, busy, stamp, label, modelName } from './store'
const props = defineProps({ recent: Number })
const filter = defineModel('filter', { required: true })
const query = defineModel('query', { required: true })
const emit = defineEmits(['dispatch', 'cancel', 'events', 'vehicle', 'create'])
const expanded = ref(null)
const status = (j) => (j.cancelled ? 'closed' : j.done ? 'done' : j.run?.state || 'ready')
const filters = [
  ['all', '全部', () => true],
  ['open', '待处理', (j) => !j.cancelled && !j.done],
  ['review', '待复核', (j) => status(j) === 'review' || status(j) === 'pickup_done'],
  ['running', '执行中', (j) => status(j) === 'running'],
  ['done', '已到终点', (j) => j.done],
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
        j.reason,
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
      <h2>
        <ClipboardList />
        运输工单
        <span>{{ rows.length }} / {{ orders.length }}</span>
      </h2>
      <div class="search">
        <Search />
        <input aria-label="搜索工单" v-model="query" type="search" placeholder="编号、工位、车机或状态" />
      </div>
    </div>
    <div class="filters" role="group" aria-label="工单状态">
      <button v-for="t in tabs" :key="t.id" :aria-pressed="filter === t.id" @click="filter = t.id">
        {{ t.name }}
        <small>{{ t.items.length }}</small>
      </button>
    </div>
    <div class="heading" aria-hidden="true">
      <span>编号与优先级</span>
      <span>起点与终点</span>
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
          <strong>{{ j.src }}</strong>
          <ArrowRight />
          <strong>{{ j.dst }}</strong>
        </div>
        <div class="car-info">
          <template v-if="serial(j)">
            <span>
              {{ j.run ? '执行' : j.target ? '指定' : '推荐' }} ·
              {{ assigned(j) ? label(assigned(j)) : j.model ? modelName(j.model) : '待连接' }}
            </span>
            <button
              class="link mono"
              v-if="assigned(j)"
              title="查看车辆详情"
              @click="emit('vehicle', assigned(j))"
            >
              {{ serial(j) }}
            </button>
            <span v-else class="mono">{{ serial(j) }}</span>
          </template>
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
                ['review', 'pickup_done'].includes(j.run?.state)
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
        <span>车型要求　{{ j.model ? modelName(j.model) : '不限' }}</span>
        <span v-if="j.run?.map">地图 ID　{{ j.run.map }}</span>
        <b v-if="!j.cancelled && !j.done">
          {{
            block(j) ||
            (j.run?.state === 'pickup_done'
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
      <button v-else-if="!readOnly" class="link" :disabled="!online" @click="emit('create')">
        登记第一张工单
      </button>
    </div>
    <div class="note">按优先级和登记时间排序。登记后需复核两段路径，车辆到达终点后请现场核对交接。</div>
  </section>
</template>
<style scoped>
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
  padding: 12px 20px;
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
  grid-template-columns: minmax(110px, 0.65fr) minmax(155px, 1.7fr) minmax(145px, 1.1fr) minmax(
      154px,
      1fr
    ) 168px;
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
.car-info {
  display: grid;
  justify-items: start;
  gap: 4px;
  font-size: 13px;
  color: #425d7d;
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
  .filters {
    padding: 9px 12px;
  }
  .filters button {
    padding: 7px 9px;
  }
}
@media (max-width: 520px) {
  .title .search {
    width: 100%;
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
