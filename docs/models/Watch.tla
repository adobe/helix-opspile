---- MODULE Watch ----
(* A thread watch and its `{ watched }` queue jobs: `notifyWatched` in src/watches.js, and
   `watchUpdate` in src/agent/watches.js, which submits the change to the agent once per
   operation id. docs/STATE-MACHINES.md, "Agent watch"; docs/models/README.md runs it.

   Messages arrive with increasing `at` (1..N), and every arrival queues one job
   (src/normalizer.js, WATCH_DELAY_SECONDS after it). A job is these steps, each one D1
   statement or one call:
     ReadWatch  SELECT * FROM agent_watches                        (w.seen)
     ReadRows   SELECT the messages after w.seen                   (latest)
     Move       UPDATE seen = latest WHERE seen = w.seen           (else: nothing to tell)
     Tell       watchUpdate -> harness.submit(operationId):        a known id is dropped. An agent
                turned off, or resting in a quiet channel (src/quiet.js), answers untold;
                left out here
     TellFail   the agent's object did not answer                  (at most MaxFail in all)
     Restore    UPDATE seen back, then throw: the queue delivers the job again

   Promise: once no job is queued or running, the agent was told of every message.

   Code (compared with this model; `npm run models -- --stamp Watch` after comparing again):
     src/watches.js notifyWatched 04976534
     src/agent/watches.js watchUpdate b56cfca5
*)
EXTENDS Naturals, FiniteSets

CONSTANTS N,          \* messages
          MaxFail,    \* tells that fail, in all
          FixRestore, \* Restore puts `seen` back wherever it is past what the job read
          FixMark,    \* the operation id names where the change starts, not only its end
          Timing      \* a job's reads and its Move take ms; it starts a minute after its message

Jobs == 1..N
Fast == {"rows", "move"}

VARIABLES arrived, seen, pc, wseen, latest, ops, covered, fails, blockers
vars == <<arrived, seen, pc, wseen, latest, ops, covered, fails, blockers>>

Mark(s, l) == IF FixMark THEN <<s, l>> ELSE <<0, l>>

Init == /\ arrived = 0 /\ seen = 0
        /\ pc = [j \in Jobs |-> "none"]
        /\ wseen = [j \in Jobs |-> 0] /\ latest = [j \in Jobs |-> 0]
        /\ ops = {} /\ covered = {} /\ fails = 0
        /\ blockers = [j \in Jobs |-> {}]

\* A message is written and its job queued. With Timing, a job between its reads and its Move
\* now is past them long before this one starts.
Arrive == /\ arrived < N
          /\ arrived' = arrived + 1
          /\ pc' = [pc EXCEPT ![arrived + 1] = "start"]
          /\ blockers' = [blockers EXCEPT ![arrived + 1] = {k \in Jobs : pc[k] \in Fast}]
          /\ UNCHANGED <<seen, wseen, latest, ops, covered, fails>>

ReadWatch(j) == /\ pc[j] = "start"
                /\ Timing => \A k \in blockers[j] : pc[k] \notin Fast
                /\ wseen' = [wseen EXCEPT ![j] = seen]
                /\ pc' = [pc EXCEPT ![j] = "rows"]
                /\ UNCHANGED <<arrived, seen, latest, ops, covered, fails, blockers>>

ReadRows(j) == /\ pc[j] = "rows"
               /\ IF arrived > wseen[j]
                    THEN /\ latest' = [latest EXCEPT ![j] = arrived]
                         /\ pc' = [pc EXCEPT ![j] = "move"]
                    ELSE /\ pc' = [pc EXCEPT ![j] = "done"]          \* 'nothing new'
                         /\ UNCHANGED latest
               /\ UNCHANGED <<arrived, seen, wseen, ops, covered, fails, blockers>>

Move(j) == /\ pc[j] = "move"
           /\ IF seen = wseen[j]
                THEN /\ seen' = latest[j] /\ pc' = [pc EXCEPT ![j] = "tell"]
                ELSE /\ pc' = [pc EXCEPT ![j] = "done"] /\ UNCHANGED seen
           /\ UNCHANGED <<arrived, wseen, latest, ops, covered, fails, blockers>>

TellOk(j) == /\ pc[j] = "tell"
             /\ LET m == Mark(wseen[j], latest[j]) IN
                  IF m \in ops
                    THEN UNCHANGED <<ops, covered>>
                    ELSE /\ ops' = ops \cup {m}
                         /\ covered' = covered \cup (wseen[j] + 1 .. latest[j])
             /\ pc' = [pc EXCEPT ![j] = "done"]
             /\ UNCHANGED <<arrived, seen, wseen, latest, fails, blockers>>

TellFail(j) == /\ pc[j] = "tell" /\ fails < MaxFail
               /\ fails' = fails + 1
               /\ pc' = [pc EXCEPT ![j] = "restore"]
               /\ UNCHANGED <<arrived, seen, wseen, latest, ops, covered, blockers>>

Restore(j) == /\ pc[j] = "restore"
              /\ seen' = IF FixRestore
                           THEN (IF seen > wseen[j] THEN wseen[j] ELSE seen)
                           ELSE (IF seen = latest[j] THEN wseen[j] ELSE seen)
              /\ pc' = [pc EXCEPT ![j] = "start"]
              /\ UNCHANGED <<arrived, wseen, latest, ops, covered, fails, blockers>>

Next == \/ Arrive
        \/ \E j \in Jobs : ReadWatch(j) \/ ReadRows(j) \/ Move(j)
                           \/ TellOk(j) \/ TellFail(j) \/ Restore(j)

Spec == Init /\ [][Next]_vars

TypeOK == /\ arrived \in 0..N /\ seen \in 0..N /\ fails \in 0..MaxFail
          /\ pc \in [Jobs -> {"none", "start", "rows", "move", "tell", "restore", "done"}]
          /\ covered \subseteq 1..N

Quiet == arrived = N /\ \A j \in Jobs : pc[j] = "done"

EveryMessageTold == Quiet => covered = 1..arrived
====
