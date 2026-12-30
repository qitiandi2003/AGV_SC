<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { KeyRound, RefreshCw, ShieldCheck, X } from '@lucide/vue'
import { role, online, toast } from './store'

const props = defineProps({ active: Boolean })
const admin = role === 'admin'
const viewer = role === 'viewer'
const label = admin ? '局域网授权' : viewer ? '获取操作权限' : '已授权 · 管理'
const dialog = ref(null)
const input = ref(null)
const busy = ref('')
const error = ref('')
const stale = ref(false)
const sessions = ref(null)
const revokeId = ref(null)
const code = ref('')
const expiresAt = ref(0)
const now = ref(Date.now())
const remaining = computed(() => Math.max(0, Math.ceil((expiresAt.value - now.value) / 1000)))
const locked = computed(() => !!busy.value || props.active || !online.value || stale.value)
const expiry = (value) => new Date(value).toLocaleString('zh-CN', { hour12: false })
let timer

function open() {
  if (props.active || busy.value) return
  now.value = Date.now()
  dialog.value.showModal()
  timer = setInterval(() => {
    now.value = Date.now()
    if (admin && !remaining.value) code.value = ''
  }, 1000)
  if (viewer) input.value.focus()
  request('refresh')
}
function requestReload() {
  if (!props.active) location.reload()
  else toast('权限已变更，请在任务结束后刷新页面。')
}
function reset() {
  clearInterval(timer)
  code.value = error.value = ''
  expiresAt.value = 0
  sessions.value = revokeId.value = null
  stale.value = false
}
watch(
  () => props.active,
  (active) => {
    if (active && dialog.value?.open) dialog.value.close()
  },
)
function dismiss() {
  dialog.value?.close()
  reset()
}
window.addEventListener('pagehide', dismiss)
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', dismiss)
  reset()
})

async function request(action, payload = {}) {
  if (locked.value || !dialog.value?.open) return
  if (action === 'refresh') revokeId.value = null
  if (action === 'redeem') {
    if (!/^[0-9]{8}$/.test(code.value)) {
      error.value = '请输入完整的 8 位数字授权码。'
      return input.value.focus()
    }
    payload = { code: code.value }
  }
  busy.value = action
  error.value = ''
  let refresh = false
  try {
    const response = await fetch('/api/v1/access', {
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
      ...(action === 'refresh'
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, ...payload }),
          }),
    })
    const data = await response.json()
    if (!response.ok) throw Error(data.message || '操作失败，请重试。')
    if (action === 'redeem' || action === 'logout') {
      code.value = ''
      requestReload()
      return
    }
    if (!dialog.value?.open) return
    now.value = Date.now()
    if (action === 'refresh') {
      stale.value = data.role !== role
      if (stale.value) return
      if (admin) sessions.value = data.sessions || []
      else if (!viewer) expiresAt.value = data.expiresAt
    } else if (action === 'issue') {
      code.value = data.code
      expiresAt.value = data.expiresAt
    } else if (action === 'revoke') {
      revokeId.value = null
      sessions.value = sessions.value.filter((s) => s.id !== payload.id)
      toast('已撤销该设备的操作权限')
      refresh = true
    }
  } catch (err) {
    if (dialog.value?.open) {
      error.value =
        err instanceof TypeError || err.name === 'TimeoutError' || err instanceof SyntaxError
          ? '未收到中控确认，请核对网络和当前授权状态。'
          : err.message
      if (action === 'redeem') input.value?.select()
    }
  } finally {
    busy.value = ''
  }
  if (refresh) request('refresh')
}
</script>

<template>
  <button
    class="access"
    :class="role"
    type="button"
    aria-haspopup="dialog"
    :title="active ? '请在任务结束后管理授权' : label"
    :disabled="active || !!busy"
    @click="open"
  >
    <component :is="viewer ? KeyRound : ShieldCheck" />
    {{ label }}
  </button>
  <Teleport to="body">
    <dialog ref="dialog" aria-labelledby="access-title" @close="reset">
      <div class="row">
        <h2 id="access-title">{{ admin ? '局域网授权' : viewer ? label : '管理操作权限' }}</h2>
        <button type="button" class="icon" aria-label="关闭" @click="dialog.close()"><X /></button>
      </div>
      <p>请仅在受信任的局域网内使用。授权后可调度实车、建图和管理工单。车机管理仅限本机。</p>
      <template v-if="stale || (role === 'operator' && expiresAt && !remaining)">
        <p class="warn">当前浏览器的权限已变更，请刷新页面。</p>
        <button type="button" class="btn" @click="requestReload">刷新页面</button>
      </template>
      <template v-else-if="admin">
        <section>
          <div class="row">
            <b>一次性授权码</b>
            <button type="button" class="btn primary" :disabled="locked" @click="request('issue')">
              {{ busy === 'issue' ? '正在生成…' : expiresAt ? '重新生成' : '生成授权码' }}
            </button>
          </div>
          <template v-if="code && remaining">
            <output class="digits">{{ code }}</output>
            <p>剩余 {{ remaining }} 秒，仅可使用一次。请当面告知操作员。</p>
          </template>
          <p v-else>{{ expiresAt ? '授权码已过期。' : '授权码在 2 分钟内有效，仅在此处显示。' }}</p>
        </section>
        <div class="row">
          <b>已授权设备</b>
          <button class="link" type="button" :disabled="locked" @click="request('refresh')">
            <RefreshCw />
            {{ busy === 'refresh' ? '刷新中…' : '刷新列表' }}
          </button>
        </div>
        <p v-if="sessions && !sessions.length">暂无已授权设备。</p>
        <section v-for="session in sessions" :key="session.id">
          <div class="row">
            <div>
              <b class="mono">{{ session.ip }}</b>
              <p>{{ expiry(session.expiresAt) }} 到期</p>
            </div>
            <button class="link danger" type="button" :disabled="locked" @click="revokeId = session.id">
              撤销
            </button>
          </div>
          <template v-if="revokeId === session.id">
            <p class="warn" role="alert">撤销会中断此设备的控制。车辆行驶中请勿断开，请先确认车辆已停稳。</p>
            <div class="row">
              <button type="button" class="btn" @click="revokeId = null">取消</button>
              <button
                type="button"
                class="btn danger"
                :disabled="locked"
                @click="request('revoke', { id: session.id })"
              >
                确认撤销
              </button>
            </div>
          </template>
        </section>
      </template>
      <form v-else-if="viewer" autocomplete="off" @submit.prevent="request('redeem')">
        <label for="access-code">请向中控主机操作员索取一次性授权码</label>
        <input
          id="access-code"
          ref="input"
          v-model.trim="code"
          inputmode="numeric"
          autocomplete="off"
          maxlength="8"
          class="digits"
          placeholder="8 位数字"
          :readonly="!!busy"
          @input="error = ''"
        />
        <button class="btn primary" type="submit" :disabled="locked">
          {{ busy === 'redeem' ? '正在验证…' : '确认授权并刷新页面' }}
        </button>
      </form>
      <template v-else>
        <p v-if="expiresAt">本浏览器授权有效至 {{ expiry(expiresAt) }}</p>
        <p class="warn">车辆行驶中请勿退出。请确认车辆已停稳，退出后本浏览器恢复只读。</p>
        <button type="button" class="btn danger" :disabled="locked" @click="request('logout')">
          退出操作授权
        </button>
      </template>
      <p v-if="!online" role="alert" class="warn">中控连接中断，请等待恢复。</p>
      <p v-if="error" class="danger" role="alert">{{ error }}</p>
    </dialog>
  </Teleport>
</template>

<style scoped>
.access {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 32px;
  max-width: 100%;
  padding: 5px 9px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 550;
  color: #2453a0;
  background: #e2edff;
}
.viewer {
  color: white;
  background: var(--blue);
}
.operator {
  color: #087259;
  background: #d8f6ee;
}
.access:hover:not(:disabled) {
  filter: brightness(0.93);
}
dialog {
  color-scheme: light;
  width: min(440px, 94vw);
  max-height: 90dvh;
  margin: auto;
  padding: 20px;
  border: none;
  border-radius: 16px;
  background: #fff;
  color: #172a45;
  box-shadow: 0 20px 70px #09224533;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
dialog::backdrop {
  background: #10233e70;
}
dialog[open],
section,
form {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}
section {
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #f7faff;
  gap: 8px;
}
.row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
}
h2 {
  font-size: 17px;
}
p {
  font-size: 13px;
  color: #546883;
}
.digits {
  display: block;
  width: 100%;
  height: auto;
  padding: 7px 0;
  font:
    600 clamp(18px, 6vw, 26px) Consolas,
    monospace;
  text-align: center;
  letter-spacing: 0.2em;
  color: #143e91;
}
output {
  user-select: all;
}
.warn {
  color: #97540a;
}
.danger,
.danger:hover {
  color: #ac331b;
}
@media (max-width: 480px) {
  dialog {
    padding: 16px;
  }
  button {
    min-height: 36px;
  }
}
</style>
