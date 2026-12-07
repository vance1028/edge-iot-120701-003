// 本地站点的只追加账本。无第三方依赖，进程内内存态，可整体导出 JSON 快照。
// 所有记录一旦写入不可变；处置后续信息以新记录追加，绝不改写旧证据。

let counter = 0
const nextId = prefix => `${prefix}-${(++counter).toString(36)}-${Date.now().toString(36)}`

export class Store {
  constructor() {
    this.observations = [] // 归一化后的探头/参考观测
    this.blocks = []       // 原码小块的留存与拉取状态
    this.installs = []     // 换表动作（请求/确认/失败）
    this.pulls = []        // 唤醒窗口内的原码拉取
    this.wakes = []        // 唤醒窗口预算账本
    this.orders = []       // 干预单
    this.plotStates = []   // 小棚受理状态（每单每小棚一条）
    this.sprays = []       // 喷雾台架回执见证
    this.rounds = []       // 预警轮快照（不可变）
    this.audit = []        // 全部写操作审计
    this.plots = new Map() // zone -> [{id, label}]
    this.now = 0
  }

  tick(at) {
    if (Number.isFinite(at) && at > this.now) this.now = at
  }

  log(action, detail) {
    this.audit.push({ id: nextId('log'), at: this.now, action, detail })
  }

  addPlot(zone, label) {
    const list = this.plots.get(zone) ?? []
    const id = list.length === 0 ? `${zone}-1` : `${zone}-${list.length + 1}`
    list.push({ id, label: label ?? id })
    this.plots.set(zone, list)
    return id
  }

  plotsOf(zone) {
    return this.plots.get(zone) ?? []
  }

  appendObservation(record) {
    const id = record.id ?? nextId('obs')
    const stored = { ...record, id }
    this.observations.push(stored)
    this.tick(record.received)
    return stored
  }

  registerBlock(record) {
    const stored = { ...record, id: record.id ?? nextId('blk'), status: record.status ?? 'retained' }
    this.blocks.push(stored)
    return stored
  }

  appendInstall(record) {
    const stored = { ...record, id: record.id ?? nextId('inst'), at: record.at ?? this.now }
    this.installs.push(stored)
    this.tick(stored.at)
    return stored
  }

  updateInstall(id, patch) {
    const target = this.installs.find(item => item.id === id)
    if (target) Object.assign(target, patch)
    return target
  }

  appendWake(record) {
    const stored = { ...record, id: record.id ?? nextId('wake') }
    this.wakes.push(stored)
    return stored
  }

  appendPull(record) {
    const stored = { ...record, id: record.id ?? nextId('pull') }
    this.pulls.push(stored)
    return stored
  }

  upsertOrder(order) {
    const existing = this.orders.find(item => item.id === order.id)
    if (existing) return existing
    this.orders.push({ ...order, state: 'open' })
    return this.orders.at(-1)
  }

  orderState(id) {
    return this.orders.find(item => item.id === id) ??
      this.orders.find(item => String(item.number) === String(id))
  }

  acceptPlot(orderId, plotId, at) {
    const key = `${orderId}|${plotId}`
    let state = this.plotStates.find(item => item.key === key)
    if (!state) {
      state = { key, orderId, plotId, acceptedAt: at, sprayedAt: null, receipt: null, disposition: 'accepted' }
      this.plotStates.push(state)
    }
    return state
  }

  markSprayed(orderId, plotId, receipt) {
    const key = `${orderId}|${plotId}`
    const state = this.plotStates.find(item => item.key === key)
    if (state) Object.assign(state, { sprayedAt: receipt.siteStart, receipt: receipt.receipt, disposition: 'sprayed' })
    return state
  }

  appendSpray(record) {
    const stored = { ...record, id: record.id ?? nextId('spray') }
    this.sprays.push(stored)
    this.tick(stored.received)
    return stored
  }

  appendRound(round) {
    const stored = { ...round, id: round.id ?? nextId('round'), frozenAt: this.now }
    this.rounds.push(stored)
    return stored
  }

  observationsOf(zone, { from, to, roles } = {}) {
    return this.observations.filter(o => {
      if (o.zone !== zone) return false
      if (roles && !roles.includes(o.role)) return false
      if (Number.isFinite(from) && o.siteTime < from) return false
      if (Number.isFinite(to) && o.siteTime > to) return false
      return true
    })
  }

  roundsOf(zone) {
    return this.rounds.filter(r => r.zone === zone)
  }

  snapshot() {
    return {
      now: this.now,
      observations: this.observations,
      blocks: this.blocks,
      installs: this.installs,
      pulls: this.pulls,
      wakes: this.wakes,
      orders: this.orders,
      plotStates: this.plotStates,
      sprays: this.sprays,
      rounds: this.rounds,
      plots: Object.fromEntries(this.plots),
      audit: this.audit,
    }
  }
}
