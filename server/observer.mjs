import WebSocket from 'ws'
import { execFile } from 'node:child_process'
import { isIPv4 } from 'node:net'

export const validId = (s) =>
  typeof s === 'string' &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(s) &&
  !/^(0+|unknown|null|none)$/i.test(s) &&
  !isIPv4(s)
const number = (n) => (Number.isFinite(n) ? n : null)
const seq = (n) => Number.isSafeInteger(n) && n >= 0
const string = (s) => (typeof s === 'string' ? s.slice(0, 200) : '')
const flag = (b) => (typeof b === 'boolean' ? b : null)
export const privateIP = (ip) => isIPv4(ip) && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)

export function parseCatalog(f) {
  if (
    !f ||
    f.type !== 'vehicles.state' ||
    !validId(f.boot_id) ||
    !seq(f.seq) ||
    !seq(f.revision) ||
    !Array.isArray(f.models) ||
    typeof f.active !== 'string' ||
    typeof f.busy !== 'boolean'
  )
    throw Error('车型快照无效')
  const models = f.models.map((m) => {
    if (!validId(m.id) || typeof m.name !== 'string') throw Error('车型信息无效')
    return {
      id: m.id,
      name: string(m.name),
      drive: string(m.drive),
      path: string(m.manual_path),
      live: flag(m.live),
    }
  })
  const current = models.find((m) => m.id === f.active)
  if (f.active && !current) throw Error('未找到当前车型')
  const hardware = [f.controller_id, f.device_id, f.serial_number, f.machine_id, f.vehicle_id].find(
    (s) => validId(s) && s !== f.boot_id && !models.some((m) => m.id === s),
  )
  return {
    id: hardware || null,
    models,
    boot: f.boot_id,
    seq: f.seq,
    revision: f.revision,
    model: current || null,
    busy: f.busy,
    locked: flag(f.locked),
    connected: flag(f.connected),
    error: string(f.connection_error),
  }
}
export function feedback(m, cat) {
  if (
    !m ||
    m.boot_id !== cat.boot ||
    m.revision !== cat.revision ||
    m.model_id !== cat.model?.id ||
    !seq(m.seq) ||
    !seq(m.peer) ||
    typeof m.bench !== 'boolean' ||
    typeof m.healthy !== 'boolean' ||
    m.type !== (cat.model.path === '/api/v1/tracer' ? 'tracer.state' : 'manual.state')
  )
    throw Error('状态快照与车型不匹配')
  // Only feedback is measured. Top-level pct is lamp brightness and x/w are requests.
  const simulation = flag(m.simulation)
  const fb = m.bench || simulation ? {} : m.feedback || {}
  const t280 = m.model_id === 'wheeltec_4ws'
  const mv = t280 && seq(fb.mv) ? fb.mv : null
  const dv = number(fb.dv)
  return {
    seq: m.seq,
    peer: m.peer,
    bench: m.bench,
    simulation,
    readOnly: flag(m.read_only),
    canFeedback: flag(m.can_feedback),
    claimReady: flag(m.claim_ready),
    driveReady: flag(m.drive_ready),
    armed: flag(m.armed),
    owner: seq(m.owner) ? m.owner : null,
    stockCanOnly: flag(m.stock_can_only),
    translating: flag(m.translating),
    healthy: m.healthy,
    reason: string(m.block_reason),
    notice: string(m.notice),
    voltageMv: mv,
    voltage: mv !== null ? mv / 1000 : (number(fb.voltage_v) ?? (dv === null ? null : dv / 10)),
    vx: number(fb.vx_mm_s) ?? number(fb.x),
    vy: number(fb.vy_mm_s) ?? (t280 ? number(fb.y) : null),
    yaw: number(fb.yaw_mrad_s) ?? number(fb.w),
    imuYaw: number(fb.imu_yaw),
    enFlag: [0, 1].includes(fb.en_flag) ? fb.en_flag : null,
    chargeMode: [0, 1].includes(fb.charge_mode) ? fb.charge_mode : null,
    basePackets: seq(fb.base_packets) ? fb.base_packets : null,
    periodMs: seq(fb.period_ms) ? fb.period_ms : null,
    faults: number(fb.faults),
    statusAgeMs: number(fb.status_age_ms),
    chassisState: number(fb.state),
    soc: number(fb.battery_soc),
    mode: number(fb.mode),
    rpm: Array.isArray(fb.rpm) ? fb.rpm.slice(0, 4).map(number) : [],
    radio: flag(m.radio_veto),
  }
}

export class Observer {
  constructor(config, changed, options = {}) {
    this.config = config
    this.key = config.host + ':' + (config.httpPort + 1)
    this.base = 'ws://' + this.key
    this.changed = changed
    this.cat = this.detail = null
    this.lastSeen = null
    this.lastId = config.serial || null
    this.advertised = config.advertised || null
    this.off = true
    this.reason = '等待连接'
    this.wait = options.wait || 5000
    this.watchdog = options.watchdog || 3800
  }
  start() {
    this.off = false
    this.connect()
  }
  stop() {
    this.off = true
    this.disconnect('停止订阅')
  }
  disconnect(reason) {
    clearTimeout(this.timer)
    clearTimeout(this.retry)
    this.dropDetail()
    const old = this.ws
    this.ws = null
    old?.terminate()
    this.cat = null
    this.sshProof = null
    this.reason = reason
    if (!this.off) this.retry = setTimeout(() => this.connect(), this.wait)
    this.changed()
  }
  reconnect() {
    this.disconnect('重新识别中')
    clearTimeout(this.retry)
    if (!this.off) this.connect()
  }
  socket(path) {
    return new WebSocket(this.base + path, {
      origin: 'http://' + this.config.host + ':' + this.config.httpPort,
      handshakeTimeout: 3000,
      maxPayload: 65536,
      perMessageDeflate: false,
      followRedirects: false,
    })
  }
  // Optional public-key read for explicitly configured controllers. Never prompt or cache passwords.
  readSerial(ws, boot) {
    const { sshUser, host } = this.config
    if (!sshUser || !/^\w[\w.-]{0,39}$/.test(sshUser) || !privateIP(host)) return
    execFile(
      'ssh',
      [
        '-4',
        '-F',
        process.platform === 'win32' ? 'NUL' : '/dev/null',
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'ConnectTimeout=3',
        sshUser + '@' + host,
        'cat /proc/device-tree/serial-number',
      ],
      { timeout: 5000, windowsHide: true, maxBuffer: 2048 },
      (err, out) => {
        const serial = out.replace(/\0/g, '').trim()
        if (!err && validId(serial) && ws === this.ws && this.cat?.boot === boot) {
          this.sshProof = serial
          this.lastId = serial
          this.changed()
        }
      },
    )
  }
  connect() {
    const ws = (this.ws = this.socket('/api/v1/vehicles'))
    const timeout = () => {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.disconnect('车型心跳超时'), this.watchdog)
    }
    timeout()
    ws.on('error', () => {
      if (ws === this.ws) this.disconnect('网关不可达，自动重连中')
    })
    ws.on('close', () => {
      if (ws === this.ws) this.disconnect('网关已断开，自动重连中')
    })
    ws.on('message', (raw, binary) => {
      if (ws !== this.ws) return
      try {
        if (binary) throw Error()
        const next = parseCatalog(JSON.parse(raw.toString()))
        const prev = this.cat
        if (prev && prev.boot !== next.boot) return this.disconnect('车端已重启，重新识别中')
        if (prev && (next.seq <= prev.seq || next.revision < prev.revision)) return
        this.cat = next
        this.reason = ''
        this.lastSeen = Date.now()
        timeout()
        if (!prev && !next.id && !this.board) this.readSerial(ws, next.boot)
        if (
          !prev ||
          prev.revision !== next.revision ||
          prev.model?.id !== next.model?.id ||
          prev.model?.path !== next.model?.path ||
          prev.model?.live !== next.model?.live ||
          prev.connected !== next.connected
        )
          this.dropDetail()
        const m = next.model
        if (
          m &&
          m.live !== false &&
          next.connected !== false &&
          !this.sub &&
          Date.now() >= (this.detailRetry || 0) &&
          ((m.id === 'agilex_tracer_2' && m.path === '/api/v1/tracer') || m.path === '/api/v1/manual/' + m.id)
        )
          this.follow(next)
        this.lastId = this.identity().id || this.lastId
        this.changed()
      } catch {
        this.disconnect('无法解析车型协议')
      }
    })
  }
  identity() {
    const cat = this.cat
    const proof =
      this.board?.sample?.serial ||
      this.sshProof ||
      (cat && cat.boot === this.config.verifiedBoot ? this.config.serial : null)
    const advertised = cat ? this.advertised : null
    const sources = [
      ['车端上报', cat?.id],
      ['主控序列号', proof],
      ['局域网广播', advertised],
    ].filter(([, v]) => validId(v) && v !== cat?.boot && v !== cat?.model?.id)
    // A supplied device ID may coexist with a distinct hardware serial; never merge addresses by model.
    const [source, id] = sources[0] || []
    return { id: id || null, source: source || '', serial: proof || null }
  }
  dropDetail() {
    clearTimeout(this.detailTimer)
    const old = this.sub
    this.sub = null
    old?.terminate()
    this.detail = null
    this.detailRetry = 0
  }
  follow(cat) {
    const query = new URLSearchParams({ boot_id: cat.boot, revision: cat.revision })
    const ws = (this.sub = this.socket(cat.model.path + '?' + query))
    const lost = () => {
      if (this.sub === ws) {
        this.dropDetail()
        this.detailRetry = Date.now() + 3000
        this.changed()
      }
    }
    const arm = () => {
      clearTimeout(this.detailTimer)
      this.detailTimer = setTimeout(lost, 1200)
    }
    arm()
    ws.on('error', lost)
    ws.on('close', lost)
    ws.on('message', (raw, binary) => {
      if (this.sub !== ws) return
      try {
        if (binary) return lost()
        const d = feedback(JSON.parse(raw.toString()), cat)
        if (this.detail && this.detail.peer !== d.peer) return lost()
        if (this.detail && d.seq <= this.detail.seq) return
        this.detail = d
        this.detailAt = Date.now()
        arm()
      } catch {
        lost()
      }
    })
  }
  view() {
    const cat = this.cat,
      d = this.detail
    const expected = this.config.expectedModel
    const identity = this.identity()
    // Driver registration is evidence for an assigned board, never proof of a live chassis.
    const sample = this.board?.sample
    const boundT280 =
      expected === 'wheeltec_4ws' &&
      sample?.serial === this.config.serial &&
      validId(this.config.serial) &&
      sample?.t280Driver === expected
    const modelId = cat?.model?.id || (boundT280 ? expected : null)
    const modelSource = cat?.model ? '网关上报' : boundT280 ? '主控绑定 · 驱动已核对' : ''
    const mismatch = !!(cat?.model && expected && cat.model.id !== expected)
    const transport =
      !!cat &&
      cat.connected !== false &&
      !mismatch &&
      cat.model?.live !== false &&
      d?.bench === false &&
      !d.simulation
    const status = !cat
      ? 'offline'
      : mismatch
        ? 'mismatch'
        : !cat.model || !cat.model.path || cat.model.live === false || d?.bench || d?.simulation
          ? 'pending'
          : cat.connected === false
            ? 'disconnected'
            : !d
              ? 'waiting'
              : !d.healthy || d.faults || cat.error
                ? 'warning'
                : d.reason || d.radio
                  ? 'restricted'
                  : 'online'
    return {
      key: this.key,
      ...identity,
      lastId: this.lastId,
      host: this.config.host,
      httpPort: this.config.httpPort,
      board: this.board?.sample || null,
      boardEnabled: !!this.board,
      boardNote: this.board?.reason || '',
      expected,
      modelId,
      modelSource,
      origin: this.config.origin || '配置地址',
      catalog: cat,
      online: !!cat,
      status: !cat && this.board?.sample ? 'controller' : status,
      detail: transport ? d : null,
      lastSeen: this.lastSeen,
      reason: this.reason || cat?.error || (mismatch ? '实际车型与登记不一致' : d?.reason) || '',
      bench: d?.bench ?? null,
    }
  }
}
