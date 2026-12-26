import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { isRepoName, sha256 } from '../core/objects.ts'

export class CliError extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message)
  }
}

export interface Reply<T = any> {
  status: number
  body: T
}

export interface Address {
  url: string
  server: string
  repo: string
}

// A repository is named by the URL of its WebSocket route: https://host[:port][/prefix]/repos/<name>.
export function parseAddress(raw: string): Address {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new CliError(`not a repository URL: ${raw} (expected http(s)://host/repos/<name>)`, 2)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new CliError(`a repository URL starts with http:// or https://: ${raw}`, 2)
  const m = /^(.*)\/repos\/([^/]+)\/?$/.exec(u.pathname)
  if (!m || !isRepoName(decodeURIComponent(m[2]!))) throw new CliError(`not a repository URL: ${raw} (expected http(s)://host/repos/<name>)`, 2)
  const server = `${u.origin}${m[1]}`
  const repo = decodeURIComponent(m[2]!)
  return { url: `${server}/repos/${repo}`, server, repo }
}

export function credentialsFile(env: Record<string, string | undefined>): string {
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config')
  return join(base, 'borrow', 'credentials.json')
}

async function readCredentials(file: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new CliError(`${file} is not a JSON object`)
    return parsed as Record<string, string>
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
}

export async function saveToken(env: Record<string, string | undefined>, server: string, token: string) {
  const file = credentialsFile(env)
  const all = await readCredentials(file)
  all[server] = token
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 })
  await chmod(file, 0o600)
  return file
}

// BORROW_TOKEN wins; otherwise the token saved by `borrow login` for that server.
export async function tokenFor(env: Record<string, string | undefined>, server: string): Promise<string> {
  if (env.BORROW_TOKEN) return env.BORROW_TOKEN
  const t = (await readCredentials(credentialsFile(env)))[server]
  if (typeof t === 'string' && t !== '') return t
  throw new CliError(`no token for ${server}: run \`borrow login ${server}\` or set BORROW_TOKEN`)
}

export class Remote {
  constructor(
    readonly address: Address,
    private readonly token: string,
  ) {}

  private objectUrl(hash: string) {
    return `${this.address.url}/objects/${hash}`
  }

  async get(hash: string): Promise<Uint8Array> {
    const res = await fetch(this.objectUrl(hash), { headers: { authorization: `Bearer ${this.token}` } })
    if (res.status === 401) throw new CliError('the server did not accept the token')
    if (!res.ok) throw new CliError(`could not download ${hash.slice(0, 12)}: HTTP ${res.status}`)
    const data = new Uint8Array(await res.arrayBuffer())
    if ((await sha256(data)) !== hash) throw new CliError(`the server sent content that does not match ${hash}`)
    return data
  }

  async put(data: Uint8Array): Promise<string> {
    const hash = await sha256(data)
    const res = await fetch(this.objectUrl(hash), {
      method: 'PUT',
      headers: { authorization: `Bearer ${this.token}` },
      body: data as Uint8Array<ArrayBuffer>,
    })
    if (res.status === 401) throw new CliError('the server did not accept the token')
    if (res.status === 413) throw new CliError(`a file is larger than the server accepts (${data.length} bytes)`)
    if (!res.ok) throw new CliError(`could not upload ${hash.slice(0, 12)}: HTTP ${res.status}`)
    return hash
  }

  async connect(): Promise<Connection> {
    const wsUrl = this.address.url.replace(/^http/, 'ws')
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${this.token}` } } as never)
    const opened = await new Promise<boolean>((ok) => {
      ws.onopen = () => ok(true)
      ws.onerror = () => ok(false)
    })
    if (!opened) {
      let status = 0
      try {
        status = (await fetch(this.address.url, { headers: { authorization: `Bearer ${this.token}` } })).status
      } catch {}
      if (status === 401) throw new CliError('the server did not accept the token')
      throw new CliError(`could not connect to ${this.address.url}${status ? ` (HTTP ${status})` : ''}`)
    }
    return new Connection(ws)
  }
}

type Listener = (event: any) => void

export class Connection {
  private readonly replies = new Map<string, (r: Reply) => void>()
  private readonly listeners = new Set<Listener>()
  private readonly backlog: any[] = []
  private closed: string | null = null

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (e) => {
      const raw = String(e.data)
      if (raw === 'pong') return
      let m: any
      try {
        m = JSON.parse(raw)
      } catch {
        return
      }
      if (m.type === 'reply') {
        const done = this.replies.get(m.req)
        if (done) {
          this.replies.delete(m.req)
          done({ status: m.status, body: m.body })
        }
        return
      }
      this.backlog.push(m)
      for (const l of this.listeners) l(m)
    })
    ws.addEventListener('close', () => {
      this.closed = 'the server closed the connection'
      for (const done of this.replies.values()) done({ status: 0, body: { reason: 'connection-closed' } })
      this.replies.clear()
      for (const l of this.listeners) l({ event: 'connection-closed' })
    })
  }

  send<T = any>(type: string, fields: Record<string, unknown> = {}, req: string = crypto.randomUUID()): Promise<Reply<T>> {
    if (this.closed) return Promise.resolve({ status: 0, body: { reason: 'connection-closed' } as T })
    return new Promise((ok) => {
      this.replies.set(req, ok)
      this.ws.send(JSON.stringify({ ...fields, type, req }))
    })
  }

  async must<T = any>(type: string, fields: Record<string, unknown> = {}): Promise<T> {
    const r = await this.send<T>(type, fields)
    if (r.status !== 200) throw refusal(type, r)
    return r.body
  }

  // Resolves with the first event (seen already or still to come) that matches.
  next(match: (e: any) => boolean): Promise<any> {
    const seen = this.backlog.find(match)
    if (seen) return Promise.resolve(seen)
    return new Promise((ok) => {
      const l: Listener = (e) => {
        if (e.event === 'connection-closed' || match(e)) {
          this.listeners.delete(l)
          ok(e)
        }
      }
      this.listeners.add(l)
    })
  }

  on(listener: Listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  close() {
    this.closed = 'closed'
    this.ws.close()
  }
}

export function refusal(what: string, r: Reply): CliError {
  const reason = r.body?.reason ?? `HTTP ${r.status}`
  if (r.status === 403) return new CliError(`${what}: this token's role is not allowed to do that (${reason})`)
  if (r.status === 0) return new CliError(`${what}: the connection to the server was lost`)
  const detail = r.body?.detail === undefined ? '' : ` ${JSON.stringify(r.body.detail)}`
  return new CliError(`${what} refused: ${reason}${detail}`)
}

// Keeps a task's lease alive while the command waits on the server.
export function keepAlive(conn: Connection, task: string, everyMs = 5000): () => void {
  const timer = setInterval(() => void conn.send('heartbeat', { task }), everyMs)
  return () => clearInterval(timer)
}
