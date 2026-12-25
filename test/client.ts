import { exports } from 'cloudflare:workers'

export type Token = 'admin' | 'a1' | 'a2' | 'ci'

export interface Reply<T = any> {
  status: number
  body: T
}

export async function call<T = any>(token: Token | null, method: string, path: string, body?: unknown): Promise<Reply<T>> {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await exports.default.fetch(
    new Request(`https://borrow.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  )
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

export async function hashOf(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function put(data: string | Uint8Array): Promise<string> {
  const hash = await hashOf(data)
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const res = await exports.default.fetch(
    new Request(`https://borrow.test/objects/${hash}`, { method: 'PUT', headers: { authorization: 'Bearer a1' }, body: bytes }),
  )
  if (res.status !== 200) throw new Error(`put failed: ${res.status}`)
  return hash
}

export async function text(hash: string): Promise<string> {
  const res = await exports.default.fetch(new Request(`https://borrow.test/objects/${hash}`, { headers: { authorization: 'Bearer a1' } }))
  return res.text()
}

export const lines = (n: number, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}\n`).join('')

export class Repo {
  readonly path = `/repos/r-${crypto.randomUUID()}`

  static async create(files: Record<string, string | Uint8Array>, pointer = 'main'): Promise<Repo> {
    const repo = new Repo()
    const hashes: Record<string, string> = {}
    for (const [p, data] of Object.entries(files)) hashes[p] = await put(data)
    const r = await repo.call('admin', 'POST', '/init', { pointer, files: hashes })
    if (r.status !== 200) throw new Error(`init failed: ${JSON.stringify(r.body)}`)
    return repo
  }

  call<T = any>(token: Token | null, method: string, path: string, body?: unknown) {
    return call<T>(token, method, `${this.path}${path}`, body)
  }

  async version(pointer = 'main'): Promise<number> {
    return (await this.call('admin', 'GET', `/pointers/${encodeURIComponent(pointer)}`)).body.version
  }

  async file(path: string, pointer = 'main'): Promise<string | undefined> {
    const v = await this.version(pointer)
    const hash = (await this.call('admin', 'GET', `/versions/${v}`)).body.files[path]
    return hash === undefined ? undefined : text(hash)
  }

  async task(token: Token, task: string) {
    const r = await this.call(token, 'POST', '/tasks', { task })
    if (r.status !== 200) throw new Error(`open failed: ${JSON.stringify(r.body)}`)
    return r.body
  }

  borrow(token: Token, task: string, targets: unknown[], kind: 'mut' | 'shared' = 'mut') {
    return this.call(token, 'POST', `/tasks/${task}/borrow`, { targets, kind })
  }

  async integrate(token: Token, task: string, base: number, edits: Record<string, string | null>, pointer = 'main', op = crypto.randomUUID()) {
    const changes: Record<string, string | null> = {}
    for (const [p, data] of Object.entries(edits)) changes[p] = data === null ? null : await put(data)
    return this.call(token, 'POST', `/tasks/${task}/integrate`, { op, pointer, base, changes })
  }
}
