// The two deployed gateways have different CAN feedback contracts. Do not
// treat the absence of a T280 flag or a lateral axis as a TRACER zero.
export const T280 = 'wheeltec_4ws'
export const TRACER = 'agilex_tracer_2'
export const knownChassis = (model) => model === T280 || model === TRACER
const recent = (age, limit) => Number.isFinite(age) && age >= 0 && age <= limit
const atRest = (rpm) => Array.isArray(rpm) && rpm.length === 2 && rpm.every((x) => x === 0)
const speed = (value) => Number.isFinite(value) && Math.abs(value) <= 5

export function validFeedback(model, d, s) {
  const n = s?.vehicle,
    f = n?.feedback
  if (
    !d ||
    d.bench !== false ||
    d.healthy !== true ||
    d.radio !== false ||
    (d.faults != null && d.faults !== 0) ||
    !(d.voltage > 0) ||
    n?.available !== true ||
    n.healthy !== true ||
    n.bench !== false ||
    n.radio_veto !== false ||
    !f
  )
    return false
  if (model === T280)
    return (
      d.simulation === false &&
      d.canFeedback === true &&
      d.readOnly === false &&
      d.chargeMode === 0 &&
      d.enFlag === 1 &&
      n.model_id === T280 &&
      n.simulation === false &&
      n.read_only === false &&
      n.can_feedback === true &&
      f.charge_mode === 0 &&
      f.en_flag === 1 &&
      f.mv > 0
    )
  // The native TRACER navigation socket lacks model_id. Require the dedicated
  // tracer.state channel, the registered board and the native feedback fields.
  return (
    model === TRACER &&
    (n.model_id == null || n.model_id === TRACER) &&
    d.simulation !== true &&
    d.readOnly !== true &&
    d.canFeedback !== false &&
    n.simulation !== true &&
    n.read_only !== true &&
    n.can_feedback !== false &&
    Number.isFinite(s.observed_at) &&
    Number.isFinite(n.observed_at) &&
    recent(s.observed_at - n.observed_at, 120) &&
    recent(f.status_age_ms, 450) &&
    recent(d.statusAgeMs, 450) &&
    d.faults === 0 &&
    f.faults === 0 &&
    f.voltage_v > 0 &&
    f.state === 0 &&
    d.chassisState === 0 &&
    [d.vx, d.yaw, f.x, f.w].every(Number.isFinite)
  )
}
export function stationary(model, d, f) {
  if (model === TRACER) return [d.vx, d.yaw, f.x, f.w].every(speed) && atRest(d.rpm) && atRest(f.rpm)
  return model === T280 && [d.vx, d.vy, d.yaw, f.x, f.y, f.w].every((x) => x === 0)
}
