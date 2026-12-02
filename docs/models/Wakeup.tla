---- MODULE Wakeup ----
(* A wake-up the agent set itself (`wakeup_after`), from its schedule to the agent being told.
   src/agent/wakeups.js, `orLater` in src/agent/later.js. docs/STATE-MACHINES.md, "Agent
   wake-up"; `npm run models` checks it.

   One wake-up in the list (`wakeups` in the agent's storage), its schedule armed. The agent's
   object is a Durable Object: a storage call lets no other event in, so storage calls that
   follow one another with no other await are one action; what lets other events in is D1
   (`agent.target`, `agentEnabled`) and the harness. Each action of the callback, `tellDue`:
     Fire      the schedule runs wakeupDue (again, after a restart)
     Read      listOf: the list has it, or not (then skip); without SaveLast, the list without
               it is saved here, as it was, before the agent is told
     Target    agent.target, agentEnabled: D1 reads (the agent stays on, here)
     Submit    harness.submit(operationId wakeup:<id>); a known id is dropped (Dedup)
     Drop      with SaveLast: save the list without it; with Reread, the list as it is then
               (listOf again), else the one Read had
     Fail      a step threw: storage, D1 or the harness, the submit maybe having taken effect.
               `orLater` arms it again a minute or more later (Late), up to MaxLate times
               running; past that the schedule runs it again at once (its quick attempts) or,
               all of them failing (an overload that outlasts them), drops it
   Elsewhere:
     Set       setWakeup stores another wake-up (listOf, then save of the list with it)
     Restart   the object restarts between two steps: a callback half way runs again (Fire)
   Timing: none is modelled. Left out: an idle wake-up and `rearmIdle`, which arms it again from
   a later message (a schedule with another `mark` then skips it: told once all the same), an
   agent turned off since (dropped unsaid), the other wake-up's own schedule, and an overload
   that outlasts every time `orLater` arms the callback again (an hour).

   Promises: the agent is told of the wake-up at most once; once the callback is done, it was
   told and the wake-up left the list; another set meanwhile stays in it.

   Code (compared with this model; `npm run models -- --stamp Wakeup` after comparing):
     src/agent/wakeups.js listOf c3e14dfe
     src/agent/wakeups.js save 512e9c58
     src/agent/wakeups.js setWakeup 35c9b6de
     src/agent/wakeups.js tellDue 136d53af
     src/agent/wakeups.js wakeupDue 8ff5bd2b
     src/agent/later.js orLater 2b01ab80
*)
EXTENDS Naturals

CONSTANTS MaxFail,     \* steps that throw, in all
          MaxRestart,  \* restarts of the agent's object
          MaxLate,     \* times `orLater` arms the callback again (LATE_TRIES, 6 in code)
          SaveLast,    \* it leaves the list after the agent was told (before, as it was)
          Reread,      \* Drop saves the list as it is then, not as Read had it
          Dedup        \* the harness drops a known operationId

VARIABLES inList, other, otherIn, view, pc, known, accepted, fails, late, restarts
vars == <<inList, other, otherIn, view, pc, known, accepted, fails, late, restarts>>

Busy == {"read", "target", "submit", "drop"}

Init == /\ inList = TRUE /\ other = FALSE /\ otherIn = FALSE /\ view = FALSE
        /\ pc = "wait" /\ known = FALSE /\ accepted = 0
        /\ fails = 0 /\ late = 0 /\ restarts = 0

Fire == /\ pc = "wait" /\ pc' = "read"
        /\ UNCHANGED <<inList, other, otherIn, view, known, accepted, fails, late, restarts>>

Late == /\ pc = "late" /\ pc' = "read"
        /\ UNCHANGED <<inList, other, otherIn, view, known, accepted, fails, late, restarts>>

\* listOf, and without SaveLast the save of the list without it, with nothing between.
Read == /\ pc = "read"
        /\ IF ~inList
             THEN pc' = "done" /\ UNCHANGED <<inList, view>>
             ELSE /\ view' = otherIn /\ pc' = "target"
                  /\ IF SaveLast THEN UNCHANGED inList ELSE inList' = FALSE
        /\ UNCHANGED <<other, otherIn, known, accepted, fails, late, restarts>>

Target == /\ pc = "target" /\ pc' = "submit"
          /\ UNCHANGED <<inList, other, otherIn, view, known, accepted, fails, late, restarts>>

Accept == IF Dedup /\ known THEN UNCHANGED accepted ELSE accepted' = accepted + 1

Submit == /\ pc = "submit"
          /\ Accept /\ known' = TRUE
          /\ pc' = IF SaveLast THEN "drop" ELSE "done"
          /\ UNCHANGED <<inList, other, otherIn, view, fails, late, restarts>>

Drop == /\ pc = "drop"
        /\ inList' = FALSE
        /\ otherIn' = IF Reread THEN otherIn ELSE view
        /\ pc' = "done"
        /\ UNCHANGED <<other, view, known, accepted, fails, late, restarts>>

Fail == /\ pc \in Busy /\ fails < MaxFail /\ fails' = fails + 1
        /\ \/ UNCHANGED <<known, accepted>>
           \/ pc = "submit" /\ Accept /\ known' = TRUE
        /\ IF late < MaxLate
             THEN pc' = "late" /\ late' = late + 1
             ELSE pc' \in {"read", "done"} /\ UNCHANGED late
        /\ UNCHANGED <<inList, other, otherIn, view, restarts>>

\* setWakeup: listOf, then the list with the new one saved, with nothing between.
Set == /\ ~other /\ other' = TRUE /\ otherIn' = TRUE
       /\ UNCHANGED <<inList, view, pc, known, accepted, fails, late, restarts>>

Restart == /\ restarts < MaxRestart /\ restarts' = restarts + 1
           /\ pc' = IF pc \in Busy THEN "wait" ELSE pc
           /\ UNCHANGED <<inList, other, otherIn, view, known, accepted, fails, late>>

Next == Fire \/ Late \/ Read \/ Target \/ Submit \/ Drop \/ Fail \/ Set \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK == /\ pc \in {"wait", "late", "done"} \cup Busy
          /\ accepted \in 0..3 /\ fails \in 0..MaxFail /\ late \in 0..MaxLate

ToldOnce == accepted <= 1
DoneTold == pc = "done" => accepted = 1 /\ ~inList
OthersKept == other => otherIn
====
