import { DurableObject } from 'cloudflare:workers'

import type { Caller, Peer } from '../core/host.ts'
import { json } from '../core/http.ts'
import { Repo as Core } from '../core/repo.ts'
import { readSettings } from '../core/settings.ts'
import type { Env } from './env.ts'
import { r2Bucket } from './r2.ts'

export class Repo extends DurableObject<Env> {
  private readonly core: Core
  private readonly peers = new WeakMap<WebSocket, Peer>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const settings = readSettings((name) => env[name])
    this.core = new Core({
      sql: ctx.storage.sql,
      bucket: r2Bucket(env.OBJECTS),
      settings,
      transaction: (fn) => ctx.storage.transactionSync(fn),
      setAlarm: (at) => void (at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at)),
      wipe: () => ctx.storage.deleteAll(),
      peers: (agent) => ctx.getWebSockets(agent).map((ws) => this.peer(ws)),
    })
  }

  private peer(ws: WebSocket): Peer {
    let p = this.peers.get(ws)
    if (!p) {
      p = { caller: ws.deserializeAttachment() as Caller, send: (d) => ws.send(d), close: (code, reason) => ws.close(code, reason) }
      this.peers.set(ws, p)
    }
    return p
  }

  override async fetch(request: Request): Promise<Response> {
    const caller = JSON.parse(request.headers.get('x-borrow-caller') ?? 'null') as Caller | null
    const name = request.headers.get('x-borrow-repo')
    if (!caller || !name) return json(400, { reason: 'not-routed-by-the-worker' })
    const admitted = this.core.admit(name)
    if (!admitted.ok) return json(admitted.status, { reason: admitted.reason })
    const pair = new WebSocketPair()
    this.ctx.acceptWebSocket(pair[1], [caller.name])
    pair[1].serializeAttachment(caller)
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    await this.core.receive(this.peer(ws), message)
  }

  override async alarm() {
    await this.core.alarm()
  }
}
