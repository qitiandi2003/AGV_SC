<script setup>
import { computed } from 'vue'
import {
  RefreshCw,
  Cpu,
  Copy,
  AlertTriangle,
  Activity,
  Gauge,
  BatteryMedium,
  MoveHorizontal,
  RadioTower,
  Route,
  MapPinned,
  ScrollText,
} from '@lucide/vue'
import { readOnly, online, orders, busy, label, text, num, time, stamp, toast, send } from './store'
const props = defineProps({ v: Object })
defineEmits(['connect', 'jump'])
const board = computed(() => (online.value ? props.v.board : null))
const d = computed(() => {
  const detail = props.v.detail
  return online.value && !detail?.simulation && !detail?.bench ? detail : null
})
const cat = computed(() => (online.value ? props.v.catalog : null))
const model = computed(() => props.v.expected || props.v.modelId)
const t280 = computed(() => model.value === 'wheeltec_4ws')
const tracer = computed(() => model.value === 'agilex_tracer_2')
const binary = (v, on, off) => (v == null ? '—' : v ? on : off)
const fault = computed(() =>
  d.value?.faults == null ? '—' : '0x' + d.value.faults.toString(16).toUpperCase().padStart(4, '0'),
)
const fields = computed(() => [
  ['电池电压', num(d.value?.voltage), 'V', BatteryMedium],
  ['纵向速度', num(d.value?.vx, 1000), 'm/s', Gauge],
  ...(t280.value ? [['横向速度', num(d.value?.vy, 1000), 'm/s', MoveHorizontal]] : []),
  ['偏航角速度', num(d.value?.yaw, 1000), 'rad/s', Activity],
  ...(t280.value ? [] : [['故障字', fault.value, '', AlertTriangle]]),
])
async function copy() {
  try {
    await navigator.clipboard.writeText(props.v.id)
    toast('车机 ID 已复制')
  } catch {
    toast('请选中 ID 手动复制')
  }
}
const nav = computed(() => (online.value ? props.v.navigation : null))
const obstructed = computed(
  () => nav.value?.online && nav.value.running === false && nav.value.phase === 'blocked',
)
const currentOrder = computed(() => orders.value.find((j) => j.id === nav.value?.active))
const mapping = computed(() => ['starting', 'aligning', 'mapping', 'stopping'].includes(nav.value?.mapping))
const occupied = computed(() => !!(cat.value?.busy || nav.value?.running || mapping.value))
const alert = computed(() =>
  ['warning', 'mismatch', 'conflict', 'disconnected', 'restricted'].includes(props.v.status),
)
const task = computed(() => {
  const n = nav.value
  if (!n) return ''
  if (obstructed.value) return n.active ? '#' + n.active + ' · 路径受阻，待现场复核' : '路径受阻，待现场复核'
  if (n.active) return '#' + n.active + ' · ' + (currentOrder.value?.reason || '工单已绑定')
  if (mapping.value) return '正在建图'
  if (!n.online) return '导航未连接'
  if (n.running) return '导航执行中'
  if (cat.value?.busy) return '底盘控制已占用'
  if (n.phase === 'blocked') return '路径受阻'
  if (n.phase === 'failed') return '导航失败'
  return '暂无运行任务'
})
const locationText = computed(() => {
  const n = nav.value
  if (!n?.online) return '—'
  if (n.locating === 'failed') return '定位失败'
  if (n.located) return '已定位'
  if (n.locating === 'tracking') return '位置待确认'
  return n.locating && n.locating !== 'idle' ? '定位中' : '未定位'
})
const notice = computed(() => {
  const v = props.v
  if (!online.value) return '中控连接已断开，实时状态待更新。'
  if (alert.value) return v.reason || (d.value?.faults ? '底盘故障字异常，请核对诊断信息。' : text[v.status])
  if (v.status === 'pending')
    return v.bench ? '板内验帧中，暂无实车反馈。' : '当前车型未开放实车反馈，等待适配。'
  if (v.status === 'controller' && v.modelId === 'wheeltec_4ws')
    return (
      '已核对 T280 驱动。' +
      (board.value?.can === 'down' ? '主控 can0 未启用，' : '') +
      '等待网关上报，暂无实车反馈。'
    )
  if (v.reason) return v.reason
  if (cat.value && !v.id) return '车端尚未提供稳定 ID，不能绑定工单。'
  if (nav.value?.enabled && !nav.value.online) return nav.value.note || '导航服务尚未连接。'
  if (t280.value && nav.value?.map && !nav.value.calibrated)
    return '当前地图缺少完整标定，可定位和预览，不能启动导航。'
  return ''
})
const connection = computed(() => [
  ['主控', !online.value || !props.v.boardEnabled ? '—' : board.value ? '在线' : '未连接'],
  ['车型网关', !online.value ? '—' : cat.value ? '在线' : '离线'],
  ['主控 can0', board.value?.can?.toUpperCase() || '—'],
  [
    '底盘反馈',
    !online.value
      ? '—'
      : !d.value
        ? '待接收'
        : d.value.healthy === true && !d.value.faults
          ? '正常'
          : d.value.healthy === false || d.value.faults
            ? '异常'
            : '—',
  ],
])
async function refresh() {
  if (occupied.value) return
  const { key } = props.v
  if ((await send('identify', { key })) && props.v.key === key) toast('正在重新读取车辆信息')
}
function disconnect() {
  const { key, host } = props.v
  if (!occupied.value && window.confirm('断开 ' + host + ' 的主控采集？恢复连接时需重新输入密码。'))
    send('board', { key, disconnect: true })
}
</script>
<template>
  <article class="panel detail" :key="v.key">
    <div class="title">
      <h2>
        <Cpu />
        车机详情
      </h2>
      <div class="quick">
        <button class="link" @click="$emit('jump', 'events', v)">
          <ScrollText />
          车辆记录
        </button>
        <button
          v-if="!readOnly"
          class="btn"
          @click="refresh"
          :disabled="!online || busy || occupied"
          :title="occupied ? '作业中，请待控制释放后再识别' : ''"
        >
          <RefreshCw />
          重新识别
        </button>
      </div>
    </div>
    <div class="identity">
      <div class="grow">
        <div class="name">
          <strong>{{ label(v) }}</strong>
          <span class="pill" :class="online ? v.status : 'offline'">
            {{ online ? text[v.status] : '数据过期' }}
          </span>
        </div>
        <div class="meta">
          {{
            cat?.model?.drive ||
            (board && v.modelId === 'wheeltec_4ws'
              ? '四轮独立转向 · 下位机 CAN1 ↔ 主控 can0'
              : v.expected
                ? '登记车型，等待车端确认'
                : '等待车端上报')
          }}
          <span v-if="v.bench === true">· 板内验帧</span>
        </div>
      </div>
      <div class="heartbeat">
        <span>最近心跳</span>
        <b>{{ time(Math.max(board?.at || 0, v.lastSeen || 0)) }}</b>
      </div>
    </div>
    <div class="connections">
      <div v-for="[name, status] in connection" :key="name">
        <span>{{ name }}</span>
        <b
          :class="{
            ok: ['在线', 'UP', '正常'].includes(status),
            attention: ['异常', 'DOWN', '离线'].includes(status),
          }"
        >
          {{ status }}
        </b>
      </div>
    </div>
    <div class="facts">
      <div>
        <span>车机 ID</span>
        <b class="mono">{{ v.id || '—' }}</b>
        <button v-if="v.id" class="icon" @click="copy" title="复制车机 ID"><Copy /></button>
      </div>
      <div>
        <span>网关地址</span>
        <b class="mono">{{ v.key }}</b>
      </div>
    </div>

    <div class="board" v-if="v.boardEnabled && !board && online">
      <div class="boardTitle">
        <b>
          <Cpu />
          主控状态
        </b>
        <span>{{ v.boardNote || '主控未连接' }}</span>
        <button v-if="!readOnly" class="link" :disabled="busy || !online" @click="$emit('connect')">
          连接主控
        </button>
        <button class="link" @click="$emit('jump', 'adapters', v)">查看接入</button>
      </div>
    </div>
    <div v-if="obstructed" class="hint warn" role="alert">
      <AlertTriangle />
      <div>
        <strong>车端报告路径受阻</strong>
        <div v-if="nav.note">{{ nav.note }}</div>
        请现场确认车辆已停稳，核对地图和受阻路段。
      </div>
    </div>
    <div
      v-if="notice && (!obstructed || nav.note !== notice)"
      class="hint"
      :class="{ warn: alert }"
      role="status"
    >
      <AlertTriangle v-if="alert" />
      <RadioTower v-else />
      {{ notice }}
    </div>
    <div class="operation" v-if="nav?.enabled">
      <div>
        <b :class="{ attention: obstructed || currentOrder?.run?.state === 'review' }">{{ task }}</b>
        <p>
          <template v-if="currentOrder">{{ currentOrder.src }} → {{ currentOrder.dst }} ·</template>
          {{ nav.map || (nav.online ? '未加载地图' : '地图未知') }} · {{ locationText }}
        </p>
      </div>
      <div class="quick">
        <button class="btn" @click="$emit('jump', 'navigation', v)">
          <MapPinned />
          查看导航
        </button>
        <button class="btn primary" @click="$emit('jump', 'dispatch', v)">
          <Route />
          {{ nav.active ? '查看工单' : readOnly ? '查看调度' : '进入调度' }}
        </button>
      </div>
    </div>
    <h3 class="sub">
      <Activity />
      底盘实时反馈
      <span>
        {{ d?.periodMs != null ? '反馈周期 ' + d.periodMs + ' ms' : d ? '车端反馈' : '暂无有效数据' }}
      </span>
    </h3>
    <div class="readings">
      <div
        v-for="[name, value, unit, icon] in fields"
        :key="name"
        :class="{ bad: name === '故障字' && d?.faults }"
      >
        <span>
          <component :is="icon" />
          {{ name }}
        </span>
        <b>
          {{ value }}
          <small v-if="unit && value !== '—'">{{ unit }}</small>
        </b>
      </div>
    </div>
    <div class="drive-info" v-if="t280 && d">
      <span>
        底盘使能
        <b>{{ binary(d.enFlag, '已使能', '未使能') }}</b>
      </span>
      <span>
        回充模式
        <b>{{ binary(d.chargeMode, '开启', '关闭') }}</b>
      </span>
      <span>
        车端放行
        <b>{{ binary(d.armed, '已放行', '未放行') }}</b>
      </span>
      <span :class="{ bad: d.faults }">
        故障字
        <b>{{ fault }}</b>
      </span>
    </div>
    <div class="drive-info" v-else-if="tracer && d">
      <span v-for="(side, index) in ['左轮', '右轮']" :key="side">
        {{ side }}
        <b>{{ d.rpm?.[index] == null ? '—' : d.rpm[index] + ' rpm' }}</b>
      </span>
      <span :class="{ bad: d.radio }">
        遥控限制
        <b>{{ binary(d.radio, '已触发', '未触发') }}</b>
      </span>
      <span>
        车端使能
        <b>{{ binary(d.armed, '已使能', '未使能') }}</b>
      </span>
    </div>
    <details>
      <summary>通讯与诊断信息</summary>
      <div v-if="board" class="board">
        <div class="boardTitle">
          <b>
            <Cpu />
            主控状态
          </b>
          <span v-if="board">{{ board.name }}</span>
          <button
            v-if="!readOnly"
            class="link"
            :disabled="busy || !online || occupied"
            :title="occupied ? '请待作业结束后断开' : ''"
            @click="disconnect"
          >
            断开
          </button>
        </div>
        <div v-if="board" class="specs">
          <div>
            主控 can0
            <b>{{ board.can?.toUpperCase() || '—' }}</b>
          </div>
          <div>
            核心温度
            <b>{{ board.temperature == null ? '—' : board.temperature.toFixed(1) + ' °C' }}</b>
          </div>
          <div>
            内存占用
            <b>{{ board.memory == null ? '—' : board.memory + '%' }}</b>
          </div>
          <div>
            运行时长
            <b>
              {{
                Number.isFinite(board.uptime)
                  ? Math.floor(board.uptime / 3600) + ' 时 ' + Math.floor((board.uptime / 60) % 60) + ' 分'
                  : '—'
              }}
            </b>
          </div>
        </div>
      </div>
      <div class="facts">
        <div>
          <span>ID 来源</span>
          <b>{{ v.source || '—' }}</b>
        </div>
        <div>
          <span>{{ cat?.model ? '网关车型 ID' : '绑定车型 ID' }}</span>
          <b class="mono">{{ (online && v.modelId) || '—' }}</b>
        </div>
        <div>
          <span>启动号</span>
          <b class="mono">{{ cat?.boot || '—' }}</b>
        </div>
        <div>
          <span>通道版本 / 序号</span>
          <b>{{ cat ? cat.revision + ' / ' + cat.seq : '—' }}</b>
        </div>
        <div>
          <span>物理连接</span>
          <b>{{ cat?.connected == null ? '—' : cat.connected ? '已连接' : '断开' }}</b>
        </div>
        <div>
          <span>控制占用</span>
          <b>{{ cat ? (cat.busy ? '占用' : '空闲') : '—' }}</b>
        </div>
        <template v-if="t280">
          <div>
            <span>电压原值</span>
            <b>{{ d?.voltageMv == null ? '—' : d.voltageMv + ' mV' }}</b>
          </div>
          <div>
            <span>有效基础包</span>
            <b>{{ d?.basePackets ?? '—' }}</b>
          </div>
          <div>
            <span>陀螺仪偏航</span>
            <b>{{ d?.imuYaw == null ? '—' : num(d.imuYaw, 1000) + ' rad/s' }}</b>
          </div>
        </template>
        <template v-if="t280 || tracer">
          <div>
            <span>控制权申请</span>
            <b>{{ binary(d?.claimReady, '允许申请', '暂不可申请') }}</b>
          </div>
          <div>
            <span>驾驶输入</span>
            <b>{{ binary(d?.driveReady, '持有端就绪', '未就绪') }}</b>
          </div>
        </template>
        <template v-else>
          <div>
            <span>左右轮转速</span>
            <b>{{ d?.rpm?.length ? d.rpm.map((n) => n ?? '—').join(' / ') + ' rpm' : '—' }}</b>
          </div>
          <div>
            <span>横向速度</span>
            <b>{{ d?.vy == null ? '—' : num(d.vy, 1000) + ' m/s' }}</b>
          </div>
        </template>
        <div>
          <span>最后接收时间</span>
          <b>{{ stamp(v.lastSeen) }}</b>
        </div>
        <div>
          <span>上次识别的 ID</span>
          <b>{{ v.lastId || '—' }}</b>
        </div>
      </div>
    </details>
  </article>
</template>
<style scoped>
.detail {
  --pad: 22px;
  min-width: 0;
  scroll-margin-top: 12px;
}
.quick,
.operation,
.connections > div {
  display: flex;
  align-items: center;
  gap: 10px;
}
.quick {
  flex-shrink: 0;
}
.connections {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0 12px;
  margin: 0 var(--pad);
  padding: 12px 14px;
  border-radius: 9px;
  background: #f4f7fc;
}
.connections > div {
  gap: 5px;
  flex-wrap: wrap;
  font-size: 13px;
  color: var(--gray);
}
.connections b {
  color: #355176;
  font-weight: 600;
}
.connections .ok {
  color: #087a60;
}
.detail .attention {
  color: #a3560d;
}
.detail .identity {
  margin-block: 16px;
}
.grow,
.operation > div:first-child,
.detail .hint {
  min-width: 0;
  overflow-wrap: anywhere;
}
.heartbeat {
  flex-shrink: 0;
}
.detail > .facts {
  margin-block: 12px;
}
.detail > .facts span {
  min-width: 60px;
}
.operation {
  justify-content: space-between;
  flex-wrap: wrap;
  margin: 14px var(--pad);
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  padding: 13px 0;
}
.operation p {
  margin-top: 3px;
}
.operation b {
  font-weight: 600;
}
.operation .btn {
  padding-inline: 12px;
}
.detail .boardTitle span {
  overflow-wrap: anywhere;
}
.detail details[open] summary {
  padding-bottom: 0;
}
@media (max-width: 760px) {
  .detail {
    --pad: 14px;
  }
  .connections {
    grid-template-columns: 1fr 1fr;
    row-gap: 9px;
  }
  .connections > div {
    font-size: 12px;
  }
  .operation .quick {
    width: 100%;
  }
  .operation .quick button {
    flex: 1;
  }
  .detail .title {
    height: auto;
    min-height: 50px;
    flex-wrap: wrap;
    padding-block: 6px;
    gap: 6px;
  }
  .detail .quick {
    gap: 8px;
  }
  .detail .readings b {
    font-size: 19px;
  }
  .detail .boardTitle span {
    flex-basis: 120px;
  }
}
@media (max-width: 380px) {
  .title .quick svg {
    display: none;
  }
}

.drive-info {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  margin: -5px 24px 18px;
  gap: 10px 12px;
  color: var(--gray);
  font-size: 13px;
}
.drive-info b {
  margin-left: 3px;
  font-weight: 550;
  overflow-wrap: anywhere;
}
.drive-info span:not(.bad) b {
  color: #28456a;
}
.readings b {
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
@media (max-width: 760px) {
  .drive-info {
    grid-template-columns: 1fr 1fr;
    margin-inline: 14px;
  }
}
</style>
