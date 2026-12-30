import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { check, Problem } from './errors.mjs'

const collecting = new Set(['starting', 'aligning', 'mapping', 'stopping'])
const writable = new Set(['idle', 'failed', 'saved'])
const send = (ws, msg) => {
  if (ws?.readyState === 1 && ws.bufferedAmount < 1024 * 1024) ws.send(JSON.stringify(msg))
}
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id)
export function checkCloud(b, saved = false) {
  if (!Buffer.isBuffer(b) || b.length < 12) return false
  const n = b.readUInt32LE(4),
    m = b.readUInt32LE(8)
  if (b.readInt32LE(0) <= 0 || n > 40000 || m > 2500 || b.length !== 12 + (n + m) * 12 + (saved ? 4 : 0))
    return false
  for (let i = 12; i < b.length; i += 4) if (!Number.isFinite(b.readFloatLE(i))) return false
  return true
}
export function mapRequest(d, state, maps) {
  check(['mapping.start', 'mapping.stop', 'mapping.convert'].includes(d.op), '未支持的建图请求')
  const { boot_id, execution_id } = state
  check(d.mapping_boot === boot_id && d.mapping_session === execution_id, '建图会话已切换，请重新核对')
  const packet = { op: d.op.slice(8), request_id: randomUUID(), boot_id, execution_id }
  if (packet.op === 'stop') {
    check(
      ['starting', 'aligning', 'mapping'].includes(state.phase) && validId(execution_id),
      '当前没有可停止的建图会话',
    )
    return packet
  }
  check(writable.has(state.phase) && state.conversion?.phase !== 'running', '请等待当前建图或转换结束')
  if (packet.op === 'start') {
    const name = d.map_name ?? ''
    check(
      typeof name === 'string' &&
        [...name.trim()].length <= 32 &&
        !['.', '..'].includes(name.trim()) &&
        !/[\\/\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name),
      '地图名称无效，请使用不含路径符号的 32 字以内名称',
    )
    packet.map_name = name.trim()
  } else {
    check(packet.op === 'convert', '未支持的建图请求')
    const { map_id, base_version, resolution, min_z, max_z } = d
    const m = maps.find((v) => v.id === map_id)
    check(m && (m.grid?.version || '') === base_version, '地图资源或栅格版本已更新，请重新选择')
    check(
      [resolution, min_z, max_z].every(Number.isFinite) &&
        resolution >= 0.02 &&
        resolution <= 0.2 &&
        min_z >= 0.05 &&
        min_z < max_z &&
        max_z <= 5,
      '请检查栅格分辨率和离地高度范围',
    )
    Object.assign(packet, { map_id, base_version, resolution, min_z, max_z })
  }
  return packet
}

export class Mapping {
  constructor(nav) {
    this.nav = nav
    this.clients = new Set()
    this.next = 0
    this.cloudNext = 0
    this.note = '等待建图服务'
    this.inflight = new Set()
  }
  get available() {
    return this.ws?.readyState === 1 && !!this.state && Date.now() - this.last < 1800
  }
  get busy() {
    return !!(
      this.pending ||
      collecting.has(this.state?.phase) ||
      this.state?.conversion?.phase === 'running'
    )
  }
  socket(path = '', maxPayload = 2 * 1024 * 1024) {
    const { host, httpPort } = this.nav.o.config
    return new WebSocket('ws://' + host + ':' + (httpPort + 2) + '/api/v1/mapping' + path, {
      origin: 'http://' + host + ':' + httpPort,
      handshakeTimeout: 3000,
      maxPayload,
      perMessageDeflate: false,
    })
  }
  tick() {
    if (!this.nav.trusted()) {
      if (this.ws) this.reset('等待主控身份核对')
      return
    }
    const now = Date.now()
    if (this.ws) {
      if (now - this.last > (this.state ? 2000 : 4000)) this.reset('建图状态超时')
      else if (this.pending && now - this.pending.sent > 3500) this.reset('未收到建图回执，请核对车端状态')
      else if (!this.cloud && now >= this.cloudNext) this.stream()
      return
    }
    if (now < this.next) return
    this.last = now
    const ws = (this.ws = this.socket())
    const lost = () => {
      if (ws === this.ws) this.reset('建图服务离线，正在重连')
    }
    ws.on('error', lost)
    ws.on('close', lost)
    ws.on('message', (b, binary) => {
      if (this.ws !== ws) return
      try {
        if (binary) throw Error()
        this.receive(JSON.parse(b.toString()))
      } catch {
        this.reset('建图快照无效')
      }
    })
  }
  receive(m) {
    if (m.type === 'mapping.reply') {
      if (!this.pending || this.pending.packet.request_id !== m.request_id) return
      check(typeof m.error === 'string', '无效回执')
      const { client, packet } = this.pending
      this.pending = null
      this.nav.audit('建图 ' + packet.op + ' · ' + (m.error || '车端已接受'))
      send(client, { type: 'result', op: 'mapping.' + packet.op, error: m.error })
      return
    }
    check(validId(m.boot_id) && Number.isSafeInteger(m.seq), '无效版本')
    if (this.state && this.state.boot_id !== m.boot_id) return this.reset('建图服务已重启')
    if (m.type === 'mapping.catalog') {
      if (!this.state || m.seq <= this.catalog?.seq) return
      check(Array.isArray(m.maps) && m.maps.every((t) => validId(t.id)), '资产列表无效')
      this.catalog = m
    } else {
      check(
        m.type === 'mapping.state' &&
          (m.execution_id === '' || validId(m.execution_id)) &&
          (writable.has(m.phase) || collecting.has(m.phase)),
        '无效建图状态',
      )
      if (m.seq <= this.state?.seq) return
      if (this.state?.execution_id !== m.execution_id || !collecting.has(m.phase)) this.endStream()
      this.last = Date.now()
      this.state = m
      this.note = ''
    }
    this.publish()
  }
  publish() {
    for (const client of this.clients) this.push(client)
  }
  push(client) {
    send(client, {
      type: 'mapping',
      state: this.state || null,
      maps: (this.catalog?.maps || []).map((map) => {
        const calibration = this.nav.calibration?.(map)
        return calibration ? { ...map, calibration } : map
      }),
      note: this.note,
      pending: !!this.pending,
    })
  }
  attach(client) {
    this.clients.add(client)
    client.on('close', () => {
      this.clients.delete(client)
      if (!this.clients.size) this.endStream()
    })
    this.push(client)
  }
  endStream() {
    const ws = this.cloud
    this.cloud = null
    this.lastFrame = 0
    ws?.terminate()
  }
  stream() {
    const s = this.state
    if (!this.clients.size || !s?.execution_id || !s.frames || !collecting.has(s.phase)) return
    const ws = (this.cloud = this.socket('/cloud?id=' + encodeURIComponent(s.execution_id), 520000))
    const lost = () => {
      if (this.cloud === ws) {
        this.cloud = null
        this.cloudNext = Date.now() + 1600
      }
    }
    ws.on('close', lost)
    ws.on('error', lost)
    ws.on('message', (b, binary) => {
      if (ws !== this.cloud || !binary || !checkCloud(b)) return
      if (b.readUInt32LE(0) <= this.lastFrame) return
      this.lastFrame = b.readUInt32LE(0)
      for (const c of this.clients)
        if (c.readyState === 1 && c.bufferedAmount < 100000) c.send(b, { binary: true })
    })
  }
  reset(note) {
    if (this.pending)
      send(this.pending.client, { type: 'result', error: '建图连接中断，请核对车端，操作不会自动重发' })
    const ws = this.ws
    this.ws = this.state = this.catalog = this.pending = null
    ws?.terminate()
    this.endStream()
    for (const p of this.inflight) p.terminate()
    this.next = Date.now() + 2500
    this.note = note
    this.publish()
  }
  command(client, d) {
    const n = this.nav,
      s = n.state
    check(this.clients.has(client) && this.available && n.trusted() && !this.pending, '请等待建图通道就绪')
    const packet = mapRequest(d, this.state, this.catalog?.maps || [])
    check(!n.run && !n.pending && !s?.running, '导航操作尚未结束')
    if (packet.op !== 'stop') {
      check(
        s &&
          Date.now() - n.seen < 450 &&
          d.boot_id === s.boot_id &&
          d.map_id_context === s.map_id &&
          d.execution_id === s.execution_id &&
          !s.loading &&
          !s.planning &&
          !s.located &&
          ['idle', 'failed', ''].includes(s.localization?.phase || ''),
        '请先停止定位或等待导航服务就绪',
      )
      check(!n.jobs.active(n.serial), '该车保留了未完成工单')
      check(n.stopped() && n.o.cat.busy === false && n.o.detail.owner === 0, '请先让车停稳并释放控制权')
    }
    n.plan = null
    this.pending = { packet, client, sent: Date.now() }
    n.audit(
      '请求建图 ' +
        packet.op +
        ' · ' +
        (packet.map_name || packet.map_id || packet.execution_id || '车端命名'),
    )
    this.ws.send(JSON.stringify(packet))
  }
  async preview(query, signal) {
    signal?.throwIfAborted()
    const id = query.get('id'),
      version = query.get('version'),
      kind = query.get('kind')
    const entry = this.catalog?.maps.find((m) => m.id === id)
    check(this.nav.trusted() && this.available && entry, '该地图当前不可预览', 404)
    const grid = kind === 'grid'
    check(
      (grid && version && entry.grid?.version === version) || kind === 'cloud',
      '预览类型或版本已过期',
      409,
    )
    check(this.inflight.size < 4, '预览请求过多，请稍后重试', 429)
    const path = grid
      ? '/grid?' + new URLSearchParams({ id, version })
      : '/plan?' + new URLSearchParams({ id, source: 'cloud' })
    const session = this.state.execution_id
    const ws = this.socket(path)
    this.inflight.add(ws)
    const b = await new Promise((resolve, reject) => {
      const finish = (data) => {
        // Free the slot synchronously. Closing a connecting WebSocket may emit
        // a late error and close, so keep both handlers and settle only once.
        if (!this.inflight.delete(ws)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        ws.off('message', receive)
        if (ws.readyState < WebSocket.CLOSING) ws.terminate()
        if (signal?.aborted) reject(signal.reason)
        else if (data) resolve(data)
        else reject(new Problem(503, 'PREVIEW', '车端暂时无法提供该预览'))
      }
      const cancel = () => finish()
      const receive = (data, binary) => finish(binary ? data : null)
      const timer = setTimeout(cancel, 13000)
      ws.once('error', cancel)
      ws.once('close', cancel)
      ws.once('message', receive)
      signal?.addEventListener('abort', cancel, { once: true })
    })
    signal?.throwIfAborted()
    check(
      this.available &&
        this.nav.trusted() &&
        this.state.execution_id === session &&
        this.catalog?.maps.some((m) => m.id === id && (!grid || m.grid?.version === version)),
      '地图已更新',
      409,
    )
    check(
      grid ? b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' : checkCloud(b, true),
      '车端返回了无效预览',
      502,
    )
    return { body: grid ? b : b.subarray(0, -4), type: grid ? 'image/png' : 'application/octet-stream' }
  }
}
