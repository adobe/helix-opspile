---- MODULE SidebarPost ----
(* Posting from the sidebar: whether post_message and add_reaction act in a turn that answers a
   colleague's sidebar message. `sidebarRefusal` in src/agent/tools.js asks `inSidebar` and
   `currentSpeaker` (src/agent/sidebar.js) and `grantedBy` (src/toolrequests.js); the grant is
   written by `grantToolRequest` and ended early by `revokeToolRequest` (decideTool in
   src/agent/stub.js, ToolGrant.tla). docs/STATE-MACHINES.md, "Sidebar message"; `npm run
   models` checks it.

   The agent of one thread that O and C work, with post_message: switched on by the team or not
   (`switched`, any), or granted by a tool request that either of them decides. The agent's
   inputs are O's sidebar messages, C's, and the thread's messages; each starts a turn, and a
   thread message may be steered into a running turn (its latest input is then the thread's).
   Each action is one D1 statement, one read of the transcript, or one step:
     Turn       a new turn on input i, when no tool call runs: it reads its tools (syncTools:
                the switch, or a grant in force), so post_message is in it or not
     Steer      a message of the thread comes into the running turn: its latest input
     Ask        request_tool for post_message, in a sidebar turn, while none is open
     Decide     decideTool by c: grant or deny the pending request (anyone who works the
                thread), or end a grant in force early; WHERE status = … (ToolGrant.tla)
     End        the clock passes the grant's expires_at
     Start      the turn calls post_message (or add_reaction), which it has
     ReadSide   inSidebar: whether the turn's latest input is a sidebar message; if not, a turn on
                the thread's messages, which posts as the team let it
     ReadWho    currentSpeaker: who wrote the sidebar message the latest input is, read again; a
                thread message steered in since leaves nobody, and the call is refused
     ReadGrant  grantedBy: a grant of post_message to this thread, in force (status granted,
                before expires_at: LiveCheck), decided by that person (ByCheck); without
                GrantCheck, the tool being on is enough. None: refused
     Post       postAsApp (or reactAsApp): out in the channel
   Timing: the reads and the post take milliseconds; a turn takes as long as it likes. A grant may
   end or be revoked between ReadGrant and Post: the post was checked against a grant in force,
   as a turn running across an ending keeps the tool (ToolGrant.tla). Left out: the length and
   files checks and the platform's answer (refusals or failures, no state), two requests at once
   and a failed read of the tools (ToolGrant.tla), personal servers (PersonalServer.tla).

   Promise: what the agent posts from a turn that answers a colleague's sidebar message, it posts
   only when that colleague granted it post_message themselves, and that grant was in force as it
   checked (SidebarGrant). Not a colleague's grant, not the team's switch, not an ended grant.

   SidebarPost.cfg checks it. SidebarPostBrokenBy.cfg is grantedBy without `decided_by`: C's
   sidebar message posts on the grant O gave. SidebarPostBrokenGrant.cfg lets the tool being on
   do: the team's switch posts from anyone's sidebar turn. SidebarPostBrokenLive.cfg counts a
   grant that was revoked or ended.

   Code (compared with this model; `npm run models -- --stamp SidebarPost` after comparing):
     src/agent/tools.js sidebarRefusal 21f64545
     src/agent/sidebar.js inSidebar 00ec286a
     src/agent/sidebar.js currentSpeaker cb219018
     src/toolrequests.js grantedBy 9db240cb
     src/toolrequests.js grantToolRequest d89ec750
     src/toolrequests.js revokeToolRequest 3171140e
*)
EXTENDS Naturals

CONSTANTS Clicks,      \* who decides: O and C, who both work the thread
          ByCheck,     \* grantedBy asks that the person the turn answers decided the grant
          GrantCheck,  \* in the sidebar, a grant is asked for at all (not only the tool being on)
          LiveCheck,   \* grantedBy counts a grant only while it is in force
          MaxTurns     \* turns, to bound the model

People == {"O", "C"}
Inputs == People \cup {"thread"}

VARIABLES status, by, ended, switched, turns, latest, has, pc, who, okAt, bad
vars == <<status, by, ended, switched, turns, latest, has, pc, who, okAt, bad>>

InForce == status = "granted" /\ ~ended

Init == /\ status = "none" /\ by = "none" /\ ended = FALSE
        /\ switched \in BOOLEAN
        /\ turns = 0 /\ latest = "none" /\ has = FALSE
        /\ pc = "idle" /\ who = "none" /\ okAt = FALSE /\ bad = FALSE

\* A new turn on input i: syncTools reads the switch and the grants.
Turn(i) == /\ turns < MaxTurns /\ pc = "idle"
           /\ turns' = turns + 1 /\ latest' = i
           /\ has' = (switched \/ InForce)
           /\ UNCHANGED <<status, by, ended, switched, pc, who, okAt, bad>>

\* A message of the thread comes into the running turn.
Steer == /\ latest \in People
         /\ latest' = "thread"
         /\ UNCHANGED <<status, by, ended, switched, turns, has, pc, who, okAt, bad>>

\* request_tool for post_message, in a sidebar turn.
Ask == /\ latest \in People /\ status = "none"
       /\ status' = "pending"
       /\ UNCHANGED <<by, ended, switched, turns, latest, has, pc, who, okAt, bad>>

\* decideTool by c, WHERE status = … with its clock.
Decide(c) ==
  \/ /\ status = "pending"
     /\ \E s \in {"granted", "denied"} : status' = s
     /\ by' = c
     /\ UNCHANGED <<ended, switched, turns, latest, has, pc, who, okAt, bad>>
  \/ /\ InForce /\ status' = "revoked"
     /\ UNCHANGED <<by, ended, switched, turns, latest, has, pc, who, okAt, bad>>

End == /\ status = "granted" /\ ~ended /\ ended' = TRUE
       /\ UNCHANGED <<status, by, switched, turns, latest, has, pc, who, okAt, bad>>

\* The turn calls post_message, which it has.
Start == /\ pc = "idle" /\ latest # "none" /\ has
         /\ pc' = "side"
         /\ UNCHANGED <<status, by, ended, switched, turns, latest, has, who, okAt, bad>>

\* inSidebar: a turn on the thread's messages posts as the team let it.
ReadSide == /\ pc = "side"
            /\ IF latest \in People
               THEN pc' = "who" /\ UNCHANGED <<who, okAt>>
               ELSE pc' = "go" /\ who' = "thread" /\ okAt' = TRUE
            /\ UNCHANGED <<status, by, ended, switched, turns, latest, has, bad>>

\* currentSpeaker, from the latest input as it is now: nobody once a thread message came in.
ReadWho == /\ pc = "who"
           /\ IF latest \in People
              THEN pc' = "grant" /\ who' = latest
              ELSE pc' = "idle" /\ UNCHANGED who
           /\ UNCHANGED <<status, by, ended, switched, turns, latest, has, okAt, bad>>

\* grantedBy: the speaker's own grant, in force. okAt is what holds, whatever the code asked.
ReadGrant ==
  LET live == IF LiveCheck THEN InForce ELSE status \in {"granted", "revoked"}
      mine == ~ByCheck \/ by = who
      ok == IF GrantCheck THEN live /\ mine ELSE TRUE
  IN /\ pc = "grant"
     /\ IF ok
        THEN pc' = "go" /\ okAt' = (InForce /\ by = who)
        ELSE pc' = "idle" /\ UNCHANGED okAt
     /\ UNCHANGED <<status, by, ended, switched, turns, latest, has, who, bad>>

\* postAsApp: out in the channel.
Post == /\ pc = "go"
        /\ pc' = "idle"
        /\ bad' = (bad \/ (who \in People /\ ~okAt))
        /\ UNCHANGED <<status, by, ended, switched, turns, latest, has, who, okAt>>

Next == (\E i \in Inputs : Turn(i)) \/ Steer \/ Ask \/ (\E c \in Clicks : Decide(c)) \/ End
        \/ Start \/ ReadSide \/ ReadWho \/ ReadGrant \/ Post

Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in {"none", "pending", "granted", "denied", "revoked"}
          /\ by \in People \cup {"none"} /\ ended \in BOOLEAN /\ switched \in BOOLEAN
          /\ turns \in 0..MaxTurns /\ latest \in Inputs \cup {"none"} /\ has \in BOOLEAN
          /\ pc \in {"idle", "side", "who", "grant", "go"}
          /\ who \in Inputs \cup {"none"} /\ okAt \in BOOLEAN /\ bad \in BOOLEAN

\* From a colleague's sidebar turn, only on their own grant, in force as it was checked.
SidebarGrant == ~bad
====
