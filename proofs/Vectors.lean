import Proofs.Region
import Proofs.Chunks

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


/-- Bytes to cut: SplitMix64 of 0, 1, 2, ..., with the middle byte changed when `edited`. -/
def chunkData (n : Nat) (edited : Bool) : List UInt8 :=
  (List.range n).map (fun i =>
    let b := (Chunks.splitmix i.toUInt64).toUInt8
    if edited && i == n / 2 then b ^^^ 1 else b)

def chunkSizes : List Chunks.Sizes :=
  [⟨1, 0, 1⟩, ⟨1, 1, 3⟩, ⟨4, 7, 16⟩, ⟨2, 3, 8⟩, ⟨8, 15, 32⟩, ⟨16, 0, 16⟩, ⟨3, 63, 10⟩, ⟨5, 1, 5⟩]

def chunkLine (s : Chunks.Sizes) (n : Nat) (edited : Bool) : String :=
  let ends := Chunks.ends s (chunkData n edited)
  s!"[{s.min}, {s.mask}, {s.max}, {n}, {if edited then 1 else 0}, [{", ".intercalate (ends.map toString)}]]"

def main : IO Unit := do
  let regionPathJson := ", ".intercalate (regionPaths.map (fun p => s!"\"{"/".intercalate p}\""))
  let regionJson := ",\n    ".intercalate (regionPaths.map regionLine)
  let rangedJson := ", ".intercalate (rangedRegions.map (fun r => s!"\"{rangedName r}\""))
  let rangedCoversJson := ",\n    ".intercalate (rangedRegions.map (rangedLine Region.rcovers))
  let rangedOverlapsJson := ",\n    ".intercalate (rangedRegions.map (rangedLine Region.roverlaps))
  let chunkJson := ",\n    ".intercalate (chunkSizes.flatMap (fun sz => [0, 1, 2, 7, 50, 300, 1000].flatMap (fun n => [false, true].map (chunkLine sz n))))
  let mapJson := ",\n    ".intercalate (hunkLists.flatMap (fun hs => (List.range 6).flatMap (fun pos => [false, true].map (mapLine hs pos))))
  IO.println s!"\{\n  \"regionPaths\": [{regionPathJson}],\n  \"regionCovers\": \{\n    {regionJson}\n  },\n  \"rangedRegions\": [{rangedJson}],\n  \"rangedCovers\": \{\n    {rangedCoversJson}\n  },\n  \"rangedOverlaps\": \{\n    {rangedOverlapsJson}\n  },\n  \"mapPosition\": [\n    {mapJson}\n  ],\n  \"chunkEnds\": [\n    {chunkJson}\n  ]\n}"
