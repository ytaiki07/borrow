///|
priv struct Hunk {
  a0 : Int
  a1 : Int
  b0 : Int
  b1 : Int
}

///|
fn split_lines(text : String) -> Array[String] {
  let lines = []
  let mut start = 0
  for i in 0..<text.length() {
    if text.code_unit_at(i) == '\n' {
      lines.push(text.exact_view(start~, end=i + 1).to_owned())
      start = i + 1
    }
  }
  if start < text.length() {
    lines.push(text.exact_view(start~).to_owned())
  }
  lines
}

///|
fn join_lines(lines : Array[String]) -> String {
  let buf = StringBuilder()
  for i, line in lines {
    buf.write_string(line)
    if i < lines.length() - 1 && !line.has_suffix("\n") {
      buf.write_char('\n')
    }
  }
  buf.to_string()
}

///|
fn hunks_of(a : String, b : String) -> Array[Hunk] {
  let old = split_lines(a)
  let new = split_lines(b)
  let out = []
  let mut cur : Hunk? = None
  for edit in @diff.Diff(old=old[:], new=new[:]).edits() {
    match edit {
      Equal(..) =>
        if cur is Some(h) {
          out.push(h)
          cur = None
        }
      Delete(old_index~, old_len~, new_index~) =>
        cur = Some(
          match cur {
            Some(h) => { ..h, a1: old_index + old_len }
            None =>
              {
                a0: old_index,
                a1: old_index + old_len,
                b0: new_index,
                b1: new_index,
              }
          },
        )
      Insert(old_index~, new_index~, new_len~) =>
        cur = Some(
          match cur {
            Some(h) => { ..h, b1: new_index + new_len }
            None =>
              {
                a0: old_index,
                a1: old_index,
                b0: new_index,
                b1: new_index + new_len,
              }
          },
        )
    }
  }
  if cur is Some(h) {
    out.push(h)
  }
  out
}

///|
fn unflatten(hunks : FixedArray[Int]) -> Array[Hunk] {
  let out = []
  for i = 0; i + 3 < hunks.length(); i = i + 4 {
    out.push({
      a0: hunks[i],
      a1: hunks[i + 1],
      b0: hunks[i + 2],
      b1: hunks[i + 3],
    })
  }
  out
}

///|
fn map_pos(pos : Int, hunks : Array[Hunk], after : Bool) -> Int? {
  let mut shift = 0
  for h in hunks {
    if h.a1 < pos || (h.a1 == pos && (h.a0 < h.a1 || after)) {
      shift = h.b1 - h.a1
      continue
    }
    if h.a0 >= pos {
      break
    }
    return None
  }
  Some(pos + shift)
}

///|
fn map_range_of(
  range : (Int, Int),
  hunks : Array[Hunk],
  own : Bool,
) -> (Int, Int)? {
  let (start, end) = range
  let (start_after, end_after) = if own {
    (false, true)
  } else if start == end {
    (true, true)
  } else {
    (true, false)
  }
  guard map_pos(start, hunks, start_after) is Some(s) else { return None }
  guard map_pos(end, hunks, end_after) is Some(e) else { return None }
  if e < s {
    None
  } else {
    Some((s, e))
  }
}

///|
fn touches_inside_of(h : Hunk, r : (Int, Int)) -> Bool {
  let (start, end) = r
  if h.a0 == h.a1 {
    start < h.a0 && h.a0 < end
  } else if start == end {
    h.a0 < start && start < h.a1
  } else {
    h.a0 < end && start < h.a1
  }
}

///|
fn union_ranges(ranges : FixedArray[Int]) -> Array[(Int, Int)] {
  let sorted = []
  for i = 0; i + 1 < ranges.length(); i = i + 2 {
    sorted.push((ranges[i], ranges[i + 1]))
  }
  sorted.sort_by(fn(x, y) {
    if x.0 != y.0 {
      x.0.compare(y.0)
    } else {
      x.1.compare(y.1)
    }
  })
  let out : Array[(Int, Int)] = []
  for r in sorted {
    match out.last() {
      Some(last) if r.0 <= last.1 =>
        out[out.length() - 1] = (last.0, if r.1 > last.1 { r.1 } else { last.1 })
      _ => out.push(r)
    }
  }
  out
}

///|
fn hunk_covered(h : Hunk, own : Array[(Int, Int)]) -> Bool {
  own.iter().any(fn(r) { r.0 <= h.a0 && h.a1 <= r.1 })
}

///|
#export_name("lineCount")
pub fn line_count(text : String) -> Int {
  split_lines(text).length()
}

///|
#export_name("lineHunks")
pub fn line_hunks(a : String, b : String) -> FixedArray[Int] {
  let hs = hunks_of(a, b)
  let out = FixedArray::make(hs.length() * 4, 0)
  for i, h in hs {
    out[i * 4] = h.a0
    out[i * 4 + 1] = h.a1
    out[i * 4 + 2] = h.b0
    out[i * 4 + 3] = h.b1
  }
  out
}

///|
#export_name("mapPosition")
pub fn map_position(pos : Int, hunks : FixedArray[Int], after : Bool) -> Int? {
  map_pos(pos, unflatten(hunks), after)
}

///|
#export_name("mapRange")
pub fn map_range(
  start : Int,
  end : Int,
  hunks : FixedArray[Int],
  own : Bool,
) -> FixedArray[Int]? {
  map_range_of((start, end), unflatten(hunks), own).map(fn(r) { [r.0, r.1] })
}

///|
#export_name("touchesInside")
pub fn touches_inside(hunks : FixedArray[Int], start : Int, end : Int) -> Bool {
  unflatten(hunks).iter().any(fn(h) { touches_inside_of(h, (start, end)) })
}

///|
#export_name("splice")
pub fn splice(
  base : String,
  ours : String,
  theirs : String,
  ranges : FixedArray[Int],
) -> String? {
  let own = union_ranges(ranges)
  let our_hunks = hunks_of(base, ours)
  if !our_hunks.iter().all(fn(h) { hunk_covered(h, own) }) {
    return None
  }
  let their_hunks = hunks_of(base, theirs)
  if their_hunks
    .iter()
    .any(fn(h) { own.iter().any(fn(r) { touches_inside_of(h, r) }) }) {
    return None
  }
  let o = split_lines(ours)
  let t = split_lines(theirs)
  for i = own.length() - 1; i >= 0; i = i - 1 {
    guard map_range_of(own[i], our_hunks, true) is Some(from) else {
      return None
    }
    guard map_range_of(own[i], their_hunks, false) is Some(to) else {
      return None
    }
    let replaced = []
    for k in 0..<to.0 {
      replaced.push(t[k])
    }
    for k in from.0..<from.1 {
      replaced.push(o[k])
    }
    for k in to.1..<t.length() {
      replaced.push(t[k])
    }
    t.clear()
    t.push_iter(replaced.iter())
  }
  Some(join_lines(t))
}
