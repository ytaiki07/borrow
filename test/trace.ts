// Holds what a repository recorded (its `log`) against the safety properties of spec/Integrate.tla,
// replaying the entries in order. TLC checks those properties on the model; this checks that the
// implementation's own runs keep them too. Every test that uses a `Repo` in the workerd projects
// is checked this way after it ends (test/trace-setup.ts).
import { covers } from './core.ts'

export interface Entry {
  seq: number
  at: number
  kind: string
  data: Record<string, any>
}

// The first property a run breaks, as a sentence, or undefined when it keeps them all.
export function violation(log: Entry[]): string | undefined {
  const pending = new Map<string, string>()
  const approved = new Set<string>()
  const freezes = new Map<string, string[]>()
  const versions = new Map<string, number>()
  for (const { seq, kind, data: d } of log) {
    const at = `entry ${seq} (${kind})`
    switch (kind) {
      case 'init':
      case 'pointer':
        versions.set(d.pointer, d.version)
        break
      case 'queue':
        // OnePendingPerTask.
        if ([...pending.values()].includes(d.task)) return `${at}: ${d.task} has two integrations waiting`
        pending.set(d.op, d.task)
        break
      case 'approve':
        if (!pending.has(d.op)) return `${at}: ${d.op} was approved, but it is not waiting`
        approved.add(d.op)
        break
      case 'settle':
        if (!pending.delete(d.op)) return `${at}: ${d.op} settled, but it was not waiting`
        break
      case 'integrate': {
        // A frozen pointer changes inside the freeze only through an approved integration.
        const frozen = freezes.get(d.pointer)
        if (frozen && !approved.has(d.op) && (d.paths as string[]).some((p) => frozen.some((f) => covers(f, p))))
          return `${at}: ${d.pointer} changed inside its freeze without an approval`
        // An integration is planned on the pointer's version and goes in on that same version.
        const was = versions.get(d.pointer)
        if (was !== undefined && was !== d.from) return `${at}: ${d.pointer} moved from v${d.from}, but it was at v${was}`
        versions.set(d.pointer, d.version)
        break
      }
      case 'move': {
        const was = versions.get(d.pointer)
        if (was !== undefined && was !== d.from) return `${at}: ${d.pointer} moved from v${d.from}, but it was at v${was}`
        if (freezes.has(d.pointer) && !d.approved) return `${at}: ${d.pointer} was moved during a freeze without an approval`
        versions.set(d.pointer, d.version)
        break
      }
      case 'freeze':
        freezes.set(d.pointer, d.paths)
        break
      case 'unfreeze':
        freezes.delete(d.pointer)
        break
    }
  }
  return undefined
}
