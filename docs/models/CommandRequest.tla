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
     DlLate     either callback threw: `orLater` armed it again a minute or more later (late),
                up to MaxLate times running; it runs from its start (DlFire, WdFire)
     Restart    the agent's object restarts between two steps: the clicks and the run in it
                die, bashRuns is empty, the schedules stay, and one that was running fires again
   Failures (at most MaxFail in all): a statement fails, or takes effect and then throws; a
   click then answers an error, a run ends (`work` catches it); a schedule callback is armed
   again (`orLater`), or past MaxLate the schedule runs it again at once (its quick attempts) or
   drops it (they all failed: an overload that outlasts them, which lasts minutes at times); a
   tell fails (`telling` catches it). The clock (Tick) passes the deadline at any point, so a
   click can be at the deadline. Timing: a watchdog fires only when no click or run is half way
   (it fires 30 s after a run's timeout, a run is stopped at its timeout, the rest takes
   milliseconds), and a deadline asked again (Retell) only once the watchdogs are done too (it
   waits timeout + 330 s, the watchdog's last try). Left out: the insert (and a deadline that
   finds no request), the announce to the inbox (`notifyRoom`), an agent that was turned off
   (`tell` skips), an overload that outlasts every time `orLater` arms a callback again (an
   hour; the longest seen in production lasted ten minutes), and what the outcome says beyond
   its status.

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
     src/agent/bashrequest.js deadline eb5cd94e
     src/agent/bashrequest.js bashDeadline 568ec6ee
     src/agent/bashrequest.js watchdog ff0f0620
     src/agent/bashrequest.js bashWatchdog ed1f0ae3
     src/agent/later.js orLater 2b01ab80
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
          Retell,        \* bashDeadline asks again for one running, or one it could not tell
          MaxLate        \* times `later` arms a failed callback again (LATE_TRIES, 6 in code)

Ended == {"done", "failed", "denied", "expired"}
InFlight == {"claim", "start", "exec", "settle", "tell", "mark", "deny"}
DlBusy == {"read", "expire", "reread", "tell", "mark"}
WdBusy == {"read", "settle", "tell", "mark"}

VARIABLES status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
          kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate
vars == <<status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
          kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

Shown(s) == IF s = "pending" /\ past THEN "expired" ELSE s
CanFail == fails < MaxFail
Fail == fails' = fails + 1

\* harness.submit with operationId bash:<id>: a known one is dropped (Dedup).
Accept(say) == IF Dedup /\ accepted > 0
                 THEN UNCHANGED <<accepted, what, dlate, wlate>>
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
        /\ dlate = 0 /\ wlate = [c \in Clicks |-> 0]

Tick == /\ ~past /\ past' = TRUE
        /\ UNCHANGED <<status, told, runs, accepted, what, decisions, closed, fails, restarts,
                       kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wpc, wtries,
                       dlate, wlate>>

----
\* A person's Run: runBash reads the request (pending), arms the watchdog, and claims it.
RunClick(c) ==
  /\ cpc[c] = "idle" /\ Shown(status) = "pending"
  /\ kind' = [kind EXCEPT ![c] = "run"]
  /\ pastAt' = [pastAt EXCEPT ![c] = past]
  /\ wpc' = IF WatchdogFirst THEN [wpc EXCEPT ![c] = "armed"] ELSE wpc
  /\ cpc' = [cpc EXCEPT ![c] = "claim"]
  /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
                 inRuns, dpc, dread, dsay, retells, wtries, dlate, wlate>>

\* claimRequest: UPDATE … SET status = 'running' WHERE status = 'pending' AND deadline > at.
Claim(c) ==
  /\ cpc[c] = "claim"
  /\ LET ok == (Guarded => status = "pending") /\ ~pastAt[c] IN
       /\ status' = IF ok THEN "running" ELSE status
       /\ decisions' = IF ok THEN decisions + 1 ELSE decisions
       /\ cpc' = [cpc EXCEPT ![c] = IF ok THEN "start" ELSE "done"]
  /\ UNCHANGED <<told, past, runs, accepted, what, closed, fails, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

\* The claim failed (D1), or took effect and then threw: runBash answers an error.
ClaimFail(c) ==
  /\ cpc[c] = "claim" /\ CanFail /\ Fail
  /\ \/ UNCHANGED <<status, decisions, dlate, wlate>>
     \/ /\ (Guarded => status = "pending") /\ ~pastAt[c]
        /\ status' = "running" /\ decisions' = decisions + 1
  /\ cpc' = [cpc EXCEPT ![c] = "done"]
  /\ UNCHANGED <<told, past, runs, accepted, what, closed, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

\* bashRuns.set: the run is this object's (and the watchdog armed here, without WatchdogFirst).
Start(c) ==
  /\ cpc[c] = "start"
  /\ inRuns' = TRUE
  /\ wpc' = IF WatchdogFirst THEN wpc ELSE [wpc EXCEPT ![c] = "armed"]
  /\ cpc' = [cpc EXCEPT ![c] = "exec"]
  /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
                 kind, pastAt, dpc, dread, dsay, retells, wtries, dlate, wlate>>

\* execute: the command runs on the computer.
Exec(c) ==
  /\ cpc[c] = "exec"
  /\ runs' = runs + 1
  /\ cpc' = [cpc EXCEPT ![c] = "settle"]
  /\ UNCHANGED <<status, told, past, accepted, what, decisions, closed, fails, restarts,
                 kind, pastAt, inRuns, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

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
                 kind, pastAt, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

SettleFail(c) ==
  /\ cpc[c] = "settle" /\ CanFail /\ Fail
  /\ \/ UNCHANGED status
     \/ status = "running" /\ status' = "done"
  /\ Done(c)
  /\ UNCHANGED <<told, past, runs, accepted, what, decisions, closed, restarts,
                 kind, pastAt, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

\* A person's Deny: denyBash reads the request (pending), and denies it.
DenyClick(c) ==
  /\ cpc[c] = "idle" /\ Shown(status) = "pending"
  /\ kind' = [kind EXCEPT ![c] = "deny"]
  /\ pastAt' = [pastAt EXCEPT ![c] = past]
  /\ cpc' = [cpc EXCEPT ![c] = "deny"]
  /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails, restarts,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

\* denyRequest: UPDATE … SET status = 'denied' WHERE status = 'pending' AND deadline > at.
Deny(c) ==
  /\ cpc[c] = "deny"
  /\ LET ok == status = "pending" /\ ~pastAt[c] IN
       /\ status' = IF ok THEN "denied" ELSE status
       /\ closed' = (closed \/ ok)
       /\ decisions' = IF ok THEN decisions + 1 ELSE decisions
       /\ cpc' = [cpc EXCEPT ![c] = IF ok THEN "tell" ELSE "done"]
  /\ UNCHANGED <<told, past, runs, accepted, what, fails, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

DenyFail(c) ==
  /\ cpc[c] = "deny" /\ CanFail /\ Fail
  /\ \/ UNCHANGED <<status, closed, decisions, dlate, wlate>>
     \/ /\ status = "pending" /\ ~pastAt[c]
        /\ status' = "denied" /\ closed' = TRUE /\ decisions' = decisions + 1
  /\ cpc' = [cpc EXCEPT ![c] = "done"]
  /\ UNCHANGED <<told, past, runs, accepted, what, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

\* tell: harness.submit (bash:<id>), then markTold. `telling` catches what fails.
Say(c) == IF kind[c] = "run" THEN "done" ELSE "denied"

Submit(c) ==
  /\ cpc[c] = "tell"
  /\ Accept(Say(c))
  /\ cpc' = [cpc EXCEPT ![c] = "mark"]
  /\ UNCHANGED <<status, told, past, runs, decisions, closed, fails, restarts, kind, pastAt,
                 inRuns, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

Mark(c) ==
  /\ cpc[c] = "mark"
  /\ told' = TRUE /\ Done(c)
  /\ UNCHANGED <<status, past, runs, accepted, what, decisions, closed, fails, restarts,
                 kind, pastAt, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

TellFail(c) ==
  /\ cpc[c] \in {"tell", "mark"} /\ CanFail /\ Fail
  /\ Done(c)
  /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, restarts,
                 kind, pastAt, dpc, dread, dsay, retells, wpc, wtries, dlate, wlate>>

----
\* bashDeadline, the schedule armed before the request was stored. Throwing, see DlFail.
DlFire == /\ dpc = "wait" /\ past /\ dpc' = "read"
          /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                         restarts, kind, cpc, pastAt, inRuns, dread, dsay, retells, wpc, wtries,
                         dlate, wlate>>

\* Armed again: it fires once a run and its watchdog have had their time.
DlRefire == /\ dpc = "rearm"
            /\ Timing => /\ \A k \in Clicks : cpc[k] \notin InFlight
                         /\ \A k \in Clicks : wpc[k] \in {"none", "done"}
            /\ dpc' = "read"
            /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                           restarts, kind, cpc, pastAt, inRuns, dread, dsay, retells, wpc, wtries,
                           dlate, wlate>>

\* Armed again by `later` after it failed: it fires as at the deadline.
DlLate == /\ dpc = "late" /\ dpc' = "read"
          /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                         restarts, kind, cpc, pastAt, inRuns, dread, dsay, retells, wpc, wtries,
                         dlate, wlate>>

DlRead == /\ dpc = "read"
          /\ dread' = [s |-> status, t |-> told] /\ dpc' = "expire"
          /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                         restarts, kind, cpc, pastAt, inRuns, dsay, retells, wpc, wtries,
                         dlate, wlate>>

\* What bashDeadline does with the request `r` it read when its expire changed nothing. Its
\* schedule again (`again`) has a payload of its own: `later` counts from 0 there.
Again == IF Retell /\ retells < MaxRetell
           THEN dpc' = "rearm" /\ retells' = retells + 1 /\ dlate' = 0
           ELSE dpc' = "done" /\ UNCHANGED <<retells, dlate>>

DlAfter(r) == IF r.t \/ (r.s = "running" /\ ~Retell)
                THEN /\ dpc' = "done" /\ UNCHANGED <<dsay, retells, dlate>>
                ELSE IF r.s = "running"
                  THEN Again /\ UNCHANGED dsay
                  ELSE /\ dsay' = r.s /\ dpc' = "tell" /\ UNCHANGED <<retells, dlate>>

\* expireRequest: UPDATE … SET status = 'expired' WHERE status = 'pending' AND deadline <= now.
DlExpire == /\ dpc = "expire"
            /\ IF status = "pending"
                 THEN /\ status' = "expired" /\ closed' = TRUE /\ decisions' = decisions + 1
                      /\ dsay' = "expired" /\ dpc' = "tell"
                      /\ UNCHANGED <<retells, dlate>>
                 ELSE /\ UNCHANGED <<status, closed, decisions>>
                      /\ IF Reread THEN dpc' = "reread" /\ UNCHANGED <<dsay, retells, dlate>>
                                    ELSE DlAfter(dread)
            /\ UNCHANGED <<told, past, runs, accepted, what, fails, restarts, kind, cpc,
                           pastAt, inRuns, dread, wpc, wtries, wlate>>

DlReread == /\ dpc = "reread"
            /\ DlAfter([s |-> status, t |-> told])
            /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                           restarts, kind, cpc, pastAt, inRuns, dread, wpc, wtries, wlate>>

\* A statement of the callback failed (its read, the expire, its read again), or the expire took
\* effect and the announce after it threw. `later` arms it again a while later, up to MaxLate
\* times running; past that it throws, and the schedule runs it again at once (its quick
\* attempts) or, all of them failing (an overload that outlasts them), drops it.
DlFail == /\ dpc \in {"read", "expire", "reread"} /\ CanFail /\ Fail
          /\ \/ UNCHANGED <<status, closed, decisions>>
             \/ /\ dpc = "expire" /\ status = "pending"
                /\ status' = "expired" /\ closed' = TRUE /\ decisions' = decisions + 1
          /\ IF dlate < MaxLate
               THEN dpc' = "late" /\ dlate' = dlate + 1
               ELSE dpc' \in {"read", "done"} /\ UNCHANGED dlate
          /\ UNCHANGED <<told, past, runs, accepted, what, restarts, kind, cpc, pastAt,
                         inRuns, dread, dsay, retells, wpc, wtries, wlate>>

DlSubmit == /\ dpc = "tell"
            /\ Accept(dsay) /\ dpc' = "mark"
            /\ UNCHANGED <<status, told, past, runs, decisions, closed, fails, restarts, kind,
                           cpc, pastAt, inRuns, dread, dsay, retells, wpc, wtries, dlate, wlate>>

DlMark == /\ dpc = "mark"
          /\ told' = TRUE /\ dpc' = "done"
          /\ UNCHANGED <<status, past, runs, accepted, what, decisions, closed, fails, restarts,
                         kind, cpc, pastAt, inRuns, dread, dsay, retells, wpc, wtries,
                         dlate, wlate>>

\* `telling` caught it: the callback does not throw.
DlTellFail == /\ dpc \in {"tell", "mark"} /\ CanFail /\ Fail
              /\ IF Retell THEN Again ELSE dpc' = "done" /\ UNCHANGED <<retells, dlate>>
              /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed,
                             restarts, kind, cpc, pastAt, inRuns, dread, dsay, wpc, wtries,
                             wlate>>

----
\* bashWatchdog, a run's timeout and 30 s after runBash armed it. With Timing, no click is
\* half way then: a run that is alive has ended by its timeout.
WdFire(c) == /\ wpc[c] = "armed"
             /\ Timing => \A k \in Clicks : cpc[k] \notin InFlight
             /\ wpc' = [wpc EXCEPT ![c] = "read"]
             /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                            restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells,
                            wtries, dlate, wlate>>

\* Asked again while the run is there: a payload of its own, which `later` counts from 0.
WdRead(c) == /\ wpc[c] = "read"
             /\ IF status # "running"
                  THEN wpc' = [wpc EXCEPT ![c] = "done"] /\ UNCHANGED <<wtries, wlate>>
                  ELSE IF inRuns /\ wtries[c] < WTries
                    THEN /\ wpc' = [wpc EXCEPT ![c] = "armed"]
                         /\ wtries' = [wtries EXCEPT ![c] = @ + 1]
                         /\ wlate' = [wlate EXCEPT ![c] = 0]
                    ELSE wpc' = [wpc EXCEPT ![c] = "settle"] /\ UNCHANGED <<wtries, wlate>>
             /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                            restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells,
                            dlate>>

WdSettle(c) == /\ wpc[c] = "settle"
               /\ IF status = "running"
                    THEN status' = "failed" /\ wpc' = [wpc EXCEPT ![c] = "tell"]
                    ELSE UNCHANGED status /\ wpc' = [wpc EXCEPT ![c] = "done"]
               /\ UNCHANGED <<told, past, runs, accepted, what, decisions, closed, fails,
                              restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells,
                              wtries, dlate, wlate>>

\* Its read or settle failed, or the settle took effect and the announce after it threw: as
\* DlFail, armed again by `later` (it fires as at first), else asked again at once or dropped.
WdFail(c) == /\ wpc[c] \in {"read", "settle"} /\ CanFail /\ Fail
             /\ \/ UNCHANGED status
                \/ wpc[c] = "settle" /\ status = "running" /\ status' = "failed"
             /\ IF wlate[c] < MaxLate
                  THEN /\ wpc' = [wpc EXCEPT ![c] = "armed"]
                       /\ wlate' = [wlate EXCEPT ![c] = @ + 1]
                  ELSE /\ wpc' \in {[wpc EXCEPT ![c] = "read"], [wpc EXCEPT ![c] = "done"]}
                       /\ UNCHANGED wlate
             /\ UNCHANGED <<told, past, runs, accepted, what, decisions, closed,
                            restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells,
                            wtries, dlate>>

WdSubmit(c) == /\ wpc[c] = "tell"
               /\ Accept("failed") /\ wpc' = [wpc EXCEPT ![c] = "mark"]
               /\ UNCHANGED <<status, told, past, runs, decisions, closed, fails, restarts, kind,
                              cpc, pastAt, inRuns, dpc, dread, dsay, retells, wtries, dlate, wlate>>

WdMark(c) == /\ wpc[c] = "mark"
             /\ told' = TRUE /\ wpc' = [wpc EXCEPT ![c] = "done"]
             /\ UNCHANGED <<status, past, runs, accepted, what, decisions, closed, fails,
                            restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells, wtries,
                            dlate, wlate>>

WdTellFail(c) == /\ wpc[c] \in {"tell", "mark"} /\ CanFail /\ Fail
                 /\ wpc' = [wpc EXCEPT ![c] = "done"]
                 /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed,
                                restarts, kind, cpc, pastAt, inRuns, dpc, dread, dsay, retells,
                                wtries, dlate, wlate>>

----
\* The agent's object restarts between two steps: what ran in it is gone (bashRuns, the
\* values), its schedules are not, and one that was running fires again.
Restart == /\ restarts < MaxRestart /\ restarts' = restarts + 1
           /\ cpc' = [c \in Clicks |-> IF cpc[c] \in InFlight THEN "dead" ELSE cpc[c]]
           /\ inRuns' = FALSE
           /\ dpc' = IF dpc \in DlBusy THEN "wait" ELSE dpc
           /\ wpc' = [c \in Clicks |-> IF wpc[c] \in WdBusy THEN "armed" ELSE wpc[c]]
           /\ UNCHANGED <<status, told, past, runs, accepted, what, decisions, closed, fails,
                          kind, pastAt, dread, dsay, retells, wtries, dlate, wlate>>

Next == \/ Tick \/ Restart
        \/ DlFire \/ DlRefire \/ DlLate \/ DlRead \/ DlExpire \/ DlReread \/ DlFail
        \/ DlSubmit \/ DlMark \/ DlTellFail
        \/ \E c \in Clicks :
             \/ RunClick(c) \/ Claim(c) \/ ClaimFail(c) \/ Start(c) \/ Exec(c)
             \/ Settle(c) \/ SettleFail(c)
             \/ DenyClick(c) \/ Deny(c) \/ DenyFail(c)
             \/ Submit(c) \/ Mark(c) \/ TellFail(c)
             \/ WdFire(c) \/ WdRead(c) \/ WdSettle(c) \/ WdFail(c)
             \/ WdSubmit(c) \/ WdMark(c) \/ WdTellFail(c)

Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in {"pending", "running"} \cup Ended
          /\ runs \in 0..2 /\ accepted \in 0..3 /\ fails \in 0..MaxFail
          /\ dlate \in 0..MaxLate /\ \A c \in Clicks : wlate[c] \in 0..MaxLate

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
