---- MODULE TopicReview ----
(* The knowledge-base agent's review of a draft the cron wrote: its start from the cron's write,
   asked again until the agent took it, and the session's write, of drafts only.
   src/topicreviews.js `runReviews` (with `startReview` and `submit`) and `sweepReviews`;
   src/agent/topicreview.js `topicReview` (the session and its prompt, once: pi-durable-extras'
   `dreams`, as DreamStart.tla checks it); src/agent/kbwrite.js `writeKnowledge` with `review`
   (`reviewProblem` in each clone, the `base` check, the push retried from a fresh clone).
   docs/STATE-MACHINES.md, "Topic review"; `npm run models` checks it.

   One done row of topic_writes (a draft the cron wrote, D), and a confirmed topic beside it (S).
   Cron runs, two at once, MaxRounds in all, each:
     Begin      the sweep's list: the open rows not submitted yet (with Again; none without)
     SweepAsk   one of them asked again (`submit`): the agent takes it, or does not answer (a
                failure, kept as the row's error)
     Start      the start, with Guard: the row inserted in one statement with the check that the
                write has none (INSERT … SELECT … WHERE NOT EXISTS). Without Guard, the check and
                the insert are two statements (Start, then Insert), as a SELECT before an INSERT
     Submit     the new row handed to the agent, which takes it or does not answer
     Die        the run dies at any step (the isolate goes away): what it did stays
   The review's session (once a row is taken), a read and one write:
     Read       git_read of a file, D or S: its blob (`ver`) and status
     Clone      kbwrite's fresh clone, and the checks on what it holds: the `base` the agent read
                (with Where "clone" or "none"), and the file a draft (`reviewProblem`, Where
                "clone"). Where "read" is the check done on what the agent read instead (a tool
                that looked first, or the prompt), and the write made unconditionally.
                The check on KB monitors before push is a no-op on reviews (areas/ only).
     Push       the commit lands while the remote is the clone's; else the push is rejected and
                the write starts again from a fresh clone (Clone)
   Confirm      a follow's confirmation of D (stage 3, conditional itself: TopicConfirm.tla), at
                any time, once.
   The session's kb_write calls, two at once (the model may call it twice in one turn), each:
     WClaim     with OneClaim, `claimReviewWrite`: the row's `writing` set in one statement, only
                while it has no commit and no other claim; else refused. Without it, as
                `reviewRefusal` alone: no commit recorded yet (read), then on
     WWrite     the commit lands, or nothing does (a 409, a refusal: fails, at most MaxFail)
     WRecord    `recordReviewWrite`: the commit on the row, where it has none. A call that dies
                after its commit landed records nothing and keeps its claim (no step)
     WRelease   nothing landed: the claim goes (`releaseReviewWrite`)
   The files each commit writes are the Read, Clone and Push above.

   Timing: none assumed. Left out: the timeout (MAX_REVIEW_MS ends a row whatever it is), a
   removal's write (it starts no review), and the reset of the stale answers after it ended.

   Promises: one review per write (OneReview); once every run is done and one began after the
   last failure, the review is taken (AllIn); the session writes nothing but drafts: no commit
   of it lands on a file that is not a draft just before it (DraftsOnly); and a review is one
   commit (OneCommit).

   Code (compared with this model; `npm run models -- --stamp TopicReview` after comparing):
     src/topicreviews.js runReviews de8f7cc1
     src/topicreviews.js startReview 3ce241a7
     src/topicreviews.js submit d9d2b824
     src/topicreviews.js sweepReviews dd6db98d
     src/agent/topicreview.js topicReview ade4f757
     src/agent/topicreview.js claimReviewWrite 6b235cc9
     src/agent/topicreview.js releaseReviewWrite b1559b34
     src/agent/topicreview.js recordReviewWrite 639b14f5
     src/agent/kbwrite.js reviewProblem a10240ad
     src/agent/kbwrite.js writeKnowledge 24eec5c1
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs,       \* cron runs at once
          MaxRounds,  \* cron runs in all
          MaxFail,    \* failures in all: an ask not answered, a run that dies
          Guard,      \* the row inserted with the check that there is none, in one statement
          Again,      \* the sweep asks an unsubmitted row again
          OneClaim,   \* a kb_write claims the review's one write before it, conditionally
          Where       \* "clone": base and draft checked in kbwrite's clone; "read": the draft
                      \* checked on the agent's read, written unconditionally; "none": base only

Files == {"D", "S"}
MaxRows == 2
MaxVer == 4
RowIds == 1..MaxRows
Writes == {"k1", "k2"}

VARIABLES rows, submitted, pc, todo, seen, mine, rounds, fails, owed,
          status, ver, apc, rf, rv, rs, cv, bad, confirms,
          wpc, claimed, recorded, commits
vars == <<rows, submitted, pc, todo, seen, mine, rounds, fails, owed,
          status, ver, apc, rf, rv, rs, cv, bad, confirms,
          wpc, claimed, recorded, commits>>

Init == /\ rows = 0 /\ submitted = [r \in RowIds |-> FALSE]
        /\ pc = [p \in Runs |-> "idle"] /\ todo = [p \in Runs |-> {}]
        /\ seen = [p \in Runs |-> FALSE] /\ mine = [p \in Runs |-> 0]
        /\ rounds = 0 /\ fails = 0 /\ owed = FALSE
        /\ status = [f \in Files |-> IF f = "D" THEN "draft" ELSE "confirmed"]
        /\ ver = [f \in Files |-> 1]
        /\ apc = "idle" /\ rf = "D" /\ rv = 0 /\ rs = "draft" /\ cv = 0
        /\ bad = FALSE /\ confirms = 0
        /\ wpc = [k \in Writes |-> "idle"] /\ claimed = FALSE /\ recorded = FALSE /\ commits = 0

Agent == <<status, ver, apc, rf, rv, rs, cv, bad, confirms, wpc, claimed, recorded, commits>>
Busy == {"sweep", "check", "insert", "submit"}

\* A cron run starts: the sweep first, its list the open rows not taken.
Begin(p) == /\ pc[p] \in {"idle", "done"} /\ rounds < MaxRounds
            /\ rounds' = rounds + 1 /\ owed' = FALSE
            /\ pc' = [pc EXCEPT ![p] = "sweep"]
            /\ todo' = [todo EXCEPT ![p] = IF Again THEN {r \in 1..rows : ~submitted[r]} ELSE {}]
            /\ UNCHANGED <<rows, submitted, seen, mine, fails, Agent>>

\* The agent asked: it takes the row, or does not answer (the row keeps the error, open).
Ask(r) == \/ submitted' = [submitted EXCEPT ![r] = TRUE] /\ UNCHANGED <<fails, owed>>
          \/ fails < MaxFail /\ fails' = fails + 1 /\ owed' = TRUE /\ UNCHANGED submitted

SweepAsk(p) == /\ pc[p] = "sweep" /\ todo[p] # {}
               /\ \E r \in todo[p] : /\ todo' = [todo EXCEPT ![p] = @ \ {r}]
                                     /\ IF submitted[r] THEN UNCHANGED <<submitted, fails, owed>>
                                        ELSE Ask(r)
               /\ UNCHANGED <<rows, pc, seen, mine, rounds, Agent>>

SweepDone(p) == /\ pc[p] = "sweep" /\ todo[p] = {} /\ pc' = [pc EXCEPT ![p] = "check"]
                /\ UNCHANGED <<rows, submitted, todo, seen, mine, rounds, fails, owed, Agent>>

\* The start: with Guard one statement, the insert only where the write has no row.
Start(p) == /\ pc[p] = "check"
            /\ IF Guard
                 THEN IF rows = 0
                        THEN /\ rows' = 1 /\ mine' = [mine EXCEPT ![p] = 1]
                             /\ pc' = [pc EXCEPT ![p] = "submit"] /\ UNCHANGED seen
                        ELSE /\ pc' = [pc EXCEPT ![p] = "done"] /\ UNCHANGED <<rows, mine, seen>>
                 ELSE /\ seen' = [seen EXCEPT ![p] = (rows = 0)]
                      /\ pc' = [pc EXCEPT ![p] = "insert"] /\ UNCHANGED <<rows, mine>>
            /\ UNCHANGED <<submitted, todo, rounds, fails, owed, Agent>>

\* Without Guard: the insert after the check, of what the check saw.
Insert(p) == /\ pc[p] = "insert"
             /\ IF seen[p] /\ rows < MaxRows
                  THEN /\ rows' = rows + 1 /\ mine' = [mine EXCEPT ![p] = rows + 1]
                       /\ pc' = [pc EXCEPT ![p] = "submit"]
                  ELSE /\ pc' = [pc EXCEPT ![p] = "done"] /\ UNCHANGED <<rows, mine>>
             /\ UNCHANGED <<submitted, todo, seen, rounds, fails, owed, Agent>>

Submit(p) == /\ pc[p] = "submit" /\ pc' = [pc EXCEPT ![p] = "done"]
             /\ Ask(mine[p])
             /\ UNCHANGED <<rows, todo, seen, mine, rounds, Agent>>

Die(p) == /\ pc[p] \in Busy /\ fails < MaxFail
          /\ fails' = fails + 1 /\ owed' = TRUE /\ pc' = [pc EXCEPT ![p] = "done"]
          /\ UNCHANGED <<rows, submitted, todo, seen, mine, rounds, Agent>>

Cron == <<rows, submitted, pc, todo, seen, mine, rounds, fails, owed>>
Calls == <<wpc, claimed, recorded, commits>>
Files0 == <<status, ver, apc, rf, rv, rs, cv, bad, confirms>>

\* A kb_write of the session: with OneClaim the conditional claim, else the read of the record.
WClaim(k) == /\ wpc[k] = "idle" /\ \E r \in 1..rows : submitted[r]
             /\ IF OneClaim
                  THEN IF ~claimed /\ ~recorded
                         THEN claimed' = TRUE /\ wpc' = [wpc EXCEPT ![k] = "write"]
                         ELSE wpc' = [wpc EXCEPT ![k] = "refused"] /\ UNCHANGED claimed
                  ELSE /\ wpc' = [wpc EXCEPT ![k] = IF recorded THEN "refused" ELSE "write"]
                       /\ UNCHANGED claimed
             /\ UNCHANGED <<Cron, Files0, recorded, commits>>

\* The write: its commit lands, or nothing does.
WWrite(k) == /\ wpc[k] = "write"
             /\ \/ commits' = commits + 1 /\ wpc' = [wpc EXCEPT ![k] = "record"]
                   /\ UNCHANGED <<fails, owed>>
                \/ fails < MaxFail /\ fails' = fails + 1 /\ wpc' = [wpc EXCEPT ![k] = "release"]
                   /\ UNCHANGED <<commits, owed>>
             /\ UNCHANGED <<rows, submitted, pc, todo, seen, mine, rounds, Files0, claimed,
                            recorded>>

WRecord(k) == /\ wpc[k] = "record" /\ recorded' = TRUE /\ wpc' = [wpc EXCEPT ![k] = "done"]
              /\ UNCHANGED <<Cron, Files0, claimed, commits>>

WRelease(k) == /\ wpc[k] = "release" /\ wpc' = [wpc EXCEPT ![k] = "done"]
               /\ claimed' = (claimed /\ ~OneClaim)
               /\ UNCHANGED <<Cron, Files0, recorded, commits>>

\* The session reads a file (git_read): its blob and status.
Read == /\ apc = "idle" /\ \E r \in 1..rows : submitted[r]
        /\ \E f \in Files : /\ rf' = f /\ rv' = ver[f] /\ rs' = status[f]
                            /\ apc' = IF Where = "read" /\ status[f] # "draft" THEN "refused"
                                      ELSE "clone"
        /\ UNCHANGED <<Cron, status, ver, cv, bad, confirms, Calls>>

\* kbwrite's fresh clone, and what it checks there.
Clone == /\ apc = "clone"
         /\ cv' = ver[rf]
         /\ apc' = CASE Where = "clone" -> IF rv = ver[rf] /\ status[rf] = "draft"
                                             THEN "push" ELSE "refused"
                     [] Where = "none" -> IF rv = ver[rf] THEN "push" ELSE "refused"
                     [] OTHER -> "push"
         /\ UNCHANGED <<Cron, status, ver, rf, rv, rs, bad, confirms, Calls>>

\* The push: lands while the remote is the clone's, else rejected and done again from a clone.
Push == /\ apc = "push" /\ ver[rf] < MaxVer
        /\ IF ver[rf] = cv
             THEN /\ bad' = (bad \/ status[rf] # "draft")
                  /\ ver' = [ver EXCEPT ![rf] = @ + 1]
                  /\ status' = [status EXCEPT ![rf] = "draft"]
                  /\ apc' = "done"
             ELSE /\ apc' = "clone" /\ UNCHANGED <<bad, ver, status>>
        /\ UNCHANGED <<Cron, rf, rv, rs, cv, confirms, Calls>>

\* A follow's confirmation of the draft, conditional itself.
Confirm == /\ confirms < 1 /\ status["D"] = "draft" /\ ver["D"] < MaxVer
           /\ status' = [status EXCEPT !["D"] = "confirmed"] /\ ver' = [ver EXCEPT !["D"] = @ + 1]
           /\ confirms' = confirms + 1
           /\ UNCHANGED <<Cron, apc, rf, rv, rs, cv, bad, Calls>>

Next == \/ \E p \in Runs : Begin(p) \/ SweepAsk(p) \/ SweepDone(p) \/ Start(p) \/ Insert(p)
                            \/ Submit(p) \/ Die(p)
        \/ Read \/ Clone \/ Push \/ Confirm
        \/ \E k \in Writes : WClaim(k) \/ WWrite(k) \/ WRecord(k) \/ WRelease(k)

Spec == Init /\ [][Next]_vars

TypeOK == /\ rows \in 0..MaxRows /\ fails \in 0..MaxFail /\ rounds \in 0..MaxRounds
          /\ \A f \in Files : status[f] \in {"draft", "confirmed"} /\ ver[f] \in 1..MaxVer
          /\ apc \in {"idle", "clone", "push", "done", "refused"}

\* One review per change.
OneReview == rows <= 1
\* Asked again until it is in: every run done, one begun after the last failure.
Quiet == \A p \in Runs : pc[p] \in {"idle", "done"}
AllIn == (Quiet /\ ~owed /\ rounds > 0) => rows >= 1 /\ \A r \in 1..rows : submitted[r]
\* The session writes nothing but drafts: never over a confirmed file.
DraftsOnly == ~bad
\* A review is one commit.
OneCommit == commits <= 1
====
