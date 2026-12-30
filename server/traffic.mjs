// One shared operating area. All navigation sockets, including single point
// requests and LAN operators, go through the same synchronous start gate.
export function peers(nav) {
  return [...nav.center.connections.values()].map((o) => o.nav).filter((n) => n && n !== nav)
}
// Nominal shared raster coordinates for display and additional vetoes only.
// Equal grid bounds never grant concurrent movement.
export function comparable(a, b) {
  return (
    a &&
    b &&
    ['width', 'height', 'resolution', 'origin_x', 'origin_y'].every(
      (k) => Number.isFinite(a[k]) && a[k] === b[k],
    )
  )
}
function pose(n, now) {
  const s = n.state,
    p = s?.localization
  return now - n.seen < 450 && s?.located && p?.valid && [p.x, p.y, p.yaw].every(Number.isFinite)
    ? { x: p.x, y: p.y, yaw: p.yaw }
    : null
}
function radius(m) {
  let r = Number.isFinite(m?.body_radius) ? m.body_radius : 0
  for (const hull of [m?.footprint, m?.padded_footprint]) {
    if (Array.isArray(hull)) for (const p of hull) if (validPair(p)) r = Math.max(r, Math.hypot(p[0], p[1]))
  }
  return r
}
const validPair = (p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])
export function nearby(n, now = Date.now()) {
  return peers(n).map((other) => {
    const s = other.state
    const position = comparable(n.map, other.map) ? pose(other, now) : null
    const path =
      position &&
      (s.running || (s.preview_id && s.preview_id !== other.surveyPreview && s.can_start && !s.planning)) &&
      s.path.every(validPair)
        ? s.path
        : []
    return {
      host: other.o.config.host,
      serial: other.serial,
      position,
      path,
      radius: radius(other.map),
      mapId: comparable(n.map, other.map) && !s?.loading ? other.map.id : null,
    }
  })
}
export function pathBlock(n, now = Date.now()) {
  const others = peers(n)
  if (!others.length) return ''
  const from = pose(n, now),
    path = n.state?.path,
    goal = n.state?.goal
  if (!from || !goal || ![goal.x, goal.y].every(Number.isFinite) || !path?.length || !path.every(validPair))
    return '缺少有效定位、路径或终点，请重新规划'
  const points = n.run ? [...path, [goal.x, goal.y]] : [[from.x, from.y], ...path, [goal.x, goal.y]]
  const own = radius(n.map)
  for (const other of others) {
    const p = pose(other, now),
      r = radius(other.map)
    const name = other.o.config.host || other.serial
    if (!p || !comparable(n.map, other.map) || !own || !r)
      return '无法核对 ' + name + ' 的地图、位置或车体范围'
    if (Math.hypot(p.x - from.x, p.y - from.y) <= own + r)
      return '当前车位与 ' + name + ' 的停车范围重叠，请现场核实'
    for (let i = 1; i < points.length; i++) {
      const [x, y] = points[i - 1],
        dx = points[i][0] - x,
        dy = points[i][1] - y
      const t = Math.max(0, Math.min(1, ((p.x - x) * dx + (p.y - y) * dy) / (dx * dx + dy * dy || 1)))
      const distance = Math.hypot(x + t * dx - p.x, y + t * dy - p.y)
      if (!Number.isFinite(distance) || distance <= own + r)
        return '路线经过 ' + name + ' 的停车范围，请调整路线或停车位置'
    }
  }
  return ''
}

export function parked(n, now = Date.now()) {
  const s = n.state,
    d = n.o.detail,
    v = s?.vehicle
  return !!(
    !n.run &&
    s &&
    n.ws?.readyState === 1 &&
    now - n.seen < 450 &&
    s.running === false &&
    s.owns_navigation === false &&
    n.o.cat?.busy === false &&
    d?.owner === 0 &&
    d.armed === false &&
    d.driveReady === false &&
    v?.owner === 0 &&
    v.armed === false &&
    v.drive_ready === false &&
    v.auto_owner === false &&
    n.stopped()
  )
}

export function areaBlock(nav, now = Date.now()) {
  for (const other of peers(nav)) {
    const name = other.o.config.host || other.serial
    if (other.run || other.state?.running) return name + ' 正在通行，等待到站停稳'
    if (!parked(other, now)) return name + ' 离线、控制未释放或未确认停稳'
    if (!other.restSince || now - other.restSince < 600) return '等待 ' + name + ' 连续停稳'
  }
  if (nav.run) return pathBlock(nav, now)
  return ''
}

// Compare only acknowledged, currently executable previews. An unplanned,
// cancelled or expired order must not occupy the area indefinitely.
export function ticket(n, now = Date.now()) {
  const p = n.plan
  if (
    n.run ||
    p?.survey ||
    !p?.ack ||
    !p.preview ||
    p.preview !== n.state?.preview_id ||
    now - p.at >= 60000 ||
    n.pending ||
    n.mapping.busy ||
    n.localBlock() ||
    n.controllerSession() !== p.controller ||
    pathBlock(n, now)
  )
    return null
  const order = p.order && n.jobs.rank(p.order.id, p.order.rev)
  if (p.order && !order) return null
  if (order && n.jobs.route(p.order.id) && n.jobs.firstRoute(n.serial, n.state.map_id) !== p.order.id)
    return null
  return { id: p.order?.id || null, priority: order?.priority || 0, at: p.at, serial: n.serial }
}
function compare(a, b) {
  return (
    b.priority - a.priority || (a.id || 0) - (b.id || 0) || a.at - b.at || a.serial.localeCompare(b.serial)
  )
}
export function trafficBlock(n, now = Date.now()) {
  const area = areaBlock(n, now)
  if (area) return area
  const p = n.plan
  if (!p?.preview) return ''
  if (now - p.at >= 60000) return '路径预览已过期，请重新规划'
  if (p.order && n.jobs.route(p.order.id)) {
    const head = n.jobs.firstRoute(n.serial, n.state.map_id)
    if (head && head !== p.order.id) return '请先执行本车点位工单 #' + head
  }
  if (!peers(n).length) return ''
  if (peers(n).some((other) => other.plan?.order && !other.plan.preview && now - other.plan.at < 2500))
    return '等待其他车辆的工单路径规划结果'
  const occupied = pathBlock(n, now)
  if (occupied) return occupied
  if (p.order) {
    if (!n.jobs.rank(p.order.id, p.order.rev)) return '工单已变更，请重新选择'
  }
  const mine = ticket(n, now)
  if (!mine) return '等待有效的通行申请，请核对当前预览'
  const first = [
    mine,
    ...peers(n)
      .map((other) => ticket(other, now))
      .filter(Boolean),
  ].sort(compare)[0]
  return first === mine
    ? ''
    : '等待' + (first.id ? '工单 #' + first.id : '车机 ' + first.serial) + ' 优先通行'
}
