<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { CircuitBoard, ExternalLink, Gamepad2, Map, Monitor, Route, X } from '@lucide/vue'
import { online, readOnly, toast } from './store'

const props = defineProps({ v: Object, active: Boolean })
const pages = [
  ['manual', '手动控制', Gamepad2],
  ['map', '地图', Map],
  ['route', '路线', Route],
  ['devices', '设备', CircuitBoard],
]
const dialog = ref(null)
const page = ref(null)
const loading = ref(false)
const model = computed(() => props.v?.expected || props.v?.modelId)
const chassis = computed(() =>
  model.value === 'wheeltec_4ws' ? 'T280' : model.value === 'agilex_tracer_2' ? 'TRACER 2.0' : '',
)
const reason = computed(() => {
  const v = props.v
  if (!online.value) return '中控已断开，等待恢复'
  if (!v?.online) return '车端网关离线'
  if (v.status === 'conflict' || v.status === 'mismatch') return '车机 ID 或车型有冲突，请先核对接入信息'
  if (!v.id || v.board?.serial !== v.id) return '请在车队总览连接并核对主控'
  if (v.navigation?.active) return '工单 #' + v.navigation.active + ' 已绑定，等待工单释放'
  if (v.navigation?.running) return '导航执行中，等待车辆释放'
  if (props.active) return '当前有作业，等待释放'
  if (!chassis.value || v.catalog?.model?.id !== model.value || v.catalog.connected !== true)
    return '等待 ' + chassis.value + ' 底盘连接'
  if (v.catalog.model.live === false || v.bench || v.detail?.simulation) return '未接入实车通道'
  return ''
})
const registered = computed(() => !readOnly && !!chassis.value && props.v?.navigation?.enabled === true)
const session = computed(() => {
  const v = props.v
  if (!registered.value || reason.value) return null
  const catalog = v.catalog
  if (
    !/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(v.host) ||
    !/^\d{1,3}(\.\d{1,3}){3}$/.test(v.host) ||
    v.host.split('.').some((part) => Number(part) > 255 || String(Number(part)) !== part) ||
    !Number.isInteger(v.httpPort) ||
    v.httpPort < 1024 ||
    v.httpPort > 65534
  )
    return null
  return JSON.stringify([v.key, v.id, model.value, v.host, v.httpPort, catalog.boot, catalog.revision])
})
const src = computed(() =>
  session.value && page.value ? 'http://' + props.v.host + ':' + props.v.httpPort + '/#' + page.value[0] : '',
)
function open(item) {
  if (!session.value || !dialog.value || dialog.value.open) return
  loading.value = true
  page.value = item
  dialog.value.showModal()
}
function exit() {
  loading.value = false
  page.value = null
  dialog.value?.close()
}
// Do not carry an embedded session across a new vehicle, boot or order.
watch(
  session,
  () => {
    if (page.value) {
      exit()
      toast('车辆或接入状态已变化，已关闭内嵌工作台，请核实车端状态')
    }
  },
  { flush: 'sync' },
)
window.addEventListener('pagehide', exit)
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', exit)
  exit()
})
</script>

<template>
  <section v-if="registered" class="panel workbench">
    <div class="context">
      <h2>
        <Monitor />
        {{ chassis }} 车端工作台
      </h2>
      <span :class="{ unavailable: !session }">
        {{ session ? v.host : reason || '请核对车端工作台地址' }}
      </span>
      <small v-if="session">直接访问车端 · {{ v.catalog?.busy ? '控制已占用' : '控制权由车端分配' }}</small>
    </div>
    <div class="links">
      <button
        v-for="item in pages"
        :key="item[0]"
        class="btn"
        type="button"
        :disabled="!session"
        :title="session ? '打开车端' + item[1] : reason || '工作台地址无效'"
        @click="open(item)"
      >
        <component :is="item[2]" />
        {{ item[1] }}
      </button>
    </div>
    <dialog
      ref="dialog"
      aria-labelledby="workbench-title"
      aria-describedby="workbench-help"
      @cancel.prevent="exit"
    >
      <template v-if="src">
        <div class="window-head">
          <div class="context">
            <h2 id="workbench-title">{{ chassis }} · {{ page[1] }}</h2>
            <span class="endpoint">{{ v.host }} · {{ v.id }}</span>
            <small id="workbench-help">请在车端释放控制权后退出。独立窗口需单独关闭。</small>
          </div>
          <div class="links">
            <a
              :href="src"
              class="link"
              target="_blank"
              rel="noopener noreferrer"
              title="新窗口需单独关闭"
              @click="exit"
            >
              <ExternalLink />
              独立打开
            </a>
            <button type="button" class="btn primary" autofocus @click="exit">
              <X />
              退出工作台
            </button>
          </div>
        </div>
        <p class="loading" role="status" v-if="loading">正在打开 {{ v.host }} 的车端页面…</p>
        <iframe
          :key="src"
          @load="loading = false"
          :src="src"
          :title="chassis + ' ' + page[1]"
          referrerpolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"
        ></iframe>
      </template>
    </dialog>
  </section>
</template>

<style scoped>
.workbench,
.window-head,
.context,
.links {
  display: flex;
  align-items: center;
  gap: 12px;
}
.workbench,
.window-head {
  justify-content: space-between;
  flex-wrap: wrap;
  padding: 14px 21px;
}
.context {
  flex-wrap: wrap;
  gap: 6px 14px;
}
.context {
  min-width: 0;
}
.context small {
  width: 100%;
  line-height: 1.5;
  color: #5b7191;
  font-size: 12px;
}
.context span.unavailable {
  color: #97541a;
}
.context .endpoint {
  font:
    13px Consolas,
    monospace;
  overflow-wrap: anywhere;
  color: #294f91;
}
.links button:disabled {
  cursor: not-allowed;
}
.loading {
  padding: 8px 20px;
  background: #f0f6ff;
  color: #295aa5;
}
.context span {
  color: var(--gray);
  font-size: 13px;
}
.workbench > .links {
  gap: 8px;
}
.workbench > .links .btn:first-child:not(:disabled) {
  border-color: #c0d5ff;
  color: #1b54c9;
  background: #f1f6ff;
}
.workbench > .links .btn {
  padding: 0 12px;
}
dialog {
  width: 100%;
  max-width: none;
  height: 100%;
  height: 100dvh;
  max-height: none;
  padding: 0;
  margin: 0;
  border: 0;
  color: inherit;
  overflow: hidden;
}
dialog[open] {
  display: flex;
  flex-direction: column;
}
.window-head {
  border-bottom: 1px solid var(--line);
}
iframe {
  flex: 1;
  min-height: 0;
  width: 100%;
  border: 0;
}
@media (max-width: 760px) {
  .workbench,
  .window-head {
    padding: 12px 14px;
  }
  .workbench > .links {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    width: 100%;
  }
  .workbench .window-head .links {
    width: 100%;
    justify-content: space-between;
  }
  .window-head .links {
    margin-left: auto;
  }
}
</style>
