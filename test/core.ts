// The core's region and line calculations (blood/core), called on their own through the `bc_*`
// exports of the server's WebAssembly module, so the tests can hold them against the Lean model.
// The server itself calls them inside Blood; nothing here is part of it.
import wasm from '../dist/borrow.wasm'

interface Exports {
  memory: WebAssembly.Memory
  __wasm_call_ctors?: () => void
  blood_alloc(size: number, align: number): number
  blood_free(ptr: number, size: number): void
  bc_normalize_region(p: number, n: number, out: number, outN: number): number
  bc_region_path(p: number, n: number, out: number, outN: number): number
  bc_region_lines(p: number, n: number, out: number, outN: number): number
  bc_line_region(p: number, n: number, start: number, end: number, out: number, outN: number): number
  bc_covers(a: number, an: number, b: number, bn: number): number
  bc_overlaps(a: number, an: number, b: number, bn: number): number
  bc_line_count(p: number, n: number): number
  bc_line_hunks(a: number, an: number, b: number, bn: number, out: number, outN: number): number
  bc_map_position(pos: number, h: number, hn: number, after: number): number
  bc_chunk_ends(d: number, dn: number, min: number, mask: number, max: number, out: number, outN: number): number
  bc_map_range(start: number, end: number, h: number, hn: number, own: number, out: number, outN: number): number
  bc_touches_inside(h: number, hn: number, start: number, end: number): number
  bc_splice(b: number, bn: number, o: number, on: number, t: number, tn: number, r: number, rn: number, out: number, outN: number): number
  bc_merge3(b: number, bn: number, o: number, on: number, t: number, tn: number, out: number, outN: number, l: number, ln: number): number
}

const NONE = -1
const SHORT = -2

// The bc_* functions never call the host.
const refuse = () => {
  throw new Error('bc_* functions do not call the host')
}
const host = { env: { bh_now: refuse, bh_sql: refuse, bh_take: refuse, bh_io: refuse, bh_put: refuse, bh_effect: refuse } }

const e = new WebAssembly.Instance(wasm as WebAssembly.Module, host).exports as unknown as Exports
e.__wasm_call_ctors?.()

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// One argument in wasm memory: bytes or u32s, freed after the call.
interface Arg {
  ptr: number
  size: number
  count: number
}

class Call {
  private readonly args: Arg[] = []

  private alloc(size: number): number {
    const ptr = e.blood_alloc(Math.max(size, 1), 16) >>> 0
    if (ptr === 0) throw new Error('the core ran out of memory')
    return ptr
  }

  bytes(data: Uint8Array): Arg {
    const ptr = this.alloc(data.length)
    new Uint8Array(e.memory.buffer, ptr, data.length).set(data)
    const a = { ptr, size: data.length, count: data.length }
    this.args.push(a)
    return a
  }

  text(s: string): Arg {
    return this.bytes(encoder.encode(s))
  }

  u32s(values: number[] | ArrayLike<number>): Arg {
    const ptr = this.alloc(values.length * 4)
    new Uint32Array(e.memory.buffer, ptr, values.length).set(values)
    const a = { ptr, size: values.length * 4, count: values.length }
    this.args.push(a)
    return a
  }

  out(bytes: number): Arg {
    const ptr = this.alloc(bytes)
    const a = { ptr, size: bytes, count: bytes }
    this.args.push(a)
    return a
  }

  outU32(count: number): Arg {
    const ptr = this.alloc(count * 4)
    const a = { ptr, size: count * 4, count }
    this.args.push(a)
    return a
  }

  readText(a: Arg, n: number): string {
    return decoder.decode(new Uint8Array(e.memory.buffer, a.ptr, n))
  }

  readU32(a: Arg, n: number): number[] {
    return [...new Uint32Array(e.memory.buffer, a.ptr, n)]
  }

  free() {
    for (const a of this.args.splice(0)) e.blood_free(a.ptr, Math.max(a.size, 1))
  }
}

function call<T>(fn: (c: Call) => T): T {
  const c = new Call()
  try {
    return fn(c)
  } finally {
    c.free()
  }
}

// Text answers: retries with a bigger buffer when the first is too small.
function textAnswer(fn: (c: Call, out: Arg) => number, guess: number): string | undefined {
  for (let size = Math.max(guess, 64); ; size *= 4) {
    const r = call((c) => {
      const out = c.out(size)
      const n = fn(c, out)
      return n >= 0 ? { text: c.readText(out, n) } : n
    })
    if (r === NONE) return undefined
    if (r !== SHORT) return (r as { text: string }).text
  }
}

const utf8Length = (s: string) => encoder.encode(s).length

export function normalizeRegion(r: string): string | undefined {
  return textAnswer(
    (c, out) => {
      const a = c.text(r)
      return e.bc_normalize_region(a.ptr, a.count, out.ptr, out.count)
    },
    utf8Length(r) + 8,
  )
}

export function regionPath(r: string): string | undefined {
  return textAnswer(
    (c, out) => {
      const a = c.text(r)
      return e.bc_region_path(a.ptr, a.count, out.ptr, out.count)
    },
    utf8Length(r) + 8,
  )
}

export function regionLines(r: string): number[] | undefined {
  return call((c) => {
    const a = c.text(r)
    const out = c.outU32(2)
    const n = e.bc_region_lines(a.ptr, a.count, out.ptr, out.count)
    return n < 0 ? undefined : c.readU32(out, 2)
  })
}

export function lineRegion(path: string, start: number, end: number): string | undefined {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > 0xffffffff) return undefined
  return textAnswer(
    (c, out) => {
      const a = c.text(path)
      return e.bc_line_region(a.ptr, a.count, start, end, out.ptr, out.count)
    },
    utf8Length(path) + 32,
  )
}

export function covers(a: string, b: string): boolean {
  return call((c) => {
    const x = c.text(a)
    const y = c.text(b)
    return e.bc_covers(x.ptr, x.count, y.ptr, y.count) === 1
  })
}

export function overlaps(a: string, b: string): boolean {
  return call((c) => {
    const x = c.text(a)
    const y = c.text(b)
    return e.bc_overlaps(x.ptr, x.count, y.ptr, y.count) === 1
  })
}

export function lineCount(text: string): number {
  return call((c) => {
    const a = c.text(text)
    return e.bc_line_count(a.ptr, a.count) >>> 0
  })
}

const newlines = (s: string) => {
  let n = 0
  for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) n++
  return n
}

// Flat [a0, a1, b0, b1, ...] for each hunk that turns `a` into `b`.
export function lineHunks(a: string, b: string): number[] {
  // There are never more hunks than lines in the two texts together, plus one.
  const most = (newlines(a) + newlines(b) + 2) * 4
  return call((c) => {
    const x = c.text(a)
    const y = c.text(b)
    const out = c.outU32(most)
    const n = e.bc_line_hunks(x.ptr, x.count, y.ptr, y.count, out.ptr, out.count)
    if (n < 0) throw new Error('the core could not compute hunks')
    return c.readU32(out, n)
  })
}

export function mapPosition(pos: number, hunks: number[], after: boolean): number | undefined {
  return call((c) => {
    const h = c.u32s(hunks)
    const r = e.bc_map_position(pos, h.ptr, h.count, after ? 1 : 0)
    return r === NONE ? undefined : r >>> 0
  })
}

export function mapRange(start: number, end: number, hunks: number[], own: boolean): number[] | undefined {
  return call((c) => {
    const h = c.u32s(hunks)
    const out = c.outU32(2)
    const n = e.bc_map_range(start, end, h.ptr, h.count, own ? 1 : 0, out.ptr, out.count)
    return n < 0 ? undefined : c.readU32(out, 2)
  })
}

export function touchesInside(hunks: number[], start: number, end: number): boolean {
  return call((c) => {
    const h = c.u32s(hunks)
    return e.bc_touches_inside(h.ptr, h.count, start, end) === 1
  })
}

// `ours` changes inside the borrowed `ranges` (flat [start, end, ...] in `base`) put into `theirs`.
export function splice(base: string, ours: string, theirs: string, ranges: number[]): string | undefined {
  const b = encoder.encode(base)
  const o = encoder.encode(ours)
  const t = encoder.encode(theirs)
  // The result is lines of ours and theirs, plus at most one added newline per line.
  const most = o.length + t.length + newlines(ours) + newlines(theirs) + 2
  return call((c) => {
    const bb = c.bytes(b)
    const oo = c.bytes(o)
    const tt = c.bytes(t)
    const rr = c.u32s(ranges)
    const out = c.out(most)
    const n = e.bc_splice(bb.ptr, bb.count, oo.ptr, oo.count, tt.ptr, tt.count, rr.ptr, rr.count, out.ptr, out.count)
    if (n === SHORT) throw new Error('the spliced text did not fit')
    return n === NONE ? undefined : c.readText(out, n)
  })
}

// The three-way merge `pull` does: the merged text, and the [start, end) lines of it where theirs
// changed what ours changed too.
export function merge3(base: string, ours: string, theirs: string): { text: string; conflicts: [number, number][] } {
  const b = encoder.encode(base)
  const o = encoder.encode(ours)
  const t = encoder.encode(theirs)
  const most = o.length + t.length + newlines(ours) + newlines(theirs) + 2
  const ranges = 1 + 2 * (newlines(ours) + newlines(theirs) + 2)
  return call((c) => {
    const bb = c.bytes(b)
    const oo = c.bytes(o)
    const tt = c.bytes(t)
    const out = c.out(most)
    const ls = c.outU32(ranges)
    const n = e.bc_merge3(bb.ptr, bb.count, oo.ptr, oo.count, tt.ptr, tt.count, out.ptr, out.count, ls.ptr, ls.count)
    if (n === SHORT) throw new Error('the merged text did not fit')
    const flat = c.readU32(ls, ranges)
    const conflicts: [number, number][] = []
    for (let i = 0; i < (flat[0] ?? 0); i++) conflicts.push([flat[1 + 2 * i] ?? 0, flat[2 + 2 * i] ?? 0])
    return { text: c.readText(out, n), conflicts }
  })
}

// Where each content-defined chunk of `data` ends (blood/core/chunks.blood).
export function chunkEnds(data: Uint8Array, min: number, mask: number, max: number): number[] {
  return call((c) => {
    const d = c.bytes(data)
    const out = c.outU32(data.length + 1)
    const n = e.bc_chunk_ends(d.ptr, d.count, min, mask, max, out.ptr, out.count)
    if (n < 0) throw new Error('the core could not cut chunks')
    return c.readU32(out, n)
  })
}
