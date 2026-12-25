import type { Bucket } from './objects.ts'
import type { Settings } from './settings.ts'

export type Role = 'agent' | 'checker' | 'admin'

export interface Caller {
  role: Role
  name: string
}

export interface Sql {
  exec(query: string, ...args: unknown[]): { toArray(): unknown[] }
}

export interface Peer {
  readonly caller: Caller
  send(data: string): void
  close(code: number, reason: string): void
}

export interface Host {
  readonly sql: Sql
  readonly bucket: Bucket
  readonly settings: Settings
  transaction(fn: () => void): void
  setAlarm(at: number | null): void
  wipe(): Promise<void>
  peers(agent?: string): Peer[]
}
