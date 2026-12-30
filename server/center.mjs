import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { Bonjour } from 'bonjour-service'
import { Board } from './board.mjs'
import { Jobs } from './jobs.mjs'
import { Scheduler } from './scheduler.mjs'
import { Navigation, checkedPoint } from './navigation.mjs'
import { comparable } from './traffic.mjs'
import { knownChassis } from './chassis.mjs'
import { Observer, validId, privateIP } from './observer.mjs'
import { check, Problem } from './errors.mjs'

const names = { wheeltec_4ws: '轮趣 T280', agilex_tracer_2: '松灵 TRACER 2.0' }
export function discoveryTarget(service) {
  const host = service.referer?.address
  const id = service.txt?.id
  if (!privateIP(host) || !service.addresses?.includes(host) || !validId(id) || service.port !== 8091)
    return null
  return { host, httpPort: 8090, advertised: id, origin: 'mDNS' }
}

export class Center {
  constructor({ file, gateways, discover = true, makeObserver = (c, fn) => new Observer(c, fn) }) {
    this.boot = randomUUID()
    this.seq = 0
    this.dirty = true
    this.connections = new Map()
    this.states = new Map()
    this.makeObserver = makeObserver
    this.discovery = '关闭'
    this.db = new DatabaseSync(file)
    this.db.exec(`
   PRAGMA locking_mode=EXCLUSIVE;
   PRAGMA journal_mode=WAL;
   CREATE TABLE IF NOT EXISTS endpoints(host TEXT PRIMARY KEY);
   CREATE TABLE IF NOT EXISTS seen(address TEXT PRIMARY KEY,id TEXT,at INTEGER);
   CREATE TABLE IF NOT EXISTS logs(seq INTEGER PRIMARY KEY,at INTEGER,category TEXT,message TEXT);
   CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, payload TEXT, response TEXT);
   CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,src TEXT,dst TEXT,model TEXT,target TEXT,priority INTEGER,created INTEGER,rev INTEGER,cancelled INTEGER);
  `)
    this.jobs = new Jobs(this.db)
    this.scheduler = new Scheduler(this)
    this.log('系统', '车队中控已启动')
    for (const g of gateways) {
      check(
        privateIP(g.host) && Number.isInteger(g.httpPort) && g.httpPort >= 1024 && g.httpPort <= 65534,
        '检查车端地址和端口',
      )
      this.add(g)
    }
    for (const e of this.db.prepare('SELECT host FROM endpoints').all())
      this.add({ ...e, httpPort: 8090, origin: '手动登记' })
    if (discover) this.discover()
  }
  discover() {
    const failed = () => {
      this.discovery = '服务发现不可用'
      this.dirty = true
    }
    try {
      this.bonjour = new Bonjour({}, failed)
      this.browser = this.bonjour.find({ type: 'luxi-agv', protocol: 'tcp' })
      const found = (svc) => {
        const c = discoveryTarget(svc)
        if (c && this.connections.size < 64) this.add(c)
      }
      this.browser.on('up', found)
      this.browser.on('srv-update', found)
      this.browser.on('txt-update', found)
      this.browser.on('down', (s) => {
        const o = this.connections.get(s.referer?.address + ':8091')
        if (o && o.advertised && o.advertised === s.txt?.id) {
          o.advertised = null
          this.dirty = true
        }
      })
      this.refresh = setInterval(() => {
        this.browser.expire()
        this.browser.update()
      }, 30000)
      this.discovery = '监听中'
    } catch {
      failed()
    }
  }
  add(config) {
    const key = config.host + ':' + (config.httpPort + 1)
    const prev = this.connections.get(key)
    if (prev) {
      if (config.advertised) {
        prev.advertised = config.advertised
        this.dirty = true
      }
      return
    }
    const o = this.makeObserver(config, () => this.changed(o))
    const saved = this.db.prepare('SELECT * FROM seen WHERE address=?').get(key)
    if (saved) {
      o.lastSeen = saved.at
      o.lastId = saved.id
    }
    this.connections.set(key, o)
    if (config.sshUser && config.hostFingerprint)
      o.board = new Board(config, () => {
        if (o.board.sample) o.lastId = o.board.sample.serial
        this.changed(o)
      })
    if (
      config.navigation === true &&
      knownChassis(config.expectedModel) &&
      o.board &&
      validId(config.serial) &&
      config.httpPort <= 65533
    )
      o.nav = new Navigation(o, this)
    o.start()
  }
  peers(o) {
    const { credentialGroup, sshUser, serial } = o.config
    if (!o.board || !validId(credentialGroup) || !validId(serial)) return []
    return [...this.connections.values()].filter(
      (p) =>
        p !== o &&
        p.board &&
        !p.board.sample &&
        validId(p.config.serial) &&
        p.config.serial !== serial &&
        p.config.sshUser === sshUser &&
        p.config.credentialGroup === credentialGroup,
    )
  }
  connectBoard(o, password, shared = false) {
    const targets = shared ? [o, ...this.peers(o)] : [o]
    for (const target of targets) target.board.start(password)
  }
  changed(o) {
    if (this.closed) return
    const v = o.view()
    const tag = JSON.stringify([
      v.status,
      v.id,
      v.board?.can,
      v.modelId,
      v.modelSource,
      v.catalog?.boot,
      v.reason,
      v.detail?.faults,
    ])
    const old = this.states.get(v.key)
    if (tag !== old) {
      this.states.set(v.key, tag)
      this.log(
        v.online ? '状态' : '连接',
        [
          v.key,
          v.id,
          v.catalog?.model?.name || names[v.modelId],
          v.modelId,
          v.modelSource,
          v.online ? '收到车端快照' : v.board ? '主控在线，网关未连接' : '网关离线',
          v.board?.can ? 'CAN ' + v.board.can : '',
          v.reason,
        ]
          .filter(Boolean)
          .join(' · '),
      )
    }
    const at = Math.max(v.lastSeen || 0, v.board?.at || 0)
    if (at && (!o.saved || at - o.saved > 30000 || tag !== old)) {
      this.db.prepare('INSERT OR REPLACE INTO seen VALUES (?,?,?)').run(v.key, v.lastId, at)
      o.saved = at
    }
    this.dirty = true
  }
  log(category, message) {
    this.db.prepare('INSERT INTO logs(at,category,message) VALUES (?,?,?)').run(Date.now(), category, message)
  }
  snapshot() {
    const vehicles = [...this.connections.values()].map((o) => ({
      ...o.view(),
      navigation: o.nav?.summary() || null,
      sharedHosts: this.peers(o).map((p) => p.config.host),
    }))
    const models = new Map(Object.entries(names))
    for (const v of vehicles) {
      for (const m of v.catalog?.models || []) models.set(m.id, m.name)
      if (
        v.id &&
        (v.online || v.board) &&
        vehicles.some((b) => b !== v && (b.online || b.board) && b.id === v.id)
      ) {
        v.status = 'conflict'
        v.reason = '相同车机 ID 同时出现在多个地址，等待核对'
        v.detail = null
      }
    }
    const orders = this.db
      .prepare(
        "SELECT o.* FROM orders o LEFT JOIN job_runs j ON j.order_id=o.id ORDER BY (o.cancelled OR j.state IS 'done'),o.priority DESC,o.id LIMIT 300",
      )
      .all()
    for (const j of orders) {
      j.route = this.jobs.route(j.id)
      j.run = this.jobs.get(j.id, j.route)
      j.done = j.run?.state === 'done'
      j.auto = this.scheduler.decision(j.id)
      if (j.auto && !j.target) {
        j.reason = j.cancelled ? '已撤销' : j.auto.reason
        j.candidate = null
        continue
      }
      const match = vehicles.filter(
        (v) =>
          v.id &&
          v.online &&
          v.status === 'online' &&
          !v.catalog.busy &&
          (!j.target || j.target === v.id) &&
          (!j.model || j.model === v.catalog.model.id),
      )
      const wrongMap =
        j.route && match.some((v) => v.navigation?.online && v.navigation.mapId !== j.route.map)
      const available = match.filter(
        (v) =>
          v.navigation?.online &&
          (!j.route || v.navigation.mapId === j.route.map) &&
          !v.navigation.active &&
          !v.navigation.running &&
          !['mapping', 'starting', 'aligning', 'stopping'].includes(v.navigation.mapping),
      )
      const candidate = available.find((v) => !v.navigation.calibration?.startBlock) || available[0]
      const head = candidate?.navigation.traffic?.next
      const queued = j.route && head && head !== j.id
      const calibration = candidate?.navigation?.calibration
      const waiting = calibration?.locationBlock
        ? '需更换匹配地图'
        : calibration?.startBlock
          ? '仅可规划路径'
          : '待调度'
      j.candidate = j.run?.serial || (queued ? null : candidate?.id) || null
      j.reason = j.cancelled
        ? '已撤销'
        : wrongMap && !j.done
          ? '等待加载工单地图'
          : j.run?.reason ||
            (queued
              ? '排队 · 等待 #' + head
              : !match.length
                ? '等待匹配车机'
                : candidate
                  ? waiting
                  : '等待可用导航通道')
    }
    return {
      boot_id: this.boot,
      seq: ++this.seq,
      observed_at: Date.now(),
      vehicles,
      orders,
      discovery: this.discovery,
      models: [...models].map(([id, name]) => ({ id, name })),
      events: this.db.prepare('SELECT * FROM logs ORDER BY seq DESC LIMIT 100').all(),
    }
  }
  export() {
    return {
      exported_at: new Date().toISOString(),
      snapshot: this.snapshot(),
      orders: this.db
        .prepare('SELECT * FROM orders')
        .all()
        .map((j) => ({
          ...j,
          run: this.jobs.get(j.id),
          route: this.jobs.route(j.id),
          auto: this.scheduler.decision(j.id),
        })),
      journal: this.db.prepare('SELECT * FROM logs').all(),
    }
  }
  write(path, d) {
    check(d && typeof d.request_id === 'string' && /^[\w-]{1,80}$/.test(d.request_id), '缺少请求号')
    if (path === '/board') {
      check(d.boot_id === this.boot, '中控已重启', 409)
      const o = this.connections.get(d.key)
      check(o?.board, '未登记可信主控')
      if (d.disconnect === true) {
        o.board.stop()
        o.board.reason = '已断开主控连接'
      } else {
        check(
          typeof d.password === 'string' && d.password.length > 0 && d.password.length <= 256,
          '请提供本次连接凭据',
        )
        this.connectBoard(o, d.password, d.shared === true)
      }
      this.changed(o)
      return { status: 200, body: { request_id: d.request_id } }
    }
    const payload = JSON.stringify([path, d])
    const prev = this.db.prepare('SELECT * FROM receipts WHERE id=?').get(d.request_id)
    if (prev) {
      check(prev.payload === payload, '重复请求内容不同', 409, 'ID_CONFLICT')
      return JSON.parse(prev.response)
    }
    check(d.boot_id === this.boot, '中控已重启，请刷新', 409, 'BOOT_CONFLICT')
    let after
    const result = { status: 200, body: { request_id: d.request_id } }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (path === '/identify') {
        const o = this.connections.get(d.key)
        check(o, '未找到车端')
        after = () => o.reconnect()
      } else if (path === '/endpoints') {
        check(privateIP(d.host), '请输入工控机内网 IPv4 地址')
        check(this.connections.size < 64 && !this.connections.has(d.host + ':8091'), '地址已存在或超过上限')
        this.db.prepare('INSERT INTO endpoints VALUES (?)').run(d.host)
        this.log('登记', '新增车端 ' + d.host)
        after = () => this.add({ host: d.host, httpPort: 8090, origin: '手动登记' })
      } else if (path === '/endpoints/remove') {
        const o = this.connections.get(d.key)
        check(o?.config.origin === '手动登记', '只能移除手动登记的地址')
        this.db.prepare('DELETE FROM endpoints WHERE host=?').run(o.config.host)
        this.log('登记', '移除监测地址 ' + d.key)
        after = () => {
          this.connections.delete(d.key)
          o.stop()
        }
      } else if (path === '/orders') {
        const { priority, route } = d
        let { src, dst, model = '', target = '' } = d
        let nav, assignments
        if (route !== undefined) {
          check(Array.isArray(route?.points) && route.points.length, '请至少选择一个地图点位')
          nav = [...this.connections.values()].find((o) => o.nav?.serial === target)?.nav
          check(
            nav &&
              nav.trusted() &&
              nav.model === model &&
              nav.currentMap() &&
              !nav.state.loading &&
              nav.map?.id === route.map &&
              nav.state.map_id === route.map,
            '车机或运行地图已变化，请重新选择',
            409,
            'CONFLICT',
          )
          src = route.points[0]?.name
          dst = route.points.at(-1)?.name
          if (route.auto === true) {
            check(route.assignments === undefined, '自动选车不能同时指定车辆')
            for (const point of route.points) {
              check(point && typeof point.name === 'string', '请核对点位名称')
              checkedPoint(nav.map, point)
            }
          } else if (route.assignments !== undefined) {
            check(
              Array.isArray(route.assignments) && route.assignments.length === route.points.length,
              '每个点位都需要指定执行车辆',
            )
            const cars = new Map(
              [...this.connections.values()].filter((o) => o.nav).map((o) => [o.nav.serial, o.nav]),
            )
            assignments = route.assignments.map((a, i) => {
              const car = cars.get(a?.target)
              check(
                car &&
                  car.trusted() &&
                  car.model === a.model &&
                  car.currentMap() &&
                  !car.state.loading &&
                  car.state.map_id === a.map &&
                  car.map?.id === a.map &&
                  comparable(nav.map, car.map) &&
                  Date.now() - car.seen < 700,
                '第 ' + (i + 1) + ' 站的车辆或地图已变化，请核对分配',
                409,
                'CONFLICT',
              )
              const point = route.points[i]
              check(point && typeof point.name === 'string', '请核对点位名称')
              checkedPoint(nav.map, point)
              checkedPoint(car.map, point)
              return {
                target: car.serial,
                model: car.model,
                map: car.map.id,
                mapName: car.map.name || car.currentMap().map_name || car.map.id,
              }
            })
            target = assignments[0].target
            model = assignments[0].model
          }
        }
        check(
          [src, dst].every((x) => typeof x === 'string' && x.trim().length && x.length <= 50) &&
            (nav || src.trim() !== dst.trim()),
          '请填写不同的起点和终点',
        )
        check([1, 2, 3].includes(priority), '优先级无效')
        const snapshot = this.snapshot()
        check(!model || snapshot.models.some((m) => m.id === model), '未知车型')
        check(
          !target ||
            snapshot.vehicles.some(
              (v) =>
                v.id === target &&
                v.online &&
                v.status === 'online' &&
                (!model || model === v.catalog.model.id),
            ),
          '车机暂不可用',
        )
        check(snapshot.orders.filter((j) => !j.cancelled && !j.done).length < 200, '未处理工单已达上限')
        if (route?.auto === true) target = model = ''
        const r = this.db
          .prepare(
            'INSERT INTO orders(src,dst,model,target,priority,created,rev,cancelled) VALUES (?,?,?,?,?,?,1,0)',
          )
          .run(src.trim(), dst.trim(), model, target, priority, Date.now())
        result.body.order_id = r.lastInsertRowid
        if (nav)
          this.jobs.bindRoute(
            r.lastInsertRowid,
            nav.serial,
            route.map,
            nav.map.name || nav.currentMap().map_name,
            route.points,
            assignments,
            route.auto === true,
          )
        if (route?.auto === true) this.scheduler.enqueue(r.lastInsertRowid, nav)
        this.log(
          '工单',
          '登记 #' +
            r.lastInsertRowid +
            ' · ' +
            (nav ? route.points.length + ' 个点位 · ' + (target || '自动选车') + ' · ' : '') +
            src.trim() +
            ' → ' +
            dst.trim(),
        )
      } else if (path === '/orders/retry') {
        check(seqId(d.id) && seqId(d.rev), '无效工单号')
        this.scheduler.retry(d.id, d.rev)
      } else if (path === '/orders/cancel') {
        check(seqId(d.id) && seqId(d.rev), '无效工单号')
        this.jobs.cancel(d.id)
        const r = this.db
          .prepare('UPDATE orders SET cancelled=1,rev=rev+1 WHERE id=? AND rev=? AND cancelled=0')
          .run(d.id, d.rev)
        check(r.changes, '工单状态已变更', 409, 'CONFLICT')
        this.log('工单', '撤销 #' + d.id)
      } else throw new Problem(404, 'NOT_FOUND', '未开放的操作')
      this.db
        .prepare('INSERT INTO receipts VALUES (?,?,?)')
        .run(d.request_id, payload, JSON.stringify(result))
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    after?.()
    this.dirty = true
    return result
  }
  close() {
    this.closed = true
    this.scheduler.close()
    clearInterval(this.refresh)
    this.browser?.stop()
    this.bonjour?.destroy()
    for (const o of this.connections.values()) {
      o.nav?.close()
      o.board?.stop()
      o.stop()
    }
    this.db.close()
  }
}
const seqId = (n) => Number.isSafeInteger(n) && n > 0
