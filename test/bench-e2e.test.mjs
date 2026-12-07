import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'
import { FrostService } from '../src/service.mjs'
import { callBench, configBench, readBench, sampleToService } from '../src/devices.mjs'

const inventory = 'data/scenario.json'
const raw = JSON.parse(await readFile(inventory, 'utf8'))
const devices = raw.devices

async function startBench(device) {
  const child = spawn(process.execPath, ['bench/probe.mjs', device.name, '0', inventory],
    { stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const [started] = await once(lines, 'line', { signal: AbortSignal.timeout(3000) })
  const info = JSON.parse(started)
  return { child, lines, ...info, device }
}

async function withBenches(names, fn) {
  const benches = await Promise.all(names.map(name => startBench(devices.find(d => d.name === name))))
  try {
    return await fn(Object.fromEntries(benches.map(b => [b.device.name, b])))
  } finally {
    for (const bench of benches) {
      bench.lines.close()
      if (bench.child.exitCode === null) {
        bench.child.kill()
        await once(bench.child, 'exit')
      }
    }
  }
}

test('真实台架：leaf TCP 采样进入站点并按省流箱号定性', async () => {
  await withBenches(['leaf'], async ({ leaf }) => {
    const service = new FrostService(raw)
    const { ingested } = await sampleToService(service, leaf.device, leaf.port, {
      id: 1, clock: 65532, values: [1, 1, 2, 999, 31],
    })
    assert.equal(ingested.ok, true)
    assert.equal(ingested.record.evidenceKind, 'box')
    assert.equal(ingested.record.verdict, 'uncertain', '表1 箱2 跨霜点')
    const read = await readBench(leaf.device, leaf.port, { id: 2 })
    assert.equal(read.status, 'ok')
    assert.equal(read.clock, 65532)
  })
})

test('真实台架：paired HTTP 同时给精细值与省流值', async () => {
  await withBenches(['paired'], async ({ paired }) => {
    const service = new FrostService(raw)
    const { ingested } = await sampleToService(service, paired.device, paired.port, {
      id: 1, clock: 44, values: [2, 2, 2, -3, 49],
    })
    assert.equal(ingested.record.evidenceKind, 'fine')
    assert.equal(ingested.record.verdict, 'frost')
    assert.equal(ingested.record.box, 2)
  })
})

test('真实台架：config 写入只代表寄存器写入，回包前换表不生效', async () => {
  await withBenches(['leaf'], async ({ leaf }) => {
    const service = new FrostService(raw)
    // 先有一条表1观测建立状态
    await sampleToService(service, leaf.device, leaf.port, { id: 1, clock: 65532, values: [1, 1, 2, 999, 31] })
    const wake = service.chooseWake('install', { at: 40, device: 'leaf', table: 2 })
    assert.ok(wake.ok)
    const config = await configBench(leaf.device, leaf.port, { id: 2, clock: 40, values: [1, 2, 2, 999, 31] })
    assert.equal(config.status, 'ok', '台架寄存器可写')
    service.noteInstallWritten(wake.install.id, 40)
    assert.equal(service.tableState.get('leaf').confirmed, 1, '现场实到前确认表不变')
    // 台架读数仍是写入值，但业务确认要等观测事件
    const read = await readBench(leaf.device, leaf.port, { id: 3 })
    assert.deepEqual(read.values[1], 2)
  })
})

test('真实台架：只读 ref 拒绝 config，观测仍可读取', async () => {
  await withBenches(['ref'], async ({ ref }) => {
    const config = await configBench(ref.device, ref.port, { id: 1, clock: 7, values: [1, -6, 2, 1] })
    assert.equal(config.status, 'read-only')
    const read = await callBench(ref.device, ref.port, { id: 2, verb: 'read' })
    assert.equal(read.status, 'ok')
  })
})

test('真实台架：mist 回执经站点绑定到干预单小棚', async () => {
  await withBenches(['mist'], async ({ mist }) => {
    const service = new FrostService(raw)
    service.createOrder({ id: 'north', at: 12, zone: 'N', number: 81, through: 85 })
    const reply = await callBench(mist.device, mist.port, {
      id: 1, verb: 'sample', clock: 34, values: [1, 81, 25, 28, 41],
    })
    assert.equal(reply.status, 'ok')
    const bound = service.confirmSpray({
      device: 'mist', boot: reply.boot, sequence: reply.sequence, clock: reply.clock,
      reference: 25, received: 26, values: reply.values,
    })
    assert.ok(bound.ok)
    const state = service.store.plotStates.find(s => s.plotId === 'N-1')
    assert.equal(state.disposition, 'sprayed')
    assert.equal(state.receipt, 41)
  })
})

test('真实台架：samples 小块随采样留存并可在唤醒窗口拉取确证', async () => {
  await withBenches(['leaf'], async ({ leaf }) => {
    const service = new FrostService(raw)
    const values = [-3, -3, -4, 0, 1, 2]
    const { ingested } = await sampleToService(service, leaf.device, leaf.port, {
      id: 1, clock: 8, values: [1, 1, 2, 999, 41], samples: values,
    })
    assert.equal(ingested.record.verdict, 'uncertain')
    const block = service.registerBlock({ device: 'leaf', block: 41, clock: 8, values, table: 1 })
    const pulled = service.chooseWake('pull', { at: 40, blockId: block.id })
    assert.ok(pulled.ok)
    assert.equal(pulled.block.resolution.verdict, 'frost')
  })
})
