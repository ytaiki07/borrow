import { Database } from 'bun:sqlite'

import type { Sql } from '../core/host.ts'

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: false })
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA busy_timeout = 5000')
  return db
}

export function sqlOf(db: Database): Sql {
  return {
    exec(query, ...args) {
      const rows = db.query(query).all(...(args as never[]))
      return { toArray: () => rows }
    },
  }
}

export function transaction(db: Database, fn: () => void) {
  db.transaction(fn)()
}

export function wipe(db: Database) {
  const tables = db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[]
  db.transaction(() => {
    for (const { name } of tables) db.exec(`DROP TABLE "${name.replaceAll('"', '""')}"`)
    const seq = db.query(`SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'`).get()
    if (seq) db.exec(`DELETE FROM sqlite_sequence`)
  })()
  db.exec('VACUUM')
}

export class DataDirInUse extends Error {}

export function lockDataDir(path: string): Database {
  const db = new Database(path, { create: true })
  db.exec('PRAGMA busy_timeout = 0')
  db.exec('PRAGMA locking_mode = EXCLUSIVE')
  try {
    db.exec('BEGIN EXCLUSIVE')
  } catch {
    db.close()
    throw new DataDirInUse(`another borrow server is using ${path}`)
  }
  return db
}
