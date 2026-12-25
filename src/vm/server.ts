import type { Server, ServerWebSocket } from 'bun'
import type { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import type { Caller, Peer } from '../core/host.ts'
import { json, route } from '../core/http.ts'
import type { Config } from './config.ts'
import { fsBucket } from './fs-bucket.ts'
import { Registry, type Log, type Repository } from './registry.ts'
import { lockDataDir } from './sqlite.ts'
import { TokenSource } from './tokens.ts'

interface Socket {
  caller: Caller
  repository: Repository
  peer?: Peer
}

export interface Running {
  url: string
  stop(): Promise<void>
}

const SHUTDOWN_GRACE_MS = 5000
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

export async function serve(config: Config, log: Log): Promise<Running> {
  mkdirSync(config.data, { recursive: true, mode: 0o700 })
  const lock: Database = lockDataDir(join(config.data, 'lock.sqlite'))
  let registry: Registry | undefined
  let server: Server<Socket> | undefined
  try {
    const tokens =
      'inline' in config.tokens
        ? TokenSource.inline(config.tokens.inline)
        : await TokenSource.file(config.tokens.file, (e) =>
            e.ok ? log('info', 'tokens-reloaded', { count: e.count }) : log('error', 'tokens-reload-failed', { error: e.error, keeping: 'previous tokens' }),
          )
    const bucket = fsBucket(join(config.data, 'objects'))
    registry = new Registry(config.data, bucket, config.settings, log)
    const resumed = await registry.resume()
    const reg = registry

    server = Bun.serve<Socket>({
      hostname: config.host,
      port: config.port,
      maxRequestBodySize: config.maxObjectBytes,
      ...(config.tls ? { tls: { cert: Bun.file(config.tls.cert), key: Bun.file(config.tls.key) } } : {}),
      async fetch(request, srv) {
        const routed = await route(request, await tokens.current(), bucket)
        if ('response' in routed) return routed.response
        const repository = reg.get(routed.repository)
        if (srv.upgrade(request, { data: { caller: routed.caller, repository } })) return undefined
        return json(400, { reason: 'websocket-upgrade-failed' })
      },
      websocket: {
        idleTimeout: 960,
        sendPings: true,
        open(ws: ServerWebSocket<Socket>) {
          const peer: Peer = { caller: ws.data.caller, send: (d) => void ws.send(d), close: (code, reason) => ws.close(code, reason) }
          ws.data.peer = peer
          ws.data.repository.peers.add(peer)
        },
        async message(ws: ServerWebSocket<Socket>, message) {
          const { repository, peer } = ws.data
          try {
            await repository.core.receive(peer!, typeof message === 'string' ? message : new Uint8Array(message))
          } catch (e) {
            log('error', 'message-failed', { repository: repository.name, error: String((e as Error)?.stack ?? e) })
            ws.close(1011, 'internal-error')
          }
        },
        close(ws: ServerWebSocket<Socket>) {
          if (ws.data.peer) ws.data.repository.peers.delete(ws.data.peer)
        },
      },
      error(e) {
        log('error', 'request-failed', { error: String(e?.stack ?? e) })
        return json(500, { reason: 'internal-error' })
      },
    })

    const url = `${config.tls ? 'https' : 'http'}://${config.host.includes(':') ? `[${config.host}]` : config.host}:${server.port}`
    if (!config.tls && !LOOPBACK.has(config.host))
      log('warn', 'plain-http-on-network', { host: config.host, advice: 'tokens travel in clear text; put TLS in front or set BORROW_TLS_CERT and BORROW_TLS_KEY' })
    log('info', 'listening', { url, data: config.data, repositories: resumed })

    let stopping: Promise<void> | undefined
    const srv = server
    return {
      url,
      stop: () =>
        (stopping ??= (async () => {
          const drained = srv.stop(false)
          for (const r of reg.all()) await r.core.idle()
          for (const r of reg.all()) for (const p of r.peers) p.close(1001, 'server-shutting-down')
          await Promise.race([drained, new Promise((r) => setTimeout(r, SHUTDOWN_GRACE_MS))])
          await srv.stop(true)
          await reg.close()
          lock.close()
          log('info', 'stopped')
        })()),
    }
  } catch (e) {
    await server?.stop(true)
    await registry?.close()
    lock.close()
    throw e
  }
}
