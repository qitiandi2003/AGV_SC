import WebSocket from 'ws'
import { randomUUID } from 'node:crypto'
import { check, Problem } from './errors.mjs'
import { Mapping } from './mapping.mjs'
import { t280Calibration } from './calibration.mjs'
import { parked, peers, areaBlock, ticket, trafficBlock, nearby } from './traffic.mjs'

import { knownChassis, T280, TRACER, validFeedback, stationary } from './chassis.mjs'
const terminal = new Set(['blocked', 'cancelled', 'failed', 'arrived'])
const context = (s) => ({ boot_id: s.boot_id, map_id: s.map_id, execution_id: s.execution_id })
const matches = (a, b) =>
  a && b && a.boot_id === b.boot_id && a.map_id === b.map_id && a.execution_id === b.execution_id
const pose = (p) => ({ x: p.x, y: p.y, yaw: p.yaw })
const samePoint = (a, b) =>
  a && b && ['x', 'y', 'yaw'].every((k) => Number.isFinite(a[k]) && Math.abs(a[k] - b[k]) < 1e-6)
const send = (ws, m) => {
  if (ws.readyState !== 1) return
  if (ws.bufferedAmount > 4 * 1024 * 1024) return ws.terminate()
  ws.send(JSON.stringify(m))
}
export function checkedPoint(m, p) {
  check([p.x, p.y, p.yaw].every(Number.isFinite) && Math.abs(p.yaw) <= Math.PI, '请选择有效位置和方向')
  check(
    m &&
      p.x >= m.origin_x &&
      p.y >= m.origin_y &&
      p.x < m.origin_x + m.width * m.resolution &&
      p.y < m.origin_y + m.height * m.resolution,
    '坐标超出当前地图',
  )
  return pose(p)
}

export class Navigation {
  constructor(observer, center) {
    this.o = observer
    this.center = center
    this.jobs = center.jobs
    this.serial = observer.config.serial
    this.model = observer.config.expectedModel
    this.clients = new Set()
    this.note = '等待主控与车型核对'
    this.next = 0
    this.mapping = new Mapping(this)
    this.timer = setInterval(() => this.tick(), 100)
  }
  trusted() {
    const o = this.o,
      b = o.board?.sample
    return (
      b?.serial === this.serial &&
      Date.now() - b.at < 9000 &&
      knownChassis(this.model) &&
      o.cat?.model?.id === this.model &&
      (this.model !== TRACER || o.cat.model.path === '/api/v1/tracer') &&
      o.identity().id === this.serial &&
      ![...this.center.connections.values()].some(
        (other) =>
          other !== o && (other.identity().id === this.serial || other.board?.sample?.serial === this.serial),
      )
    )
  }
  tick() {
    this.mapping.tick()
    const now = Date.now()
    if (!this.trusted()) {
      if (this.ws) this.reset('主控身份或车型变化，已断开导航')
      return
    }
    if (!this.ws) {
      if (now >= this.next) this.connect()
      return
    }
    if (now - this.seen > (this.state ? 700 : 4000)) return this.reset('导航心跳超时')
    if (this.run && (now - this.run.pulse > 400 || !this.feedbackOK()))
      return this.reset('操作终端或底盘反馈失效，请核实停车状态')
    if (this.run) {
      const reason = areaBlock(this, now)
      if (reason) return this.reset('多车互锁中断 · ' + reason + '，请核实停车状态')
    }
    if (this.pending && now - this.pending.at > 2500) return this.reset('车端未确认，已断开导航，请核实状态')
  }
  connect() {
    const { host, httpPort } = this.o.config
    this.seen = Date.now()
    const ws = (this.ws = new WebSocket('ws://' + host + ':' + (httpPort + 2) + '/api/v1/navigation', {
      origin: 'http://' + host + ':' + httpPort,
      handshakeTimeout: 3000,
      perMessageDeflate: false,
      maxPayload: 12 * 1024 * 1024,
    }))
    const lost = () => {
      if (this.ws === ws) this.reset('导航服务离线，等待重连')
    }
    ws.on('error', lost)
    ws.on('close', lost)
    ws.on('message', (buf, binary) => {
      if (this.ws !== ws) return
      try {
        if (binary) throw Error()
        this.receive(JSON.parse(buf.toString()))
      } catch (e) {
        this.reset('导航数据异常，等待重新核对')
      }
    })
  }
  reset(note) {
    const ws = this.ws
    this.ws = null
    ws?.terminate()
    if (this.run) this.finish(false, note)
    this.note = note
    this.state = this.map = this.plan = this.pending = null
    this.surveyPreview = null
    this.restSince = 0
    this.stations = []
    this.next = Date.now() + 3000
    this.publish()
  }
  close() {
    clearInterval(this.timer)
    this.mapping.reset('中控已退出')
    this.reset('中控已退出')
    for (const c of this.clients) c.terminate()
  }
  calibration(map = this.currentMap()) {
    if (this.model !== T280) return null
    const sample = this.o.board?.sample
    const rig = sample?.serial === this.serial && Date.now() - sample.at < 9000 ? sample.t280Rig : null
    return t280Calibration(map, rig)
  }
  displayMessage(calibration) {
    const s = this.state
    if (!s) return this.note
    if (!s.running && !s.loading && !s.planning && s.preview_id && s.preview_id === this.surveyPreview)
      return '选车评估已结束，未启动导航'
    // The gateway's top-level text can remain at its last command even when
    // newer localization samples have already confirmed a pose.
    if (!s.running && !s.loading && !s.planning) {
      if (s.preview_id && calibration?.startBlock && s.message === '路径已规划，请复核后点击一键导航')
        return s.start_block_reason || calibration.startBlock
      if (s.message === '请保持静止，等待重力对齐和地图匹配' && s.localization?.message)
        return s.localization.message
    }
    return s.message || ''
  }
  summary() {
    const calibration = this.calibration()
    return {
      enabled: true,
      online: !!this.state,
      active: this.jobs.active(this.serial),
      traffic: peers(this).length
        ? {
            reserved: !!this.run,
            waiting: ticket(this)?.id || null,
            reason: this.run ? '' : trafficBlock(this),
            next: this.map && this.jobs.firstRoute(this.serial, this.map.id),
          }
        : null,
      running: !!this.state?.running,
      phase: this.state?.phase,
      note: this.displayMessage(calibration),
      map: this.map?.name || null,
      mapId: this.map?.id || null,
      calibrated:
        this.model === T280 ? (calibration?.calibrated ?? null) : (this.currentMap()?.calibrated ?? null),
      calibration,
      mapping: this.mapping.state?.phase || null,
      locating: this.state?.localization?.phase || null,
      located: this.state?.located === true,
    }
  }
  currentMap() {
    return this.state?.maps?.find(
      (m) => m.id === this.state.map_id && m.model_id === this.model && m.reference === 'base_footprint',
    )
  }
  feedbackOK() {
    const o = this.o
    return (
      this.trusted() &&
      o.board.sample.can === 'up' &&
      o.cat.connected === true &&
      o.cat.model.live === true &&
      !o.cat.error &&
      Date.now() - o.lastSeen < 2500 &&
      Date.now() - o.detailAt < 450 &&
      validFeedback(this.model, o.detail, this.state)
    )
  }
  stopped() {
    return this.feedbackOK() && stationary(this.model, this.o.detail, this.state.vehicle.feedback)
  }
  block() {
    return this.localBlock() || trafficBlock(this)
  }
  localBlock() {
    const s = this.state
    if (!s) return this.note
    if (!this.map || !this.currentMap()) return '请加载与本车匹配的地图'
    if (s.running) return s.message || '导航执行中'
    if (!this.stopped())
      return this.model === TRACER
        ? '请检查松灵底盘反馈、左右轮转速及停车状态'
        : '请检查实车反馈、回充状态及三轴停车情况'
    if (
      s.vehicle.claim_ready !== true ||
      this.o.cat.busy !== false ||
      this.o.detail.claimReady !== true ||
      this.o.detail.owner !== 0
    )
      return '底盘未让权或已被占用'
    const calibration = this.calibration()
    if (calibration?.startBlock) {
      if (s.preview_id && s.can_start === false && s.start_block_reason) return s.start_block_reason
      return calibration.startBlock
    }
    if (this.model === TRACER && this.currentMap().calibrated === false) return '车端地图标定未通过，禁止启动'
    if (s.phase === 'blocked' && (!s.preview_id || s.can_start !== true))
      return s.message || '车端报告受阻，请重新核对现场和规划'
    if (!(Number.isSafeInteger(this.map.goal_cells) && this.map.goal_cells > 0))
      return '没有可选目标区，请补采地图'
    if (!s.located || !s.localization?.valid) return '请先完成定位'
    if (!s.preview_id || s.planning || s.loading || !s.path?.length) return '等待有效路径预览'
    if (s.can_start !== true) return s.start_block_reason || '车端未放行，需重新检查或规划'
    return ''
  }
  controllerSession() {
    return JSON.stringify([this.o.cat?.boot, this.o.cat?.revision, this.o.detail?.peer])
  }
  audit(message) {
    this.center.log('调度', this.serial + ' · ' + message)
    this.center.dirty = true
  }
  finish(arrived, msg) {
    const run = this.run
    this.run = null
    if (run?.order) {
      const changed = this.jobs.finish(this.serial, arrived, { id: run.order.id, rev: run.order.rev + 1 })
      if (changed && arrived) {
        const route = this.jobs.route(run.order.id)
        const next = route?.current
        if (next && next.assigned.target !== this.serial)
          msg +=
            ' · 第 ' +
            (route.completed + 1) +
            ' 站「' +
            next.name +
            '」交给 ' +
            next.assigned.model +
            ' · ' +
            next.assigned.target
      }
    }
    this.audit((run?.order ? '#' + run.order.id + ' · ' : '') + msg)
  }
  receive(s) {
    if (s.type === 'navigation.map') {
      const m = s.map
      if (!this.state || s.boot_id !== this.state.boot_id || m?.id !== this.state.map_id) return
      check(
        [m.origin_x, m.origin_y, m.width, m.height, m.resolution].every(Number.isFinite) &&
          m.resolution > 0 &&
          m.width > 0 &&
          m.height > 0 &&
          m.image?.startsWith('data:image/png;base64,'),
        '地图格式无效',
      )
      this.map = m
      for (const c of this.clients) send(c, s)
      this.publish()
      return
    }
    if (s.type === 'navigation.reply') {
      const p = this.pending
      if (!p || s.request_id !== p.id) return
      check(typeof s.error === 'string', '车端回复无效')
      this.pending = null
      if (s.error) {
        if (p.op === 'plan') {
          if (this.plan?.survey) this.plan.survey.error = s.error
          this.plan = null
        }
        if (p.op === 'nav_start') this.finish(false, '启动被拒绝 · ' + s.error)
      } else {
        if (p.op === 'plan' && this.plan) this.plan.ack = true
        if (p.op === 'nav_start' && this.run) this.run.ack = true
      }
      this.audit(p.op + ' · ' + (s.error || '车端已接受'))
      send(p.client, { type: 'result', op: p.op, error: s.error })
      return
    }
    check(
      s.type === 'navigation.state' &&
        typeof s.boot_id === 'string' &&
        s.boot_id &&
        typeof s.execution_id === 'string' &&
        typeof s.map_id === 'string' &&
        Number.isSafeInteger(s.seq) &&
        Array.isArray(s.maps) &&
        Array.isArray(s.path) &&
        typeof s.running === 'boolean',
      '导航快照无效',
    )
    const old = this.state
    if (old && old.boot_id !== s.boot_id) return this.reset('导航服务已重启')
    if (old && s.seq <= old.seq) return
    if (!matches(old, s)) {
      if (this.run) return this.reset('地图或定位会话已切换')
      this.plan = null
      this.surveyPreview = null
      if (old?.map_id !== s.map_id) {
        this.map = null
        this.stations = s.map_id ? this.jobs.stations(this.serial, s.map_id) : []
      }
    }
    const now = Date.now()
    if (now - this.seen >= 450) this.restSince = 0
    this.seen = now
    this.state = s
    if (!parked(this, now)) this.restSince = 0
    else this.restSince ||= now
    if (this.plan?.ack && !s.planning) {
      const p = this.plan
      if (
        !s.running &&
        s.preview_id &&
        s.preview_id !== p.previous &&
        samePoint(s.goal, p.point) &&
        (!p.preview || p.preview === s.preview_id)
      ) {
        p.preview = s.preview_id
        this.surveyPreview = p.survey ? p.preview : null
      } else this.plan = null
    }
    const r = this.run
    if (r && r.controller !== this.controllerSession()) return this.reset('底盘会话已变化，请现场复核')
    if (r && r.ack) {
      if (s.running) {
        if (s.owns_navigation !== true || s.preview_id !== r.preview || !samePoint(s.goal, r.point))
          return this.reset('车端执行权或目标变化')
        r.observed = true
      } else if (terminal.has(s.phase)) {
        const arrived = !!(
          s.phase === 'arrived' &&
          r.observed &&
          !r.cancel &&
          this.stopped() &&
          samePoint(s.goal, r.point)
        )
        this.finish(arrived, arrived ? '车端确认到达并停稳' : '执行中断，等待复核 · ' + s.message)
      } else if (Date.now() - r.started > 1200) return this.reset('车端未进入执行状态')
    }
    this.publish()
  }
  push(client) {
    const s = this.state,
      p = this.plan,
      calibration = this.calibration()
    send(client, {
      type: 'dispatch',
      state:
        s?.preview_id && s.preview_id === this.surveyPreview && !s.running
          ? { ...s, goal: null, path: [], preview_id: '', can_start: false }
          : s || null,
      note: this.displayMessage(calibration),
      owner: this.run?.client === client,
      preview: p?.client === client && p.preview ? { id: p.preview, order: p.order, point: p.point } : null,
      stations: this.stations || [],
      nearby: nearby(this),
      calibration,
      block: this.block(),
      stopped: !!this.stopped(),
      active: this.jobs.active(this.serial),
      mapBusy: this.mapping.busy,
    })
  }
  publish() {
    for (const c of this.clients) this.push(c)
  }
  attach(client, allowed, maps = false) {
    if (maps) this.mapping.attach(client)
    this.clients.add(client)
    client.on('error', () => client.terminate())
    client.on('close', () => {
      this.clients.delete(client)
      if (this.plan?.client === client) this.plan = null
      if (this.run?.client === client) this.reset('操作页面已关闭，请核实停车状态')
    })
    client.on('message', (data, binary) => {
      if (binary || !(typeof allowed === 'function' ? allowed() : allowed)) return client.terminate()
      try {
        this.command(client, JSON.parse(data.toString()))
      } catch (e) {
        send(client, { type: 'result', error: e instanceof Problem ? e.message : '操作失败，请核实当前状态' })
      }
    })
    this.push(client)
    if (this.map) send(client, { type: 'navigation.map', map: this.map, boot_id: this.state.boot_id })
  }
  command(client, d) {
    const s = this.state,
      op = d.op,
      now = Date.now()
    if (typeof op === 'string' && op.startsWith('mapping.')) return this.mapping.command(client, d)
    if (op === 'leave') {
      if (this.run?.client === client) this.reset('操作页面失去前台，请核实停车状态')
      return
    }
    if (op === 'heartbeat') {
      if (this.run?.client === client && areaBlock(this, now))
        return this.reset('多车互锁中断，请核实其他车辆停车状态')
      if (
        this.run?.client === client &&
        !this.run.cancel &&
        Number.isSafeInteger(d.seq) &&
        matches(d, s) &&
        this.feedbackOK() &&
        now - this.seen < 350 &&
        now - this.run.pulse < 400 &&
        d.seq <= s.seq &&
        d.seq >= s.seq - 5 &&
        d.seq > this.run.lastSeq
      ) {
        this.run.pulse = now
        this.run.lastSeq = d.seq
        send(this.ws, { op, ...context(s) })
      }
      return
    }
    check(
      this.ws?.readyState === 1 && this.trusted() && matches(d, s) && now - this.seen < 450,
      '导航状态已变化，请刷新核对',
    )
    const id = randomUUID(),
      packet = { op, request_id: id, ...context(s) }
    const jobs = this.jobs,
      serial = this.serial,
      map = s.map_id
    if (op === 'nav_cancel') {
      check(
        this.run?.client === client && (s.owns_navigation || !this.run.observed),
        '仅可取消本页面启动的导航',
      )
      if (!this.run.ack || !this.run.observed) return this.reset('启动确认前已断开，请核实停车状态')
      this.run.cancel = true
    } else {
      check(!this.run && !s.running && !s.planning && !s.loading && !this.pending, '当前有操作进行中')
      if (op !== 'loc_stop') check(!this.mapping.busy, '请先结束建图或等待转换完成')
      if (['select_map', 'loc_start', 'seed'].includes(op))
        check(this.mapping.available, '请等待建图服务就绪')
      if (op === 'select_map' || op === 'loc_start')
        check(!s.located && ['', 'idle', 'failed'].includes(s.localization?.phase || ''), '请先停止当前定位')
      check(
        this.feedbackOK() && this.stopped() && this.o.cat.busy === false && this.o.detail.owner === 0,
        '请先确认车辆停稳、控制已释放且实车反馈正常',
      )
      if (op === 'select_map') {
        check(
          !jobs.active(serial) &&
            s.maps.some(
              (m) => m.id === d.id && m.model_id === this.model && m.reference === 'base_footprint',
            ),
          '地图不匹配或仍有保留工单',
        )
        const issue = this.calibration(s.maps.find((m) => m.id === d.id))?.locationBlock
        check(!issue, issue)
        packet.id = d.id
      } else if (op === 'review') {
        check(d.confirm === true, '请现场核实后再确认')
        jobs.review(serial, d.id, d.rev)
        this.audit('已核实停车，工单待重新规划 #' + d.id)
        return send(client, { type: 'result', op, error: '' })
      } else {
        check(this.map && this.currentMap(), '请先选择与车型匹配的地图')
        if (op === 'save' || op === 'remove') {
          if (op === 'save') jobs.save(serial, map, { name: d.name, ...checkedPoint(this.map, d) })
          else jobs.remove(serial, map, d.name)
          this.stations = jobs.stations(serial, map)
          this.audit((op === 'save' ? '新建工位 · ' : '移除工位 · ') + d.name)
          this.publish()
          return send(client, { type: 'result', op, error: '' })
        }
        if (op === 'loc_start') {
          const issue = this.calibration()?.locationBlock
          check(!issue, issue)
        }
        if (op === 'seed') Object.assign(packet, checkedPoint(this.map, d))
        else if (op === 'plan') {
          check(s.located && s.localization?.valid, '定位尚未可信')
          const order = d.order ? { id: d.order.id, rev: d.order.rev } : null
          check(!jobs.active(serial) || jobs.active(serial) === order?.id, '本车已有保留工单')
          if (order && jobs.route(order.id)) {
            const first = jobs.firstRoute(serial, map)
            check(!first || first === order.id, '请先执行本车点位工单 #' + first)
          }
          const point = checkedPoint(
            this.map,
            order ? jobs.target(serial, map, order.id, order.rev, this.model) : d,
          )
          Object.assign(packet, point)
          this.plan = {
            client,
            order,
            point,
            previous: s.preview_id,
            at: now,
            controller: this.controllerSession(),
          }
        } else if (op === 'nav_start') {
          const p = this.plan
          check(
            !p?.survey &&
              p?.client === client &&
              p.ack &&
              p.preview &&
              d.preview_id === p.preview &&
              s.preview_id === p.preview &&
              d.confirm === true &&
              p.controller === this.controllerSession() &&
              Number.isSafeInteger(d.seq) &&
              d.seq <= s.seq &&
              d.seq >= s.seq - 4 &&
              now - p.at < 60000 &&
              samePoint(s.goal, p.point),
            '路径未确认或预览已失效',
          )
          const block = this.block()
          check(!block, block)
          check(!jobs.active(serial) || jobs.active(serial) === p.order?.id, '本车已有保留工单')
          if (p.order) {
            const { id, rev } = p.order
            check(
              samePoint(jobs.target(serial, map, id, rev, this.model), p.point),
              '目标工位已变化，请重新规划',
            )
            jobs.begin(serial, map, id, rev, this.model)
          }
          // Reserve before sending the command, not after the gateway acknowledges it.
          this.restSince = 0
          this.run = { ...p, ack: false, observed: false, started: now, pulse: now, lastSeq: s.seq - 1 }
          packet.preview_id = p.preview
        } else check(op === 'loc_start' || op === 'loc_stop', '未知调度操作')
      }
      if (op !== 'plan') this.plan = null
    }
    this.pending = { client, op, id, at: now }
    this.audit('请求 ' + op + (this.run?.order ? ' #' + this.run.order.id : ''))
    send(this.ws, packet)
  }
}
