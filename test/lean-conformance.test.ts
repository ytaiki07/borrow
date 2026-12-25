import { describe, expect, test } from 'vitest'

import { covers, mapPosition, normalizeRegion, overlaps } from '../src/generated/core.js'
import vectors from './lean-vectors.json'

describe('the MoonBit core agrees with the model proved in proofs/Proofs/Region.lean', () => {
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
})
