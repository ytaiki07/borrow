import { describe, expect, test } from 'vitest'

import { lineRegion, merge3, normalizeRegion, overlaps, splice } from './core.ts'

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

describe('the three-way merge pull does', () => {
  const base = '1\n2\n3\n4\n5\n'

  test('changes to different lines both land, and the same line keeps theirs and is named', () => {
    expect(merge3(base, 'one\n2\n3\n4\n5\n', '1\n2\n3\n4\nfive\n')).toEqual({ text: 'one\n2\n3\n4\nfive\n', conflicts: [] })
    expect(merge3(base, '1\nmine\n3\n4\n5\n', '1\ntheirs\n3\n4\n5\n')).toEqual({ text: '1\ntheirs\n3\n4\n5\n', conflicts: [[1, 2]] })
    expect(merge3(base, '1\n2\nmine\n4\n5\n', '1\n2\n4\n5\n')).toEqual({ text: '1\n2\n4\n5\n', conflicts: [[2, 2]] })
  })

  // Random edits of random lines, checked against what a merge must do whatever the edits are.
  test('a side that changed nothing gives the other side, and a clean merge is the same either way round', () => {
    let seed = 7
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % n
    }
    const edit = (lines: string[], tag: string) => {
      const out = [...lines]
      for (let k = rand(3); k >= 0; k--) {
        const at = rand(out.length + 1)
        const what = rand(3)
        if (what === 0 && at < out.length) out[at] = `${tag}${rand(100)}`
        else if (what === 1 && at < out.length) out.splice(at, 1)
        else out.splice(at, 0, `${tag}${rand(100)}`)
      }
      return out
    }
    const text = (l: string[]) => l.map((x) => `${x}\n`).join('')
    for (let i = 0; i < 300; i++) {
      const b = Array.from({ length: 2 + rand(8) }, (_, k) => `b${k}`)
      const o = edit(b, 'o')
      const t = edit(b, 't')
      expect(merge3(text(b), text(o), text(b))).toEqual({ text: text(o), conflicts: [] })
      expect(merge3(text(b), text(b), text(t))).toEqual({ text: text(t), conflicts: [] })
      const m = merge3(text(b), text(o), text(t))
      for (const [s, e] of m.conflicts) expect(s <= e && e <= m.text.split('\n').length).toBe(true)
      // Inserts at the same place go in theirs first, so only the lines are the same either way round.
      const sorted = (x: string) => x.split('\n').sort().join('\n')
      if (m.conflicts.length === 0) expect(sorted(merge3(text(b), text(t), text(o)).text)).toBe(sorted(m.text))
    }
  })
})
