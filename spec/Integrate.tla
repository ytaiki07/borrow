---------------------------- MODULE Integrate ----------------------------
\* Integrating changes into pointers with no borrows: each task reads a pointer's version, changes
\* some cells (lines) of it, and sends the change with the version it read (its base). The server
\* takes the change only if none of its cells changed on the pointer since the base (otherwise
\* stale-base), splicing it into the latest version, so changes to other cells made meanwhile stay.
\* An integration may wait in a queue (for checks or a freeze) and is planned again when it is
\* retried; a frozen pointer takes only approved integrations.
\*
\* With Check = "none" the server skips the check, as a text merge that lets the later change win
\* would; NoLostUpdate then fails, which shows that the check is what keeps it.
EXTENDS Naturals, FiniteSets

\* MaxVersion is the number of writes all tasks can make, so no pointer goes past it.
CONSTANTS Tasks, Pointers, Cells, MaxVersion, MaxWrites, Check, NoSnap

Writes == Tasks \X (1..MaxWrites)

Snap == [p : Pointers, v : 0..MaxVersion, val : [Cells -> SUBSET Writes]]

Pending == [t : Tasks, approved : BOOLEAN]

VARIABLES
  ver,      \* each pointer's version
  val,      \* the writes each cell's content reflects now
  landed,   \* every write that ever went into the cell
  wv,       \* the version that last changed each cell
  snap,     \* what each task read: a pointer, its version and its cells then
  job,      \* the cells each task changed, once it has edited
  used,     \* how many writes each task has made
  queue,    \* the integrations waiting, one per task at most
  frozen

vars == <<ver, val, landed, wv, snap, job, used, queue, frozen>>

TypeOK ==
  /\ ver \in [Pointers -> 0..MaxVersion]
  /\ val \in [Pointers -> [Cells -> SUBSET Writes]]
  /\ landed \in [Pointers -> [Cells -> SUBSET Writes]]
  /\ wv \in [Pointers -> [Cells -> 0..MaxVersion]]
  /\ snap \in [Tasks -> Snap \cup {NoSnap}]
  /\ job \in [Tasks -> SUBSET Cells]
  /\ used \in [Tasks -> 0..MaxWrites]
  /\ queue \subseteq Pending
  /\ frozen \subseteq Pointers

Init ==
  /\ ver = [p \in Pointers |-> 0]
  /\ val = [p \in Pointers |-> [c \in Cells |-> {}]]
  /\ landed = [p \in Pointers |-> [c \in Cells |-> {}]]
  /\ wv = [p \in Pointers |-> [c \in Cells |-> 0]]
  /\ snap = [t \in Tasks |-> NoSnap]
  /\ job = [t \in Tasks |-> {}]
  /\ used = [t \in Tasks |-> 0]
  /\ queue = {}
  /\ frozen = {}

Queued(t) == \E q \in queue : q.t = t

\* A task reads a pointer's latest version, when it is not busy with another change.
Read(t, p) ==
  /\ snap[t] = NoSnap
  /\ ~Queued(t)
  /\ snap' = [snap EXCEPT ![t] = [p |-> p, v |-> ver[p], val |-> val[p]]]
  /\ UNCHANGED <<ver, val, landed, wv, job, used, queue, frozen>>

\* It changes some cells of what it read.
Edit(t, C) ==
  /\ snap[t] # NoSnap
  /\ job[t] = {}
  /\ used[t] < MaxWrites
  /\ C # {}
  /\ job' = [job EXCEPT ![t] = C]
  /\ UNCHANGED <<ver, val, landed, wv, snap, used, queue, frozen>>

\* Whether the change's cells are as they were at its base (stale-base otherwise).
Fresh(t) == Check = "none" \/ \A c \in job[t] : wv[snap[t].p][c] <= snap[t].v

\* The change goes in: the pointer moves on, and each changed cell takes the task's own write on
\* top of what the cell was at its base; every other cell keeps what others put there.
Land(t) ==
  LET p == snap[t].p
      w == <<t, used[t] + 1>>
  IN /\ ver' = [ver EXCEPT ![p] = @ + 1]
     /\ val' = [val EXCEPT ![p] = [c \in Cells |-> IF c \in job[t] THEN snap[t].val[c] \cup {w} ELSE @[c]]]
     /\ landed' = [landed EXCEPT ![p] = [c \in Cells |-> IF c \in job[t] THEN @[c] \cup {w} ELSE @[c]]]
     /\ wv' = [wv EXCEPT ![p] = [c \in Cells |-> IF c \in job[t] THEN ver[p] + 1 ELSE @[c]]]
     /\ used' = [used EXCEPT ![t] = @ + 1]
     /\ snap' = [snap EXCEPT ![t] = NoSnap]
     /\ job' = [job EXCEPT ![t] = {}]

\* The change is refused (stale-base, a failed check, withdrawn): nothing changes on the pointer,
\* and the task reads again before it tries again.
Drop(t) ==
  /\ snap' = [snap EXCEPT ![t] = NoSnap]
  /\ job' = [job EXCEPT ![t] = {}]
  /\ UNCHANGED <<ver, val, landed, wv, used, frozen>>

\* An agent sends its change. It goes in at once, waits in the queue (a freeze, or checks the
\* pointer needs), or is refused.
Integrate(t) ==
  /\ job[t] # {}
  /\ ~Queued(t)
  /\ \/ /\ Fresh(t)
        /\ snap[t].p \notin frozen
        /\ Land(t)
        /\ UNCHANGED <<queue, frozen>>
     \/ /\ Fresh(t)
        /\ queue' = queue \cup {[t |-> t, approved |-> FALSE]}
        /\ UNCHANGED <<ver, val, landed, wv, snap, job, used, frozen>>
     \/ /\ ~Fresh(t)
        /\ Drop(t)
        /\ UNCHANGED queue

\* A waiting integration is planned again on the pointer's latest version and settles: it goes in
\* when its cells are still as at its base and the pointer is not frozen (or it was approved), or is
\* refused when they changed. A checker can also fail it.
Settle(q) ==
  /\ q \in queue
  /\ \/ /\ Fresh(q.t)
        /\ snap[q.t].p \notin frozen \/ q.approved
        /\ Land(q.t)
        /\ queue' = queue \ {q}
        /\ UNCHANGED frozen
     \/ /\ ~Fresh(q.t)
        /\ Drop(q.t)
        /\ queue' = queue \ {q}

Fail(q) ==
  /\ q \in queue
  /\ Drop(q.t)
  /\ queue' = queue \ {q}

Withdraw(t) ==
  /\ \E q \in queue : q.t = t /\ queue' = queue \ {q}
  /\ Drop(t)

Approve(q) ==
  /\ q \in queue
  /\ ~q.approved
  /\ snap[q.t].p \in frozen
  /\ queue' = (queue \ {q}) \cup {[q EXCEPT !.approved = TRUE]}
  /\ UNCHANGED <<ver, val, landed, wv, snap, job, used, frozen>>

Freeze(p) ==
  /\ p \notin frozen
  /\ frozen' = frozen \cup {p}
  /\ UNCHANGED <<ver, val, landed, wv, snap, job, used, queue>>

Unfreeze(p) ==
  /\ p \in frozen
  /\ frozen' = frozen \ {p}
  /\ UNCHANGED <<ver, val, landed, wv, snap, job, used, queue>>

Next ==
  \/ \E t \in Tasks, p \in Pointers : Read(t, p)
  \/ \E t \in Tasks, C \in SUBSET Cells : Edit(t, C)
  \/ \E t \in Tasks : Integrate(t) \/ Withdraw(t)
  \/ \E q \in queue : Settle(q) \/ Fail(q) \/ Approve(q)
  \/ \E p \in Pointers : Freeze(p) \/ Unfreeze(p)

Spec == Init /\ [][Next]_vars

\* Freezes are lifted in time, and waiting integrations are retried (as a checker's report or the
\* end of a freeze retries them).
Fairness ==
  /\ \A p \in Pointers : WF_vars(Unfreeze(p))
  /\ \A t \in Tasks : SF_vars(\E q \in queue : q.t = t /\ Settle(q))

LiveSpec == Spec /\ Fairness

-----------------------------------------------------------------------------
\* No change is lost: every write that went into a cell is still reflected in it, so a later
\* change from an older version never overwrites one it did not see.
NoLostUpdate == \A p \in Pointers, c \in Cells : landed[p][c] \subseteq val[p][c]

OnePendingPerTask == \A q1, q2 \in queue : q1.t = q2.t => q1 = q2

\* A waiting integration's task has what it read and what it changed.
QueuedHaveJobs == \A q \in queue : snap[q.t] # NoSnap /\ job[q.t] # {}

\* A pointer changes only by an integration, and a frozen one only by an approved integration.
FrozenChangesOnlyWhenApproved ==
  [][\A p \in Pointers : (p \in frozen /\ ver'[p] # ver[p]) => \E q \in queue : q.approved /\ snap[q.t].p = p /\ q \notin queue']_vars

\* Every integration that waits is settled in the end: it goes in or is refused.
QueueDrains == \A t \in Tasks : Queued(t) ~> ~Queued(t)
=============================================================================
