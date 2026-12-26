export interface Settings {
  leaseMs: number
  maxBorrowMs: number
  gcGraceMs: number
  maxObjectBytes: number
}

export const DEFAULTS: Settings = { leaseMs: 30_000, maxBorrowMs: 3_600_000, gcGraceMs: 86_400_000, maxObjectBytes: 100 * 1024 * 1024 }

export type SettingName = 'LEASE_MS' | 'MAX_BORROW_MS' | 'GC_GRACE_MS' | 'MAX_OBJECT_BYTES'

export class SettingsError extends Error {}

function whole(raw: string | null | undefined, name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined || raw === null || raw === '') return fallback
  if (!/^\d+$/.test(raw)) throw new SettingsError(`${name} must be a whole number, not ${JSON.stringify(raw)}`)
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new SettingsError(`${name} must be from ${min} to ${max}, not ${raw}`)
  return n
}

// The same names on Cloudflare (Worker vars) and on a VM (environment variables of workerd).
// An empty or missing value means the default.
export function readSettings(get: (name: SettingName) => string | null | undefined): Settings {
  return {
    leaseMs: whole(get('LEASE_MS'), 'LEASE_MS', DEFAULTS.leaseMs, 1),
    maxBorrowMs: whole(get('MAX_BORROW_MS'), 'MAX_BORROW_MS', DEFAULTS.maxBorrowMs, 1),
    gcGraceMs: whole(get('GC_GRACE_MS'), 'GC_GRACE_MS', DEFAULTS.gcGraceMs, 0),
    maxObjectBytes: whole(get('MAX_OBJECT_BYTES'), 'MAX_OBJECT_BYTES', DEFAULTS.maxObjectBytes, 1, 2 ** 31 - 1),
  }
}
