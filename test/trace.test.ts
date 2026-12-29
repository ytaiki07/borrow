import { describe, expect, test } from 'vitest'

import { violation, type Entry } from './trace.ts'

let seq = 0
const e = (kind: string, data: Record<string, unknown>): Entry => ({ seq: ++seq, at: 0, kind, data })
const start = () => [e('init', { pointer: 'main', version: 1 })]

describe('the trace check finds a run that breaks the specification', () => {
  test('an integration inside a freeze without approval, or from a version the pointer was not at', () => {
    const into = (from: number) => e('integrate', { op: 'o', task: 't1', pointer: 'main', from, version: from + 1, paths: ['a.txt'] })
    expect(violation([...start(), into(1)])).toBeUndefined()
    const frozen = [...start(), e('freeze', { pointer: 'main', paths: [''] })]
    expect(violation([...frozen, into(1)])).toContain('without an approval')
    expect(violation([...frozen, e('queue', { op: 'o', task: 't1' }), e('approve', { op: 'o' }), into(1)])).toBeUndefined()
    expect(violation([...start(), into(5)])).toContain('but it was at v1')
    expect(violation([...frozen, e('move', { pointer: 'main', from: 1, version: 1 })])).toContain('during a freeze')
  })

  test('a task with two integrations waiting, or an outcome for one that was not waiting', () => {
    expect(violation([...start(), e('queue', { op: 'a', task: 't1' }), e('queue', { op: 'b', task: 't1' })])).toContain('two integrations')
    expect(violation([...start(), e('settle', { op: 'a', task: 't1' })])).toContain('was not waiting')
    expect(violation([...start(), e('approve', { op: 'a' })])).toContain('is not waiting')
  })
})
