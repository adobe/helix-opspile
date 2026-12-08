---- MODULE LateCallback ----
(* The wrap-up and the discard note: two schedule callbacks of the thread agent under `orLater`.
   `armIdle`, `wrapUp` and `idle` in src/agent/delivery.js; `discarded`, `note` and
   `discardNote` in src/agent/discard.js; `orLater` in src/agent/later.js; `wrapsUp` in
   src/experiments.js, the wrap-up experiment's arm. docs/STATE-MACHINES.md,
   "Thread agent" and "Shared draft"; `npm run models` checks it.

   The agent's object is a Durable Object: a storage call lets no other event in, so what follows
   one with no other await is one action; D1 and the harness let other events in. `orLater`: a
   callback that throws is armed again (`late` in its payload), a minute and more later, up to
   MaxLate times running; past that it throws, and the schedule runs it again at once (its quick
   attempts) or, all of them failing (an overload that outlasts them), drops it. Failures (at most
   MaxFail in all, shared: D1 is overloaded for both) are a D1 statement or the harness throwing,
   the submit maybe having taken effect. Restart: the object restarts between two steps, and a
   callback half way runs again.

   The wrap-up, marks 1..MaxMark (the latest message the agent was told of, `mark` in storage):
     Arm       a delivery's armIdle: cancels the schedule stored in `idle` (one not fired yet;
               one `orLater` armed again is not stored there), and arms `idle` with mark m + 1
     Move      then the delivery stores the mark (storage.put('mark'))
     IFire     a day later, or a minute and more for one armed again: the schedule runs idle
     IRead     storage.get('mark'): another than the payload's (Check) is the end, unsaid; then
               the wrap-up experiment's arm, as the clock says (`wrapsUp`, src/experiments.js):
               inside its window, the end, unsaid (skipped)
     ITarget   agent.target, agentEnabled, and `awake` (src/quiet.js) in the quiet experiment
               (D1; the agent stays on, and its channel awake, here)
     ISubmit   syncTools, syncMcp, harness.submit(operationId idle:<mark>); a known id is
               dropped (Dedup)
   The wrap-up experiment's window (src/experiments.js WRAPUP), for a thread of its `none` arm
   (in the other arm, and outside the window, it is the wrap-up as above):
     Open      its window opens; Shut: it closes. Each once, in that order.
     IDue      with AtFire off only (the arm read when the wrap-up is armed, which the code does
               not do): a day after a message whose delivery armed nothing, the wrap-up that
               would have been due then is not, and that is the end
   The discard note, one discard:
     DFire     30 s after the discard, the schedule runs discardNote
     DTarget   agent.target, agentEnabled (D1)
     DDrafts   draftsFor and the agent's person (D1): the draft came back (Undo) is the end,
               unsaid (Check)
     DSubmit   syncTools, syncMcp, harness.submit(operationId discard:<version>)
     Undo      the person saves the same text again, within UNDO_SECONDS (60 s)
     Close     that minute is over: no Undo from then on
     DLate     armed again by `orLater`: it fires a minute and more later, past the Undo window
   Timing: the Undo window's, and a wrap-up fires a day after it was armed, so not between Arm
   and Move; no message is assumed to come in a given time, and the window may open or close
   between any two steps (between a callback and its retry a minute later too). Left out: an
   agent turned off since (both end unsaid), a wrap-up let pass in a quiet channel (ends
   unsaid; QuietChannel.tla), the idle wake-ups that armIdle counts again (Wakeup.tla), the
   injection check and what is delivered, another save or discard of the draft, and an overload
   that outlasts every time `orLater` arms a callback again (an hour).

   Promises: the agent is told each wrap-up and each discard at most once; never the wrap-up of a
   mark a message had moved past before the callback read it, nor a discard whose draft came back
   before the note read the drafts; and once nothing is left to run, the wrap-up of the latest
   mark was told, unless the experiment skipped it, and the discard too unless its draft came
   back. The experiment skips only a wrap-up that comes due while its window is open: one due
   after it closes is told (SkipInWindow), which deciding the arm when the wrap-up is armed
   breaks (a message just before the window closes would get none).

   Code (compared with this model; `npm run models -- --stamp LateCallback` after comparing):
     src/agent/delivery.js armIdle 86d49aed
     src/agent/delivery.js wrapUp 0bd3426c
     src/agent/delivery.js idle c8102544
     src/agent/discard.js discarded a266d6a1
     src/agent/discard.js note ba08b430
     src/agent/discard.js discardNote cffff524
     src/agent/later.js orLater 2b01ab80
     src/experiments.js wrapsUp e0c7fe05
*)
EXTENDS Naturals

CONSTANTS MaxMark,     \* marks: messages the agent is told of, the first one included
          MaxFail,     \* steps that throw, in all
          MaxRestart,  \* restarts of the agent's object
          MaxLate,     \* times `orLater` arms a callback again (LATE_TRIES, 6 in code)
          Check,       \* the mark check of idle, the Undo check of discardNote
          Dedup,       \* the harness drops a known operationId
          AtFire       \* the wrap-up experiment's arm is read when the wrap-up fires

Marks == 1..MaxMark
IBusy == {"read", "target", "submit"}
DBusy == {"target", "drafts", "submit"}

VARIABLES mark, pend, sched, ilate, itold, iknown, iread, early,
          dpc, dlate, dtold, dknown, dread, back, backFirst, window,
          fails, restarts, exp, skipped, skipOut
xp == <<exp, skipped, skipOut>>
vars == <<mark, pend, sched, ilate, itold, iknown, iread, early,
          dpc, dlate, dtold, dknown, dread, back, backFirst, window, fails, restarts, exp,
          skipped, skipOut>>
wrap == <<mark, pend, sched, ilate, itold, iknown, iread, early, exp, skipped, skipOut>>
disc == <<dpc, dlate, dtold, dknown, dread, back, backFirst, window>>

Init == /\ mark = 1 /\ pend = FALSE
        /\ sched = [m \in Marks |-> IF m = 1 THEN "armed" ELSE "none"]
        /\ ilate = [m \in Marks |-> 0] /\ itold = [m \in Marks |-> 0]
        /\ iknown = [m \in Marks |-> FALSE] /\ iread = [m \in Marks |-> FALSE]
        /\ early = [m \in Marks |-> FALSE]
        /\ dpc = "wait" /\ dlate = 0 /\ dtold = 0 /\ dknown = FALSE /\ dread = FALSE
        /\ back = FALSE /\ backFirst = FALSE /\ window = TRUE
        /\ fails = 0 /\ restarts = 0
        /\ exp = "before" /\ skipped = [m \in Marks |-> FALSE] /\ skipOut = [m \in Marks |-> FALSE]

CanFail == fails < MaxFail

----
\* armIdle: cancelSchedule(idle), schedule(IDLE_SECONDS, 'idle', { mark: m + 1 }), put('idle').
\* Without AtFire, inside the window it would arm nothing ("unarmed"): skipped there and then.
Arm == /\ ~pend /\ mark < MaxMark /\ pend' = TRUE
       /\ LET skip == ~AtFire /\ exp = "in" IN
            /\ sched' = [sched EXCEPT ![mark] = IF @ \in {"armed", "unarmed"} THEN "cancelled" ELSE @,
                                      ![mark + 1] = IF skip THEN "unarmed" ELSE "armed"]
            /\ skipped' = [skipped EXCEPT ![mark + 1] = skip]
       /\ UNCHANGED <<mark, ilate, itold, iknown, iread, early, fails, restarts, exp, skipOut>>
       /\ UNCHANGED disc

\* storage.put('mark'): a mark whose callback has not read it yet is one it must not tell.
Move == /\ pend /\ pend' = FALSE /\ mark' = mark + 1
        /\ early' = [early EXCEPT ![mark] = @ \/ ~iread[mark]]
        /\ UNCHANGED <<sched, ilate, itold, iknown, iread, fails, restarts>>
        /\ UNCHANGED disc /\ UNCHANGED xp

\* A day after it was armed: not before the delivery that armed it has stored its mark.
IFire(m) == /\ sched[m] \in {"armed", "late"} /\ ~(pend /\ m = mark + 1)
            /\ sched' = [sched EXCEPT ![m] = "read"]
            /\ UNCHANGED <<mark, pend, ilate, itold, iknown, iread, early, fails, restarts>>
            /\ UNCHANGED disc /\ UNCHANGED xp

\* The mark, then the arm (no await between them): skipped inside the window, with AtFire.
IRead(m) == /\ sched[m] = "read" /\ iread' = [iread EXCEPT ![m] = TRUE]
            /\ LET goOn == Check => mark = m
                   skip == goOn /\ AtFire /\ exp = "in"
               IN /\ sched' = [sched EXCEPT ![m] = IF goOn /\ ~skip THEN "target" ELSE "done"]
                  /\ skipped' = [skipped EXCEPT ![m] = @ \/ skip]
            /\ UNCHANGED <<mark, pend, ilate, itold, iknown, early, fails, restarts, exp, skipOut>>
            /\ UNCHANGED disc

\* Without AtFire: the day after a message that armed nothing; skipped, inside the window or not.
IDue(m) == /\ sched[m] = "unarmed" /\ ~(pend /\ m = mark + 1)
           /\ sched' = [sched EXCEPT ![m] = "done"]
           /\ skipOut' = [skipOut EXCEPT ![m] = exp # "in"]
           /\ UNCHANGED <<mark, pend, ilate, itold, iknown, iread, early, fails, restarts, exp, skipped>>
           /\ UNCHANGED disc

ITarget(m) == /\ sched[m] = "target" /\ sched' = [sched EXCEPT ![m] = "submit"]
              /\ UNCHANGED <<mark, pend, ilate, itold, iknown, iread, early, fails, restarts>>
              /\ UNCHANGED disc /\ UNCHANGED xp

IAccept(m) == /\ itold' = IF Dedup /\ iknown[m] THEN itold ELSE [itold EXCEPT ![m] = @ + 1]
              /\ iknown' = [iknown EXCEPT ![m] = TRUE]

ISubmit(m) == /\ sched[m] = "submit" /\ IAccept(m) /\ sched' = [sched EXCEPT ![m] = "done"]
              /\ UNCHANGED <<mark, pend, ilate, iread, early, fails, restarts>>
              /\ UNCHANGED disc /\ UNCHANGED xp

\* A step threw (the submit maybe having taken effect): orLater, or past MaxLate the SDK.
IFail(m) == /\ sched[m] \in IBusy /\ CanFail /\ fails' = fails + 1
            /\ \/ UNCHANGED <<itold, iknown>>
               \/ sched[m] = "submit" /\ IAccept(m)
            /\ IF ilate[m] < MaxLate
                 THEN /\ sched' = [sched EXCEPT ![m] = "late"]
                      /\ ilate' = [ilate EXCEPT ![m] = @ + 1]
                 ELSE /\ sched' \in {[sched EXCEPT ![m] = "read"], [sched EXCEPT ![m] = "done"]}
                      /\ UNCHANGED ilate
            /\ UNCHANGED <<mark, pend, iread, early, restarts>>
            /\ UNCHANGED disc /\ UNCHANGED xp

----
\* The note fires 30 s after the discard, within the Undo window; armed again, past it.
DFire == /\ dpc = "wait" /\ dpc' = "target"
         /\ UNCHANGED <<dlate, dtold, dknown, dread, back, backFirst, window, fails, restarts>>
         /\ UNCHANGED wrap

DLate == /\ dpc = "late" /\ dpc' = "target" /\ window' = FALSE
         /\ UNCHANGED <<dlate, dtold, dknown, dread, back, backFirst, fails, restarts>>
         /\ UNCHANGED wrap

DTarget == /\ dpc = "target" /\ dpc' = "drafts"
           /\ UNCHANGED <<dlate, dtold, dknown, dread, back, backFirst, window, fails, restarts>>
           /\ UNCHANGED wrap

DDrafts == /\ dpc = "drafts" /\ dread' = TRUE
           /\ dpc' = IF Check /\ back THEN "done" ELSE "submit"
           /\ UNCHANGED <<dlate, dtold, dknown, back, backFirst, window, fails, restarts>>
           /\ UNCHANGED wrap

DAccept == /\ dtold' = IF Dedup /\ dknown THEN dtold ELSE dtold + 1
           /\ dknown' = TRUE

DSubmit == /\ dpc = "submit" /\ DAccept /\ dpc' = "done"
           /\ UNCHANGED <<dlate, dread, back, backFirst, window, fails, restarts>>
           /\ UNCHANGED wrap

DFail == /\ dpc \in DBusy /\ CanFail /\ fails' = fails + 1
         /\ \/ UNCHANGED <<dtold, dknown>>
            \/ dpc = "submit" /\ DAccept
         /\ IF dlate < MaxLate
              THEN dpc' = "late" /\ dlate' = dlate + 1
              ELSE dpc' \in {"target", "done"} /\ UNCHANGED dlate
         /\ UNCHANGED <<dread, back, backFirst, window, restarts>>
         /\ UNCHANGED wrap

\* saveDraft of the same text by who discarded it, within the minute: the draft came back.
Undo == /\ window /\ ~back /\ back' = TRUE /\ backFirst' = ~dread
        /\ UNCHANGED <<dpc, dlate, dtold, dknown, dread, window, fails, restarts>>
        /\ UNCHANGED wrap

Close == /\ window /\ window' = FALSE
         /\ UNCHANGED <<dpc, dlate, dtold, dknown, dread, back, backFirst, fails, restarts>>
         /\ UNCHANGED wrap

----
\* The wrap-up experiment's window: it opens, and closes, at times of their own.
Open == /\ exp = "before" /\ exp' = "in"
        /\ UNCHANGED <<mark, pend, sched, ilate, itold, iknown, iread, early, skipped, skipOut,
                       fails, restarts>>
        /\ UNCHANGED disc
Shut == /\ exp = "in" /\ exp' = "after"
        /\ UNCHANGED <<mark, pend, sched, ilate, itold, iknown, iread, early, skipped, skipOut,
                       fails, restarts>>
        /\ UNCHANGED disc

----
Restart == /\ restarts < MaxRestart /\ restarts' = restarts + 1
           /\ sched' = [m \in Marks |-> IF sched[m] \in IBusy THEN "armed" ELSE sched[m]]
           /\ dpc' = IF dpc \in DBusy THEN "wait" ELSE dpc
           /\ UNCHANGED <<mark, pend, ilate, itold, iknown, iread, early,
                          dlate, dtold, dknown, dread, back, backFirst, window, fails>>
           /\ UNCHANGED xp

Next == \/ Arm \/ Move \/ Restart \/ Open \/ Shut
        \/ \E m \in Marks : IFire(m) \/ IRead(m) \/ IDue(m) \/ ITarget(m) \/ ISubmit(m) \/ IFail(m)
        \/ DFire \/ DLate \/ DTarget \/ DDrafts \/ DSubmit \/ DFail \/ Undo \/ Close

Spec == Init /\ [][Next]_vars

TypeOK == /\ mark \in Marks /\ fails \in 0..MaxFail /\ dlate \in 0..MaxLate
          /\ \A m \in Marks : ilate[m] \in 0..MaxLate /\ itold[m] \in 0..3
          /\ dpc \in {"wait", "late", "done"} \cup DBusy
          /\ exp \in {"before", "in", "after"}
          /\ \A m \in Marks : skipped[m] \in BOOLEAN /\ skipOut[m] \in BOOLEAN

IQuiet == ~pend /\ \A m \in Marks : sched[m] \in {"none", "cancelled", "done"}

WrapOnce == \A m \in Marks : itold[m] <= 1
WrapNotMoved == \A m \in Marks : early[m] => itold[m] = 0
WrapTold == IQuiet => itold[mark] = 1 \/ skipped[mark]
SkipInWindow == \A m \in Marks : ~skipOut[m]
NoteOnce == dtold <= 1
NoteNotBack == backFirst => dtold = 0
NoteTold == dpc = "done" /\ ~back => dtold = 1
====
