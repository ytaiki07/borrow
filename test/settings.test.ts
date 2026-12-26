import { describe, expect, test } from 'vitest'

import { settingsOf } from './host/host.ts'

type SettingName = 'LEASE_MS' | 'MAX_BORROW_MS' | 'GC_GRACE_MS' | 'MAX_OBJECT_BYTES' | 'GC_INTERVAL_MS' | 'NAME_HEADER' | 'ROLE_HEADER' | 'ALLOW_DESTROY'

const DEFAULTS = { leaseMs: 30_000, maxBorrowMs: 3_600_000, gcGraceMs: 86_400_000, maxObjectBytes: 8 * 1024 * 1024, gcIntervalMs: 86_400_000, allowDestroy: false }

const read = (vars: Partial<Record<SettingName, string | null>>) => settingsOf(vars)

describe('settings', () => {
  test('missing, null and empty values are the defaults', () => {
    expect(read({}).settings).toEqual(DEFAULTS)
    expect(read({ LEASE_MS: null, MAX_BORROW_MS: '', GC_GRACE_MS: null, MAX_OBJECT_BYTES: '' }).settings).toEqual(DEFAULTS)
    expect(read({ GC_GRACE_MS: '0', MAX_OBJECT_BYTES: '1' }).settings).toMatchObject({ gcGraceMs: 0, maxObjectBytes: 1 })
    expect(read({ LEASE_MS: '007' }).settings).toMatchObject({ leaseMs: 7 })
    expect(read({ GC_INTERVAL_MS: '0' }).settings).toMatchObject({ gcIntervalMs: 0 })
    expect(read({ ALLOW_DESTROY: 'true' }).settings).toMatchObject({ allowDestroy: true })
    expect(read({ ALLOW_DESTROY: '1' }).settings).toMatchObject({ allowDestroy: true })
    expect(read({ ALLOW_DESTROY: 'false' }).settings).toMatchObject({ allowDestroy: false })
    expect(read({ NAME_HEADER: 'X-Forwarded-User', ROLE_HEADER: '' }).settings).toEqual(DEFAULTS)
  })

  test('values that are not whole numbers in range are refused', () => {
    for (const bad of [
      { LEASE_MS: '0' },
      { LEASE_MS: '1.5' },
      { MAX_BORROW_MS: 'soon' },
      { GC_GRACE_MS: '-1' },
      { MAX_OBJECT_BYTES: '0' },
      { MAX_OBJECT_BYTES: String(2 ** 31) },
      { LEASE_MS: '9007199254740993' },
      { GC_INTERVAL_MS: '-1' },
      { ALLOW_DESTROY: 'yes' },
      { NAME_HEADER: 'x user' },
      { ROLE_HEADER: 'x-role:' },
    ])
      expect(read(bad).invalid, JSON.stringify(bad)).toBeTruthy()
  })

  test('the reason names the setting and the value', () => {
    expect(read({ LEASE_MS: 'soon' }).invalid).toBe('LEASE_MS must be a whole number, not "soon"')
    expect(read({ MAX_OBJECT_BYTES: '0' }).invalid).toBe('MAX_OBJECT_BYTES must be from 1 to 2147483647, not 0')
    expect(read({ ROLE_HEADER: 'x-role:' }).invalid).toBe('ROLE_HEADER must be a header name, not "x-role:"')
  })
})
