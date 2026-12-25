///|
priv struct Region {
  path : String
  lines : (Int, Int)?
}

///|
fn normalize_path(path : StringView) -> String? {
  if path.has_prefix("/") {
    return None
  }
  let mut end = path.length()
  while end > 0 && path.code_unit_at(end - 1) == '/' {
    end = end - 1
  }
  let trimmed = path.exact_view(end~)
  if trimmed == "" || trimmed == "." {
    return Some("")
  }
  let parts = []
  for part in trimmed.split("/") {
    if part == "" || part == "." || part == ".." {
      return None
    }
    parts.push(part.to_owned())
  }
  Some(parts.join("/"))
}

///|
fn parse_number(s : StringView) -> Int? {
  if s.length() == 0 || s.length() > 9 {
    return None
  }
  let mut n = 0
  for c in s {
    if c < '0' || c > '9' {
      return None
    }
    n = n * 10 + (c.to_int() - '0'.to_int())
  }
  Some(n)
}

///|
fn parse_region(region : String) -> Region? {
  match region.find("#") {
    None => normalize_path(region).map(fn(path) { { path, lines: None } })
    Some(hash) => {
      guard normalize_path(region.exact_view(end=hash)) is Some(path) else {
        return None
      }
      if path == "" {
        return None
      }
      let spec = region.exact_view(start=hash + 1)
      if !spec.has_prefix("L") {
        return None
      }
      let body = spec.exact_view(start=1)
      let (first, last) = match body.find("-") {
        None =>
          match parse_number(body) {
            Some(n) => (n, n)
            None => return None
          }
        Some(dash) =>
          match
            (
              parse_number(body.exact_view(end=dash)),
              parse_number(body.exact_view(start=dash + 1)),
            ) {
            (Some(a), Some(b)) => (a, b)
            _ => return None
          }
      }
      if first < 1 || last < first - 1 {
        return None
      }
      Some({ path, lines: Some((first - 1, last)) })
    }
  }
}

///|
fn format_region(r : Region) -> String {
  match r.lines {
    None => r.path
    Some((start, end)) => "\{r.path}#L\{start + 1}-\{end}"
  }
}

///|
fn path_covers(region : String, path : String) -> Bool {
  region == "" || path == region || path.has_prefix(region + "/")
}

///|
fn lines_contain(outer : (Int, Int), inner : (Int, Int)) -> Bool {
  outer.0 <= inner.0 && inner.1 <= outer.1
}

///|
fn lines_overlap(a : (Int, Int), b : (Int, Int)) -> Bool {
  let (a0, a1) = a
  let (b0, b1) = b
  if a0 == a1 && b0 == b1 {
    false
  } else if a0 == a1 {
    b0 < a0 && a0 < b1
  } else if b0 == b1 {
    a0 < b0 && b0 < a1
  } else {
    a0 < b1 && b0 < a1
  }
}

///|
fn region_covers(a : Region, b : Region) -> Bool {
  if !path_covers(a.path, b.path) {
    return false
  }
  match (a.lines, b.lines) {
    (None, _) => true
    (Some(outer), Some(inner)) => a.path == b.path && lines_contain(outer, inner)
    (Some(_), None) => false
  }
}

///|
fn region_overlaps(a : Region, b : Region) -> Bool {
  if !path_covers(a.path, b.path) && !path_covers(b.path, a.path) {
    return false
  }
  match (a.lines, b.lines) {
    (Some(x), Some(y)) if a.path == b.path => lines_overlap(x, y)
    _ => true
  }
}

///|
#export_name("normalizeRegion")
pub fn normalize_region(region : String) -> String? {
  parse_region(region).map(format_region)
}

///|
#export_name("regionPath")
pub fn region_path(region : String) -> String? {
  parse_region(region).map(fn(r) { r.path })
}

///|
#export_name("regionLines")
pub fn region_lines(region : String) -> FixedArray[Int]? {
  match parse_region(region) {
    Some({ lines: Some((start, end)), .. }) => Some([start, end])
    _ => None
  }
}

///|
#export_name("lineRegion")
pub fn line_region(path : String, start : Int, end : Int) -> String? {
  guard normalize_path(path) is Some(p) else { return None }
  if p == "" || start < 0 || end < start {
    return None
  }
  Some(format_region({ path: p, lines: Some((start, end)) }))
}

///|
#export_name("covers")
pub fn covers(a : String, b : String) -> Bool {
  match (parse_region(a), parse_region(b)) {
    (Some(x), Some(y)) => region_covers(x, y)
    _ => false
  }
}

///|
#export_name("overlaps")
pub fn overlaps(a : String, b : String) -> Bool {
  match (parse_region(a), parse_region(b)) {
    (Some(x), Some(y)) => region_overlaps(x, y)
    _ => true
  }
}
