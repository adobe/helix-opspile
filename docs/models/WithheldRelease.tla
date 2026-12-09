---- MODULE WithheldRelease ----
(* A message withheld from a thread agent as a possible prompt injection, and a person letting the
   agent read it: `verdictsOf` in src/agent/delivery.js, `keepWithheld` and `release` in
   src/agent/withheld.js, `releaseMessage` in src/agent/stub.js. docs/STATE-MACHINES.md,
   "Injection verdict"; `npm run models` checks it.

   One message, not written by Adobe staff. Its verdict is in the agent's Durable Object
   (`verdict:<id>`: none, flagged, passed, or released: passed with who let it); the inbox's copy
   is D1's `agent_withheld` row (none, withheld, or released). Two reads of the message by the
   agent (a delivery, read_thread, read_file: whatever calls `verdictsOf`) run at once in its
   object, interleaving at every await, each a reader r:
     Get       `storage.get(verdict:<id>)`: the stored verdict, if any, is the reader's
     Screen    none stored: `screen`, Clef's check, which flags it or passes it
     Recheck   `storage.get` again, then `storage.put` the reader's own where none is stored: one
               step, as no await comes between them and the object's input gate holds other
               events meanwhile. Without Recheck, as the code before: the reader's verdict is
               put whatever is stored now
     Mirror    `keepWithheld`: a withholding verdict the reader holds is inserted into D1
               (`ON CONFLICT DO NOTHING`); the backfill does the same with what it lists
   Two people press "Let it read it" (POST /api/agent/release), each a releaser q:
     Check     the D1 row: none, and nothing is released (404)
     Agent     `ThreadAgent.release`: the stored verdict, flagged, becomes released; one already
               released answers its `released` again; anything else is refused (409). One get
               and one put, one step as Recheck's
     Claim     `UPDATE agent_withheld … WHERE released_at IS NULL`: only one releaser takes the row.
               Without Conditional, every releaser takes it
     Tell      that releaser's sidebar message to the agent (`agent.sidebar`), which may fail: the
               message is released all the same, and the agent reads it the next time it reads
               the thread
   With AgentFirst FALSE, the row is claimed before the agent is asked.
   Die: the agent's object restarts (every reader is gone), or a releaser's request is (it is
   pressed again). Timing: none is modelled. Bounds: two readers, two releasers, two deaths.
   WithheldReleaseBroken.cfg puts without Recheck: a check that started before the release
   writes flagged over it, and the agent never reads what the inbox says it may.
   WithheldReleaseBrokenClaim.cfg claims unconditionally: the agent is told twice.
   WithheldReleaseBrokenOrder.cfg claims first: the inbox says released while the agent withholds.
   Left out: failed checks (p null), which are never stored and never released; the verdicts of
   other threads' messages, which are never mirrored; `tell`, which only reads the verdicts.

   Promises: what D1 says is released, the agent reads; a released verdict stays released; the
   agent is told at most once; and the agent is told only of a released message.

   Code (compared with this model; `npm run models -- --stamp WithheldRelease` after comparing):
     src/agent/delivery.js verdictsOf cbab5d1b
     src/agent/withheld.js keepWithheld 390d1c16
     src/agent/withheld.js release 95b1a2b5
     src/agent/stub.js releaseMessage 710bbac9
*)
EXTENDS Naturals

CONSTANTS Readers,      \* reads of the message by the agent, at once
          Releasers,    \* presses of "Let it read it", at once
          MaxDie,       \* restarts of the object, or of a releaser's request
          Recheck,      \* a reader reads the verdict again before it puts its own
          Conditional,  \* the claim of the row is conditional (`released_at IS NULL`)
          AgentFirst    \* the agent's verdict is released before the row is claimed

Verdicts == {"none", "flagged", "passed", "released"}
RBusy == {"get", "screen", "recheck", "mirror"}
QBusy == {"check", "agent", "claim", "tell"}

VARIABLES verdict, d1, told, rpc, held, qpc, dies, wasReleased
vars == <<verdict, d1, told, rpc, held, qpc, dies, wasReleased>>

Init == /\ verdict = "none" /\ d1 = "none" /\ told = 0
        /\ rpc = [r \in Readers |-> "idle"] /\ held = [r \in Readers |-> "none"]
        /\ qpc = [q \in Releasers |-> "idle"]
        /\ dies = 0 /\ wasReleased = FALSE

Read(r) == /\ rpc[r] = "idle" /\ rpc' = [rpc EXCEPT ![r] = "get"]
           /\ UNCHANGED <<verdict, d1, told, held, qpc, dies, wasReleased>>

\* `storage.get(batch)` in `verdictsOf`.
Get(r) == /\ rpc[r] = "get" /\ held' = [held EXCEPT ![r] = verdict]
          /\ rpc' = [rpc EXCEPT ![r] = IF verdict = "none" THEN "screen" ELSE "mirror"]
          /\ UNCHANGED <<verdict, d1, told, qpc, dies, wasReleased>>

\* `screen`: Clef's answer, whatever was stored meanwhile.
Screen(r) == /\ rpc[r] = "screen"
             /\ \E v \in {"flagged", "passed"} : held' = [held EXCEPT ![r] = v]
             /\ rpc' = [rpc EXCEPT ![r] = "recheck"]
             /\ UNCHANGED <<verdict, d1, told, qpc, dies, wasReleased>>

\* `storage.get` then `storage.put`: another's verdict, stored since, stands (Recheck).
RecheckPut(r) == /\ rpc[r] = "recheck" /\ rpc' = [rpc EXCEPT ![r] = "mirror"]
                 /\ IF Recheck /\ verdict # "none"
                      THEN /\ held' = [held EXCEPT ![r] = verdict] /\ UNCHANGED verdict
                      ELSE /\ verdict' = held[r] /\ UNCHANGED held
                 /\ UNCHANGED <<d1, told, qpc, dies, wasReleased>>

\* `keepWithheld`: INSERT … ON CONFLICT DO NOTHING, of a verdict that withholds the message.
Mirror(r) == /\ rpc[r] = "mirror" /\ rpc' = [rpc EXCEPT ![r] = "done"]
             /\ d1' = IF held[r] = "flagged" /\ d1 = "none" THEN "withheld" ELSE d1
             /\ UNCHANGED <<verdict, told, held, qpc, dies, wasReleased>>

Press(q) == /\ qpc[q] = "idle" /\ qpc' = [qpc EXCEPT ![q] = "check"]
            /\ UNCHANGED <<verdict, d1, told, rpc, held, dies, wasReleased>>

\* `SELECT * FROM agent_withheld`: no row, 404.
Check(q) == /\ qpc[q] = "check"
            /\ qpc' = [qpc EXCEPT ![q] = IF d1 = "none" THEN "done"
                                         ELSE IF AgentFirst THEN "agent" ELSE "claim"]
            /\ UNCHANGED <<verdict, d1, told, rpc, held, dies, wasReleased>>

\* `ThreadAgent.release` (`release`): flagged becomes released, released answers again.
Agent(q) == /\ qpc[q] = "agent"
            /\ IF verdict \in {"flagged", "released"}
                 THEN /\ verdict' = "released" /\ wasReleased' = TRUE
                      /\ qpc' = [qpc EXCEPT ![q] = IF AgentFirst THEN "claim" ELSE "tell"]
                 ELSE /\ qpc' = [qpc EXCEPT ![q] = "done"] /\ UNCHANGED <<verdict, wasReleased>>
            /\ UNCHANGED <<d1, told, rpc, held, dies>>

\* `UPDATE agent_withheld … WHERE released_at IS NULL`: only the releaser that took the row tells.
Claim(q) == /\ qpc[q] = "claim"
            /\ IF ~Conditional \/ d1 = "withheld"
                 THEN /\ d1' = "released"
                      /\ qpc' = [qpc EXCEPT ![q] = IF AgentFirst THEN "tell" ELSE "agent"]
                 ELSE /\ qpc' = [qpc EXCEPT ![q] = "done"] /\ UNCHANGED d1
            /\ UNCHANGED <<verdict, told, rpc, held, dies, wasReleased>>

\* `agent.sidebar`: told, or failed (the message is released all the same).
Tell(q) == /\ qpc[q] = "tell" /\ qpc' = [qpc EXCEPT ![q] = "done"]
           /\ \E ok \in BOOLEAN : told' = IF ok THEN told + 1 ELSE told
           /\ UNCHANGED <<verdict, d1, rpc, held, dies, wasReleased>>

\* The agent's object restarts: every read half way is gone, and is read again later.
Restart == /\ dies < MaxDie /\ dies' = dies + 1
           /\ \E r \in Readers : rpc[r] \in RBusy
           /\ rpc' = [r \in Readers |-> IF rpc[r] \in RBusy THEN "idle" ELSE rpc[r]]
           /\ UNCHANGED <<verdict, d1, told, held, qpc, wasReleased>>

\* A releaser's request is gone half way; the person presses again.
Drop(q) == /\ dies < MaxDie /\ dies' = dies + 1 /\ qpc[q] \in QBusy
           /\ qpc' = [qpc EXCEPT ![q] = "idle"]
           /\ UNCHANGED <<verdict, d1, told, rpc, held, wasReleased>>

Next == \/ Restart
        \/ \E r \in Readers : Read(r) \/ Get(r) \/ Screen(r) \/ RecheckPut(r) \/ Mirror(r)
        \/ \E q \in Releasers : Press(q) \/ Check(q) \/ Agent(q) \/ Claim(q) \/ Tell(q) \/ Drop(q)

Spec == Init /\ [][Next]_vars

TypeOK == /\ verdict \in Verdicts /\ d1 \in {"none", "withheld", "released"}
          /\ told \in 0..2 /\ dies \in 0..MaxDie
          /\ \A r \in Readers : held[r] \in Verdicts
          /\ \A r \in Readers : rpc[r] \in RBusy \cup {"idle", "done"}
          /\ \A q \in Releasers : qpc[q] \in QBusy \cup {"idle", "done"}

\* What the inbox says the agent may read, it reads.
Readable == d1 = "released" => verdict = "released"
\* Once released, never withheld again.
StaysReleased == wasReleased => verdict = "released"
\* The agent is told once at most, and only of a message it may read.
OneTell == told <= 1
ToldReleased == told > 0 => d1 = "released" /\ verdict = "released"
====
