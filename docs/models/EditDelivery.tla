---- MODULE EditDelivery ----
(* A person's edit of a message its thread agent was told: `tell` and `deliver` in
   src/agent/delivery.js, and the poke `processKey` in src/normalizer.js sends for every message
   it writes, an edit too. docs/STATE-MACHINES.md, "Thread agent"; `npm run models` checks it.

   Messages 1..NM of the thread, each told to the agent as posted (version 0). A person edits
   them, MaxEdit times in all (Edit): each edit has its time (`editedAt`), later than every edit
   before it, and is written to pile 2 when the normalizer gets to it (Land), in any order: the
   queue delivers jobs late and out of order. Pile 2 keeps a message's latest version: Land
   writes one only when it is newer (`writeMessage`), and then pokes the agent (a `{ agent }`
   job).

   The agent's jobs run one at a time (`deliver` runs them in turn), each of these steps:
     Read     entryMessages (pile 2, uncached): the versions now, and the edits it was not told:
              a message whose version is later than the one `edits` keeps for it (PerMessage);
              without PerMessage, later than the latest edit it was told of, one watermark for
              the thread. None is the end
     Submit   harness.submit with operationId `edits:<id>@<editedAt>,…` (VersionedOp): the
              harness takes an id once, and drops one it took. Without VersionedOp, one id for
              every delivery of edits (as `messages:<mark>` alone would be: the mark does not
              move for an edit). It may throw, before or after it took effect; the injection check
              that fails with a retry left (`retry`) throws before it: the queue delivers the job
              again
     Put      storage.put({ mark, edits }): the versions Read had are kept as told. A storage
              that throws, or an object that restarts, before it: the job is delivered again
   Timing: none is modelled. Left out: new messages (the mark, which an edit does not move), the
   injection check's verdicts (WithheldRelease.tla), a quiet channel (QuietChannel.tla: an edit
   waits there as a message does), the agent's own posts and bots' edits (never told), and an
   agent from before `edits` was kept (it takes what it was told as what its messages say then,
   once).

   Promises: `edits` never says the agent was told a version it was not (Recorded); and once
   nothing is queued, running or still to land, the agent was told each message as it is
   (EveryEditTold). EditDeliveryBroken.cfg keeps one watermark: an edit that lands after a later
   one was told is never told. EditDeliveryBrokenOp.cfg uses one operation id: the harness drops
   the second edit's delivery, which is kept as told.

   Code (compared with this model; `npm run models -- --stamp EditDelivery` after comparing):
     src/agent/delivery.js tell bc101c93
     src/agent/delivery.js deliver 87c63faf
     src/agent/delivery.js editedSince 52374e3d
     src/agent/delivery.js editsOf 6a6fcabb
     src/normalizer.js processKey 7b33a3ec
*)
EXTENDS Naturals, FiniteSets

CONSTANTS NM,          \* messages the agent was told
          MaxEdit,     \* edits, in all
          MaxFail,     \* steps that throw, or restarts, in all
          PerMessage,  \* `edits` keeps the version told of each message
          VersionedOp  \* the operation id names the versions it tells

Msgs == 1..NM
Max(a, b) == IF a > b THEN a ELSE b

VARIABLES clock,    \* the time of the next edit (0 is as posted)
          pending,  \* edits made, not yet written to pile 2: <<message, time>>
          file,     \* the version pile 2 has of each message
          queued,   \* the agent's jobs waiting
          pc,       \* the job running: idle, submit, put
          snap,     \* the versions its Read had
          ed,       \* the messages it tells as edited
          told,     \* `edits`: the version kept as told, of each message
          knows,    \* the version the agent was told of each message
          taken,    \* the operation ids the harness took
          fails
vars == <<clock, pending, file, queued, pc, snap, ed, told, knows, taken, fails>>

Init == /\ clock = 1 /\ pending = {} /\ file = [m \in Msgs |-> 0]
        /\ queued = 0 /\ pc = "idle" /\ snap = [m \in Msgs |-> 0] /\ ed = {}
        /\ told = [m \in Msgs |-> 0] /\ knows = [m \in Msgs |-> 0]
        /\ taken = {} /\ fails = 0

\* The latest edit told, of any message: the watermark, without PerMessage.
Mark == LET ts == {told[m] : m \in Msgs} IN CHOOSE t \in ts : \A u \in ts : u <= t

\* `editedSince`: edited since it was told.
Since(m, v) == v > (IF PerMessage THEN told[m] ELSE Mark)

\* A person edits message m.
Edit(m) == /\ clock <= MaxEdit
           /\ pending' = pending \cup {<<m, clock>>} /\ clock' = clock + 1
           /\ UNCHANGED <<file, queued, pc, snap, ed, told, knows, taken, fails>>

\* The normalizer writes edit e where it is newer, and then pokes the agent.
Land(e) == /\ e \in pending
           /\ pending' = pending \ {e}
           /\ file' = [file EXCEPT ![e[1]] = Max(@, e[2])]
           /\ queued' = IF e[2] > file[e[1]] THEN queued + 1 ELSE queued
           /\ UNCHANGED <<clock, pc, snap, ed, told, knows, taken, fails>>

\* entryMessages, `edits`, and the edits it was not told.
Read == /\ pc = "idle" /\ queued > 0
        /\ queued' = queued - 1
        /\ snap' = file
        /\ ed' = {m \in Msgs : Since(m, file[m])}
        /\ pc' = IF {m \in Msgs : Since(m, file[m])} = {} THEN "idle" ELSE "submit"
        /\ UNCHANGED <<clock, pending, file, told, knows, taken, fails>>

Op == IF VersionedOp THEN {<<m, snap[m]>> : m \in ed} ELSE {}

\* What the harness does with the delivery: told unless it took its id before.
Told == /\ knows' = IF Op \in taken THEN knows
                    ELSE [m \in Msgs |-> IF m \in ed THEN Max(knows[m], snap[m]) ELSE knows[m]]
        /\ taken' = taken \cup {Op}

\* harness.submit: it takes effect, or throws before or after it did; then the queue retries.
Submit == /\ pc = "submit"
          /\ \/ /\ Told /\ pc' = "put" /\ UNCHANGED <<queued, fails>>
             \/ /\ fails < MaxFail /\ fails' = fails + 1
                /\ queued' = queued + 1 /\ pc' = "idle"
                /\ \/ Told
                   \/ UNCHANGED <<knows, taken>>
          /\ UNCHANGED <<clock, pending, file, snap, ed, told>>

\* storage.put({ mark, edits }), or the object gone before it.
Put == /\ pc = "put" /\ pc' = "idle"
       /\ \/ /\ told' = [m \in Msgs |-> IF m \in ed THEN Max(told[m], snap[m]) ELSE told[m]]
             /\ UNCHANGED <<queued, fails>>
          \/ /\ fails < MaxFail /\ fails' = fails + 1 /\ queued' = queued + 1
             /\ UNCHANGED told
       /\ UNCHANGED <<clock, pending, file, snap, ed, knows, taken>>

Next == \/ Read \/ Submit \/ Put
        \/ \E m \in Msgs : Edit(m)
        \/ \E e \in pending : Land(e)

Spec == Init /\ [][Next]_vars

TypeOK == /\ clock \in 1..(MaxEdit + 1) /\ fails \in 0..MaxFail
          /\ pc \in {"idle", "submit", "put"} /\ ed \subseteq Msgs
          /\ \A m \in Msgs : file[m] \in 0..MaxEdit /\ told[m] \in 0..MaxEdit
                             /\ knows[m] \in 0..MaxEdit /\ snap[m] \in 0..MaxEdit

\* What `edits` says was told, was.
Recorded == \A m \in Msgs : told[m] <= knows[m]

\* Nothing queued, running or still to land: the agent knows each message as it is.
Settled == pending = {} /\ queued = 0 /\ pc = "idle"
EveryEditTold == Settled => \A m \in Msgs : knows[m] = file[m]
====
