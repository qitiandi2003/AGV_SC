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
function reason({ state, leg }) {
  const place = leg === 'pickup' ? '起点' : '终点'
  if (state === 'running') return '前往' + place
  if (state === 'pickup_done') return '已到起点，等待确认发往终点'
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
      // Entries cannot be overwritten. Protect both legs until the entire order is released.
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
  get(id) {
    const job = this.db.prepare('SELECT serial,map,leg,state FROM job_runs WHERE order_id=?').get(id)
    return job ? { ...job, reason: reason(job) } : null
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
