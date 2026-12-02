---- MODULE ToolGrant ----
(* A tool an agent asked for in its sidebar (`tool_requests`): its decision, and its grant.
   src/toolrequests.js, `decideTool` in src/agent/stub.js, and the agent reading its grants
   before each input (ThreadAgent.syncTools, `nextTools` and `toolGrantsFor` in
   src/agent/agenttools.js). docs/STATE-MACHINES.md, "Tool request"; `npm run models` checks it.

   One request, pending. Each action is one D1 statement or one step of the agent's object:
     Click    decideTool: a person grants, denies or revokes; the change takes its `now`
     Land     grantToolRequest, denyToolRequest: UPDATE … WHERE status = 'pending' AND
              deadline > now; revokeToolRequest: UPDATE … WHERE status = 'granted' AND
              expires_at > now (Guarded: the WHERE status = …)
     Late     the clock passes the deadline (24 hours after it was asked)
     End      the clock passes a grant's expires_at (24 hours after it was granted)
     Read     an input (a message; the sidebar message saying it was granted): syncTools takes
              the tools it has (`before`) and reads them (toolGrantsFor: grantsOf, which with Clock
              counts a grant only before its expires_at)
     Install  it installs what it read when that differs from `before`
     ReadFail the read failed (SyncFails): nextTools keeps the switches as they were and drops
              the tools only a grant gave (DropGrants); the tool here is a granted one
     Turn     the turn starts with the tools installed now
   Timing: a sync takes milliseconds, so no decision lands and no expires_at passes while one
   is half way. Without it, two syncs in one object can install out of order: one that read a
   grant just before it ended installs it after one that read it ended found nothing to change.
   Left out: the revoke's own syncTools (an input syncs anyway), the sidebar message of a
   decision (deleted when the agent cannot be told; the decision stands), the agent's
   `request_tool` and its check for one already open, MCP servers (`syncMcp` keeps the catalog
   on a failed read; `serverWithHeaders` asks for the grant again as it connects).

   Promises: of two decisions, or a decision at the deadline, one wins; a turn whose tools were
   read after its grant was revoked or ended does not have the tool (a turn running across the
   ending keeps it until it ends: docs/STATE-MACHINES.md).

   ToolGrantBrokenSyncFails.cfg is the code before nextTools: a failed read kept every tool the
   agent had, a revoked or ended grant with them, for that input's turn.

   Code (compared with this model; `npm run models -- --stamp ToolGrant` after comparing):
     src/toolrequests.js statusAt d8440ef9
     src/toolrequests.js grantToolRequest d89ec750
     src/toolrequests.js denyToolRequest 312247f5
     src/toolrequests.js revokeToolRequest 3171140e
     src/toolrequests.js grantsOf 1b22f85e
     src/agent/stub.js decideTool f5e4c193
     src/agent/agenttools.js toolGrantsFor 6d800847
     src/agent/agenttools.js nextTools 220aa181
     src/agent/agent.js ThreadAgent.syncTools 0279869f
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Clicks,     \* people who grant, deny or revoke
          Inputs,     \* inputs to the agent, each a sync and a turn
          Guarded,    \* every decision is WHERE status = …
          Clock,      \* grantsOf counts a grant only before its expires_at
          SyncFails,  \* a sync's read may fail (once)
          DropGrants, \* a failed read drops what only a grant gave (nextTools)
          Timing      \* see above

Actions == {"grant", "deny", "revoke"}

VARIABLES status, late, ended, decisions, kind, cpc, lateAt, endedAt,
          installed, ipc, before, inForce, over, bad, failed
vars == <<status, late, ended, decisions, kind, cpc, lateAt, endedAt,
          installed, ipc, before, inForce, over, bad, failed>>
agent == <<installed, ipc, before, inForce, over, bad, failed>>
clicks == <<kind, cpc, lateAt, endedAt>>

\* What grantsOf answers: granted, and (Clock) before its expires_at.
Granted == status = "granted" /\ (Clock => ~ended)
\* The grant is over: revoked, or past its expires_at.
Over == status = "revoked" \/ (status = "granted" /\ ended)

Init == /\ status = "pending" /\ late = FALSE /\ ended = FALSE /\ decisions = 0
        /\ kind = [c \in Clicks |-> "none"] /\ cpc = [c \in Clicks |-> "idle"]
        /\ lateAt = [c \in Clicks |-> FALSE] /\ endedAt = [c \in Clicks |-> FALSE]
        /\ installed = FALSE
        /\ ipc = [i \in Inputs |-> "idle"] /\ before = [i \in Inputs |-> FALSE]
        /\ inForce = [i \in Inputs |-> FALSE] /\ over = [i \in Inputs |-> FALSE]
        /\ bad = FALSE /\ failed = FALSE

Syncing == \E i \in Inputs : ipc[i] = "install"

\* The request's deadline passes (24 hours after it was asked).
Late == /\ ~late /\ late' = TRUE
        /\ UNCHANGED <<status, ended, decisions, clicks, agent>>

\* A grant's expires_at passes (24 hours after it was granted).
End == /\ ~ended /\ status \in {"granted", "revoked"} /\ ended' = TRUE
       /\ Timing => ~Syncing
       /\ UNCHANGED <<status, late, decisions, clicks, agent>>

\* decideTool: a person grants, denies or revokes; `now` is taken as the change is asked.
Click(c) == /\ cpc[c] = "idle"
            /\ \E a \in Actions : kind' = [kind EXCEPT ![c] = a]
            /\ lateAt' = [lateAt EXCEPT ![c] = late]
            /\ endedAt' = [endedAt EXCEPT ![c] = ended]
            /\ cpc' = [cpc EXCEPT ![c] = "land"]
            /\ UNCHANGED <<status, late, ended, decisions, agent>>

\* grantToolRequest, denyToolRequest: WHERE status = 'pending' AND deadline > now;
\* revokeToolRequest: WHERE status = 'granted' AND expires_at > now. With Timing, no decision
\* lands while a sync is half way: a sync takes milliseconds, a person's click seconds.
Land(c) ==
  /\ cpc[c] = "land"
  /\ Timing => ~Syncing
  /\ LET a == kind[c]
         ok == IF a = "revoke" THEN (Guarded => status = "granted") /\ ~endedAt[c]
                               ELSE (Guarded => status = "pending") /\ ~lateAt[c]
     IN /\ status' = IF ~ok THEN status
                     ELSE IF a = "grant" THEN "granted"
                     ELSE IF a = "deny" THEN "denied" ELSE "revoked"
        /\ decisions' = IF ok /\ a # "revoke" THEN decisions + 1 ELSE decisions
  /\ cpc' = [cpc EXCEPT ![c] = "done"]
  /\ UNCHANGED <<late, ended, kind, lateAt, endedAt, agent>>

\* An input to the agent (a message; the sidebar message that says it was granted):
\* syncTools takes the tools it has (`before`) and reads them again (nextTools: toolGrantsFor, grantsOf).
Read(i) == /\ ipc[i] = "idle"
           /\ before' = [before EXCEPT ![i] = installed]
           /\ inForce' = [inForce EXCEPT ![i] = Granted]
           /\ over' = [over EXCEPT ![i] = Over]
           /\ ipc' = [ipc EXCEPT ![i] = "install"]
           /\ UNCHANGED <<status, late, ended, decisions, clicks, installed, bad, failed>>

\* It installs what it read when that differs from what it had.
Install(i) == /\ ipc[i] = "install"
              /\ installed' = IF inForce[i] # before[i] THEN inForce[i] ELSE installed
              /\ ipc' = [ipc EXCEPT ![i] = "turn"]
              /\ UNCHANGED <<status, late, ended, decisions, clicks, before, inForce, over, bad,
                             failed>>

\* The read failed (D1 overloaded past its one patient retry): nextTools keeps the switches
\* and drops what only a grant gave (DropGrants), which is all the tool here is.
ReadFail(i) == /\ ipc[i] = "install" /\ SyncFails /\ ~failed /\ failed' = TRUE
               /\ installed' = (installed /\ ~DropGrants)
               /\ ipc' = [ipc EXCEPT ![i] = "turn"]
               /\ UNCHANGED <<status, late, ended, decisions, clicks, before, inForce, over, bad>>

\* The turn starts with the tools installed now.
Turn(i) == /\ ipc[i] = "turn"
           /\ bad' = (bad \/ (installed /\ over[i]))
           /\ ipc' = [ipc EXCEPT ![i] = "done"]
           /\ UNCHANGED <<status, late, ended, decisions, clicks, installed, before, inForce,
                          over, failed>>

Next == \/ Late \/ End
        \/ \E c \in Clicks : Click(c) \/ Land(c)
        \/ \E i \in Inputs : Read(i) \/ Install(i) \/ ReadFail(i) \/ Turn(i)

Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in {"pending", "granted", "denied", "revoked"} /\ decisions \in 0..2
          /\ ipc \in [Inputs -> {"idle", "install", "turn", "done"}]

\* Of two decisions (or a decision at the deadline) one wins.
OneWins == decisions <= 1
\* A turn whose tools were read after the grant was revoked or ended does not have it.
NeverAfterOver == ~bad
====
