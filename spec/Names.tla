----------------------------- MODULE Names -----------------------------
(* Integrations checked by names (blood/server/footprint.blood), at the level of
   names rather than lines.

   The program is a declaration of each name, with the version of its
   parameters, and call slots, each empty or calling a name with the parameters
   it was written for. A call fits when it names the parameters its name has.

   Body tasks run for ever: each reads the program, then writes one call into a
   slot, with the parameters it saw. Refactor tasks run once: each changes the
   parameters of its name (k to k+1) and every call to it that it saw. An
   integration is one server step, made from what the task saw at its base:

   - text: refused (stale-base) when a line it changes was changed since its
     base. A refactoring's lines that its rewrite makes are lifted (Mode
     "rewrite"): applied again on the current program instead, so they never
     clash as text;
   - names (Mode # "text"): refused (symbol-changed) when an integration since
     its base wrote a name it reads or writes, or read a name it writes. With
     Mode "rewrite", a clash whose names a rewrite covers (the other's or its
     own) is settled by applying the rewrites: the other's to what it writes,
     its own to the current program; it is refused when a use is left in an
     old form;
   - reservations (Mode "reserve"): a refactor reserves its name when it starts
     (only one task at a time); an integration that reads or writes a name
     another task reserved is refused (symbol-reserved), unless the task holds
     a reservation of its own.

   Instead of a history of versions, each working task keeps what was
   integrated since its base: the footprints (since) and the lines changed
   (dirty), which is what the server reads from the versions after the base.
   That keeps the states finite while body tasks run for ever. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Names, Slots, Bodies, Refactors, Target, MaxSig, Mode, None, NoTask

ASSUME Mode \in {"text", "names", "reserve", "rewrite"}
ASSUME Target \in [Refactors -> Names]
ASSUME Names \cap Slots = {}

Tasks == Bodies \cup Refactors
Sigs == 1..MaxSig
Calls == (Names \X Sigs) \cup {None}
\* A line is a call slot or the declaration of a name.
Lines == Slots \cup Names
Rules == (Names \X Sigs) \cup {None}
Footprints == [r : SUBSET Names, w : SUBSET Names, rule : Rules]

VARIABLES decl, call, phase, vdecl, vcall, job, since, dirty, reserved, done

vars == <<decl, call, phase, vdecl, vcall, job, since, dirty, reserved, done>>

TypeOK ==
  /\ decl \in [Names -> Sigs]
  /\ call \in [Slots -> Calls]
  /\ phase \in [Tasks -> {"idle", "work"}]
  /\ vdecl \in [Tasks -> [Names -> Sigs]]
  /\ vcall \in [Tasks -> [Slots -> Calls]]
  /\ job \in [Tasks -> (Slots \X Names) \cup {None}]
  /\ since \in [Tasks -> SUBSET Footprints]
  /\ dirty \in [Tasks -> SUBSET Lines]
  /\ reserved \in [Names -> Tasks \cup {NoTask}]
  /\ done \subseteq Refactors

Init ==
  /\ decl = [n \in Names |-> 1]
  /\ call = [s \in Slots |-> None]
  /\ phase = [t \in Tasks |-> "idle"]
  /\ vdecl = [t \in Tasks |-> [n \in Names |-> 1]]
  /\ vcall = [t \in Tasks |-> [s \in Slots |-> None]]
  /\ job = [t \in Tasks |-> None]
  /\ since = [t \in Tasks |-> {}]
  /\ dirty = [t \in Tasks |-> {}]
  /\ reserved = [n \in Names |-> NoTask]
  /\ done = {}

\* ---------------------------------------------------------------------------
\* Starting work: read the program (the base).

StartBody(b) ==
  /\ phase[b] = "idle"
  /\ \E s \in Slots, n \in Names :
       /\ job' = [job EXCEPT ![b] = <<s, n>>]
  /\ phase' = [phase EXCEPT ![b] = "work"]
  /\ vdecl' = [vdecl EXCEPT ![b] = decl]
  /\ vcall' = [vcall EXCEPT ![b] = call]
  /\ since' = [since EXCEPT ![b] = {}]
  /\ dirty' = [dirty EXCEPT ![b] = {}]
  /\ UNCHANGED <<decl, call, reserved, done>>

StartRefactor(r) ==
  /\ phase[r] = "idle"
  /\ r \notin done
  /\ decl[Target[r]] < MaxSig
  \* With reservations, the refactor reserves its name, if no other task has.
  /\ IF Mode = "reserve"
       THEN /\ reserved[Target[r]] \in {NoTask, r}
            /\ reserved' = [reserved EXCEPT ![Target[r]] = r]
       ELSE UNCHANGED reserved
  /\ phase' = [phase EXCEPT ![r] = "work"]
  /\ vdecl' = [vdecl EXCEPT ![r] = decl]
  /\ vcall' = [vcall EXCEPT ![r] = call]
  /\ since' = [since EXCEPT ![r] = {}]
  /\ dirty' = [dirty EXCEPT ![r] = {}]
  /\ UNCHANGED <<decl, call, job, done>>

\* ---------------------------------------------------------------------------
\* What a task's change is, from what it saw.

\* The rewrite of a refactor: the old form of its name's calls.
RuleOf(t) == IF t \in Refactors THEN <<Target[t], vdecl[t][Target[t]]>> ELSE None

Reads(t) == IF t \in Bodies THEN {job[t][2]} ELSE {Target[t]}
Writes(t) == IF t \in Bodies THEN {} ELSE {Target[t]}

\* The lines a change touches. A refactor touches its declaration and the calls
\* in the old form that it saw.
Touched(t) ==
  IF t \in Bodies THEN {job[t][1]}
  ELSE {Target[t]} \cup {s \in Slots : vcall[t][s] = <<Target[t], vdecl[t][Target[t]]>>}

\* A call after the rewrites `rules` (each takes <<n, k>> to <<n, k+1>>), applied
\* until none applies.
RECURSIVE Rewritten(_, _, _)
Rewritten(c, rules, k) ==
  IF k = 0 \/ c = None \/ c \notin rules THEN c
  ELSE Rewritten(<<c[1], c[2] + 1>>, rules, k - 1)

RuleNames(rules) == {ru[1] : ru \in rules \ {None}}

Shared(t, fp) == (Reads(t) \cap fp.w) \cup (Writes(t) \cap fp.r) \cup (Writes(t) \cap fp.w)

Clashes(t) == {fp \in since[t] : Shared(t, fp) # {}}

TheirRules(t) == {fp.rule : fp \in Clashes(t)} \ {None}

\* Every clash is covered by a rewrite (Mode "rewrite").
Covered(t) == \A fp \in Clashes(t) : Shared(t, fp) \subseteq RuleNames({fp.rule, RuleOf(t)})

Lifted(t) == Mode = "rewrite" /\ t \in Refactors

TextOK(t) == Lifted(t) \/ Touched(t) \cap dirty[t] = {}

NamesOK(t) ==
  \/ Mode = "text"
  \/ Clashes(t) = {}
  \/ Mode = "rewrite" /\ Covered(t)

ReservedOK(t) ==
  \/ Mode # "reserve"
  \/ \E n \in Names : reserved[n] = t
  \/ \A n \in Reads(t) \cup Writes(t) : reserved[n] \in {NoTask, t}

\* The new call a body writes, after the rewrites of the clashing refactors.
NewCall(b) ==
  LET c == <<job[b][2], vdecl[b][job[b][2]]>>
  IN IF Mode = "rewrite" THEN Rewritten(c, TheirRules(b), MaxSig) ELSE c

\* Refused when a use is left in an old form: the rewritten call is not in the
\* form the name has now (the server checks uses against the rewrites' `to`).
BodyFits(b) == Mode # "rewrite" \/ TheirRules(b) = {} \/ NewCall(b)[2] = decl[job[b][2]]

\* A lifted refactor applies its rewrite to the current program; it finds its
\* old form there only if nobody changed the declaration since.
LiftOK(r) == ~Lifted(r) \/ decl[Target[r]] = vdecl[r][Target[r]]

Accepted(t) ==
  /\ TextOK(t)
  /\ NamesOK(t)
  /\ ReservedOK(t)
  /\ (t \in Bodies => BodyFits(t))
  /\ (t \in Refactors => LiftOK(t))

\* ---------------------------------------------------------------------------
\* Integrating: one server step.

NewDecl(t) ==
  IF t \in Refactors THEN [decl EXCEPT ![Target[t]] = vdecl[t][Target[t]] + 1] ELSE decl

NewCalls(t) ==
  IF t \in Bodies THEN [call EXCEPT ![job[t][1]] = NewCall(t)]
  ELSE IF Lifted(t)
    \* The rewrite, applied to every call on the current program.
    THEN [s \in Slots |-> IF call[s] = RuleOf(t) THEN <<Target[t], vdecl[t][Target[t]] + 1>> ELSE call[s]]
    \* The lines as the refactor made them, from what it saw.
    ELSE [s \in Slots |-> IF s \in Touched(t) THEN <<Target[t], vdecl[t][Target[t]] + 1>> ELSE call[s]]

Changed(t) == {n \in Names : NewDecl(t)[n] # decl[n]} \cup {s \in Slots : NewCalls(t)[s] # call[s]}

Print(t) == [r |-> Reads(t), w |-> Writes(t), rule |-> RuleOf(t)]

Integrate(t) ==
  /\ phase[t] = "work"
  /\ phase' = [phase EXCEPT ![t] = "idle"]
  /\ IF Accepted(t)
       THEN /\ decl' = NewDecl(t)
            /\ call' = NewCalls(t)
            \* Every other working task's later integration is checked against this one.
            /\ since' = [u \in Tasks |-> IF u # t /\ phase[u] = "work" THEN since[u] \cup {Print(t)} ELSE since[u]]
            /\ dirty' = [u \in Tasks |-> IF u # t /\ phase[u] = "work" THEN dirty[u] \cup Changed(t) ELSE dirty[u]]
            /\ reserved' = [n \in Names |-> IF reserved[n] = t THEN NoTask ELSE reserved[n]]
            /\ done' = IF t \in Refactors THEN done \cup {t} ELSE done
       \* Refused: nothing changes but the task, which reads again; a reservation stays.
       ELSE UNCHANGED <<decl, call, since, dirty, reserved, done>>
  /\ UNCHANGED <<vdecl, vcall, job>>

Next ==
  \/ \E b \in Bodies : StartBody(b) \/ Integrate(b)
  \/ \E r \in Refactors : StartRefactor(r) \/ Integrate(r)

Fairness == \A t \in Tasks : WF_vars(Integrate(t))
         /\ \A b \in Bodies : WF_vars(StartBody(b))
         /\ \A r \in Refactors : WF_vars(StartRefactor(r))

Spec == Init /\ [][Next]_vars /\ Fairness

\* ---------------------------------------------------------------------------
\* Properties.

\* Every call names the parameters its name has: nothing integrated broke a call.
Fits == \A s \in Slots : call[s] = None \/ call[s][2] = decl[call[s][1]]

\* A body that integrates leaves a call to its name in its slot.
BodyLands == [][\A b \in Bodies : (phase[b] = "work" /\ call' # call /\ phase'[b] = "idle" /\ Accepted(b)) => call'[job[b][1]][1] = job[b][2]]_vars

\* Only a refactor holds a reservation, and only while it has work to do.
ReservationsHeld == \A n \in Names : reserved[n] # NoTask => reserved[n] \in Refactors \ done

\* Every refactoring eventually lands, however often body tasks integrate meanwhile.
RefactorsLand == \A r \in Refactors : <>(r \in done)
=============================================================================
