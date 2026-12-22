---- MODULE ToolGrant ----
(* A tool an agent asked for in its sidebar (`tool_requests`): its asking, its decision, and its
   grant. src/toolrequests.js, `requestTool` in src/agent/toolrequest.js, `decideTool` in
   src/agent/stub.js, and the agent reading its grants before each input (ThreadAgent.syncTools,
   `nextTools` and `toolGrantsFor` in src/agent/agenttools.js). docs/STATE-MACHINES.md, "Tool
   request"; `npm run models` checks it.

   The requests of one tool in one thread: request `a` is the one the agent's call `a` would
   insert. Each action is one D1 statement or one step of the agent's object:
     Check    requestTool: openRequestFor, whether one of the tool waits (pending before its
              deadline) or is granted (before its expires_at); if so the agent is told so, and
              nothing is asked
     Insert   insertToolRequest: INSERT … SELECT … WHERE NOT EXISTS (one open) (Atomic: the
              insert asks again, in the same statement, so that two calls at once cannot both
              insert); when it inserts nothing the agent is told of the one that is open
     Click    decideTool: a person grants, denies or revokes a request the sidebar shows, or its
              thread in the inbox of who decides it (src/requestthreads.js, kind `tool`); the
              change takes its `now`
     Land     grantToolRequest, denyToolRequest: UPDATE … WHERE status = 'pending' AND
              deadline > now; revokeToolRequest: UPDATE … WHERE status = 'granted' AND
              expires_at > now (Guarded: the WHERE status = …)
     Late     the clock passes a request's deadline (24 hours after it was asked)
     End      the clock passes a grant's expires_at (24 hours after it was granted)
     Read     an input (a message; the sidebar message saying it was granted): syncTools takes
              the tools it has (`before`) and reads them (toolGrantsFor: grantsOf, which with Clock
              counts a grant only before its expires_at, any of the tool's requests)
     Install  it installs what it read when that differs from `before`
     ReadFail the read failed (SyncFails): nextTools keeps the switches as they were and drops
              the tools only a grant gave (DropGrants); the tool here is a granted one
     Turn     the turn starts with the tools installed now
   Two calls at once are two `request_tool` calls of one codemode script (`Promise.all`): nested
   calls run as they are made, whatever their executionMode; in a turn's own round, a sequential
   tool runs them one after the other.
   Timing: a sync takes milliseconds, so no decision lands and no expires_at passes while one
   is half way. Without it, two syncs in one object can install out of order: one that read a
   grant just before it ended installs it after one that read it ended found nothing to change.
   And a decision's `now` is milliseconds older than its UPDATE, so the agent does not ask again
   between a deadline passing and the landing of a decision taken just before it: without that,
   a grant taken a millisecond before the deadline lands after a new request of the tool, and
   two are open.
   Left out: who may click (anyone here; who grants another team's MCP server, and what the agent
   connects to then, is ToolApproval.tla's), a knowledge-base agent's tools (no thread:
   KB_AGENT_TOOLS, never a switch nor a grant), a switch or grant of a tool that is none any more
   (`ask_bots`: toolGrantsFor reads AGENT_TOOLS only), the revoke's own syncTools (an input syncs
   anyway), the sidebar message of a decision (deleted when the agent cannot be told; the decision
   stands), requestTool's other checks (what is requestable, MAX_OPEN, read before the insert and
   not with it), the memory experiment's `memory` (an arm of the thread's key and the clock, and
   where it reads, never a grant), the prompt experiment's arm (`syncPrompt`, first in syncTools:
   the clock and the thread's key, no read, and it installs no tool a grant gives), the models'
   lineup (`syncLineup`, before the grants are read, and its failure stops nothing here:
   ModelLineups.tla), MCP servers
   (`syncMcp` keeps the catalog on a failed read; `serverWithHeaders` asks for the grant again as it
   connects), and who may grant a personal server and in which turns it is called
   (PersonalServer.tla; `personalGrantProblem` refuses a grant before the UPDATE until the server
   works, a refusal like a click that lost).

   Promises: one request of the tool is open at a time; of two decisions, or a decision at the
   deadline, one wins; a person who revokes a grant leaves the thread without the tool; a turn
   whose tools were read after its grant was revoked or ended does not have the tool (a turn
   running across the ending keeps it until it ends: docs/STATE-MACHINES.md).

   ToolGrant.cfg checks one request and the agent's reading of it; ToolGrantAsks.cfg two calls
   that ask at once, three clicks and no inputs (with Asks > 1, NeverAfterOver would have to say
   which grant a turn read; RevokeEnds says it of grantsOf instead).
   ToolGrantBrokenDuplicate.cfg is the code before the insert asked again: two calls at once both
   found none open, both inserted, both could be granted, and revoking one left the other.
   ToolGrantBrokenSyncFails.cfg is the code before nextTools: a failed read kept every tool the
   agent had, a revoked or ended grant with them, for that input's turn.

   Code (compared with this model; `npm run models -- --stamp ToolGrant` after comparing):
     src/toolrequests.js statusAt d8440ef9
     src/toolrequests.js openRequestFor 82094596
     src/toolrequests.js insertToolRequest 66820fe0
     src/toolrequests.js grantToolRequest d89ec750
     src/toolrequests.js denyToolRequest 312247f5
     src/toolrequests.js revokeToolRequest 3171140e
     src/toolrequests.js grantsOf 1b22f85e
     src/agent/toolrequest.js requestTool 5b9c39fb
     src/agent/stub.js decideTool f35e00c5
     src/agent/agenttools.js toolGrantsFor 0d7f1199
     src/agent/agenttools.js nextTools 220aa181
     src/agent/agent.js ThreadAgent.syncTools dc6face0
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Asks,       \* the agent's request_tool calls of the tool; request a is call a's
          Atomic,     \* the insert asks in the same statement that none is open
          Clicks,     \* people who grant, deny or revoke
          Inputs,     \* inputs to the agent, each a sync and a turn
          Guarded,    \* every decision is WHERE status = …
          Clock,      \* grantsOf counts a grant only before its expires_at
          SyncFails,  \* a sync's read may fail (once)
          DropGrants, \* a failed read drops what only a grant gave (nextTools)
          Timing      \* see above

Actions == {"grant", "deny", "revoke"}

VARIABLES status, late, ended, decisions, apc, kept,
          kind, target, cpc, lateAt, endedAt,
          installed, ipc, before, inForce, over, bad, failed
vars == <<status, late, ended, decisions, apc, kept, kind, target, cpc, lateAt, endedAt,
          installed, ipc, before, inForce, over, bad, failed>>
asks == <<apc>>
agent == <<installed, ipc, before, inForce, over, bad, failed>>
clicks == <<kind, target, cpc, lateAt, endedAt>>

\* What openRequestFor finds: pending before its deadline, or granted before its expires_at.
Open(r) == (status[r] = "pending" /\ ~late[r]) \/ (status[r] = "granted" /\ ~ended[r])
AnyOpen == \E r \in Asks : Open(r)
\* In force: granted, before its expires_at.
InForce(r) == status[r] = "granted" /\ ~ended[r]
\* What grantsOf answers: one of the tool's requests granted, and (Clock) before its expires_at.
Granted == \E r \in Asks : status[r] = "granted" /\ (Clock => ~ended[r])
\* The grant is over: none in force, and one revoked or past its expires_at.
Over == /\ ~\E r \in Asks : InForce(r)
        /\ \E r \in Asks : status[r] = "revoked" \/ (status[r] = "granted" /\ ended[r])

Init == /\ status = [r \in Asks |-> "none"] /\ late = [r \in Asks |-> FALSE]
        /\ ended = [r \in Asks |-> FALSE] /\ decisions = [r \in Asks |-> 0]
        /\ apc = [a \in Asks |-> "idle"] /\ kept = FALSE
        /\ kind = [c \in Clicks |-> "none"] /\ cpc = [c \in Clicks |-> "idle"]
        /\ target = [c \in Clicks |-> CHOOSE r \in Asks : TRUE]
        /\ lateAt = [c \in Clicks |-> FALSE] /\ endedAt = [c \in Clicks |-> FALSE]
        /\ installed = FALSE
        /\ ipc = [i \in Inputs |-> "idle"] /\ before = [i \in Inputs |-> FALSE]
        /\ inForce = [i \in Inputs |-> FALSE] /\ over = [i \in Inputs |-> FALSE]
        /\ bad = FALSE /\ failed = FALSE

Syncing == \E i \in Inputs : ipc[i] = "install"
\* A decision half way whose `now` is before a deadline or an end that has passed since.
Stale == \E c \in Clicks : /\ cpc[c] = "land"
                          /\ (lateAt[c] # late[target[c]] \/ endedAt[c] # ended[target[c]])

\* requestTool: openRequestFor. One open: the agent is told so, and nothing is asked.
Check(a) == /\ apc[a] = "idle"
            /\ apc' = [apc EXCEPT ![a] = IF AnyOpen THEN "done" ELSE "insert"]
            /\ UNCHANGED <<status, late, ended, decisions, kept, clicks, agent>>

\* insertToolRequest: INSERT …, which (Atomic) selects its row only WHERE NOT EXISTS an open one.
Insert(a) == /\ apc[a] = "insert"
             /\ Timing => ~Stale
             /\ status' = IF Atomic /\ AnyOpen THEN status ELSE [status EXCEPT ![a] = "pending"]
             /\ apc' = [apc EXCEPT ![a] = "done"]
             /\ UNCHANGED <<late, ended, decisions, kept, clicks, agent>>

\* A request's deadline passes (24 hours after it was asked).
Late(r) == /\ status[r] # "none" /\ ~late[r] /\ late' = [late EXCEPT ![r] = TRUE]
           /\ UNCHANGED <<status, ended, decisions, asks, kept, clicks, agent>>

\* A grant's expires_at passes (24 hours after it was granted).
End(r) == /\ ~ended[r] /\ status[r] \in {"granted", "revoked"}
          /\ ended' = [ended EXCEPT ![r] = TRUE]
          /\ Timing => ~Syncing
          /\ UNCHANGED <<status, late, decisions, asks, kept, clicks, agent>>

\* decideTool: a person grants, denies or revokes a request the sidebar shows; `now` is taken as
\* the change is asked.
Click(c) == /\ cpc[c] = "idle"
            /\ \E r \in Asks :
                 /\ status[r] # "none"
                 /\ target' = [target EXCEPT ![c] = r]
                 /\ lateAt' = [lateAt EXCEPT ![c] = late[r]]
                 /\ endedAt' = [endedAt EXCEPT ![c] = ended[r]]
            /\ \E a \in Actions : kind' = [kind EXCEPT ![c] = a]
            /\ cpc' = [cpc EXCEPT ![c] = "land"]
            /\ UNCHANGED <<status, late, ended, decisions, asks, kept, agent>>

\* grantToolRequest, denyToolRequest: WHERE status = 'pending' AND deadline > now;
\* revokeToolRequest: WHERE status = 'granted' AND expires_at > now. With Timing, no decision
\* lands while a sync is half way: a sync takes milliseconds, a person's click seconds.
Land(c) ==
  /\ cpc[c] = "land"
  /\ Timing => ~Syncing
  /\ LET a == kind[c]
         r == target[c]
         ok == IF a = "revoke" THEN (Guarded => status[r] = "granted") /\ ~endedAt[c]
                               ELSE (Guarded => status[r] = "pending") /\ ~lateAt[c]
     IN /\ status' = IF ~ok THEN status
                     ELSE [status EXCEPT ![r] = IF a = "grant" THEN "granted"
                                                ELSE IF a = "deny" THEN "denied" ELSE "revoked"]
        /\ decisions' = IF ok /\ a # "revoke" THEN [decisions EXCEPT ![r] = @ + 1] ELSE decisions
        \* A revoke that leaves another grant of the tool in force.
        /\ kept' = (kept \/ (ok /\ a = "revoke" /\ \E o \in Asks \ {r} : InForce(o)))
  /\ cpc' = [cpc EXCEPT ![c] = "done"]
  /\ UNCHANGED <<late, ended, asks, kind, target, lateAt, endedAt, agent>>

\* An input to the agent (a message; the sidebar message that says it was granted):
\* syncTools takes the tools it has (`before`) and reads them again (nextTools: toolGrantsFor, grantsOf).
Read(i) == /\ ipc[i] = "idle"
           /\ before' = [before EXCEPT ![i] = installed]
           /\ inForce' = [inForce EXCEPT ![i] = Granted]
           /\ over' = [over EXCEPT ![i] = Over]
           /\ ipc' = [ipc EXCEPT ![i] = "install"]
           /\ UNCHANGED <<status, late, ended, decisions, asks, kept, clicks, installed, bad,
                          failed>>

\* It installs what it read when that differs from what it had.
Install(i) == /\ ipc[i] = "install"
              /\ installed' = IF inForce[i] # before[i] THEN inForce[i] ELSE installed
              /\ ipc' = [ipc EXCEPT ![i] = "turn"]
              /\ UNCHANGED <<status, late, ended, decisions, asks, kept, clicks, before, inForce,
                             over, bad, failed>>

\* The read failed (D1 overloaded past its one patient retry): nextTools keeps the switches
\* and drops what only a grant gave (DropGrants), which is all the tool here is.
ReadFail(i) == /\ ipc[i] = "install" /\ SyncFails /\ ~failed /\ failed' = TRUE
               /\ installed' = (installed /\ ~DropGrants)
               /\ ipc' = [ipc EXCEPT ![i] = "turn"]
               /\ UNCHANGED <<status, late, ended, decisions, asks, kept, clicks, before,
                              inForce, over, bad>>

\* The turn starts with the tools installed now.
Turn(i) == /\ ipc[i] = "turn"
           /\ bad' = (bad \/ (installed /\ over[i]))
           /\ ipc' = [ipc EXCEPT ![i] = "done"]
           /\ UNCHANGED <<status, late, ended, decisions, asks, kept, clicks, installed, before,
                          inForce, over, failed>>

Next == \/ \E a \in Asks : Check(a) \/ Insert(a)
        \/ \E r \in Asks : Late(r) \/ End(r)
        \/ \E c \in Clicks : Click(c) \/ Land(c)
        \/ \E i \in Inputs : Read(i) \/ Install(i) \/ ReadFail(i) \/ Turn(i)

Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in [Asks -> {"none", "pending", "granted", "denied", "revoked"}]
          /\ decisions \in [Asks -> 0..2]
          /\ apc \in [Asks -> {"idle", "insert", "done"}]
          /\ target \in [Clicks -> Asks]
          /\ ipc \in [Inputs -> {"idle", "install", "turn", "done"}]

\* One request of the tool is open (waits, or is granted and lasts) at a time.
OneOpen == Cardinality({r \in Asks : Open(r)}) <= 1
\* Of two decisions (or a decision at the deadline) one wins.
OneWins == \A r \in Asks : decisions[r] <= 1
\* A person who revokes a grant leaves the thread without the tool.
RevokeEnds == ~kept
\* A turn whose tools were read after the grant was revoked or ended does not have it.
NeverAfterOver == ~bad
====
