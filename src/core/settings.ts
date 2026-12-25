export interface Settings {
  leaseMs: number
  maxBorrowMs: number
  gcGraceMs: number
}

export const DEFAULTS: Settings = { leaseMs: 30_000, maxBorrowMs: 3_600_000, gcGraceMs: 86_400_000 }

export class SettingsError extends Error {}

function millis(raw: string | undefined, name: string, fallback: number, min: number): number {
  if (raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(raw)) throw new SettingsError(`${name} must be a whole number of milliseconds, not ${JSON.stringify(raw)}`)
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min) throw new SettingsError(`${name} must be at least ${min}, not ${raw}`)
  return n
}

export function readSettings(get: (name: 'LEASE_MS' | 'MAX_BORROW_MS' | 'GC_GRACE_MS') => string | undefined, prefix = ''): Settings {
  return {
    leaseMs: millis(get('LEASE_MS'), `${prefix}LEASE_MS`, DEFAULTS.leaseMs, 1),
    maxBorrowMs: millis(get('MAX_BORROW_MS'), `${prefix}MAX_BORROW_MS`, DEFAULTS.maxBorrowMs, 1),
    gcGraceMs: millis(get('GC_GRACE_MS'), `${prefix}GC_GRACE_MS`, DEFAULTS.gcGraceMs, 0),
  }
}
