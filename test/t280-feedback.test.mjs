import { test } from 'node:test'
import assert from 'node:assert/strict'
import { feedback } from '../server/observer.mjs'

const catalog = {
  boot: 'board-session',
  revision: 2,
  model: { id: 'wheeltec_4ws', path: '/api/v1/manual/wheeltec_4ws' },
}
const state = {
  type: 'manual.state',
  boot_id: catalog.boot,
  model_id: catalog.model.id,
  revision: catalog.revision,
  seq: 20,
  peer: 14,
  bench: false,
  healthy: true,
  simulation: false,
  read_only: false,
  can_feedback: true,
  claim_ready: true,
  drive_ready: false,
  armed: false,
  owner: 0,
  stock_can_only: true,
  x: 120,
  y: 60,
  w: 50,
  feedback: {
    x: 0,
    y: -15,
    w: 1,
    imu_yaw: -1,
    mv: 23783,
    voltage_v: null,
    en_flag: 1,
    charge_mode: 0,
    base_packets: 28810,
    period_ms: 50,
  },
}

test('T280 使用基础包三轴速度、毫伏与独立的回充和车端放行标志', () => {
  const d = feedback(state, catalog)
  assert.equal(d.voltageMv, 23783)
  assert.deepEqual([d.voltage, d.vx, d.vy, d.yaw, d.imuYaw], [23.783, 0, -15, 1, -1])
  assert.deepEqual([d.chargeMode, d.enFlag, d.basePackets, d.periodMs, d.faults], [0, 1, 28810, 50, null])
  assert.deepEqual([d.owner, d.simulation, d.readOnly, d.canFeedback], [0, false, false, true])
  assert.deepEqual([d.armed, d.driveReady, d.claimReady, d.stockCanOnly], [false, false, true, true])
})
test('T280 不用请求值和未知标志填补丢失的反馈', () => {
  const d = feedback(
    {
      ...state,
      simulation: undefined,
      read_only: 0,
      armed: 1,
      owner: -1,
      can_feedback: 'true',
      drive_ready: 'false',
      claim_ready: 1,
      feedback: { mv: '23783', en_flag: 2, charge_mode: -1, period_ms: -1, base_packets: 0 },
    },
    catalog,
  )
  assert.equal(d.basePackets, 0)
  for (const key of [
    'vx',
    'vy',
    'yaw',
    'voltage',
    'enFlag',
    'chargeMode',
    'periodMs',
    'simulation',
    'canFeedback',
    'readOnly',
    'armed',
    'owner',
    'claimReady',
    'driveReady',
  ])
    assert.equal(d[key], null, key)
})
test('T280 毫伏优先，传感值缺失时不沿用旧电压', () => {
  assert.equal(feedback({ ...state, feedback: { mv: 24509, voltage_v: 0, dv: 0 } }, catalog).voltage, 24.509)
  assert.equal(feedback({ ...state, feedback: {} }, catalog).voltage, null)
  assert.equal(feedback({ ...state, feedback: { voltage_v: 24.1 } }, catalog).voltage, 24.1)
})
test('验帧与仿真反馈均不展示为实车样本', () => {
  for (const options of [{ bench: true }, { simulation: true }]) {
    const d = feedback({ ...state, ...options }, catalog)
    for (const key of [
      'vx',
      'vy',
      'yaw',
      'imuYaw',
      'voltage',
      'enFlag',
      'chargeMode',
      'basePackets',
      'periodMs',
    ])
      assert.equal(d[key], null, key)
  }
})
test('松灵保留伏特与兼容分伏反馈，忽略轮趣专用字段', () => {
  const model = { id: 'agilex_tracer_2', path: '/api/v1/tracer' }
  const read = (fb) =>
    feedback(
      { ...state, type: 'tracer.state', model_id: model.id, feedback: { ...state.feedback, ...fb } },
      { ...catalog, model },
    )
  const d = read({ voltage_v: 26.2, dv: 261, faults: 0, rpm: [12, -12] })
  assert.deepEqual([d.voltage, d.vy, d.faults, d.rpm], [26.2, null, 0, [12, -12]])
  assert.equal(read({ dv: 261 }).voltage, 26.1)
})
