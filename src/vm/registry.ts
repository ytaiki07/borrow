import type { Database } from 'bun:sqlite'
import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import type { Peer } from '../core/host.ts'
import { isRepoName, type Bucket } from '../core/objects.ts'
import { Repo } from '../core/repo.ts'
import type { Settings } from '../core/settings.ts'
import { openDatabase, sqlOf, transaction, wipe } from './sqlite.ts'

const MAX_TIMER_MS = 2 ** 31 - 1
const now = () => Temporal.Now.instant().epochMilliseconds

export type Log = (level: 'info' | 'warn' | 'error', event: string, data?: Record<string, unknown>) => void

export class Repository {
  readonly peers = new Set<Peer>()
  readonly core: Repo
  private timer: ReturnType<typeof setTimeout> | null = null
  private alarmAt: number | null = null

  constructor(
    readonly name: string,
    readonly db: Database,
    bucket: Bucket,
    settings: Settings,
    private readonly log: Log,
  ) {
    this.core = new Repo({
      sql: sqlOf(db),
      bucket,
      settings,
      transaction: (fn) => transaction(db, fn),
      setAlarm: (at) => this.setAlarm(at),
      wipe: async () => wipe(db),
      peers: (agent) => [...this.peers].filter((p) => agent === undefined || p.caller.name === agent),
    })
  }

  get alarm() {
    return this.alarmAt
  }

  private setAlarm(at: number | null) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.alarmAt = at
    if (at === null) return
    this.timer = setTimeout(() => this.fire(at), Math.min(Math.max(0, at - now()), MAX_TIMER_MS))
  }

  private fire(at: number) {
    this.timer = null
    if (now() < at) return this.setAlarm(at)
    this.alarmAt = null
    this.core.alarm().catch((e) => this.log('error', 'alarm-failed', { repository: this.name, error: String(e?.stack ?? e) }))
  }

  async close() {
    await this.core.idle()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.db.close()
  }
}

export class Registry {
  private readonly open = new Map<string, Repository>()
  private readonly dir: string

  constructor(
    data: string,
    private readonly bucket: Bucket,
    private readonly settings: Settings,
    private readonly log: Log,
  ) {
    this.dir = join(data, 'repos')
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
  }

  get(name: string): Repository {
    if (!isRepoName(name)) throw new Error(`not a repository name: ${name}`)
    let r = this.open.get(name)
    if (!r) {
      r = new Repository(name, openDatabase(join(this.dir, `${name}.sqlite`)), this.bucket, this.settings, this.log)
      r.core.admit(name)
      this.open.set(name, r)
    }
    return r
  }

  all(): Repository[] {
    return [...this.open.values()]
  }

  async resume(): Promise<number> {
    const names = readdirSync(this.dir)
      .filter((f) => f.endsWith('.sqlite'))
      .map((f) => f.slice(0, -'.sqlite'.length))
      .filter(isRepoName)
    for (const name of names) await this.get(name).core.alarm()
    return names.length
  }

  async close() {
    for (const r of this.open.values()) await r.close()
    this.open.clear()
  }
}
