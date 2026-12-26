import { describe, expect, test } from 'vitest'

import { chunkEnds, covers, mapPosition, normalizeRegion, overlaps } from './core.ts'
import vectors from './lean-vectors.json'

describe('the Blood core agrees with the models proved in proofs/Proofs', () => {
  test('covers and overlaps give Region.covers and Region.overlaps for every pair of paths of up to 3 segments from a, b and ab', () => {
    const covering = vectors.regionCovers as Record<string, string>
    const disagreements: string[] = []
    for (const [region, bits] of Object.entries(covering)) {
      vectors.regionPaths.forEach((path, i) => {
        const expected = bits[i] === '1'
        const a = normalizeRegion(region)!
        const b = normalizeRegion(path)!
        if (covers(a, b) !== expected) disagreements.push(`covers ${region} ${path}`)
        const back = covering[path]![vectors.regionPaths.indexOf(region)] === '1'
        if (overlaps(a, b) !== (expected || back)) disagreements.push(`overlaps ${region} ${path}`)
      })
    }
    expect(vectors.regionPaths).toHaveLength(40)
    expect(disagreements).toEqual([])
  })

  test('with line ranges, covers and overlaps give Region.rcovers and Region.roverlaps for every pair of 33 regions over a, a/b and b', () => {
    const rc = vectors.rangedCovers as Record<string, string>
    const ro = vectors.rangedOverlaps as Record<string, string>
    const disagreements: string[] = []
    for (const region of vectors.rangedRegions) {
      vectors.rangedRegions.forEach((other, i) => {
        if (covers(region, other) !== (rc[region]![i] === '1')) disagreements.push(`covers ${region} ${other}`)
        if (overlaps(region, other) !== (ro[region]![i] === '1')) disagreements.push(`overlaps ${region} ${other}`)
      })
    }
    expect(vectors.rangedRegions).toHaveLength(33)
    expect(disagreements).toEqual([])
  })

  test('mapPosition gives Region.mapPos for every list of up to two hunks over five lines and every position and bias', () => {
    const disagreements: string[] = []
    for (const [hunks, pos, after, expected] of vectors.mapPosition as [number[][], number, number, number | null][]) {
      const got = mapPosition(pos, hunks.flat(), after === 1)
      if ((got ?? null) !== expected) disagreements.push(JSON.stringify([hunks, pos, after, expected, got]))
    }
    expect(vectors.mapPosition.length).toBeGreaterThan(2000)
    expect(disagreements).toEqual([])
  })

  test('chunkEnds gives Chunks.ends for eight sets of sizes over 0 to 1000 bytes, before and after a one-byte edit', () => {
    const splitmix = (i: bigint) => {
      const m = (1n << 64n) - 1n
      let z = (i + 0x9e3779b97f4a7c15n) & m
      z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & m
      z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & m
      return z ^ (z >> 31n)
    }
    const data = (n: number, edited: boolean) =>
      Uint8Array.from({ length: n }, (_, i) => Number(splitmix(BigInt(i)) & 255n) ^ (edited && i === Math.floor(n / 2) ? 1 : 0))
    const disagreements: string[] = []
    for (const [min, mask, max, n, edited, expected] of vectors.chunkEnds as [number, number, number, number, number, number[]][]) {
      const got = chunkEnds(data(n, edited === 1), min, mask, max)
      if (JSON.stringify(got) !== JSON.stringify(expected)) disagreements.push(JSON.stringify([min, mask, max, n, edited]))
    }
    expect(vectors.chunkEnds).toHaveLength(112)
    expect(disagreements).toEqual([])
  })
})
