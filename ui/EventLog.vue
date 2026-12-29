<script setup>
import { computed, ref, shallowRef } from 'vue'
import { Activity, ChevronRight, Search, Pause, Play, Inbox } from '@lucide/vue'
import { events, vehicles, label, stamp, time } from './store'
const props = defineProps({ compact: Boolean })
const query = defineModel('query', { required: true }),
  vehicle = defineModel('vehicle', { required: true })
const emit = defineEmits(['clear', 'vehicle-detail'])
const category = ref(''),
  snapshot = shallowRef(null)
const source = computed(() => snapshot.value || events.value)
const categories = computed(() => [
  ...new Set([...source.value.map((e) => e.category), category.value].filter(Boolean)),
])
const car = computed(() => vehicles.value.find((v) => v.key === vehicle.value))
function matches(v, message) {
  return !!v && [v.key, v.id, v.lastId].some((id) => id && message.includes(id))
}
function related(message) {
  return vehicles.value.find((v) => matches(v, message))
}
const list = computed(() => {
  if (props.compact) return events.value.slice(0, 4)
  const term = query.value.toLowerCase().trim()
  const order = /^#\d+$/.test(term)
  return source.value.filter(
    (e) =>
      (!category.value || category.value === e.category) &&
      (!vehicle.value || matches(car.value, e.message)) &&
      (order
        ? e.message.match(/#\d+/g)?.includes(term)
        : [stamp(e.at), e.category, e.message].join(' ').toLowerCase().includes(term)),
  )
})
const waiting = computed(() =>
  snapshot.value ? events.value.filter((e) => e.seq > (snapshot.value[0]?.seq || 0)).length : 0,
)
function clear() {
  category.value = ''
  emit('clear')
}
</script>
<template>
  <section class="panel event-log">
    <div class="title">
      <h2>
        <Activity />
        {{ compact ? '最近事件' : '事件记录' }}
        <span v-if="!compact">{{ list.length }} / {{ source.length }}</span>
      </h2>
      <a v-if="compact" class="link" href="#events" @click="clear">
        全部记录
        <ChevronRight />
      </a>
      <button v-else class="link" @click="snapshot = snapshot ? null : events.slice()">
        <component :is="snapshot ? Play : Pause" />
        {{ snapshot ? '恢复刷新' + (waiting ? ' · ' + waiting + ' 条新记录' : '') : '暂停刷新' }}
      </button>
    </div>
    <div v-if="!compact" class="tools">
      <div class="search">
        <Search />
        <input aria-label="搜索事件" v-model="query" type="search" placeholder="关键词、车机 ID 或 #工单号" />
      </div>
      <select aria-label="事件类型" v-model="category">
        <option value="">全部类型</option>
        <option v-for="c in categories" :key="c">{{ c }}</option>
      </select>
      <select aria-label="关联车辆" v-model="vehicle">
        <option value="">全部车辆</option>
        <option v-if="vehicle && !car" :value="vehicle">{{ vehicle }}</option>
        <option v-for="v in vehicles" :key="v.key" :value="v.key">{{ label(v) }} · {{ v.host }}</option>
      </select>
      <button v-if="query || category || vehicle" class="link" @click="clear">清除筛选</button>
      <span>{{ snapshot ? '已暂停列表刷新，车辆状态仍在更新' : '最近 100 条' }}</span>
    </div>
    <div v-for="e in list" class="log" :key="e.seq">
      <span>{{ compact ? time(e.at) : stamp(e.at) }}</span>
      <b>{{ e.category }}</b>
      <div>{{ e.message }}</div>
      <button
        class="link"
        v-if="!compact && related(e.message)"
        @click="emit('vehicle-detail', related(e.message))"
      >
        车辆详情
      </button>
    </div>
    <div v-if="!list.length" class="empty">
      <Inbox />
      {{ source.length ? '没有符合条件的事件' : '暂无事件' }}
    </div>
  </section>
</template>
<style scoped>
.tools {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
  padding: 16px 20px;
  background: #f8fafd;
  border-bottom: 1px solid var(--line);
}
.tools span {
  margin-left: auto;
  color: #516786;
  font-size: 13px;
}
.search {
  margin: 0;
  width: min(310px, 100%);
}
.search input {
  background: white;
}
.log {
  font-size: 14px;
}
.log .link {
  margin-left: auto;
}
.log span {
  font-size: 13px;
}
@media (max-width: 760px) {
  .tools {
    padding: 12px;
    gap: 8px;
  }
  .search {
    width: 100%;
  }
  .tools select {
    max-width: 100%;
    flex: auto;
  }
  .log .link {
    margin: 0;
  }
  .log div {
    order: 4;
  }
}
</style>
