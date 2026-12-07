---- MODULE McpCall ----
(* One MCP tool call and the timers that end it: `callTool` in src/agent/mcpclient.js, over the
   MCP SDK's request, inside a codemode script. docs/STATE-MACHINES.md, "MCP tool call";
   docs/models/README.md runs it.

   Time is whole ticks from the call's start. These steps race, in whatever order the event loop
   takes them:
     Tick        time passes
     Progress    the server sends notifications/progress for the call's token, and the SDK
                 starts its idle timer again (resetTimeoutOnProgress). With SdkTotal (the SDK's
                 maxTotalTimeout), the SDK first compares the time so far with Max, and past it
                 fails the call
     Answer      the server answers (one after the call ended is dropped: no step)
     IdleFires   Idle ticks since the start or the last progress: the SDK's timer cancels it
     Deadline    with FixDeadline, callTool's own timer, Max after the start: it aborts the
                 call's signal, and the SDK cancels it
     ScriptEnds  the script's deadline, Script after the start (> Max), aborts the caller's
                 signal, which callTool passes on: the SDK cancels it
   The SDK cancels a call by sending notifications/cancelled, or by aborting the request's own
   stream: either way the server is told and can stop. Its maxTotalTimeout, in Progress, fails
   the call without either.

   Timing: a timer fires at the tick it is due, not later (an event loop is not blocked for a
   tick); a progress notification and a timer due at the same tick come in either order.

   Promises: no call is still waited for after Max (WithinCap); a call ends with its own error,
   not the script's (OwnError); the server is told of every call opspile stopped waiting for
   (Told).

   Code (compared with this model; `npm run models -- --stamp McpCall` after comparing again):
     src/agent/mcpclient.js callTool e4f8f5d0
     src/agent/mcpclient.js timedOut 4aaa85cb
*)
EXTENDS Naturals

CONSTANTS Idle,        \* ticks a call may go without a word (timeoutMs)
          Max,         \* ticks a call may take in all (maxMs, at least Idle)
          Script,      \* ticks until the script's deadline (> Max)
          FixDeadline, \* callTool ends the call at Max on a timer of its own
          SdkTotal     \* the SDK is given maxTotalTimeout, which it checks on progress

VARIABLES now, word, state, told
vars == <<now, word, state, told>>

Ended == {"answered", "idle", "total", "script"}

Init == now = 0 /\ word = 0 /\ state = "pending" /\ told = FALSE

\* The timers of a pending call, each at the tick it is due.
Due == {word + Idle, Script} \cup (IF FixDeadline THEN {Max} ELSE {})

Tick == /\ state = "pending"
        /\ \A d \in Due : now < d
        /\ now' = now + 1
        /\ UNCHANGED <<word, state, told>>

Progress == /\ state = "pending"
            /\ IF SdkTotal /\ now >= Max
                 THEN state' = "total" /\ UNCHANGED <<word, told>>
                 ELSE word' = now /\ UNCHANGED <<state, told>>
            /\ UNCHANGED now

Answer == /\ state = "pending"
          /\ state' = "answered"
          /\ UNCHANGED <<now, word, told>>

IdleFires == /\ state = "pending" /\ now >= word + Idle
             /\ state' = "idle" /\ told' = TRUE
             /\ UNCHANGED <<now, word>>

Deadline == /\ FixDeadline /\ state = "pending" /\ now >= Max
            /\ state' = "total" /\ told' = TRUE
            /\ UNCHANGED <<now, word>>

ScriptEnds == /\ state = "pending" /\ now >= Script
              /\ state' = "script" /\ told' = TRUE
              /\ UNCHANGED <<now, word>>

Next == Tick \/ Progress \/ Answer \/ IdleFires \/ Deadline \/ ScriptEnds

Spec == Init /\ [][Next]_vars

TypeOK == /\ now \in 0..Script /\ word \in 0..Script /\ told \in BOOLEAN
          /\ state \in {"pending"} \cup Ended

WithinCap == state = "pending" => now <= Max

OwnError == state # "script"

Told == state \in {"idle", "total", "script"} => told
====
