---- MODULE PlanVersions ----
(* Saving an experiment's plan (or a metric) from tabs at once: `savePlan` and `saveMetric` in
   src/experimentplans.js, with `planState` and `inForceFrom`, which say what a saved version is.
   docs/STATE-MACHINES.md, "Experiment plan and metric versions"; `npm run models` checks it.

   A tab's form is made from the version it loaded (`body.version`), and a save, a tab t:
     Load      the page loads the register; its form is made from the latest version, and says a
               start (`from`) and whether it gives a reason (`why`)
     Read      `readRegister`: every version (here the rows); the window in force, the latest
               version's (`effective(code, versions.at(-1)?.plan || checked.plan)`), and whether
               it opened (`planState(...).opened`: a version saved once the window in force at its
               save had opened, or the clock past the start in force)
     Check     409 where the form's version is not the latest (Check); 400 where it opened and
               the save gives no reason, judged by the window in force (InForce) or, without, by the
               start the save itself says, as the code before
     Insert    `INSERT … (experiment, version)` with the latest + 1: the key refuses a second row of
               a version (Unique), the save answers 409
     Tick      the clock
   A metric's save is the same without the window: Load, Read (`MAX(version)`), Check, Insert.
   Code experiments and scheduled comparisons have the same start on each version. ModelRuns
   checks the latter's extra insert guard across ids; a refused insert here writes nothing.
   Timing: none is modelled; a save's time is the request's (`now`, taken once, at Read), which
   it is written with however much later the insert comes. Bounds:
   two tabs, two versions (a third where a check is gone), the clock 0 to 2, starts 1 and 2.
   PlanVersionsBroken.cfg takes the key away (two saves of one version both write it),
   PlanVersionsBrokenCheck.cfg the version check (a form from an older version overwrites what
   was saved since), PlanVersionsBrokenInForce.cfg judges the reason by the save's own start (a
   save that moves the start later amends without a reason).

   Promises: a version is written once, each from the one before (nothing saved meanwhile is
   lost); and every version saved once the window in force had opened gives its reason.

   Code (compared with this model; `npm run models -- --stamp PlanVersions` after comparing):
     src/experimentplans.js inForceFrom 417d8dc4
     src/experimentplans.js planState 5eb9166b
     src/experimentplans.js savePlan 39323756
     src/experimentplans.js saveMetric d419aaf8
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Tabs,      \* the tabs that save
          MaxV,      \* versions at most
          MaxClock,  \* the clock's last tick
          Froms,     \* the starts a form may say
          Unique,    \* the primary key (experiment, version)
          Check,     \* the version check (`body.version` against the latest)
          InForce    \* the reason judged by the window in force, not the save's own start

VARIABLES rows, clock, pc, base, from, why, seen, opened, now
vars == <<rows, clock, pc, base, from, why, seen, opened, now>>

Latest(rs) == IF rs = {} THEN 0 ELSE CHOOSE v \in {r.v : r \in rs} : \A r \in rs : r.v <= v
RowOf(rs, v) == CHOOSE r \in rs : r.v = v
\* The start in force when version r was saved: the version before's, the first version's own.
InF(rs, r) == IF r.v = 1 THEN r.from ELSE RowOf(rs, r.v - 1).from
\* `planState(...).opened`: a version saved once its window in force had opened, or the clock.
Opened(rs, t0) == \/ \E r \in rs : r.at >= InF(rs, r)
                  \/ rs # {} /\ t0 >= RowOf(rs, Latest(rs)).from

Init == /\ rows = {} /\ clock = 0
        /\ pc = [t \in Tabs |-> "idle"]
        /\ base = [t \in Tabs |-> 0] /\ from = [t \in Tabs |-> 1] /\ why = [t \in Tabs |-> FALSE]
        /\ seen = [t \in Tabs |-> 0] /\ opened = [t \in Tabs |-> FALSE]
        /\ now = [t \in Tabs |-> 0]

Load(t) == /\ pc[t] \in {"idle", "done"} /\ Latest(rows) < MaxV
           /\ pc' = [pc EXCEPT ![t] = "read"]
           /\ base' = [base EXCEPT ![t] = Latest(rows)]
           /\ \E f \in Froms, w \in BOOLEAN :
                from' = [from EXCEPT ![t] = f] /\ why' = [why EXCEPT ![t] = w]
           /\ UNCHANGED <<rows, clock, seen, opened, now>>

Read(t) == /\ pc[t] = "read" /\ pc' = [pc EXCEPT ![t] = "check"]
           /\ seen' = [seen EXCEPT ![t] = Latest(rows)]
           /\ now' = [now EXCEPT ![t] = clock]
           /\ opened' = [opened EXCEPT ![t] =
                IF InForce THEN Opened(rows, clock) \/ (rows = {} /\ clock >= from[t])
                ELSE clock >= from[t]]
           /\ UNCHANGED <<rows, clock, base, from, why>>

\* The version check and the reason.
Checked(t) == /\ pc[t] = "check"
              /\ IF (Check /\ base[t] # seen[t]) \/ (opened[t] /\ ~why[t])
                   THEN pc' = [pc EXCEPT ![t] = "done"]
                   ELSE pc' = [pc EXCEPT ![t] = "insert"]
              /\ UNCHANGED <<rows, clock, base, from, why, seen, opened, now>>

Insert(t) == /\ pc[t] = "insert" /\ pc' = [pc EXCEPT ![t] = "done"]
             /\ IF Unique /\ \E r \in rows : r.v = seen[t] + 1
                  THEN UNCHANGED rows
                  ELSE rows' = rows \cup {[v |-> seen[t] + 1, base |-> base[t], from |-> from[t],
                                          why |-> why[t], at |-> now[t]]}
             /\ UNCHANGED <<clock, base, from, why, seen, opened, now>>

Tick == /\ clock < MaxClock /\ clock' = clock + 1
        /\ UNCHANGED <<rows, pc, base, from, why, seen, opened, now>>

Next == Tick \/ \E t \in Tabs : Load(t) \/ Read(t) \/ Checked(t) \/ Insert(t)

Spec == Init /\ [][Next]_vars

TypeOK == /\ clock \in 0..MaxClock
          /\ \A r \in rows : r.v \in 1..(MaxV + 1) /\ r.from \in Froms /\ r.why \in BOOLEAN

\* A version is written once.
OneRowAVersion == \A r, q \in rows : r.v = q.v => r = q
\* Each from the one before: nothing saved meanwhile is overwritten by an older form.
NothingLost == \A r \in rows : r.base = r.v - 1
\* Every version saved once the window in force had opened (or after one that was) says why.
Reasoned == \A r \in rows : (\E q \in rows : q.v <= r.v /\ q.at >= InF(rows, q)) => r.why
====
