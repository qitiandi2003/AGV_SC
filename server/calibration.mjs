import { T280 } from './chassis.mjs'

// The board describes the installed rig. A map carries a separate, immutable
// snapshot. Neither a successful floor fit nor a matching file grants motion.
export function t280Calibration(map, rig) {
  if (map?.model_id !== T280 || map.reference !== 'base_footprint' || !map.id) return null
  const floor = map.calibration_source === 'static_floor'
  const mapKind =
    floor && map.calibrated === true
      ? 'invalid'
      : floor
        ? 'static_floor'
        : map.calibrated === true
          ? 'confirmed'
          : map.calibrated === false
            ? 'unconfirmed'
            : 'unknown'
  const board = rig?.kind || 'unknown'
  const match = typeof rig?.matches?.[map.id] === 'boolean' ? rig.matches[map.id] : null
  let locationBlock = ''
  if (board === 'invalid' || mapKind === 'invalid')
    locationBlock = '前雷达标定记录无效或互相矛盾，请核对车端配置。'
  else if (match === false)
    locationBlock = '地图外参与本车配置不一致，请选择匹配的地图，或按当前外参重新导入或建图。'
  let startBlock = locationBlock
  if (!startBlock) {
    if (mapKind === 'static_floor' || board === 'static_floor')
      startBlock = '静态地面标定已完成，自动行驶还需实测水平位置和航向。'
    else if (mapKind === 'unknown') startBlock = '车端未上报该地图的标定结果，暂不能自动行驶。'
    else if (mapKind !== 'confirmed' || board === 'unconfirmed')
      startBlock = '前雷达完整外参尚未核实，暂不能自动行驶。'
  }
  const calibrated = locationBlock || mapKind === 'unknown' ? null : !startBlock
  return { board, mapKind, match, calibrated, locationBlock, startBlock }
}
