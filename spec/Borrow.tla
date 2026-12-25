---------------------------- MODULE Borrow ----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Tasks, Pointers, Cells, NoTask

Regions == Pointers \X Cells

Pending == [t : Tasks, p : Pointers, cells : SUBSET Cells, approved : BOOLEAN]

VARIABLES held, alive, frozen, owner, queue

vars == <<held, alive, frozen, owner, queue>>

TypeOK ==
  /\ held \in [Tasks -> SUBSET Regions]
  /\ alive \subseteq Tasks
  /\ frozen \subseteq Pointers
  /\ owner \in [Pointers -> [Cells -> Tasks \cup {NoTask}]]
  /\ queue \subseteq Pending

Init ==
  /\ held = [t \in Tasks |-> {}]
  /\ alive = {}
  /\ frozen = {}
  /\ owner = [p \in Pointers |-> [c \in Cells |-> NoTask]]
  /\ queue = {}

Open(t) ==
  /\ t \notin alive
  /\ alive' = alive \cup {t}
  /\ UNCHANGED <<held, frozen, owner, queue>>

Borrow(t, S) ==
  /\ t \in alive
  /\ S # {}
  /\ \A u \in Tasks \ {t} : held[u] \cap S = {}
  /\ held' = [held EXCEPT ![t] = @ \cup S]
  /\ UNCHANGED <<alive, frozen, owner, queue>>

Release(t) ==
  /\ held[t] # {}
  /\ held' = [held EXCEPT ![t] = {}]
  /\ UNCHANGED <<alive, frozen, owner, queue>>

Expire(t) ==
  /\ t \in alive
  /\ alive' = alive \ {t}
  /\ held' = [held EXCEPT ![t] = {}]
  /\ queue' = {q \in queue : q.t # t}
  /\ UNCHANGED <<frozen, owner>>

Apply(t, p, C) ==
  /\ owner' = [owner EXCEPT ![p] = [c \in Cells |-> IF c \in C THEN t ELSE owner[p][c]]]
  /\ held' = [held EXCEPT ![t] = {r \in @ : r[1] # p}]

Mine(t, p) == {c \in Cells : <<p, c>> \in held[t]}

Integrate(t, p, C) ==
  /\ t \in alive
  /\ ~\E q \in queue : q.t = t
  /\ C # {}
  /\ C \subseteq Mine(t, p)
  /\ IF p \in frozen
       THEN /\ queue' = queue \cup {[t |-> t, p |-> p, cells |-> C, approved |-> FALSE]}
            /\ UNCHANGED <<held, owner>>
       ELSE /\ Apply(t, p, C)
            /\ UNCHANGED queue
  /\ UNCHANGED <<alive, frozen>>

Approve(q) ==
  /\ q \in queue
  /\ ~q.approved
  /\ queue' = (queue \ {q}) \cup {[q EXCEPT !.approved = TRUE]}
  /\ UNCHANGED <<held, alive, frozen, owner>>

Settle(q) ==
  /\ q \in queue
  /\ q.p \notin frozen \/ q.approved
  /\ queue' = queue \ {q}
  /\ IF q.cells \subseteq Mine(q.t, q.p)
       THEN Apply(q.t, q.p, q.cells)
       ELSE UNCHANGED <<held, owner>>
  /\ UNCHANGED <<alive, frozen>>

Freeze(p) ==
  /\ p \notin frozen
  /\ frozen' = frozen \cup {p}
  /\ UNCHANGED <<held, alive, owner, queue>>

Unfreeze(p) ==
  /\ p \in frozen
  /\ frozen' = frozen \ {p}
  /\ UNCHANGED <<held, alive, owner, queue>>

Changed(p, q) == {c \in Cells : owner[p][c] # owner[q][c]}

Move(p, q) ==
  /\ p # q
  /\ p \notin frozen
  /\ Changed(p, q) # {}
  /\ owner' = [owner EXCEPT ![p] = owner[q]]
  /\ held' = [t \in Tasks |-> held[t] \ ({p} \X Changed(p, q))]
  /\ UNCHANGED <<alive, frozen, queue>>

Next ==
  \/ \E t \in Tasks : Open(t) \/ Release(t) \/ Expire(t)
  \/ \E t \in Tasks, S \in SUBSET Regions : Borrow(t, S)
  \/ \E t \in Tasks, p \in Pointers, C \in SUBSET Cells : Integrate(t, p, C)
  \/ \E q \in queue : Approve(q) \/ Settle(q)
  \/ \E p \in Pointers : Freeze(p) \/ Unfreeze(p)
  \/ \E p, q \in Pointers : Move(p, q)

Spec == Init /\ [][Next]_vars

NoOverlap == \A t, u \in Tasks : t # u => held[t] \cap held[u] = {}

DeadHoldNothing == \A t \in Tasks \ alive : held[t] = {}

QueuedTasksAlive == \A q \in queue : q.t \in alive

OnePendingPerTask == \A q, r \in queue : q.t = r.t => q = r

WritesAreBorrowed ==
  [][\A p \in Pointers, c \in Cells :
       owner'[p][c] # owner[p][c] =>
         \/ owner'[p][c] \in Tasks /\ <<p, c>> \in held[owner'[p][c]]
         \/ \E q \in Pointers \ {p} : owner'[p] = owner[q]]_vars

FrozenChangesOnlyWhenApproved ==
  [][\A p \in frozen \cap frozen' :
       owner'[p] # owner[p] => \E q \in queue : q.p = p /\ q.approved /\ q \notin queue']_vars

BorrowsSurviveFreezes ==
  [][\A t \in Tasks : (\E p \in Pointers : Freeze(p) \/ Unfreeze(p)) => held'[t] = held[t]]_vars
=============================================================================
