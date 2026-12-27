import { describe, expect, test } from 'vitest'

import { lineHunks, splice } from './core.ts'

// The line diff the server merges with (blood/core/lines.blood), held against a plain
// longest-common-subsequence table on small texts and timed on large, awkward ones.

const split = (t: string) => t.match(/[^\n]*\n|[^\n]+$/g) ?? []

function hunks(a: string, b: string): number[][] {
  const flat = lineHunks(a, b)
  const out: number[][] = []
  for (let i = 0; i < flat.length; i += 4) out.push(flat.slice(i, i + 4))
  return out
}

// Whether the hunks turn a into b: the lines between them are equal, and they are sorted and
// apart.
function valid(a: string, b: string, hs: number[][]): boolean {
  const la = split(a)
  const lb = split(b)
  let i = 0
  let j = 0
  for (const [a0, a1, b0, b1] of hs) {
    if (a0! < i || b0! < j || a1! < a0! || b1! < b0! || a0! - i !== b0! - j) return false
    if (hs.length > 1 && i > 0 && a0 === i && b0 === j) return false
    for (let k = 0; k < a0! - i; k++) if (la[i + k] !== lb[j + k]) return false
    i = a1!
    j = b1!
  }
  if (la.length - i !== lb.length - j) return false
  for (let k = 0; k < la.length - i; k++) if (la[i + k] !== lb[j + k]) return false
  return true
}

function lcs(a: string[], b: string[]): number {
  const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) t[i]![j] = a[i] === b[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!)
  return t[0]![0]!
}

const changed = (hs: number[][]) => hs.reduce((s, [a0, a1, b0, b1]) => s + (a1! - a0!) + (b1! - b0!), 0)

describe('the line diff', () => {
  test('changes as few lines as possible, on 2,000 small texts with many repeated lines', () => {
    let seed = 7
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
    const failures: string[] = []
    for (let t = 0; t < 2000; t++) {
      const alpha = 1 + Math.floor(rnd() * 8)
      const gen = (k: number) => Array.from({ length: k }, () => `l${Math.floor(rnd() * alpha)}`).join('\n') + (rnd() < 0.5 ? '\n' : '')
      const a = gen(Math.floor(rnd() * 30))
      const b = rnd() < 0.5 ? gen(Math.floor(rnd() * 30)) : split(a).map((l) => (rnd() < 0.2 ? `z${Math.floor(rnd() * alpha)}\n` : l)).join('')
      const hs = hunks(a, b)
      const la = split(a)
      const lb = split(b)
      if (!valid(a, b, hs) || changed(hs) !== la.length + lb.length - 2 * lcs(la, lb)) failures.push(JSON.stringify([a, b, hs]))
    }
    expect(failures.slice(0, 3)).toEqual([])
  })

  test('stays fast on large texts that share little, or share lines in another order', () => {
    const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => `${f(i)}\n`).join('')
    const cases: [string, string][] = [
      [lines(60000, (i) => `a${i}`), lines(60000, (i) => `b${i}`)],
      [lines(50000, (i) => (i % 2 ? 'x' : 'y')), lines(50000, (i) => (i % 2 ? 'y' : 'x'))],
      [lines(80000, (i) => `v${(i * 7) % 10}`), lines(80000, (i) => `v${(i * 3) % 10}`)],
      [lines(30000, (i) => `line ${i}`), lines(30000, (i) => `line ${(i + 15000) % 30000}`)],
    ]
    for (const [a, b] of cases) {
      const start = performance.now()
      const hs = hunks(a, b)
      expect(performance.now() - start).toBeLessThan(2000)
      expect(valid(a, b, hs)).toBe(true)
    }
    // A block moved from the middle to the end is a deletion and an insertion, not a rewrite.
    const [a, b] = cases[3]!
    expect(changed(hunks(a, b))).toBe(30000)
  })
})

describe('splicing', () => {
  test('refuses ranges outside the base text instead of failing, on 5,000 random inputs', () => {
    let seed = 11
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
    const text = () => Array.from({ length: Math.floor(rnd() * 5) }, () => ['1', '2', 'x'][Math.floor(rnd() * 3)]).join('\n') + (rnd() < 0.5 ? '\n' : '')
    for (let t = 0; t < 5000; t++) {
      const [base, ours, theirs] = [text(), text(), text()]
      const start = Math.floor(rnd() * 6)
      const end = Math.floor(rnd() * 6)
      const got = splice(base, ours, theirs, [start, end])
      if (end < start || end > split(base).length) expect(got).toBeUndefined()
    }
  })
})
