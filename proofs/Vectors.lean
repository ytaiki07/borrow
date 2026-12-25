import Proofs.Region

def words {α : Type} (alphabet : List α) : Nat → List (List α)
  | 0 => [[]]
  | n + 1 => words alphabet n ++ ((words alphabet n).filter (·.length == n)).flatMap (fun w => alphabet.map (w ++ [·]))

def regionSegments : List String := ["a", "b", "ab"]

def regionPaths : List (List String) := words regionSegments 3

def regionLine (r : List String) : String :=
  let bits := regionPaths.map (fun p => if Region.covers r p then '1' else '0')
  s!"\"{"/".intercalate r}\": \"{String.ofList bits}\""

def rangedPaths : List (List String) := [["a"], ["a", "b"], ["b"]]

def lineOptions : List (Option Region.Lines) :=
  none :: ((List.range 4).flatMap (fun s => ((List.range 4).filter (s ≤ ·)).map (fun e => some ⟨s, e⟩)))

def rangedRegions : List Region.Ranged :=
  rangedPaths.flatMap (fun p => lineOptions.map (fun l => ⟨p, l⟩))

def rangedName (r : Region.Ranged) : String :=
  let path := "/".intercalate r.path
  match r.lines with
  | none => path
  | some l => s!"{path}#L{l.start + 1}-{l.stop}"

def rangedLine (rel : Region.Ranged → Region.Ranged → Bool) (r : Region.Ranged) : String :=
  let bits := rangedRegions.map (fun p => if rel r p then '1' else '0')
  s!"\"{rangedName r}\": \"{String.ofList bits}\""

def singleHunks (from_ : Nat) (shift : Int) : List Region.Hunk :=
  ((List.range 5).filter (from_ ≤ ·)).flatMap (fun a0 =>
    ((List.range 5).filter (a0 ≤ ·)).flatMap (fun a1 =>
      ((List.range 3).filter (fun k => !(a0 = a1 && k = 0))).map (fun k =>
        let b0 := (a0 : Int) + shift
        ⟨a0, a1, b0.toNat, b0.toNat + k⟩)))

def hunkLists : List (List Region.Hunk) :=
  [[]] ++ (singleHunks 0 0).map (fun h => [h]) ++
    (singleHunks 0 0).flatMap (fun h => (singleHunks (h.a1 + 1) ((h.b1 : Int) - h.a1)).map (fun g => [h, g]))

def hunkJson (h : Region.Hunk) : String := s!"[{h.a0}, {h.a1}, {h.b0}, {h.b1}]"

def mapLine (hs : List Region.Hunk) (pos : Nat) (after : Bool) : String :=
  let r := match Region.mapPos pos after hs 0 with | none => "null" | some v => toString v
  s!"[[{", ".intercalate (hs.map hunkJson)}], {pos}, {if after then 1 else 0}, {r}]"

def main : IO Unit := do
  let regionPathJson := ", ".intercalate (regionPaths.map (fun p => s!"\"{"/".intercalate p}\""))
  let regionJson := ",\n    ".intercalate (regionPaths.map regionLine)
  let rangedJson := ", ".intercalate (rangedRegions.map (fun r => s!"\"{rangedName r}\""))
  let rangedCoversJson := ",\n    ".intercalate (rangedRegions.map (rangedLine Region.rcovers))
  let rangedOverlapsJson := ",\n    ".intercalate (rangedRegions.map (rangedLine Region.roverlaps))
  let mapJson := ",\n    ".intercalate (hunkLists.flatMap (fun hs => (List.range 6).flatMap (fun pos => [false, true].map (mapLine hs pos))))
  IO.println s!"\{\n  \"regionPaths\": [{regionPathJson}],\n  \"regionCovers\": \{\n    {regionJson}\n  },\n  \"rangedRegions\": [{rangedJson}],\n  \"rangedCovers\": \{\n    {rangedCoversJson}\n  },\n  \"rangedOverlaps\": \{\n    {rangedOverlapsJson}\n  },\n  \"mapPosition\": [\n    {mapJson}\n  ]\n}"
