import { check } from './errors.mjs'
import { comparable, parked, areaBlock, pathBlock } from './traffic.mjs'
import { TRACER } from './chassis.mjs'

// One comparison at a time. Survey previews have no operator and cannot win
// traffic rights. Orders require a new, operator-owned preview before start.
export class Scheduler {
  constructor(center) {
    this.center = center
    this.db = center.db
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auto_orders(
        id INTEGER PRIMARY KEY REFERENCES orders(id),
        source TEXT NOT NULL, source_map TEXT NOT NULL, grid TEXT NOT NULL,
        phase TEXT NOT NULL, reason TEXT NOT NULL, candidates TEXT NOT NULL DEFAULT '[]'
      );
      UPDATE auto_orders SET phase='review', reason='中控重启，请重新选车'
        WHERE phase IN ('checking','waiting') AND id IN (SELECT id FROM orders WHERE cancelled=0);
    `)
    this.read = this.db.prepare('SELECT phase,reason,candidates FROM auto_orders WHERE id=?')
    this.next = 0
    this.timer = setInterval(() => {
      try {
        this.tick()
      } catch (e) {
        const job = this.batch?.job
        this.release()
        this.next = Date.now() + 3000
        if (job && !this.center.closed) this.update(job.id, 'review', '选车中断，请核对后重试', [])
        console.error('选车中断', e.message)
      }
    }, 150)
    this.timer.unref()
  }
  enqueue(id, nav) {
    const { width, height, resolution, origin_x, origin_y } = nav.map
    this.db
      .prepare(
        "INSERT INTO auto_orders(id,source,source_map,grid,phase,reason) VALUES (?,?,?,?,'waiting','等待自动选车')",
      )
      .run(id, nav.serial, nav.map.id, JSON.stringify({ width, height, resolution, origin_x, origin_y }))
    this.next = 0
  }
  decision(id) {
    const row = this.read.get(id)
    return row ? { ...row, candidates: JSON.parse(row.candidates) } : null
  }
  update(id, phase, reason, candidates) {
    const json = JSON.stringify(candidates)
    const changed = this.db
      .prepare(
        'UPDATE auto_orders SET phase=?,reason=?,candidates=? WHERE id=? AND (phase<>? OR reason<>? OR candidates<>?)',
      )
      .run(phase, reason, json, id, phase, reason, json)
    if (changed.changes) this.center.dirty = true
  }
  retry(id, rev) {
    const order = this.center.jobs.order(id, rev)
    const auto = this.db.prepare('SELECT * FROM auto_orders WHERE id=?').get(id)
    check(
      auto && ['review', 'assigned'].includes(auto.phase) && !this.center.jobs.get(id),
      '已有执行记录或正在选车，不能重新分配',
      409,
    )
    const route = this.db.prepare('SELECT points,completed FROM job_routes WHERE order_id=?').get(id)
    check(route?.completed === 0, '已到站的工单不能重新分配', 409)
    const points = JSON.parse(route.points).map(({ assigned, ...p }) => p)
    this.db
      .prepare('UPDATE job_routes SET map=?,map_name=?,points=? WHERE order_id=?')
      .run(auto.source_map, auto.source_map, JSON.stringify(points), id)
    this.db.prepare("UPDATE orders SET target='',model='',rev=rev+1 WHERE id=?").run(id)
    this.update(id, 'waiting', '等待重新选车', [])
    this.center.log('工单', '重新选车 #' + order.id)
    this.next = 0
  }
  close() {
    clearInterval(this.timer)
    this.release()
  }
  release() {
    for (const { nav, plan } of this.batch?.checks || []) {
      if (plan && nav.plan === plan && !nav.pending && !nav.state?.planning) nav.plan = null
    }
    this.batch = null
  }
  tick(now = Date.now()) {
    if (now < this.next) return
    const job = this.db
      .prepare(
        `SELECT a.*,o.rev,o.priority,r.points FROM auto_orders a
      JOIN orders o ON o.id=a.id JOIN job_routes r ON r.order_id=o.id
      WHERE o.cancelled=0 AND o.target='' AND a.phase IN ('waiting','checking')
      ORDER BY o.priority DESC,o.id LIMIT 1`,
      )
      .get()
    if (this.batch && (job?.id !== this.batch.job.id || job.rev !== this.batch.job.rev)) {
      const old = this.batch.job
      this.release()
      this.update(old.id, 'waiting', '等待自动选车', [])
    }
    if (!job) {
      this.next = now + 700
      return
    }
    if (this.batch) return this.finish(now)
    job.grid = JSON.parse(job.grid)
    const point = JSON.parse(job.points)[0]
    const checks = [...this.center.connections.values()]
      .filter((o) => o.nav)
      .map((o) => ({ nav: o.nav, serial: o.nav.serial, host: o.config.host }))
    const source = checks.find((c) => c.serial === job.source)?.nav
    this.batch = { job, checks, source, until: now + 3400 }
    if (!source || source.map?.id !== job.source_map || !comparable(job.grid, source.map)) {
      this.update(job.id, 'review', '请恢复原地图后重新选车', [])
      return this.release()
    }
    for (const c of checks) {
      const n = c.nav
      c.reason = exclusion(n, job, now)
      if (c.reason) continue
      // Only the normal plan command can reach the chassis. This private
      // client is never a browser socket and receives no control messages.
      const survey = { readyState: 0 }
      try {
        const { boot_id, map_id, execution_id } = n.state
        n.command(survey, {
          op: 'plan',
          boot_id,
          map_id,
          execution_id,
          x: point.x,
          y: point.y,
          yaw: point.yaw,
        })
        c.plan = n.plan
        c.plan.survey = survey
        c.map = map_id
      } catch (e) {
        c.reason = e.message
      }
    }
    if (!checks.some((c) => c.plan)) {
      this.update(job.id, 'waiting', '等待可用车辆', report(checks))
      this.next = now + 1500
      return this.release()
    }
    this.update(job.id, 'checking', '正在比较首站路线', report(checks))
  }
  finish(now) {
    const { job, checks, source, until } = this.batch
    if (now < until && checks.some((c) => c.plan && c.nav.plan === c.plan && !c.plan.preview)) return
    if (
      !source.trusted() ||
      source.state?.map_id !== job.source_map ||
      source.map?.id !== job.source_map ||
      source.state.loading ||
      !comparable(job.grid, source.map)
    ) {
      this.update(job.id, 'review', '地图来源已变化，请复核', [])
      return this.release()
    }
    for (const c of checks) {
      const n = c.nav,
        p = c.plan
      if (!p) continue
      c.reason =
        p.survey.error ||
        (n.plan !== p || n.map?.id !== c.map || p.controller !== n.controllerSession()
          ? '规划失败或车辆状态变化'
          : '') ||
        (!p.ack || !p.preview || n.state?.preview_id !== p.preview ? '路线未确认或已超时' : '') ||
        exclusion(n, job, now, true) ||
        n.localBlock() ||
        pathBlock(n, now)
      if (c.reason) continue
      c.distance = routeLength(n.state)
      if (!Number.isFinite(c.distance)) c.reason = '路线长度无效'
    }
    const best = checks
      .filter((c) => !c.reason && Number.isFinite(c.distance))
      .sort((a, b) => a.distance - b.distance || a.serial.localeCompare(b.serial))[0]
    if (!best) {
      this.update(job.id, 'review', '无可用路线，请复核', report(checks))
      this.center.log('工单', '自动选车 #' + job.id + ' · 无可用路线')
    } else {
      const n = best.nav
      const assigned = {
        target: n.serial,
        model: n.model,
        map: n.map.id,
        mapName: n.map.name || n.currentMap().map_name || n.map.id,
      }
      const points = JSON.parse(job.points).map((p) => ({ ...p, assigned }))
      const note = '首站最短可行路线 ' + best.distance.toFixed(2) + ' m'
      this.center.jobs.transaction(() => {
        const changed = this.db
          .prepare(
            "UPDATE orders SET target=?,model=?,rev=rev+1 WHERE id=? AND rev=? AND target='' AND cancelled=0",
          )
          .run(n.serial, n.model, job.id, job.rev)
        check(changed.changes, '工单已变化')
        this.db
          .prepare('UPDATE job_routes SET map=?,map_name=?,points=? WHERE order_id=?')
          .run(assigned.map, assigned.mapName, JSON.stringify(points), job.id)
        this.update(job.id, 'assigned', note, report(checks))
        this.center.log('工单', '自动选车 #' + job.id + ' · ' + n.serial + ' · ' + note)
      })
    }
    this.release()
  }
}

function report(checks) {
  return checks.map(({ serial, host, reason, distance }) => ({ serial, host, reason, distance }))
}
export function exclusion(n, job, now, checkResult = false) {
  const s = n.state
  if (!s || !n.trusted() || !n.currentMap() || n.map?.id !== s.map_id || !comparable(n.map, job.grid))
    return '离线或地图不匹配'
  if (
    !parked(n, now) ||
    !n.restSince ||
    now - n.restSince < 600 ||
    n.pending ||
    n.mapping.busy ||
    s.loading ||
    s.planning
  )
    return '车辆忙碌或尚未停稳'
  if (
    !s.located ||
    !s.localization?.valid ||
    ![s.localization.x, s.localization.y, s.localization.yaw].every(Number.isFinite)
  )
    return '定位不可信'
  if (n.calibration()?.startBlock || (n.model === TRACER && n.currentMap().calibrated === false))
    return '标定未通过'
  if (!n.o.detail.claimReady || !s.vehicle.claim_ready || !(n.map.goal_cells > 0))
    return '控制未就绪或地图无可选目标'
  const active = n.jobs.active(n.serial)
  const head = n.jobs.firstRoute(n.serial, n.map.id)
  if (active) return '已有工单 #' + active
  if (head && n.jobs.db.prepare('SELECT priority FROM orders WHERE id=?').get(head)?.priority >= job.priority)
    return '已有工单 #' + head
  if (
    !checkResult &&
    ((n.plan && !n.plan.survey && now - n.plan.at < 60000) ||
      (s.preview_id && s.can_start && s.preview_id !== n.surveyPreview))
  )
    return '已有路线待复核'
  return areaBlock(n, now)
}
export function routeLength(s) {
  const path = s.path
  if (
    !Array.isArray(path) ||
    path.length < 2 ||
    path.some((p) => !Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1]))
  )
    return NaN
  if (s.length != null) return Number.isFinite(s.length) && s.length > 0 ? s.length : NaN
  let length = 0
  for (let i = 1; i < path.length; i++)
    length += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1])
  return length > 0 ? length : NaN
}
