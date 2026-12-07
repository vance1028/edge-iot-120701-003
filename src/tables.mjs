// 量化码表：箱号 -> 温度区间（十分度），半开区间 [lo, hi)
// 边界 e0..e(k-1) 共 k 条，产生 k+1 个箱：
//   箱0: (-Inf, e0)；箱 i: [e(i-1), ei)；箱 k: [e(k-1), +Inf)

export const MISSING_RAW = 999

export function validTable(edges) {
  return Array.isArray(edges) && edges.length >= 1 &&
    edges.every(Number.isFinite) &&
    edges.every((edge, index) => index === 0 || edge > edges[index - 1])
}

export function boxCount(edges) {
  return edges.length + 1
}

export function decodeBox(edges, box) {
  if (!validTable(edges)) throw new Error('码表边界无效')
  if (!Number.isInteger(box) || box < 0 || box > edges.length) {
    return { lo: null, hi: null, valid: false }
  }
  const lo = box === 0 ? -Infinity : edges[box - 1]
  const hi = box === edges.length ? Infinity : edges[box]
  return { lo, hi, valid: true }
}

export function quantize(edges, value) {
  if (!Number.isFinite(value)) return null
  if (value < edges[0]) return 0
  for (let i = 1; i < edges.length; i++) {
    if (value < edges[i]) return i
  }
  return edges.length
}

export function boxContains(edges, box, value) {
  if (!Number.isFinite(value)) return false
  const { lo, hi, valid } = decodeBox(edges, box)
  if (!valid) return false
  return value >= lo && value < hi
}

// 区间相对霜点的定性：整段 <= 阈值为霜冻，整段 > 阈值为安全，跨界为不确定
export function classifyInterval(lo, hi, threshold) {
  if (lo === null) return 'invalid'
  if (hi <= threshold) return 'frost'
  if (lo > threshold) return 'safe'
  return 'uncertain'
}

export function classifyRaw(value, threshold) {
  if (!Number.isFinite(value) || value === MISSING_RAW) return 'missing'
  return value <= threshold ? 'frost' : 'safe'
}

// 省流窗口：按箱号汇总占比
export function boxProportions(observations) {
  const totals = new Map()
  let count = 0
  for (const observation of observations) {
    if (observation.box === null || observation.box === undefined) continue
    const key = `${observation.table}:${observation.box}`
    totals.set(key, (totals.get(key) ?? 0) + 1)
    count += 1
  }
  return [...totals.entries()]
    .map(([key, n]) => {
      const [table, box] = key.split(':').map(Number)
      return { table, box, count: n, share: count === 0 ? 0 : n / count }
    })
    .sort((a, b) => a.table - b.table || a.box - b.box)
}

// 叶面温差带：参考温盒区间叠加场地给定的叶温偏移 [offsetLo, offsetHi]
export function leafBand(refLo, refHi, offsets) {
  if (!Number.isFinite(refLo) || !Number.isFinite(refHi)) return null
  const [offsetLo, offsetHi] = offsets
  return { lo: refLo + offsetLo, hi: refHi + offsetHi }
}

// 箱区间与叶面温差带是否相容（有交集且非空）
export function intervalOverlaps(a, b) {
  if (!a || !b) return false
  return a.lo < b.hi && b.lo < a.hi
}
