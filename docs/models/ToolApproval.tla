---- MODULE ToolApproval ----
(* Who grants a tool request routed to the managers of the team whose MCP server it is, and what
   a grant gives the agent: `requestTool` and `approversNow` in src/agent/toolrequest.js,
   `decideTool` in src/agent/stub.js, `mayApprove` in src/toolrequests.js, and
   `serverWithHeaders` in src/agent/mcpclient.js, which the agent asks as it connects to a server
   (src/agent/mcp.js). docs/STATE-MACHINES.md, "Tool request"; `npm run models` checks it.

   One request of the agent of one thread, for an MCP server of the ops team B, which B has on in
   its own channels (its sealed headers are B's). The thread is filed under A or B, and may be
   refiled at any time. Each action is one D1 statement or one step:
     Refile   the thread is filed under the other team (a rule, a person's move)
     See      the agent reads its target again (ThreadAgent.target, cached TARGET_TTL_MS): the
              team it works for, as its tools and servers take it
     Ask      requestTool: the server is another team's as the agent's target says (`seen` # B),
              so the request is stored routed to B's managers (`approvers`); else to anyone who
              may work the thread
     Decide   decideTool, by person c, who may work the thread and is one of B's managers or the
              admin team (Approvers) or not: who decides is asked again (Recompute: approversNow,
              the server's owner where it is not the thread's team now, else the stored ones),
              and a grant by anyone else is refused (Checked); a denial or an early end takes
              nothing from anyone, and is anyone's who works it. The UPDATE is WHERE status = …
              with its clock (ToolGrant.tla)
     Late     the clock passes the request's deadline
     End      the clock passes the grant's expires_at
     Connect  the agent connects to the server (serverWithHeaders): one granted to its thread, in
              force; or (Own) on by B's own switch where the thread is B's, as the agent's target
              says; without Own, by B's switch in a thread of any team
   Timing: decideTool reads the thread and the server and updates in milliseconds, so no refile
   comes between: Decide is one step. The agent's target is minutes old at most, and the agent is
   its old team's agent until it reads it again, for every tool it has (See).
   Left out: other requests of the server and two asked at once, and the agent's reading of its
   grants before each input (both ToolGrant.tla); another customer's server (approversNow answers
   `never`, and serversFor and serverWithHeaders never take one); a global server only the admin
   team switches (its approvers are the admin team, whatever was stored: Recompute with an owner
   that is never the thread's team); the request's thread in the inbox of who decides
   (src/requestthreads.js, kind `tool`), whose Grant, Deny and End now are decideTool's; a
   personal server (PersonalServer.tla: its owner alone grants it, whichever team the thread is
   filed under, so a refile changes nothing of it); the
   thread's Referer that serverWithHeaders ends the headers with (withThread, src/agent/referer.js):
   it fails a connection where the thread cannot be named, and never makes one.

   Promises: B's server is granted to a thread not B's only by B's managers or the admin team
   (OnlyApprovers); in a thread not B's, the agent connects to it only while a grant is in force
   (NoSwitchAcross).

   ToolApproval.cfg checks it. ToolApprovalBrokenChecked.cfg is decideTool without the approvers:
   anyone who may work the thread grants B's server. ToolApprovalBrokenStored.cfg takes the
   approvers stored with the request alone: the agent asked with its target of before a refile,
   when the server was its own team's, and who works the thread now grants another team's.
   ToolApprovalBrokenOwn.cfg is serverWithHeaders before it asked whose the server is: B's own
   switch let the agent connect to it in A's thread, after its grant was ended or revoked.

   Code (compared with this model; `npm run models -- --stamp ToolApproval` after comparing):
     src/agent/toolrequest.js requestTool 5b9c39fb
     src/agent/toolrequest.js approversNow 1d8978a1
     src/agent/stub.js decideTool f35e00c5
     src/toolrequests.js mayApprove eeb9f723
     src/agent/mcpclient.js serverWithHeaders 1b3e36b5
     src/agent/mcpclient.js serversFor 53fc039c
*)
EXTENDS Naturals

CONSTANTS Clicks,     \* the people who decide: each may work the thread
          Approvers,  \* of them, B's managers and the admin team
          Checked,    \* decideTool refuses a grant of a routed request to anyone else
          Recompute,  \* decideTool asks whose the server is now (approversNow)
          Own         \* serverWithHeaders counts B's switch only in B's threads

Teams == {"A", "B"}

VARIABLES team, seen, status, routed, late, ended, badGrant, badConnect
vars == <<team, seen, status, routed, late, ended, badGrant, badConnect>>

\* Granted, and before its expires_at.
InForce == status = "granted" /\ ~ended
\* Whether a grant takes B's managers or the admin team: the stored approvers, or (Recompute) the
\* server's owner where the thread is not its team now.
Routed == IF Recompute THEN routed \/ team # "B" ELSE routed

Init == /\ team \in Teams /\ seen = team
        /\ status = "none" /\ routed = FALSE /\ late = FALSE /\ ended = FALSE
        /\ badGrant = FALSE /\ badConnect = FALSE

\* The thread is filed under the other team.
Refile == /\ team' = IF team = "A" THEN "B" ELSE "A"
          /\ UNCHANGED <<seen, status, routed, late, ended, badGrant, badConnect>>

\* The agent reads its target again.
See == /\ seen # team /\ seen' = team
       /\ UNCHANGED <<team, status, routed, late, ended, badGrant, badConnect>>

\* requestTool: routed to B's managers where the server is another team's, as the target says.
Ask == /\ status = "none"
       /\ status' = "pending"
       /\ routed' = (seen # "B")
       /\ UNCHANGED <<team, seen, late, ended, badGrant, badConnect>>

\* decideTool by c: who decides is asked again (Recompute), and only they grant (Checked).
Decide(c) ==
  \E a \in {"grant", "deny", "revoke"} :
    LET from == IF a = "revoke" THEN "granted" ELSE "pending"
        inTime == IF a = "revoke" THEN ~ended ELSE ~late
        mayGrant == ~Checked \/ ~Routed \/ c \in Approvers
    IN /\ status = from /\ inTime /\ (a = "grant" => mayGrant)
       /\ status' = CASE a = "grant" -> "granted"
                      [] a = "deny" -> "denied"
                      [] OTHER -> "revoked"
       /\ badGrant' = (badGrant \/ (a = "grant" /\ team # "B" /\ c \notin Approvers))
       /\ UNCHANGED <<team, seen, routed, late, ended, badConnect>>

\* The request's deadline passes.
Late == /\ status # "none" /\ ~late /\ late' = TRUE
        /\ UNCHANGED <<team, seen, status, routed, ended, badGrant, badConnect>>

\* The grant's expires_at passes.
End == /\ status \in {"granted", "revoked"} /\ ~ended /\ ended' = TRUE
       /\ UNCHANGED <<team, seen, status, routed, late, badGrant, badConnect>>

\* serverWithHeaders, as the agent connects: its grant, or B's switch (Own: in B's threads only).
Connect == LET allowed == InForce \/ (Own => seen = "B")
           IN /\ allowed
              /\ badConnect' = (badConnect \/ (seen # "B" /\ ~InForce))
              /\ UNCHANGED <<team, seen, status, routed, late, ended, badGrant>>

Next == Refile \/ See \/ Ask \/ (\E c \in Clicks : Decide(c)) \/ Late \/ End \/ Connect

Spec == Init /\ [][Next]_vars

TypeOK == /\ team \in Teams /\ seen \in Teams
          /\ status \in {"none", "pending", "granted", "denied", "revoked"}
          /\ routed \in BOOLEAN /\ late \in BOOLEAN /\ ended \in BOOLEAN

\* B's server is granted to a thread not B's only by B's managers or the admin team.
OnlyApprovers == ~badGrant
\* In a thread not B's, the agent connects to B's server only while a grant is in force.
NoSwitchAcross == ~badConnect
====
