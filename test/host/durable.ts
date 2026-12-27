// A repository's Durable Object in the tests' host. What it does is the server's (see host.ts). It hands the module the repository's SQLite database and its connections, runs
// one message at a time, and carries out what the module asks for once a message has committed.
import { DurableObject } from 'cloudflare:workers'

import { deleteObjects, drive, envBytes, once, respond, utf8, type Effect, type Env, type Io } from './host.ts'

// A tag no agent name can be, since names come from a header and NUL cannot be in one.
const roleTag = (role: string) => `\u0000role:${role}`

export class Repo extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly io: Io

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.io = { bucket: env.OBJECTS, sql: ctx.storage.sql, transaction: (fn) => ctx.storage.transactionSync(fn) }
    // Opening runs the schema's migrations, all or none.
    ctx.storage.transactionSync(() => once(ctx.storage.sql, (e) => e.bw_init()))
  }

  // One message at a time, in the order they arrive.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  private async apply(effects: Effect[], from?: WebSocket) {
    for (const { what } of effects) {
      if (what.t === 'send') {
        const data = String(what.data)
        const to = what.to === 'self' ? (from ? [from] : []) : what.to === 'role' ? this.ctx.getWebSockets(roleTag(String(what.role))) : this.ctx.getWebSockets(String(what.agent))
        for (const ws of to) {
          try {
            ws.send(data)
          } catch {}
        }
      } else if (what.t === 'destroyed') {
        for (const ws of this.ctx.getWebSockets()) {
          try {
            ws.send(String(what.data))
            if (ws !== from) ws.close(1000, 'destroyed')
          } catch {}
        }
      } else if (what.t === 'alarm') {
        void (what.at === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(Number(what.at)))
      } else if (what.t === 'delete') {
        await deleteObjects(this.env.OBJECTS, what.keys as string[])
      } else if (what.t === 'log') {
        console.error(String(what.line))
      }
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const caller = utf8(request.headers.get('x-borrow-caller') ?? '')
    const name = utf8(request.headers.get('x-borrow-repo') ?? '')
    const effects = await this.serial(() => drive(this.io, [caller, name], (e, [c, n]) => e.bw_admit(c!.ptr, c!.len, n!.ptr, n!.len)))
    const accepted = effects.find((x) => x.what.t === 'accept')
    if (!accepted) return respond(effects.find((x) => x.what.t === 'respond')!)
    const who = accepted.what.caller as { name: string; role: string }
    const pair = new WebSocketPair()
    // Kept by agent, and by role for notices to every checker.
    this.ctx.acceptWebSocket(pair[1], [who.name, roleTag(who.role)])
    pair[1].serializeAttachment(who)
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const caller = utf8(JSON.stringify(ws.deserializeAttachment()))
    const isText = typeof message === 'string' ? 1 : 0
    const data = typeof message === 'string' ? utf8(message) : new Uint8Array(message)
    await this.serial(async () => {
      let effects
      try {
        effects = await drive(this.io, [envBytes(this.env), caller, data], (e, [v, c, m]) => e.bw_message(v!.ptr, v!.len, c!.ptr, c!.len, m!.ptr, m!.len, isText))
      } catch (e) {
        // Nothing committed. Answer the request, so that its sender does not wait for ever.
        console.error(e)
        let req: unknown = null
        try {
          req = typeof message === 'string' ? (JSON.parse(message) as { req?: unknown }).req ?? null : null
        } catch {}
        try {
          ws.send(JSON.stringify({ type: 'reply', req, status: 500, body: { reason: 'broken', error: String(e instanceof Error ? e.message : e) } }))
        } catch {}
        return
      }
      await this.apply(effects, ws)
    })
  }

  // Answers a client's close frame, so that the client need not wait for it.
  override webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closing')
    } catch {
      // Already closed.
    }
  }

  override async alarm() {
    await this.serial(async () => {
      await this.apply(await drive(this.io, [envBytes(this.env)], (e, [v]) => e.bw_alarm(v!.ptr, v!.len)))
    })
  }
}
