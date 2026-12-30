<script setup>
import { computed, onUnmounted, ref } from 'vue'
import { Maximize2, Minimize2 } from '@lucide/vue'
import { toast } from './store'

const root = document.documentElement
const active = ref(false)
const pending = ref(false)
const label = computed(() => (active.value ? '退出系统全屏' : '系统全屏'))
let pageOnly = false

function sync() {
  active.value = pageOnly || document.fullscreenElement === root
  root.classList.toggle('system-fullscreen', active.value)
}
async function toggle() {
  if (pending.value) return
  pending.value = true
  try {
    if (pageOnly) pageOnly = false
    else if (document.fullscreenElement === root) await document.exitFullscreen()
    else if (document.fullscreenEnabled && root.requestFullscreen) await root.requestFullscreen()
    else pageOnly = true
  } catch {
    if (document.fullscreenElement === root) toast('请按 Esc 退出系统全屏')
    else pageOnly = true
  } finally {
    pending.value = false
    sync()
  }
  if (pageOnly) toast('浏览器未允许全屏，已切换为窗口内铺满显示')
}
function escape(event) {
  if (
    active.value &&
    event.key === 'Escape' &&
    !event.defaultPrevented &&
    !document.querySelector('dialog:modal')
  )
    toggle()
}
sync()
document.addEventListener('fullscreenchange', sync)
window.addEventListener('keydown', escape)
onUnmounted(() => {
  document.removeEventListener('fullscreenchange', sync)
  window.removeEventListener('keydown', escape)
  root.classList.remove('system-fullscreen')
})
</script>

<template>
  <button
    type="button"
    class="screen-toggle"
    :aria-label="label"
    :title="active ? '退出系统全屏 (Esc)' : label"
    :aria-pressed="active"
    :disabled="pending"
    @click="toggle"
  >
    <component :is="active ? Minimize2 : Maximize2" aria-hidden="true" />
    <span>{{ active ? '退出全屏' : label }}</span>
  </button>
</template>

<style scoped>
.screen-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  margin-left: 6px;
  padding: 0 10px;
  height: 36px;
  min-width: 36px;
  border-radius: 8px;
  color: white;
  border: 1px solid #ffffff40;
  background: #ffffff0d;
}
.screen-toggle:hover,
.screen-toggle[aria-pressed='true'] {
  background: #254778;
  border-color: #82b3ff;
}
@media (max-width: 1199px) {
  .screen-toggle {
    padding: 0;
    margin-left: 0;
  }
  .screen-toggle span {
    display: none;
  }
}
@media (pointer: coarse) {
  .screen-toggle {
    height: 42px;
    min-width: 42px;
  }
}
</style>
