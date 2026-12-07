import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mod16, localToSite, withinTolerance, relayKey, betweenWrapped } from '../src/clock.mjs'

const leaf = { name: 'leaf', offset: 65524, maxErrorSeconds: 1 }
const paired = { name: 'paired', offset: 65531, maxErrorSeconds: 2 }
const mist = { name: 'mist', offset: 9, maxErrorSeconds: 1 }
const bud = { name: 'bud', offset: 70, maxErrorSeconds: 2 }

test('16 位回绕取模', () => {
  assert.equal(mod16(0), 0)
  assert.equal(mod16(65536), 0)
  assert.equal(mod16(-1), 65535)
})

test('本机时钟归一化到场地秒，跨回绕正确', () => {
  assert.equal(localToSite(leaf, 65532), 8)
  assert.equal(localToSite(leaf, 8), 20, '回绕后同一本机秒进入下一周期（8+65536-65524）')
  assert.equal(localToSite(paired, 9), 14)
  assert.equal(localToSite(mist, 37), 28)
  assert.equal(localToSite(bud, 164), 94)
})

test('时钟误差按设备 maxErrorSeconds 校验', () => {
  assert.equal(withinTolerance(leaf, 65532, 8), true)
  assert.equal(withinTolerance(leaf, 65532, 10), false)
  assert.equal(withinTolerance(paired, 9, 15), true, '误差 1 在允许 2 内')
  assert.equal(withinTolerance(paired, 9, 17), false)
})

test('中继重复键只在同源同值时相等', () => {
  const a = { device: 'paired', boot: 1, sequence: 1, clock: 9, values: [2, 1, 3, 4, 14] }
  const b = { ...a, relay: 'backhaul' }
  const c = { ...a, sequence: 2 }
  assert.equal(relayKey(a), relayKey(b))
  assert.notEqual(relayKey(a), relayKey(c))
})

test('回绕安全的窗口包含', () => {
  assert.equal(betweenWrapped(40, 35, 53), true)
  assert.equal(betweenWrapped(30, 35, 53), false)
  assert.equal(betweenWrapped(65530, 65520, 20), true, '跨零窗口内')
  assert.equal(betweenWrapped(30, 65520, 20), false, '跨零窗口外')
})
