----------------------------- MODULE Store -----------------------------
(* The contents store with large files kept as chunks (blood/core/chunks.blood).
   A manifest names chunks; the server takes a manifest only once all its chunks
   are stored, and a version or a waiting integration names a manifest only once
   the manifest is stored. gc deletes what is neither named nor new (still inside
   its grace), and keeps the chunks of every manifest it keeps. Ageing out of the
   grace is a step of its own, so gc can run at any moment in between. *)
EXTENDS FiniteSets

CONSTANTS Chunks, Manifests, Parts

ASSUME Parts \in [Manifests -> (SUBSET Chunks) \ {{}}]

Objects == Chunks \cup Manifests

VARIABLES stored, young, named

vars == <<stored, young, named>>

TypeOK ==
  /\ stored \subseteq Objects
  /\ young \subseteq Objects
  /\ named \subseteq Manifests

Init ==
  /\ stored = {}
  /\ young = {}
  /\ named = {}

PutChunk(c) ==
  /\ stored' = stored \cup {c}
  /\ young' = young \cup {c}
  /\ UNCHANGED named

PutManifest(m) ==
  /\ Parts[m] \subseteq stored
  /\ stored' = stored \cup {m}
  /\ young' = young \cup {m}
  /\ UNCHANGED named

\* integrate or init: refused with missing-object unless the manifest is stored.
Name(m) ==
  /\ m \in stored
  /\ named' = named \cup {m}
  /\ UNCHANGED <<stored, young>>

\* A waiting integration that is refused, or a tree no version reaches any more.
Unname(m) ==
  /\ m \in named
  /\ named' = named \ {m}
  /\ UNCHANGED <<stored, young>>

Age(o) ==
  /\ o \in young
  /\ young' = young \ {o}
  /\ UNCHANGED <<stored, named>>

Kept == (stored \cap (named \cup young)) \cup UNION {Parts[m] : m \in stored \cap Manifests \cap (named \cup young)}

GC ==
  /\ stored' = stored \cap Kept
  /\ UNCHANGED <<young, named>>

Next ==
  \/ \E c \in Chunks : PutChunk(c)
  \/ \E m \in Manifests : PutManifest(m) \/ Name(m) \/ Unname(m)
  \/ \E o \in Objects : Age(o)
  \/ GC

Spec == Init /\ [][Next]_vars

\* Every manifest that a version or a waiting integration names is there, with all its chunks.
NamedComplete == \A m \in named : m \in stored /\ Parts[m] \subseteq stored

\* A stored manifest is never left with a chunk missing, so naming it later is safe too.
ManifestsComplete == \A m \in stored \cap Manifests : Parts[m] \subseteq stored
=============================================================================
