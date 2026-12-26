import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inject } from 'vitest'

import type { StoredObject } from '../../src/core/objects.ts'
import type { ClientSocket, Target } from './types.ts'

// workerd keeps the R2 bucket on disk as a JSON file per object (and its bytes elsewhere).
async function storedOnDisk(data: string, key: string): Promise<StoredObject | null> {
  const dir = join(data, 'r2', 'objects')
  for (const name of await readdir(dir).catch(() => [])) {
    const o = JSON.parse(await readFile(join(dir, name), 'utf8')) as { key: string; size: number; modified: number; metadata: [string, string][] }
    if (o.key !== `borrow-objects/${key}`) continue
    const meta = JSON.parse(o.metadata.find(([k]) => k === 'workerd-r2')?.[1] ?? '{}') as { custom?: Record<string, string> }
    return { size: o.size, uploaded: o.modified, encoding: meta.custom?.encoding ?? null }
  }
  return null
}

export function vmTarget(url: string, data: string): Target {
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
    stored: (repo, hash) => storedOnDisk(data, `${repo}/${hash}`),
  }
}

export const target: Target = vmTarget(inject('borrowUrl'), inject('borrowData'))

declare module 'vitest' {
  export interface ProvidedContext {
    borrowUrl: string
    borrowData: string
  }
}
