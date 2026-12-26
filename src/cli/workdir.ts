import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

import { sha256, type Files } from '../core/objects.ts'
import { regionPath } from '../generated/core.js'
import { CliError, type Remote } from './remote.ts'

export const META = '.borrow'
const ALWAYS_IGNORED = new Set([META, '.git'])

export interface State {
  url: string
  pointer: string
  version: number
  files: Files
  task: string
}

export const isTrackablePath = (p: string) => !p.includes('#') && regionPath(p) === p && p !== ''

export class Workdir {
  private constructor(
    readonly root: string,
    public state: State,
  ) {}

  static async find(from: string): Promise<Workdir> {
    let dir = resolve(from)
    for (;;) {
      try {
        const raw = await readFile(join(dir, META, 'state.json'), 'utf8')
        return new Workdir(dir, JSON.parse(raw) as State)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
      const up = dirname(dir)
      if (up === dir) throw new CliError('not inside a borrow working copy (no .borrow directory here or above)')
      dir = up
    }
  }

  static async create(root: string, state: State): Promise<Workdir> {
    await mkdir(join(root, META, 'objects'), { recursive: true })
    const w = new Workdir(root, state)
    await w.save()
    return w
  }

  async save() {
    const file = join(this.root, META, 'state.json')
    await writeFile(`${file}.tmp`, `${JSON.stringify(this.state, null, 2)}\n`)
    await rename(`${file}.tmp`, file)
  }

  private objectPath(hash: string) {
    return join(this.root, META, 'objects', hash.slice(0, 2), hash)
  }

  async cached(hash: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.objectPath(hash)))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
  }

  async cache(hash: string, data: Uint8Array) {
    const p = this.objectPath(hash)
    await mkdir(dirname(p), { recursive: true })
    await writeFile(`${p}.tmp`, data)
    await rename(`${p}.tmp`, p)
  }

  // The content of a version's file, from the local copy of the objects or else the server.
  async object(hash: string, remote: Remote | null): Promise<Uint8Array> {
    const have = await this.cached(hash)
    if (have) return have
    if (!remote) throw new CliError(`content ${hash.slice(0, 12)} is not stored locally`)
    const data = await remote.get(hash)
    await this.cache(hash, data)
    return data
  }

  private inside(path: string) {
    const full = resolve(this.root, path)
    if (full !== this.root && !full.startsWith(this.root + sep)) throw new CliError(`refusing to touch a path outside the working copy: ${path}`)
    return full
  }

  async read(path: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.inside(path)))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'EISDIR') return null
      throw e
    }
  }

  async write(path: string, data: Uint8Array) {
    const full = this.inside(path)
    await mkdir(dirname(full), { recursive: true })
    try {
      if ((await lstat(full)).isDirectory()) throw new CliError(`${path} is a directory in the working copy; move it away first`)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    await writeFile(`${full}.borrow-tmp`, data)
    await rename(`${full}.borrow-tmp`, full)
  }

  async remove(path: string) {
    const full = this.inside(path)
    await rm(full, { force: true })
    let dir = dirname(full)
    while (dir !== this.root && dir.startsWith(this.root + sep)) {
      try {
        await rmdir(dir)
      } catch {
        break
      }
      dir = dirname(dir)
    }
  }

  async ignoreRules(): Promise<((path: string, isDir: boolean) => boolean)[]> {
    let raw = ''
    try {
      raw = await readFile(join(this.root, '.borrowignore'), 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    return raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'))
      .map(ignoreRule)
  }

  // Every trackable file under the root, with its hash. Symbolic links are left out.
  async scan(): Promise<{ files: Files; skipped: string[] }> {
    const rules = await this.ignoreRules()
    const files: Files = {}
    const skipped: string[] = []
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        const rel = relative(this.root, full).split(sep).join('/')
        if (dir === this.root && ALWAYS_IGNORED.has(entry.name)) continue
        if (entry.name.endsWith('.borrow-tmp')) continue
        const isDir = entry.isDirectory()
        if (rules.some((r) => r(rel, isDir))) continue
        if (isDir) await walk(full)
        else if (entry.isFile()) {
          if (!isTrackablePath(rel)) skipped.push(rel)
          else files[rel] = await sha256(new Uint8Array(await readFile(full)))
        } else skipped.push(rel)
      }
    }
    await walk(this.root)
    return { files, skipped }
  }
}

// A small subset of .gitignore: `*`, `**`, `?`, a trailing `/` for directories only,
// and a pattern with a `/` in it is matched from the root; otherwise it matches any name.
export function ignoreRule(pattern: string): (path: string, isDir: boolean) => boolean {
  const dirOnly = pattern.endsWith('/')
  let p = dirOnly ? pattern.slice(0, -1) : pattern
  const anchored = p.includes('/')
  if (p.startsWith('/')) p = p.slice(1)
  let re = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!
    if (c === '*' && p[i + 1] === '*') {
      re += '.*'
      i++
      if (p[i + 1] === '/') i++
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  const rx = new RegExp(`^${re}$`)
  return (path, isDir) => {
    if (dirOnly && !isDir) return false
    return anchored ? rx.test(path) : rx.test(path.slice(path.lastIndexOf('/') + 1))
  }
}

export interface Change {
  path: string
  kind: 'added' | 'modified' | 'deleted'
  before?: string
  after?: string
}

export function changes(base: Files, local: Files): Change[] {
  const out: Change[] = []
  for (const path of [...new Set([...Object.keys(base), ...Object.keys(local)])].sort()) {
    const before = base[path]
    const after = local[path]
    if (before === after) continue
    out.push({ path, kind: before === undefined ? 'added' : after === undefined ? 'deleted' : 'modified', before, after })
  }
  return out
}
