---- MODULE WithheldRelease ----
(* A message withheld from a thread agent as a possible prompt injection, and a person letting the
   agent read it: `verdictsOf` in src/agent/delivery.js, `keepWithheld` and `release` in
   src/agent/withheld.js, `releaseMessage` in src/agent/stub.js. docs/STATE-MACHINES.md,
   "Injection verdict"; `npm run models` checks it.

   One message, not written by Adobe staff, which its author may edit (Edit, MaxEdit times: its
   version, `editedAt`, goes up). Its verdict is in the agent's Durable Object (`verdict:<id>`:
   none, flagged, passed, or released: passed with who let it; with the version it is of,
   `edited`); the inbox's copy is D1's `agent_withheld` row (none, withheld, or released). Two
   reads of the message by the agent (a delivery, read_thread, read_file: whatever calls
   `verdictsOf`) run at once in its object, interleaving at every await, each a reader r, which
   has the message as it was when it read it (Read, from pile 2, before the verdicts):
     Get       `storage.get(verdict:<id>)`: the stored verdict is the reader's where it stands for
               the version the reader has (`standsFor`: of that version, or released, which
               stands for later edits too). Without Versioned, as the code before: any verdict
     Screen    none that stands: `screen`, Clef's check, which flags it or passes it
     Recheck   `storage.get` again, then `storage.put` the reader's own (of its version) where
               none that stands is stored: one step, as no await comes between them and the
               object's input gate holds other events meanwhile. Without Recheck, as the code
               before: the reader's verdict is put whatever is stored now
     Mirror    `keepWithheld`: a withholding verdict the reader holds is inserted into D1
               (`ON CONFLICT DO NOTHING`); the backfill does the same with what it lists
   Two people press "Release?" (POST /api/agent/release), each a releaser q:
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
   WithheldReleaseBrokenEdit.cfg takes any verdict as the edited message's: the agent reads an
   edit no check passed.
   Left out: failed checks (p null), which are never stored and never released; the verdicts of
   other threads' messages, which are never mirrored; `tell`, which only reads the verdicts.

   Promises: what D1 says is released, the agent reads; a released verdict stays released; the
   agent is told at most once; the agent is told only of a released message; and a version of
   the message the agent reads was passed by a check, or a person let it read the message.

   Code (compared with this model; `npm run models -- --stamp WithheldRelease` after comparing):
     src/agent/delivery.js verdictsOf 57f64fbd
     src/agent/withheld.js keepWithheld 390d1c16
     src/agent/withheld.js release 95b1a2b5
     src/agent/stub.js releaseMessage bf934f97
*)
EXTENDS Naturals

CONSTANTS Readers,      \* reads of the message by the agent, at once
          Releasers,    \* presses of "Release?", at once
          MaxDie,       \* restarts of the object, or of a releaser's request
          Recheck,      \* a reader reads the verdict again before it puts its own
          Conditional,  \* the claim of the row is conditional (`released_at IS NULL`)
          AgentFirst,   \* the agent's verdict is released before the row is claimed
          MaxEdit,      \* edits of the message
          Versioned     \* a verdict stands only for the version it is of (or is released)

Verdicts == {"none", "flagged", "passed", "released"}
RBusy == {"get", "screen", "recheck", "mirror"}
QBusy == {"check", "agent", "claim", "tell"}

VARIABLES verdict, d1, told, rpc, held, qpc, dies, wasReleased,
          ver,      \* the message's version: 0 as posted, one more for each edit
          vver,     \* the version the stored verdict is of (`edited`)
          rver,     \* the version reader r has of the message
          hver      \* the version the verdict reader r holds is of
vars == <<verdict, d1, told, rpc, held, qpc, dies, wasReleased, ver, vver, rver, hver>>
Versions == <<ver, vver, rver, hver>>

Init == /\ verdict = "none" /\ d1 = "none" /\ told = 0
        /\ rpc = [r \in Readers |-> "idle"] /\ held = [r \in Readers |-> "none"]
        /\ qpc = [q \in Releasers |-> "idle"]
        /\ dies = 0 /\ wasReleased = FALSE
        /\ ver = 0 /\ vver = 0
        /\ rver = [r \in Readers |-> 0] /\ hver = [r \in Readers |-> 0]

\* `standsFor`: verdict v, of version vv, is the verdict of version h of the message.
Stands(v, vv, h) == \/ v = "released"
                    \/ v \in {"flagged", "passed"} /\ (~Versioned \/ vv = h)

\* The author edits the message (a new file in pile 2, `editedAt` later).
Edit == /\ ver < MaxEdit /\ ver' = ver + 1
        /\ UNCHANGED <<verdict, d1, told, rpc, held, qpc, dies, wasReleased, vver, rver, hver>>

\* The message as pile 2 has it, read before its verdict.
Read(r) == /\ rpc[r] = "idle" /\ rpc' = [rpc EXCEPT ![r] = "get"]
           /\ rver' = [rver EXCEPT ![r] = ver]
           /\ UNCHANGED <<verdict, d1, told, held, qpc, dies, wasReleased, ver, vver, hver>>

\* `storage.get(batch)` in `verdictsOf`: the stored verdict, where it stands for this version.
Get(r) == /\ rpc[r] = "get"
          /\ IF Stands(verdict, vver, rver[r])
               THEN /\ held' = [held EXCEPT ![r] = verdict]
                    /\ hver' = [hver EXCEPT ![r] = vver]
                    /\ rpc' = [rpc EXCEPT ![r] = "mirror"]
               ELSE /\ rpc' = [rpc EXCEPT ![r] = "screen"] /\ UNCHANGED <<held, hver>>
          /\ UNCHANGED <<verdict, d1, told, qpc, dies, wasReleased, ver, vver, rver>>

\* `screen`: Clef's answer on the version the reader has, whatever was stored meanwhile.
Screen(r) == /\ rpc[r] = "screen"
             /\ \E v \in {"flagged", "passed"} : held' = [held EXCEPT ![r] = v]
             /\ hver' = [hver EXCEPT ![r] = rver[r]]
             /\ rpc' = [rpc EXCEPT ![r] = "recheck"]
             /\ UNCHANGED <<verdict, d1, told, qpc, dies, wasReleased, ver, vver, rver>>

\* `storage.get` then `storage.put`: another's verdict that stands, stored since, stands
\* (Recheck); else the reader's own, of its version, is put.
RecheckPut(r) == /\ rpc[r] = "recheck" /\ rpc' = [rpc EXCEPT ![r] = "mirror"]
                 /\ IF Recheck /\ Stands(verdict, vver, rver[r])
                      THEN /\ held' = [held EXCEPT ![r] = verdict]
                           /\ hver' = [hver EXCEPT ![r] = vver]
                           /\ UNCHANGED <<verdict, vver>>
                      ELSE /\ verdict' = held[r] /\ vver' = hver[r] /\ UNCHANGED <<held, hver>>
                 /\ UNCHANGED <<d1, told, qpc, dies, wasReleased, ver, rver>>

\* `keepWithheld`: INSERT … ON CONFLICT DO NOTHING, of a verdict that withholds the message.
Mirror(r) == /\ rpc[r] = "mirror" /\ rpc' = [rpc EXCEPT ![r] = "done"]
             /\ d1' = IF held[r] = "flagged" /\ d1 = "none" THEN "withheld" ELSE d1
             /\ UNCHANGED <<verdict, told, held, qpc, dies, wasReleased, Versions>>

Press(q) == /\ qpc[q] = "idle" /\ qpc' = [qpc EXCEPT ![q] = "check"]
            /\ UNCHANGED <<verdict, d1, told, rpc, held, dies, wasReleased, Versions>>

\* `SELECT * FROM agent_withheld`: no row, 404.
Check(q) == /\ qpc[q] = "check"
            /\ qpc' = [qpc EXCEPT ![q] = IF d1 = "none" THEN "done"
                                         ELSE IF AgentFirst THEN "agent" ELSE "claim"]
            /\ UNCHANGED <<verdict, d1, told, rpc, held, dies, wasReleased, Versions>>

\* `ThreadAgent.release` (`release`): flagged becomes released, released answers again.
Agent(q) == /\ qpc[q] = "agent"
            /\ IF verdict \in {"flagged", "released"}
                 THEN /\ verdict' = "released" /\ wasReleased' = TRUE
                      /\ qpc' = [qpc EXCEPT ![q] = IF AgentFirst THEN "claim" ELSE "tell"]
                 ELSE /\ qpc' = [qpc EXCEPT ![q] = "done"] /\ UNCHANGED <<verdict, wasReleased, Versions>>
            /\ UNCHANGED <<d1, told, rpc, held, dies, Versions>>

\* `UPDATE agent_withheld … WHERE released_at IS NULL`: only the releaser that took the row tells.
Claim(q) == /\ qpc[q] = "claim"
            /\ IF ~Conditional \/ d1 = "withheld"
                 THEN /\ d1' = "released"
                      /\ qpc' = [qpc EXCEPT ![q] = IF AgentFirst THEN "tell" ELSE "agent"]
                 ELSE /\ qpc' = [qpc EXCEPT ![q] = "done"] /\ UNCHANGED d1
            /\ UNCHANGED <<verdict, told, rpc, held, dies, wasReleased, Versions>>

\* `agent.sidebar`: told, or failed (the message is released all the same).
Tell(q) == /\ qpc[q] = "tell" /\ qpc' = [qpc EXCEPT ![q] = "done"]
           /\ \E ok \in BOOLEAN : told' = IF ok THEN told + 1 ELSE told
           /\ UNCHANGED <<verdict, d1, rpc, held, dies, wasReleased, Versions>>

\* The agent's object restarts: every read half way is gone, and is read again later.
Restart == /\ dies < MaxDie /\ dies' = dies + 1
           /\ \E r \in Readers : rpc[r] \in RBusy
           /\ rpc' = [r \in Readers |-> IF rpc[r] \in RBusy THEN "idle" ELSE rpc[r]]
           /\ UNCHANGED <<verdict, d1, told, held, qpc, wasReleased, Versions>>

\* A releaser's request is gone half way; the person presses again.
Drop(q) == /\ dies < MaxDie /\ dies' = dies + 1 /\ qpc[q] \in QBusy
           /\ qpc' = [qpc EXCEPT ![q] = "idle"]
           /\ UNCHANGED <<verdict, d1, told, rpc, held, wasReleased, Versions>>

Next == \/ Restart
        \/ Edit
        \/ \E r \in Readers : Read(r) \/ Get(r) \/ Screen(r) \/ RecheckPut(r) \/ Mirror(r)
        \/ \E q \in Releasers : Press(q) \/ Check(q) \/ Agent(q) \/ Claim(q) \/ Tell(q) \/ Drop(q)

Spec == Init /\ [][Next]_vars

TypeOK == /\ verdict \in Verdicts /\ d1 \in {"none", "withheld", "released"}
          /\ told \in 0..2 /\ dies \in 0..MaxDie
          /\ \A r \in Readers : held[r] \in Verdicts
          /\ \A r \in Readers : rpc[r] \in RBusy \cup {"idle", "done"}
          /\ \A q \in Releasers : qpc[q] \in QBusy \cup {"idle", "done"}
          /\ ver \in 0..MaxEdit /\ vver \in 0..MaxEdit
          /\ \A r \in Readers : rver[r] \in 0..MaxEdit /\ hver[r] \in 0..MaxEdit

\* What the inbox says the agent may read, it reads.
Readable == d1 = "released" => verdict = "released"
\* Once released, never withheld again.
StaysReleased == wasReleased => verdict = "released"
\* The agent is told once at most, and only of a message it may read.
OneTell == told <= 1
ToldReleased == told > 0 => d1 = "released" /\ verdict = "released"
\* A read that lets the agent see the message saw a version a check passed, or one of a message
\* a person let it read.
Screened == \A r \in Readers : rpc[r] = "done" /\ held[r] = "passed" => hver[r] = rver[r]
====
