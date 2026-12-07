// 台架客户端：按《接线.md》协议与独立进程的设备台架交换。
// 旧端 TCP 换行 JSON，新端 HTTP POST /register。

import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

export async function httpCall(port, request, { signal } = {}) {
  const response = await fetch('http://127.0.0.1:' + port + '/register', {
    method: 'POST',
    body: JSON.stringify(request),
    signal,
  })
  if (response.status !== 200) throw new Error('台架 HTTP 状态 ' + response.status)
  return response.json()
}

export async function tcpCall(port, request, { signal } = {}) {
  const socket = connect(port, '127.0.0.1')
  const lines = createInterface({ input: socket })
  try {
    await once(socket, 'connect', { signal })
    const body = JSON.stringify(request)
    const pending = once(lines, 'line', { signal })
    socket.write(body + '\n')
    const [line] = await pending
    return JSON.parse(line)
  } finally {
    lines.close()
    socket.destroy()
  }
}

export function callBench(device, port, request, options = {}) {
  const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 3000)
  return device.wire === 'http'
    ? httpCall(port, request, { signal })
    : tcpCall(port, request, { signal })
}

// 把一个台架样本登记进站点服务（含可选 samples 小块）
export async function sampleToService(service, device, port, { id = 1, clock, values, samples }) {
  const reply = await callBench(device, port, { id, verb: 'sample', clock, values, samples })
  return { reply, ingested: reply.status === 'ok' ? service.ingestEvent({
    device: device.name, boot: reply.boot, sequence: reply.sequence, clock: reply.clock,
    reference: service.store.now, received: service.store.now, values: reply.values,
  }) : null }
}

// 向可写台架下发 config；只证明寄存器写入，现场实到仍需观测见证
export async function configBench(device, port, { id = 2, clock, values }) {
  return callBench(device, port, { id, verb: 'config', clock, values })
}

export async function readBench(device, port, { id = 3 } = {}) {
  return callBench(device, port, { id, verb: 'read' })
}
