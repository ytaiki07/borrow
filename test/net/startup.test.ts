import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'

import { netTarget } from '../targets/net.ts'
import { buildServer, cli, start, tempDir } from './server.ts'
import { Repo } from '../client.ts'
import { readFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'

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
    const s = await server(await dir(), { server: await built({ LEASE_MS: 'soon' }) })
    expect(await health(s.url)).toEqual({ status: 500, body: { reason: 'misconfigured', error: 'LEASE_MS must be a whole number, not "soon"' } })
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

describe('a server that takes back idle borrows others wait for', () => {
  test('a hold in the background says that others wait, and why its borrow was taken back', async () => {
    const data = await dir()
    const s = await server(data, { server: await built({ CONTENDED_IDLE_MS: '1500' }) })
    const repo = await Repo.create({ 'a.txt': 'a\nb\n' }, 'main', netTarget(s.url, data))
    const parent = await dir()
    expect((await cli(parent, ['clone', `${s.url}${repo.path}`, 'wc'], { BORROW_NAME: 'agent-1' })).code).toBe(0)
    const wc = join(parent, 'wc')
    expect((await cli(wc, ['hold', '--background', 'a.txt#L1-1'], { BORROW_NAME: 'agent-1' })).code).toBe(0)
    await repo.task('a2', 't2')
    expect((await repo.send('a2', 'borrow', { task: 't2', targets: [{ pointer: 'main', region: 'a.txt#L1-1' }], wait: true })).status).toBe(202)
    const st = await cli(wc, ['status'], { BORROW_NAME: 'agent-1' })
    expect(st.output).toMatch(/holding a\.txt#L1-1 on main \(a task waits for it; taken back in [12] s unless this working copy pushes, borrows or releases\)/)
    let log = ''
    for (let i = 0; i < 50 && !log.includes('nothing is held any more'); i++) {
      await new Promise((r) => setTimeout(r, 200))
      log = await readFile(join(wc, '.borrow', 'hold.log'), 'utf8')
    }
    expect(log).toMatch(/a task waits for a\.txt#L1-1; push or run `borrow release` when you can \(it is taken back in [12] s if this task does nothing but wait\)/)
    expect(log).toContain('a.txt#L1-1 was taken back (idle: others waited for it while this task only sent heartbeats)')
    expect(log).toContain('nothing is held any more')
  }, 60_000)
})

describe('a hold in the background when the connection drops', () => {
  const freePort = () =>
    new Promise<number>((ok) => {
      const srv = createServer()
      srv.listen(0, '127.0.0.1', () => {
        const port = (srv.address() as AddressInfo).port
        srv.close(() => ok(port))
      })
    })

  async function holdLog(wc: string, until: string) {
    let log = ''
    for (let i = 0; i < 100 && !log.includes(until); i++) {
      await new Promise((r) => setTimeout(r, 200))
      log = await readFile(join(wc, '.borrow', 'hold.log'), 'utf8')
    }
    return log
  }

  async function holding(server?: string) {
    const data = await dir()
    const port = await freePort()
    const first = await start(data, { port, server })
    const repo = await Repo.create({ 'a.txt': 'a\n' }, 'main', netTarget(first.url, data))
    const parent = await dir()
    expect((await cli(parent, ['clone', `${first.url}${repo.path}`, 'wc'], { BORROW_NAME: 'agent-1' })).code).toBe(0)
    const wc = join(parent, 'wc')
    expect((await cli(wc, ['hold', '--background', 'a.txt'], { BORROW_NAME: 'agent-1' })).code).toBe(0)
    return { data, port, first, wc }
  }

  test('connects again after the server restarts, and says it still holds the region', async () => {
    const { data, port, first, wc } = await holding()
    await first.stop('SIGKILL')
    await new Promise((r) => setTimeout(r, 1500))
    const again = await server(data, { port })
    const log = await holdLog(wc, 'connected again')
    expect(log).toContain('the connection to the server dropped; connecting again...')
    expect(log).toContain('connected again; still holding a.txt')
    expect((await cli(wc, ['status'], { BORROW_NAME: 'agent-1' })).output).toContain('holding a.txt on main')
    expect((await cli(wc, ['release'], { BORROW_NAME: 'agent-1' })).code).toBe(0)
    void again
  }, 60_000)

  test('says plainly that nothing is held when the lease ran out while the server was away', async () => {
    const { data, port, first, wc } = await holding(await built({ LEASE_MS: '1000' }))
    await first.stop('SIGKILL')
    await new Promise((r) => setTimeout(r, 2500))
    await server(data, { port, server: await built({ LEASE_MS: '1000' }) })
    const log = await holdLog(wc, 'nothing is held any more')
    expect(log).toContain('connected again, but nothing is held any more')
  }, 90_000)
})
