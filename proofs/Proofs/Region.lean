namespace Region

def covers : List String → List String → Bool
  | [], _ => true
  | _ :: _, [] => false
  | r :: rs, p :: ps => r == p && covers rs ps

def overlaps (a b : List String) : Bool := covers a b || covers b a

theorem covers_refl (a : List String) : covers a a = true := by
  induction a with
  | nil => rfl
  | cons x xs ih => simp [covers, ih]

theorem covers_trans {a b c : List String} (h₁ : covers a b = true) (h₂ : covers b c = true) : covers a c = true := by
  induction a generalizing b c with
  | nil => rfl
  | cons x xs ih =>
    cases b with
    | nil => simp [covers] at h₁
    | cons y ys =>
      cases c with
      | nil => simp [covers] at h₂
      | cons z zs =>
        simp [covers] at h₁ h₂ ⊢
        exact ⟨h₁.1.trans h₂.1, ih h₁.2 h₂.2⟩

theorem overlaps_symm (a b : List String) : overlaps a b = overlaps b a := by
  simp [overlaps, Bool.or_comm]

theorem covering_one_path_overlaps {a b p : List String} (ha : covers a p = true) (hb : covers b p = true) : overlaps a b = true := by
  induction a generalizing b p with
  | nil => simp [overlaps, covers]
  | cons x xs ih =>
    cases p with
    | nil => simp [covers] at ha
    | cons y ys =>
      cases b with
      | nil => simp [overlaps, covers]
      | cons z zs =>
        simp [covers] at ha hb
        have := ih ha.2 hb.2
        simp [overlaps, covers] at this ⊢
        rcases this with h | h
        · exact Or.inl ⟨ha.1.trans hb.1.symm, h⟩
        · exact Or.inr ⟨hb.1.trans ha.1.symm, h⟩

theorem disjoint_regions_share_no_path {a b : List String} (h : overlaps a b = false) (p : List String) :
    ¬ (covers a p = true ∧ covers b p = true) := by
  intro ⟨ha, hb⟩
  have := covering_one_path_overlaps ha hb
  simp_all

theorem ancestor_of_overlap_overlaps {a b c : List String} (hab : covers a b = true) (hbc : overlaps b c = true) : overlaps a c = true := by
  simp only [overlaps, Bool.or_eq_true] at hbc
  rcases hbc with h | h
  · simp [overlaps, covers_trans hab h]
  · exact covering_one_path_overlaps hab h

structure Lines where
  start : Nat
  stop : Nat
deriving DecidableEq

def Lines.holds (l : Lines) (k : Nat) : Bool := l.start ≤ k && k < l.stop

def linesContain (o i : Lines) : Bool := o.start ≤ i.start && i.stop ≤ o.stop

def linesOverlap (a b : Lines) : Bool :=
  if a.start = a.stop ∧ b.start = b.stop then false
  else if a.start = a.stop then b.start < a.start && a.start < b.stop
  else if b.start = b.stop then a.start < b.start && b.start < a.stop
  else a.start < b.stop && b.start < a.stop

structure Ranged where
  path : List String
  lines : Option Lines

def rcovers (a b : Ranged) : Bool :=
  covers a.path b.path &&
    match a.lines with
    | none => true
    | some l => a.path == b.path && match b.lines with
      | none => false
      | some m => linesContain l m

def roverlaps (a b : Ranged) : Bool :=
  (covers a.path b.path || covers b.path a.path) &&
    match a.lines, b.lines with
    | some l, some m => if a.path == b.path then linesOverlap l m else true
    | _, _ => true

theorem linesOverlap_symm (a b : Lines) : linesOverlap a b = linesOverlap b a := by
  unfold linesOverlap
  by_cases ha : a.start = a.stop <;> by_cases hb : b.start = b.stop
  · simp only [ha, hb, and_self, ite_true]
  · simp only [ha, hb, and_false, and_true, ite_false, ite_true]
  · simp only [ha, hb, and_false, false_and, ite_false, ite_true]
  · simp only [ha, hb, and_false, ite_false]
    exact Bool.eq_iff_iff.mpr (by simp; omega)

theorem roverlaps_symm (a b : Ranged) : roverlaps a b = roverlaps b a := by
  unfold roverlaps
  cases ha : a.lines <;> cases hb : b.lines <;> simp [Bool.or_comm]
  rename_i l m
  by_cases hp : a.path = b.path
  · simp [hp, linesOverlap_symm]
  · have : ¬ b.path = a.path := fun h => hp h.symm
    simp [hp, this]

theorem disjoint_lines_share_no_line {a b : Lines} (h : linesOverlap a b = false) (k : Nat) :
    ¬ (a.holds k = true ∧ b.holds k = true) := by
  intro ⟨ha, hb⟩
  simp [Lines.holds] at ha hb
  unfold linesOverlap at h
  by_cases h1 : a.start = a.stop <;> by_cases h2 : b.start = b.stop <;> simp [h1, h2] at h <;> omega

theorem contained_line_is_held {o i : Lines} (h : linesContain o i = true) {k : Nat} (hk : i.holds k = true) :
    o.holds k = true := by
  simp [linesContain, Lines.holds] at h hk ⊢
  omega

theorem covering_one_line_overlaps {a b : Ranged} {path : List String} {k : Nat}
    (ha : rcovers a ⟨path, some ⟨k, k + 1⟩⟩ = true) (hb : rcovers b ⟨path, some ⟨k, k + 1⟩⟩ = true) :
    roverlaps a b = true := by
  have hpa : covers a.path path = true := by simp [rcovers] at ha; exact ha.1
  have hpb : covers b.path path = true := by simp [rcovers] at hb; exact hb.1
  have hov : overlaps a.path b.path = true := covering_one_path_overlaps hpa hpb
  unfold roverlaps
  simp only [overlaps] at hov
  rw [hov, Bool.true_and]
  cases hl : a.lines with
  | none => cases b.lines <;> rfl
  | some l =>
    cases hm : b.lines with
    | none => rfl
    | some m =>
      simp [rcovers, hl] at ha
      simp [rcovers, hm] at hb
      have e : a.path = b.path := ha.2.1.trans hb.2.1.symm
      simp only [e, ite_true, beq_self_eq_true]
      have hl' := ha.2.2
      have hm' := hb.2.2
      simp [linesContain] at hl' hm'
      unfold linesOverlap
      by_cases h1 : l.start = l.stop <;> by_cases h2 : m.start = m.stop <;> simp [h1, h2] <;> omega

theorem disjoint_ranged_share_no_line {a b : Ranged} (h : roverlaps a b = false) (path : List String) (k : Nat) :
    ¬ (rcovers a ⟨path, some ⟨k, k + 1⟩⟩ = true ∧ rcovers b ⟨path, some ⟨k, k + 1⟩⟩ = true) := by
  intro ⟨ha, hb⟩
  have := covering_one_line_overlaps ha hb
  simp_all

structure Hunk where
  a0 : Nat
  a1 : Nat
  b0 : Nat
  b1 : Nat

def mapPos (pos : Nat) (after : Bool) : List Hunk → Int → Option Int
  | [], shift => some (pos + shift)
  | h :: hs, shift =>
    if h.a1 < pos ∨ (h.a1 = pos ∧ (h.a0 < h.a1 ∨ after = true)) then mapPos pos after hs ((h.b1 : Int) - h.a1)
    else if pos ≤ h.a0 then some (pos + shift)
    else none

theorem mapPos_inside_is_none (pos : Nat) (after : Bool) (h : Hunk) (hs : List Hunk) (shift : Int)
    (lo : h.a0 < pos) (hi : pos < h.a1) : mapPos pos after (h :: hs) shift = none := by
  have c1 : ¬ (h.a1 < pos ∨ (h.a1 = pos ∧ (h.a0 < h.a1 ∨ after = true))) := by
    intro hc
    rcases hc with hc | ⟨hc, _⟩ <;> omega
  have c2 : ¬ pos ≤ h.a0 := by omega
  simp only [mapPos, c1, c2, ite_false]

theorem mapPos_no_hunks (pos : Nat) (after : Bool) : mapPos pos after [] 0 = some pos := by
  simp [mapPos]

end Region
