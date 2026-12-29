import { describe, expect, test } from 'vitest'

import { settingsOf } from './host/host.ts'

type SettingName = 'WATCH_MS' | 'GC_GRACE_MS' | 'MAX_OBJECT_BYTES' | 'GC_INTERVAL_MS' | 'ALLOW_DESTROY'

const DEFAULTS = { watchMs: 600_000, gcGraceMs: 86_400_000, maxObjectBytes: 8 * 1024 * 1024, gcIntervalMs: 86_400_000, allowDestroy: false }

const read = (vars: Partial<Record<SettingName, string | null>>) => settingsOf(vars)

describe('settings', () => {
  test('missing, null and empty values are the defaults', () => {
    expect(read({}).settings).toEqual(DEFAULTS)
    expect(read({ WATCH_MS: null, GC_GRACE_MS: null, MAX_OBJECT_BYTES: '' }).settings).toEqual(DEFAULTS)
    expect(read({ GC_GRACE_MS: '0', MAX_OBJECT_BYTES: '1' }).settings).toMatchObject({ gcGraceMs: 0, maxObjectBytes: 1 })
    expect(read({ WATCH_MS: '007' }).settings).toMatchObject({ watchMs: 7 })
    expect(read({ GC_INTERVAL_MS: '0' }).settings).toMatchObject({ gcIntervalMs: 0 })
    expect(read({ ALLOW_DESTROY: 'true' }).settings).toMatchObject({ allowDestroy: true })
    expect(read({ ALLOW_DESTROY: '1' }).settings).toMatchObject({ allowDestroy: true })
    expect(read({ ALLOW_DESTROY: 'false' }).settings).toMatchObject({ allowDestroy: false })
  })

  test('values that are not whole numbers in range are refused', () => {
    for (const bad of [
      { WATCH_MS: '0' },
      { WATCH_MS: '1.5' },
      { WATCH_MS: 'soon' },
      { GC_GRACE_MS: '-1' },
      { MAX_OBJECT_BYTES: '0' },
      { MAX_OBJECT_BYTES: String(2 ** 31) },
      { WATCH_MS: '9007199254740993' },
      { GC_INTERVAL_MS: '-1' },
      { ALLOW_DESTROY: 'yes' },
    ])
      expect(read(bad).invalid, JSON.stringify(bad)).toBeTruthy()
  })

  test('the reason names the setting and the value', () => {
    expect(read({ WATCH_MS: 'soon' }).invalid).toBe('WATCH_MS must be a whole number, not "soon"')
    expect(read({ MAX_OBJECT_BYTES: '0' }).invalid).toBe('MAX_OBJECT_BYTES must be from 1 to 2147483647, not 0')
    expect(read({ ALLOW_DESTROY: 'yes' }).invalid).toBeTruthy()
  })
})
