---- MODULE AgentConnection ----
(* A person's connected agents: a disconnect ends all of a connection, whatever its client redeems
   meanwhile, and nothing else ever does. One row of `oauth_connections` per approval, which its
   code (or device sign-in) and its tokens belong to (src/oauth.js, src/connectedagents.js).
   docs/STATE-MACHINES.md, "Connected agent"; docs/models/README.md runs it.

   Ada approves a client several times, and Bo the same one (Adas, Bos: a sign-in each). One of
   Ada's is from before the migration (Old), when no connection was kept. The migration has run at
   the start, and the Worker from before still answers until Deploy. Each step is one request to D1,
   a statement or a batch, which D1 runs as one transaction:
     Approve      authorize, decideDevice: INSERT the connection and its code (or approve its device
                  row, which is a code here too)
     Redeem       redeem, for a code: INSERT the tokens for it, DELETE it
     Refresh      redeem, for a refresh token: the same
     Disconnect   endConnection: DELETE the codes of that client its person approved, and their
                  connection; its tokens and its code go with the row (ON DELETE CASCADE)
     Revoke       revoke, by the client with its refresh token: DELETE the connection; of one from
                  before, only the token
     RunOut       a code (minutes), a refresh token (30 days) or an access token (an hour) runs out,
                  and pruneOauth takes its row
     Prune        pruneOauth: DELETE the connections with nothing left
   The Worker from before, until Deploy:
     OldApprove   INSERT the code, without a connection
     OldTake      DELETE the code or refresh token RETURNING it ...
     OldIssue     ... and INSERT the tokens, without a connection. The migration's trigger
                  (oauth_tokens_before) puts them in that person's and client's connection from
                  before, and makes it where there is none

   The broken configurations take a guard away:
     AgentConnectionBroken.cfg         OneBatch = FALSE: this Worker redeems in two statements,
                                       as the one from before does
     AgentConnectionBrokenPending.cfg  Pending = FALSE: a disconnect ends tokens only
     AgentConnectionBrokenListed.cfg   AtApproval = FALSE: the connection comes with the tokens
     AgentConnectionBrokenAdopt.cfg    Adopt = FALSE: no trigger
     AgentConnectionBrokenPrune.cfg    PruneLooks = FALSE: the cron looks for tokens only
     AgentConnectionBrokenOwn.cfg      Own = FALSE: a disconnect does not ask whose it is

   Timing: when somebody disconnects, the requests of the Worker from before have ended (NoneOld).
   The list and its Disconnect come with this Worker, and a request of the other is two statements
   long. If one did come later, its tokens would be listed again (Listed does not need this).

   Left out: a second client (a disconnect asks for the codes of its own), two redemptions of one
   code at once (DeviceCode.tla), and requests of /mcp, which read the access token's row each time.

   Promises:
     Ended     what a person disconnected has no token any more, nor anything to get one with
     Kept      a sign-in ends only so, by its own person, or by its client, or as it runs out
     Listed    whatever acts as a person, or may soon, is in that person's list, and nobody else's

   Code (compared with this model; after comparing again,
   `npm run models -- --stamp AgentConnection`):
     src/oauth.js authorize 18702daf
     src/oauth.js decideDevice 475a68c2
     src/oauth.js redeem 94312aec
     src/oauth.js token 867db0bb
     src/oauth.js revoke cea07ee8
     src/oauth.js pruneOauth d988b9da
     src/connectedagents.js endConnection b54b3d3c
     src/connectedagents.js listConnections 6c13ed8d
*)
EXTENDS Naturals

CONSTANTS Adas, Bos,    \* sign-ins of one client, by person
          Old,          \* those from before the migration
          OneBatch,     \* a code goes, and its tokens come, in one batch
          Pending,      \* a disconnect ends what is not redeemed yet
          AtApproval,   \* an approval makes the connection
          Adopt,        \* tokens without a connection get the one from before
          PruneLooks,   \* the cron looks for codes too
          Own           \* a disconnect is of one's own

People == {"ada", "bo"}
Signins == Adas \cup Bos
Who(s) == IF s \in Adas THEN "ada" ELSE "bo"
\* The connections: one of each approval, and each person's from before.
Whose(c) == IF c \in People THEN c ELSE Who(c)
None == "none"

VARIABLES deployed, conns, code, codeOf, refresh, access, tokensOf, pc, approved, ended, by, out
vars == <<deployed, conns, code, codeOf, refresh, access, tokensOf, pc, approved, ended, by, out>>

Init == /\ deployed = FALSE
        /\ conns = {Who(s) : s \in Old}              \* the rows
        /\ code = [s \in Signins |-> FALSE]          \* a code not redeemed yet
        /\ codeOf = [s \in Signins |-> None]         \* the connection it is of
        /\ refresh = [s \in Signins |-> s \in Old]
        /\ access = [s \in Signins |-> s \in Old]
        /\ tokensOf = [s \in Signins |-> IF s \in Old THEN Who(s) ELSE None]
        /\ pc = [s \in Signins |-> "idle"]           \* its client's request, between two statements
        /\ approved = Old
        /\ ended = {}                                \* what a person disconnected ...
        /\ by = {}                                   \* ... and who: <<person, sign-in>>
        /\ out = {}                                  \* ran out, or given up by its client

Deploy == /\ ~deployed /\ deployed' = TRUE
          /\ UNCHANGED <<conns, code, codeOf, refresh, access, tokensOf, pc, approved, ended,
                         by, out>>

Approve(s) == /\ deployed /\ s \notin approved
              /\ approved' = approved \cup {s}
              /\ code' = [code EXCEPT ![s] = TRUE]
              /\ codeOf' = [codeOf EXCEPT ![s] = s]
              /\ conns' = IF AtApproval THEN conns \cup {s} ELSE conns
              /\ UNCHANGED <<deployed, refresh, access, tokensOf, pc, ended, by, out>>

OldApprove(s) == /\ ~deployed /\ s \notin approved
                 /\ approved' = approved \cup {s}
                 /\ code' = [code EXCEPT ![s] = TRUE]
                 /\ UNCHANGED <<deployed, conns, codeOf, refresh, access, tokensOf, pc, ended,
                                by, out>>

\* The tokens' INSERT for connection c (None: the trigger's), as conns, refresh, access, tokensOf.
Issued(s, c) == LET of == IF c # None THEN c ELSE IF Adopt THEN Who(s) ELSE None
                IN /\ conns' = IF of = None THEN conns ELSE conns \cup {of}
                   /\ tokensOf' = [tokensOf EXCEPT ![s] = of]
                   /\ refresh' = [refresh EXCEPT ![s] = TRUE]
                   /\ access' = [access EXCEPT ![s] = TRUE]

Redeem(s) == /\ deployed /\ OneBatch /\ code[s]
             /\ code' = [code EXCEPT ![s] = FALSE]
             /\ Issued(s, codeOf[s])
             /\ UNCHANGED <<deployed, codeOf, pc, approved, ended, by, out>>

Refresh(s) == /\ deployed /\ OneBatch /\ refresh[s]
              /\ Issued(s, tokensOf[s])
              /\ UNCHANGED <<deployed, code, codeOf, pc, approved, ended, by, out>>

OldTake(s) == /\ (deployed => ~OneBatch) /\ pc[s] = "idle" /\ (code[s] \/ refresh[s])
              /\ pc' = [pc EXCEPT ![s] = IF deployed THEN "issue" ELSE "oldIssue"]
              /\ code' = [code EXCEPT ![s] = FALSE]
              /\ refresh' = [refresh EXCEPT ![s] = FALSE]
              /\ UNCHANGED <<deployed, conns, codeOf, access, tokensOf, approved, ended, by, out>>

OldIssue(s) == /\ pc[s] # "idle" /\ pc' = [pc EXCEPT ![s] = "idle"]
               /\ Issued(s, None)
               /\ UNCHANGED <<deployed, code, codeOf, approved, ended, by, out>>

NoneOld == \A s \in Signins : pc[s] # "oldIssue"

Tokens(s) == refresh[s] \/ access[s]

\* What `c` has goes with its row: its tokens and, unless Pending is off, its code.
Ends(c, codes) ==
  LET gone(s) == tokensOf[s] = c
      pend(s) == Pending /\ code[s] /\ (codeOf[s] = c \/ s \in codes)
  IN /\ conns' = conns \ {c}
     /\ refresh' = [s \in Signins |-> refresh[s] /\ ~gone(s)]
     /\ access' = [s \in Signins |-> access[s] /\ ~gone(s)]
     /\ code' = [s \in Signins |-> code[s] /\ ~pend(s)]

Disconnect(p, c) ==
  /\ deployed /\ NoneOld /\ c \in conns /\ (Own => Whose(c) = p)
  /\ LET mine == {s \in Signins : Who(s) = p}
         \* What the person means: all that this connection is, also while its client redeems it,
         \* and what else they approved.
         all == {s \in Signins : \/ tokensOf[s] = c /\ (Tokens(s) \/ pc[s] # "idle")
                                 \/ codeOf[s] = c
                                 \/ s \in mine /\ code[s]}
     IN /\ Ends(c, mine)
        /\ ended' = ended \cup all
        /\ by' = by \cup {<<p, s>> : s \in all}
  /\ UNCHANGED <<deployed, codeOf, tokensOf, pc, approved, out>>

Revoke(s) == /\ deployed /\ refresh[s]
             /\ IF tokensOf[s] \in People
                  THEN refresh' = [refresh EXCEPT ![s] = FALSE] /\ UNCHANGED <<conns, access, code>>
                  ELSE Ends(tokensOf[s], {})
             /\ out' = out \cup {s}
             /\ UNCHANGED <<deployed, codeOf, tokensOf, pc, approved, ended, by>>

RunOut(s) == /\ \/ code[s] /\ code' = [code EXCEPT ![s] = FALSE] /\ out' = out \cup {s}
                   /\ UNCHANGED <<refresh, access>>
                \/ refresh[s] /\ refresh' = [refresh EXCEPT ![s] = FALSE] /\ out' = out \cup {s}
                   /\ UNCHANGED <<code, access>>
                \/ access[s] /\ access' = [access EXCEPT ![s] = FALSE]
                   /\ UNCHANGED <<code, refresh, out>>
             /\ UNCHANGED <<deployed, conns, codeOf, tokensOf, pc, approved, ended, by>>

\* A connection deleted here takes along what is still of it, as any does.
Prune == LET left(c) == \E s \in Signins : \/ Tokens(s) /\ tokensOf[s] = c
                                           \/ PruneLooks /\ code[s] /\ codeOf[s] = c
             gone == {c \in conns : ~left(c)}
         IN /\ deployed /\ gone # {}
            /\ conns' = conns \ gone
            /\ code' = [s \in Signins |-> code[s] /\ codeOf[s] \notin gone]
            /\ UNCHANGED <<deployed, codeOf, refresh, access, tokensOf, pc, approved, ended,
                           by, out>>

Next == \/ Deploy \/ Prune
        \/ \E s \in Signins : \/ Approve(s) \/ Redeem(s) \/ Refresh(s) \/ Revoke(s) \/ RunOut(s)
                              \/ OldApprove(s) \/ OldTake(s) \/ OldIssue(s)
        \/ \E p \in People, c \in conns : Disconnect(p, c)

Spec == Init /\ [][Next]_vars

TypeOK == /\ conns \subseteq (Signins \cup People)
          /\ codeOf \in [Signins -> Signins \cup {None}]
          /\ tokensOf \in [Signins -> Signins \cup People \cup {None}]
          /\ pc \in [Signins -> {"idle", "issue", "oldIssue"}]
          /\ ended \subseteq approved /\ out \subseteq approved

Ended == \A s \in ended : ~Tokens(s) /\ ~code[s]
Kept == /\ \A w \in by : w[1] = Who(w[2])
        /\ \A s \in approved : s \in ended \/ s \in out \/ pc[s] # "idle" \/ code[s] \/ refresh[s]
Listed == \A s \in Signins :
            /\ Tokens(s) => tokensOf[s] \in conns /\ Whose(tokensOf[s]) = Who(s)
            /\ (code[s] /\ codeOf[s] # None) => codeOf[s] \in conns
====
