import { exports } from 'cloudflare:workers'

import type { Token } from './client.ts'

export interface Reply<T = any> {
  status: number
  body: T
}

export async function connect(repoPath: string, token: Token | null): Promise<Response> {
  const headers: Record<string, string> = { upgrade: 'websocket' }
  if (token) headers.authorization = `Bearer ${token}`
  return exports.default.fetch(new Request(`https://borrow.test${repoPath}`, { headers }))
}

export async function session(repoPath: string, token: Token) {
  const res = await connect(repoPath, token)
  if (!res.webSocket) throw new Error(`connect failed: ${res.status}`)
  const ws = res.webSocket
  ws.accept()
  const events: any[] = []
  const replies: any[] = []
  const waiters: (() => void)[] = []
  ws.addEventListener('message', (e: MessageEvent) => {
    const m = JSON.parse(e.data as string)
    if (m.type === 'reply') replies.push(m)
    else events.push(m)
    for (const w of waiters.splice(0)) w()
  })
  const until = async <T>(find: () => T | undefined): Promise<T> => {
    for (;;) {
      const found = find()
      if (found !== undefined) return found
      await new Promise<void>((r) => waiters.push(r))
    }
  }
  const take = (match: (r: any) => boolean) => {
    const i = replies.findIndex(match)
    return i < 0 ? undefined : replies.splice(i, 1)[0]
  }
  return {
    events,
    next: (match: (e: any) => boolean) => until(() => events.find(match)),
    async request(msg: unknown) {
      const req = typeof msg === 'object' && msg !== null && 'req' in msg ? (msg as { req: string }).req : null
      ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg))
      return until(() => take((r) => r.req === req))
    },
    async send<T = any>(type: string, fields: Record<string, unknown> = {}): Promise<Reply<T>> {
      const r = await this.request({ req: crypto.randomUUID(), ...fields, type })
      return { status: r.status, body: r.body }
    },
    close: () => ws.close(),
  }
}

export type Session = Awaited<ReturnType<typeof session>>
