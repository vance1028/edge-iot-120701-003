// 本地站点 HTTP 服务：纯 Node 内置模块，无第三方依赖。
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { FrostService } from './service.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

export function createApp(service) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local')
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(payload))
    }
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        const html = await readFile(join(HERE, '..', 'web', 'index.html'))
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }
      if (req.method !== 'POST') return send(404, { ok: false, error: 'not-found' })
      const body = await readJson(req)
      const route = url.pathname
      const result = dispatch(service, route, body)
      if (result && result.ok === false) return send(409, result)
      return send(200, result ?? { ok: false, error: 'unknown-route' })
    } catch (error) {
      send(400, { ok: false, error: error.message })
    }
  })
}

async function readJson(req) {
  let input = ''
  for await (const chunk of req) {
    input += chunk
    if (input.length > 1_000_000) throw new Error('payload-too-large')
  }
  return input ? JSON.parse(input) : {}
}

function dispatch(service, route, body) {
  switch (route) {
    case '/api/ingest':
      return service.ingestEvent(body.event ?? body)
    case '/api/blocks':
      return { ok: true, block: service.registerBlock(body) }
    case '/api/box':
      return service.lookupBox(body.device, body.box)
    case '/api/window':
      return { ok: true, summary: service.windowSummary(body.zone, body.from, body.to) }
    case '/api/wake/plan':
      return service.planWake(body.at)
    case '/api/wake/choose':
      return service.chooseWake(body.action, body)
    case '/api/install/written':
      return service.noteInstallWritten(body.installId, body.at)
    case '/api/orders':
      return { ok: true, order: service.createOrder(body) }
    case '/api/orders/accept':
      return service.acceptOrder(body.orderId, body.plotId, body.at)
    case '/api/rounds':
      return { ok: true, round: service.evaluateRound(body.zone, body.at, body) }
    case '/api/spray':
      return service.confirmSpray(body.event ?? body)
    case '/api/plots/history':
      return service.plotHistory(body.plotId)
    case '/api/admin':
      return { ok: true, report: service.adminReport() }
    case '/api/snapshot':
      return { ok: true, snapshot: service.snapshot() }
    default:
      return null
  }
}

export async function startSite({ site, port = 7600, host = '127.0.0.1' }) {
  const service = new FrostService(site)
  const app = createApp(service)
  await new Promise(resolve => app.listen(port, host, resolve))
  return { service, app, port: app.address().port }
}

// 直接启动：node src/server.mjs [port] [site.json]
const invoked = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (invoked) {
  const [portArg, sitePath] = process.argv.slice(2)
  const site = JSON.parse(await readFile(sitePath ?? 'data/site.json', 'utf8'))
  const { port } = await startSite({ site, port: Number(portArg ?? 7600) })
  console.log(JSON.stringify({ service: 'frost-site', port, url: `http://127.0.0.1:${port}/` }))
}
