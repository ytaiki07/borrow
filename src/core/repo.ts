import type { Caller, Host, Peer, Role } from './host.ts'
import { asText, isHash, isRepoName, Store, treeHash, type Files } from './objects.ts'
import {
  covers,
  lineCount,
  lineHunks,
  lineRegion,
  mapRange,
  normalizeRegion,
  overlaps,
  regionLines,
  regionPath,
  splice,
  touchesInside,
} from './regions.ts'

export type { Caller, Role } from './host.ts'

type Kind = 'mut' | 'shared'

interface Borrow {
  id: number
  task: string
  agent: string
  pointer: string
  kind: Kind
  path: string
  start: number | null
  end: number | null
  base: number
  bstart: number | null
  bend: number | null
  blob: string | null
  since: number
  frozen_ms: number
  stale: number
}

interface Freeze {
  pointer: string
  paths: string
  borrow: 'allow' | 'reject'
  until: number | null
  since: number
}

interface Target {
  pointer?: string
  tag?: string
  region: string
  base?: number
}

interface Resolved {
  pointer: string
  region: string
  base?: number
}

type Row = Omit<Borrow, 'id' | 'frozen_ms' | 'stale'>

interface Wait {
  id: number
  req: string | null
  task: string
  agent: string
  targets: string
  at: number
}

interface Blocker {
  pointer: string
  region: string
  task: string
  agent: string
  waiting: boolean
}

interface Part {
  pointer: string
  base: number
  changes: Record<string, string | null>
  message?: string
}

const MAX_MESSAGE_LENGTH = 4096

// Repositories created before versions had a message gain the column here; the statement fails harmlessly once it exists.
const MIGRATIONS = [`ALTER TABLE versions ADD COLUMN message TEXT`]

interface Pending {
  id: number
  op: string
  task: string
  agent: string
  parts: string
  reason: string
  trees: string
  approved: number
}

type Outcome =
  | { status: 'integrated'; versions: Record<string, number> }
  | { status: 'queued'; reason: 'frozen' | 'checks'; pending: number; trees: Record<string, string> }
  | { status: 'rejected'; reason: string; detail?: unknown }

interface Plan {
  pointer: string
  from: number
  fromFiles: Files
  files: Files
  tree: string
  changed: Map<string, { before?: string; after?: string }>
}

const SYS_FREEZE = 'sys:freeze'

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    readonly detail?: unknown,
  ) {
    super(reason)
  }
}

const now = () => Temporal.Now.instant().epochMilliseconds

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS trees (hash TEXT PRIMARY KEY, files TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS versions (id INTEGER PRIMARY KEY AUTOINCREMENT, parent INTEGER, tree TEXT NOT NULL, task TEXT, agent TEXT, at INTEGER NOT NULL, message TEXT)`,
  `CREATE TABLE IF NOT EXISTS pointers (name TEXT PRIMARY KEY, version INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tags (pointer TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (pointer, tag))`,
  `CREATE TABLE IF NOT EXISTS freezes (pointer TEXT PRIMARY KEY, paths TEXT NOT NULL, borrow TEXT NOT NULL, until INTEGER, since INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS conditions (target TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (target, name))`,
  `CREATE TABLE IF NOT EXISTS checks (tree TEXT NOT NULL, name TEXT NOT NULL, passed INTEGER NOT NULL, PRIMARY KEY (tree, name))`,
  `CREATE TABLE IF NOT EXISTS tasks (task TEXT PRIMARY KEY, agent TEXT NOT NULL, lease_until INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS borrows (id INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, agent TEXT NOT NULL, pointer TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, start INTEGER, "end" INTEGER, base INTEGER NOT NULL, bstart INTEGER, bend INTEGER, blob TEXT, since INTEGER NOT NULL, frozen_ms INTEGER NOT NULL DEFAULT 0, stale INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY AUTOINCREMENT, op TEXT NOT NULL UNIQUE, task TEXT NOT NULL, agent TEXT NOT NULL, parts TEXT NOT NULL, reason TEXT NOT NULL, trees TEXT NOT NULL, approved INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS ops (op TEXT PRIMARY KEY, outcome TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS waits (id INTEGER PRIMARY KEY AUTOINCREMENT, req TEXT UNIQUE, task TEXT NOT NULL UNIQUE, agent TEXT NOT NULL, targets TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)`,
]

const regionOf = (b: Pick<Borrow, 'path' | 'start' | 'end'>) =>
  b.start === null || b.end === null ? b.path : lineRegion(b.path, b.start, b.end)!

export type Admission = { ok: true } | { ok: false; status: number; reason: string }

export class Repo {
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly host: Host) {
    for (const statement of SCHEMA) this.sql.exec(statement)
    for (const statement of MIGRATIONS) {
      try {
        this.sql.exec(statement)
      } catch {}
    }
  }

  private get sql() {
    return this.host.sql
  }

  private get leaseMs() {
    return this.host.settings.leaseMs
  }

  private get maxBorrowMs() {
    return this.host.settings.maxBorrowMs
  }

  get name(): string | undefined {
    return this.row<{ value: string }>(`SELECT value FROM meta WHERE key = 'name'`)?.value
  }

  private get store(): Store {
    const name = this.name
    if (!name) throw new Error('the repository does not know its name')
    return new Store(this.host.bucket, name)
  }

  admit(name: string): Admission {
    if (!isRepoName(name)) return { ok: false, status: 400, reason: 'bad-repository-name' }
    const known = this.name
    if (known && known !== name) return { ok: false, status: 409, reason: 'repository-name-mismatch' }
    if (!known) this.sql.exec(`INSERT INTO meta (key, value) VALUES ('name', ?)`, name)
    return { ok: true }
  }

  idle(): Promise<void> {
    return this.chain.then(() => undefined)
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  private rows<T>(query: string, ...args: unknown[]): T[] {
    return this.sql.exec(query, ...args).toArray() as T[]
  }

  private row<T>(query: string, ...args: unknown[]): T | undefined {
    return this.rows<T>(query, ...args)[0]
  }

  private log(kind: string, data: unknown) {
    this.sql.exec(`INSERT INTO log (at, kind, data) VALUES (?, ?, ?)`, now(), kind, JSON.stringify(data))
  }

  private notify(agent: string, message: unknown) {
    for (const peer of this.host.peers(agent)) {
      try {
        peer.send(JSON.stringify(message))
      } catch {}
    }
  }

  async receive(peer: Peer, message: string | ArrayBuffer | Uint8Array) {
    if (message === 'ping') {
      peer.send('pong')
      return
    }
    const caller = peer.caller
    const msg = typeof message === 'string' ? parseJson(message) : null
    const req = msg && typeof msg === 'object' && typeof (msg as { req?: unknown }).req === 'string' ? (msg as { req: string }).req : null
    const reply = (status: number, body: unknown) => peer.send(JSON.stringify({ type: 'reply', req, status, body }))
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return reply(400, { reason: 'bad-message' })
    try {
      const [status, body] = await this.serial(async () => {
        await this.sweep()
        const result = await this.message(caller, msg as Record<string, unknown>, peer)
        await this.grant()
        this.schedule()
        return result
      })
      reply(status, body)
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      reply(e.status, { reason: e.reason, detail: e.detail })
    }
  }

  async alarm() {
    await this.serial(async () => {
      await this.sweep()
      await this.drain()
      await this.grant()
      this.schedule()
    })
  }

  private need(caller: Caller, ...roles: Role[]) {
    if (caller.role !== 'admin' && !roles.includes(caller.role)) throw new Refusal(403, 'forbidden')
  }

  private async message(caller: Caller, m: Record<string, unknown>, from: Peer): Promise<[number, unknown]> {
    const ok = (body: unknown): [number, unknown] => [200, body]
    switch (m.type) {
      case 'init':
        this.need(caller)
        return ok(await this.init(str(m.pointer, 'pointer'), files(m.files)))
      case 'pointers':
        return ok(this.listPointers(m.tag === undefined ? null : str(m.tag, 'tag')))
      case 'createPointer':
        this.need(caller)
        return ok(this.createPointer(str(m.name, 'name'), m.from))
      case 'pointer':
        return ok(this.pointerInfo(str(m.pointer, 'pointer')))
      case 'move':
        this.need(caller)
        return ok(await this.move(str(m.pointer, 'pointer'), num(m.expect, 'expect'), num(m.to, 'to'), m.approved === true))
      case 'tag':
      case 'untag':
        this.need(caller)
        return ok(this.tag(str(m.pointer, 'pointer'), str(m.tag, 'tag'), m.type === 'tag'))
      case 'freeze':
        this.need(caller)
        return ok(this.freeze(str(m.pointer, 'pointer'), m))
      case 'unfreeze':
        this.need(caller)
        return ok(await this.unfreeze(str(m.pointer, 'pointer')))
      case 'condition':
        this.need(caller)
        return ok(this.condition(m))
      case 'version':
        return ok(this.version(num(m.version, 'version')))
      case 'tree': {
        const hash = str(m.hash, 'hash')
        return ok({ hash, files: this.treeFiles(hash) })
      }
      case 'log':
        return ok(this.rows(`SELECT seq, at, kind, data FROM log WHERE seq > ? ORDER BY seq`, m.after === undefined ? 0 : num(m.after, 'after')))
      case 'pending':
        this.need(caller, 'checker')
        return ok(this.listPending())
      case 'check':
        this.need(caller, 'checker')
        return ok(await this.postCheck(m))
      case 'approve':
        this.need(caller)
        return ok(await this.approve(num(m.pending, 'pending')))
      case 'gc':
        this.need(caller)
        return ok(await this.gc(m.graceMs === undefined ? this.host.settings.gcGraceMs : num(m.graceMs, 'graceMs')))
      case 'destroy':
        this.need(caller)
        if (m.confirm !== 'destroy') throw new Refusal(400, 'confirm-required')
        return ok(await this.destroy(from))
    }
    this.need(caller, 'agent')
    const task = str(m.task, 'task')
    switch (m.type) {
      case 'open':
        return ok(this.openTask(caller, task))
      case 'task':
        return ok(this.taskInfo(caller, task))
      case 'heartbeat':
        return ok(this.heartbeat(caller, task))
      case 'borrow':
        return this.borrow(caller, task, m)
      case 'cancel':
        return ok(this.cancelWait(caller, task, num(m.wait, 'wait')))
      case 'release':
        return ok(this.release(caller, task, m))
      case 'integrate': {
        const outcome = await this.integrate(caller, task, m)
        return [outcome.status === 'rejected' ? 409 : outcome.status === 'queued' ? 202 : 200, outcome]
      }
      default:
        throw new Refusal(400, 'bad-message')
    }
  }

  private async gc(graceMs: number) {
    if (graceMs < 0) throw new Refusal(400, 'bad-graceMs')
    const t = now()
    const keep = new Set(this.rows<{ tree: string }>(`SELECT tree FROM versions`).map((r) => r.tree))
    const referenced = new Set<string>()
    for (const p of this.rows<Pending>(`SELECT * FROM pending`)) {
      for (const tree of Object.values(JSON.parse(p.trees) as Record<string, string>)) keep.add(tree)
      for (const part of JSON.parse(p.parts) as Part[]) for (const h of Object.values(part.changes)) if (h !== null) referenced.add(h)
    }
    let trees = 0
    this.host.transaction(() => {
      for (const { hash } of this.rows<{ hash: string }>(`SELECT hash FROM trees`)) {
        if (keep.has(hash)) continue
        this.sql.exec(`DELETE FROM trees WHERE hash = ?`, hash)
        this.sql.exec(`DELETE FROM checks WHERE tree = ?`, hash)
        trees++
      }
    })
    for (const { files } of this.rows<{ files: string }>(`SELECT files FROM trees`))
      for (const h of Object.values(JSON.parse(files) as Files)) referenced.add(h)
    const doomed: string[] = []
    let kept = 0
    let freed = 0
    for await (const o of this.store.list()) {
      if (referenced.has(o.hash) || t - o.uploaded < graceMs) kept++
      else {
        doomed.push(o.hash)
        freed += o.size
      }
    }
    await this.store.delete(doomed)
    this.log('gc', { graceMs, objects: doomed.length, trees })
    return { deleted: doomed.length, kept, freedBytes: freed, trees }
  }

  private async destroy(from: Peer) {
    const store = this.store
    this.host.setAlarm(null)
    await this.host.wipe()
    for (const statement of SCHEMA) this.sql.exec(statement)
    this.sql.exec(`INSERT INTO meta (key, value) VALUES ('name', ?)`, store.repo)
    const all: string[] = []
    for await (const o of store.list()) all.push(o.hash)
    await store.delete(all)
    for (const peer of this.host.peers()) {
      try {
        peer.send(JSON.stringify({ event: 'destroyed' }))
        if (peer !== from) peer.close(1000, 'destroyed')
      } catch {}
    }
    return { destroyed: true, objects: all.length }
  }

  private files(version: number): Files {
    const v = this.row<{ tree: string }>(`SELECT tree FROM versions WHERE id = ?`, version)
    if (!v) throw new Refusal(404, 'no-such-version', { version })
    return this.treeFiles(v.tree)
  }

  private treeFiles(hash: string): Files {
    const t = this.row<{ files: string }>(`SELECT files FROM trees WHERE hash = ?`, hash)
    if (!t) throw new Refusal(404, 'no-such-tree', { hash })
    return JSON.parse(t.files) as Files
  }

  private async storeTree(files: Files): Promise<string> {
    const hash = await treeHash(files)
    this.sql.exec(`INSERT OR IGNORE INTO trees (hash, files) VALUES (?, ?)`, hash, JSON.stringify(files))
    return hash
  }

  private pointer(name: string): number {
    const p = this.row<{ version: number }>(`SELECT version FROM pointers WHERE name = ?`, name)
    if (!p) throw new Refusal(404, 'no-such-pointer', { pointer: name })
    return p.version
  }

  private tagsOf(pointer: string): string[] {
    return this.rows<{ tag: string }>(`SELECT tag FROM tags WHERE pointer = ? ORDER BY tag`, pointer).map((r) => r.tag)
  }

  private frozen(pointer: string): Freeze | undefined {
    return this.row<Freeze>(`SELECT * FROM freezes WHERE pointer = ?`, pointer)
  }

  private async init(pointer: string, files: Files) {
    if (this.row(`SELECT 1 FROM versions LIMIT 1`)) throw new Refusal(409, 'already-initialized')
    await this.requireObjects(Object.values(files))
    const tree = await this.storeTree(files)
    this.host.transaction(() => {
      this.sql.exec(`INSERT INTO versions (parent, tree, at) VALUES (NULL, ?, ?)`, tree, now())
      const id = this.row<{ id: number }>(`SELECT last_insert_rowid() AS id`)!.id
      this.sql.exec(`INSERT INTO pointers (name, version) VALUES (?, ?)`, pointer, id)
      this.log('init', { pointer, version: id, tree })
    })
    return this.pointerInfo(pointer)
  }

  private async requireObjects(hashes: string[]) {
    for (const h of new Set(hashes)) {
      if (!isHash(h)) throw new Refusal(400, 'bad-hash', { hash: h })
      if (!(await this.store.has(h))) throw new Refusal(400, 'missing-object', { hash: h })
    }
  }

  private pointerInfo(name: string) {
    const version = this.pointer(name)
    const f = this.frozen(name)
    return {
      name,
      version,
      tags: this.tagsOf(name),
      freeze: f ? { paths: JSON.parse(f.paths) as string[], borrow: f.borrow, until: f.until } : null,
    }
  }

  private listPointers(tag: string | null) {
    const names = tag
      ? this.rows<{ name: string }>(`SELECT pointer AS name FROM tags WHERE tag = ? ORDER BY pointer`, tag)
      : this.rows<{ name: string }>(`SELECT name FROM pointers ORDER BY name`)
    return names.map((r) => this.pointerInfo(r.name))
  }

  private createPointer(name: string, from: unknown) {
    if (!/^[A-Za-z0-9._/-]+$/.test(name)) throw new Refusal(400, 'bad-pointer-name')
    if (this.row(`SELECT 1 FROM pointers WHERE name = ?`, name)) throw new Refusal(409, 'pointer-exists')
    const version = typeof from === 'string' ? this.pointer(from) : typeof from === 'number' ? from : NaN
    if (!this.row(`SELECT 1 FROM versions WHERE id = ?`, version)) throw new Refusal(404, 'no-such-version', { version: from })
    this.sql.exec(`INSERT INTO pointers (name, version) VALUES (?, ?)`, name, version)
    this.log('pointer', { pointer: name, version })
    return this.pointerInfo(name)
  }

  private tag(pointer: string, tag: string, on: boolean) {
    this.pointer(pointer)
    if (tag.startsWith('sys:')) throw new Refusal(400, 'reserved-tag')
    if (on) this.sql.exec(`INSERT OR IGNORE INTO tags (pointer, tag) VALUES (?, ?)`, pointer, tag)
    else this.sql.exec(`DELETE FROM tags WHERE pointer = ? AND tag = ?`, pointer, tag)
    this.log(on ? 'tag' : 'untag', { pointer, tag })
    return this.pointerInfo(pointer)
  }

  private freeze(pointer: string, body: Record<string, unknown>) {
    this.pointer(pointer)
    if (this.frozen(pointer)) throw new Refusal(409, 'already-frozen')
    const paths = body.paths === undefined ? [''] : strings(body.paths, 'paths').map((s) => pathRegion(s))
    const borrow = body.borrow ?? 'allow'
    if (borrow !== 'allow' && borrow !== 'reject') throw new Refusal(400, 'bad-borrow-policy')
    const until = body.until === undefined ? null : instantMs(body.until)
    this.host.transaction(() => {
      this.sql.exec(
        `INSERT INTO freezes (pointer, paths, borrow, until, since) VALUES (?, ?, ?, ?, ?)`,
        pointer,
        JSON.stringify(paths),
        borrow,
        until,
        now(),
      )
      this.sql.exec(`INSERT OR IGNORE INTO tags (pointer, tag) VALUES (?, ?)`, pointer, SYS_FREEZE)
      this.log('freeze', { pointer, paths, borrow, until })
    })
    for (const agent of this.agentsOn(pointer)) this.notify(agent, { event: 'frozen', pointer, paths })
    return this.pointerInfo(pointer)
  }

  private async unfreeze(pointer: string) {
    const f = this.frozen(pointer)
    if (!f) throw new Refusal(409, 'not-frozen')
    this.thaw(f)
    await this.drain()
    return this.pointerInfo(pointer)
  }

  private thaw(f: Freeze) {
    const t = now()
    this.host.transaction(() => {
      this.sql.exec(
        `UPDATE borrows SET frozen_ms = frozen_ms + (? - MAX(since, ?)) WHERE pointer = ?`,
        t,
        f.since,
        f.pointer,
      )
      this.sql.exec(`DELETE FROM freezes WHERE pointer = ?`, f.pointer)
      this.sql.exec(`DELETE FROM tags WHERE pointer = ? AND tag = ?`, f.pointer, SYS_FREEZE)
      this.log('unfreeze', { pointer: f.pointer })
    })
    for (const agent of this.agentsOn(f.pointer)) this.notify(agent, { event: 'unfrozen', pointer: f.pointer })
  }

  private agentsOn(pointer: string): string[] {
    return this.rows<{ agent: string }>(`SELECT DISTINCT agent FROM borrows WHERE pointer = ?`, pointer).map((r) => r.agent)
  }

  private condition(body: Record<string, unknown>) {
    const target =
      typeof body.pointer === 'string' ? `pointer:${body.pointer}` : typeof body.tag === 'string' ? `tag:${body.tag}` : null
    if (!target) throw new Refusal(400, 'bad-condition')
    const name = str(body.check, 'check')
    if (body.remove === true) this.sql.exec(`DELETE FROM conditions WHERE target = ? AND name = ?`, target, name)
    else this.sql.exec(`INSERT OR IGNORE INTO conditions (target, name) VALUES (?, ?)`, target, name)
    this.log('condition', { target, name, remove: body.remove === true })
    return { conditions: this.rows(`SELECT target, name FROM conditions ORDER BY target, name`) }
  }

  private requiredChecks(pointer: string): string[] {
    const targets = [`pointer:${pointer}`, ...this.tagsOf(pointer).map((t) => `tag:${t}`)]
    const names = new Set<string>()
    for (const t of targets) for (const r of this.rows<{ name: string }>(`SELECT name FROM conditions WHERE target = ?`, t)) names.add(r.name)
    return [...names].sort()
  }

  private checkState(pointer: string, tree: string): { missing: string[]; failed: string[] } {
    const missing: string[] = []
    const failed: string[] = []
    for (const name of this.requiredChecks(pointer)) {
      const c = this.row<{ passed: number }>(`SELECT passed FROM checks WHERE tree = ? AND name = ?`, tree, name)
      if (!c) missing.push(name)
      else if (!c.passed) failed.push(name)
    }
    return { missing, failed }
  }

  private version(id: number) {
    const v = this.row<{ id: number; parent: number | null; tree: string; task: string | null; agent: string | null; at: number; message: string | null }>(
      `SELECT * FROM versions WHERE id = ?`,
      id,
    )
    if (!v) throw new Refusal(404, 'no-such-version', { version: id })
    return { ...v, files: this.treeFiles(v.tree) }
  }

  private openTask(caller: Caller, task: string) {
    const t = this.row<{ agent: string }>(`SELECT agent FROM tasks WHERE task = ?`, task)
    if (t && t.agent !== caller.name) throw new Refusal(409, 'task-owned-by-another-agent')
    this.sql.exec(
      `INSERT INTO tasks (task, agent, lease_until) VALUES (?, ?, ?) ON CONFLICT (task) DO UPDATE SET lease_until = excluded.lease_until`,
      task,
      caller.name,
      now() + this.leaseMs,
    )
    if (!t) this.log('open', { task, agent: caller.name })
    return this.taskInfo(caller, task)
  }

  private ownTask(caller: Caller, task: string) {
    const t = this.row<{ agent: string; lease_until: number }>(`SELECT agent, lease_until FROM tasks WHERE task = ?`, task)
    if (!t) throw new Refusal(404, 'no-such-task')
    if (t.agent !== caller.name) throw new Refusal(403, 'not-your-task')
    return t
  }

  private heartbeat(caller: Caller, task: string) {
    this.touch(caller, task)
    return this.taskInfo(caller, task)
  }

  private touch(caller: Caller, task: string) {
    this.ownTask(caller, task)
    this.sql.exec(`UPDATE tasks SET lease_until = ? WHERE task = ?`, now() + this.leaseMs, task)
  }

  private taskInfo(caller: Caller, task: string) {
    const t = this.ownTask(caller, task)
    const borrows = this.rows<Borrow>(`SELECT * FROM borrows WHERE task = ? ORDER BY id`, task).map((b) => ({
      pointer: b.pointer,
      kind: b.kind,
      region: regionOf(b),
      base: b.base,
      stale: b.stale === 1,
    }))
    const pending = this.rows<Pending>(`SELECT * FROM pending WHERE task = ? ORDER BY id`, task).map((r) => ({ id: r.id, reason: r.reason }))
    const waits = this.rows<Wait>(`SELECT * FROM waits WHERE task = ?`, task).map((w) => ({
      id: w.id,
      req: w.req,
      targets: JSON.parse(w.targets) as Resolved[],
    }))
    return { task, agent: t.agent, leaseUntil: t.lease_until, borrows, pending, waits }
  }

  private expand(targets: Target[]): Resolved[] {
    const out: Resolved[] = []
    for (const t of targets) {
      const region = normalizeRegion(str(t.region, 'region'))
      if (region === undefined) throw new Refusal(400, 'bad-region', { region: t.region })
      if (typeof t.pointer === 'string') {
        this.pointer(t.pointer)
        out.push({ pointer: t.pointer, region, base: t.base })
      } else if (typeof t.tag === 'string') {
        const pointers = this.rows<{ pointer: string }>(`SELECT pointer FROM tags WHERE tag = ? ORDER BY pointer`, t.tag)
        if (pointers.length === 0) throw new Refusal(404, 'no-pointer-with-tag', { tag: t.tag })
        for (const p of pointers) out.push({ pointer: p.pointer, region })
      } else throw new Refusal(400, 'bad-target')
    }
    return out
  }

  private async text(hash: string | undefined): Promise<string | null> {
    if (hash === undefined) return null
    const data = await this.store.get(hash)
    if (!data) throw new Error(`object ${hash} is missing`)
    return asText(data)
  }

  private async borrow(caller: Caller, task: string, body: Record<string, unknown>): Promise<[number, unknown]> {
    this.touch(caller, task)
    const req = body.req === undefined ? null : str(body.req, 'req')
    if (req !== null) {
      const done = this.row<{ outcome: string }>(`SELECT outcome FROM ops WHERE op = ?`, `borrow:${task}:${req}`)
      if (done) return JSON.parse(done.outcome) as [number, unknown]
      const waiting = this.row<Wait>(`SELECT * FROM waits WHERE req = ?`, req)
      if (waiting && waiting.task === task) return [202, { status: 'waiting', wait: waiting.id, req }]
      // A req names one request of one task; another task's wait must not answer for it.
      if (waiting) throw new Refusal(409, 'req-in-use')
    }
    if (this.row(`SELECT 1 FROM waits WHERE task = ?`, task)) throw new Refusal(409, 'waiting')
    const kind = body.kind ?? 'mut'
    if (kind !== 'mut' && kind !== 'shared') throw new Refusal(400, 'bad-kind')
    if (kind === 'shared' && body.wait === true) throw new Refusal(400, 'shared-never-waits')
    if (!Array.isArray(body.targets) || body.targets.length === 0) throw new Refusal(400, 'bad-targets')
    const targets = this.expand(body.targets as Target[])
    const rows = await this.resolve(task, caller.name, kind, targets)
    const graph = kind === 'mut' ? await this.waitGraph() : []
    const blockers = kind === 'mut' ? this.blockersOf(task, rows, graph) : []
    if (blockers.length === 0) {
      this.insertRows(rows)
      return this.remember(task, req, [200, this.taskInfo(caller, task)])
    }
    if (body.wait !== true) throw new Refusal(409, 'busy', { holders: blockers.filter((b) => !b.waiting), waiting: blockers.filter((b) => b.waiting) })
    if (this.reaches(new Set(blockers.map((b) => b.task)), task, graph))
      throw new Refusal(409, 'deadlock', { blockers })
    this.sql.exec(
      `INSERT INTO waits (req, task, agent, targets, at) VALUES (?, ?, ?, ?, ?)`,
      req,
      task,
      caller.name,
      JSON.stringify(targets.map((t) => ({ ...t, base: t.base ?? this.pointer(t.pointer) }))),
      now(),
    )
    const id = this.row<{ id: number }>(`SELECT last_insert_rowid() AS id`)!.id
    this.log('wait', { task, wait: id, regions: rows.map((r) => `${r.pointer}:${regionOf(r)}`) })
    return [202, { status: 'waiting', wait: id, req, blockers }]
  }

  private rememberOutcome(task: string, op: string, outcome: Outcome) {
    this.sql.exec(`INSERT OR REPLACE INTO ops (op, outcome) VALUES (?, ?)`, opKey(task, op), JSON.stringify(outcome))
    this.sql.exec(`INSERT OR IGNORE INTO ops (op, outcome) VALUES (?, ?)`, opOwnerKey(op), task)
  }

  private remember(task: string, req: string | null, outcome: [number, unknown]): [number, unknown] {
    if (req !== null) this.sql.exec(`INSERT OR REPLACE INTO ops (op, outcome) VALUES (?, ?)`, `borrow:${task}:${req}`, JSON.stringify(outcome))
    return outcome
  }

  private async resolve(task: string, agent: string, kind: Kind, targets: Resolved[]): Promise<Row[]> {
    const rows: Row[] = []
    for (const t of targets) {
      const current = this.pointer(t.pointer)
      const base = t.base ?? current
      const path = regionPath(t.region)!
      const lines = regionLines(t.region)
      const baseFiles = this.files(base)
      const row = { task, agent, pointer: t.pointer, kind, path, base, since: now() } as const
      if (kind === 'shared') {
        rows.push({ ...row, start: null, end: null, bstart: null, bend: null, blob: baseFiles[path] ?? null })
        continue
      }
      const f = this.frozen(t.pointer)
      if (f && f.borrow === 'reject' && (JSON.parse(f.paths) as string[]).some((fp) => overlaps(fp, t.region)))
        throw new Refusal(409, 'frozen', { pointer: t.pointer, region: t.region })
      if (!lines) {
        if (base !== current && baseFiles[path] !== this.files(current)[path])
          throw new Refusal(409, 'stale-base', { pointer: t.pointer, region: t.region })
        rows.push({ ...row, start: null, end: null, bstart: null, bend: null, blob: null })
        continue
      }
      const baseText = await this.text(baseFiles[path])
      if (baseText === null) throw new Refusal(409, 'not-lineable', { pointer: t.pointer, path })
      const [bstart, bend] = lines
      if (bend! > lineCount(baseText)) throw new Refusal(409, 'out-of-range', { region: t.region })
      let cur: number[] | undefined = [bstart!, bend!]
      if (base !== current) {
        const curText = await this.text(this.files(current)[path])
        if (curText === null) throw new Refusal(409, 'stale-base', { pointer: t.pointer, region: t.region })
        const hunks = lineHunks(baseText, curText)
        cur = touchesInside(hunks, bstart!, bend!) ? undefined : mapRange(bstart!, bend!, hunks, false)
        if (!cur) throw new Refusal(409, 'stale-base', { pointer: t.pointer, region: t.region })
      }
      rows.push({ ...row, start: cur[0]!, end: cur[1]!, bstart: bstart!, bend: bend!, blob: null })
    }
    if (kind === 'mut')
      rows.forEach((r, i) => {
        rows.slice(0, i).forEach((o) => {
          if (o.pointer === r.pointer && overlaps(regionOf(o), regionOf(r))) throw new Refusal(400, 'overlapping-targets')
        })
      })
    return rows
  }

  private async waitGraph(): Promise<{ wait: Wait; rows: Row[] }[]> {
    const out: { wait: Wait; rows: Row[] }[] = []
    for (const w of this.rows<Wait>(`SELECT * FROM waits ORDER BY id`)) {
      try {
        out.push({ wait: w, rows: await this.resolve(w.task, w.agent, 'mut', JSON.parse(w.targets) as Resolved[]) })
      } catch (e) {
        if (!(e instanceof Refusal)) throw e
      }
    }
    return out
  }

  private blockersOf(task: string, rows: Row[], earlier: { wait: Wait; rows: Row[] }[]): Blocker[] {
    const out: Blocker[] = []
    const held = this.rows<Borrow>(`SELECT * FROM borrows WHERE kind = 'mut' AND task != ?`, task)
    for (const r of rows) {
      const region = regionOf(r)
      for (const h of held)
        if (h.pointer === r.pointer && overlaps(regionOf(h), region))
          out.push({ pointer: h.pointer, region: regionOf(h), task: h.task, agent: h.agent, waiting: false })
      for (const e of earlier)
        if (e.wait.task !== task)
          for (const w of e.rows)
            if (w.pointer === r.pointer && overlaps(regionOf(w), region))
              out.push({ pointer: w.pointer, region: regionOf(w), task: w.task, agent: w.agent, waiting: true })
    }
    return out
  }

  private reaches(from: Set<string>, target: string, graph: { wait: Wait; rows: Row[] }[]): boolean {
    const seen = new Set<string>()
    const stack = [...from]
    while (stack.length > 0) {
      const t = stack.pop()!
      if (t === target) return true
      if (seen.has(t)) continue
      seen.add(t)
      const i = graph.findIndex((g) => g.wait.task === t)
      if (i < 0) continue
      for (const b of this.blockersOf(t, graph[i]!.rows, graph.slice(0, i))) stack.push(b.task)
    }
    return false
  }

  private insertRows(rows: Row[]) {
    this.host.transaction(() => {
      for (const r of rows) {
        this.sql.exec(
          `INSERT INTO borrows (task, agent, pointer, kind, path, start, "end", base, bstart, bend, blob, since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.task,
          r.agent,
          r.pointer,
          r.kind,
          r.path,
          r.start,
          r.end,
          r.base,
          r.bstart,
          r.bend,
          r.blob,
          r.since,
        )
        this.log('borrow', { task: r.task, agent: r.agent, pointer: r.pointer, kind: r.kind, region: regionOf(r), base: r.base })
      }
    })
  }

  private async grant() {
    const earlier: { wait: Wait; rows: Row[] }[] = []
    for (const w of this.rows<Wait>(`SELECT * FROM waits ORDER BY id`)) {
      let rows: Row[]
      try {
        rows = await this.resolve(w.task, w.agent, 'mut', JSON.parse(w.targets) as Resolved[])
      } catch (e) {
        if (!(e instanceof Refusal)) throw e
        this.sql.exec(`DELETE FROM waits WHERE id = ?`, w.id)
        this.remember(w.task, w.req, [e.status, { reason: e.reason, detail: e.detail }])
        this.log('refuse', { task: w.task, wait: w.id, reason: e.reason })
        this.notify(w.agent, { event: 'refused', task: w.task, wait: w.id, req: w.req, reason: e.reason, detail: e.detail })
        continue
      }
      if (this.blockersOf(w.task, rows, earlier).length > 0) {
        earlier.push({ wait: w, rows })
        continue
      }
      this.sql.exec(`DELETE FROM waits WHERE id = ?`, w.id)
      this.insertRows(rows)
      const info = this.taskInfo({ role: 'agent', name: w.agent }, w.task)
      this.remember(w.task, w.req, [200, info])
      this.log('grant', { task: w.task, wait: w.id })
      this.notify(w.agent, { event: 'granted', task: w.task, wait: w.id, req: w.req, borrows: info.borrows })
    }
  }

  private cancelWait(caller: Caller, task: string, id: number) {
    this.ownTask(caller, task)
    const w = this.row<Wait>(`SELECT * FROM waits WHERE id = ? AND task = ?`, id, task)
    if (!w) throw new Refusal(404, 'no-such-wait')
    this.sql.exec(`DELETE FROM waits WHERE id = ?`, id)
    this.remember(task, w.req, [409, { reason: 'cancelled' }])
    this.log('cancel', { task, wait: id })
    return this.taskInfo(caller, task)
  }

  private release(caller: Caller, task: string, body: Record<string, unknown>) {
    this.touch(caller, task)
    const pointer = typeof body.pointer === 'string' ? body.pointer : null
    this.releaseBorrows(task, pointer, 'released')
    return this.taskInfo(caller, task)
  }

  private releaseBorrows(task: string, pointer: string | null, why: string) {
    const rows = this.rows<Borrow>(`SELECT * FROM borrows WHERE task = ? AND (? IS NULL OR pointer = ?)`, task, pointer, pointer)
    for (const b of rows) this.dropBorrow(b, why, false)
  }

  private dropBorrow(b: Borrow, why: string, tell: boolean) {
    this.sql.exec(`DELETE FROM borrows WHERE id = ?`, b.id)
    this.log(why === 'released' || why === 'integrated' ? 'release' : 'revoke', {
      task: b.task,
      pointer: b.pointer,
      kind: b.kind,
      region: regionOf(b),
      why,
    })
    if (tell) this.notify(b.agent, { event: 'revoked', task: b.task, pointer: b.pointer, region: regionOf(b), why })
  }

  private async integrate(caller: Caller, task: string, body: Record<string, unknown>): Promise<Outcome> {
    const op = str(body.op, 'op')
    const done = this.row<{ outcome: string }>(`SELECT outcome FROM ops WHERE op = ?`, opKey(task, op))
    if (done) return JSON.parse(done.outcome) as Outcome
    const queued = this.row<Pending>(`SELECT * FROM pending WHERE op = ?`, op)
    if (queued && queued.task === task)
      return { status: 'queued', reason: queued.reason as 'frozen' | 'checks', pending: queued.id, trees: JSON.parse(queued.trees) }
    const owner = this.row<{ outcome: string }>(`SELECT outcome FROM ops WHERE op = ?`, opOwnerKey(op))
    if (queued || (owner && owner.outcome !== task)) throw new Refusal(409, 'op-in-use')
    // Outcomes stored before ops were kept per task are still answered as they were.
    const legacy = this.row<{ outcome: string }>(`SELECT outcome FROM ops WHERE op = ?`, op)
    if (legacy) return JSON.parse(legacy.outcome) as Outcome
    // A task has at most one integration waiting (OnePendingPerTask in spec/Borrow.tla).
    const waiting = this.row<Pending>(`SELECT * FROM pending WHERE task = ?`, task)
    if (waiting) throw new Refusal(409, 'already-pending', { pending: waiting.id })
    this.touch(caller, task)
    const parts = this.parts(body)
    const outcome = await this.attempt(op, task, caller.name, parts, false)
    if (outcome.status === 'queued') return outcome
    this.rememberOutcome(task, op, outcome)
    return outcome
  }

  private parts(body: Record<string, unknown>): Part[] {
    const raw = Array.isArray(body.parts) ? body.parts : [{ pointer: body.pointer, base: body.base, changes: body.changes }]
    if (raw.length === 0) throw new Refusal(400, 'bad-parts')
    const message = body.message
    if (message !== undefined && (typeof message !== 'string' || message.length > MAX_MESSAGE_LENGTH)) throw new Refusal(400, 'bad-commit-message')
    const seen = new Set<string>()
    return raw.map((p: Record<string, unknown>) => {
      const pointer = str(p.pointer, 'pointer')
      if (seen.has(pointer)) throw new Refusal(400, 'duplicate-pointer')
      seen.add(pointer)
      if (typeof p.changes !== 'object' || p.changes === null) throw new Refusal(400, 'bad-changes')
      const changes: Record<string, string | null> = {}
      for (const [path, hash] of Object.entries(p.changes as Record<string, unknown>)) {
        const norm = regionPath(path)
        if (norm === undefined || norm === '' || norm !== path || path.includes('#')) throw new Refusal(400, 'bad-path', { path })
        if (hash !== null && (typeof hash !== 'string' || !isHash(hash))) throw new Refusal(400, 'bad-hash', { path })
        changes[path] = hash as string | null
      }
      return message === undefined || message === '' ? { pointer, base: num(p.base, 'base'), changes } : { pointer, base: num(p.base, 'base'), changes, message }
    })
  }

  private async attempt(op: string, task: string, agent: string, parts: Part[], approved: boolean): Promise<Outcome> {
    await this.requireObjects(parts.flatMap((p) => Object.values(p.changes).filter((h): h is string => h !== null)))
    const plans: Plan[] = []
    for (const part of parts) {
      const plan = await this.plan(task, part)
      if ('reason' in plan) return { status: 'rejected', ...plan }
      plans.push(plan)
    }
    const frozen = plans.some((pl) => {
      const f = this.frozen(pl.pointer)
      return f && [...pl.changed.keys()].some((path) => (JSON.parse(f.paths) as string[]).some((fp) => covers(fp, path)))
    })
    const trees = Object.fromEntries(plans.map((pl) => [pl.pointer, pl.tree]))
    if (frozen && !approved) return this.enqueue(op, task, agent, parts, 'frozen', trees)
    for (const pl of plans) {
      const { missing, failed } = this.checkState(pl.pointer, pl.tree)
      if (failed.length > 0) return { status: 'rejected', reason: 'check-failed', detail: { pointer: pl.pointer, failed } }
      if (missing.length > 0) return this.enqueue(op, task, agent, parts, 'checks', trees)
    }
    const message = parts[0]?.message ?? null
    const remaps = await Promise.all(plans.map((pl) => this.remapPlan(pl.pointer, pl.changed, task)))
    const versions: Record<string, number> = {}
    this.host.transaction(() => {
      plans.forEach((pl, i) => {
        this.sql.exec(
          `INSERT INTO versions (parent, tree, task, agent, at, message) VALUES (?, ?, ?, ?, ?, ?)`,
          pl.from,
          pl.tree,
          task,
          agent,
          now(),
          message,
        )
        const id = this.row<{ id: number }>(`SELECT last_insert_rowid() AS id`)!.id
        this.sql.exec(`UPDATE pointers SET version = ? WHERE name = ?`, id, pl.pointer)
        versions[pl.pointer] = id
        this.log('integrate', { op, task, agent, pointer: pl.pointer, from: pl.from, version: id, paths: [...pl.changed.keys()] })
        this.releaseBorrows(task, pl.pointer, 'integrated')
        this.applyRemap(remaps[i]!)
      })
    })
    return { status: 'integrated', versions }
  }

  private enqueue(op: string, task: string, agent: string, parts: Part[], reason: 'frozen' | 'checks', trees: Record<string, string>): Outcome {
    const existing = this.row<Pending>(`SELECT * FROM pending WHERE op = ?`, op)
    if (existing) {
      this.sql.exec(`UPDATE pending SET reason = ?, trees = ? WHERE id = ?`, reason, JSON.stringify(trees), existing.id)
      return { status: 'queued', reason, pending: existing.id, trees }
    }
    this.sql.exec(
      `INSERT INTO pending (op, task, agent, parts, reason, trees) VALUES (?, ?, ?, ?, ?, ?)`,
      op,
      task,
      agent,
      JSON.stringify(parts),
      reason,
      JSON.stringify(trees),
    )
    const id = this.row<{ id: number }>(`SELECT last_insert_rowid() AS id`)!.id
    this.log('queue', { op, task, reason, pending: id })
    return { status: 'queued', reason, pending: id, trees }
  }

  private async plan(task: string, part: Part): Promise<Plan | { reason: string; detail?: unknown }> {
    const from = this.pointer(part.pointer)
    const baseFiles = this.files(part.base)
    const curFiles = this.files(from)
    const mine = this.rows<Borrow>(`SELECT * FROM borrows WHERE task = ? AND pointer = ?`, task, part.pointer)
    const stale = mine.filter((b) => b.kind === 'shared' && b.stale === 1)
    if (stale.length > 0) return { reason: 'dependency-changed', detail: { regions: stale.map(regionOf) } }
    const muts = mine.filter((b) => b.kind === 'mut')
    const files: Files = { ...curFiles }
    const changed = new Map<string, { before?: string; after?: string }>()
    for (const [path, next] of Object.entries(part.changes)) {
      const base = baseFiles[path]
      const cur = curFiles[path]
      if ((next ?? undefined) === base) continue
      let result: string | undefined
      if (muts.some((b) => b.start === null && covers(b.path, path))) {
        if (cur !== base) return { reason: 'stale-path', detail: { pointer: part.pointer, path } }
        result = next ?? undefined
      } else {
        const ranges = muts.filter((b) => b.start !== null && b.path === path)
        if (ranges.length === 0 || base === undefined || next === null)
          return { reason: 'uncovered', detail: { pointer: part.pointer, path } }
        if (ranges.some((b) => b.base !== part.base)) return { reason: 'stale-base', detail: { pointer: part.pointer, path } }
        const [baseText, ourText, curText] = await Promise.all([this.text(base), this.text(next), this.text(cur)])
        if (baseText === null || ourText === null) return { reason: 'uncovered', detail: { pointer: part.pointer, path } }
        const flat = ranges.flatMap((b) => [b.bstart!, b.bend!])
        if (splice(baseText, ourText, baseText, flat) === undefined)
          return { reason: 'uncovered', detail: { pointer: part.pointer, path } }
        const merged = curText === null ? undefined : splice(baseText, ourText, curText, flat)
        if (merged === undefined) return { reason: 'stale-path', detail: { pointer: part.pointer, path } }
        result = merged === curText ? cur : await this.store.put(new TextEncoder().encode(merged))
      }
      if (result === cur) continue
      if (result === undefined) delete files[path]
      else files[path] = result
      changed.set(path, { before: cur, after: result })
    }
    if (changed.size === 0) return { reason: 'no-changes' }
    return { pointer: part.pointer, from, fromFiles: curFiles, files, tree: await this.storeTree(files), changed }
  }

  private async remapPlan(pointer: string, changed: Map<string, { before?: string; after?: string }>, except: string | null) {
    const others = this.rows<Borrow>(`SELECT * FROM borrows WHERE pointer = ? AND (? IS NULL OR task != ?)`, pointer, except, except)
    const updates: { b: Borrow; start?: number; end?: number; revoke?: string; stale?: true }[] = []
    for (const b of others) {
      const touched = [...changed.keys()].filter((path) => covers(b.path, path))
      if (touched.length === 0) continue
      if (b.kind === 'shared') {
        updates.push({ b, stale: true })
        continue
      }
      if (b.start === null) {
        updates.push({ b, revoke: 'overwritten' })
        continue
      }
      const c = changed.get(b.path)!
      const [before, after] = await Promise.all([this.text(c.before), this.text(c.after)])
      if (before === null || after === null) {
        updates.push({ b, revoke: 'overwritten' })
        continue
      }
      const hunks = lineHunks(before, after)
      const moved = touchesInside(hunks, b.start, b.end!) ? undefined : mapRange(b.start, b.end!, hunks, false)
      if (!moved) updates.push({ b, revoke: 'overwritten' })
      else if (moved[0] !== b.start || moved[1] !== b.end) updates.push({ b, start: moved[0]!, end: moved[1]! })
    }
    return updates
  }

  private applyRemap(updates: Awaited<ReturnType<Repo['remapPlan']>>) {
    for (const u of updates) {
      if (u.revoke) this.dropBorrow(u.b, u.revoke, true)
      else if (u.stale) {
        this.sql.exec(`UPDATE borrows SET stale = 1 WHERE id = ?`, u.b.id)
        this.log('stale', { task: u.b.task, pointer: u.b.pointer, region: regionOf(u.b) })
        this.notify(u.b.agent, { event: 'changed', task: u.b.task, pointer: u.b.pointer, region: regionOf(u.b) })
      } else this.sql.exec(`UPDATE borrows SET start = ?, "end" = ? WHERE id = ?`, u.start, u.end, u.b.id)
    }
  }

  private async move(pointer: string, expect: number, to: number, approved: boolean) {
    const from = this.pointer(pointer)
    if (from !== expect) throw new Refusal(409, 'moved', { version: from })
    const target = this.version(to)
    const f = this.frozen(pointer)
    if (f && !approved) throw new Refusal(409, 'frozen')
    const { missing, failed } = this.checkState(pointer, target.tree)
    if (failed.length > 0 || missing.length > 0) throw new Refusal(409, 'checks-required', { missing, failed })
    const before = this.files(from)
    const changed = new Map<string, { before?: string; after?: string }>()
    for (const path of new Set([...Object.keys(before), ...Object.keys(target.files)]))
      if (before[path] !== target.files[path]) changed.set(path, { before: before[path], after: target.files[path] })
    const remap = await this.remapPlan(pointer, changed, null)
    this.host.transaction(() => {
      this.sql.exec(`UPDATE pointers SET version = ? WHERE name = ?`, to, pointer)
      this.log('move', { pointer, from, version: to })
      this.applyRemap(remap)
    })
    await this.drain()
    return this.pointerInfo(pointer)
  }

  private listPending() {
    return this.rows<Pending>(`SELECT * FROM pending ORDER BY id`).map((r) => {
      const trees = JSON.parse(r.trees) as Record<string, string>
      return {
        id: r.id,
        task: r.task,
        agent: r.agent,
        reason: r.reason,
        trees,
        needs: Object.fromEntries(Object.entries(trees).map(([p, t]) => [p, this.checkState(p, t).missing])),
      }
    })
  }

  private async approve(id: number) {
    const p = this.row<Pending>(`SELECT * FROM pending WHERE id = ?`, id)
    if (!p) throw new Refusal(404, 'no-such-pending')
    this.sql.exec(`UPDATE pending SET approved = 1 WHERE id = ?`, id)
    this.log('approve', { pending: id, op: p.op })
    return this.retry({ ...p, approved: 1 })
  }

  private async retry(p: Pending): Promise<Outcome> {
    let outcome: Outcome
    try {
      outcome = await this.attempt(p.op, p.task, p.agent, JSON.parse(p.parts) as Part[], p.approved === 1)
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      outcome = { status: 'rejected', reason: e.reason, detail: e.detail }
    }
    if (outcome.status === 'queued') return outcome
    this.sql.exec(`DELETE FROM pending WHERE id = ?`, p.id)
    this.rememberOutcome(p.task, p.op, outcome)
    this.log('settle', { op: p.op, task: p.task, outcome: outcome.status })
    this.notify(p.agent, { event: 'settled', task: p.task, op: p.op, outcome })
    return outcome
  }

  private async drain() {
    for (const p of this.rows<Pending>(`SELECT * FROM pending ORDER BY id`)) {
      const fresh = this.row<Pending>(`SELECT * FROM pending WHERE id = ?`, p.id)
      if (fresh) await this.retry(fresh)
    }
  }

  private async postCheck(body: Record<string, unknown>) {
    const tree = str(body.tree, 'tree')
    const name = str(body.name, 'name')
    if (typeof body.passed !== 'boolean') throw new Refusal(400, 'bad-passed')
    this.treeFiles(tree)
    this.sql.exec(
      `INSERT INTO checks (tree, name, passed) VALUES (?, ?, ?) ON CONFLICT (tree, name) DO UPDATE SET passed = excluded.passed`,
      tree,
      name,
      body.passed ? 1 : 0,
    )
    this.log('check', { tree, name, passed: body.passed })
    await this.drain()
    return { tree, name, passed: body.passed }
  }

  private async sweep() {
    const t = now()
    for (const f of this.rows<Freeze>(`SELECT * FROM freezes WHERE until IS NOT NULL AND until <= ?`, t)) {
      this.thaw(f)
      await this.drain()
    }
    const dead = this.rows<{ task: string }>(`SELECT task FROM tasks WHERE lease_until < ?`, t)
    const frozenPointers = new Set(this.rows<{ pointer: string }>(`SELECT pointer FROM freezes`).map((r) => r.pointer))
    this.host.transaction(() => {
      for (const { task } of dead) {
        for (const b of this.rows<Borrow>(`SELECT * FROM borrows WHERE task = ?`, task)) this.dropBorrow(b, 'expired', true)
        for (const p of this.rows<Pending>(`SELECT * FROM pending WHERE task = ?`, task)) {
          const outcome: Outcome = { status: 'rejected', reason: 'expired' }
          this.sql.exec(`DELETE FROM pending WHERE id = ?`, p.id)
          this.rememberOutcome(task, p.op, outcome)
          this.log('settle', { op: p.op, task, outcome: 'rejected' })
        }
        for (const w of this.rows<Wait>(`SELECT * FROM waits WHERE task = ?`, task)) {
          this.sql.exec(`DELETE FROM waits WHERE id = ?`, w.id)
          this.remember(task, w.req, [409, { reason: 'expired' }])
        }
        this.sql.exec(`DELETE FROM tasks WHERE task = ?`, task)
        this.log('expire', { task })
      }
      for (const b of this.rows<Borrow>(`SELECT * FROM borrows`))
        if (!frozenPointers.has(b.pointer) && t - b.since - b.frozen_ms > this.maxBorrowMs) this.dropBorrow(b, 'stalled', true)
    })
  }

  private schedule() {
    const candidates: number[] = []
    const lease = this.row<{ t: number | null }>(`SELECT MIN(lease_until) AS t FROM tasks`)?.t
    if (lease != null) candidates.push(lease + 1)
    const until = this.row<{ t: number | null }>(`SELECT MIN(until) AS t FROM freezes`)?.t
    if (until != null) candidates.push(until)
    const stall = this.row<{ t: number | null }>(
      `SELECT MIN(since + frozen_ms) AS t FROM borrows WHERE pointer NOT IN (SELECT pointer FROM freezes)`,
    )?.t
    if (stall != null) candidates.push(stall + this.maxBorrowMs + 1)
    this.host.setAlarm(candidates.length === 0 ? null : Math.min(...candidates))
  }
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || v === '') throw new Refusal(400, `bad-${name}`)
  return v
}

function num(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new Refusal(400, `bad-${name}`)
  return v
}

function strings(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) throw new Refusal(400, `bad-${name}`)
  return v as string[]
}

function pathRegion(s: string): string {
  const r = normalizeRegion(s)
  if (r === undefined || regionLines(r) !== undefined) throw new Refusal(400, 'bad-region', { region: s })
  return r
}

function files(v: unknown): Files {
  if (typeof v !== 'object' || v === null) throw new Refusal(400, 'bad-files')
  const out: Files = {}
  for (const [path, hash] of Object.entries(v as Record<string, unknown>)) {
    const norm = regionPath(path)
    if (norm === undefined || norm === '' || norm !== path || path.includes('#')) throw new Refusal(400, 'bad-path', { path })
    if (typeof hash !== 'string' || !isHash(hash)) throw new Refusal(400, 'bad-hash', { path })
    out[path] = hash
  }
  return out
}

function instantMs(v: unknown): number {
  if (typeof v !== 'string') throw new Refusal(400, 'bad-until')
  try {
    return Temporal.Instant.from(v).epochMilliseconds
  } catch {
    throw new Refusal(400, 'bad-until')
  }
}

// Integrations remember their outcome under the task as well as the op, so a task that happens to
// reuse another task's op is refused instead of being handed that task's outcome.
const opKey = (task: string, op: string) => `integrate:${task}:${op}`
const opOwnerKey = (op: string) => `integrate-owner:${op}`

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}
