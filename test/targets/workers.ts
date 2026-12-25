import { env, exports } from 'cloudflare:workers'

import { r2Bucket } from '../../src/workers/r2.ts'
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
  stored: (repo, hash) => r2Bucket(env.OBJECTS).head(`${repo}/${hash}`),
}
