---- MODULE FollowCounts ----
(* What a follow catches: the cron's daily snapshot of the threads a followed target catches, and
   the reports a team that follows it is told. src/followcounts.js `sweepFollowCounts`,
   `takeSnapshot`, `reportSnapshot` and `endReport`, with the decisions of the report's thread
   (src/requestthreads.js `followKind`). docs/STATE-MACHINES.md, "What a follow catches";
   `npm run models` checks it.

   One team follows one target. What a count finds, against the day before, is a value: "same"
   (no move), "moved" (more than a tenth, and five threads) or "gone" (no team has the target).
   A cron run r (two may overlap; a run may die after any step, and runs start again later):
     Start     `snapshotOf(day)`: reported ends the run; stored, not reported, goes to Report;
               none goes to Count. Its day is taken here, once
     Count     `countTargets`, `goneTargets`, `windowStats`: what it finds now (two runs may find
               different values), or D1 fails and the run ends writing nothing
     Store     the batch of `INSERT OR IGNORE` into `follow_snapshots` and `follow_counts` (the
               counts only beside the run's own day row): the first run's stays
     Report    `reportSnapshot`: reads the snapshot as stored, files a moved report keyed by the
               day, a gone one unless one is open or kept (the partial unique indexes,
               `INSERT OR IGNORE`), and ends the gone ones whose target is back; one batch
     Mark      `UPDATE follow_snapshots SET reported_at`, in the same batch as Report's in the
               code: a step of its own here, so the model shows it may not come first
   A manager (`endReport`, each `WHERE status` it may come from): Seen of an open moved report,
   Keep it of an open gone one, Unfollow of an open or kept one, which ends the follow too.
   Tick moves to the next day.
   Timing: none; a run's steps are minutes apart, a day is a Tick. Bounds: two runs, four starts
   in all, two days.
   FollowCountsBroken.cfg files without the unique indexes (two runs tell a move twice),
   FollowCountsBrokenOwn.cfg reports what the run counted, not what was stored (a report of a
   move the snapshot does not have), FollowCountsBrokenFailure.cfg stores a failed count as none
   (a failure as an answer), FollowCountsBrokenMark.cfg marks the day reported with the snapshot
   (a run that dies before its reports leaves a move told to nobody), FollowCountsBrokenKept.cfg
   has the gone index cover open reports only (a kept gone follow told again).

   Promises: a move is told once per day; a gone follow has one open or kept report at a time;
   every report says what the stored snapshot says; no failure is stored; and a day marked
   reported has its move told, unless the follow ended.

   Code (compared with this model; `npm run models -- --stamp FollowCounts` after comparing):
     src/followcounts.js takeSnapshot a66651fb
     src/followcounts.js reportSnapshot 5fe058c9
     src/followcounts.js sweepFollowCounts cfea92c1
     src/followcounts.js endReport 7ea18b23
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs,        \* the cron runs that may overlap
          MaxStarts,   \* starts of runs in all
          MaxDay,      \* the last day
          Unique,      \* the unique indexes of follow_reports
          OwnCounts,   \* (broken) a run reports what it counted
          StoreFail,   \* (broken) a failed count is stored, as none
          EarlyMark,   \* (broken) the day is marked reported with its snapshot
          KeptGuard    \* the gone index covers kept reports too

Days == 1..MaxDay
Found == {"same", "moved", "gone"}

VARIABLES snap, reported, reports, nextId, followed, day, pc, rday, mine, starts
vars == <<snap, reported, reports, nextId, followed, day, pc, rday, mine, starts>>

Init == /\ snap = [d \in Days |-> "none"] /\ reported = [d \in Days |-> FALSE]
        /\ reports = {} /\ nextId = 1 /\ followed = TRUE /\ day = 1
        /\ pc = [r \in Runs |-> "idle"] /\ rday = [r \in Runs |-> 1]
        /\ mine = [r \in Runs |-> "none"] /\ starts = 0

Start(r) == /\ pc[r] = "idle" /\ starts < MaxStarts /\ starts' = starts + 1
            /\ rday' = [rday EXCEPT ![r] = day] /\ mine' = [mine EXCEPT ![r] = "none"]
            /\ pc' = [pc EXCEPT ![r] = IF snap[day] = "none" THEN "count"
                                     ELSE IF reported[day] THEN "idle" ELSE "report"]
            /\ UNCHANGED <<snap, reported, reports, nextId, followed, day>>

\* What it finds, or a failure: nothing written (or, broken, "zero" stored).
Count(r) == /\ pc[r] = "count"
            /\ \/ \E v \in Found : mine' = [mine EXCEPT ![r] = v] /\ pc' = [pc EXCEPT ![r] = "store"]
               \/ IF StoreFail THEN mine' = [mine EXCEPT ![r] = "zero"] /\ pc' = [pc EXCEPT ![r] = "store"]
                  ELSE pc' = [pc EXCEPT ![r] = "idle"] /\ mine' = mine
            /\ UNCHANGED <<snap, reported, reports, nextId, followed, day, rday, starts>>

\* INSERT OR IGNORE, in one batch: the first run's snapshot stays.
Store(r) == /\ pc[r] = "store" /\ pc' = [pc EXCEPT ![r] = "report"]
            /\ IF snap[rday[r]] = "none"
                 THEN /\ snap' = [snap EXCEPT ![rday[r]] = mine[r]]
                      /\ reported' = IF EarlyMark THEN [reported EXCEPT ![rday[r]] = TRUE] ELSE reported
                 ELSE UNCHANGED <<snap, reported>>
            /\ UNCHANGED <<reports, nextId, followed, day, rday, mine, starts>>

Live == {"open", "kept"}
New(what, d, v) == [id |-> nextId, what |-> what, day |-> d, val |-> v, status |-> "open"]
\* Whether an INSERT OR IGNORE of `what` for day d is ignored.
Ignored(what, d) ==
  /\ Unique
  /\ IF what = "moved" THEN \E x \in reports : x.what = "moved" /\ x.day = d
     ELSE \E x \in reports : x.what = "gone" /\ x.status \in (IF KeptGuard THEN Live ELSE {"open"})

Report(r) == /\ pc[r] = "report" /\ pc' = [pc EXCEPT ![r] = "mark"]
             /\ LET d == rday[r]
                    v == IF OwnCounts /\ mine[r] # "none" THEN mine[r] ELSE snap[d]
                    filed == IF v \in {"moved", "gone"} /\ followed /\ ~Ignored(v, d)
                               THEN {New(v, d, v)} ELSE {}
                    back == {IF x.what = "gone" /\ x.status \in Live /\ v # "gone"
                               THEN [x EXCEPT !.status = "back"] ELSE x : x \in reports}
                IN /\ reports' = back \cup filed
                   /\ nextId' = IF filed = {} THEN nextId ELSE nextId + 1
             /\ UNCHANGED <<snap, reported, followed, day, rday, mine, starts>>

Mark(r) == /\ pc[r] = "mark" /\ pc' = [pc EXCEPT ![r] = "idle"]
           /\ reported' = [reported EXCEPT ![rday[r]] = TRUE]
           /\ UNCHANGED <<snap, reports, nextId, followed, day, rday, mine, starts>>

Crash(r) == /\ pc[r] \notin {"idle"} /\ pc' = [pc EXCEPT ![r] = "idle"]
            /\ UNCHANGED <<snap, reported, reports, nextId, followed, day, rday, mine, starts>>

\* A manager, from where the report stands now (`WHERE status`).
End(x, from, to) == /\ x \in reports /\ x.status \in from
                    /\ reports' = (reports \ {x}) \cup {[x EXCEPT !.status = to]}
Seen == \E x \in reports : x.what = "moved" /\ End(x, {"open"}, "seen")
                           /\ UNCHANGED <<snap, reported, nextId, followed, day, pc, rday, mine, starts>>
Keep == \E x \in reports : x.what = "gone" /\ End(x, {"open"}, "kept")
                           /\ UNCHANGED <<snap, reported, nextId, followed, day, pc, rday, mine, starts>>
Unfollow == \E x \in reports : End(x, Live, "unfollowed") /\ followed' = FALSE
                               /\ UNCHANGED <<snap, reported, nextId, day, pc, rday, mine, starts>>

Tick == /\ day < MaxDay /\ day' = day + 1
        /\ UNCHANGED <<snap, reported, reports, nextId, followed, pc, rday, mine, starts>>

Next == Tick \/ Seen \/ Keep \/ Unfollow
        \/ \E r \in Runs : Start(r) \/ Count(r) \/ Store(r) \/ Report(r) \/ Mark(r) \/ Crash(r)

Spec == Init /\ [][Next]_vars

TypeOK == /\ \A d \in Days : snap[d] \in Found \cup {"none", "zero"}
          /\ \A x \in reports : x.status \in {"open", "seen", "kept", "unfollowed", "back"}

\* A move is told once per day.
OnceADay == \A d \in Days : Cardinality({x \in reports : x.what = "moved" /\ x.day = d}) <= 1
\* A gone follow has one open or kept report at a time.
OneGone == Cardinality({x \in reports : x.what = "gone" /\ x.status \in Live}) <= 1
\* Every report says what the stored snapshot of its day says.
AsStored == \A x \in reports : x.val = snap[x.day]
\* No failure is stored.
NoFailure == \A d \in Days : snap[d] # "zero"
\* A day marked reported has its move told, unless the follow ended.
Told == \A d \in Days : (reported[d] /\ snap[d] = "moved")
          => (\E x \in reports : x.what = "moved" /\ x.day = d) \/ ~followed
====
