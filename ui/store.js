import { ref, shallowRef, computed } from 'vue'
// The server decides roles from the actual socket and the device session.
export let role = 'viewer',
  readOnly = true,
  admin = false
async function accessRole() {
  const r = await fetch('/api/v1/access', { cache: 'no-store', signal: AbortSignal.timeout(3500) })
  if (!r.ok) throw Error('访问权限查询失败')
  return (await r.json()).role
}
export async function initializeAccess() {
  role = await accessRole().catch(() => 'viewer')
  admin = role === 'admin'
  readOnly = !admin && role !== 'operator'
}
async function recheckAccess() {
  const next = await accessRole().catch(() => null)
  // Remount from a fresh snapshot and reconnect all channels on a role change.
  if (next && next !== role) location.reload()
}
const requestId = () =>
  crypto.randomUUID?.() ||
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
export const data = shallowRef(null),
  online = ref(false),
  busy = ref(false),
  notice = ref('')
export const vehicles = computed(() => data.value?.vehicles || [])
export const models = computed(() => data.value?.models || [])
export const orders = computed(() => data.value?.orders || [])
export const events = computed(() => data.value?.events || [])
export const modelName = (id) => models.value.find((m) => m.id === id)?.name || id || '—'
export const label = (v) => v.catalog?.model?.name || (v.expected ? modelName(v.expected) : '未识别车型')
export const text = {
  online: '在线',
  controller: '主控在线',
  offline: '待连接',
  waiting: '等待反馈',
  pending: '待适配',
  warning: '有告警',
  restricted: '控制受限',
  conflict: 'ID 冲突',
  mismatch: '车型不符',
  disconnected: '底盘断开',
}
export const num = (v, k = 1) => (v == null ? '—' : v / k)
export const time = (t) => (t ? new Date(t).toLocaleTimeString('zh-CN', { hour12: false }) : '—')
export const stamp = (t) => (t ? new Date(t).toLocaleDateString('sv-SE') + ' ' + time(t) : '—')
let timer
export function toast(s) {
  notice.value = s
  clearTimeout(timer)
  timer = setTimeout(() => (notice.value = ''), 3300)
}
export function connect() {
  let last = Date.now()
  const source = new EventSource('/api/v1/stream')
  source.onopen = recheckAccess
  const authTimer = admin ? null : setInterval(recheckAccess, 5000)
  source.onmessage = (e) => {
    const next = JSON.parse(e.data)
    if (!Array.isArray(next.vehicles)) return
    if (data.value?.boot_id === next.boot_id && data.value.seq >= next.seq) return
    last = Date.now()
    data.value = next
    online.value = true
  }
  source.onerror = () => {
    online.value = false
  }
  const t = setInterval(() => {
    if (Date.now() - last > 3500) online.value = false
  }, 500)
  return () => {
    clearInterval(t)
    clearInterval(authTimer)
    source.close()
  }
}
export async function send(path, body) {
  if (readOnly || !online.value || busy.value) return
  busy.value = true
  try {
    const r = await fetch('/api/v1/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, boot_id: data.value.boot_id, request_id: requestId() }),
      signal: AbortSignal.timeout(5000),
    })
    const obj = await r.json()
    if (!r.ok) throw Error(obj.message)
    return obj
  } catch (e) {
    toast(e instanceof TypeError || e.name === 'TimeoutError' ? '通信中断，请核对记录后再试' : e.message)
  } finally {
    busy.value = false
  }
}
