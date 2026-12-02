---- MODULE CommandRequest ----
(* A command or script a person runs for the agent (`bash_requests`), until the agent is told.
   src/bashrequests.js, src/agent/bashrequest.js, src/agent/scriptrequest.js, `decideBash` in
   src/agent/stub.js. docs/STATE-MACHINES.md, "Command request"; `npm run models` checks it. A
   script (`kind: 'codemode'`) has the same steps: `runScript` runs it inside the person's call
   rather than after it, which changes no step here.

   One request, pending, its deadline schedule armed (requestBash arms it before the insert).
   Each action is one D1 statement, one call or one step of the agent's object between awaits:
     RunClick   runBash: requestOf reads it pending; the watchdog is armed (WatchdogFirst);
                claimRequest takes its `now`                                (pastAt)
     Claim      UPDATE SET status = 'running' WHERE status = 'pending' AND deadline > now
     Start      bashRuns.set (without WatchdogFirst, the watchdog is armed here instead)
     Exec       execute: the command runs                                   (runs)
     Settle     settleRequest: UPDATE … WHERE status = 'running'; else the watchdog did it
     DenyClick  denyBash: requestOf reads it pending; denyRequest takes its `now`
     Deny       UPDATE SET status = 'denied' WHERE status = 'pending' AND deadline > now
     Submit     tell: harness.submit(operationId bash:<id>); a known id is dropped (Dedup)
     Mark       markTold: UPDATE SET told_at                                (told)
     Dl*        bashDeadline at the deadline: requestOf; expireRequest (UPDATE … WHERE status =
                'pending' AND deadline <= now); with Reread, requestOf again when that changed
                nothing; then skip (told), ask again later (running: Retell), or tell (lost)
     Wd*        bashWatchdog, a run's timeout and 30 s after runBash armed it: requestOf;
                asked again while bashRuns has the run (WTries); settleRequest 'failed'; tell
     Restart    the agent's object restarts between two steps: the clicks and the run in it
                die, bashRuns is empty, the schedules stay, and one that was running fires again
   Failures (at most MaxFail in all): a statement fails, or takes effect and then throws; a
   click then answers an error, a run ends (`work` catches it), a schedule callback runs again;
   a tell fails (`telling` catches it). The clock (Tick) passes the deadline at any point, so a
   click can be at the deadline. Timing: a watchdog fires only when no click or run is half way
   (it fires 30 s after a run's timeout, a run is stopped at its timeout, the rest takes
   milliseconds), and a deadline asked again (Retell) only once the watchdogs are done too (it
   waits timeout + 330 s, the watchdog's last try). Left out: the insert (and a deadline that
   finds no request), the announce to the inbox (`notifyRoom`), an agent that was turned off
   (`tell` skips), a schedule callback whose attempts all fail (an overload that outlasts them:
   the deadline is then never told, and a watchdog's run stays `running`), and what the outcome
   says beyond its status.

   Promises: a command runs at most once, and never once the request was denied or expired; of
   two clicks, or a click at the deadline, one wins; the agent is told of the request at most
   once, and what it is told is how it ended; once nothing is left to run, it ended and the agent
   was told.

   Code (compared with this model; `npm run models -- --stamp CommandRequest` after comparing):
     src/bashrequests.js shape 02688424
     src/bashrequests.js requestOf 688eaab2
     src/bashrequests.js claimRequest c93526c4
     src/bashrequests.js denyRequest d53d3efe
     src/bashrequests.js expireRequest c8411afb
     src/bashrequests.js settleRequest c0e95a80
     src/bashrequests.js markTold 0ae714a6
     src/agent/bashrequest.js requestBash 64632d2a
     src/agent/bashrequest.js tell 3fcb1709
     src/agent/bashrequest.js telling e2e2a33a
     src/agent/bashrequest.js work fdeef17d
     src/agent/bashrequest.js runBash 7a76f512
     src/agent/bashrequest.js scriptWork 97e9c521
     src/agent/bashrequest.js runScript 8714f908
     src/agent/bashrequest.js denyBash fcb14402
     src/agent/bashrequest.js again 9adb7aef
     src/agent/bashrequest.js bashDeadline 438c1ed6
     src/agent/bashrequest.js bashWatchdog 65a2840f
     src/agent/scriptrequest.js requestScript fa46c96a
     src/agent/stub.js decideBash 9fcde325
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Clicks,        \* people who click Run or Deny
          MaxFail,       \* statements and tells that fail, in all
          MaxRestart,    \* restarts of the agent's object
          WTries,        \* times the watchdog is asked again while the run is there (10 in code)
          MaxRetell,     \* times the deadline is asked again (DEADLINE_TRIES, 5 in code)
          Timing,        \* see above
          Guarded,       \* the claim is WHERE status = 'pending'
          Dedup,         \* the harness drops a known operationId
          WatchdogFirst, \* runBash arms the watchdog before it claims
          Reread,        \* bashDeadline reads the request again when its expire changed nothing
          Retell         \* bashDeadline asks again for one running, or one it could not tell

Ended == {"done", "failed", "denied", "expired"}
InFlight == {"claim", "start", "exec", "settle", "tell", "mark", "deny"}
DlBusy == {"read", "expire", "reread", "tell", "mark"}
WdBusy == {"read", "settle", "tell", "mark"}

VARIABLES status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
          kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wpc, wtries
vars == <<status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
          kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wpc, wtries>>

Shown(s) == IF s = "pending" /\ past THEN "expired" ELSE s
CanFail == fails < MaxFail
Fail == fails' = fails + 1

\* harness.submit with operationId bash:<id>: a known one is dropped (Dedup).
Accept(say) == IF Dedup /\ accepted > 0
                 THEN UNCHANGED <<accepted, what>>
                 ELSE /\ accepted' = accepted + 1
                      /\ what' = IF accepted = 0 THEN say ELSE what

Init == /\ status = "pending" /\ told = FALSE /\ past = FALSE
        /\ runs = 0 /\ accepted = 0 /\ what = "none" /\ decisions = 0 /\ closed = FALSE
        /\ fails = 0 /\ restarts = 0
        /\ kind = [c \in Clicks |-> "none"] /\ cpc = [c \in Clicks |-> "idle"]
        /\ pastAt = [c \in Clicks |-> FALSE] /\ inRuns = FALSE
        /\ dpc = "wait" /\ dread = [s |-> "pending", t |-> FALSE] /\ dsay = "none"
        /\ retells = 0
        /\ wpc = [c \in Clicks |-> "none"] /\ wtries = [c \in Clicks |-> 0]

Tick == /\ ~past /\ past' = TRUE
        /\ UNCHANGED <<status, told, runs, accepted, what, decisions, closed, fails, restarts,
                       kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wpc, wtries>>

----
\* A person's Run: runBash reads the request (pending), arms the watchdog, and claims it.
RunClick(c) ==
  /\ cpc[c] = "idle" /\ Shown(status) = "pending"
  /\ kind' = [kind EXCEPT ![c] = "run"]
  /\ pastAt' = [pastAt EXCEPT ![c] = past]
  /\ wpc' = IF WatchdogFirst THEN [wpc EXCEPT ![c] = "armed"] ELSE wpc
  /\ cpc' = [cpc EXCEPT ![c] = "claim"]
  /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
                 inRuns, dpc, dread, dsay, retells, wtries>>

\* claimRequest: UPDATE … SET status = 'running' WHERE status = 'pending' AND deadline > at.
Claim(c) ==
  /\ cpc[c] = "claim"
  /\ LET ok == (Guarded => status = "pending") /\ ~pastAt[c] IN
       /\ status' = IF ok THEN "running" ELSE status
       /\ decisions' = IF ok THEN decisions + 1 ELSE decisions
       /\ cpc' = [cpc EXCEPT ![c] = IF ok THEN "start" ELSE "done"]
  /\ UNCHANGED <<told, past, runs, accepted, what, closed, fails, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries>>

\* The claim failed (D1), or took effect and then threw: runBash answers an error.
ClaimFail(c) ==
  /\ cpc[c] = "claim" /\ CanFail /\ Fail
  /\ \/ UNCHANGED <<status, decisions>>
     \/ /\ (Guarded => status = "pending") /\ ~pastAt[c]
        /\ status' = "running" /\ decisions' = decisions + 1
  /\ cpc' = [cpc EXCEPT ![c] = "done"]
  /\ UNCHANGED <<told, past, runs, accepted, what, closed, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries>>

\* bashRuns.set: the run is this object's (and the watchdog armed here, without WatchdogFirst).
Start(c) ==
  /\ cpc[c] = "start"
  /\ inRuns' = TRUE
  /\ wpc' = IF WatchdogFirst THEN wpc ELSE [wpc EXCEPT ![c] = "armed"]
  /\ cpc' = [cpc EXCEPT ![c] = "exec"]
  /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
                 kind, pastAt, dpc, dread, dsay, retells, wtries>>

\* execute: the command runs on the computer.
Exec(c) ==
  /\ cpc[c] = "exec"
  /\ runs' = runs + 1
  /\ cpc' = [cpc EXCEPT ![c] = "settle"]
  /\ UNCHANGED <<status, told, past, accepted, what, decisions, closed, fails, restarts,
                 kind, pastAt, inRuns, dpc, dread, dsay, retells, wpc, wtries>>

\* A click's end: `finally` of work, which forgets the run (bashRuns.delete).
Done(c) == /\ cpc' = [cpc EXCEPT ![c] = "done"]
           /\ inRuns' = IF kind[c] = "run" THEN FALSE ELSE inRuns

\* settleRequest: UPDATE … WHERE status = 'running'; not changed: the watchdog did it.
Settle(c) ==
  /\ cpc[c] = "settle"
  /\ IF status = "running"
       THEN /\ status' = "done" /\ cpc' = [cpc EXCEPT ![c] = "tell"] /\ UNCHANGED inRuns
       ELSE /\ Done(c) /\ UNCHANGED status
  /\ UNCHANGED <<told, past, runs, accepted, what, decisions, closed, fails, restarts,
                 kind, pastAt, dpc, dread, dsay, retells, wpc, wtries>>

SettleFail(c) ==
  /\ cpc[c] = "settle" /\ CanFail /\ Fail
  /\ \/ UNCHANGED status
     \/ status = "running" /\ status' = "done"
  /\ Done(c)
  /\ UNCHANGED <<told, past, runs, accepted, what, decisions, closed, restarts,
                 kind, pastAt, dpc, dread, dsay, retells, wpc, wtries>>

\* A person's Deny: denyBash reads the request (pending), and denies it.
DenyClick(c) ==
  /\ cpc[c] = "idle" /\ Shown(status) = "pending"
  /\ kind' = [kind EXCEPT ![c] = "deny"]
  /\ pastAt' = [pastAt EXCEPT ![c] = past]
  /\ cpc' = [cpc EXCEPT ![c] = "deny"]
  /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries>>

\* denyRequest: UPDATE … SET status = 'denied' WHERE status = 'pending' AND deadline > at.
Deny(c) ==
  /\ cpc[c] = "deny"
  /\ LET ok == status = "pending" /\ ~pastAt[c] IN
       /\ status' = IF ok THEN "denied" ELSE status
       /\ closed' = (closed \/ ok)
       /\ decisions' = IF ok THEN decisions + 1 ELSE decisions
       /\ cpc' = [cpc EXCEPT ![c] = IF ok THEN "tell" ELSE "done"]
  /\ UNCHANGED <<told, past, runs, accepted, what, fails, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries>>

DenyFail(c) ==
  /\ cpc[c] = "deny" /\ CanFail /\ Fail
  /\ \/ UNCHANGED <<status, closed, decisions>>
     \/ /\ status = "pending" /\ ~pastAt[c]
        /\ status' = "denied" /\ closed' = TRUE /\ decisions' = decisions + 1
  /\ cpc' = [cpc EXCEPT ![c] = "done"]
  /\ UNCHANGED <<told, past, runs, accepted, what, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries>>

\* tell: harness.submit (bash:<id>), then markTold. `telling` catches what fails.
Say(c) == IF kind[c] = "run" THEN "done" ELSE "denied"

Submit(c) ==
  /\ cpc[c] = "tell"
  /\ Accept(Say(c))
  /\ cpc' = [cpc EXCEPT ![c] = "mark"]
  /\ UNCHANGED <<status, told, past, runs, decisions, closed, fails, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries>>

Mark(c) ==
  /\ cpc[c] = "mark"
  /\ told' = TRUE /\ Done(c)
  /\ UNCHANGED <<status, past, runs, accepted, what, decisions, closed, fails, restarts,
                 kind, pastAt, dpc, dread, dsay, retells, wpc, wtries>>

TellFail(c) ==
  /\ cpc[c] \in {"tell", "mark"} /\ CanFail /\ Fail
  /\ Done(c)
  /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, restarts,
                 kind, pastAt, dpc, dread, dsay, retells, wpc, wtries>>

----
\* bashDeadline, the schedule armed before the request was stored. Throwing, it runs again.
DlFire == /\ dpc = "wait" /\ past /\ dpc' = "read"
          /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                         restarts, kind, cpc, pastAt, inRuns, dread, dsay, retells, wpc, wtries>>

\* Armed again: it fires once a run and its watchdog have had their time.
DlRefire == /\ dpc = "rearm"
            /\ Timing => /\ \A k \in Clicks : cpc[k] \notin InFlight
                         /\ \A k \in Clicks : wpc[k] \in {"none", "done"}
            /\ dpc' = "read"
            /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                           restarts, kind, cpc, pastAt, inRuns, dread, dsay, retells, wpc, wtries>>

DlRead == /\ dpc = "read"
          /\ dread' = [s |-> status, t |-> told] /\ dpc' = "expire"
          /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                         restarts, kind, cpc, pastAt, inRuns, dsay, retells, wpc, wtries>>

\* What bashDeadline does with the request `r` it read when its expire changed nothing.
Again == IF Retell /\ retells < MaxRetell
           THEN dpc' = "rearm" /\ retells' = retells + 1
           ELSE dpc' = "done" /\ UNCHANGED retells

DlAfter(r) == IF r.t \/ (r.s = "running" /\ ~Retell)
                THEN /\ dpc' = "done" /\ UNCHANGED <<dsay, retells>>
                ELSE IF r.s = "running"
                  THEN Again /\ UNCHANGED dsay
                  ELSE /\ dsay' = r.s /\ dpc' = "tell" /\ UNCHANGED retells

\* expireRequest: UPDATE … SET status = 'expired' WHERE status = 'pending' AND deadline <= now.
DlExpire == /\ dpc = "expire"
            /\ IF status = "pending"
                 THEN /\ status' = "expired" /\ closed' = TRUE /\ decisions' = decisions + 1
                      /\ dsay' = "expired" /\ dpc' = "tell"
                      /\ UNCHANGED retells
                 ELSE /\ UNCHANGED <<status, closed, decisions>>
                      /\ IF Reread THEN dpc' = "reread" /\ UNCHANGED <<dsay, retells>>
                                    ELSE DlAfter(dread)
            /\ UNCHANGED <<told, past, runs, accepted, what, fails, restarts, kind, cpc,
                           pastAt, inRuns, dread, wpc, wtries>>

DlReread == /\ dpc = "reread"
            /\ DlAfter([s |-> status, t |-> told])
            /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                           restarts, kind, cpc, pastAt, inRuns, dread, wpc, wtries>>

\* The expire failed, or took effect and then threw: the schedule runs the callback again.
DlExpireFail == /\ dpc = "expire" /\ CanFail /\ Fail
                /\ \/ UNCHANGED <<status, closed, decisions>>
                   \/ /\ status = "pending"
                      /\ status' = "expired" /\ closed' = TRUE /\ decisions' = decisions + 1
                /\ dpc' = "read"
                /\ UNCHANGED <<told, past, runs, accepted, what, restarts, kind, cpc, pastAt,
                               inRuns, dread, dsay, retells, wpc, wtries>>

DlSubmit == /\ dpc = "tell"
            /\ Accept(dsay) /\ dpc' = "mark"
            /\ UNCHANGED <<status, told, past, runs, decisions, closed, fails, restarts, kind,
                           cpc, pastAt, inRuns, dread, dsay, retells, wpc, wtries>>

DlMark == /\ dpc = "mark"
          /\ told' = TRUE /\ dpc' = "done"
          /\ UNCHANGED <<status, past, runs, accepted, what, decisions, closed, fails, restarts,
                         kind, cpc, pastAt, inRuns, dread, dsay, retells, wpc, wtries>>

DlTellFail == /\ dpc \in {"tell", "mark"} /\ CanFail /\ Fail
              /\ IF Retell THEN Again ELSE dpc' = "done" /\ UNCHANGED retells
              /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed,
                             restarts, kind, cpc, pastAt, inRuns, dread, dsay, wpc, wtries>>

----
\* bashWatchdog, a run's timeout and 30 s after runBash armed it. With Timing, no click is
\* half way then: a run that is alive has ended by its timeout.
WdFire(c) == /\ wpc[c] = "armed"
             /\ Timing => \A k \in Clicks : cpc[k] \notin InFlight
             /\ wpc' = [wpc EXCEPT ![c] = "read"]
             /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                            restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wtries>>

WdRead(c) == /\ wpc[c] = "read"
             /\ IF status # "running"
                  THEN wpc' = [wpc EXCEPT ![c] = "done"] /\ UNCHANGED wtries
                  ELSE IF inRuns /\ wtries[c] < WTries
                    THEN /\ wpc' = [wpc EXCEPT ![c] = "armed"]
                         /\ wtries' = [wtries EXCEPT ![c] = @ + 1]
                    ELSE wpc' = [wpc EXCEPT ![c] = "settle"] /\ UNCHANGED wtries
             /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                            restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells>>

WdSettle(c) == /\ wpc[c] = "settle"
               /\ IF status = "running"
                    THEN status' = "failed" /\ wpc' = [wpc EXCEPT ![c] = "tell"]
                    ELSE UNCHANGED status /\ wpc' = [wpc EXCEPT ![c] = "done"]
               /\ UNCHANGED <<told, past, runs, accepted, what, decisions, closed, fails,
                              restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wtries>>

WdSettleFail(c) == /\ wpc[c] = "settle" /\ CanFail /\ Fail
                   /\ \/ UNCHANGED status
                      \/ status = "running" /\ status' = "failed"
                   /\ wpc' = [wpc EXCEPT ![c] = "read"]
                   /\ UNCHANGED <<told, past, runs, accepted, what, decisions, closed,
                                  restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells,
                                  wtries>>

WdSubmit(c) == /\ wpc[c] = "tell"
               /\ Accept("failed") /\ wpc' = [wpc EXCEPT ![c] = "mark"]
               /\ UNCHANGED <<status, told, past, runs, decisions, closed, fails, restarts, kind,
                              cpc, pastAt, inRuns, dpc, dread, dsay, retells, wtries>>

WdMark(c) == /\ wpc[c] = "mark"
             /\ told' = TRUE /\ wpc' = [wpc EXCEPT ![c] = "done"]
             /\ UNCHANGED <<status, past, runs, accepted, what, decisions, closed, fails,
                            restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wtries>>

WdTellFail(c) == /\ wpc[c] \in {"tell", "mark"} /\ CanFail /\ Fail
                 /\ wpc' = [wpc EXCEPT ![c] = "done"]
                 /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed,
                                restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells,
                                wtries>>

----
\* The agent's object restarts between two steps: what ran in it is gone (bashRuns, the
\* values), its schedules are not, and one that was running fires again.
Restart == /\ restarts < MaxRestart /\ restarts' = restarts + 1
           /\ cpc' = [c \in Clicks |-> IF cpc[c] \in InFlight THEN "dead" ELSE cpc[c]]
           /\ inRuns' = FALSE
           /\ dpc' = IF dpc \in DlBusy THEN "wait" ELSE dpc
           /\ wpc' = [c \in Clicks |-> IF wpc[c] \in WdBusy THEN "armed" ELSE wpc[c]]
           /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                          kind, pastAt, dread, dsay, retells, wtries>>

Next == \/ Tick \/ Restart
        \/ DlFire \/ DlRefire \/ DlRead \/ DlExpire \/ DlReread \/ DlExpireFail
        \/ DlSubmit \/ DlMark \/ DlTellFail
        \/ \E c \in Clicks :
             \/ RunClick(c) \/ Claim(c) \/ ClaimFail(c) \/ Start(c) \/ Exec(c)
             \/ Settle(c) \/ SettleFail(c)
             \/ DenyClick(c) \/ Deny(c) \/ DenyFail(c)
             \/ Submit(c) \/ Mark(c) \/ TellFail(c)
             \/ WdFire(c) \/ WdRead(c) \/ WdSettle(c) \/ WdSettleFail(c)
             \/ WdSubmit(c) \/ WdMark(c) \/ WdTellFail(c)

Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in {"pending", "running"} \cup Ended
          /\ runs \in 0..2 /\ accepted \in 0..3 /\ fails \in 0..MaxFail

Quiet == /\ past
         /\ \A c \in Clicks : cpc[c] \in {"idle", "done", "dead"}
         /\ \A c \in Clicks : wpc[c] \in {"none", "done"}
         /\ dpc = "done"

RunsAtMostOnce == runs <= 1
NeverAfterClosed == ~(closed /\ runs > 0)
OneWins == decisions <= 1
ToldOnce == accepted <= 1
ToldTruth == accepted > 0 => what = status
EveryEndTold == Quiet => status \in Ended /\ accepted > 0
====
