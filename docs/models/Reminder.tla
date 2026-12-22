---- MODULE Reminder ----
(* A reminder a person set in a thread ("remind me if nobody posts for 2d"), from its schedule to
   the thread's agent answering them in the sidebar. src/agent/wakeups.js `setReminder`,
   `tellReminder`, `cancelReminder`; `orLater` in src/agent/later.js. docs/STATE-MACHINES.md,
   "Agent wake-up"; `npm run models` checks it.

   It is a wake-up of the agent's list (Wakeup.tla has its schedule, its rearm from a later post
   and the other wake-ups beside it) that, once due, is a sidebar message of the person's instead
   of the agent's own note. One reminder in the list, its schedule armed. The agent's object is a
   Durable Object: storage calls that follow one another with no other await are one action; what
   lets other events in is D1 and the harness. Each action of the callback, `tellDue` then
   `tellReminder`:
     Fire      the schedule runs wakeupDue (again, after a restart or an `orLater` re-arm)
     Read      listOf: the reminder is in the list, or not (cancelled: then skip)
     Target    agent.target and agentEnabled: D1 reads
     Check     SELECT FROM sidebar_messages WHERE id = <the reminder's `sidebar`>: whether an
               earlier run wrote the message (CheckFirst; without it the insert is blind)
               Not written, it asks whether the person may still use the sidebar (personById,
               entryOf, maySee: D1 reads, part of this step); one that fails throws (Fail)
     Write     addSidebarMessage: INSERT of the person's message under the id kept from when the
               reminder was set. The id is its primary key: an insert of one that is there throws
     Submit    talk, harness.submit(operationId sidebar:<id>); a known id is dropped (Dedup)
     Drop      save the list as it is then, without the reminder
     Fail      a step threw: storage, D1 or the harness, the write or the submit maybe having taken
               effect. `orLater` arms it again a minute or more later (Late), up to MaxLate times
               running; past that the schedule runs it again at once, or drops it (Exhausted)
   Elsewhere:
     Cancel    cancelReminder (listOf, cancelSchedule, save of the list as it is then without it;
               one action here). The schedule `orLater` armed is not the one cancelled: it runs and
               finds the list without the reminder
     Restart   the object restarts between two steps: a callback half way runs again (Fire)
   Timing: none is modelled. Left out: a post that moves the reminder's mark (Wakeup.tla), the
   agent turned off since, or a person who may not use the sidebar any more (both dropped unsaid,
   before anything is written), the agent's answer (the sidebar's, once per message:
   docs/STATE-MACHINES.md, "Sidebar"), the room's notification (best effort), and an overload that
   outlasts every time `orLater` arms a callback again (an hour).

   Promises: the agent is told of the reminder at most once; it is told only of a message the
   sidebar has (its answer is kept only for one that is there); once no callback is left to run,
   the reminder was cancelled, or the agent was told and it left the list. A cancel after the
   callback has read the list does not stop that delivery: it was told, and the person has it.

   Code (compared with this model; `npm run models -- --stamp Reminder` after comparing):
     src/agent/wakeups.js listOf c3e14dfe
     src/agent/wakeups.js setReminder 28ea91b1
     src/agent/wakeups.js cancelReminder 6f2bce35
     src/agent/wakeups.js tellReminder de724d3e
     src/agent/wakeups.js tellDue f91dbcca
     src/agent/wakeups.js wakeupDue 8ff5bd2b
     src/sidebar.js addSidebarMessage 7f591f28
     src/agent/later.js orLater 2b01ab80
*)
EXTENDS Naturals

CONSTANTS MaxFail,     \* steps that throw, in all
          MaxRestart,  \* restarts of the agent's object
          MaxLate,     \* times `orLater` arms a callback again (LATE_TRIES, 6 in code)
          CheckFirst,  \* a run looks for the message before it writes it
          WriteFirst,  \* the message is written before the agent is told
          Dedup        \* the harness drops a known operationId

Busy == {"read", "target", "check", "write", "submit", "drop"}
Idle == {"none", "done"}

VARIABLES inList, cancelled, msgs, pc, late, known, accepted, fails, restarts
vars == <<inList, cancelled, msgs, pc, late, known, accepted, fails, restarts>>

Init == /\ inList = TRUE /\ cancelled = FALSE /\ msgs = 0
        /\ pc = "wait" /\ late = 0 /\ known = FALSE /\ accepted = 0
        /\ fails = 0 /\ restarts = 0

\* The steps after Target, in the order the code takes them.
AfterCheck == IF WriteFirst THEN "write" ELSE "submit"
AfterSubmit == IF WriteFirst THEN "drop" ELSE "write"
AfterWrite == IF WriteFirst THEN "submit" ELSE "drop"

Fire == /\ pc \in {"wait", "late"} /\ pc' = "read"
        /\ UNCHANGED <<inList, cancelled, msgs, late, known, accepted, fails, restarts>>

Read == /\ pc = "read"
        /\ pc' = IF inList THEN "target" ELSE "done"
        /\ UNCHANGED <<inList, cancelled, msgs, late, known, accepted, fails, restarts>>

Target == /\ pc = "target"
          /\ pc' = IF CheckFirst THEN "check" ELSE AfterCheck
          /\ UNCHANGED <<inList, cancelled, msgs, late, known, accepted, fails, restarts>>

\* A run that finds the message written goes on without writing it.
Check == /\ pc = "check"
         /\ pc' = IF msgs = 1 /\ WriteFirst THEN "submit" ELSE AfterCheck
         /\ UNCHANGED <<inList, cancelled, msgs, late, known, accepted, fails, restarts>>

\* The next attempt after a throw: `orLater` arms it again; past MaxLate it is run at once (its
\* quick attempts) or dropped, when every one of them fails.
Throw == IF late < MaxLate
           THEN /\ pc' = "late" /\ late' = late + 1
           ELSE /\ pc' \in {"read", "done"} /\ UNCHANGED late

Write == /\ pc = "write"
         /\ IF msgs = 1
              THEN \* The id is there: the INSERT throws, whatever failed before.
                   /\ Throw /\ UNCHANGED <<msgs, known, accepted>>
              ELSE /\ msgs' = 1 /\ pc' = AfterWrite /\ UNCHANGED <<late, known, accepted>>
         /\ UNCHANGED <<inList, cancelled, fails, restarts>>

Accept == /\ accepted' = IF Dedup /\ known THEN accepted ELSE accepted + 1
          /\ known' = TRUE

Submit == /\ pc = "submit"
          /\ Accept /\ pc' = AfterSubmit
          /\ UNCHANGED <<inList, cancelled, msgs, late, fails, restarts>>

\* talk and the write are before the drop in the code; the list is saved as it is then.
Drop == /\ pc = "drop"
        /\ inList' = FALSE /\ pc' = "done"
        /\ UNCHANGED <<cancelled, msgs, late, known, accepted, fails, restarts>>

Fail == /\ pc \in Busy /\ fails < MaxFail /\ fails' = fails + 1
        /\ \/ UNCHANGED <<msgs, known, accepted>>
           \/ pc = "write" /\ msgs = 0 /\ msgs' = 1 /\ UNCHANGED <<known, accepted>>
           \/ pc = "submit" /\ Accept /\ UNCHANGED msgs
        /\ Throw
        /\ UNCHANGED <<inList, cancelled, restarts>>

Cancel == /\ inList /\ ~cancelled /\ cancelled' = TRUE /\ inList' = FALSE
          /\ UNCHANGED <<msgs, pc, late, known, accepted, fails, restarts>>

Restart == /\ restarts < MaxRestart /\ restarts' = restarts + 1
           /\ pc' = IF pc \in Busy THEN "wait" ELSE pc
           /\ UNCHANGED <<inList, cancelled, msgs, late, known, accepted, fails>>

Next == Fire \/ Read \/ Target \/ Check \/ Write \/ Submit \/ Drop \/ Fail \/ Cancel \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK == /\ pc \in {"wait", "late"} \cup Busy \cup Idle
          /\ msgs \in 0..1 /\ accepted \in 0..3 /\ fails \in 0..MaxFail
          /\ late \in 0..MaxLate

Quiet == pc \in Idle

ToldOnce == accepted <= 1
ToldOfAMessage == accepted >= 1 => msgs = 1
DoneTold == Quiet => cancelled \/ (accepted >= 1 /\ ~inList)
====
