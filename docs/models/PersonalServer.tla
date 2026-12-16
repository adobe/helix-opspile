---- MODULE PersonalServer ----
(* A personal MCP server (src/agent/personal.js): a colleague's own server, or their GitHub, that
   acts as them. Who grants it to a thread, and in which of the agent's turns it is called:
   `requestTool`, `askable` and `approversNow` in src/agent/toolrequest.js (`personalOffers` of
   src/agent/personal.js lists what the agent may ask for), `decideTool` in src/agent/stub.js,
   `mayApprove` in src/toolrequests.js, `AgentMcp.call` in src/agent/mcp.js with `currentSpeaker`
   of src/agent/sidebar.js, and `personalConnection` (src/agent/personal.js), which
   `serverWithHeaders` asks as the agent connects. docs/STATE-MACHINES.md, "Personal MCP
   server"; `npm run models` checks it.

   One server of O, its owner, and the agent of one thread that O and a colleague C work. The
   agent's inputs are O's sidebar messages, C's, and the thread's messages (a customer's, say);
   each starts a turn, and a thread message may be steered into a running turn (a delivery that
   came meanwhile: the turn's latest input is then the thread's). Each action is one D1 statement
   or one step:
     Turn     a new turn, answering input i: first it reads its servers (syncMcp: the catalog,
              `personalServersFor`, holds the server while a grant is in force) and drops the
              clients it had where that changed
     Steer    a message of the thread comes into the running turn: its latest input
     Ask      requestTool, in a turn that answers a sidebar message: of O's, as `personalOffers`
              lists the asker's own alone and `askable` refuses anyone else's (C asking for it is
              no grant either: only O decides it); stored for O to decide (`approvers` person:O),
              and approversNow says so again from the server's row, whatever was stored
     Decide   decideTool by c: a grant only where mayApprove(c, person:O), O alone (Checked); a
              denial or an early end is anyone's who works the thread. WHERE status = … with its
              clock (ToolGrant.tla)
     Late     the clock passes the request's deadline
     End      the clock passes the grant's expires_at
     Call     a script of the running turn calls the server: AgentMcp.call asks who wrote the
              sidebar message the turn answers, from its latest input (SpeakerCheck; without
              SpeakerAtCall, from the input it started with), and refuses anyone but O; the
              server is in its catalog only where the turn's sync found the grant; then it uses
              the client it has, or connects (personalConnection: only with a grant in force)
   Timing: a sync, a decision and the speaker's read take milliseconds; a turn takes as long as it
   likes, and a grant may end or be revoked while it runs: the client it opened stays until the
   next turn's sync (a turn running across the ending keeps it, as for any grant, ToolGrant.tla).
   Left out: O removing or switching off the server (its grants then find no server, as an end),
   the sign-in of the server or of O's GitHub (`personalGrantProblem` refuses a grant until it
   works: a refusal, no state), two requests at once (ToolGrant.tla), another team's server and
   refiles (ToolApproval.tla: a personal server is no team's, so a refile changes nothing), the
   agent's kb sessions (no thread, no grant).

   Promises: O's server is granted only by O (OnlyOwner); it is called only while the turn
   answers O's sidebar message, and no message of the thread has come into it (OwnersTurns).

   PersonalServer.cfg checks it. PersonalServerBrokenChecked.cfg is decideTool without the
   owner: C grants O's server. PersonalServerBrokenSpeaker.cfg is AgentMcp.call without the check:
   granted, the server is called in a turn on the thread's messages too, as a team's is.
   PersonalServerBrokenSteer.cfg asks who the turn answers once, as it starts: a customer's
   message steered into O's turn calls it as O.

   Code (compared with this model; `npm run models -- --stamp PersonalServer` after comparing):
     src/agent/toolrequest.js requestTool 5b9c39fb
     src/agent/toolrequest.js askable 960e5e15
     src/agent/toolrequest.js approversNow 1d8978a1
     src/agent/personal.js personalOffers 53b54ca7
     src/agent/personal.js personalConnection 9ed93603
     src/agent/personal.js personalServersFor 4e472ac2
     src/agent/stub.js decideTool f35e00c5
     src/toolrequests.js mayApprove eeb9f723
     src/agent/mcp.js AgentMcp.call 7122aa9d
     src/agent/sidebar.js currentSpeaker cb219018
*)
EXTENDS Naturals

CONSTANTS Clicks,        \* who decides: O, the owner, and C, a colleague; both work the thread
          Checked,       \* decideTool grants a personal server for its owner alone
          SpeakerCheck,  \* AgentMcp.call refuses a turn that does not answer the owner
          SpeakerAtCall, \* it reads who the turn answers as it calls, from the latest input
          MaxTurns       \* turns, to bound the model

Inputs == {"O", "C", "thread"}

VARIABLES status, late, ended, turns, first, latest, synced, client, badGrant, badTurn
vars == <<status, late, ended, turns, first, latest, synced, client, badGrant, badTurn>>

InForce == status = "granted" /\ ~ended

Init == /\ status = "none" /\ late = FALSE /\ ended = FALSE
        /\ turns = 0 /\ first = "none" /\ latest = "none"
        /\ synced = FALSE /\ client = FALSE
        /\ badGrant = FALSE /\ badTurn = FALSE

\* A new turn on input i: its sync reads the grant, and drops the client where it went.
Turn(i) == /\ turns < MaxTurns
           /\ turns' = turns + 1 /\ first' = i /\ latest' = i
           /\ synced' = InForce
           /\ client' = (client /\ InForce)
           /\ UNCHANGED <<status, late, ended, badGrant, badTurn>>

\* A message of the thread comes into the running turn.
Steer == /\ latest # "none" /\ latest # "thread"
         /\ latest' = "thread"
         /\ UNCHANGED <<status, late, ended, turns, first, synced, client, badGrant, badTurn>>

\* requestTool in a sidebar turn, for O to decide.
Ask == /\ latest \in {"O", "C"}
       /\ status = "none"
       /\ status' = "pending"
       /\ UNCHANGED <<late, ended, turns, first, latest, synced, client, badGrant, badTurn>>

\* decideTool by c: a grant by O alone (Checked); a denial or an end by anyone.
Decide(c) ==
  \E a \in {"grant", "deny", "revoke"} :
    LET from == IF a = "revoke" THEN "granted" ELSE "pending"
        inTime == IF a = "revoke" THEN ~ended ELSE ~late
    IN /\ status = from /\ inTime /\ (a = "grant" /\ Checked => c = "O")
       /\ status' = CASE a = "grant" -> "granted"
                      [] a = "deny" -> "denied"
                      [] OTHER -> "revoked"
       /\ badGrant' = (badGrant \/ (a = "grant" /\ c # "O"))
       /\ UNCHANGED <<late, ended, turns, first, latest, synced, client, badTurn>>

Late == /\ status # "none" /\ ~late /\ late' = TRUE
        /\ UNCHANGED <<status, ended, turns, first, latest, synced, client, badGrant, badTurn>>

End == /\ status \in {"granted", "revoked"} /\ ~ended /\ ended' = TRUE
       /\ UNCHANGED <<status, late, turns, first, latest, synced, client, badGrant, badTurn>>

\* A script of the running turn calls the server: who the turn answers, then a client.
Call == LET answers == IF SpeakerAtCall THEN latest ELSE first
            speakerOk == ~SpeakerCheck \/ answers = "O"
        IN /\ latest # "none" /\ speakerOk /\ synced /\ (client \/ InForce)
           /\ client' = TRUE
           /\ badTurn' = (badTurn \/ latest # "O")
           /\ UNCHANGED <<status, late, ended, turns, first, latest, synced, badGrant>>

Next == (\E i \in Inputs : Turn(i)) \/ Steer \/ Ask \/ (\E c \in Clicks : Decide(c))
        \/ Late \/ End \/ Call

Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in {"none", "pending", "granted", "denied", "revoked"}
          /\ late \in BOOLEAN /\ ended \in BOOLEAN /\ turns \in 0..MaxTurns
          /\ first \in Inputs \cup {"none"} /\ latest \in Inputs \cup {"none"}
          /\ synced \in BOOLEAN /\ client \in BOOLEAN

\* O's server is granted only by O.
OnlyOwner == ~badGrant
\* It is called only while the turn answers O's sidebar message, nothing of the thread come in.
OwnersTurns == ~badTurn
====
