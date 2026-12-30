// Orthographic point-cloud camera. Distances are metres; the scale is CSS pixels per metre.
// Screen X/Y are measured from the centre, with positive Y pointing down.
const clamp = (x, min, max) => Math.min(max, Math.max(min, x))
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export function axes(camera) {
  const c = Math.cos(camera.azimuth),
    s = Math.sin(camera.azimuth)
  const ca = Math.cos(camera.pitch),
    sa = Math.sin(camera.pitch)
  return { right: [c, -s, 0], up: [s * ca, c * ca, sa], front: [-s * sa, -c * sa, ca] }
}
export function project(camera, point) {
  const { right, up } = axes(camera)
  const d = point.map((v, i) => v - camera.target[i])
  return [dot(d, right) * camera.scale, -dot(d, up) * camera.scale]
}
export function orbit(camera, dx, dy, width, height) {
  // Dragging a feature on the near side moves it with the pointer.
  const sensitivity = Math.PI / Math.max(400, Math.min(width, height) * 1.15)
  camera.azimuth += dx * sensitivity
  camera.pitch = clamp(camera.pitch - dy * sensitivity, 0.025, Math.PI / 2)
}
export function pan(camera, dx, dy) {
  const { right, up } = axes(camera)
  for (let i = 0; i < 3; i++) camera.target[i] += (up[i] * dy - right[i] * dx) / camera.scale
}
export function zoomAt(camera, factor, x = 0, y = 0) {
  if (!Number.isFinite(factor) || factor <= 0) return false
  const next = clamp(camera.scale * factor, camera.base / 8, camera.base * 64)
  if (next === camera.scale) return false
  const ratio = next / camera.scale
  camera.scale = next
  pan(camera, (1 - ratio) * x, (1 - ratio) * y)
  return true
}
export function wheelFactor(delta, unit, height) {
  const pixels = delta * (unit === 1 ? 16 : unit === 2 ? height : 1)
  return Math.exp(-clamp(pixels, -200, 200) * 0.002)
}

// Pick a measured point close to the cursor. No coordinates from this viewer
// are sent to navigation. For overlapping layers prefer the near surface.
export function pick(camera, data, x, y, radius = 20) {
  const { right, up, front } = axes(camera)
  const {
    target: [cx, cy, cz],
    scale,
  } = camera
  const { xyz } = data
  let best = radius * radius,
    index = -1,
    depth = -Infinity
  for (let i = 0; i < xyz.length; i += 3) {
    const a = xyz[i] - cx,
      b = xyz[i + 1] - cy,
      c = xyz[i + 2] - cz
    const dx = (a * right[0] + b * right[1]) * scale - x
    if (Math.abs(dx) > radius) continue
    const dy = -(a * up[0] + b * up[1] + c * up[2]) * scale - y
    const dist = dx * dx + dy * dy
    if (dist > best) continue
    const z = front[0] * a + front[1] * b + front[2] * c
    if (dist === best && z <= depth) continue
    best = dist
    depth = z
    index = i
  }
  return index < 0 ? null : Array.from(xyz.subarray(index, index + 3))
}
export function rebaseDepth(camera, point) {
  if (!point) return
  const { front } = axes(camera)
  // Moving only along the optical axis leaves every pixel exactly in place.
  const dz = dot(front, point) - dot(front, camera.target)
  camera.target.forEach((_, i) => (camera.target[i] += dz * front[i]))
}

// Ignore isolated distant returns for "focus" only. Never remove them from
// rendering or from "fit all". Keep every recorded trajectory vertex in view.
export function focusBounds(xyz, points, min, max) {
  if (points < 150) return { min: min.slice(), max: max.slice() }
  const low = [],
    high = []
  const step = Math.ceil(points / 4096)
  for (let axis = 0; axis < 3; axis++) {
    const values = []
    for (let i = 0; i < points; i += step) values.push(xyz[3 * i + axis])
    values.sort((a, b) => a - b)
    const trim = Math.floor(values.length * 0.02)
    low.push(values[trim])
    high.push(values[values.length - 1 - trim])
  }
  for (let i = 3 * points; i < xyz.length; i++) {
    const j = i % 3
    low[j] = Math.min(low[j], xyz[i])
    high[j] = Math.max(high[j], xyz[i])
  }
  return { min: low, max: high }
}
export function fitCamera(data, tilted, width, height, all = false) {
  const { min, max } = all ? data : data.focus
  const target = min.map((v, i) => (v + max[i]) / 2)
  const camera = { azimuth: tilted ? -Math.PI / 6 : 0, pitch: tilted ? Math.PI * 0.29 : 0, target, all }
  const { right, up } = axes(camera)
  const span = max.map((v, i) => Math.max(v - min[i], 0.2))
  const extent = (axis) => Math.max(1, dot(span, axis.map(Math.abs)))
  camera.spanX = extent(right)
  camera.spanY = extent(up)
  camera.base = camera.scale = viewportScale(camera, width, height)
  return camera
}
// The reference scene extent is frozen at fit time. Ratios based on the last
// viewport's width and height are not reversible when aspect ratios change.
function viewportScale(camera, width, height) {
  return Math.min(Math.max(1, width - 64) / camera.spanX, Math.max(1, height - 88) / camera.spanY)
}
export function resizeCamera(camera, width, height) {
  const zoom = camera.scale / camera.base
  camera.base = viewportScale(camera, width, height)
  camera.scale = camera.base * zoom
}
