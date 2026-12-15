---- MODULE AlertFold ----
(* A firing, a copy and the copy's recovery are one inbox entry. src/rethread.js, rethread;
   docs/STATE-MACHINES.md, "Thread grouping".

   Three bot roots indexed already: 1 stands alone, 2 matches 1, 3 matches 2 (alertMatch).
   Two re-thread jobs run in any order. No timing assumed. Each does:
     Read     the candidate (with Atomic off, also the SELECT of its logical_thread)
     Decide   UPDATE ... RETURNING logical_thread, reading the candidate's group in that
              same statement (Atomic); without it, writes the one Read saw
     Scan     SELECT ... WHERE logical_thread IN (joined): does the recovery point at 2?
     Move     UPDATE the recovery to 1, if found (only 2 can have a member here)
   Fail is a job interrupted before its final rethreaded_at, delivered again up to MaxFail
   times in all. A delivery after rethreaded_at is a no-op. Unmodelled: root files (never
   read back for grouping), changed inputs, dead jobs, and replies, splits and routing
   (Split.tla). The matches are given; this checks that their writes compose, not the parser.

   OneEntry: when both jobs finish, both point at 1. AlertFoldBroken.cfg: 3 reads 2 alone,
   2 joins 1 and scans before 3 writes, 3 joins 2. The inbox would show two entries.

   Code (compared with this model; npm run models -- --stamp AlertFold after comparing):
     src/rethread.js rethread ba8320a5
*)
EXTENDS Naturals
CONSTANTS Atomic, MaxFail
Jobs == {2, 3}
VARIABLES pc, parent, seen, fails
vars == <<pc, parent, seen, fails>>

Init == /\ pc = [j \in Jobs |-> "read"]
        /\ parent = [i \in 1..3 |-> i]
        /\ seen = [j \in Jobs |-> 1]
        /\ fails = 0

Read(j) == /\ pc[j] = "read"
           /\ seen' = [seen EXCEPT ![j] = parent[j-1]]
           /\ pc' = [pc EXCEPT ![j] = "decide"]
           /\ UNCHANGED <<parent, fails>>

Decide(j) == /\ pc[j] = "decide"
             /\ parent' = [parent EXCEPT ![j] = IF Atomic THEN parent[j-1] ELSE seen[j]]
             /\ pc' = [pc EXCEPT ![j] = "scan"]
             /\ UNCHANGED <<seen, fails>>

Scan(j) == /\ pc[j] = "scan"
           /\ pc' = [pc EXCEPT ![j] = IF j = 2 /\ parent[3] = 2 THEN "move" ELSE "done"]
           /\ UNCHANGED <<parent, seen, fails>>

Move == /\ pc[2] = "move"
        /\ parent' = [parent EXCEPT ![3] = 1]
        /\ pc' = [pc EXCEPT ![2] = "done"]
        /\ UNCHANGED <<seen, fails>>

Fail(j) == /\ pc[j] # "done" /\ fails < MaxFail
           /\ fails' = fails + 1 /\ pc' = [pc EXCEPT ![j] = "read"]
           /\ UNCHANGED <<parent, seen>>

Next == Move \/ (\E j \in Jobs : Read(j) \/ Decide(j) \/ Scan(j) \/ Fail(j))
Spec == Init /\ [][Next]_vars
TypeOK == /\ pc \in [Jobs -> {"read", "decide", "scan", "move", "done"}]
          /\ parent \in [1..3 -> 1..3] /\ seen \in [Jobs -> 1..3] /\ fails \in 0..MaxFail
OneEntry == (\A j \in Jobs : pc[j] = "done") => (\A j \in Jobs : parent[j] = 1)
====
