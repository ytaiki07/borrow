import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'

import { netTarget } from '../targets/net.ts'
import { buildServer, cli, start, tempDir } from './server.ts'
import { Repo } from '../client.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
})

async function dir() {
  const d = await tempDir()
  cleanup.push(() => d.remove())
  return d.path
}

async function server(data: string, opts: Parameters<typeof start>[1] = {}) {
  const s = await start(data, opts)
  cleanup.push(() => s.stop())
  return s
}

async function built(vars: Record<string, string>) {
  const b = await buildServer(vars)
  cleanup.push(() => b.remove())
  return b.path
}

const health = async (url: string) => {
  const r = await fetch(`${url}/healthz`)
  return { status: r.status, body: (await r.json()) as { reason?: string; error?: string } }
}

describe('a server whose settings are wrong', () => {
  test('with a setting it cannot use, answers that it is misconfigured', async () => {
    const s = await server(await dir(), { server: await built({ WATCH_MS: 'soon' }) })
    expect(await health(s.url)).toEqual({ status: 500, body: { reason: 'misconfigured', error: 'WATCH_MS must be a whole number, not "soon"' } })
  })

  test('with a limit on objects, refuses an object larger than it', async () => {
    const data = await dir()
    const s = await server(data, { server: await built({ MAX_OBJECT_BYTES: '1024' }) })
    const t = netTarget(s.url, data)
    const put = async (body: Uint8Array<ArrayBuffer>) => {
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', body))].map((b) => b.toString(16).padStart(2, '0')).join('')
      return (await t.request(`/repos/x/objects/${hash}`, { method: 'PUT', body })).status
    }
    expect(await put(new Uint8Array(1025))).toBe(413)
    // Sent in pieces with no Content-Length, the body is still cut off past the limit.
    const big = new Uint8Array(4096).fill(7)
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', big))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const stream = new ReadableStream({ start: (c) => { for (let i = 0; i < 4; i++) c.enqueue(big.slice(i * 1024, (i + 1) * 1024)); c.close() } })
    // The server stops reading at the limit and answers 413; it may close the connection while the
    // client is still sending the rest, which the client sees as a broken pipe. Either way the
    // object is refused, and it is not stored.
    const status = await fetch(`${s.url}/repos/x/objects/${hash}`, { method: 'PUT', body: stream, duplex: 'half' } as RequestInit).then(
      (res) => res.status,
      (e: Error & { cause?: { code?: string } }) => e.cause?.code ?? e.message,
    )
    expect([413, 'EPIPE', 'ECONNRESET']).toContain(status)
    expect((await t.request(`/repos/x/objects/${hash}`, { method: 'HEAD' })).status).toBe(404)
    expect(await put(new Uint8Array(1024).fill(1))).toBe(200)
  })
})

// Sends one message to a repository over a WebSocket, as `headers` say who is asking.
async function ask(url: string, path: string, headers: Record<string, string>, message: Record<string, unknown>) {
  const ws = new WebSocket(`${url.replace(/^http/, 'ws')}${path}`, { headers } as never)
  await new Promise<void>((ok, ng) => ((ws.onopen = () => ok()), (ws.onerror = () => ng(new Error('could not connect')))))
  const reply = new Promise<any>((ok) => ws.addEventListener('message', (e) => ok(JSON.parse(String(e.data)))))
  ws.send(JSON.stringify({ ...message, req: 'q' }))
  const r = await reply
  ws.close()
  return r as { status: number; body: any }
}


describe('a server that does not allow destroy', () => {
  test('refuses destroy even from an admin, and leaves the repository as it was', async () => {
    const s = await server(await dir(), { server: await built({ ALLOW_DESTROY: '' }) })
    const admin = { 'borrow-name': 'admin', 'borrow-role': 'admin' }
    expect((await ask(s.url, '/repos/p', admin, { type: 'init', pointer: 'main', files: {} })).status).toBe(200)
    const r = await ask(s.url, '/repos/p', admin, { type: 'destroy', confirm: 'destroy' })
    expect([r.status, r.body.reason]).toEqual([403, 'destroy-disabled'])
    expect((await ask(s.url, '/repos/p', admin, { type: 'pointer', pointer: 'main' })).status).toBe(200)
  })
})
