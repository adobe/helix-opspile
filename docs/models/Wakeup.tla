---- MODULE Wakeup ----
(* A wake-up the agent set itself, from its schedule to the agent being told.
   src/agent/wakeups.js, `orLater` in src/agent/later.js. docs/STATE-MACHINES.md, "Agent
   wake-up"; `npm run models` checks it.

   One wake-up in the list (`wakeups` in the agent's storage), set with `wakeup_after_idle` at
   mark 1, its schedule armed (callback 1, payload mark 1). Without a rearm it is one set with
   `wakeup_after` as well. The agent's object is a Durable Object: a storage call lets no other
   event in, so storage calls that follow one another with no other await are one action; what
   lets other events in is D1 (`agent.target`, `agentEnabled`) and the harness. Each action of a
   callback c, `tellDue`:
     Fire      the schedule runs wakeupDue (again, after a restart)
     Read      listOf: the list has it, with the payload's mark, or not (then skip); without
               SaveLast, the list without it is saved here, as it was, before the agent is told
     Target    agent.target, agentEnabled, and `awake` in the quiet experiment (src/quiet.js):
               D1 reads (the agent stays on, and its channel awake, here)
     Submit    harness.submit(operationId wakeup:<id>); a known id is dropped (Dedup). With
               PerMark (what #810 asked for), the id is wakeup:<id>:<mark>
     Drop      with SaveLast: save the list without it; with Reread, the list as it is then
               (listOf again), else the one Read had. With PerMark, only while its mark is the
               payload's: one rearmed meanwhile stays listed
     Fail      a step threw: storage, D1 or the harness, the submit maybe having taken effect.
               `orLater` arms it again a minute or more later (Late), up to MaxLate times
               running; past that the schedule runs it again at once (its quick attempts) or,
               all of them failing (an overload that outlasts them), drops it
   Elsewhere:
     Set       setWakeup stores another wake-up (listOf, then save of the list with it)
     Rearm     a message delivered meanwhile (also while callback 1 is half way, its submit
               included): armIdle's rearmIdle cancels the schedule stored with the wake-up, arms
               callback 2 with mark 2, and saves the wake-up with mark 2 (storage only: one
               action). The schedule `orLater` armed is not the stored one, and is not cancelled;
               a callback running from the cancelled one is not run again after a restart
     Restart   the object restarts between two steps: a callback half way runs again (Fire)
   A reminder a person set (`setReminder`, with `sidebar` in the list) is told differently once
   Target is past, as their sidebar message: [Reminder.tla](Reminder.tla).
   Timing: none is modelled. Left out: an agent turned off since, or resting in a quiet channel (both dropped
   unsaid), the other
   wake-up's own schedule, more than one rearm, and an overload that outlasts every time
   `orLater` arms a callback again (an hour).

   Promises: the agent is told of the wake-up at most once (it promises one wake: a message that
   rearmed it reaches the agent by delivery); once no callback is left to run, it was told and
   the wake-up left the list; another set meanwhile stays in it.

   Code (compared with this model; `npm run models -- --stamp Wakeup` after comparing):
     src/agent/wakeups.js listOf c3e14dfe
     src/agent/wakeups.js save 512e9c58
     src/agent/wakeups.js setWakeup 0a389735
     src/agent/wakeups.js rearmIdle a69cb9a2
     src/agent/wakeups.js tellDue f91dbcca
     src/agent/wakeups.js wakeupDue 8ff5bd2b
     src/agent/later.js orLater 2b01ab80
*)
EXTENDS Naturals

CONSTANTS MaxFail,     \* steps that throw, in all
          MaxRestart,  \* restarts of the agent's object
          MaxLate,     \* times `orLater` arms a callback again (LATE_TRIES, 6 in code)
          MaxRearm,    \* messages that rearm it (0 or 1)
          SaveLast,    \* it leaves the list after the agent was told (before, as it was)
          Reread,      \* Drop saves the list as it is then, not as Read had it
          Dedup,       \* the harness drops a known operationId
          PerMark      \* #810's proposal: keep a rearmed one, an operation id per mark

CB == {1, 2}
Busy == {"read", "target", "submit", "drop"}
Idle == {"none", "done", "cancelled"}

VARIABLES inList, emark, other, otherIn, view, pc, late, cut, known, accepted,
          fails, restarts, rearms
vars == <<inList, emark, other, otherIn, view, pc, late, cut, known, accepted,
          fails, restarts, rearms>>

Init == /\ inList = TRUE /\ emark = 1 /\ other = FALSE /\ otherIn = FALSE
        /\ view = [c \in CB |-> FALSE]
        /\ pc = [c \in CB |-> IF c = 1 THEN "wait" ELSE "none"]
        /\ late = [c \in CB |-> 0] /\ cut = [c \in CB |-> FALSE]
        /\ known = [c \in CB |-> FALSE] /\ accepted = 0
        /\ fails = 0 /\ restarts = 0 /\ rearms = 0

Fire(c) == /\ pc[c] \in {"wait", "late"} /\ pc' = [pc EXCEPT ![c] = "read"]
           /\ UNCHANGED <<inList, emark, other, otherIn, view, late, cut, known, accepted,
                          fails, restarts, rearms>>

\* listOf, and without SaveLast the save of the list without it, with nothing between.
Read(c) == /\ pc[c] = "read"
           /\ IF ~inList \/ emark # c
                THEN pc' = [pc EXCEPT ![c] = "done"] /\ UNCHANGED <<inList, view>>
                ELSE /\ view' = [view EXCEPT ![c] = otherIn]
                     /\ pc' = [pc EXCEPT ![c] = "target"]
                     /\ IF SaveLast THEN UNCHANGED inList ELSE inList' = FALSE
           /\ UNCHANGED <<emark, other, otherIn, late, cut, known, accepted, fails, restarts,
                          rearms>>

Target(c) == /\ pc[c] = "target" /\ pc' = [pc EXCEPT ![c] = "submit"]
             /\ UNCHANGED <<inList, emark, other, otherIn, view, late, cut, known, accepted,
                            fails, restarts, rearms>>

\* The operation id: wakeup:<id>, or with PerMark wakeup:<id>:<mark> (one per callback here).
Id(c) == IF PerMark THEN c ELSE 1
Accept(c) == /\ accepted' = IF Dedup /\ known[Id(c)] THEN accepted ELSE accepted + 1
             /\ known' = [known EXCEPT ![Id(c)] = TRUE]

Submit(c) == /\ pc[c] = "submit"
             /\ Accept(c)
             /\ pc' = [pc EXCEPT ![c] = IF SaveLast THEN "drop" ELSE "done"]
             /\ UNCHANGED <<inList, emark, other, otherIn, view, late, cut, fails, restarts,
                            rearms>>

Drop(c) == /\ pc[c] = "drop"
           /\ inList' = (inList /\ PerMark /\ emark # c)
           /\ otherIn' = IF Reread THEN otherIn ELSE view[c]
           /\ pc' = [pc EXCEPT ![c] = "done"]
           /\ UNCHANGED <<emark, other, view, late, cut, known, accepted, fails, restarts,
                          rearms>>

Fail(c) == /\ pc[c] \in Busy /\ fails < MaxFail /\ fails' = fails + 1
           /\ \/ UNCHANGED <<known, accepted>>
              \/ pc[c] = "submit" /\ Accept(c)
           /\ IF late[c] < MaxLate
                THEN /\ pc' = [pc EXCEPT ![c] = "late"]
                     /\ late' = [late EXCEPT ![c] = @ + 1]
                ELSE /\ pc' \in {[pc EXCEPT ![c] = "read"], [pc EXCEPT ![c] = "done"]}
                     /\ UNCHANGED late
           /\ UNCHANGED <<inList, emark, other, otherIn, view, cut, restarts, rearms>>

\* setWakeup: listOf, then the list with the new one saved, with nothing between.
Set == /\ ~other /\ other' = TRUE /\ otherIn' = TRUE
       /\ UNCHANGED <<inList, emark, view, pc, late, cut, known, accepted, fails, restarts,
                      rearms>>

\* rearmIdle from a message's delivery: cancelSchedule(w.schedule), schedule, save.
Rearm == /\ rearms < MaxRearm /\ rearms' = rearms + 1
         /\ inList /\ emark = 1 /\ emark' = 2
         /\ pc' = [pc EXCEPT ![1] = IF @ = "wait" THEN "cancelled" ELSE @, ![2] = "wait"]
         /\ cut' = [cut EXCEPT ![1] = pc[1] \in Busy /\ late[1] = 0]
         /\ UNCHANGED <<inList, other, otherIn, view, late, known, accepted, fails, restarts>>

Restart == /\ restarts < MaxRestart /\ restarts' = restarts + 1
           /\ pc' = [c \in CB |-> IF pc[c] \in Busy
                                    THEN IF cut[c] THEN "done" ELSE "wait"
                                    ELSE pc[c]]
           /\ UNCHANGED <<inList, emark, other, otherIn, view, late, cut, known, accepted,
                          fails, rearms>>

Next == \/ Set \/ Rearm \/ Restart
        \/ \E c \in CB : Fire(c) \/ Read(c) \/ Target(c) \/ Submit(c) \/ Drop(c) \/ Fail(c)

Spec == Init /\ [][Next]_vars

TypeOK == /\ \A c \in CB : pc[c] \in {"wait", "late"} \cup Busy \cup Idle
          /\ accepted \in 0..3 /\ fails \in 0..MaxFail
          /\ \A c \in CB : late[c] \in 0..MaxLate

Quiet == \A c \in CB : pc[c] \in Idle

ToldOnce == accepted <= 1
DoneTold == Quiet => accepted >= 1 /\ ~inList
OthersKept == other => otherIn
====
