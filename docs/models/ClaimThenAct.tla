---- MODULE ClaimThenAct ----
(* Confirming a channel request or a membership request: claim it, then act, then say what came
   of it. `confirmRequest` in src/admin.js (the channel is assigned or shared, `assign`) and
   `confirmMemberRequest` (the person is added, `addMember`) take the same steps on their own
   tables, `channel_requests` and `member_requests`; one model stands for both. The requests here
   are those of one key (a channel and a team, a team and an address), in the order they were made.
   docs/STATE-MACHINES.md, "Channel request" and "Membership request"; docs/models/README.md.

   A confirm (two at once: two people, or one clicking twice) is these steps, each one D1
   statement, one batch or one call. Guard = "sql" is the code as it is; Guard = "read" and no
   Sweep are the code before it (ClaimThenActBroken.cfg):
     Read     openRequest: SELECT the request, refused unless open
     Claim    claimRequest: UPDATE status = 'confirmed' WHERE id AND status = 'open'
     Act      assign / addMember: the action, which is done (`done`), or throws before or
              after it took effect
     Record   recordOutcome: UPDATE outcome WHERE id (it went through)
     Settle   reopenRequest / reopenMemberRequest (it threw): one batch, each statement WHERE id
              AND status = 'confirmed' AND outcome IS NULL: the outcome if the action is done
              (looked up in SQL), else UPDATE OR IGNORE open, else withdrawn    [Guard = "sql"]
     Check    before: assigned / onTeam, SELECT whether the action is done      [Guard = "read"]
     Reopen1  before: UPDATE OR IGNORE status = 'open' WHERE confirmed          [Guard # "sql"]
     Reopen2  before: UPDATE status = 'withdrawn' WHERE confirmed
   Besides them: a new request (createRequest: SELECT whether it is done, then INSERT ON CONFLICT
   DO NOTHING), a decline or withdrawal (UPDATE WHERE open), the action taken directly on the
   team's page (addMember, then settleMemberRequests, as assign's settleRequests: UPDATE every open
   one to confirmed), and, with Sweep, the cron's `sweepClaims` / `sweepMemberClaims`, which
   settles a claim whose confirm never said what came of it (Settle again). A confirm or the direct
   action may die between any two steps (`Die`: the isolate goes, or a statement fails with D1
   overloaded and nothing catches it), MaxDie times in all. What assign and addMember do inside
   (rules, shares, queued moves, the people row) is one step here, `done`.

   Timing: a confirm takes seconds; the sweep takes only claims decided over CLAIM_MS (fifteen
   minutes) ago, by which time their confirm has finished or died (Timing). Everything else may
   interleave in any order: two people act within the same seconds.

   Left out: a request made just as the action is taken directly (createRequest's SELECT, then the
   action and its settling, then the INSERT) is open with its action done, and so is one whose
   direct action died before it settled them; neither is a confirm's doing, and the request's page
   shows it (`member`, the channel's teams). NoReopenDone is about the confirm's own reopening.

   Promises:
     OneOpen          at most one open request per key (the partial unique index; a reopen
                      that would break it is ignored, not thrown).
     ConfirmedIsDone  once nothing runs and no claim waits for the sweep, a confirmed request
                      has its action done and says what came of it: never confirmed with nothing
                      done.
     NoReopenDone     a request is never opened again when its action is done.
     ActsOnClaim      a confirm acts only on the request it holds confirmed.

   Code (compared with this model; `npm run models -- --stamp ClaimThenAct` after comparing again):
     src/requests.js createRequest 30a49f03
     src/requests.js closeRequest 2d33f571
     src/requests.js claimRequest 2b48e62e
     src/requests.js recordOutcome cc1ed716
     src/requests.js reopenRequest 72c9dc33
     src/requests.js settleRequests 7001824e
     src/requests.js sweepClaims ca7d7d00
     src/memberrequests.js createMemberRequest 0d06892b
     src/memberrequests.js closeMemberRequest 19d4f965
     src/memberrequests.js claimMemberRequest b01ae9bf
     src/memberrequests.js recordMemberOutcome 939d4603
     src/memberrequests.js reopenMemberRequest f10fabe8
     src/memberrequests.js settleMemberRequests 5406c37d
     src/memberrequests.js sweepMemberClaims eb6b85c3
     src/admin.js confirmRequest 60e48236
     src/admin.js confirmMemberRequest 26614f4d
     src/admin.js addMemberSettling 96e4a3ad
*)
EXTENDS Naturals, FiniteSets

CONSTANTS N,          \* requests that may be made, one after another
          Confirmers, \* confirms that may run, at once
          MaxDie,     \* confirms or direct actions that die half way, in all
          Guard,      \* after a failed action: "sql" (Settle checks it), "read" (Check, then
                      \* Reopen), "none" (Reopen without looking)
          Ignore,     \* the reopen is UPDATE OR IGNORE (else it throws on a newer open one)
          Sweep,      \* the cron settles claims whose confirm did not finish
          Timing      \* the sweep takes only claims older than any confirm runs

Reqs == 1..N
Live == {"claim", "act", "check", "record", "reopen1", "reopen2", "settle"}
Stopped == {"idle", "end", "dead"}

VARIABLES status, outcome, done, created, cpc, pc, tgt, dpc, dies, swept, reopenedDone,
          actedUnclaimed
vars == <<status, outcome, done, created, cpc, pc, tgt, dpc, dies, swept, reopenedDone,
          actedUnclaimed>>

Init == /\ status = [r \in Reqs |-> "none"] /\ outcome = [r \in Reqs |-> FALSE]
        /\ done = FALSE /\ created = 0 /\ cpc = "idle"
        /\ pc = [c \in Confirmers |-> "idle"] /\ tgt = [c \in Confirmers |-> 1]
        /\ dpc = "idle" /\ dies = 0 /\ swept = [r \in Reqs |-> FALSE] /\ reopenedDone = FALSE /\ actedUnclaimed = FALSE

OpenOther(r) == \E s \in Reqs : s # r /\ status[s] = "open"

\* createRequest / createMemberRequest: refused when done (SELECT), then INSERT ... ON CONFLICT
\* DO NOTHING, which the partial unique index turns away while another is open.
CreateCheck == /\ cpc = "idle" /\ created < N /\ ~done
               /\ cpc' = "insert"
               /\ UNCHANGED <<status, outcome, done, created, pc, tgt, dpc, dies, swept, reopenedDone, actedUnclaimed>>
CreateInsert == /\ cpc = "insert"
                /\ IF \E s \in Reqs : status[s] = "open"
                     THEN UNCHANGED <<status, created>>
                     ELSE /\ status' = [status EXCEPT ![created + 1] = "open"]
                          /\ created' = created + 1
                /\ cpc' = "idle"
                /\ UNCHANGED <<outcome, done, pc, tgt, dpc, dies, swept, reopenedDone, actedUnclaimed>>

\* closeRequest / closeMemberRequest: declined or withdrawn, WHERE status = 'open'.
Decline(r) == /\ status[r] = "open"
              /\ status' = [status EXCEPT ![r] = "declined"]
              /\ UNCHANGED <<outcome, done, created, cpc, pc, tgt, dpc, dies, swept, reopenedDone, actedUnclaimed>>

\* addMemberSettling (and assign's settleRequests): the action, then the open ones confirmed.
DirectAct == /\ dpc = "idle"
             /\ done' = TRUE /\ dpc' = "settle"
             /\ UNCHANGED <<status, outcome, created, cpc, pc, tgt, dies, swept, reopenedDone, actedUnclaimed>>
DirectSettle == /\ dpc = "settle"
                /\ status' = [r \in Reqs |-> IF status[r] = "open" THEN "confirmed" ELSE status[r]]
                /\ outcome' = [r \in Reqs |-> IF status[r] = "open" THEN TRUE ELSE outcome[r]]
                /\ dpc' = "end"
                /\ UNCHANGED <<done, created, cpc, pc, tgt, dies, swept, reopenedDone, actedUnclaimed>>
DirectDie == /\ dpc = "settle" /\ dies < MaxDie
             /\ dpc' = "dead" /\ dies' = dies + 1
             /\ UNCHANGED <<status, outcome, done, created, cpc, pc, tgt, swept, reopenedDone, actedUnclaimed>>

\* openRequest: the request as the page asks to confirm it, open.
Read(c) == /\ pc[c] = "idle"
           /\ \E r \in Reqs : /\ status[r] = "open"
                              /\ tgt' = [tgt EXCEPT ![c] = r]
           /\ pc' = [pc EXCEPT ![c] = "claim"]
           /\ UNCHANGED <<status, outcome, done, created, cpc, dpc, dies, swept, reopenedDone, actedUnclaimed>>

\* claimRequest: UPDATE ... SET status = 'confirmed' WHERE id = ? AND status = 'open'.
Claim(c) == /\ pc[c] = "claim"
            /\ LET r == tgt[c] IN
                 IF status[r] = "open"
                   THEN /\ status' = [status EXCEPT ![r] = "confirmed"]
                        /\ swept' = [swept EXCEPT ![r] = FALSE]
                        /\ pc' = [pc EXCEPT ![c] = "act"]
                   ELSE /\ pc' = [pc EXCEPT ![c] = "end"]     \* 409, decided meanwhile
                        /\ UNCHANGED <<status, swept>>
            /\ UNCHANGED <<outcome, done, created, cpc, tgt, dpc, dies, reopenedDone, actedUnclaimed>>

AfterFail == CASE Guard = "sql" -> "settle" [] Guard = "read" -> "check" [] OTHER -> "reopen1"

\* assign / addMember: done, or it throws before or after the action took effect. (It answers
\* !res.ok, and the confirm opens the request again, only before doing anything, for a team that is
\* gone, whose requests go with it: ON DELETE CASCADE. The model leaves that out.)
Act(c) == /\ pc[c] = "act"
          /\ actedUnclaimed' = (actedUnclaimed \/ status[tgt[c]] # "confirmed")
          /\ \/ /\ done' = TRUE /\ pc' = [pc EXCEPT ![c] = "record"]               \* ok
             \/ /\ UNCHANGED done /\ pc' = [pc EXCEPT ![c] = AfterFail]            \* throws
             \/ /\ done' = TRUE /\ pc' = [pc EXCEPT ![c] = AfterFail]              \* throws after
          /\ UNCHANGED <<status, outcome, created, cpc, tgt, dpc, dies, swept, reopenedDone>>

\* assigned / onTeam, in the catch: done, so record it; else open it again.
Check(c) == /\ pc[c] = "check"
            /\ pc' = [pc EXCEPT ![c] = IF done THEN "record" ELSE "reopen1"]
            /\ UNCHANGED <<status, outcome, done, created, cpc, tgt, dpc, dies, swept, reopenedDone, actedUnclaimed>>

\* recordOutcome: UPDATE ... SET outcome = ? WHERE id = ?.
Record(c) == /\ pc[c] = "record"
             /\ outcome' = [outcome EXCEPT ![tgt[c]] = TRUE]
             /\ pc' = [pc EXCEPT ![c] = "end"]
             /\ UNCHANGED <<status, done, created, cpc, tgt, dpc, dies, swept, reopenedDone, actedUnclaimed>>

\* reopenRequest, its first statement: UPDATE OR IGNORE ... SET status = 'open' WHERE id = ? AND
\* status = 'confirmed'. A newer open one makes it a unique violation: ignored, or thrown.
Reopen1(c) == /\ pc[c] = "reopen1"
              /\ LET r == tgt[c] IN
                   IF status[r] = "confirmed" /\ OpenOther(r)
                     THEN /\ pc' = [pc EXCEPT ![c] = IF Ignore THEN "reopen2" ELSE "dead"]
                          /\ UNCHANGED <<status, reopenedDone>>
                     ELSE IF status[r] = "confirmed"
                       THEN /\ status' = [status EXCEPT ![r] = "open"]
                            /\ reopenedDone' = (reopenedDone \/ done)
                            /\ pc' = [pc EXCEPT ![c] = "reopen2"]
                       ELSE /\ pc' = [pc EXCEPT ![c] = "reopen2"]
                            /\ UNCHANGED <<status, reopenedDone>>
              /\ UNCHANGED <<outcome, done, created, cpc, tgt, dpc, dies, swept, actedUnclaimed>>

\* reopenRequest, its second: UPDATE ... SET status = 'withdrawn' WHERE id = ? AND status = 'confirmed'.
Reopen2(c) == /\ pc[c] = "reopen2"
              /\ LET r == tgt[c] IN
                   IF status[r] = "confirmed"
                     THEN /\ status' = [status EXCEPT ![r] = "withdrawn"]
                          /\ outcome' = [outcome EXCEPT ![r] = FALSE]
                     ELSE UNCHANGED <<status, outcome>>
              /\ pc' = [pc EXCEPT ![c] = "end"]
              /\ UNCHANGED <<done, created, cpc, tgt, dpc, dies, swept, reopenedDone, actedUnclaimed>>

\* reopenRequest / reopenMemberRequest (Guard = "sql"): one batch, each statement WHERE
\* id = ? AND status = 'confirmed' AND outcome IS NULL, and the action looked up in SQL:
\* done: the outcome; not done: UPDATE OR IGNORE open; still confirmed: withdrawn. Without
\* Ignore, a newer open request makes the batch throw: nothing changes. TRUE when it threw.
Throws(r) == status[r] = "confirmed" /\ ~outcome[r] /\ ~done /\ OpenOther(r) /\ ~Ignore
SettleClaim(r) ==
  IF status[r] = "confirmed" /\ ~outcome[r] /\ ~Throws(r)
    THEN IF done
           THEN /\ outcome' = [outcome EXCEPT ![r] = TRUE] /\ UNCHANGED status
           ELSE /\ status' = [status EXCEPT ![r] = IF OpenOther(r) THEN "withdrawn" ELSE "open"]
                /\ UNCHANGED outcome
    ELSE UNCHANGED <<status, outcome>>

Settle(c) == /\ pc[c] = "settle"
             /\ SettleClaim(tgt[c])
             /\ pc' = [pc EXCEPT ![c] = IF Throws(tgt[c]) THEN "dead" ELSE "end"]
             /\ UNCHANGED <<done, created, cpc, tgt, dpc, dies, swept, reopenedDone, actedUnclaimed>>

\* The isolate goes, or a statement throws (D1 overloaded) where nothing catches it.
Die(c) == /\ pc[c] \in Live /\ dies < MaxDie
          /\ pc' = [pc EXCEPT ![c] = "dead"] /\ dies' = dies + 1
          /\ UNCHANGED <<status, outcome, done, created, cpc, tgt, dpc, swept, reopenedDone, actedUnclaimed>>

\* sweepClaims / sweepMemberClaims, in the cron: the confirmed ones without an outcome, decided
\* over CLAIM_MS ago, settled as their confirm would have (`swept`: the sweep ran on it since its
\* claim; the next runs do the same).
Running(r) == \E c \in Confirmers : tgt[c] = r /\ pc[c] \in Live
SweepDue(r) == Sweep /\ status[r] = "confirmed" /\ ~outcome[r] /\ (Timing => ~Running(r))
SweepClaim(r) == /\ SweepDue(r)
                 /\ SettleClaim(r)
                 /\ swept' = [swept EXCEPT ![r] = TRUE]
                 /\ UNCHANGED <<done, created, cpc, pc, tgt, dpc, dies, reopenedDone, actedUnclaimed>>

Next == \/ CreateCheck \/ CreateInsert \/ DirectAct \/ DirectSettle \/ DirectDie
        \/ \E r \in Reqs : Decline(r) \/ SweepClaim(r)
        \/ \E c \in Confirmers : Read(c) \/ Claim(c) \/ Act(c) \/ Check(c) \/ Record(c)
                                 \/ Reopen1(c) \/ Reopen2(c) \/ Settle(c) \/ Die(c)

Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in [Reqs -> {"none", "open", "confirmed", "declined", "withdrawn"}]
          /\ outcome \in [Reqs -> BOOLEAN] /\ done \in BOOLEAN /\ created \in 0..N
          /\ pc \in [Confirmers -> Live \cup Stopped] /\ tgt \in [Confirmers -> Reqs]
          /\ dpc \in {"idle", "settle", "end", "dead"} /\ dies \in 0..MaxDie
          /\ swept \in [Reqs -> BOOLEAN]

OneOpen == Cardinality({r \in Reqs : status[r] = "open"}) <= 1

Quiet == /\ \A c \in Confirmers : pc[c] \in Stopped
         /\ dpc \in {"idle", "end", "dead"}
         /\ \A r \in Reqs : SweepDue(r) => swept[r]

ConfirmedIsDone == Quiet => \A r \in Reqs : status[r] = "confirmed" => done /\ outcome[r]

NoReopenDone == ~reopenedDone

ActsOnClaim == ~actedUnclaimed
====
