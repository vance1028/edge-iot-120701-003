import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { startSite } from '../src/server.mjs'

let base
let service
let app

before(async () => {
  const raw = JSON.parse(await readFile('data/scenario.json', 'utf8'))
  const started = await startSite({ site: raw, port: 0 })
  service = started.service
  app = started.app
  base = 'http://127.0.0.1:' + started.port
})

after(async () => {
  await new Promise(resolve => app.close(resolve))
})

const post = async (path, payload) => {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: response.status, body: await response.json() }
}

test('GET / 返回种植员页面', async () => {
  const response = await fetch(base + '/')
  assert.equal(response.status, 200)
  assert.match(await response.text(), /霜冻站点/)
})

test('观测接入与箱号核查接口', async () => {
  const r = await post('/api/ingest', { event: {
    device: 'leaf', boot: 1, sequence: 1, clock: 65532, reference: 8, received: 9,
    values: [1, 1, 2, 999, 31],
  } })
  assert.equal(r.status, 200)
  assert.equal(r.body.record.verdict, 'uncertain')
  const box = await post('/api/box', { device: 'leaf', box: 2 })
  assert.deepEqual([box.body.interval.lo, box.body.interval.hi], [-5, 10])
})

test('唤醒选择接口执行预算互斥', async () => {
  const block = service.registerBlock({ device: 'leaf', block: 50, clock: 30, values: [-2, -1], table: 1 })
  const pull = await post('/api/wake/choose', { action: 'pull', at: 40, blockId: block.id })
  assert.equal(pull.status, 200)
  assert.equal(pull.body.ok, true)
  const install = await post('/api/wake/choose', { action: 'install', at: 40, device: 'leaf', table: 2 })
  assert.equal(install.status, 409)
  assert.equal(install.body.reason, 'insufficient-budget')
})

test('干预单受理、预警轮、喷雾、历史全链路', async () => {
  await post('/api/orders', { id: 'north', at: 12, zone: 'N', number: 81, through: 85 })
  const accept = await post('/api/orders/accept', { orderId: 'north', plotId: 'N-1', at: 30 })
  assert.equal(accept.body.ok, true)
  const round = await post('/api/rounds', { zone: 'N', at: 40, label: '接口轮' })
  assert.equal(round.body.round.zone, 'N')
  const spray = await post('/api/spray', { event: {
    device: 'mist', boot: 1, sequence: 1, clock: 34, reference: 25, received: 26,
    values: [1, 81, 25, 28, 41],
  } })
  assert.equal(spray.body.ok, true)
  const history = await post('/api/plots/history', { plotId: 'N-1' })
  assert.equal(history.status, 200)
  assert.equal(history.body.sprays.length, 1)
  assert.ok(history.body.rounds.length >= 1)
})

test('管理员报告与快照接口', async () => {
  const report = await post('/api/admin', {})
  assert.equal(report.status, 200)
  assert.ok(Array.isArray(report.body.report.manualMeasurement))
  const snapshot = await post('/api/snapshot', {})
  assert.ok(snapshot.body.snapshot.audit.length > 0)
})

test('未知路由与坏请求被拒绝', async () => {
  const r = await fetch(base + '/nope')
  assert.equal(r.status, 404)
  const bad = await post('/api/ingest', { event: { device: 'ghost', values: [] } })
  assert.equal(bad.status, 409)
})
