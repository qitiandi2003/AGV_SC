import { check } from './errors.mjs'

const conflict = (ok, message) => check(ok, message, 409, 'CONFLICT')
const positive = (n) => Number.isSafeInteger(n) && n > 0
function scope(serial, map) {
  check(typeof serial === 'string' && serial.trim(), '缺少车机序列号')
  check(typeof map === 'string' && map.trim(), '缺少当前地图标识')
}
function stationName(value) {
  check(
    typeof value === 'string' && value.trim() && value.length <= 50 && !/[\u0000-\u001f\u007f]/.test(value),
    '工位名称无效',
  )
  return value.trim()
}
function reason({ state, leg }, route) {
  const place = route ? route.names[route.completed] : leg === 'pickup' ? '起点' : '终点'
  if (state === 'running') return '前往' + place
  if (state === 'pickup_done') return route ? '待发往 ' + place : '已到起点，等待确认发往终点'
  if (state === 'review') return '待复核，需确认车辆已停稳'
  if (state === 'ready') return '等待重新规划至' + place
  return '已到终点，工单完成'
}

export class Jobs {
  constructor(db) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_stations(
        serial TEXT NOT NULL, map TEXT NOT NULL, name TEXT NOT NULL,
        x REAL NOT NULL, y REAL NOT NULL, yaw REAL NOT NULL,
        PRIMARY KEY(serial,map,name)
      );
      CREATE TABLE IF NOT EXISTS job_runs(
        order_id INTEGER PRIMARY KEY REFERENCES orders(id),
        serial TEXT NOT NULL, map TEXT NOT NULL,
        leg TEXT NOT NULL CHECK(leg IN ('pickup','drop')),
        state TEXT NOT NULL CHECK(state IN ('ready','running','review','pickup_done','done'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS job_one_per_vehicle ON job_runs(serial) WHERE state <> 'done';
      CREATE TABLE IF NOT EXISTS job_routes(
        order_id INTEGER PRIMARY KEY REFERENCES orders(id),
        map TEXT NOT NULL, map_name TEXT NOT NULL, points TEXT NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0
      );
    `)
    // The new process cannot infer what happened to a goal sent by the previous one.
    this.transaction(() =>
      db.exec(`
      UPDATE orders SET rev=rev+1 WHERE id IN (SELECT order_id FROM job_runs WHERE state='running');
      UPDATE job_runs SET state='review' WHERE state='running';
    `),
    )
  }
  transaction(fn) {
    const db = this.db
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw err
    }
  }
  stations(serial, map) {
    scope(serial, map)
    return this.db
      .prepare('SELECT name,x,y,yaw FROM job_stations WHERE serial=? AND map=? ORDER BY name')
      .all(serial, map)
      .map((row) => ({ ...row }))
  }
  save(serial, map, point) {
    scope(serial, map)
    const name = stationName(point?.name)
    const { x, y, yaw } = point
    check([x, y, yaw].every(Number.isFinite), '工位坐标或朝向无效')
    return this.transaction(() => {
      const previous = this.station(serial, map, name)
      if (previous)
        conflict(previous.x === x && previous.y === y && previous.yaw === yaw, '同名工位已存在，请核对位置')
      else
        this.db
          .prepare('INSERT INTO job_stations(serial,map,name,x,y,yaw) VALUES(?,?,?,?,?,?)')
          .run(serial, map, name, x, y, yaw)
      return { name, x, y, yaw }
    })
  }
  station(serial, map, name) {
    return this.db
      .prepare('SELECT name,x,y,yaw FROM job_stations WHERE serial=? AND map=? AND name=?')
      .get(serial, map, name)
  }
  remove(serial, map, value) {
    scope(serial, map)
    const name = stationName(value)
    this.transaction(() => {
      // A queued route already refers to exact poses, even before it reserves a vehicle.
      const queued = this.db
        .prepare(
          `
        SELECT 1 FROM job_routes r JOIN orders o ON o.id=r.order_id, json_each(r.points) p
        WHERE COALESCE(json_extract(p.value,'$.source'),o.target)=?
          AND COALESCE(json_extract(p.value,'$.sourceMap'),r.map)=?
          AND COALESCE(json_extract(p.value,'$.temporary'),0)=0
          AND NOT o.cancelled AND r.completed<json_array_length(r.points)
          AND json_extract(p.value,'$.name')=? LIMIT 1`,
        )
        .get(serial, map, name)
      conflict(!queued, '工位已被点位工单绑定，请先完成或撤销工单')
      const inUse = this.db
        .prepare(
          `SELECT 1 FROM job_runs j JOIN orders o ON j.order_id=o.id
        WHERE j.serial=? AND j.map=? AND j.state<>'done' AND ? IN (o.src,o.dst)`,
        )
        .get(serial, map, name)
      conflict(!inUse, '工位已被执行中的工单绑定')
      check(
        this.db.prepare('DELETE FROM job_stations WHERE serial=? AND map=? AND name=?').run(serial, map, name)
          .changes,
        '未找到工位',
        404,
        'NOT_FOUND',
      )
    })
  }
  active(serial) {
    return (
      this.db.prepare("SELECT order_id FROM job_runs WHERE serial=? AND state<>'done'").get(serial)
        ?.order_id ?? null
    )
  }
  rank(id, rev) {
    return this.db.prepare('SELECT priority FROM orders WHERE id=? AND rev=? AND cancelled=0').get(id, rev)
  }
  firstRoute(serial, map) {
    return (
      this.active(serial) ||
      this.db
        .prepare(
          `
      SELECT o.id FROM orders o JOIN job_routes r ON r.order_id=o.id
      WHERE o.target=? AND r.map=? AND NOT o.cancelled AND r.completed<json_array_length(r.points)
      ORDER BY o.priority DESC,o.id LIMIT 1`,
        )
        .get(serial, map)?.id
    )
  }
  bindRoute(id, serial, map, mapName, points, assignments, automatic = false) {
    scope(serial, map)
    check(this.db.isTransaction, '点位工单需要事务')
    check(Array.isArray(points) && points.length > 0, '请至少选择一个地图点位')
    const saved = new Map(this.stations(serial, map).map((p) => [p.name, p]))
    const used = new Set()
    const confirmed = points.map((p, i) => {
      const name = stationName(p?.name)
      conflict(!used.has(name), '点位名称不能重复')
      used.add(name)
      const station = saved.get(name)
      const binding =
        assignments || automatic ? { source: serial, sourceMap: map, assigned: assignments?.[i] } : null
      if (binding && p.temporary === true) {
        conflict(!station, '临时点名称与已有工位重复')
        check([p.x, p.y, p.yaw].every(Number.isFinite), '无效的临时点')
        return { name, x: p.x, y: p.y, yaw: p.yaw, temporary: true, ...binding }
      }
      conflict(station && ['x', 'y', 'yaw'].every((k) => station[k] === p[k]), '点位重复或已变化，请重新选择')
      saved.delete(name)
      return { ...station, ...binding }
    })
    this.db
      .prepare('INSERT INTO job_routes(order_id,map,map_name,points) VALUES(?,?,?,?)')
      .run(id, assignments?.[0].map || map, mapName || map, JSON.stringify(confirmed))
  }
  route(id) {
    const row = this.db
      .prepare('SELECT map,map_name,points,completed FROM job_routes WHERE order_id=?')
      .get(id)
    if (!row) return null
    const points = JSON.parse(row.points)
    return {
      map: row.map,
      mapName: row.map_name,
      names: points.map((p) => p.name),
      ...(points[0]?.assigned
        ? { assignments: points.map((p) => p.assigned), current: points[row.completed] || null }
        : {}),
      completed: row.completed,
    }
  }
  get(id, route = this.route(id)) {
    const job = this.db.prepare('SELECT serial,map,leg,state FROM job_runs WHERE order_id=?').get(id)
    return job ? { ...job, reason: reason(job, route) } : null
  }
  order(id, rev) {
    check(positive(id) && positive(rev), '无效工单号或版本')
    const o = this.db.prepare('SELECT * FROM orders WHERE id=?').get(id)
    check(o, '未找到工单', 404, 'NOT_FOUND')
    conflict(!o.cancelled && o.rev === rev, '工单状态已变更，请刷新')
    return o
  }
  target(serial, map, id, rev, model = 'wheeltec_4ws') {
    scope(serial, map)
    const order = this.order(id, rev)
    conflict(model === 'wheeltec_4ws' || model === 'agilex_tracer_2', '当前车型尚未接入调度')
    conflict(!order.model || order.model === model, '工单车型与当前车辆不符')
    conflict(!order.target || order.target === serial, '工单已指定其他车机')
    const job = this.get(id)
    const held = this.active(serial)
    conflict(held === null || held === id, '当前车辆已有未完成工单')
    if (job) {
      conflict(job.serial === serial && job.map === map, '工单已绑定其他车辆或地图')
      conflict(job.state === 'ready' || job.state === 'pickup_done', job.reason)
    }
    const route = this.db.prepare('SELECT map,points,completed FROM job_routes WHERE order_id=?').get(id)
    if (route) {
      conflict(route.map === map && order.target === serial, '请切换至工单绑定的车辆和地图')
      const points = JSON.parse(route.points)
      const point = points[route.completed]
      if (point?.assigned) {
        conflict(
          point.assigned.target === serial && point.assigned.model === model && point.assigned.map === map,
          '当前站的执行车机或地图不符',
        )
      }
      const station = point?.temporary
        ? point
        : point && this.station(point.source || serial, point.sourceMap || map, point.name)
      conflict(
        station && ['x', 'y', 'yaw'].every((k) => station[k] === point[k]),
        '工单点位已变化，请重新登记',
      )
      return {
        name: station.name,
        x: station.x,
        y: station.y,
        yaw: station.yaw,
        leg: route.completed === points.length - 1 ? 'drop' : 'pickup',
      }
    }
    const pickup = this.station(serial, map, order.src)
    const drop = this.station(serial, map, order.dst)
    conflict(pickup && drop, '请在当前地图登记工单起点和终点')
    const leg = job?.state === 'pickup_done' ? 'drop' : (job?.leg ?? 'pickup')
    return { ...(leg === 'pickup' ? pickup : drop), leg }
  }
  begin(serial, map, id, rev, model = 'wheeltec_4ws') {
    return this.transaction(() => {
      const target = this.target(serial, map, id, rev, model)
      this.db
        .prepare(
          `INSERT INTO job_runs(order_id,serial,map,leg,state) VALUES(?,?,?,?,'running')
        ON CONFLICT(order_id) DO UPDATE SET leg=excluded.leg,state='running'`,
        )
        .run(id, serial, map, target.leg)
      this.db.prepare('UPDATE orders SET rev=rev+1 WHERE id=?').run(id)
      return target
    })
  }
  // Only a terminal event for the current navigation goal may consume its reservation.
  finish(serial, success, token) {
    check(typeof success === 'boolean', '无效的导航结果')
    return this.transaction(() => {
      const run = this.db
        .prepare(
          `SELECT o.id,o.rev,j.leg FROM job_runs j JOIN orders o ON o.id=j.order_id
        WHERE j.serial=? AND j.state='running'`,
        )
        .get(serial)
      if (!run || (token && (token.id !== run.id || token.rev !== run.rev))) return false
      const state = !success ? 'review' : run.leg === 'pickup' ? 'pickup_done' : 'done'
      if (success) {
        const route = this.route(run.id)
        const next = route?.assignments?.[route.completed + 1]
        this.db
          .prepare('UPDATE job_routes SET completed=completed+1,map=COALESCE(?,map) WHERE order_id=?')
          .run(next?.map ?? null, run.id)
        // Keep one order and its progress. A completed leg transfers ownership only
        // after the gateway confirms arrival and the chassis has stopped.
        if (next && next.target !== serial) {
          this.db.prepare('DELETE FROM job_runs WHERE order_id=?').run(run.id)
          this.db
            .prepare('UPDATE orders SET target=?,model=?,rev=rev+1 WHERE id=?')
            .run(next.target, next.model, run.id)
          return true
        }
      }
      this.db.prepare('UPDATE job_runs SET state=? WHERE order_id=?').run(state, run.id)
      this.db.prepare('UPDATE orders SET rev=rev+1 WHERE id=?').run(run.id)
      return true
    })
  }
  review(serial, id, rev) {
    this.transaction(() => {
      this.order(id, rev)
      const changed = this.db
        .prepare("UPDATE job_runs SET state='ready' WHERE order_id=? AND serial=? AND state='review'")
        .run(id, serial)
      conflict(changed.changes, '该车没有待复核的对应工单')
      this.db.prepare('UPDATE orders SET rev=rev+1 WHERE id=?').run(id)
    })
  }
  cancel(id) {
    // The caller's transaction checks rev, increments it and marks orders.cancelled.
    check(this.db.isTransaction, '撤销工单需要事务')
    check(positive(id), '无效工单号')
    const job = this.get(id)
    if (!job) return
    conflict(job.state === 'pickup_done' || job.state === 'ready', '工单执行中、待复核或已完成，不能直接撤销')
    this.db.prepare('DELETE FROM job_runs WHERE order_id=?').run(id)
  }
}
