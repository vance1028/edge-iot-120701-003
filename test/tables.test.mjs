import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  validTable, decodeBox, quantize, boxContains, classifyInterval,
  classifyRaw, boxProportions, leafBand, intervalOverlaps, MISSING_RAW,
} from '../src/tables.mjs'

const T1 = [-20, -5, 10, 25]
const T2 = [-20, -3, 0, 3, 25]

test('码表边界必须严格递增', () => {
  assert.equal(validTable(T1), true)
  assert.equal(validTable(T2), true)
  assert.equal(validTable([1, 1, 2]), false)
  assert.equal(validTable([]), false)
  assert.equal(validTable([1, 'x']), false)
})

test('箱号解码为半开区间，两端覆盖无穷', () => {
  assert.deepEqual(decodeBox(T1, 0), { lo: -Infinity, hi: -20, valid: true })
  assert.deepEqual(decodeBox(T1, 1), { lo: -20, hi: -5, valid: true })
  assert.deepEqual(decodeBox(T1, 2), { lo: -5, hi: 10, valid: true })
  assert.deepEqual(decodeBox(T1, 4), { lo: 25, hi: Infinity, valid: true })
  assert.equal(decodeBox(T1, 9).valid, false)
})

test('量化与箱包含互逆，边界归右箱（半开）', () => {
  assert.equal(quantize(T1, -20), 1)
  assert.equal(quantize(T1, -5.1), 1)
  assert.equal(quantize(T1, -5), 2)
  assert.equal(quantize(T1, 9.9), 2)
  assert.equal(quantize(T1, 25), 4)
  assert.equal(quantize(T1, -100), 0)
  assert.equal(boxContains(T1, 2, -5), true)
  assert.equal(boxContains(T1, 2, 10), false)
  assert.equal(quantize(T2, 0), 3, '霜点 0 在表2 落入箱3 [0,3)')
  assert.equal(quantize(T2, -0.1), 2)
})

test('区间相对霜点定性', () => {
  assert.equal(classifyInterval(-5, -1, 0), 'frost')
  assert.equal(classifyInterval(1, 5, 0), 'safe')
  assert.equal(classifyInterval(-5, 10, 0), 'uncertain', '表1 箱2 跨霜点')
  assert.equal(classifyInterval(-3, 0, 0), 'frost', '上界等于霜点仍算霜冻（半开，不含0）')
  assert.equal(classifyRaw(-1, 0), 'frost')
  assert.equal(classifyRaw(0, 0), 'frost')
  assert.equal(classifyRaw(1, 0), 'safe')
  assert.equal(classifyRaw(MISSING_RAW, 0), 'missing')
})

test('省流窗口按 表:箱 汇总占比', () => {
  const summary = boxProportions([
    { table: 1, box: 2 }, { table: 1, box: 2 }, { table: 1, box: 3 }, { table: 2, box: 2 },
  ])
  assert.deepEqual(summary.map(s => [s.table, s.box, s.count, s.share]), [
    [1, 2, 2, 0.5], [1, 3, 1, 0.25], [2, 2, 1, 0.25],
  ])
})

test('叶面温差带与相容性', () => {
  const band = leafBand(-6, 2, [-3, 1])
  assert.deepEqual(band, { lo: -9, hi: 3 })
  assert.equal(intervalOverlaps({ lo: -5, hi: 10 }, band), true)
  assert.equal(intervalOverlaps({ lo: 10, hi: 25 }, band), false)
  assert.equal(intervalOverlaps(null, band), false)
})
