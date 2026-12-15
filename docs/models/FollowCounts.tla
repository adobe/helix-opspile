---- MODULE FollowCounts ----
(* What a follow catches: the cron's daily snapshot of the threads a followed target catches,
   and the reports a team that follows it is told. src/followcounts.js `sweepFollowCounts`,
   `takeSnapshot`, `reportSnapshot`, `tryReport` and `endReport`, with the decisions of the report's
   thread (src/requestthreads.js `followKind`). docs/STATE-MACHINES.md, "What a follow catches";
   `npm run models` checks it.

   One team follows one target. What a count finds, against the day before, is a value: "same"
   (no move), "moved" (more than a tenth, and five threads) or "gone" (no team has the target).
   A cron run r (two may overlap; a run may die after any step, and runs start again later):
     Start     its day (`now`) taken once; then, as each report is done (`Next`), the oldest
               stored snapshot not reported yet of that day or before (`SELECT day … WHERE
               reported_at IS NULL AND day <= ? ORDER BY day`) goes to Report, whatever day it
               is of; with none, no snapshot of its own day goes to Count, else the run ends
     Count     `countTargets`, `goneTargets`, `windowStats`: what it finds now (two runs may find
               different values), or D1 fails and the run ends writing nothing
     Store     the batch of `INSERT OR IGNORE` into `follow_snapshots` and `follow_counts` (the
               counts only beside the run's own day row): the first run's stays
     Report    `reportSnapshot`: reads the snapshot as stored, files a moved report keyed by the
               day, a gone one unless one is open or kept (the partial unique indexes,
               `INSERT OR IGNORE`), ends each open or kept report whose team follows its id no
               more: `moved` where it follows the id the report's moved to (`movedStatements`,
               through tech_moves and topic_moves), else `unfollowed`; and the gone ones whose
               target is back; one batch (the moves are read just before it, each end written
               only while the report is open or kept and the new id is followed: one step here)
     Mark      `UPDATE follow_snapshots SET reported_at`, in the same batch as Report's in the
               code: a step of its own here, so the model shows it may not come first; then the
               run goes on (Next) as the code's loop does
     Fail      `tryReport`: the batch is turned away (Report and Mark do nothing); the day stays
               unreported, the run leaves it for the next run and goes on (Next) with the other
               days and its own (the failure, kept on the snapshot, is logged once a day: no state
               a promise reads). The model reads the pending days again at each Next, the code
               once per run: a day stored meanwhile is the next run's
   A manager (`endReport`, each `WHERE status` it may come from): Seen of an open moved report,
   Keep it of an open gone one, Unfollow of an open or kept one, which ends the follow too.
   Rename: a compile moves the followed id (a file lists it in `moved_from`) and rewrites the
   follow to the new one; the reports keep the id they were filed for.
   Tick moves to the next day.
   Timing: none; a run's steps are minutes apart, a day is a Tick. Bounds: two runs, three starts
   in all, two days, no rename; FollowCountsMoves.cfg, with a rename, two starts.
   FollowCountsBrokenMoves.cfg reads a report's follow by its old id only (a report whose follow
   moved ends as unfollowed, though the team follows it), FollowCountsBrokenGiveUp.cfg gives a day
   whose reports failed up for good (not tried by later runs), FollowCountsBrokenDay.cfg looks at
   the run's own day only (a snapshot stored but not reported by the end of its day is passed over
   for good), FollowCountsBroken.cfg files without the unique indexes (two runs tell a move twice),
   FollowCountsBrokenOwn.cfg reports what the run counted, not what was stored (a report of a move
   the snapshot does not have), FollowCountsBrokenFailure.cfg stores a failed count as none (a
   failure as an answer), FollowCountsBrokenMark.cfg marks the day reported with the snapshot (a run
   that dies before its reports leaves a move told to nobody), FollowCountsBrokenKept.cfg has the
   gone index cover open reports only (a kept gone follow told again).

   Promises: a report ends as unfollowed only once its follow ended; no run passes over a stored
   snapshot not reported yet; a move is told once per day; a gone follow has one open or kept report
   at a time; every report says what the stored snapshot says; no failure is stored; and a day
   marked reported has its move told, unless the follow ended.

   Code (compared with this model; `npm run models -- --stamp FollowCounts` after comparing):
     src/followcounts.js takeSnapshot a66651fb
     src/followcounts.js movedStatements 03255817
     src/followcounts.js reportSnapshot 9f916315
     src/followcounts.js tryReport f4dd8158
     src/followcounts.js sweepFollowCounts bf0ea0d3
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
          KeptGuard,   \* the gone index covers kept reports too
          Drain,       \* a run reports every earlier snapshot not reported yet first
          GiveUp,      \* (broken) a day whose reports failed is tried by no later run
          ThroughMoves, \* a report's follow is read through the moves (tech_moves, topic_moves)
          Renames      \* a compile may move the followed id (FollowCountsMoves.cfg)

Days == 1..MaxDay
Found == {"same", "moved", "gone"}

VARIABLES snap, reported, reports, nextId, followed, day, pc, rday, rnow, mine, starts, passed,
          skip, given, tid
vars == <<snap, reported, reports, nextId, followed, day, pc, rday, rnow, mine, starts, passed,
          skip, given, tid>>

Init == /\ snap = [d \in Days |-> "none"] /\ reported = [d \in Days |-> FALSE]
        /\ reports = {} /\ nextId = 1 /\ followed = TRUE /\ day = 1
        /\ pc = [r \in Runs |-> "idle"]
        /\ rday = [r \in Runs |-> 1] /\ rnow = [r \in Runs |-> 1]
        /\ mine = [r \in Runs |-> "none"] /\ starts = 0 /\ passed = FALSE
        /\ skip = [r \in Runs |-> {}] /\ given = {} /\ tid = "a"

Stored(d) == snap[d] # "none"
\* The days run r of day t finds stored and not reported: every one up to t (broken: t's only),
\* but those whose reports failed in this run (and, broken, in any run before).
Pending(r, t) == {d \in Days : d <= t /\ (Drain \/ d = t) /\ Stored(d) /\ ~reported[d]
                                /\ d \notin skip[r] /\ d \notin given}
\* What a run of day t does next: report the oldest pending day, count its own, or end; and
\* whether it passes over a stored, unreported snapshot of an earlier day.
Go(r, t) == /\ LET p == Pending(r, t) IN
                 IF p # {}
                   THEN /\ rday' = [rday EXCEPT ![r] = CHOOSE d \in p : \A e \in p : d <= e]
                        /\ pc' = [pc EXCEPT ![r] = "report"]
                   ELSE /\ rday' = [rday EXCEPT ![r] = t]
                        /\ pc' = [pc EXCEPT ![r] = IF Stored(t) THEN "idle" ELSE "count"]
            /\ passed' = (passed \/ \E d \in Days : d < t /\ Stored(d) /\ ~reported[d]
                                         /\ d \notin Pending(r, t) /\ d \notin skip[r])
            /\ mine' = [mine EXCEPT ![r] = "none"]

Start(r) == /\ pc[r] = "idle" /\ starts < MaxStarts /\ starts' = starts + 1
            /\ rnow' = [rnow EXCEPT ![r] = day]
            /\ skip' = [skip EXCEPT ![r] = {}]
            /\ Go(r, day)
            /\ UNCHANGED <<snap, reported, reports, nextId, followed, day, given, tid>>

\* The code's loop: the next pending day, or its own, after a report.
Again(r) == /\ pc[r] = "next" /\ Go(r, rnow[r])
            /\ UNCHANGED <<snap, reported, reports, nextId, followed, day, rnow, starts, skip, given, tid>>

\* The report's batch turned away: nothing written, the day left for later runs.
Fail(r) == /\ pc[r] = "report" /\ pc' = [pc EXCEPT ![r] = "next"]
           /\ skip' = [skip EXCEPT ![r] = @ \cup {rday[r]}]
           /\ given' = IF GiveUp THEN given \cup {rday[r]} ELSE given
           /\ UNCHANGED <<snap, reported, reports, nextId, followed, day, rday, rnow, mine, starts,
                          passed, tid>>

\* What it finds, or a failure: nothing written (or, broken, "zero" stored).
Count(r) == /\ pc[r] = "count"
            /\ \/ \E v \in Found : mine' = [mine EXCEPT ![r] = v] /\ pc' = [pc EXCEPT ![r] = "store"]
               \/ IF StoreFail THEN mine' = [mine EXCEPT ![r] = "zero"] /\ pc' = [pc EXCEPT ![r] = "store"]
                  ELSE pc' = [pc EXCEPT ![r] = "idle"] /\ mine' = mine
            /\ UNCHANGED <<snap, reported, reports, nextId, followed, day, rday, rnow, starts, passed, skip, given, tid>>

\* INSERT OR IGNORE, in one batch: the first run's snapshot stays.
Store(r) == /\ pc[r] = "store" /\ pc' = [pc EXCEPT ![r] = "report"]
            /\ IF snap[rday[r]] = "none"
                 THEN /\ snap' = [snap EXCEPT ![rday[r]] = mine[r]]
                      /\ reported' = IF EarlyMark THEN [reported EXCEPT ![rday[r]] = TRUE] ELSE reported
                 ELSE UNCHANGED <<snap, reported>>
            /\ UNCHANGED <<reports, nextId, followed, day, rday, rnow, mine, starts, passed, skip, given, tid>>

Live == {"open", "kept"}
New(what, d, v) == [id |-> nextId, what |-> what, day |-> d, val |-> v, status |-> "open",
                     tgt |-> tid]
\* Whether an INSERT OR IGNORE of `what` for day d is ignored.
Ignored(what, d) ==
  /\ Unique
  /\ IF what = "moved" THEN \E x \in reports : x.what = "moved" /\ x.day = d /\ x.tgt = tid
     ELSE \E x \in reports : x.what = "gone" /\ x.tgt = tid
                              /\ x.status \in (IF KeptGuard THEN Live ELSE {"open"})

Report(r) == /\ pc[r] = "report" /\ pc' = [pc EXCEPT ![r] = "mark"]
             /\ LET d == rday[r]
                    v == IF OwnCounts /\ mine[r] # "none" THEN mine[r] ELSE snap[d]
                    filed == IF v \in {"moved", "gone"} /\ followed /\ ~Ignored(v, d)
                               THEN {New(v, d, v)} ELSE {}
                    \* The team follows x's target no more (an unfollow, or its id moved):
                    \* moved where it follows it under the new id, else unfollowed.
                    ends == {IF x.status \in Live /\ (~followed \/ x.tgt # tid)
                               THEN [x EXCEPT !.status =
                                      IF followed /\ ThroughMoves THEN "moved" ELSE "unfollowed"]
                               ELSE x : x \in reports}
                    back == {IF x.what = "gone" /\ x.status \in Live /\ v # "gone"
                               THEN [x EXCEPT !.status = "back"] ELSE x : x \in ends}
                IN /\ reports' = back \cup filed
                   /\ nextId' = IF filed = {} THEN nextId ELSE nextId + 1
             /\ UNCHANGED <<snap, reported, followed, day, rday, rnow, mine, starts, passed, skip, given, tid>>

Mark(r) == /\ pc[r] = "mark" /\ pc' = [pc EXCEPT ![r] = "next"]
           /\ reported' = [reported EXCEPT ![rday[r]] = TRUE]
           /\ UNCHANGED <<snap, reports, nextId, followed, day, rday, rnow, mine, starts, passed, skip, given, tid>>

Crash(r) == /\ pc[r] \notin {"idle"} /\ pc' = [pc EXCEPT ![r] = "idle"]
            /\ UNCHANGED <<snap, reported, reports, nextId, followed, day, rday, rnow, mine, starts, passed, skip, given, tid>>

\* A manager, from where the report stands now (`WHERE status`).
End(x, from, to) == /\ x \in reports /\ x.status \in from
                    /\ reports' = (reports \ {x}) \cup {[x EXCEPT !.status = to]}
Seen == \E x \in reports : x.what = "moved" /\ End(x, {"open"}, "seen")
                           /\ UNCHANGED <<snap, reported, nextId, followed, day, pc, rday, rnow, mine, starts, passed, skip, given, tid>>
Keep == \E x \in reports : x.what = "gone" /\ End(x, {"open"}, "kept")
                           /\ UNCHANGED <<snap, reported, nextId, followed, day, pc, rday, rnow, mine, starts, passed, skip, given, tid>>
Unfollow == \E x \in reports : End(x, Live, "unfollowed") /\ followed' = FALSE
                               /\ UNCHANGED <<snap, reported, nextId, day, pc, rday, rnow, mine, starts, passed, skip, given, tid>>

\* A compile moves the followed id (a file lists it in `moved_from`) and rewrites the follow.
Rename == /\ Renames /\ tid = "a" /\ tid' = "b"
          /\ UNCHANGED <<snap, reported, reports, nextId, followed, day, pc, rday, rnow, mine, starts,
                         passed, skip, given>>

Tick == /\ day < MaxDay /\ day' = day + 1
        /\ UNCHANGED <<snap, reported, reports, nextId, followed, pc, rday, rnow, mine, starts, passed, skip, given, tid>>

Next == Tick \/ Seen \/ Keep \/ Unfollow \/ Rename
        \/ \E r \in Runs : Start(r) \/ Again(r) \/ Count(r) \/ Store(r) \/ Report(r) \/ Mark(r) \/ Fail(r)
                           \/ Crash(r)

Spec == Init /\ [][Next]_vars

TypeOK == /\ \A d \in Days : snap[d] \in Found \cup {"none", "zero"}
          /\ \A x \in reports : x.status \in {"open", "seen", "kept", "unfollowed", "back", "moved"}

\* A report ends as unfollowed only once the follow ended: one whose id moved is moved.
EndsTrue == \A x \in reports : x.status = "unfollowed" => ~followed
\* No run passes over a stored snapshot not reported yet (rule 1), whatever day it runs on.
NonePassed == ~passed
Ids == {"a", "b"}
\* A move is told once per day, of each id the follow had.
OnceADay == \A d \in Days, t \in Ids :
              Cardinality({x \in reports : x.what = "moved" /\ x.day = d /\ x.tgt = t}) <= 1
\* A gone follow has one open or kept report at a time, of each id.
OneGone == \A t \in Ids :
             Cardinality({x \in reports : x.what = "gone" /\ x.tgt = t /\ x.status \in Live}) <= 1
\* Every report says what the stored snapshot of its day says.
AsStored == \A x \in reports : x.val = snap[x.day]
\* No failure is stored.
NoFailure == \A d \in Days : snap[d] # "zero"
\* A day marked reported has its move told, unless the follow ended.
Told == \A d \in Days : (reported[d] /\ snap[d] = "moved")
          => (\E x \in reports : x.what = "moved" /\ x.day = d) \/ ~followed
====
