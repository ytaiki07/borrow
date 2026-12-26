import { describe, expect, test } from 'vitest'

import { DEFAULTS, readSettings, SettingsError, type SettingName } from '../src/core/settings.ts'

const read = (vars: Partial<Record<SettingName, string | null>>) => readSettings((name) => vars[name])

describe('settings', () => {
  test('missing, null (an unset variable on a VM) and empty values are the defaults', () => {
    expect(read({})).toEqual(DEFAULTS)
    expect(read({ LEASE_MS: null, MAX_BORROW_MS: '', GC_GRACE_MS: null, MAX_OBJECT_BYTES: '' })).toEqual(DEFAULTS)
    expect(read({ GC_GRACE_MS: '0', MAX_OBJECT_BYTES: '1' })).toMatchObject({ gcGraceMs: 0, maxObjectBytes: 1 })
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
    ])
      expect(() => read(bad), JSON.stringify(bad)).toThrow(SettingsError)
  })
})
