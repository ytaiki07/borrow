import { env, exports } from 'cloudflare:workers'

import type { Target } from './types.ts'

export const target: Target = {
  request: (path, init) => exports.default.fetch(new Request(`https://borrow.test${path}`, init)),
  async socket(path, headers) {
    const res = await exports.default.fetch(new Request(`https://borrow.test${path}`, { headers: { ...headers, upgrade: 'websocket' } }))
    const ws = res.webSocket
    if (!ws) return { status: res.status }
    ws.accept()
    return {
      status: res.status,
      socket: {
        send: (d) => ws.send(d),
        close: () => ws.close(),
        onMessage: (f) => ws.addEventListener('message', (e: MessageEvent) => f(e.data as string)),
      },
    }
  },
  async stored(repo, hash) {
    const o = await env.OBJECTS.head(`${repo}/${hash}`)
    return o && { size: o.size, uploaded: o.uploaded.getTime(), encoding: o.customMetadata?.encoding ?? null }
  },
}
