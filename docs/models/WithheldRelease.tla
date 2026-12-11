---- MODULE WithheldRelease ----
(* A message withheld from a thread agent as a possible prompt injection, and a person letting the
   agent read it: `verdictsOf` in src/agent/delivery.js, `keepWithheld`, `mirror`, `insert`,
   `clear` and `release` in src/agent/withheld.js, `releaseMessage` in src/agent/stub.js.
   docs/STATE-MACHINES.md, "Injection verdict"; `npm run models` checks it.

   One message, not written by Adobe staff, which its author may edit (Edit, MaxEdit times: its
   version, `editedAt`, goes up). Its verdict is in the agent's Durable Object (`verdict:<id>`:
   none, flagged, passed, or released: passed with who let it; each of a version, `edited`); the
   inbox's copy is D1's `agent_withheld` row (none, withheld, or released; of a version, its
   `edited`, migration 0148). The inbox shows a row only beside the version it is of (GET
   /api/thread): Listed and Readable speak of that row. Two reads of the message by the agent (a
   delivery, read_thread, read_file: whatever calls `verdictsOf`) run at once in its object,
   interleaving at every await, each a reader r, which has the message as it was when it read it
   (Read, from pile 2, before the verdicts):
     Get       `storage.get(verdict:<id>)`: the stored verdict is the reader's where it stands for
               the version the reader has (`standsFor`: of that version, a release too). Without
               Versioned, as the code before #939: any verdict stands. Without ReleaseVersioned,
               as the code before this: a release stands for the later edits too
     Screen    none that stands: `screen`, Clef's check, which flags it or passes it
     Recheck   `storage.get` again, then `storage.put` the reader's own (of its version) where
               none that stands is stored, and none of a later version (Monotone: a read of the
               text before an edit leaves the edit's verdict, and a release of it): one step, as
               no await comes between them and the object's input gate holds other events
               meanwhile. Without Recheck, as the code before: the reader's verdict is put whatever
               is stored now
     Mirror    `keepWithheld`, one at a time (`mirroring`, Serial): `storage.get` of the verdict as
               stored now (MirrorGet), then its D1 write (MirrorWrite): a withholding verdict is
               `insert`ed (INSERT … ON CONFLICT DO UPDATE where the row is of an earlier version,
               its release cleared); a passed edit `clear`s the row of an earlier version (DELETE).
               Without Serial, as the code before: the reader's own verdict is written, at once
               with the other reader's. The backfill writes what it lists, as MirrorWrite does
   Two people press "Release?" (POST /api/agent/release), each a releaser q, with the version
   they were shown (Press: any version so far, a page loaded before an edit too):
     Check     the D1 row: none (404), or of another version than theirs (409)
     Agent     `ThreadAgent.release`: the stored verdict, flagged and of their version, becomes
               released; one already released answers its `released` again; anything else is
               refused (409). One get and one put, one step as Recheck's
     Claim     `UPDATE agent_withheld … WHERE released_at IS NULL AND edited IS ?`: only one
               releaser takes the row, and only the row of their version. Without Conditional,
               every releaser takes it, whatever its version
     Tell      that releaser's sidebar message to the agent (`agent.sidebar`), which may fail: the
               message is released all the same, and the agent reads it the next time it reads
               the thread
   With AgentFirst FALSE, the row is claimed before the agent is asked.
   Die: the agent's object restarts (every reader is gone, with the one copy under way), or a
   releaser's request is (it is pressed again). Timing: none is modelled. Bounds: two readers,
   two releasers, two deaths, one edit.
   WithheldReleaseBroken.cfg puts without Recheck: two checks of a version that disagree write
   over each other (and one that started before a release, over it), and the inbox lists as
   withheld what the agent reads.
   WithheldReleaseBrokenClaim.cfg claims unconditionally: the agent is told twice.
   WithheldReleaseBrokenOrder.cfg claims first: the inbox says released while the agent withholds.
   WithheldReleaseBrokenEdit.cfg takes any verdict as the edited message's: the agent reads an
   edit no check passed.
   WithheldReleaseBrokenRelease.cfg lets a release stand for the later edits: the agent reads an
   edit its author made after a person let it read the message, which no check passed.
   WithheldReleaseBrokenStale.cfg puts a read's verdict over a later version's: a read of the
   text before an edit puts its own over the edit's (or over a release of the edit), and the
   inbox lists the edit as withheld while the agent's verdict is of the text before.
   WithheldReleaseBrokenMirror.cfg copies each read's own verdict, at once: the copy of a read
   of the text before an edit lands after the edit passed, and the inbox lists the message as
   withheld, which the agent reads.
   Left out: failed checks (p null), which are never stored and never released, and withhold the
   version the read has, an edit of a released message too (test/agent-delivery.test.js); the
   verdicts of other threads' messages, which are never mirrored; `tell`, which only reads the
   verdicts; the opspile app's own posts, which are never checked, and whose rows and verdicts
   from before are forgotten (`forget`: OwnPost.tla).

   Promises: what the inbox says is released, the agent reads, and what it lists as withheld,
   the agent withholds (or a person released it, the row to follow); a released version stays
   released; the agent is told at most once a version, and only of a released one; the version
   the agent reads was passed by a check, or a person let it read that version; and once every
   read is done, the inbox lists the message withheld if the agent withholds it, and not if a
   check passed it (Settled).

   Code (compared with this model; `npm run models -- --stamp WithheldRelease` after comparing):
     src/agent/delivery.js verdictsOf 8f536dcd
     src/agent/delivery.js standsFor b8edc107
     src/agent/delivery.js laterThan 8f605969
     src/agent/withheld.js withholds b83bf1ad
     src/agent/withheld.js passes 4d8c6dbb
     src/agent/withheld.js keepWithheld 5dc391a6
     src/agent/withheld.js mirror 5318e9ac
     src/agent/withheld.js insert fe6d385c
     src/agent/withheld.js clear bf071997
     src/agent/withheld.js release 2d488dcc
     src/agent/stub.js releaseMessage e5cbe010
*)
EXTENDS Naturals

CONSTANTS Readers,      \* reads of the message by the agent, at once
          Releasers,    \* presses of "Release?", at once
          MaxDie,       \* restarts of the object, or of a releaser's request
          Recheck,      \* a reader reads the verdict again before it puts its own
          Conditional,  \* the claim of the row is conditional (`released_at IS NULL`, its version)
          AgentFirst,   \* the agent's verdict is released before the row is claimed
          MaxEdit,      \* edits of the message
          Versioned,    \* a verdict stands only for the version it is of
          ReleaseVersioned, \* a release stands only for the version it was given for
          Monotone,     \* a read never puts its verdict over a later version's
          Serial        \* copies to D1 run one at a time, of the verdict as stored then

Verdicts == {"none", "flagged", "passed", "released"}
Versions == 0..MaxEdit
RBusy == {"get", "screen", "recheck", "mirror", "write"}
QBusy == {"check", "agent", "claim", "tell"}

VARIABLES verdict,  \* the stored verdict
          vver,     \* the version it is of (`edited`)
          d1,       \* the D1 row
          dver,     \* the version it is of (its `edited`); 0 without a row
          ver,      \* the message's version: 0 as posted, one more for each edit
          rpc, rver, held, hver,  \* reader r: its step, its version, the verdict it holds, of
          mv, mvv,  \* the verdict reader r's copy writes, and its version
          lock,     \* the reader whose copy is under way (Serial), or 0
          qpc, qver,  \* releaser q: its step, the version it was shown
          told,     \* sidebar messages told, by version
          relv,     \* the versions a person let the agent read
          dies
vars == <<verdict, vver, d1, dver, ver, rpc, rver, held, hver, mv, mvv, lock, qpc, qver, told,
          relv, dies>>
store == <<verdict, vver>>
row == <<d1, dver>>
reads == <<rpc, rver, held, hver, mv, mvv, lock>>
releases == <<qpc, qver, told, relv>>

Init == /\ verdict = "none" /\ vver = 0 /\ d1 = "none" /\ dver = 0 /\ ver = 0
        /\ rpc = [r \in Readers |-> "idle"] /\ rver = [r \in Readers |-> 0]
        /\ held = [r \in Readers |-> "none"] /\ hver = [r \in Readers |-> 0]
        /\ mv = [r \in Readers |-> "none"] /\ mvv = [r \in Readers |-> 0] /\ lock = 0
        /\ qpc = [q \in Releasers |-> "idle"] /\ qver = [q \in Releasers |-> 0]
        /\ told = [v \in Versions |-> 0] /\ relv = {} /\ dies = 0

\* `standsFor`: verdict v, of version vv, is the verdict of version h of the message.
Stands(v, vv, h) == \/ v = "released" /\ (~ReleaseVersioned \/ vv = h)
                    \/ v \in {"flagged", "passed"} /\ (~Versioned \/ vv = h)

\* The author edits the message (a new file in pile 2, `editedAt` later).
Edit == /\ ver < MaxEdit /\ ver' = ver + 1
        /\ UNCHANGED <<store, row, reads, releases, dies>>

\* The message as pile 2 has it, read before its verdict.
Read(r) == /\ rpc[r] = "idle" /\ rpc' = [rpc EXCEPT ![r] = "get"]
           /\ rver' = [rver EXCEPT ![r] = ver]
           /\ UNCHANGED <<store, row, ver, held, hver, mv, mvv, lock, releases, dies>>

\* `storage.get(batch)` in `verdictsOf`: the stored verdict, where it stands for this version.
Get(r) == /\ rpc[r] = "get"
          /\ IF Stands(verdict, vver, rver[r])
               THEN /\ held' = [held EXCEPT ![r] = verdict]
                    /\ hver' = [hver EXCEPT ![r] = vver]
                    /\ rpc' = [rpc EXCEPT ![r] = "mirror"]
               ELSE /\ rpc' = [rpc EXCEPT ![r] = "screen"] /\ UNCHANGED <<held, hver>>
          /\ UNCHANGED <<store, row, ver, rver, mv, mvv, lock, releases, dies>>

\* `screen`: Clef's answer on the version the reader has, whatever was stored meanwhile.
Screen(r) == /\ rpc[r] = "screen"
             /\ \E v \in {"flagged", "passed"} : held' = [held EXCEPT ![r] = v]
             /\ hver' = [hver EXCEPT ![r] = rver[r]]
             /\ rpc' = [rpc EXCEPT ![r] = "recheck"]
             /\ UNCHANGED <<store, row, ver, rver, mv, mvv, lock, releases, dies>>

\* `storage.get` then `storage.put`: another's verdict that stands, stored since, stands
\* (Recheck); one of a later version stays (Monotone); else the reader's own, of its version, is
\* put.
RecheckPut(r) == /\ rpc[r] = "recheck" /\ rpc' = [rpc EXCEPT ![r] = "mirror"]
                 /\ IF Recheck /\ Stands(verdict, vver, rver[r])
                      THEN /\ held' = [held EXCEPT ![r] = verdict]
                           /\ hver' = [hver EXCEPT ![r] = vver]
                           /\ UNCHANGED store
                      ELSE IF Recheck /\ Monotone /\ verdict # "none" /\ vver > rver[r]
                      THEN UNCHANGED <<store, held, hver>>
                      ELSE /\ verdict' = held[r] /\ vver' = hver[r] /\ UNCHANGED <<held, hver>>
                 /\ UNCHANGED <<row, ver, rver, mv, mvv, lock, releases, dies>>

\* `keepWithheld`'s turn (`mirroring`), then `storage.get` of the verdict as stored now. Without
\* Serial, the reader's own, and no turn.
MirrorGet(r) == /\ rpc[r] = "mirror" /\ rpc' = [rpc EXCEPT ![r] = "write"]
                /\ IF Serial
                     THEN /\ lock = 0 /\ lock' = r
                          /\ mv' = [mv EXCEPT ![r] = verdict] /\ mvv' = [mvv EXCEPT ![r] = vver]
                     ELSE /\ mv' = [mv EXCEPT ![r] = held[r]] /\ mvv' = [mvv EXCEPT ![r] = hver[r]]
                          /\ UNCHANGED lock
                /\ UNCHANGED <<store, row, ver, rver, held, hver, releases, dies>>

\* `insert` (INSERT … ON CONFLICT DO UPDATE … WHERE the row's version is earlier) of a
\* withholding verdict, or `clear` (DELETE the row of an earlier version) of a passed edit.
MirrorWrite(r) == /\ rpc[r] = "write" /\ rpc' = [rpc EXCEPT ![r] = "done"]
                  /\ lock' = IF lock = r THEN 0 ELSE lock
                  /\ IF mv[r] = "flagged" /\ (d1 = "none" \/ dver < mvv[r])
                       THEN d1' = "withheld" /\ dver' = mvv[r]
                       ELSE IF mv[r] = "passed" /\ d1 # "none" /\ dver < mvv[r]
                       THEN d1' = "none" /\ dver' = 0
                       ELSE UNCHANGED row
                  /\ mv' = [mv EXCEPT ![r] = "none"] /\ mvv' = [mvv EXCEPT ![r] = 0]
                  /\ UNCHANGED <<store, ver, rver, held, hver, releases, dies>>

\* A person presses Release? beside the version they were shown (`edited` of the request).
Press(q) == /\ qpc[q] = "idle" /\ qpc' = [qpc EXCEPT ![q] = "check"]
            /\ \E v \in 0..ver : qver' = [qver EXCEPT ![q] = v]
            /\ UNCHANGED <<store, row, ver, reads, told, relv, dies>>

\* `SELECT * FROM agent_withheld`: no row, 404; a row of another version, 409.
Check(q) == /\ qpc[q] = "check"
            /\ qpc' = [qpc EXCEPT ![q] = IF d1 = "none" \/ dver # qver[q] THEN "done"
                                         ELSE IF AgentFirst THEN "agent" ELSE "claim"]
            /\ UNCHANGED <<store, row, ver, reads, qver, told, relv, dies>>

\* `ThreadAgent.release` (`release`): flagged becomes released, released answers again; only
\* of the person's version ('edited since' else).
Agent(q) == /\ qpc[q] = "agent"
            /\ IF verdict \in {"flagged", "released"} /\ vver = qver[q]
                 THEN /\ verdict' = "released" /\ relv' = relv \cup {qver[q]}
                      /\ qpc' = [qpc EXCEPT ![q] = IF AgentFirst THEN "claim" ELSE "tell"]
                 ELSE /\ qpc' = [qpc EXCEPT ![q] = "done"] /\ UNCHANGED <<verdict, relv>>
            /\ UNCHANGED <<vver, row, ver, reads, qver, told, dies>>

\* `UPDATE agent_withheld … WHERE released_at IS NULL AND edited IS ?`: only the releaser that
\* took the row of its version tells.
Claim(q) == /\ qpc[q] = "claim"
            /\ IF d1 # "none" /\ (~Conditional \/ (d1 = "withheld" /\ dver = qver[q]))
                 THEN /\ d1' = "released"
                      /\ qpc' = [qpc EXCEPT ![q] = IF AgentFirst THEN "tell" ELSE "agent"]
                 ELSE /\ qpc' = [qpc EXCEPT ![q] = "done"] /\ UNCHANGED d1
            /\ UNCHANGED <<store, dver, ver, reads, qver, told, relv, dies>>

\* `agent.sidebar`: told, or failed (the message is released all the same).
Tell(q) == /\ qpc[q] = "tell" /\ qpc' = [qpc EXCEPT ![q] = "done"]
           /\ \E ok \in BOOLEAN :
                told' = IF ok THEN [told EXCEPT ![qver[q]] = @ + 1] ELSE told
           /\ UNCHANGED <<store, row, ver, reads, qver, relv, dies>>

\* The agent's object restarts: every read half way is gone, its copy too, and is read again.
Restart == /\ dies < MaxDie /\ dies' = dies + 1
           /\ \E r \in Readers : rpc[r] \in RBusy
           /\ rpc' = [r \in Readers |-> IF rpc[r] \in RBusy THEN "idle" ELSE rpc[r]]
           /\ lock' = 0 /\ mv' = [r \in Readers |-> "none"] /\ mvv' = [r \in Readers |-> 0]
           /\ UNCHANGED <<store, row, ver, rver, held, hver, releases>>

\* A releaser's request is gone half way; the person presses again.
Drop(q) == /\ dies < MaxDie /\ dies' = dies + 1 /\ qpc[q] \in QBusy
           /\ qpc' = [qpc EXCEPT ![q] = "idle"]
           /\ UNCHANGED <<store, row, ver, reads, qver, told, relv>>

Next == \/ Restart
        \/ Edit
        \/ \E r \in Readers : \/ Read(r) \/ Get(r) \/ Screen(r) \/ RecheckPut(r)
                              \/ MirrorGet(r) \/ MirrorWrite(r)
        \/ \E q \in Releasers : Press(q) \/ Check(q) \/ Agent(q) \/ Claim(q) \/ Tell(q) \/ Drop(q)

Spec == Init /\ [][Next]_vars

TypeOK == /\ verdict \in Verdicts /\ vver \in Versions
          /\ d1 \in {"none", "withheld", "released"} /\ dver \in Versions /\ ver \in Versions
          /\ \A r \in Readers : /\ rpc[r] \in RBusy \cup {"idle", "done"}
                                /\ held[r] \in Verdicts /\ mv[r] \in Verdicts
                                /\ {rver[r], hver[r], mvv[r]} \subseteq Versions
          /\ lock \in Readers \cup {0}
          /\ \A q \in Releasers : qpc[q] \in QBusy \cup {"idle", "done"} /\ qver[q] \in Versions
          /\ told \in [Versions -> 0..2] /\ relv \subseteq Versions /\ dies \in 0..MaxDie

\* What the inbox says the agent may read (the row beside the message as it is), it reads.
Readable == d1 = "released" /\ dver = ver => verdict = "released" /\ vver = ver
\* What the inbox lists as withheld, the agent withholds, or a person let it read it (the row
\* follows: AgentFirst).
Listed == d1 = "withheld" /\ dver = ver => verdict \in {"flagged", "released"} /\ vver = ver
\* A version a person let the agent read is never withheld again.
StaysReleased == vver \in relv => verdict = "released"
\* The agent is told once a version at most, and only of a version it may read.
OneTell == \A v \in Versions : told[v] <= 1
ToldReleased == \A v \in Versions : told[v] > 0 => v \in relv
\* A read that lets the agent see the message saw a version a check passed, or the version a
\* person let it read.
Screened == \A r \in Readers :
              rpc[r] = "done" /\ held[r] \in {"passed", "released"} => hver[r] = rver[r]
\* Once every read is done, the row is the stored verdict's: withheld where it withholds the
\* message, none where a check passed it.
Settled == (\A r \in Readers : rpc[r] = "done") =>
             /\ verdict = "flagged" => d1 = "withheld" /\ dver = vver
             /\ verdict = "passed" => d1 = "none"
====
