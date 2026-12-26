namespace Chunks

/-- How large chunks may be: a chunk ends where the rolling hash has its `mask` bits clear, but
never before `min` bytes, and always at `max`. -/
structure Sizes where
  min : Nat
  mask : UInt64
  max : Nat

def splitmix (x : UInt64) : UInt64 :=
  let z := x + 0x9e3779b97f4a7c15
  let a := (z ^^^ (z >>> 30)) * 0xbf58476d1ce4e5b9
  let b := (a ^^^ (a >>> 27)) * 0x94d049bb133111eb
  b ^^^ (b >>> 31)

def gear (b : UInt8) : UInt64 := splitmix b.toUInt64

def step (h : UInt64) (b : UInt8) : UInt64 := (h <<< 1) + gear b

/-- Where the first chunk of `d` ends, counting `len` bytes already in it. -/
def scan (s : Sizes) : List UInt8 → UInt64 → Nat → Nat
  | [], _, len => len
  | b :: bs, h, len =>
    if (len + 1 ≥ s.min ∧ step h b &&& s.mask = 0) ∨ len + 1 ≥ s.max then len + 1
    else scan s bs (step h b) (len + 1)

def firstCut (s : Sizes) (d : List UInt8) : Nat := scan s d 0 0

theorem scan_gt (s : Sizes) (b : UInt8) (bs : List UInt8) (h : UInt64) (len : Nat) :
    len < scan s (b :: bs) h len := by
  induction bs generalizing b h len with
  | nil => simp only [scan]; split <;> omega
  | cons c cs ih =>
    simp only [scan]
    split
    · omega
    · have := ih c (step h b) (len + 1)
      simp only [scan] at this
      omega

theorem scan_le_length (s : Sizes) (d : List UInt8) (h : UInt64) (len : Nat) :
    scan s d h len ≤ len + d.length := by
  induction d generalizing h len with
  | nil => simp [scan]
  | cons b bs ih =>
    simp only [scan, List.length_cons]
    split
    · omega
    · have := ih (step h b) (len + 1); omega

theorem scan_le_max (s : Sizes) (d : List UInt8) (h : UInt64) (len : Nat) (hl : len < s.max) :
    scan s d h len ≤ s.max := by
  induction d generalizing h len with
  | nil => simp [scan]; omega
  | cons b bs ih =>
    simp only [scan]
    split
    · omega
    · rename_i hc
      apply ih
      omega

/-- A chunk that ends before the data does is at least `min` long (or `max` is below `min`). -/
theorem scan_early (s : Sizes) (d : List UInt8) (h : UInt64) (len : Nat) (hm : s.min ≤ s.max)
    (he : scan s d h len < len + d.length) : s.min ≤ scan s d h len := by
  induction d generalizing h len with
  | nil => simp [scan] at he
  | cons b bs ih =>
    simp only [List.length_cons] at he
    by_cases hc : (len + 1 ≥ s.min ∧ step h b &&& s.mask = 0) ∨ len + 1 ≥ s.max
    · simp only [scan, hc, ↓reduceIte]
      rcases hc with ⟨h1, _⟩ | h2 <;> omega
    · simp only [scan, hc, ↓reduceIte] at he ⊢
      exact ih (step h b) (len + 1) (by omega)

theorem firstCut_pos (s : Sizes) (b : UInt8) (bs : List UInt8) : 0 < firstCut s (b :: bs) :=
  scan_gt s b bs 0 0

/-- The chunks of `d`, in order. -/
def split (s : Sizes) (d : List UInt8) : List (List UInt8) :=
  match d with
  | [] => []
  | b :: bs =>
    let n := firstCut s (b :: bs)
    (b :: bs).take n :: split s ((b :: bs).drop n)
termination_by d.length
decreasing_by
  simp only [List.length_drop, List.length_cons]
  have := firstCut_pos s b bs
  omega

/-- The chunks put back together are the data. -/
theorem split_join (s : Sizes) (d : List UInt8) : (split s d).flatten = d := by
  induction d using split.induct s with
  | case1 => simp [split]
  | case2 b bs n ih =>
    rw [split]
    simp only [List.flatten_cons]
    rw [ih]
    exact List.take_append_drop _ _

/-- No chunk is empty, and none is longer than `max` (when `max` is at least 1). -/
theorem split_sizes (s : Sizes) (d : List UInt8) (hmax : 0 < s.max) :
    ∀ c ∈ split s d, 0 < c.length ∧ c.length ≤ s.max := by
  induction d using split.induct s with
  | case1 => simp [split]
  | case2 b bs n ih =>
    rw [split]
    intro c hc
    simp only [List.mem_cons] at hc
    rcases hc with rfl | hc
    · have p := firstCut_pos s b bs
      have m := scan_le_max s (b :: bs) 0 0 hmax
      simp only [List.length_take, List.length_cons]
      unfold firstCut at p
      constructor <;> simp [firstCut] at * <;> omega
    · exact ih c hc

/-- Every chunk but the last is at least `min` long (when `min ≤ max`). -/
theorem split_min (s : Sizes) (d : List UInt8) (hm : s.min ≤ s.max) :
    ∀ c ∈ (split s d).dropLast, s.min ≤ c.length := by
  induction d using split.induct s with
  | case1 => simp [split]
  | case2 b bs n ih =>
    rw [split]
    intro c hc
    dsimp only at hc
    cases hr : split s ((b :: bs).drop (firstCut s (b :: bs))) with
    | nil => simp [hr] at hc
    | cons r rs =>
      rw [hr, List.dropLast_cons_of_ne_nil (by simp)] at hc
      simp only [List.mem_cons] at hc
      rcases hc with rfl | hc
      · have nonempty : (b :: bs).drop (firstCut s (b :: bs)) ≠ [] := by
          intro e; rw [e] at hr; simp [split] at hr
        have lt : firstCut s (b :: bs) < (b :: bs).length := by
          simp [List.drop_eq_nil_iff] at nonempty; simpa using nonempty
        have early := scan_early s (b :: bs) 0 0 hm (by simp [firstCut] at lt ⊢; omega)
        simp only [List.length_take]
        simp [firstCut] at early lt ⊢
        omega
      · exact ih c (by rw [hr]; exact hc)

/-- Where each chunk ends, as offsets into the data. -/
def ends (s : Sizes) (d : List UInt8) : List Nat :=
  ((split s d).map List.length).foldl (fun acc n => acc ++ [(acc.getLast?.getD 0) + n]) []

end Chunks
