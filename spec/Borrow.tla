---------------------------- MODULE Borrow ----------------------------
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Tasks, Pointers, Cells, NoTask

Regions == Pointers \X Cells

Pending == [t : Tasks, p : Pointers, cells : SUBSET Cells, approved : BOOLEAN]

VARIABLES held, alive, frozen, owner, queue, waiting, order

vars == <<held, alive, frozen, owner, queue, waiting, order>>

TypeOK ==
  /\ held \in [Tasks -> SUBSET Regions]
  /\ alive \subseteq Tasks
  /\ frozen \subseteq Pointers
  /\ owner \in [Pointers -> [Cells -> Tasks \cup {NoTask}]]
  /\ queue \subseteq Pending
  /\ waiting \in [Tasks -> SUBSET Regions]
  /\ order \in Seq(Tasks)

Init ==
  /\ held = [t \in Tasks |-> {}]
  /\ alive = {}
  /\ frozen = {}
  /\ owner = [p \in Pointers |-> [c \in Cells |-> NoTask]]
  /\ queue = {}
  /\ waiting = [t \in Tasks |-> {}]
  /\ order = <<>>

Position(t) == CHOOSE i \in 1..Len(order) : order[i] = t

Before(u, t) == u \in {order[i] : i \in 1..Len(order)} /\ Position(u) < Position(t)

Without(t) == SelectSeq(order, LAMBDA u : u # t)

Blocks(t, u) ==
  /\ t # u
  /\ waiting[t] # {}
  /\ \/ waiting[t] \cap held[u] # {}
     \/ Before(u, t) /\ waiting[t] \cap waiting[u] # {}

RECURSIVE Reach(_, _)
Reach(S, k) == IF k = 0 THEN S ELSE Reach(S \cup {u \in Tasks : \E s \in S : Blocks(s, u)}, k - 1)

Cycle == \E t \in Tasks : t \in Reach({u \in Tasks : Blocks(t, u)}, Cardinality(Tasks))

\* Only the part of S that t does not hold yet waits its turn behind earlier waits: a task can widen
\* what it holds past tasks that wait for what it already has.
Free(t, S) == \A u \in Tasks \ {t} : held[u] \cap S = {} /\ waiting[u] \cap (S \ held[t]) = {}

Open(t) ==
  /\ t \notin alive
  /\ alive' = alive \cup {t}
  /\ UNCHANGED <<held, frozen, owner, queue, waiting, order>>

Borrow(t, S) ==
  /\ t \in alive
  /\ waiting[t] = {}
  /\ S # {}
  /\ Free(t, S)
  /\ held' = [held EXCEPT ![t] = @ \cup S]
  /\ UNCHANGED <<alive, frozen, owner, queue, waiting, order>>

Wait(t, S) ==
  /\ t \in alive
  /\ waiting[t] = {}
  /\ S # {}
  /\ S \cap held[t] = {}
  /\ ~Free(t, S)
  /\ waiting' = [waiting EXCEPT ![t] = S]
  /\ order' = Append(order, t)
  /\ UNCHANGED <<held, alive, frozen, owner, queue>>
  /\ ~Cycle'

Grant(t) ==
  /\ waiting[t] # {}
  /\ \A u \in Tasks \ {t} : held[u] \cap waiting[t] = {}
  /\ \A u \in Tasks : Before(u, t) => waiting[u] \cap waiting[t] = {}
  /\ held' = [held EXCEPT ![t] = @ \cup waiting[t]]
  /\ waiting' = [waiting EXCEPT ![t] = {}]
  /\ order' = Without(t)
  /\ UNCHANGED <<alive, frozen, owner, queue>>

Cancel(t) ==
  /\ waiting[t] # {}
  /\ waiting' = [waiting EXCEPT ![t] = {}]
  /\ order' = Without(t)
  /\ UNCHANGED <<held, alive, frozen, owner, queue>>

\* `release` returns the borrows on one pointer, or on all of them (P = Pointers).
Release(t, P) ==
  /\ P # {}
  /\ \E r \in held[t] : r[1] \in P
  /\ held' = [held EXCEPT ![t] = {r \in @ : r[1] \notin P}]
  /\ UNCHANGED <<alive, frozen, owner, queue, waiting, order>>

\* A borrow held too long is taken back on its own, unless its pointer is frozen. This also stands
\* for CONTENDED_IDLE_MS, which takes back an unfrozen borrow that a wait is held up by.
Stall(t, r) ==
  /\ r \in held[t]
  /\ r[1] \notin frozen
  /\ held' = [held EXCEPT ![t] = @ \ {r}]
  /\ UNCHANGED <<alive, frozen, owner, queue, waiting, order>>

Expire(t) ==
  /\ t \in alive
  /\ alive' = alive \ {t}
  /\ held' = [held EXCEPT ![t] = {}]
  /\ queue' = {q \in queue : q.t # t}
  /\ waiting' = [waiting EXCEPT ![t] = {}]
  /\ order' = Without(t)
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
  /\ UNCHANGED <<alive, frozen, waiting, order>>

Approve(q) ==
  /\ q \in queue
  /\ ~q.approved
  /\ queue' = (queue \ {q}) \cup {[q EXCEPT !.approved = TRUE]}
  /\ UNCHANGED <<held, alive, frozen, owner, waiting, order>>

Settle(q) ==
  /\ q \in queue
  /\ q.p \notin frozen \/ q.approved
  /\ queue' = queue \ {q}
  /\ IF q.cells \subseteq Mine(q.t, q.p)
       THEN Apply(q.t, q.p, q.cells)
       ELSE UNCHANGED <<held, owner>>
  /\ UNCHANGED <<alive, frozen, waiting, order>>

Freeze(p) ==
  /\ p \notin frozen
  /\ frozen' = frozen \cup {p}
  /\ UNCHANGED <<held, alive, owner, queue, waiting, order>>

Unfreeze(p) ==
  /\ p \in frozen
  /\ frozen' = frozen \ {p}
  /\ UNCHANGED <<held, alive, owner, queue, waiting, order>>

Changed(p, q) == {c \in Cells : owner[p][c] # owner[q][c]}

Shift(p, q) ==
  /\ p # q
  /\ Changed(p, q) # {}
  /\ owner' = [owner EXCEPT ![p] = owner[q]]
  /\ held' = [t \in Tasks |-> held[t] \ ({p} \X Changed(p, q))]
  /\ UNCHANGED <<alive, frozen, queue, waiting, order>>

\* `withdraw`: the task takes back its own waiting integration; its borrows stay.
Withdraw(q) ==
  /\ q \in queue
  /\ queue' = queue \ {q}
  /\ UNCHANGED <<held, alive, frozen, owner, waiting, order>>

Move(p, q) ==
  /\ p \notin frozen
  /\ Shift(p, q)

\* `move` with `approved: true`: an admin moves a frozen pointer on purpose.
ApprovedMove(p, q) ==
  /\ p \in frozen
  /\ Shift(p, q)

Next ==
  \/ \E t \in Tasks : Open(t) \/ Expire(t) \/ Grant(t) \/ Cancel(t)
  \/ \E t \in Tasks, P \in SUBSET Pointers : Release(t, P)
  \/ \E t \in Tasks, r \in Regions : Stall(t, r)
  \/ \E t \in Tasks, S \in SUBSET Regions : Borrow(t, S) \/ Wait(t, S)
  \/ \E t \in Tasks, p \in Pointers, C \in SUBSET Cells : Integrate(t, p, C)
  \/ \E q \in queue : Approve(q) \/ Settle(q) \/ Withdraw(q)
  \/ \E p \in Pointers : Freeze(p) \/ Unfreeze(p)
  \/ \E p, q \in Pointers : Move(p, q) \/ ApprovedMove(p, q)

Spec == Init /\ [][Next]_vars

Fairness ==
  /\ \A t \in Tasks : WF_vars(Grant(t))
  /\ \A t \in Tasks, r \in Regions : SF_vars(Stall(t, r))
  /\ \A p \in Pointers : WF_vars(Unfreeze(p))

LiveSpec == Spec /\ Fairness

NoOverlap == \A t, u \in Tasks : t # u => held[t] \cap held[u] = {}

DeadHoldNothing == \A t \in Tasks \ alive : held[t] = {} /\ waiting[t] = {}

QueuedTasksAlive == \A q \in queue : q.t \in alive

OnePendingPerTask == \A q, r \in queue : q.t = r.t => q = r

NoWaitCycle == ~Cycle

OrderIsWaiting ==
  /\ {order[i] : i \in 1..Len(order)} = {t \in Tasks : waiting[t] # {}}
  /\ Len(order) = Cardinality({t \in Tasks : waiting[t] # {}})

WritesAreBorrowed ==
  [][\A p \in Pointers, c \in Cells :
       owner'[p][c] # owner[p][c] =>
         \/ owner'[p][c] \in Tasks /\ <<p, c>> \in held[owner'[p][c]]
         \/ \E q \in Pointers \ {p} : owner'[p] = owner[q]]_vars

FrozenChangesOnlyWhenApproved ==
  [][\A p \in frozen \cap frozen' :
       owner'[p] # owner[p] =>
         \/ \E q \in queue : q.p = p /\ q.approved /\ q \notin queue'
         \/ \E q \in Pointers : ApprovedMove(p, q)]_vars

BorrowsSurviveFreezes ==
  [][\A t \in Tasks : (\E p \in Pointers : Freeze(p) \/ Unfreeze(p)) => held'[t] = held[t]]_vars

WaitsEnd == \A t \in Tasks : waiting[t] # {} ~> waiting[t] = {}

GrantedAsAsked == \A t \in Tasks : \A S \in SUBSET Regions : (waiting[t] = S /\ S # {}) ~> (S \subseteq held[t] \/ t \notin alive \/ waiting[t] = {})
=============================================================================
