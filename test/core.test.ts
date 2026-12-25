import { describe, expect, test } from 'vitest'

import { lineRegion, normalizeRegion, overlaps, splice } from '../src/generated/core.js'

describe('regions', () => {
  test.each(['/a', 'a/../b', 'a//b', './a', 'a/.', '#L1', 'a#L0', 'a#L5-3', 'a#X1', 'a#L1-', 'a#L-1', 'a#L1234567890', 'a#L1-2-3'])(
    '%s is not a region',
    (r) => {
      expect(normalizeRegion(r)).toBeUndefined()
    },
  )

  test('L5-4 is the insertion point before line 5, the smallest range a region can have', () => {
    expect(normalizeRegion('a#L5-4')).toBe('a#L5-4')
  })

  test('a trailing slash and the root are accepted and normalized', () => {
    expect(normalizeRegion('src/')).toBe('src')
    expect(normalizeRegion('.')).toBe('')
  })

  test('a line region needs a file path and a non-negative, non-inverted range', () => {
    expect(lineRegion('', 0, 1)).toBeUndefined()
    expect(lineRegion('a', -1, 1)).toBeUndefined()
    expect(lineRegion('a', 2, 1)).toBeUndefined()
  })

  test('adjacent ranges and insertion points at the same place do not overlap', () => {
    expect(overlaps('a#L1-2', 'a#L3-4')).toBe(false)
    expect(overlaps('a#L3-2', 'a#L3-2')).toBe(false)
    expect(overlaps('a#L3-2', 'a#L3-4')).toBe(false)
  })

  test('an insertion point strictly inside a range overlaps it', () => {
    expect(overlaps('a#L4-3', 'a#L3-4')).toBe(true)
  })

  test('a sibling that only shares a prefix does not overlap', () => {
    expect(overlaps('src', 'src2/a')).toBe(false)
  })

  test('an unparsable region is treated as overlapping everything', () => {
    expect(overlaps('/abs', 'a')).toBe(true)
  })
})

describe('splice', () => {
  const base = '1\n2\n3\n4\n5\n'

  test('refuses a change outside the borrowed lines', () => {
    expect(splice(base, '1\n2\n3\nX\n5\n', base, [1, 2])).toBeUndefined()
  })

  test('refuses when the latest version changed inside the borrowed lines', () => {
    expect(splice(base, '1\nX\n3\n4\n5\n', '1\nY\n3\n4\n5\n', [1, 2])).toBeUndefined()
  })

  test('accepts a change that ends exactly at the edge of the borrowed lines', () => {
    expect(splice(base, '1\nX\nY\n4\n5\n', base, [1, 3])).toBe('1\nX\nY\n4\n5\n')
  })

  test('adding a newline to a last line that had none changes that line', () => {
    expect(splice('a\nb', 'a\nB', 'a\nb\nc\n', [1, 2])).toBeUndefined()
  })

  test('an insertion point at the end of the file accepts appended lines', () => {
    expect(splice(base, `${base}6\n`, base, [5, 5])).toBe(`${base}6\n`)
  })
})
