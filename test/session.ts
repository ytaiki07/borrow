import { exports } from 'cloudflare:workers'

import type { Token } from './client.ts'

export async function session(repoPath: string, token: Token) {
  const res = await exports.default.fetch(
    new Request(`https://borrow.test${repoPath}/events`, { headers: { upgrade: 'websocket', authorization: `Bearer ${token}` } }),
  )
  const ws = res.webSocket!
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
  let unnamed = 0
  return {
    events,
    next: (match: (e: any) => boolean) => until(() => events.find(match)),
    async request(msg: unknown) {
      const req = typeof msg === 'object' && msg !== null && 'req' in msg ? (msg as { req: string }).req : null
      const seen = req === null ? unnamed++ : -1
      ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg))
      return until(() => (req === null ? replies.filter((r) => r.req === null)[seen] : replies.find((r) => r.req === req)))
    },
    close: () => ws.close(),
  }
}
