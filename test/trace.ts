// Holds what a repository recorded (its `log`) against the safety properties of spec/Borrow.tla,
// replaying the entries in order. TLC checks those properties on the model; this checks that the
// implementation's own runs keep them too. Every test that uses a `Repo` in the workerd projects
// is checked this way after it ends (test/trace-setup.ts).
import { covers, overlaps } from './core.ts'

export interface Entry {
  seq: number
  at: number
  kind: string
  data: Record<string, any>
}

interface Held {
  task: string
  pointer: string
  kind: string
  region: string
}

const pathOf = (region: string) => region.split('#')[0]!

// The first property a run breaks, as a sentence, or undefined when it keeps them all.
export function violation(log: Entry[]): string | undefined {
  const held = new Map<number, Held>()
  const alive = new Set<string>()
  const waits = new Map<number, string>()
  const pending = new Map<string, string>()
  const approved = new Set<string>()
  const freezes = new Map<string, string[]>()
  const versions = new Map<string, number>()
  const heldBy = (task: string) => [...held.values()].filter((h) => h.task === task)
  for (const { seq, kind, data: d } of log) {
    const at = `entry ${seq} (${kind})`
    switch (kind) {
      case 'init':
      case 'pointer':
        versions.set(d.pointer, d.version)
        break
      case 'open':
        alive.add(d.task)
        break
      case 'borrow': {
        // MutualExclusion: different tasks never hold overlapping &mut on one pointer.
        if (!alive.has(d.task)) return `${at}: ${d.task} borrowed without a live lease`
        if (d.kind === 'mut') {
          for (const h of held.values()) {
            if (h.kind === 'mut' && h.pointer === d.pointer && h.task !== d.task && overlaps(h.region, d.region))
              return `${at}: ${d.task} took ${d.region} on ${d.pointer} while ${h.task} held ${h.region}`
          }
        }
        held.set(d.id, { task: d.task, pointer: d.pointer, kind: d.kind, region: d.region })
        break
      }
      case 'remap': {
        const h = held.get(d.id)
        if (!h) return `${at}: borrow ${d.id} moved, but nobody holds it`
        h.region = d.region
        for (const o of held.values()) {
          if (o !== h && o.kind === 'mut' && h.kind === 'mut' && o.pointer === h.pointer && o.task !== h.task && overlaps(o.region, h.region))
            return `${at}: ${h.task}'s ${h.region} came to overlap ${o.task}'s ${o.region} on ${h.pointer}`
        }
        break
      }
      case 'release':
      case 'revoke':
        if (!held.delete(d.id)) return `${at}: borrow ${d.id} was given back, but nobody held it`
        break
      case 'wait':
        // A task waits for one thing at a time.
        if ([...waits.values()].includes(d.task)) return `${at}: ${d.task} waits twice`
        waits.set(d.wait, d.task)
        break
      case 'grant':
      case 'refuse':
      case 'cancel':
        if (!waits.delete(d.wait)) return `${at}: wait ${d.wait} ended, but nobody was waiting`
        break
      case 'queue':
        // OnePendingPerTask.
        if ([...pending.values()].includes(d.task)) return `${at}: ${d.task} has two integrations waiting`
        if (!alive.has(d.task)) return `${at}: ${d.task} queued an integration without a live lease`
        pending.set(d.op, d.task)
        break
      case 'approve':
        approved.add(d.op)
        break
      case 'settle':
        pending.delete(d.op)
        break
      case 'integrate': {
        // Only a holder's integration changes a pointer: every changed path is under a &mut of the task.
        const mine = heldBy(d.task).filter((h) => h.kind === 'mut' && h.pointer === d.pointer)
        for (const p of d.paths as string[]) {
          if (!mine.some((h) => covers(pathOf(h.region), p))) return `${at}: ${d.task} changed ${p} on ${d.pointer} without holding it`
        }
        // A frozen pointer changes inside the freeze only through an approved integration.
        const frozen = freezes.get(d.pointer)
        if (frozen && !approved.has(d.op) && (d.paths as string[]).some((p) => frozen.some((f) => covers(f, p))))
          return `${at}: ${d.pointer} changed inside its freeze without an approval`
        const was = versions.get(d.pointer)
        if (was !== undefined && was !== d.from) return `${at}: ${d.pointer} moved from v${d.from}, but it was at v${was}`
        versions.set(d.pointer, d.version)
        break
      }
      case 'move': {
        const was = versions.get(d.pointer)
        if (was !== undefined && was !== d.from) return `${at}: ${d.pointer} moved from v${d.from}, but it was at v${was}`
        versions.set(d.pointer, d.version)
        break
      }
      case 'freeze':
        freezes.set(d.pointer, d.paths)
        break
      case 'unfreeze':
        freezes.delete(d.pointer)
        break
      case 'expire':
        // A task whose lease ran out holds nothing and waits for nothing.
        if (heldBy(d.task).length > 0) return `${at}: ${d.task} expired still holding ${heldBy(d.task)[0]!.region}`
        if ([...waits.values()].includes(d.task)) return `${at}: ${d.task} expired still waiting`
        if ([...pending.values()].includes(d.task)) return `${at}: ${d.task} expired with an integration still waiting`
        alive.delete(d.task)
        break
    }
  }
  return undefined
}
