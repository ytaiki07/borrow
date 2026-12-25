import { exports } from 'cloudflare:workers'

import type { Token } from '../test/client.ts'

export async function listen(repoPath: string, token: Token) {
  const res = await exports.default.fetch(
    new Request(`https://borrow.test${repoPath}/events`, { headers: { upgrade: 'websocket', authorization: `Bearer ${token}` } }),
  )
  const ws = res.webSocket!
  ws.accept()
  const events: any[] = []
  const waiters: (() => void)[] = []
  ws.addEventListener('message', (e: MessageEvent) => {
    events.push(JSON.parse(e.data as string))
    for (const w of waiters.splice(0)) w()
  })
  return {
    events,
    async next(match: (e: any) => boolean) {
      for (;;) {
        const found = events.find(match)
        if (found) return found
        await new Promise<void>((r) => waiters.push(r))
      }
    },
    close: () => ws.close(),
  }
}
