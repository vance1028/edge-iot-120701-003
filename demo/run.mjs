// 全流程演练：用 data/scenario.json 的新增棚区与霜点资料，
// 真实办理历史补交、换表、确认喷雾及下一轮判断。
// 用法：node demo/run.mjs pull | install
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { FrostService } from '../src/service.mjs'
import { decodeBox } from '../src/tables.mjs'

const branch = process.argv[2] === 'install' ? 'install' : 'pull'
const data = JSON.parse(await readFile('data/scenario.json', 'utf8'))
const service = new FrostService(data)
const say = (title, extra = '') => console.log(`\n■ ${title}${extra ? ' — ' + extra : ''}`)

// 1. 历史补交：班次事件按网关到达顺序入账，中继重复件识别
say('历史补交', `${data.events.length} 条班次事件`)
let duplicates = 0
for (const event of data.events) {
  const r = service.ingestEvent(event)
  assert.ok(r.ok)
  if (r.duplicate) duplicates += 1
}
assert.equal(duplicates, 1, 'backhaul 中继件应被识别为重复')
console.log('  中继重复件识别:', duplicates, '条；有效观测不重复入账')

// 2. 登记老探头短暂保留的原始缓存小块（历史缓存 + 本轮新缓存）
say('登记叶面临时原码缓存')
for (const block of [...data.blocks, ...data.flow.northBlocks]) {
  const stored = service.registerBlock(block)
  console.log(`  块 ${stored.block} 场地秒 ${stored.siteTime} 棚 ${stored.zone} 表 ${stored.table} 状态 ${stored.status}`)
}

// 3. 箱号核查：表 1 箱 2 跨霜点；老探头当前确认表
say('箱号温度区间核查')
const oldInterval = decodeBox(data.site.tables[1], 2)
assert.deepEqual([oldInterval.lo, oldInterval.hi], [-5, 10])
console.log('  历史表1 箱2 允许温区 [-5, 10)，跨越霜点 0：单看箱号只能判不确定')
const lookup = service.lookupBox('leaf', 2)
console.log(`  leaf 当前确认表 ${lookup.table} 箱2 温区 [${lookup.interval.lo}, ${lookup.interval.hi})；同棚参考覆盖：`,
  lookup.refCoverage ? `${lookup.refCoverage.zone}（相容 ${lookup.refCoverage.consistent}）` : '无')
const fineLookup = service.lookupBox('bud', 2)
console.log(`  bud 新探头确认表 ${fineLookup.table}，箱2 温区 [${fineLookup.interval.lo}, ${fineLookup.interval.hi})，霜点附近细分`)

// 4. 开放干预单并按小棚受理
say('开放干预单 north，按小棚受理')
service.createOrder(data.orders.find(o => o.id === 'north'))
const accept = service.acceptOrder('north', 'N-1', 30)
assert.ok(accept.ok)
console.log('  小棚 N-1 受理于场地秒 30；未喷地块仍保留独立判断')

// 5. 新一轮 N 区流程事件入账（与历史事件 boot 不同，互不覆盖）
say('N 区本轮观测入账（处置前）')
for (const event of data.flow.north.filter(e => e.received <= 40)) {
  service.ingestEvent(event)
  console.log(`  ${event.device} seq${event.sequence} 到达秒 ${event.received}`)
}

// 6. 处置前预警轮：箱号跨界不确定 + 参考同棚 → watch，且干预单生效给出 spray 建议
say('处置前预警轮 @40')
const before = service.evaluateRound('N', 40, { label: 'N区处置前' })
const preUncertain = before.evidence.filter(e => e.includedInTrigger && e.verdict === 'uncertain')
assert.ok(preUncertain.length >= 1, '省流箱号跨界应给出不确定')
console.log('  触发证据定性分布:', before.evidence.filter(e => e.includedInTrigger).map(e => e.verdict).join(', '))
console.log('  本轮建议:', before.advice.level, '—', before.advice.text)

// 7. 唤醒窗口：预算二选一（92+70 > 108）
say('唤醒窗口预算 @40', '容量 108B / 拉取 92B / 写表 70B')
const plan = service.planWake(40)
assert.equal(plan.choices.pull.feasible, true)
assert.equal(plan.choices.install.feasible, true)
console.log('  单独都可行；92+70=162 > 108，同一唤醒机会无法两案并做')
const newBlock = service.store.blocks.find(b => b.block === 42)

if (branch === 'pull') {
  say('路线甲：趁表未换读旧原码')
  const pulled = service.chooseWake('pull', { at: 40, blockId: newBlock.id })
  assert.ok(pulled.ok)
  console.log('  块42 拉取后实测:', pulled.block.resolution.frostCount, '/', pulled.block.resolution.sampleCount,
    '个十分度达霜点，裁定:', pulled.block.resolution.verdict)
  const blocked = service.chooseWake('install', { at: 40, device: 'leaf', table: 2 })
  assert.equal(blocked.ok, false)
  console.log('  同窗口再申请写表被拒:', blocked.reason, '（预算已耗尽）')
  const resolvedRound = service.evaluateRound('N', 41, { label: 'N区原码确证轮' })
  assert.equal(resolvedRound.verdict, 'frost')
  console.log('  原码确证后轮次裁定:', resolvedRound.verdict, '；新观测仍沿用旧箱，边界已由实测补齐')
} else {
  say('路线乙：给旧盒写新表（等待回包）')
  const installed = service.chooseWake('install', { at: 40, device: 'leaf', table: 2 })
  assert.ok(installed.ok)
  console.log('  换表请求状态:', installed.install.status, '（未收到回包前不生效）')
  const blocked = service.chooseWake('pull', { at: 40, blockId: newBlock.id })
  assert.equal(blocked.ok, false)
  console.log('  同窗口再拉原码被拒:', blocked.reason)
  const pendingRound = service.evaluateRound('N', 41, { label: 'N区换表待确认轮' })
  console.log('  回包未到：下一轮仍以已确认旧箱出建议，待确认表不充当可喷依据；当前表状态',
    JSON.stringify(service.tableState.get('leaf')))
  assert.ok(service.tableState.get('leaf').requested === 2)
  assert.deepEqual(pendingRound.tableBasis, [1], '待确认期间轮次码表依据仍是旧表')
  // 回包前设备若继续按旧表观测，必须标记 table-pending
  const stale = service.ingestEvent({ device: 'leaf', boot: 2, sequence: 5, clock: 30,
    reference: 42, received: 42, values: [1, 1, 2, 999, 45] })
  assert.equal(stale.record.tableStatus, 'table-pending')
  console.log('  回包前旧表观测已标记 table-pending，仍按旧表宽区间解码')
  // 设备实际回报新表号后确认
  const ack = data.flow.north.find(e => e.device === 'leaf' && e.sequence === 4)
  service.ingestEvent(ack)
  assert.equal(service.tableState.get('leaf').confirmed, 2)
  console.log('  设备回包到达后表2确认，之后建议使用更细箱界（箱3=[0,3) 不再跨霜点）')
}

// 8. 喷雾台架见证（另一个台架确认已喷地块）
say('喷雾见证回执绑定')
const mistEvent = data.flow.north.find(e => e.device === 'mist')
const spray = service.confirmSpray(mistEvent)
assert.ok(spray.ok)
const sprayed = service.store.plotStates.find(s => s.plotId === 'N-1')
assert.equal(sprayed.disposition, 'sprayed')
console.log(`  实喷开始场地秒 ${sprayed.sprayedAt}，回执 ${sprayed.receipt}；时间线独立留存`)

// 9. 处置后升温不得替代处置前霜冻证据
say('处置后观测隔离')
const alreadyIn = new Set(service.store.observations
  .filter(o => o.boot === 2).map(o => `${o.device}:${o.sequence}`))
for (const event of data.flow.north.filter(e => e.device === 'leaf' && e.received > 40)) {
  if (!alreadyIn.has(`${event.device}:${event.sequence}`)) service.ingestEvent(event)
}
const after = service.evaluateRound('N', 66, { label: 'N区处置后轮' })
const postItems = after.evidence.filter(e => !e.includedInTrigger)
assert.ok(postItems.some(e => e.flags.includes('post-treatment')))
console.log('  处置后证据:', postItems.length, '条（升温值 2/1）；触发判断仍只取处置前，历史结论未被覆盖')
for (const item of postItems) console.log(`    ${item.device}@${item.siteTime} raw=${item.raw} 标记 ${item.flags.join(',')}`)

// 10. 原码过期：只能以原箱不确定范围留存
say('原码过期冻结')
const fresh = service.registerBlock({ device: 'leaf', block: 99, clock: 100, values: [-2, -1, 0], table: 1 })
const late = service.chooseWake('pull', { at: 999, blockId: fresh.id })
assert.equal(late.ok, false)
assert.equal(late.reason, 'raw-expired')
console.log('  过期拉取返回:', late.reason, '；冻结说明:', late.block.frozenExplanation.note)

// 11. 新增棚区 E：新探头同时给精细值与省流值，霜点实测与喷雾
say('新增棚区 E 的霜点办理')
service.createOrder(data.orders.find(o => o.id === 'east-frost'))
const eastRound = service.evaluateRound('E', 104, { label: 'E区霜点轮' })
console.log('  E区定性:', eastRound.verdict, '| 建议:', eastRound.advice.text)
assert.equal(eastRound.verdict, 'frost')
assert.equal(eastRound.advice.level, 'spray')
const eastSpray = service.confirmSpray(data.events.find(e => e.device === 'mistE'))
assert.ok(eastSpray.ok)
console.log('  mistE 台架见证实喷，回执号', eastSpray.record.receipt)
const eastAfter = service.evaluateRound('E', 110, { label: 'E区处置后轮' })
assert.ok(eastAfter.evidence.some(e => !e.includedInTrigger && e.flags.includes('post-treatment')))
console.log('  处置后观测与处置前证据分段保存')

// 12. 小棚历史查询：设备中途改码/实喷后可回溯触发证据与观察区域
say('小棚证据链查询 N-1')
const history = service.plotHistory('N-1')
assert.ok(history.ok)
for (const round of history.rounds) {
  console.log(`  ${round.label}: ${round.verdict}，分段 [${round.segments.map(s => s.segment).join('、')}]`)
}
console.log('  实喷记录:', history.sprays.length, '条；干预单:',
  history.orders.map(o => `${o.id}(${o.handling.length}受理)`).join(', '))
const acceptedPlots = new Set(history.orders.flatMap(o => o.handling.map(h => h.plotId)))
console.log('  仅观察区域：除已受理的', [...acceptedPlots].join('、'), '外，其余小棚未受理，判断保留可独立评估')

// 13. 管理员报告：分段确证 + 仍需人工量测的地块
say('管理员报告')
const report = service.adminReport()
console.log('  预警轮:', report.rounds.length, '| 唤醒账本:', report.wakeLedger.length, '笔 | 换表:', report.installs.length, '笔')
console.log('  需人工量测项:')
for (const item of report.manualMeasurement) {
  console.log(`    - [${item.kind}] ${item.device}：${item.reason}`)
}
assert.ok(report.manualMeasurement.length >= 1)
console.log('\n✅ 全流程断言通过，分支：' + branch)
