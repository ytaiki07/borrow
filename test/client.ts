import { target as defaultTarget } from '#target'

import type { Target } from './targets/types.ts'

import { session, type Reply, type Session } from './session.ts'

// The names and roles the tests connect as. The server takes them on trust, as git takes
// user.name: there is no authentication of its own.
export const PEOPLE = {
  admin: { role: 'admin', name: 'admin' },
  a1: { role: 'agent', name: 'agent-1' },
  a2: { role: 'agent', name: 'agent-2' },
  ci: { role: 'checker', name: 'ci' },
} as const

export type Token = keyof typeof PEOPLE

export const as = (who: Token): Record<string, string> => ({ 'borrow-name': PEOPLE[who].name, 'borrow-role': PEOPLE[who].role })

export async function hashOf(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function objects(repoPath: string, method: string, hash: string, body?: string | Uint8Array, target: Target = defaultTarget) {
  return target.request(`${repoPath}/objects/${hash}`, { method, body })
}

export const lines = (n: number, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}\n`).join('')

const open: Session[] = []

// The repositories a test connected to, for test/trace-setup.ts.
export const usedRepos: Repo[] = []

export function closeAll() {
  for (const s of open.splice(0)) s.close()
}

export class Repo {
  readonly path: string
  private readonly sessions = new Map<Token, Promise<Session>>()

  constructor(
    readonly target: Target = defaultTarget,
    name = `r-${crypto.randomUUID()}`,
  ) {
    this.path = `/repos/${name}`
  }

  static async create(files: Record<string, string | Uint8Array>, pointer = 'main', target: Target = defaultTarget): Promise<Repo> {
    const repo = new Repo(target)
    const hashes = await repo.putAll(files)
    const r = await repo.send('admin', 'init', { pointer, files: hashes })
    if (r.status !== 200) throw new Error(`init failed: ${JSON.stringify(r.body)}`)
    return repo
  }

  get name() {
    return this.path.split('/')[2]!
  }

  async put(data: string | Uint8Array): Promise<string> {
    const hash = await hashOf(data)
    const res = await objects(this.path, 'PUT', hash, data, this.target)
    if (res.status !== 200) throw new Error(`put failed: ${res.status}`)
    return hash
  }

  // Stores many files through the batch endpoint, 256 at a time, and answers what each is called.
  async putAll(files: Record<string, string | Uint8Array>): Promise<Record<string, string>> {
    const enc = new TextEncoder()
    const entries = Object.entries(files).map(([p, d]) => [p, typeof d === 'string' ? enc.encode(d) : d] as const)
    const hashes: Record<string, string> = {}
    for (const [p, d] of entries) hashes[p] = await hashOf(d)
    for (let at = 0; at < entries.length; at += 256) {
      const parts: Uint8Array[] = []
      for (const [p, d] of entries.slice(at, at + 256)) parts.push(enc.encode(`${hashes[p]} ${d.length}\n`), d)
      const body = new Uint8Array(parts.reduce((n, x) => n + x.length, 0))
      let o = 0
      for (const x of parts) {
        body.set(x, o)
        o += x.length
      }
      const res = await this.target.request(`${this.path}/objects/put`, { method: 'POST', body })
      if (res.status !== 200) throw new Error(`put failed: ${res.status} ${await res.text()}`)
    }
    return hashes
  }

  async text(hash: string): Promise<string> {
    return (await objects(this.path, 'GET', hash, undefined, this.target)).text()
  }

  connection(token: Token): Promise<Session> {
    let s = this.sessions.get(token)
    if (!s) {
      if (this.sessions.size === 0) usedRepos.push(this)
      s = session(this.path, token, this.target).then((x) => {
        open.push(x)
        return x
      })
      this.sessions.set(token, s)
    }
    return s
  }

  async send<T = any>(token: Token, type: string, fields: Record<string, unknown> = {}): Promise<Reply<T>> {
    return (await this.connection(token)).send<T>(type, fields)
  }

  async version(pointer = 'main'): Promise<number> {
    return (await this.send('admin', 'pointer', { pointer })).body.version
  }

  async file(path: string, pointer = 'main'): Promise<string | undefined> {
    const hash = (await this.send('admin', 'version', { version: await this.version(pointer) })).body.files[path]
    return hash === undefined ? undefined : this.text(hash)
  }

  async task(token: Token, task: string) {
    const r = await this.send(token, 'open', { task })
    if (r.status !== 200) throw new Error(`open failed: ${JSON.stringify(r.body)}`)
    return r.body
  }

  borrow(token: Token, task: string, targets: unknown[], kind: 'mut' | 'shared' = 'mut') {
    return this.send(token, 'borrow', { task, targets, kind })
  }

  async integrate(token: Token, task: string, base: number, edits: Record<string, string | null>, pointer = 'main', op: string = crypto.randomUUID()) {
    const changes: Record<string, string | null> = {}
    for (const [p, data] of Object.entries(edits)) changes[p] = data === null ? null : await this.put(data)
    return this.send(token, 'integrate', { task, op, pointer, base, changes })
  }
}
