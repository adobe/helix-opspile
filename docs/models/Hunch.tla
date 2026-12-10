---- MODULE Hunch ----
(* Hunch Engineering's cron and the people who decide its hunches: `sweepHunches` in
   src/hunches.js, with `lease`, `release`, `settle`, `grow` and `create`, and `decideHunch`.
   docs/STATE-MACHINES.md, "Hunch"; docs/models.

   The threads here are those of one problem: a group the cron finds again each run, which one
   more thread may join (Arrive). A run, r (two may start at once: two cron runs, two isolates):
     Lease    `lease`: UPDATE hunch_runs SET run WHERE leased_until < now AND finished_at < an
              hour ago; nothing where another holds it                        [Lease = TRUE]
     Read     `keptHunches`: SELECT the hunches and their threads, outside any transaction
     Settle   `matchOf` on what it read: the hunch the group is mostly in. One people dismissed
              or resolved: nothing. One that may grow: Grow. None: Ask
     Grow     `grow`: INSERT each thread it lacks, WHERE EXISTS the hunch with status open or
              confirmed (ON CONFLICT DO NOTHING); without Guard, as written first, whatever
              its status now                                                  [Guard = TRUE]
     Ask      `askClef` on the group, then `create`: one batch, the hunch and its threads with
              Clef's answer. Clef may not answer (ClefFails): nothing is stored, and the next run
              asks again; with StoreFail, as a first draft did, the failure is kept as a no
     Release  `release`: UPDATE hunch_runs, as the run that holds the lease only
   A person decides a hunch (Decide: `decideHunch`, UPDATE status WHERE id AND updated_at = the
   version they read; dismissed or resolved here, the decisions that stop its growth) at any
   time. A run may die between two steps (Die: the isolate goes, D1 throws), MaxDie times; its
   lease then stays until it expires (Expire).

   Timing: a run takes minutes, its lease LEASE_MS (a quarter of an hour): a lease expires only
   once its run is dead (Timing). Without it, a slow run's lease would lapse under it, and a second
   run would find the group again before the first wrote its hunch.

   The alert pass (`alertGroups`, from the signals' episodes) and the customers' incidents that
   join an alert hunch (`joinAlerts`) take the same steps: a group read outside a transaction,
   Settle on it, Grow by `grow`, Ask by Clef then `create`. An alert hunch is a hunch here.

   Left out: asking Clef about each thread that joins later (`askPending`, a conditional UPDATE of
   one thread's `p` WHERE p IS NULL, which nothing else writes), the change feed's read and the
   agents' telling (`told_at`, written after; a repeat is the agent's operation id, which pi
   drops), and a thread people take out (`dismissMember`: its own column, which `grow`'s ON
   CONFLICT DO NOTHING never writes).

   Promises:
     OneHunch           the group is in one hunch at most: two runs never both make one.
     NoGrowthDecided    a hunch people dismissed or resolved never gets another thread.
     FailureIsNoAnswer  every hunch kept has an answer Clef gave: a failure is never a no.

   Code (compared with this model; `npm run models -- --stamp Hunch` after comparing):
     src/hunches.js lease 4e7711f7
     src/hunches.js release c48578a9
     src/hunches.js matchOf e6ef3c23
     src/hunches.js grow 89785dca
     src/hunches.js create 986e0202
     src/hunches.js settle 5e70c91d
     src/hunches.js sweepHunches 782d81c8
     src/hunches.js decideHunch 9aaac093
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs,       \* cron runs, at once or one after another
          MaxRuns,    \* runs that start, in all
          MaxDie,     \* runs that die half way, in all
          Lease,      \* a run takes the lease first
          Guard,      \* `grow` inserts only into a hunch that may grow, as it is now
          ClefFails,  \* Clef may not answer
          StoreFail,  \* a failed answer is kept as a no (the code before)
          Timing      \* a lease expires only under a dead run

Hunches == 1..2
Threads == {"t1", "t2", "t3"}
Busy == {"read", "settle", "grow", "ask", "release"}

VARIABLES status, members, p, said, group, arrived, holder, pc, snap, snapStatus, target,
          started, dies, grewDecided
vars == <<status, members, p, said, group, arrived, holder, pc, snap, snapStatus, target,
          started, dies, grewDecided>>

Live == {h \in Hunches : status[h] # "none"}
Growing(s) == s \in {"open", "confirmed"}

Init == /\ status = [h \in Hunches |-> "none"]
        /\ members = [h \in Hunches |-> {}]
        /\ p = [h \in Hunches |-> "none"]
        /\ said = {}
        /\ group = {"t1", "t2"} /\ arrived = FALSE
        /\ holder = "none"
        /\ pc = [r \in Runs |-> "idle"]
        /\ snap = [r \in Runs |-> [h \in Hunches |-> {}]]
        /\ snapStatus = [r \in Runs |-> [h \in Hunches |-> "none"]]
        /\ target = [r \in Runs |-> 0]
        /\ started = 0 /\ dies = 0 /\ grewDecided = FALSE

\* One more thread of the problem.
Arrive == /\ ~arrived /\ arrived' = TRUE /\ group' = group \cup {"t3"}
          /\ UNCHANGED <<status, members, p, said, holder, pc, snap, snapStatus, target,
                         started, dies, grewDecided>>

Start(r) == /\ pc[r] = "idle" /\ started < MaxRuns
            /\ IF Lease
                 THEN /\ holder = "none" /\ holder' = r
                 ELSE UNCHANGED holder
            /\ started' = started + 1 /\ pc' = [pc EXCEPT ![r] = "read"]
            /\ UNCHANGED <<status, members, p, said, group, arrived, snap, snapStatus, target,
                           dies, grewDecided>>

Read(r) == /\ pc[r] = "read"
           /\ snap' = [snap EXCEPT ![r] = members]
           /\ snapStatus' = [snapStatus EXCEPT ![r] = status]
           /\ pc' = [pc EXCEPT ![r] = "settle"]
           /\ UNCHANGED <<status, members, p, said, group, arrived, holder, target, started,
                          dies, grewDecided>>

\* `matchOf`, on what the run read: a hunch that has the group's threads.
Settle(r) == /\ pc[r] = "settle"
             /\ LET found == {h \in Hunches : snapStatus[r][h] # "none" /\ snap[r][h] \cap group # {}}
                IN IF found = {}
                     THEN pc' = [pc EXCEPT ![r] = "ask"] /\ UNCHANGED target
                     ELSE \E h \in found :
                            /\ target' = [target EXCEPT ![r] = h]
                            /\ pc' = [pc EXCEPT ![r] = IF Growing(snapStatus[r][h]) THEN "grow" ELSE "release"]
             /\ UNCHANGED <<status, members, p, said, group, arrived, holder, snap, snapStatus,
                            started, dies, grewDecided>>

\* `grow`: the threads it lacks, WHERE the hunch may grow as it is now (Guard).
Grow(r) == /\ pc[r] = "grow"
           /\ LET h == target[r]
                  fresh == group \ snap[r][h]
                  may == ~Guard \/ Growing(status[h])
              IN /\ members' = IF may THEN [members EXCEPT ![h] = @ \cup fresh] ELSE members
                 /\ grewDecided' = (grewDecided \/ (may /\ fresh \ members[h] # {}
                                                      /\ ~Growing(status[h])))
           /\ pc' = [pc EXCEPT ![r] = "release"]
           /\ UNCHANGED <<status, p, said, group, arrived, holder, snap, snapStatus, target,
                          started, dies>>

\* Clef on the group, then `create` in one batch: only with an answer (or, StoreFail, a no).
Ask(r) == /\ pc[r] = "ask"
          /\ \E a \in (IF ClefFails THEN {"yes", "no", "fail"} ELSE {"yes", "no"}) :
               /\ said' = IF a = "fail" THEN said ELSE said \cup {a}
               /\ IF a = "fail" /\ ~StoreFail
                    THEN UNCHANGED <<status, members, p>>
                    ELSE \E h \in Hunches :
                           /\ status[h] = "none"
                           /\ status' = [status EXCEPT ![h] = "open"]
                           /\ members' = [members EXCEPT ![h] = group]
                           /\ p' = [p EXCEPT ![h] = IF a = "fail" THEN "no" ELSE a]
          /\ pc' = [pc EXCEPT ![r] = "release"]
          /\ UNCHANGED <<group, arrived, holder, snap, snapStatus, target, started, dies,
                         grewDecided>>

Release(r) == /\ pc[r] = "release"
              /\ holder' = IF holder = r THEN "none" ELSE holder
              /\ pc' = [pc EXCEPT ![r] = "idle"]
              /\ UNCHANGED <<status, members, p, said, group, arrived, snap, snapStatus, target,
                             started, dies, grewDecided>>

Die(r) == /\ pc[r] \in Busy /\ dies < MaxDie
          /\ pc' = [pc EXCEPT ![r] = "dead"] /\ dies' = dies + 1
          /\ UNCHANGED <<status, members, p, said, group, arrived, holder, snap, snapStatus,
                         target, started, grewDecided>>

\* The lease lapses: under a dead run only, with Timing.
Expire == /\ holder # "none"
          /\ (~Timing \/ pc[holder] = "dead")
          /\ holder' = "none"
          /\ UNCHANGED <<status, members, p, said, group, arrived, pc, snap, snapStatus, target,
                         started, dies, grewDecided>>

\* A person dismisses or resolves a hunch that may grow (from the version they read).
Decide(h) == /\ Growing(status[h])
             /\ \E s \in {"dismissed", "resolved"} : status' = [status EXCEPT ![h] = s]
             /\ UNCHANGED <<members, p, said, group, arrived, holder, pc, snap, snapStatus,
                            target, started, dies, grewDecided>>

Next == \/ Arrive \/ Expire
        \/ \E h \in Hunches : Decide(h)
        \/ \E r \in Runs : Start(r) \/ Read(r) \/ Settle(r) \/ Grow(r) \/ Ask(r) \/ Release(r)
                           \/ Die(r)

Spec == Init /\ [][Next]_vars

TypeOK == /\ \A h \in Hunches : status[h] \in {"none", "open", "confirmed", "dismissed", "resolved"}
          /\ \A h \in Hunches : members[h] \subseteq Threads
          /\ holder \in Runs \cup {"none"}

OneHunch == Cardinality(Live) <= 1
NoGrowthDecided == ~grewDecided
FailureIsNoAnswer == \A h \in Live : p[h] \in said
====
