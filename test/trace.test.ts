import { describe, expect, test } from 'vitest'

import { violation, type Entry } from './trace.ts'

let seq = 0
const e = (kind: string, data: Record<string, unknown>): Entry => ({ seq: ++seq, at: 0, kind, data })
const start = () => [e('init', { pointer: 'main', version: 1 }), e('open', { task: 't1' }), e('open', { task: 't2' })]

describe('the trace check finds a run that breaks the specification', () => {
  test('two tasks holding overlapping &mut on one pointer', () => {
    const ok = [...start(), e('borrow', { id: 1, task: 't1', pointer: 'main', kind: 'mut', region: 'a.txt#L1-2' }), e('borrow', { id: 2, task: 't2', pointer: 'main', kind: 'mut', region: 'a.txt#L3-4' })]
    expect(violation(ok)).toBeUndefined()
    expect(violation([...ok, e('remap', { id: 2, region: 'a.txt#L2-3' })])).toContain('came to overlap')
    expect(violation([...start(), e('borrow', { id: 1, task: 't1', pointer: 'main', kind: 'mut', region: 'src' }), e('borrow', { id: 2, task: 't2', pointer: 'main', kind: 'mut', region: 'src/a.txt' })])).toContain('while t1 held src')
  })

  test('an integration of a path the task does not hold, or inside a freeze without approval', () => {
    const held = [...start(), e('borrow', { id: 1, task: 't1', pointer: 'main', kind: 'mut', region: 'a.txt#L1-1' })]
    expect(violation([...held, e('integrate', { op: 'o', task: 't1', pointer: 'main', from: 1, version: 2, paths: ['a.txt'] })])).toBeUndefined()
    expect(violation([...held, e('integrate', { op: 'o', task: 't1', pointer: 'main', from: 1, version: 2, paths: ['b.txt'] })])).toContain('without holding it')
    const frozen = [...held, e('freeze', { pointer: 'main', paths: [''] })]
    expect(violation([...frozen, e('integrate', { op: 'o', task: 't1', pointer: 'main', from: 1, version: 2, paths: ['a.txt'] })])).toContain('without an approval')
    expect(violation([...frozen, e('approve', { op: 'o' }), e('integrate', { op: 'o', task: 't1', pointer: 'main', from: 1, version: 2, paths: ['a.txt'] })])).toBeUndefined()
    expect(violation([...held, e('integrate', { op: 'o', task: 't1', pointer: 'main', from: 5, version: 6, paths: ['a.txt'] })])).toContain('but it was at v1')
  })

  test('a task that expires still holding or waiting, waits twice, or has two integrations waiting', () => {
    expect(violation([...start(), e('borrow', { id: 1, task: 't1', pointer: 'main', kind: 'mut', region: 'a.txt' }), e('expire', { task: 't1' })])).toContain('expired still holding')
    expect(violation([...start(), e('wait', { task: 't1', wait: 1 }), e('wait', { task: 't1', wait: 2 })])).toContain('waits twice')
    expect(violation([...start(), e('queue', { op: 'a', task: 't1' }), e('queue', { op: 'b', task: 't1' })])).toContain('two integrations')
    expect(violation([...start(), e('expire', { task: 't1' }), e('borrow', { id: 1, task: 't1', pointer: 'main', kind: 'mut', region: 'a.txt' })])).toContain('without a live lease')
  })
})
