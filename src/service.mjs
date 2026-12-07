// 霜冻站点核心领域服务：归一化观测、证据分级、码表状态机、
// 唤醒窗口预算、干预单受理、喷雾见证与分段确证查询。

import {
  MISSING_RAW, validTable, decodeBox, quantize, classifyInterval, classifyRaw,
  boxProportions, leafBand, intervalOverlaps,
} from './tables.mjs'
import { localToSite, withinTolerance, relayKey, betweenWrapped, mod16 } from './clock.mjs'
import { Store } from './store.mjs'

const DEFAULT_ROLES = { leaf: 'leafProbe', paired: 'pairedProbe', ref: 'reference', mist: 'mistRig' }
const DEFAULT_ZONE_CODES = { 1: 'N', 2: 'N', 3: 'S' }

// 兼容两种资料形态：扁平的 data/site.json（自带 tables），
// 与嵌套的 data/scenario.json（业务 site 与设备清单分开）
export function normalizeSite(input) {
  if (input.tables && input.wake) return input
  return { ...input.site, zoneCodes: input.zoneCodes, devices: input.devices }
}

export class FrostService {
  constructor(rawSite) {
    const site = normalizeSite(rawSite)
    this.site = site
    this.store = new Store()
    this.tableState = new Map() // device -> { confirmed, requested, requestedAt, confirmedAt }
    this.seen = new Set()
    this.zoneCodes = site.zoneCodes ?? DEFAULT_ZONE_CODES
    for (const zone of Object.keys(site.zones ?? {})) this.store.addPlot(zone, zone + ' 区小棚')
  }

  roleOf(deviceName) {
    return this.site.deviceRoles?.[deviceName] ?? DEFAULT_ROLES[deviceName] ?? 'unknown'
  }

  deviceByName(name) {
    return this.site.devices.find(d => d.name === name)
  }

  zoneOf(zoneCode) {
    if (this.site.zoneCodes) return this.site.zoneCodes[zoneCode]
    // 默认：码 1/2 对应 N/S（按场地 zones 顺序）
    const names = Object.keys(this.site.zones ?? {})
    return names[zoneCode - 1] ?? this.zoneCodes[zoneCode] ?? null
  }

  edgesOf(tableNo) {
    const edges = this.site.tables[String(tableNo)]
    if (!validTable(edges)) throw new Error(`码表 ${tableNo} 未登记或无效`)
    return edges
  }

  // ---------- 观测接入 ----------

  ingestEvent(event) {
    const device = this.deviceByName(event.device)
    if (!device) return { ok: false, reason: 'unknown-device' }
    const role = this.roleOf(event.device)
    const key = relayKey(event)
    const duplicate = this.seen.has(key)
    this.seen.add(key)

    const siteTime = localToSite(device, event.clock)
    const clockOk = withinTolerance(device, event.clock, event.reference)
    const base = {
      device: event.device, role, boot: event.boot, sequence: event.sequence,
      clock: event.clock, siteTime, reference: event.reference, received: event.received,
      relay: Boolean(event.relay), duplicate, clockOk,
    }

    let record
    if (role === 'reference') {
      const [zoneCode, refLo, refHi, issue] = event.values
      record = { ...base, zone: this.zoneOf(zoneCode), zoneCode, kind: 'reference', refLo, refHi, issue }
    } else if (role === 'mistRig') {
      const [zoneCode, adviceNumber, startSec, endSec, receipt] = event.values
      record = {
        ...base, zone: this.zoneOf(zoneCode), zoneCode, kind: 'mist',
        adviceNumber, mistStart: startSec, mistEnd: endSec, receipt,
        siteStart: startSec, siteEnd: endSec,
      }
      this.store.appendSpray({ ...record })
      this._bindSpray(record)
    } else {
      const [zoneCode, tableNo, box, rawMaybe, tail] = event.values
      const zone = this.zoneOf(zoneCode)
      const tableStatus = this._noteTable(event.device, tableNo, event.received)
      const raw = rawMaybe === MISSING_RAW ? null : rawMaybe
      record = {
        ...base, zone, zoneCode, kind: 'probe', table: tableNo, box,
        raw, evidenceKind: raw === null ? 'box' : 'fine',
        readback: role === 'leafProbe' ? tail : null,
        fieldClock: role === 'pairedProbe' ? tail : null,
        tableStatus,
      }
      this._attachEvidence(record)
    }
    this.store.appendObservation(record)
    this.store.log('ingest', { device: event.device, sequence: event.sequence, duplicate })
    return { ok: true, duplicate, record }
  }

  // 码表状态机：换表请求后，只有设备实际回报新表号才算确认；
  // 无待确认请求时设备自行改码，记为中途改码并更新已确认表。
  _noteTable(device, tableNo, at) {
    let state = this.tableState.get(device)
    if (!state) {
      state = { confirmed: tableNo, requested: null, requestedAt: null, confirmedAt: at }
      this.tableState.set(device, state)
      return 'current'
    }
    if (state.requested !== null && tableNo === state.requested) {
      state.confirmed = tableNo
      state.confirmedAt = at
      const pending = this.store.installs
        .filter(i => i.device === device && i.table === tableNo && i.status.startsWith('pending'))
        .at(-1)
      if (pending) this.store.updateInstall(pending.id, { status: 'confirmed', confirmedAt: at })
      state.requested = null
      state.requestedAt = null
      this.store.log('table-confirmed', { device, table: tableNo })
      return 'new-confirmed'
    }
    if (state.requested !== null && tableNo !== state.requested) return 'table-pending'
    if (tableNo !== state.confirmed) {
      state.confirmed = tableNo
      state.confirmedAt = at
      this.store.log('table-changed-midway', { device, table: tableNo })
      return 'changed-midway'
    }
    return 'current'
  }

  _latestRef(zone, at) {
    return this.store.observations
      .filter(o => o.kind === 'reference' && o.zone === zone && !o.duplicate && o.received <= at)
      .sort((a, b) => b.siteTime - a.siteTime)[0] ?? null
  }

  _attachEvidence(observation) {
    const edges = this.edgesOf(observation.table)
    const interval = decodeBox(edges, observation.box)
    const threshold = this.site.thresholdDeciC
    let verdict
    if (observation.raw !== null) {
      verdict = classifyRaw(observation.raw, threshold)
      observation.decoded = { mode: 'fine', value: observation.raw, verdict }
    } else {
      verdict = classifyInterval(interval.lo, interval.hi, threshold)
      observation.decoded = { mode: 'box', box: observation.box, interval, verdict }
    }

    // 同棚参考测点覆盖与叶面温差核对
    const ref = this._latestRef(observation.zone, observation.received)
    observation.refCoverage = null
    if (ref) {
      const offsets = this.site.offsetDeciC?.[observation.zone]
      const band = offsets ? leafBand(ref.refLo, ref.refHi, offsets) : null
      const probeInterval = observation.raw !== null
        ? { lo: observation.raw, hi: observation.raw + 1 }
        : interval
      observation.refCoverage = {
        refId: ref.id, refSiteTime: ref.siteTime, issue: ref.issue, band,
        consistent: band ? intervalOverlaps(probeInterval, band) : null,
      }
    }
    observation.verdict = verdict
  }

  // 原码小块登记（来自 samples 缓存或台架 samples 回包）
  registerBlock(entry) {
    const device = this.deviceByName(entry.device)
    const siteTime = entry.siteTime ?? (device ? localToSite(device, entry.clock) : entry.clock)
    const zone = entry.zone ?? (device ? this.zoneOf(device.idle[0]) : null)
    const block = this.store.registerBlock({
      device: entry.device, zone, block: entry.block, siteTime,
      values: entry.values, table: entry.table ?? this.tableState.get(entry.device)?.confirmed ?? 1,
      resolution: null,
    })
    this.store.log('block-register', { block: block.block, device: block.device })
    return block
  }

  // ---------- 箱号核查 ----------

  // 某个箱号究竟允许怎样的温度区间；是否与参考测点覆盖同一棚区与叶面温差
  lookupBox(deviceName, box) {
    const device = this.deviceByName(deviceName)
    if (!device) return { ok: false, reason: 'unknown-device' }
    const state = this.tableState.get(deviceName)
    const confirmedTable = state?.confirmed ?? device.idle?.[1]
    const edges = this.edgesOf(confirmedTable)
    const interval = decodeBox(edges, box)
    const latest = this.store.observations
      .filter(o => o.device === deviceName && o.kind === 'probe' && !o.duplicate)
      .sort((a, b) => b.received - a.received)[0] ?? null
    const zone = latest?.zone ?? this.zoneOf(device.idle[0])
    const ref = zone ? this._latestRef(zone, this.store.now + 1) : null
    let bandCheck = null
    if (ref) {
      const offsets = this.site.offsetDeciC?.[zone]
      const band = offsets ? leafBand(ref.refLo, ref.refHi, offsets) : null
      bandCheck = band ? {
        zone, band, refSiteTime: ref.siteTime,
        consistent: intervalOverlaps(interval, band),
      } : { zone, band: null, consistent: null }
    }
    return {
      ok: true, device: deviceName, zone, table: confirmedTable, box, interval,
      reportedTable: latest?.table ?? null,
      tablePending: state?.requested !== null,
      refCoverage: ref ? { refId: ref.id, refSiteTime: ref.siteTime, ...bandCheck } : null,
    }
  }

  // ---------- 省流窗口 ----------

  windowSummary(zone, from, to) {
    const observations = this.store.observationsOf(zone, { from, to })
      .filter(o => o.kind === 'probe' && !o.duplicate)
    const boxed = observations.filter(o => o.evidenceKind === 'box')
    const fine = observations.filter(o => o.evidenceKind === 'fine')
    return {
      zone, from, to,
      total: observations.length,
      fineCount: fine.length,
      boxCount: boxed.length,
      proportions: boxProportions(boxed),
      observations,
    }
  }

  // ---------- 唤醒窗口预算 ----------

  _windowAt(at) {
    const windows = this.site.wake.windows ?? [this.site.wake.range]
    return windows.find(([from, to]) => betweenWrapped(mod16(at), mod16(from), mod16(to))) ?? null
  }

  planWake(at) {
    const range = this._windowAt(at)
    if (!range) return { ok: false, reason: 'outside-wake-window', at }
    const { capacityBytes, pullBytes, installBytes, rawExpires } = this.site.wake
    const used = this.store.wakes
      .filter(w => w.windowFrom === range[0] && w.windowTo === range[1])
      .reduce((sum, w) => sum + w.costBytes, 0)
    const remaining = capacityBytes - used
    const pullableBlocks = this.store.blocks
      .filter(b => b.status === 'retained' && at - b.siteTime <= rawExpires)
    const expiringBlocks = this.store.blocks
      .filter(b => b.status === 'retained' && at - b.siteTime > rawExpires)
    for (const block of expiringBlocks) {
      if (block.status === 'retained') block.status = 'expired'
    }
    const pendingInstalls = [...this.tableState.entries()]
      .filter(([, s]) => s.requested !== null)
      .map(([device, s]) => ({ device, table: s.requested }))
    return {
      ok: true, at, window: range, capacityBytes, usedBytes: used, remainingBytes: remaining,
      choices: {
        pull: { feasible: remaining >= pullBytes, costBytes: pullBytes, blocks: pullableBlocks.map(b => b.id) },
        install: { feasible: remaining >= installBytes, costBytes: installBytes, pending: pendingInstalls },
      },
      note: 'pull 与 install 之和超过窗口容量，同一唤醒机会只能二选一',
    }
  }

  // action: 'pull' | 'install'
  chooseWake(action, { at, device, blockId, table } = {}) {
    // 原码过期是数据生命周期事实，即使落在唤醒窗口外也要能冻结留存
    if (action === 'pull') {
      const target = this.store.blocks.find(b => b.id === blockId) ??
        this.store.blocks.find(b => b.device === device && b.status === 'retained')
      if (target && at - target.siteTime > this.site.wake.rawExpires) {
        target.status = 'expired'
        this.store.log('wake-pull-expired', { block: target.block })
        return { ok: false, reason: 'raw-expired', block: this._frozenBlock(target) }
      }
    }
    const plan = this.planWake(at)
    if (!plan.ok) return plan
    const choice = plan.choices[action]
    if (!choice.feasible) return { ok: false, reason: 'insufficient-budget', plan }
    const range = plan.window

    if (action === 'pull') {
      const block = this.store.blocks.find(b => b.id === blockId) ??
        this.store.blocks.find(b => b.device === device && b.status === 'retained')
      if (!block) return { ok: false, reason: 'no-retained-block' }
      if (at - block.siteTime > this.site.wake.rawExpires) {
        block.status = 'expired'
        this.store.appendWake({ windowFrom: range[0], windowTo: range[1], action: 'pull-expired',
          costBytes: 0, at, device: block.device, block: block.block })
        this.store.log('wake-pull-expired', { block: block.block })
        // 过期原码只能以原箱不确定范围留存
        return { ok: false, reason: 'raw-expired', block: this._frozenBlock(block) }
      }
      block.status = 'pulled'
      block.pulledAt = at
      block.resolution = this._resolveBlock(block)
      this._corroborateObservations(block)
      this.store.appendPull({ at, device: block.device, block: block.block, blockId: block.id })
      this.store.appendWake({ windowFrom: range[0], windowTo: range[1], action: 'pull',
        costBytes: this.site.wake.pullBytes, at, device: block.device, block: block.block })
      this.store.log('wake-pull', { block: block.block, verdict: block.resolution.verdict })
      return { ok: true, block, plan: this.planWake(at) }
    }

    // install：写新表请求；未收到设备回包前保持 pending
    if (!device || !table) return { ok: false, reason: 'device-and-table-required' }
    this.edgesOf(table)
    const state = this.tableState.get(device) ?? { confirmed: null, requested: null }
    if (state.confirmed === table && state.requested === null) {
      return { ok: false, reason: 'table-already-confirmed' }
    }
    state.requested = table
    state.requestedAt = at
    this.tableState.set(device, state)
    const install = this.store.appendInstall({ device, table, at, status: 'pending' })
    this.store.appendWake({ windowFrom: range[0], windowTo: range[1], action: 'install',
      costBytes: this.site.wake.installBytes, at, device, table, installId: install.id })
    this.store.log('wake-install-request', { device, table })
    return { ok: true, install, plan: this.planWake(at) }
  }

  _resolveBlock(block) {
    const edges = this.edgesOf(block.table)
    const threshold = this.site.thresholdDeciC
    const values = block.values
    const min = Math.min(...values)
    const frostValues = values.filter(v => v <= threshold)
    const verdict = frostValues.length > 0 ? 'frost' : 'safe'
    return {
      resolvedAt: block.pulledAt,
      mode: 'fine',
      min, max: Math.max(...values),
      frostCount: frostValues.length,
      sampleCount: values.length,
      verdict,
      note: '原码拉取后，原箱号跨界不确定被实测值替代',
      quantized: values.map(v => ({ value: v, box: quantize(edges, v) })),
    }
  }

  // 事后原码确证回链：同设备、同码表、时刻不晚于拉取的省流箱号观测，
  // 获得该原码块的实测裁定（分段确证，不抹掉当时只能按箱号判断的事实）
  _corroborateObservations(block) {
    for (const obs of this.store.observations) {
      if (obs.kind !== 'probe' || obs.device !== block.device || obs.table !== block.table) continue
      if (obs.evidenceKind !== 'box' || obs.siteTime > block.pulledAt) continue
      obs.rawResolution = {
        block: block.block,
        blockId: block.id,
        resolvedAt: block.pulledAt,
        verdict: block.resolution.verdict,
        frostCount: block.resolution.frostCount,
        note: '原箱号不确定由后续拉取的实测原码确证',
      }
    }
  }

  _frozenBlock(block) {
    return {
      ...block,
      frozenExplanation: {
        mode: 'box-only',
        reason: 'raw-expired',
        note: '原码超过保留期，仅能按原箱号不确定范围留存，需人工量测',
        table: block.table,
        retainedSamples: block.values.length,
      },
    }
  }

  // 台架 config 写入后的显式回包（仍不代表现场实到；实到以观测确认）
  noteInstallWritten(installId, at) {
    const install = this.store.installs.find(i => i.id === installId)
    if (!install) return { ok: false, reason: 'unknown-install' }
    this.store.updateInstall(installId, { writtenAt: at, status: install.status === 'pending' ? 'written-pending-observation' : install.status })
    return { ok: true, install }
  }

  // ---------- 干预单与小棚受理 ----------

  createOrder({ id, at, zone, number, through }) {
    const order = this.store.upsertOrder({ id, at, zone, number, through })
    this.store.log('order-create', { id, zone, number })
    return order
  }

  acceptOrder(orderId, plotId, at) {
    const order = this.store.orderState(orderId)
    if (!order) return { ok: false, reason: 'unknown-order' }
    if (at > order.through) return { ok: false, reason: 'order-expired' }
    if (!this.store.plotsOf(order.zone).some(p => p.id === plotId)) {
      return { ok: false, reason: 'unknown-plot' }
    }
    const state = this.store.acceptPlot(order.id, plotId, at)
    this.store.log('order-accept', { orderId: order.id, plotId })
    return { ok: true, state }
  }

  _bindSpray(mist) {
    const order = this.store.orders.find(o => o.number === mist.adviceNumber)
    if (!order) return
    const plot = this.store.plotsOf(order.zone)[0]
    const plotId = plot?.id
    if (plotId) {
      this.store.acceptPlot(order.id, plotId, mist.received)
      this.store.markSprayed(order.id, plotId, {
        siteStart: mist.siteStart, siteEnd: mist.siteEnd,
        receipt: mist.receipt, received: mist.received,
      })
      this.store.log('spray-bound', { orderId: order.id, plotId, receipt: mist.receipt })
    }
  }

  // 来自喷雾台架的实际回执（另一个台架确认已喷地块）
  confirmSpray(event) {
    const result = this.ingestEvent(event)
    if (!result.ok) return result
    return { ok: true, record: result.record }
  }

  // ---------- 预警轮（不可变快照）----------

  evaluateRound(zone, at, { label } = {}) {
    const arrived = this.store.observations
      .filter(o => o.zone === zone && !o.duplicate && o.received <= at)
      .sort((a, b) => a.siteTime - b.siteTime)

    const sprayCutoffs = this.store.sprays
      .filter(s => s.zone === zone)
      .map(s => s.siteStart)
    const cutoff = sprayCutoffs.length ? Math.min(...sprayCutoffs) : null

    const evidence = []
    for (const obs of arrived.filter(o => o.kind === 'probe')) {
      const postTreatment = cutoff !== null && obs.siteTime >= cutoff
      const flags = []
      if (postTreatment) flags.push('post-treatment')
      if (obs.tableStatus === 'table-pending') flags.push('table-pending')
      if (obs.tableStatus === 'new-confirmed') flags.push('new-confirmed')
      if (obs.tableStatus === 'changed-midway') flags.push('changed-midway')
      if (obs.relay) flags.push('relay')
      if (!obs.clockOk) flags.push('clock-out-of-tolerance')
      if (obs.refCoverage && obs.refCoverage.consistent === false) flags.push('offset-mismatch')
      if (!obs.refCoverage) flags.push('no-ref-coverage')
      if (obs.rawResolution) flags.push('raw-corroborated')
      // 有效裁定：优先事后原码实测，其次当时的箱号/精细判断
      const effectiveVerdict = obs.rawResolution?.verdict ?? obs.verdict
      evidence.push({
        observationId: obs.id, device: obs.device, siteTime: obs.siteTime,
        received: obs.received, table: obs.table, box: obs.box, raw: obs.raw,
        mode: obs.decoded.mode, verdict: effectiveVerdict, originalVerdict: obs.verdict,
        interval: obs.decoded.interval ?? null,
        rawResolution: obs.rawResolution ?? null,
        refCoverage: obs.refCoverage, flags,
        includedInTrigger: !postTreatment,
      })
    }

    const refs = arrived.filter(o => o.kind === 'reference').map(o => ({
      observationId: o.id, siteTime: o.siteTime, refLo: o.refLo, refHi: o.refHi, issue: o.issue,
    }))

    // 处置前证据决定本轮触发；处置后升温不得替代处置前霜冻证据
    const trigger = evidence.filter(e => e.includedInTrigger)
    const verdict = this._zoneVerdict(trigger)
    const activeOrder = this.store.orders
      .filter(o => o.zone === zone && o.state === 'open' && at <= o.through)
      .sort((a, b) => a.at - b.at)[0] ?? null

    const advice = this._adviceFor(verdict, activeOrder)
    const round = this.store.appendRound({
      zone, at, label: label ?? `轮次@${at}`, verdict, advice,
      orderId: activeOrder?.id ?? null, adviceNumber: activeOrder?.number ?? null,
      sprayCutoff: cutoff,
      evidence, triggerIds: trigger.map(e => e.observationId),
      references: refs,
      tableBasis: [...new Set(trigger.map(e => e.table))],
      pendingTables: [...new Set(trigger.filter(e => e.flags.includes('table-pending')).map(e => e.table))],
    })
    this.store.log('round-evaluate', { zone, at, verdict, roundId: round.id })
    return round
  }

  _zoneVerdict(trigger) {
    if (trigger.length === 0) return 'no-data'
    if (trigger.some(e => e.verdict === 'frost')) return 'frost'
    if (trigger.some(e => e.verdict === 'uncertain' || e.verdict === 'missing')) return 'uncertain'
    return 'safe'
  }

  _adviceFor(verdict, order) {
    if (order) {
      return { level: 'spray', text: `执行干预单 ${order.id}（建议号 ${order.number}）按小棚受理喷雾`, orderId: order.id }
    }
    if (verdict === 'frost') return { level: 'request-spray', text: '处置前证据已达霜点，申请开放干预单' }
    if (verdict === 'uncertain') return { level: 'watch', text: '箱号跨界或资料不足，仅观察并安排人工量测' }
    if (verdict === 'no-data') return { level: 'manual', text: '该棚区暂无可用观测，需人工量测' }
    return { level: 'none', text: '未见霜冻证据' }
  }

  // ---------- 查询：小棚历史 / 管理员 ----------

  plotHistory(plotId) {
    const entry = [...this.store.plots.entries()].find(([, list]) => list.some(p => p.id === plotId))
    if (!entry) return { ok: false, reason: 'unknown-plot' }
    const [zone, plots] = entry
    const orderStates = this.store.plotStates.filter(s => s.plotId === plotId)
    const orderIds = new Set(orderStates.map(s => s.orderId))
    return {
      ok: true, plot: plots.find(p => p.id === plotId), zone,
      rounds: this.store.roundsOf(zone).map(round => this._roundWithSegments(round, zone)),
      orders: this.store.orders.filter(o => o.zone === zone).map(o => ({
        ...o,
        mine: orderIds.has(o.id),
        handling: this.store.plotStates.filter(s => s.orderId === o.id),
      })),
      sprays: this.store.sprays.filter(s => s.zone === zone),
      blocks: this.store.blocks.filter(b => b.zone === zone).map(b => ({
        id: b.id, device: b.device, block: b.block, table: b.table, status: b.status,
        siteTime: b.siteTime, pulledAt: b.pulledAt ?? null,
        resolution: b.resolution,
        frozenExplanation: b.status === 'expired' ? this._frozenBlock(b).frozenExplanation : null,
      })),
    }
  }

  _roundWithSegments(round, zone) {
    const segments = []
    const pre = round.evidence.filter(e => e.includedInTrigger)
    if (pre.length) {
      segments.push({
        segment: 'pre-treatment',
        verdict: round.verdict,
        basis: round.tableBasis,
        items: pre.map(e => ({
          device: e.device, siteTime: e.siteTime, mode: e.mode, verdict: e.verdict,
          table: e.table, box: e.box, raw: e.raw, flags: e.flags,
        })),
      })
    }
    const post = round.evidence.filter(e => !e.includedInTrigger)
    if (post.length) {
      segments.push({
        segment: 'post-treatment',
        note: '处置后升温只作后续观测，不参与处置前触发判断',
        items: post.map(e => ({
          device: e.device, siteTime: e.siteTime, mode: e.mode, verdict: e.verdict,
          table: e.table, box: e.box, raw: e.raw, flags: e.flags,
        })),
      })
    }
    // 事后原码确证段（限本棚区设备的原码块）
    const resolutions = this.store.blocks
      .filter(b => b.status === 'pulled' && b.resolution && b.zone === zone)
      .map(b => ({ block: b.block, device: b.device, pulledAt: b.pulledAt, resolution: b.resolution }))
    if (resolutions.length) segments.push({ segment: 'later-raw-resolution', resolutions })
    return {
      roundId: round.id, at: round.at, label: round.label, verdict: round.verdict,
      advice: round.advice, sprayCutoff: round.sprayCutoff, segments,
    }
  }

  adminReport() {
    return {
      now: this.store.now,
      tableStates: Object.fromEntries(this.tableState),
      installs: this.store.installs,
      wakeLedger: this.store.wakes,
      rounds: this.store.rounds.map(r => this._roundWithSegments(r, r.zone)),
      orders: this.store.orders.map(o => ({
        ...o,
        handling: this.store.plotStates.filter(s => s.orderId === o.id),
      })),
      sprays: this.store.sprays,
      manualMeasurement: this.manualMeasurementList(),
    }
  }

  manualMeasurementList() {
    const items = []
    for (const block of this.store.blocks) {
      if (block.status === 'expired') {
        items.push({ kind: 'raw-expired', device: block.device, block: block.block,
          reason: '原码过期，仅余原箱号不确定范围' })
      }
    }
    const uncertainSeen = new Set()
    for (const obs of this.store.observations) {
      if (obs.kind !== 'probe' || obs.duplicate) continue
      if (obs.evidenceKind === 'box' && obs.verdict === 'uncertain' && !obs.rawResolution &&
          !this.store.blocks.some(b => b.status === 'pulled' && b.device === obs.device)) {
        const key = `${obs.device}:${obs.table}:${obs.box}`
        if (uncertainSeen.has(key)) continue
        uncertainSeen.add(key)
        items.push({ kind: 'uncertain-box', device: obs.device, observationId: obs.id,
          table: obs.table, box: obs.box, reason: '箱号跨越霜点且原码未拉取确认' })
      }
    }
    // 同棚参考缺口：按设备只保留最近一条仍无覆盖的观测（早期缺口若已被后续 ref 补齐则不再报）
    const latestByDevice = new Map()
    for (const obs of this.store.observations) {
      if (obs.kind !== 'probe' || obs.duplicate) continue
      latestByDevice.set(obs.device, obs)
    }
    for (const obs of latestByDevice.values()) {
      if (!obs.refCoverage) {
        items.push({ kind: 'no-reference', device: obs.device, observationId: obs.id,
          zone: obs.zone, reason: '同棚区无参考测点覆盖，叶面温差无法核对' })
      }
    }
    for (const [device, state] of this.tableState) {
      if (state.requested !== null) {
        items.push({ kind: 'table-pending', device, table: state.requested,
          reason: '换表回包未收到，新一轮仍沿用旧箱，需现场确认' })
      }
    }
    return items
  }

  snapshot() {
    return this.store.snapshot()
  }
}
