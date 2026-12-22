---- MODULE ModelRuns ----
(* Model comparisons scheduled from two tabs, while two calls open a fresh thread agent.
   docs/STATE-MACHINES.md, "Scheduled model comparisons". PlanVersions checks two saves of
   one id. Here the ids are different: the register read and version checks can both pass.

   Submit   savePlan/comparison: a valid new comparison starting in the future
   Insert   schedule: INSERT ... SELECT WHERE NOT EXISTS, only version 1 reserves a slot
   Begin    currentArm: the first caller starts pinnedArm, sharing its promise. Its storage
            has no pin, mark or usage. Time is the call's now, taken before the reads.
   Read     currentRun: D1 at that time, on a matching deployment. The thread hash selects
            one fixed arm per run, of two or three, so the run id represents the pin. 0 is a
            durable no arm.
   Fail     a failed read or eviction before the put: forget the promise, never pin to none
   Put      storage.put(ARM_KEY). Reopening with a pin always reads it, never a new decision.
   Record   insert agent_arms. Failure, eviction after Put, a retry after the insert or losing
            its acknowledgement stutter: the next open records the same pin, on conflict no-op.
   Tick     time can pass between any steps; no bound on D1 latency. No liveness assumed.

   Bounds: three ids, windows [1,3), [2,3) and [3,4), clock 0..4, one fresh thread and two
   callers. Broken: omit the insert guard. BrokenPin: let a second open decide independently.
   Code (compared with this model; npm run models -- --stamp ModelRuns):
     src/modelruns.js comparison d4fb8a7b
     src/modelruns.js schedule f6fc5971
     src/modelruns.js currentRun ad53b0ee
     src/agent/agent.js ThreadAgent.currentArm 9ee60308
     src/agent/arms.js pinnedArm e645e2cb
*)
EXTENDS Naturals, FiniteSets
CONSTANTS Guard, Share
Runs == 1..3
Opens == 1..2
From(r) == r
Until(r) == IF r = 3 THEN 4 ELSE 3
Overlaps(a, b) == From(a) < Until(b) /\ From(b) < Until(a)
VARIABLES clock, pending, rows, pc, at, choice, pins, recorded
vars == <<clock, pending, rows, pc, at, choice, pins, recorded>>

Init == /\ clock = 0 /\ pending = {} /\ rows = {}
        /\ pc = [i \in Opens |-> "idle"] /\ at = [i \in Opens |-> 0]
        /\ choice = [i \in Opens |-> 0] /\ pins = {} /\ recorded = {}

Submit(r) == /\ clock < From(r) /\ r \notin (pending \cup rows)
             /\ pending' = pending \cup {r}
             /\ UNCHANGED <<clock, rows, pc, at, choice, pins, recorded>>

Insert(r) == /\ r \in pending /\ pending' = pending \ {r}
             /\ rows' = IF Guard /\ (\E q \in rows : Overlaps(q, r)) THEN rows ELSE rows \cup {r}
             /\ UNCHANGED <<clock, pc, at, choice, pins, recorded>>

Begin(i) == /\ pins = {} /\ pc[i] = "idle"
            /\ (~Share \/ (\A j \in Opens : pc[j] = "idle"))
            /\ pc' = [pc EXCEPT ![i] = "read"] /\ at' = [at EXCEPT ![i] = clock]
            /\ UNCHANGED <<clock, pending, rows, choice, pins, recorded>>

Read(i) == /\ pc[i] = "read" /\ pc' = [pc EXCEPT ![i] = "put"]
           /\ LET live == {r \in rows : From(r) <= at[i] /\ at[i] < Until(r)}
              IN choice' = [choice EXCEPT ![i] = IF live = {} THEN 0 ELSE CHOOSE r \in live : TRUE]
           /\ UNCHANGED <<clock, pending, rows, at, pins, recorded>>

Fail(i) == /\ pc[i] # "idle" /\ pc' = [pc EXCEPT ![i] = "idle"]
           /\ UNCHANGED <<clock, pending, rows, at, choice, pins, recorded>>

Put(i) == /\ pc[i] = "put" /\ pc' = [pc EXCEPT ![i] = "idle"]
          /\ pins' = pins \cup {choice[i]}
          /\ UNCHANGED <<clock, pending, rows, at, choice, recorded>>

Record == /\ recorded' = recorded \cup (pins \ {0})
          /\ UNCHANGED <<clock, pending, rows, pc, at, choice, pins>>
Tick == /\ clock < 4 /\ clock' = clock + 1
        /\ UNCHANGED <<pending, rows, pc, at, choice, pins, recorded>>
Next == Tick \/ Record \/ (\E r \in Runs : Submit(r) \/ Insert(r))
        \/ (\E i \in Opens : Begin(i) \/ Read(i) \/ Fail(i) \/ Put(i))
Spec == Init /\ [][Next]_vars
TypeOK == /\ clock \in 0..4 /\ pending \subseteq Runs /\ rows \subseteq Runs
          /\ pins \subseteq (rows \cup {0}) /\ recorded \subseteq (pins \ {0})
          /\ \A i \in Opens : pc[i] \in {"idle", "read", "put"} /\ at[i] <= clock
NoOverlap == \A r, q \in rows : r # q => ~Overlaps(r, q)
OneDecision == Cardinality(pins) <= 1
====
