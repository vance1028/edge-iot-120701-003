import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { FrostService } from '../src/service.mjs'

async function scenario() {
  const data = JSON.parse(await readFile('data/scenario.json', 'utf8'))
  const service = new FrostService(data)
  return { service, data }
}

const probe = (device, boot, sequence, clock, values, extra = {}) => ({
  reference: extra.reference ?? clock, received: extra.received ?? clock,
  device, boot, sequence, clock, values, ...(extra.relay ? { relay: extra.relay } : {}),
})

test('中继重复件识别且不重复入账', async () => {
  const { service, data } = await scenario()
  let dup = 0
  for (const event of data.events) {
    if (service.ingestEvent(event).duplicate) dup += 1
  }
  assert.equal(dup, 1)
  const paired = service.store.observations.filter(o => o.device === 'paired')
  assert.equal(paired.length, 3, '重复的中继件仍留痕但不产生新观测')
  assert.equal(paired.filter(p => p.duplicate).length, 1)
})

test('盒断线沿用旧表：换表请求未确认前观测仍按旧表解码并标记 table-pending', async () => {
  const { service } = await scenario()
  service.ingestEvent(probe('leaf', 1, 1, 65532, [1, 1, 2, 999, 31]))
  const install = service.chooseWake('install', { at: 40, device: 'leaf', table: 2 })
  assert.ok(install.ok)
  // 设备仍回报旧表号
  const stale = service.ingestEvent(probe('leaf', 1, 2, 20, [1, 1, 2, 999, 32]))
  assert.equal(stale.record.tableStatus, 'table-pending')
  assert.equal(stale.record.table, 1)
  assert.equal(service.tableState.get('leaf').confirmed, 1, '确认表仍是旧表')
  assert.equal(stale.record.decoded.interval.hi, 10, '旧表宽区间未被新表替换')
})

test('换表回包到达后才确认，待确认表不得充当可喷依据', async () => {
  const { service } = await scenario()
  service.ingestEvent(probe('leaf', 1, 1, 65532, [1, 1, 2, 999, 31], { reference: 8, received: 9 }))
  service.chooseWake('install', { at: 40, device: 'leaf', table: 2 })
  const roundPending = service.evaluateRound('N', 41)
  assert.deepEqual(roundPending.tableBasis, [1], '待确认期间轮次只基于旧表')
  // 设备回报新表号
  const ack = service.ingestEvent(probe('leaf', 1, 3, 55, [1, 2, 3, -2, 34]))
  assert.equal(ack.record.tableStatus, 'new-confirmed')
  assert.equal(service.tableState.get('leaf').confirmed, 2)
  const install = service.store.installs.at(-1)
  assert.equal(install.status, 'confirmed')
})

test('唤醒窗口二选一：拉原码与写新表预算互斥', async () => {
  const { service } = await scenario()
  const block = service.registerBlock({ device: 'leaf', block: 7, clock: 30, values: [-2, -1, 0], table: 1 })
  const first = service.chooseWake('pull', { at: 40, blockId: block.id })
  assert.ok(first.ok)
  const second = service.chooseWake('install', { at: 40, device: 'leaf', table: 2 })
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'insufficient-budget')
  // 另一窗口可再办
  const nextWindow = service.chooseWake('install', { at: 95, device: 'leaf', table: 2 })
  assert.ok(nextWindow.ok)
})

test('拉取原码把跨界箱号不确定替换为实测裁定，并回链确证观测', async () => {
  const { service } = await scenario()
  service.ingestEvent(probe('leaf', 1, 1, 8, [1, 1, 2, 999, 31]))
  const block = service.registerBlock({ device: 'leaf', block: 31, clock: 8,
    values: [-3, -3, -4, 0, 1, 2], table: 1 })
  assert.equal(service.store.observations.at(-1).verdict, 'uncertain')
  const pulled = service.chooseWake('pull', { at: 40, blockId: block.id })
  assert.ok(pulled.ok)
  assert.equal(pulled.block.resolution.verdict, 'frost')
  const round = service.evaluateRound('N', 41)
  const item = round.evidence.find(e => e.device === 'leaf')
  assert.equal(item.verdict, 'frost', '有效裁定采用原码实测')
  assert.equal(item.originalVerdict, 'uncertain', '当时箱号不确定的事实保留')
  assert.ok(item.flags.includes('raw-corroborated'))
})

test('原码过期只能以原箱不确定范围留存', async () => {
  const { service } = await scenario()
  const block = service.registerBlock({ device: 'leaf', block: 8, clock: 100, values: [-2, 0], table: 1 })
  const late = service.chooseWake('pull', { at: 999, blockId: block.id })
  assert.equal(late.ok, false)
  assert.equal(late.reason, 'raw-expired')
  assert.equal(late.block.frozenExplanation.mode, 'box-only')
  assert.equal(block.status, 'expired')
  assert.ok(service.adminReport().manualMeasurement.some(i => i.kind === 'raw-expired'))
})

test('处置后升温不得替代处置前霜冻证据', async () => {
  const { service } = await scenario()
  service.ingestEvent({ device: 'ref', boot: 1, sequence: 1, clock: 7, reference: 5, received: 6, values: [1, -6, -1, 1] })
  service.ingestEvent(probe('leaf', 1, 1, 65532, [1, 1, 2, -2, 31], { reference: 8, received: 9 }))
  service.createOrder({ id: 'north', at: 12, zone: 'N', number: 81, through: 85 })
  const before = service.evaluateRound('N', 20, { label: '处置前' })
  assert.equal(before.verdict, 'frost')
  // 喷雾发生在场地秒 25
  service.confirmSpray({ device: 'mist', boot: 1, sequence: 1, clock: 34, reference: 25, received: 26,
    values: [1, 81, 25, 28, 41] })
  // 处置后升温读数
  service.ingestEvent(probe('leaf', 1, 2, 40, [1, 1, 3, 5, 32], { reference: 32, received: 33 }))
  const after = service.evaluateRound('N', 40, { label: '处置后' })
  assert.equal(after.verdict, 'frost', '霜冻结论不被升温覆盖')
  const post = after.evidence.find(e => !e.includedInTrigger)
  assert.ok(post.flags.includes('post-treatment'))
  assert.equal(after.sprayCutoff, 25)
})

test('开放干预单按小棚受理，未喷地块保留判断；逾期不可受理', async () => {
  const { service } = await scenario()
  service.createOrder({ id: 'north', at: 12, zone: 'N', number: 81, through: 85 })
  assert.equal(service.acceptOrder('north', 'N-1', 30).ok, true)
  assert.equal(service.acceptOrder('north', 'N-1', 99).ok, false, '超过 through 不可受理')
  assert.equal(service.acceptOrder('north', 'ZZ-9', 30).ok, false, '未知小棚拒绝')
  const state = service.store.plotStates.find(s => s.plotId === 'N-1')
  assert.equal(state.disposition, 'accepted')
})

test('喷雾台架回执绑定实喷时间与地块，观察区域不被改写', async () => {
  const { service } = await scenario()
  service.createOrder({ id: 'north', at: 12, zone: 'N', number: 81, through: 85 })
  service.acceptOrder('north', 'N-1', 20)
  const r = service.confirmSpray({ device: 'mist', boot: 1, sequence: 1, clock: 34, reference: 25, received: 26,
    values: [1, 81, 25, 28, 41] })
  assert.ok(r.ok)
  const state = service.store.plotStates.find(s => s.plotId === 'N-1')
  assert.equal(state.disposition, 'sprayed')
  assert.equal(state.sprayedAt, 25)
  assert.equal(state.receipt, 41)
  const history = service.plotHistory('N-1')
  assert.equal(history.sprays.length, 1)
})

test('新棚区霜点：新探头精细值直接确证并出 spray 建议', async () => {
  const { service, data } = await scenario()
  for (const event of data.events.filter(e => ['refE', 'bud', 'mistE'].includes(e.device))) {
    service.ingestEvent(event)
  }
  service.createOrder({ id: 'east-frost', at: 91, zone: 'E', number: 84, through: 130 })
  const round = service.evaluateRound('E', 104)
  assert.equal(round.verdict, 'frost')
  assert.equal(round.advice.level, 'spray')
  const budItems = round.evidence.filter(e => e.device === 'bud')
  assert.ok(budItems.every(e => e.mode === 'fine'), '新探头同时提供精细值')
  assert.ok(round.references.length >= 1, '同棚参考测点随轮附呈')
})

test('箱号核查返回温区、同棚参考覆盖与叶面温差相容性', async () => {
  const { service, data } = await scenario()
  for (const event of data.events.filter(e => ['ref', 'leaf'].includes(e.device))) {
    service.ingestEvent(event)
  }
  const lookup = service.lookupBox('leaf', 2)
  assert.ok(lookup.ok)
  assert.ok(Number.isFinite(lookup.interval.lo))
  assert.equal(lookup.refCoverage.zone, 'N')
  assert.equal(typeof lookup.refCoverage.consistent, 'boolean')
})

test('省流窗口给出每箱占比', async () => {
  const { service, data } = await scenario()
  for (const event of data.events) service.ingestEvent(event)
  const summary = service.windowSummary('N', 0, 60)
  assert.ok(summary.proportions.length >= 1)
  assert.ok(Math.abs(summary.proportions.reduce((s, p) => s + p.share, 0) - 1) < 1e-9)
})

test('管理员报告含分段确证与人工量测清单', async () => {
  const { service, data } = await scenario()
  for (const event of data.events) service.ingestEvent(event)
  service.registerBlock({ device: 'leaf', block: 9, clock: 100, values: [-1], table: 1 })
  service.evaluateRound('N', 60)
  const report = service.adminReport()
  assert.ok(Array.isArray(report.rounds) && report.rounds.length >= 1)
  assert.ok(report.rounds[0].segments.some(s => s.segment === 'pre-treatment'))
  assert.ok(report.manualMeasurement.some(i => i.kind === 'raw-expired' || i.kind === 'uncertain-box'))
  assert.ok(Array.isArray(report.wakeLedger))
})

test('所有写操作进入只追加审计，快照可整体导出', async () => {
  const { service } = await scenario()
  service.ingestEvent(probe('leaf', 1, 1, 65532, [1, 1, 2, 999, 31]))
  service.evaluateRound('N', 10)
  const snapshot = service.snapshot()
  assert.ok(snapshot.audit.length >= 2)
  assert.ok(snapshot.observations.length >= 1)
  const before = snapshot.rounds.length
  service.evaluateRound('N', 11)
  assert.equal(service.snapshot().rounds.length, before + 1, '旧轮次不被改写，只追加新轮')
})
