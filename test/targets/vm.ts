import { join } from 'node:path'
import { inject } from 'vitest'

import { fsBucket } from '../../src/vm/fs-bucket.ts'
import type { ClientSocket, Target } from './types.ts'

export function vmTarget(url: string, data: string): Target {
  const bucket = fsBucket(join(data, 'objects'))
  return {
    request: (path, init) => fetch(`${url}${path}`, init),
    async socket(path, headers) {
      const ws = new WebSocket(`${url.replace(/^http/, 'ws')}${path}`, { headers } as never)
      const opened = await new Promise<boolean>((ok) => {
        ws.onopen = () => ok(true)
        ws.onerror = () => ok(false)
      })
      if (!opened) return { status: (await fetch(`${url}${path}`, { headers })).status }
      const socket: ClientSocket = {
        send: (d) => ws.send(d),
        close: () => ws.close(),
        onMessage: (f) => ws.addEventListener('message', (e) => f(String(e.data))),
      }
      return { status: 101, socket }
    },
    stored: (repo, hash) => bucket.head(`${repo}/${hash}`),
  }
}

export const target: Target = vmTarget(inject('borrowUrl'), inject('borrowData'))

declare module 'vitest' {
  export interface ProvidedContext {
    borrowUrl: string
    borrowData: string
  }
}
