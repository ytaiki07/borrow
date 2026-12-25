import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { Caller, Role } from '../core/host.ts'
import { parseTokens, TokensError, type Tokens } from '../core/http.ts'

const now = () => Temporal.Now.instant().epochMilliseconds

export class TokenSource {
  private tokens: Tokens = new Map()
  private mtime = -1
  private checked = 0

  private constructor(
    private readonly file: string | null,
    private readonly onReload: (event: { ok: boolean; error?: string; count?: number }) => void,
  ) {}

  static inline(raw: string): TokenSource {
    const s = new TokenSource(null, () => {})
    s.tokens = parseTokens(raw)
    return s
  }

  static async file(path: string, onReload: TokenSource['onReload']): Promise<TokenSource> {
    const s = new TokenSource(path, onReload)
    const st = await stat(path).catch(() => {
      throw new TokensError(`no tokens file at ${path}; create one with: borrow token add <role> <name>`)
    })
    s.tokens = parseTokens(await readFile(path, 'utf8'))
    s.mtime = st.mtimeMs
    s.checked = now()
    return s
  }

  async current(): Promise<Tokens> {
    if (!this.file || now() - this.checked < 1000) return this.tokens
    this.checked = now()
    try {
      const st = await stat(this.file)
      if (st.mtimeMs !== this.mtime) {
        this.tokens = parseTokens(await readFile(this.file, 'utf8'))
        this.mtime = st.mtimeMs
        this.onReload({ ok: true, count: this.tokens.size })
      }
    } catch (e) {
      this.onReload({ ok: false, error: (e as Error).message })
    }
    return this.tokens
  }
}

const ROLES: Role[] = ['agent', 'checker', 'admin']

async function load(path: string): Promise<Record<string, Caller>> {
  try {
    const raw = await readFile(path, 'utf8')
    parseTokens(raw)
    return JSON.parse(raw)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
}

async function save(path: string, tokens: Record<string, Caller>) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(tokens, null, 2) + '\n', { mode: 0o600 })
  await chmod(tmp, 0o600)
  await rename(tmp, path)
}

export async function addToken(path: string, role: string, name: string): Promise<string> {
  if (!ROLES.includes(role as Role)) throw new TokensError(`role must be one of ${ROLES.join(', ')}`)
  if (!/^[A-Za-z0-9._@-]{1,64}$/.test(name)) throw new TokensError('name must be 1-64 letters, digits or . _ @ -')
  const tokens = await load(path)
  if (Object.values(tokens).some((c) => c.name === name)) throw new TokensError(`a token named ${name} already exists; revoke it first`)
  const token = randomBytes(32).toString('base64url')
  tokens[token] = { role: role as Role, name }
  await save(path, tokens)
  return token
}

export async function revokeToken(path: string, name: string): Promise<number> {
  const tokens = await load(path)
  const kept = Object.fromEntries(Object.entries(tokens).filter(([, c]) => c.name !== name))
  const removed = Object.keys(tokens).length - Object.keys(kept).length
  if (removed > 0) await save(path, kept)
  return removed
}

export async function listTokens(path: string): Promise<Caller[]> {
  return Object.values(await load(path)).map(({ role, name }) => ({ role, name }))
}
