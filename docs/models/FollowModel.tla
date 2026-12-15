---- MODULE FollowModel ----
(* The follow model's lifecycle: the cron fits it, the suggestions read it. src/followmodels.js
   `sweepFollowModel`, `buildFollowModel`, `followExamples` and `followModel`, with
   src/followsignals.js `nearBy` (the meaning lookups, strict in the fit). docs/STATE-MACHINES.md,
   "Follow model"; `npm run models` checks it.

   A cron run r (two may overlap, each starting again later):
     Fresh     `SELECT MAX(built_at)`: a row younger than Stale ends the run; its `now` is taken
               here, once, and every row it writes has that time
     Fit       `followExamples` and `fitFollows`: the D1 reads and the Vectorize lookups; a lookup
               may fail (Vectorize down). Strict, a failure throws and the run ends writing nothing;
               not strict, the person's meaning is taken as none and the fit learns from it
               (`poison`). A fit with too little to learn from is `null`, else `fit`
     Insert    `INSERT INTO follow_models` (a new id, the run's time)
     Prune     `DELETE … WHERE id NOT IN (… ORDER BY built_at DESC, id DESC LIMIT Kept)`
   The reader (an isolate's `followModel`):
     Read      within KEEP_MS of its last read, what it kept; else `SELECT model … ORDER BY
               built_at DESC, id DESC LIMIT 1`, and `usable(…)` (no row, or a null one, is the
               prior), kept with the time; a D1 failure answers the prior and keeps nothing
     Tick      the clock (built_at)
   Timing: a run's statements are minutes apart at most, so Stale (a day) and the reader's Keep
   (an hour) are ticks of the clock here, Keep shorter than Stale. Bounds: two runs, three starts
   in all, the clock 0 to 3, Stale 2, Keep 1, Kept 2 (the code keeps 3: two shows pruning).
   FollowModelBroken.cfg makes the fit not strict (a Vectorize outage is kept a day as a fit
   that says meaning counts for nothing), FollowModelBrokenCache.cfg keeps the prior a failed
   read answered (an hour without the model there is), FollowModelBrokenPrune.cfg prunes the
   newest rows instead of the oldest (the model just fit is deleted).

   Promises: no row is fit from a failed lookup; the reader never keeps what a failed read
   answered; and the newest row written is never pruned.

   Code (compared with this model; `npm run models -- --stamp FollowModel` after comparing):
     src/followmodels.js followExamples c9b14396
     src/followmodels.js buildFollowModel 53b25345
     src/followmodels.js sweepFollowModel ea06357e
     src/followmodels.js followModel f27625a0
     src/followsignals.js nearBy 8e67931a
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs,        \* the cron runs that may overlap
          MaxStarts,   \* starts of runs in all
          MaxClock,    \* the clock's last tick
          Stale,       \* STALE_HOURS, in ticks
          Keep,        \* the reader's KEEP_MS, in ticks
          Kept,        \* rows pruning keeps
          Strict,      \* a failed lookup throws (signalsOf's `strict`)
          CacheFail,   \* (broken) a failed read's prior is kept
          NewestFirst  \* prune keeps the newest (ORDER BY built_at DESC, id DESC)

VARIABLES rows, nextId, clock, pc, now, res, starts, best, kept, keptAt
vars == <<rows, nextId, clock, pc, now, res, starts, best, kept, keptAt>>

\* Row a is newer than row b, as the code orders them: built_at, then id.
Newer(a, b) == a.at > b.at \/ (a.at = b.at /\ a.id > b.id)
Newest(rs) == CHOOSE a \in rs : \A b \in rs : a = b \/ Newer(a, b)
Oldest(rs) == CHOOSE a \in rs : \A b \in rs : a = b \/ Newer(b, a)
\* The rows pruning keeps: the Kept newest (or, broken, the Kept oldest).
RECURSIVE Top(_, _)
Top(rs, n) == IF n = 0 \/ rs = {} THEN {}
              ELSE LET x == IF NewestFirst THEN Newest(rs) ELSE Oldest(rs)
                   IN {x} \cup Top(rs \ {x}, n - 1)
\* `usable`: the newest row's model, the prior without one or for a null one.
Model(rs) == IF rs = {} THEN "prior" ELSE IF Newest(rs).m = "null" THEN "prior" ELSE Newest(rs).m

Init == /\ rows = {} /\ nextId = 1 /\ clock = 0 /\ starts = 0
        /\ pc = [r \in Runs |-> "idle"] /\ now = [r \in Runs |-> 0] /\ res = [r \in Runs |-> "none"]
        /\ best = [id |-> 0, at |-> 0, m |-> "none"]
        /\ kept = "none" /\ keptAt = 0

Fresh(r) == /\ pc[r] = "idle" /\ starts < MaxStarts /\ starts' = starts + 1
            /\ now' = [now EXCEPT ![r] = clock]
            /\ IF \E x \in rows : clock - x.at < Stale
                 THEN pc' = [pc EXCEPT ![r] = "idle"]
                 ELSE pc' = [pc EXCEPT ![r] = "fit"]
            /\ UNCHANGED <<rows, nextId, clock, res, best, kept, keptAt>>

\* The lookups fail or not; strict, a failure ends the run with nothing written.
Fit(r) == /\ pc[r] = "fit"
          /\ \E failed \in BOOLEAN, enough \in BOOLEAN :
               IF failed /\ Strict
                 THEN pc' = [pc EXCEPT ![r] = "idle"] /\ res' = res
                 ELSE /\ pc' = [pc EXCEPT ![r] = "insert"]
                      /\ res' = [res EXCEPT ![r] =
                           IF failed THEN "poison" ELSE IF enough THEN "fit" ELSE "null"]
          /\ UNCHANGED <<rows, nextId, clock, now, starts, best, kept, keptAt>>

Insert(r) == /\ pc[r] = "insert" /\ pc' = [pc EXCEPT ![r] = "prune"]
             /\ LET x == [id |-> nextId, at |-> now[r], m |-> res[r]]
                IN /\ rows' = rows \cup {x}
                   /\ best' = IF best.id = 0 \/ Newer(x, best) THEN x ELSE best
             /\ nextId' = nextId + 1
             /\ UNCHANGED <<clock, now, res, starts, kept, keptAt>>

Prune(r) == /\ pc[r] = "prune" /\ pc' = [pc EXCEPT ![r] = "idle"]
            /\ rows' = Top(rows, Kept)
            /\ UNCHANGED <<nextId, clock, now, res, starts, best, kept, keptAt>>

\* The reader: what it kept while fresh; else the newest row, or a failure.
Read == /\ kept = "none" \/ clock - keptAt >= Keep
        /\ \E fails \in BOOLEAN :
             IF fails
               THEN IF CacheFail THEN kept' = "failed" /\ keptAt' = clock
                    ELSE UNCHANGED <<kept, keptAt>>
               ELSE kept' = Model(rows) /\ keptAt' = clock
        /\ UNCHANGED <<rows, nextId, clock, pc, now, res, starts, best>>

Tick == /\ clock < MaxClock /\ clock' = clock + 1
        /\ UNCHANGED <<rows, nextId, pc, now, res, starts, best, kept, keptAt>>

Next == Tick \/ Read \/ \E r \in Runs : Fresh(r) \/ Fit(r) \/ Insert(r) \/ Prune(r)

Spec == Init /\ [][Next]_vars

TypeOK == /\ clock \in 0..MaxClock
          /\ \A x \in rows : x.m \in {"fit", "null", "poison"}
          /\ kept \in {"none", "prior", "fit", "null", "poison", "failed"}

\* No row is fit from a failed lookup.
NoPoison == \A x \in rows : x.m # "poison"
\* The reader never keeps what a failed read answered.
NoFailureKept == kept # "failed"
\* The newest row written is never pruned.
NewestStays == best.id = 0 \/ best \in rows
====
