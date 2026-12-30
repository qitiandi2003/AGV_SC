<script setup>
import { computed, ref } from 'vue'
import { ArrowDown, ArrowUp, Check, ListOrdered, Plus, X } from '@lucide/vue'
import NavMap from './NavMap.vue'

const props = defineProps({
  stations: Array,
  cars: Array,
  base: Object,
  raster: Object,
  feed: Object,
})
const selected = defineModel({ required: true })
const automatic = defineModel('automatic', { default: false })
const indexes = computed(() => new Map(selected.value.map((p, i) => [p.name, i + 1])))
const draft = defineModel('pending', { default: null })
const name = ref('')
const recipient = ref(props.base.id)
const currentCar = computed(() =>
  props.cars.find((c) => c.target === (automatic.value ? props.base.id : recipient.value)),
)
const markers = computed(() => [
  ...props.stations.filter((p) => !indexes.value.has(p.name)),
  ...selected.value.map((p, i) => ({ ...p, name: i + 1 + ' · ' + p.name })),
])
function addDraft() {
  if (!draft.value || !currentCar.value || duplicate.value) return
  let title = name.value.trim()
  if (!title) {
    let i = 1
    do title = '临时点 ' + i++
    while (indexes.value.has(title) || props.stations.some((p) => p.name === title))
  }
  toggle({ ...draft.value, name: title, temporary: true })
  cancelDraft()
}
function cancelDraft() {
  draft.value = null
  name.value = ''
}
const duplicate = computed(
  () => indexes.value.has(name.value.trim()) || props.stations.some((p) => p.name === name.value.trim()),
)
function assign(i, id) {
  const car = props.cars.find((c) => c.target === id)
  if (car) selected.value = selected.value.map((p, index) => (index === i ? { ...p, car } : p))
}
const valid = (p) =>
  props.cars.some((c) => c.target === p.car.target && c.map === p.car.map && c.model === p.car.model)
function toggle(p) {
  selected.value = indexes.value.has(p.name)
    ? selected.value.filter((s) => s.name !== p.name)
    : currentCar.value
      ? [...selected.value, { ...p, car: currentCar.value }]
      : selected.value
}
function move(i, by) {
  const next = selected.value.slice()
  next.splice(i + by, 0, ...next.splice(i, 1))
  selected.value = next
}
const coords = (p) =>
  p.x.toFixed(2) + '，' + p.y.toFixed(2) + ' m · ' + Math.round((p.yaw * 180) / Math.PI) + '°'
</script>
<template>
  <section aria-label="地图点位设置">
    <div class="editor">
      <div class="plan">
        <NavMap
          draft-only
          :map="raster"
          :state="feed?.state"
          :nearby="feed?.nearby"
          :vehicle-label="base.host"
          mode="goal"
          :stations="markers"
          :target="draft"
          @pick="draft = $event"
        />
        <div v-if="draft" class="draft">
          <div class="tools">
            <strong>临时点</strong>
            <small>{{ coords(draft) }}</small>
            <button class="link" type="button" @click="cancelDraft">取消选点</button>
          </div>
          <div class="add">
            <input
              v-model="name"
              maxlength="50"
              placeholder="名称选填，仅用于本单"
              aria-label="临时点名称"
              :aria-invalid="duplicate"
              @keydown.enter.prevent="!$event.isComposing && addDraft()"
            />
            <button type="button" class="btn primary" :disabled="!currentCar || duplicate" @click="addDraft">
              <Plus />
              添加站点
            </button>
          </div>
          <p v-if="duplicate" role="alert">名称已存在，请换一个名称。</p>
        </div>
      </div>
      <div class="allocation">
        <div class="assignment-mode" role="group" aria-label="派车方式">
          <button type="button" :aria-pressed="!automatic" @click="automatic = false">指定车辆</button>
          <button type="button" :aria-pressed="automatic" @click="automatic = true">中控自动选车</button>
        </div>
        <p v-if="automatic">整单交给一辆车。需要多车接力时，请切换到指定车辆。</p>
        <label v-else-if="cars.length > 1 || !currentCar">
          新增站点用车
          <select aria-label="新增站点用车" v-model="recipient">
            <option v-if="!currentCar" disabled :value="recipient">车辆不可用，请重新选择</option>
            <option v-for="car in cars" :key="car.target" :value="car.target">{{ car.label }}</option>
          </select>
        </label>
        <template v-if="stations.length">
          <div class="tools">
            <strong>已保存工位</strong>
            <button
              type="button"
              class="link"
              :disabled="!currentCar || stations.every((p) => indexes.has(p.name))"
              @click="
                selected = [
                  ...selected,
                  ...stations.filter((p) => !indexes.has(p.name)).map((p) => ({ ...p, car: currentCar })),
                ]
              "
            >
              <Check />
              全选工位
            </button>
          </div>
          <div class="choices">
            <button
              v-for="p in stations"
              :key="p.name"
              type="button"
              :title="coords(p)"
              :aria-label="p.name"
              :aria-pressed="indexes.has(p.name)"
              @click="toggle(p)"
            >
              <b v-if="indexes.has(p.name)">{{ indexes.get(p.name) }}</b>
              {{ p.name }}
            </button>
          </div>
        </template>
        <div class="tools">
          <strong>
            <ListOrdered />
            执行顺序
            <span>{{ selected.length }} 站</span>
          </strong>
          <button type="button" v-if="selected.length" class="link" @click="selected = []">清空</button>
        </div>
        <ol v-if="selected.length">
          <li v-for="(p, i) in selected" :key="p.name">
            <b>{{ i + 1 }}</b>
            <div>
              {{ p.name }}
              <small>{{ coords(p) }}</small>
              <select
                v-if="!automatic && (cars.length > 1 || !valid(p))"
                :aria-label="'第 ' + (i + 1) + ' 站执行车辆'"
                :value="valid(p) ? p.car.target : ''"
                :aria-invalid="!valid(p)"
                @change="assign(i, $event.target.value)"
              >
                <option v-if="!valid(p)" value="" disabled>请重新分配</option>
                <option v-for="car in cars" :key="car.target" :value="car.target">{{ car.label }}</option>
              </select>
              <small v-else-if="!automatic">{{ p.car.label }}</small>
            </div>
            <button type="button" :disabled="i === 0" :aria-label="'上移 ' + p.name" @click="move(i, -1)">
              <ArrowUp />
            </button>
            <button
              type="button"
              :disabled="i === selected.length - 1"
              :aria-label="'下移 ' + p.name"
              @click="move(i, 1)"
            >
              <ArrowDown />
            </button>
            <button type="button" :aria-label="'移除 ' + p.name" @click="toggle(p)"><X /></button>
          </li>
        </ol>
        <div class="empty-list" v-else>
          <strong>添加第一站</strong>
          <p>
            {{
              stations.length
                ? '按顺序点击工位，或在地图上添加临时点。'
                : '点击地图选点，拖动可指定车头朝向。'
            }}
          </p>
          <p>运送货物时，依次添加装料站和卸料站。</p>
        </div>
      </div>
    </div>
  </section>
</template>
<style scoped>
.assignment-mode {
  display: flex;
  background: #eff4fa;
  border-radius: 9px;
  padding: 4px;
  gap: 4px;
}
.assignment-mode button {
  flex: 1;
  justify-content: center;
  min-height: 34px;
  color: #516887;
  font-weight: 550;
  border-radius: 6px;
}
.assignment-mode button[aria-pressed='true'] {
  background: white;
  box-shadow: 0 1px 4px #1a417022;
  color: #1a56c6;
}
.allocation label {
  flex: none;
  font-size: 14px;
  color: #1d3657;
}
.allocation ol {
  flex: 0 1 auto;
}
.allocation {
  border-left: 1px solid var(--line);
  padding-left: 18px;
}
.draft {
  background: #f3f7fe;
  border-radius: 9px;
  padding: 10px 12px;
  display: grid;
  gap: 8px;
}
.draft .tools {
  flex-wrap: wrap;
}
.draft small {
  flex: 1;
}
.draft p {
  color: #b32630;
}
.empty-list {
  background: #f7f9fc;
  border: 1px dashed #c9d6e8;
  border-radius: 10px;
  padding: 24px 14px;
  text-align: center;
}
.empty-list strong {
  display: block;
  color: #36547e;
  margin-bottom: 6px;
}
.tools strong {
  display: flex;
  gap: 7px;
  align-items: center;
  font-size: 15px;
}
.tools strong span {
  color: #2455ba;
  font-size: 13px;
  font-weight: 500;
}
section,
.tools,
.choices,
li,
button {
  display: flex;
  align-items: center;
  gap: 8px;
}
section {
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
  min-width: 0;
}
.editor {
  display: grid;
  grid-template-columns: minmax(0, 1.65fr) minmax(365px, 1fr);
  gap: 18px;
  width: 100%;
}
.plan,
.allocation {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.plan {
  --nav-height: clamp(260px, calc(100dvh - 480px), 540px);
}
.add {
  display: flex;
  gap: 10px;
}
.add input {
  min-width: 0;
  flex: 1;
}
select {
  width: 100%;
  font-size: 14px;
  max-width: 100%;
  min-width: 0;
}
li select {
  margin-top: 5px;
  height: 32px;
  font-size: 14px;
  padding-inline: 4px;
}
li div {
  min-width: 0;
}
li select[aria-invalid='true'] {
  border-color: #c62626;
}
@media (max-width: 920px) {
  .allocation {
    border: 0;
    padding: 0;
  }
  .plan {
    --nav-height: clamp(220px, 33dvh, 345px);
  }
  .editor {
    grid-template-columns: minmax(0, 1fr);
  }
}
li div {
  overflow-wrap: anywhere;
  flex: 1;
}
small,
p {
  color: #61738d;
  font-size: 13px;
  display: block;
  font-weight: 400;
}
.tools {
  justify-content: space-between;
}
.choices {
  flex-wrap: wrap;
  max-height: 136px;
  overflow: auto;
}
.choices button {
  border-radius: 7px;
  border: 1px solid #d7e1ee;
  padding: 6px 10px;
  min-height: 36px;
  overflow-wrap: anywhere;
  max-width: 100%;
}
.choices button[aria-pressed='true'] {
  background: #edf4ff;
  color: #1954c9;
  border-color: #86b3fe;
}
b {
  display: grid;
  place-items: center;
  min-width: 22px;
  height: 22px;
  border-radius: 6px;
  font-size: 12px;
  color: white;
  background: #2762d9;
}
ol {
  list-style: none;
  padding: 0;
  margin: 0;
  border: 1px solid var(--line);
  border-radius: 9px;
  max-height: clamp(220px, 42dvh, 570px);
  overflow: auto;
}
li {
  padding: 8px 10px;
  font-size: 15px;
  font-weight: 550;
  line-height: 1.55;
  gap: 5px;
}
li + li {
  border-top: 1px solid var(--line);
}
li div {
  margin-left: 6px;
}
li button {
  justify-content: center;
  color: #415979;
  border-radius: 6px;
  width: 32px;
  height: 34px;
}
@media (max-width: 520px) {
  li {
    padding: 8px 5px;
    gap: 2px;
  }
  li div {
    margin-left: 3px;
  }
  li button {
    width: 28px;
  }
  .draft {
    padding: 8px;
  }
  .add .btn {
    padding-inline: 8px;
  }
}
li button:hover:enabled {
  background: #edf4ff;
  color: var(--blue);
}
button:disabled {
  opacity: 0.4;
}
</style>
