// 设备本机时钟（16 位秒，可回绕）-> 班次场地秒
// 场地秒 = mod16(clock - offset)；offset/误差由场地表提供

export const MOD = 65536

export function mod16(value) {
  return ((value % MOD) + MOD) % MOD
}

export function localToSite(device, clock) {
  return mod16(clock - device.offset)
}

function modDiff(a, b) {
  // 带符号的最短回绕差
  let diff = mod16(a - b)
  if (diff > MOD / 2) diff -= MOD
  return diff
}

// 用班次参考时间校验设备时钟是否在允许误差内
export function withinTolerance(device, clock, reference) {
  const site = localToSite(device, clock)
  return Math.abs(modDiff(site, reference)) <= device.maxErrorSeconds
}

// 同设备 (boot, sequence) 排序：boot 优先，其次序号（序号可回绕，按到达先后兜底）
export function sameSource(a, b) {
  return a.device === b.device && a.boot === b.boot && a.sequence === b.sequence
}

export function relayKey(event) {
  return [event.device, event.boot, event.sequence, event.clock, JSON.stringify(event.values)].join('|')
}

// 回绕安全的区间包含判断（场地秒均落在一个 16 位周期内）
export function betweenWrapped(value, from, to) {
  if (from <= to) return value >= from && value <= to
  return value >= from || value <= to
}
