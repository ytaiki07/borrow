import { mkdir, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { asText, type Files } from '../core/objects.ts'
import { covers, lineHunks, lineRegion, normalizeRegion, regionPath } from '../core/regions.ts'
import { CliError, keepAlive, parseAddress, refusal, Remote, saveToken, tokenFor, type Connection } from './remote.ts'
import { changes, META, Workdir, type Change } from './workdir.ts'

export interface Io {
  cwd: string
  env: Record<string, string | undefined>
  out(line: string): void
  err(line: string): void
  stdin(): Promise<string>
  // Resolves when the user asks the command to stop (Ctrl-C or SIGTERM).
  interrupted: Promise<void>
}

export const CLIENT_USAGE = `working with a repository (git-like):
  borrow login <server-url>                  save a token for a server (read from stdin)
  borrow init <repo-url> [-p <pointer>]      create a repository from the current directory (admin token)
  borrow clone <repo-url> [<dir>] [-p <pointer>]
                                             download a pointer's version into a new working copy
  borrow status                              show what changed here since the version you have
  borrow diff [<path>...]                    show the changed lines
  borrow pull                                bring the working copy up to the pointer's latest version
  borrow push [-m <message>] [--wait]        borrow exactly what you changed, integrate it, and update
  borrow hold <region>... [--wait]           borrow regions before editing them and keep them until pushed
  borrow restore <path>...                   throw away local changes under these paths
  borrow log [-n <count>]                    show the versions of the pointer
  borrow pointers                            list the pointers
  borrow switch <pointer>                    move a clean working copy to another pointer
  borrow remote [set-url <repo-url>]         show or change the repository URL`

interface Parsed {
  args: string[]
  flags: Record<string, string | true>
}

function parse(argv: string[], withValue: string[], boolean: string[]): Parsed {
  const args: string[] = []
  const flags: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--') {
      args.push(...argv.slice(i + 1))
      break
    }
    if (a.startsWith('-') && a !== '-') {
      const [name, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined]
      if (withValue.includes(name)) {
        const v = inline ?? argv[++i]
        if (v === undefined) throw new CliError(`${name} needs a value`, 2)
        flags[name] = v
      } else if (boolean.includes(name) && inline === undefined) flags[name] = true
      else throw new CliError(`unknown option ${a}`, 2)
    } else args.push(a)
  }
  return { args, flags }
}

const flag = (p: Parsed, ...names: string[]) => {
  for (const n of names) if (p.flags[n] !== undefined) return p.flags[n]
  return undefined
}

async function remoteOf(io: Io, url: string): Promise<Remote> {
  const address = parseAddress(url)
  return new Remote(address, await tokenFor(io.env, address.server))
}

async function withConnection<T>(remote: Remote, fn: (c: Connection) => Promise<T>): Promise<T> {
  const conn = await remote.connect()
  try {
    return await fn(conn)
  } finally {
    conn.close()
  }
}

const newTask = () => `cli-${crypto.randomUUID().slice(0, 13)}`

async function versionFiles(conn: Connection, version: number): Promise<Files> {
  return (await conn.must<{ files: Files }>('version', { version })).files
}

// Moves the working copy to `target`. A file counts as untouched when it still has the hash it had in
// `reference`; only untouched files are rewritten. A file changed both here and in `target` stops the
// whole update before anything is written, so the working copy never ends up between two versions.
async function checkout(w: Workdir, remote: Remote, target: Files, reference: Files) {
  const { files: local } = await w.scan()
  const write: string[] = []
  const remove: string[] = []
  const conflicts: string[] = []
  for (const path of [...new Set([...Object.keys(target), ...Object.keys(reference), ...Object.keys(local)])].sort()) {
    const l = local[path]
    const r = reference[path]
    const t = target[path]
    if (l === t) continue
    if (l === r) (t === undefined ? remove : write).push(path)
    else if (t !== r) conflicts.push(path)
  }
  if (conflicts.length > 0)
    throw new CliError(
      [
        'these files changed both here and on the server, so nothing was updated:',
        ...conflicts.map((p) => `  ${p}`),
        'run `borrow push` first: the server joins changes to different lines of a file.',
        'if the same lines changed, keep a copy of your edit, run `borrow restore <path>`, then `borrow pull` and edit again.',
      ].join('\n'),
    )
  const contents = new Map<string, Uint8Array>()
  for (const path of write) contents.set(path, await w.object(target[path]!, remote))
  for (const path of write) await w.write(path, contents.get(path)!)
  for (const path of remove) await w.remove(path)
  for (const hash of Object.values(target)) if (!(await w.cached(hash))) await w.object(hash, remote)
  return { written: write, removed: remove }
}

async function emptyDir(dir: string) {
  try {
    return (await readdir(dir)).length === 0
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw e
  }
}

async function login(io: Io, argv: string[]) {
  const p = parse(argv, [], [])
  if (p.args.length !== 1) throw new CliError('usage: borrow login <server-url>', 2)
  const raw = p.args[0]!.replace(/\/+$/, '')
  const server = /\/repos\//.test(raw) ? parseAddress(raw).server : new URL(raw).toString().replace(/\/+$/, '')
  const token = (await io.stdin()).split('\n')[0]!.trim()
  if (token === '') throw new CliError('give the token on standard input, for example: borrow login <url> < token.txt', 2)
  const file = await saveToken(io.env, server, token)
  io.err(`saved the token for ${server} in ${file}`)
  return 0
}

async function init(io: Io, argv: string[]) {
  const p = parse(argv, ['-p', '--pointer'], [])
  if (p.args.length !== 1) throw new CliError('usage: borrow init <repo-url> [-p <pointer>]', 2)
  const pointer = String(flag(p, '-p', '--pointer') ?? 'main')
  const remote = await remoteOf(io, p.args[0]!)
  const root = resolve(io.cwd)
  try {
    await Workdir.find(root)
    throw new CliError('this directory is already inside a borrow working copy')
  } catch (e) {
    if (!(e instanceof CliError) || !e.message.startsWith('not inside')) throw e
  }
  const w = await Workdir.create(root, { url: remote.address.url, pointer, version: 0, files: {}, task: newTask() })
  let info: { version: number }
  let files: Files
  try {
    const scanned = await w.scan()
    files = scanned.files
    for (const s of scanned.skipped) io.err(`skipped ${s} (not a regular file or not a path the server accepts)`)
    for (const [path, hash] of Object.entries(files)) {
      const data = (await w.read(path))!
      await remote.put(data)
      await w.cache(hash, data)
    }
    info = await withConnection(remote, (c) => c.must<{ version: number }>('init', { pointer, files }))
  } catch (e) {
    await rm(join(root, META), { recursive: true, force: true })
    throw e
  }
  w.state.version = info.version
  w.state.files = files
  await w.save()
  io.out(`created ${remote.address.repo} with ${Object.keys(files).length} files on ${pointer} at v${info.version}`)
  return 0
}

async function clone(io: Io, argv: string[]) {
  const p = parse(argv, ['-p', '--pointer'], [])
  if (p.args.length < 1 || p.args.length > 2) throw new CliError('usage: borrow clone <repo-url> [<dir>] [-p <pointer>]', 2)
  const pointer = String(flag(p, '-p', '--pointer') ?? 'main')
  const remote = await remoteOf(io, p.args[0]!)
  const dir = resolve(io.cwd, p.args[1] ?? remote.address.repo)
  if (!(await emptyDir(dir))) throw new CliError(`${dir} already exists and is not empty`)
  // Ask the server first, so a refused clone leaves no empty directory behind.
  const { version, files } = await withConnection(remote, async (c) => {
    const { version } = await c.must<{ version: number }>('pointer', { pointer })
    return { version, files: await versionFiles(c, version) }
  })
  await mkdir(dir, { recursive: true })
  const w = await Workdir.create(dir, { url: remote.address.url, pointer, version, files: {}, task: newTask() })
  await checkout(w, remote, files, {})
  w.state.files = files
  await w.save()
  io.out(`cloned ${remote.address.repo} (${pointer} at v${version}, ${Object.keys(files).length} files) into ${dir}`)
  return 0
}

async function status(io: Io, argv: string[]) {
  parse(argv, [], [])
  const w = await Workdir.find(io.cwd)
  const { files, skipped } = await w.scan()
  let latest: number | null = null
  try {
    const remote = await remoteOf(io, w.state.url)
    latest = await withConnection(remote, async (c) => (await c.must<{ version: number }>('pointer', { pointer: w.state.pointer })).version)
  } catch {}
  const behind =
    latest === null ? ' (could not reach the server)' : latest === w.state.version ? ' (up to date)' : ` (the pointer is now at v${latest}; run borrow pull)`
  io.out(`on ${w.state.pointer} at v${w.state.version}${behind}`)
  const ch = changes(w.state.files, files)
  if (ch.length === 0) io.out('nothing changed')
  const mark = { added: 'A', modified: 'M', deleted: 'D' } as const
  for (const c of ch) io.out(`  ${mark[c.kind]} ${c.path}`)
  for (const s of skipped) io.out(`  ! ${s} (cannot be tracked)`)
  return 0
}

function splitLines(text: string): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++)
    if (text[i] === '\n') {
      out.push(text.slice(start, i + 1))
      start = i + 1
    }
  if (start < text.length) out.push(text.slice(start))
  return out
}

const underAny = (path: string, prefixes: string[]) =>
  prefixes.length === 0 || prefixes.some((p) => p === '' || p === '.' || path === p || path.startsWith(`${p.replace(/\/+$/, '')}/`))

function relativePaths(w: Workdir, io: Io, args: string[]) {
  return args.map((a) => {
    const full = resolve(io.cwd, a)
    if (full === w.root) return ''
    if (!full.startsWith(`${w.root}/`)) throw new CliError(`${a} is outside the working copy`, 2)
    return full.slice(w.root.length + 1)
  })
}

async function diff(io: Io, argv: string[]) {
  const p = parse(argv, [], [])
  const w = await Workdir.find(io.cwd)
  const only = relativePaths(w, io, p.args)
  const { files } = await w.scan()
  let remote: Remote | null = null
  for (const c of changes(w.state.files, files)) {
    if (!underAny(c.path, only)) continue
    const before = c.before === undefined ? new Uint8Array() : await w.object(c.before, (remote ??= await remoteOf(io, w.state.url)))
    const after = c.after === undefined ? new Uint8Array() : ((await w.read(c.path)) ?? new Uint8Array())
    io.out(`--- ${c.before === undefined ? '/dev/null' : `a/${c.path}`}`)
    io.out(`+++ ${c.after === undefined ? '/dev/null' : `b/${c.path}`}`)
    const a = asText(before)
    const b = asText(after)
    if (a === null || b === null) {
      io.out('binary content differs')
      continue
    }
    const al = splitLines(a)
    const bl = splitLines(b)
    const hs = lineHunks(a, b)
    for (let i = 0; i + 3 < hs.length; i += 4) {
      const [a0, a1, b0, b1] = [hs[i]!, hs[i + 1]!, hs[i + 2]!, hs[i + 3]!]
      const range = (s: number, e: number) => `${e === s ? s : s + 1},${e - s}`
      io.out(`@@ -${range(a0, a1)} +${range(b0, b1)} @@`)
      const show = (sign: string, l: string) => io.out(l.endsWith('\n') ? `${sign}${l.slice(0, -1)}` : `${sign}${l}\n\\ No newline at end of file`)
      for (const l of al.slice(a0, a1)) show('-', l)
      for (const l of bl.slice(b0, b1)) show('+', l)
    }
  }
  return 0
}

async function pull(io: Io, argv: string[]) {
  parse(argv, [], [])
  const w = await Workdir.find(io.cwd)
  const remote = await remoteOf(io, w.state.url)
  const { version, files } = await withConnection(remote, async (c) => {
    const { version } = await c.must<{ version: number }>('pointer', { pointer: w.state.pointer })
    return { version, files: version === w.state.version ? w.state.files : await versionFiles(c, version) }
  })
  if (version === w.state.version) {
    io.out(`already up to date (${w.state.pointer} at v${version})`)
    return 0
  }
  const done = await checkout(w, remote, files, w.state.files)
  w.state.version = version
  w.state.files = files
  await w.save()
  io.out(`updated to v${version}: ${done.written.length} written, ${done.removed.length} removed`)
  return 0
}

// The regions a push needs: the changed lines of a text file, measured in the base version, or the
// whole path for new, deleted and binary files.
async function regionsFor(w: Workdir, remote: Remote, c: Change): Promise<string[]> {
  if (c.kind !== 'modified') return [c.path]
  const before = asText(await w.object(c.before!, remote))
  const now = await w.read(c.path)
  const after = now === null ? null : asText(now)
  if (before === null || after === null) return [c.path]
  const hs = lineHunks(before, after)
  const out: string[] = []
  for (let i = 0; i + 3 < hs.length; i += 4) out.push(lineRegion(c.path, hs[i]!, hs[i + 1]!)!)
  return out.length === 0 ? [c.path] : out
}

function explainBorrow(r: { status: number; body: any }, pointer: string, base: number): CliError {
  const reason = r.body?.reason
  if (reason === 'busy') {
    const who = [...(r.body.detail?.holders ?? []), ...(r.body.detail?.waiting ?? [])].map(
      (b: any) => `  ${b.region} is ${b.waiting ? 'waited for' : 'held'} by ${b.agent} (task ${b.task})`,
    )
    return new CliError(['someone else holds what you changed:', ...who, 'run `borrow push --wait` to wait for it to be returned.'].join('\n'))
  }
  if (reason === 'stale-base')
    return new CliError(
      `${r.body.detail?.region ?? 'a region you changed'} was changed on ${pointer} after v${base}, so your edit and theirs touch the same lines.\n` +
        'keep a copy of your edit, run `borrow restore <path>`, `borrow pull`, and make it again.',
    )
  if (reason === 'frozen') return new CliError(`${pointer} is frozen for ${r.body.detail?.region ?? 'these paths'}; try again after it is unfrozen`)
  if (reason === 'deadlock') return new CliError('waiting would deadlock with another task; push again later')
  if (reason === 'waiting') return new CliError('this working copy already waits for a borrow (is `borrow hold --wait` running?)')
  return refusal('borrow', r)
}

async function takeBorrows(io: Io, conn: Connection, task: string, pointer: string, base: number, regions: string[], wait: boolean) {
  const req = crypto.randomUUID()
  const targets = regions.map((region) => ({ pointer, region, base }))
  const r = await conn.send('borrow', { task, targets, kind: 'mut', wait }, req)
  if (r.status === 200) return
  if (r.status !== 202) throw explainBorrow(r, pointer, base)
  io.err(`waiting for ${(r.body.blockers ?? []).map((b: any) => `${b.region} (${b.agent})`).join(', ') || 'others'} to be returned...`)
  const e = await Promise.race([
    conn.next((e) => e.task === task && e.req === req && (e.event === 'granted' || e.event === 'refused')),
    io.interrupted.then(() => ({ event: 'interrupted' })),
  ])
  if (e.event === 'granted') return
  if (e.event === 'interrupted') {
    await conn.send('cancel', { task, wait: r.body.wait })
    throw new CliError('stopped waiting', 130)
  }
  if (e.event === 'connection-closed') throw new CliError('the connection to the server was lost while waiting')
  throw explainBorrow({ status: 409, body: { reason: e.reason, detail: e.detail } }, pointer, base)
}

const reasons: Record<string, string> = {
  'stale-path': 'a file you replaced, added or deleted as a whole was changed on the server after your version; run `borrow pull` and push again',
  uncovered: 'some changes were not covered by your borrows (the file may have changed while pushing); push again',
  'dependency-changed': 'a file you read was changed by someone else; run `borrow pull` and push again',
  'check-failed': 'a required check failed for the new tree',
  expired: 'the task lease ran out while waiting',
  'no-changes': 'the server already has these changes',
  'missing-object': 'the server is missing uploaded content; push again',
}

async function push(io: Io, argv: string[]) {
  const p = parse(argv, ['-m', '--message'], ['--wait'])
  if (p.args.length > 0) throw new CliError('usage: borrow push [-m <message>] [--wait]', 2)
  const message = flag(p, '-m', '--message')
  const wait = flag(p, '--wait') === true
  const w = await Workdir.find(io.cwd)
  const { pointer, version: base, task } = w.state
  const { files: local } = await w.scan()
  const ch = changes(w.state.files, local)
  if (ch.length === 0) {
    io.out('nothing to push')
    return 0
  }
  const remote = await remoteOf(io, w.state.url)
  const needed = (await Promise.all(ch.map((c) => regionsFor(w, remote, c)))).flat()
  const pushed: Files = { ...local }
  const outcome = await withConnection(remote, async (conn) => {
    const info = await conn.must<{ borrows: { pointer: string; kind: string; region: string; base: number }[] }>('open', { task })
    const stop = keepAlive(conn, task)
    let borrowed = false
    try {
      const { version: current } = await conn.must<{ version: number }>('pointer', { pointer })
      // Regions already held (by `borrow hold`) are not borrowed again.
      const held = info.borrows.filter((b) => b.pointer === pointer && b.kind === 'mut' && b.base === base && current === base)
      const missing = needed.filter((r) => !held.some((h) => covers(h.region, r)))
      if (missing.length > 0) {
        await takeBorrows(io, conn, task, pointer, base, missing, wait)
        borrowed = true
      }
      const edits: Record<string, string | null> = {}
      for (const c of ch) {
        if (c.kind === 'deleted') {
          edits[c.path] = null
          continue
        }
        const data = await w.read(c.path)
        if (data === null) throw new CliError(`${c.path} disappeared while pushing`)
        edits[c.path] = await remote.put(data)
        pushed[c.path] = edits[c.path]!
        await w.cache(edits[c.path]!, data)
      }
      for (const c of ch) if (c.kind === 'deleted') delete pushed[c.path]
      const op = crypto.randomUUID()
      const r = await conn.send('integrate', { task, op, pointer, base, changes: edits, ...(typeof message === 'string' ? { message } : {}) })
      let out = r.body
      if (r.status === 202) {
        io.err(`waiting for ${out.reason === 'frozen' ? 'the freeze to be lifted or an approval' : 'required checks'} (pending ${out.pending})...`)
        const e = await Promise.race([conn.next((e) => e.event === 'settled' && e.op === op), io.interrupted.then(() => ({ event: 'interrupted' }))])
        if (e.event === 'interrupted') throw new CliError('stopped waiting; the integration stays queued until the task lease runs out', 130)
        if (e.event === 'connection-closed') throw new CliError('the connection to the server was lost while waiting')
        out = e.outcome
      } else if (r.status !== 200 && r.status !== 409) throw refusal('integrate', r)
      if (out.status !== 'integrated') {
        if (borrowed) await conn.send('release', { task, pointer })
        throw new CliError(`the push was refused: ${reasons[out.reason] ?? out.reason}${out.detail ? ` ${JSON.stringify(out.detail)}` : ''}`)
      }
      const version = out.versions[pointer] as number
      return { version, files: await versionFiles(conn, version) }
    } finally {
      stop()
    }
  })
  const done = await checkout(w, remote, outcome.files, pushed)
  w.state.version = outcome.version
  w.state.files = outcome.files
  await w.save()
  io.out(`pushed ${ch.length} file(s) to ${pointer}: v${base} -> v${outcome.version}`)
  if (done.written.length + done.removed.length > 0) io.out(`also brought in ${done.written.length + done.removed.length} file(s) that others had changed`)
  return 0
}

async function hold(io: Io, argv: string[]) {
  const p = parse(argv, [], ['--wait'])
  if (p.args.length === 0) throw new CliError('usage: borrow hold <path>[#L<from>-<to>]... [--wait]', 2)
  const w = await Workdir.find(io.cwd)
  const regions = p.args.map((a) => {
    const hash = a.indexOf('#')
    const [file, lines] = hash < 0 ? [a, ''] : [a.slice(0, hash), a.slice(hash)]
    const rel = relativePaths(w, io, [file])[0]!
    const region = normalizeRegion(`${rel}${lines}`)
    if (region === undefined || regionPath(region) === undefined) throw new CliError(`not a region: ${a}`, 2)
    return region
  })
  const { pointer, version: base, task } = w.state
  const remote = await remoteOf(io, w.state.url)
  return withConnection(remote, async (conn) => {
    await conn.must('open', { task })
    const stop = keepAlive(conn, task)
    try {
      await takeBorrows(io, conn, task, pointer, base, regions, flag(p, '--wait') === true)
      io.out(`holding ${regions.join(', ')} on ${pointer} (from v${base}); edit, then run \`borrow push\`. Ctrl-C returns them.`)
      const off = conn.on((e) => {
        if (e.task !== task) return
        if (e.event === 'revoked') io.err(`${e.region} was taken back (${e.why})`)
        if (e.event === 'frozen') io.err(`${e.pointer} was frozen`)
      })
      try {
        for (;;) {
          const tick = new Promise<'tick'>((ok) => setTimeout(() => ok('tick'), 1000))
          const why = await Promise.race([tick, io.interrupted.then(() => 'stop' as const)])
          if (why === 'stop') {
            await conn.send('release', { task, pointer })
            io.out('returned the borrows')
            return 0
          }
          const r = await conn.send<{ borrows: unknown[] }>('task', { task })
          if (r.status === 0) throw new CliError('the connection to the server was lost; the borrows end when the lease runs out')
          if (r.status === 200 && r.body.borrows.length === 0) {
            io.out('nothing is held any more (pushed or taken back)')
            return 0
          }
        }
      } finally {
        off()
      }
    } finally {
      stop()
    }
  })
}

async function restore(io: Io, argv: string[]) {
  const p = parse(argv, [], [])
  if (p.args.length === 0) throw new CliError('usage: borrow restore <path>...', 2)
  const w = await Workdir.find(io.cwd)
  const only = relativePaths(w, io, p.args)
  const { files } = await w.scan()
  let remote: Remote | null = null
  let n = 0
  for (const c of changes(w.state.files, files)) {
    if (!underAny(c.path, only)) continue
    if (c.kind === 'added') {
      io.err(`left ${c.path} alone: it is not in v${w.state.version}`)
      continue
    }
    await w.write(c.path, await w.object(c.before!, (remote ??= await remoteOf(io, w.state.url))))
    n++
  }
  io.out(`restored ${n} file(s) to v${w.state.version}`)
  return 0
}

interface VersionInfo {
  id: number
  parent: number | null
  agent: string | null
  task: string | null
  at: number
  message?: string | null
}

async function log(io: Io, argv: string[]) {
  const p = parse(argv, ['-n'], [])
  const limit = Number(flag(p, '-n') ?? 20)
  if (!Number.isInteger(limit) || limit < 1) throw new CliError('-n takes a positive number', 2)
  const w = await Workdir.find(io.cwd)
  const remote = await remoteOf(io, w.state.url)
  await withConnection(remote, async (c) => {
    let v: number | null = (await c.must<{ version: number }>('pointer', { pointer: w.state.pointer })).version
    for (let i = 0; i < limit && v !== null; i++) {
      const info: VersionInfo = await c.must<VersionInfo>('version', { version: v })
      const when = new Date(info.at).toISOString().slice(0, 16).replace('T', ' ')
      const what = info.message ?? (info.task ? `(task ${info.task})` : '(initial version)')
      io.out(`${info.id === w.state.version ? '*' : ' '} v${info.id}  ${when}Z  ${info.agent ?? '-'}  ${what}`)
      v = info.parent
    }
  })
  return 0
}

async function pointers(io: Io, argv: string[]) {
  parse(argv, [], [])
  const w = await Workdir.find(io.cwd)
  const remote = await remoteOf(io, w.state.url)
  const list = await withConnection(remote, (c) => c.must<{ name: string; version: number; tags: string[]; freeze: unknown }[]>('pointers'))
  for (const ptr of list)
    io.out(
      `${ptr.name === w.state.pointer ? '*' : ' '} ${ptr.name}  v${ptr.version}${ptr.tags.length ? `  [${ptr.tags.join(', ')}]` : ''}${ptr.freeze ? '  (frozen)' : ''}`,
    )
  return 0
}

async function switchTo(io: Io, argv: string[]) {
  const p = parse(argv, [], [])
  if (p.args.length !== 1) throw new CliError('usage: borrow switch <pointer>', 2)
  const w = await Workdir.find(io.cwd)
  const { files: local } = await w.scan()
  if (changes(w.state.files, local).length > 0) throw new CliError('the working copy has changes; push or restore them before switching')
  const remote = await remoteOf(io, w.state.url)
  const pointer = p.args[0]!
  const { version, files } = await withConnection(remote, async (c) => {
    const { version } = await c.must<{ version: number }>('pointer', { pointer })
    return { version, files: await versionFiles(c, version) }
  })
  await checkout(w, remote, files, w.state.files)
  w.state = { ...w.state, pointer, version, files }
  await w.save()
  io.out(`switched to ${pointer} at v${version}`)
  return 0
}

async function remoteCmd(io: Io, argv: string[]) {
  const p = parse(argv, [], [])
  const w = await Workdir.find(io.cwd)
  if (p.args.length === 0) {
    io.out(w.state.url)
    return 0
  }
  if (p.args[0] === 'set-url' && p.args.length === 2) {
    w.state.url = parseAddress(p.args[1]!).url
    await w.save()
    io.out(w.state.url)
    return 0
  }
  throw new CliError('usage: borrow remote [set-url <repo-url>]', 2)
}

export const commands: Record<string, (io: Io, argv: string[]) => Promise<number>> = {
  login,
  init,
  clone,
  status,
  diff,
  pull,
  push,
  hold,
  restore,
  log,
  pointers,
  switch: switchTo,
  remote: remoteCmd,
}
