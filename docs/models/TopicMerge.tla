---- MODULE TopicMerge ----
(* A merge of a topic into one beside it in another team's knowledge base: two writes, one per
   knowledge base, with each one's compile, an older commit's compile, the cron, a person's follow
   and a write of the target by someone else at once. src/topicsapi.js `mergeArea` and
   `mergeAcross` (its row of topic_merges, the two conditional writes, `finishStatements` and
   MERGE_HOLDS); src/follows.js FOLLOWABLE_TOPIC (a follow's insert); src/areas.js `topicRewrites`
   and `areaStatements` (the compile's batch, as TopicMoves.tla checks it); src/agent/kbwrite.js
   `writeKnowledge` (a change with a `base` is written only over that blob, a 409 otherwise).
   docs/STATE-MACHINES.md, "Topic merges"; docs/models/README.md runs it.

   Team F's knowledge base has topic x (commit 1), the merge deletes it (commit 2). Team I's has y
   beside it; its commits are numbered as they come (the merge's, and another write of y, `Other`,
   a rename say), each listing x in y's `moved_from` or not (`lists`), as the commit before it did
   or, the merge's, yes. D1: F's rows of `areas` (`rowsF`: has x), I's `topic_moves` (`movesI`:
   x -> y), each team's watermark (`markF`, `markI`), the follows (`follows`: p1 follows x from the
   start, p2 may follow x), whether Clef's answers of the threads are under x still (`rowsX`), and
   the merge's row (`row`: none, open, deleted (`deleted_at`), done).
     Merge    Read: x's file and y's (their blobs: the heads), the row; a read that fails, not
              one that finds no file, writes nothing (a 503: Die here). Row: the upsert (not over
              a row deleted and not done). W1: x's file deleted from its blob (a 409 ends the
              request), its compile pending. Mark: `deleted_at`. W2: y written from its blob, x in
              its `moved_from` (skipped where y lists x already; a 409 ends the request, half
              done), its compile pending. Finish (FixFinish): in one batch, while x is in no
              team's `areas` and the row is open, the follows and answers left under x moved to
              y, and the row done; else the request ends half done. ~FixFinish: the compile alone
              moves them, as the merge done by hand did, and the merge is over once its writes
              are. With ~FixOrder W2, then W1, Mark and Finish. A file of x gone as read, and the
              row open: the merge goes on from Mark (a merge asked again). Die at any step; the
              person asks again, MaxRetry times.
     Compile  each write's compile, `Late` an older commit of F's (x in it) in flight from before
              the merge, and the cron (MaxCron runs: a team whose watermark is not its head has
              its head's compile pending). Store of F: its rows the commit's. Store of I: each
              move's rewrite (x's follows and answers to y) where the move is new (not in
              `movesI`) and x is in no team's `areas`; then `movesI` the commit's, the
              watermark. A compile may fail (MaxFail): nothing stored.
     Follow   p2's insert of a follow of x: only while x is a topic in D1 and, with FixBlock, the
              row is not deleted or done (FOLLOWABLE_TOPIC, one statement).

   With `Transfer`, the merge is of x into itself in I's knowledge base: Move to <team>
   (src/topicsapi.js `transferArea`), on the merge's row with the whole file (`content`). Its W2
   creates x's file in I (`hasI`), only where I has none (a write of y meanwhile is no 409), and
   is skipped where I has it (a request before it died after its create); a read of either file
   that failed, rather than found none, writes nothing (a 503: Die), as the merge's; nothing
   rewrites (the
   path is the same), and Finish only ends the row. A follow of x is taken while D1 has x as
   anyone's topic (`rowsF` or I's rows, `rowsI`) and, with FixBlock, the row is not deleted and
   open (done, the path is I's topic). The person's write back of a create that was refused needs
   another's file of x in I, which no step makes here: test/topicteams.test.js drives it. That
   write back leaves two files of x, theirs and this one, which OneFile, of this move's own
   writes, does not cover: two files people wrote, which the request does not decide between
   (left half moved, this one's would be in no knowledge base; written over theirs, their change
   lost), so its 409 says both have one, to merge or delete.

   Timing: a row done blocks follows of x for a day (REMOVED_MS), by when an older commit's
   compile of F has stored what it read: as long as the model's (forever).

   Promises: once the merge is done and nothing is pending, no follow and no answer is under x
   (Converged); the deleted topic's threads keep their rows until the target lists it (Kept).
   `Broken` configurations: the target written first with the compile alone to move them, as by
   hand (only mapped: the follow stays on x); the compile alone in the right order, an older
   commit's compile of F landing between the deletion's and the target's (`BrokenLate`); and the
   follow of x not refused once its deletion is recorded, an older commit's compile having put it
   back after the merge (`BrokenBlock`). With the last batch, the order is what has the target's
   compile move them, that batch then moving nothing, and what keeps a half merge's target as it
   was; Converged would hold in the other order too. With Transfer: one knowledge base has x's
   file at a time (OneFile), and once the move is done and nothing is pending, D1 has x as I's
   topic and the follows of x stay on it (Landed); `TopicMergeBrokenTransfer`, the file created in
   I before it is deleted from F, has both at once.

   Code (compared with this model; `npm run models -- --stamp TopicMerge` after comparing again):
     src/topicsapi.js mergeArea 245043a4
     src/topicsapi.js mergeAcross 8435bc58
     src/topicsapi.js finishStatements 730941ad
     src/topicsapi.js MERGE_HOLDS 4ad902c6
     src/topicsapi.js transferArea 8ef2036a
     src/follows.js FOLLOWABLE_TOPIC 7846f2a7
     src/areas.js topicRewrites 86e392ab
     src/areas.js areaStatements 7eb1a763
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Late,       \* an older commit's compile of F (x in it) in flight from before the merge
          Other,      \* someone writes y meanwhile
          MaxCron,    \* cron runs
          MaxFail,    \* compiles that fail, in all
          MaxRetry,   \* the merge asked again
          FixOrder,   \* x's file deleted before y is written
          FixFinish,  \* the merge's last batch moves what is left under x
          FixBlock,   \* no follow of x once its deletion is recorded
          Transfer    \* x moved to I's knowledge base at its own path (Move to <team>)

People == {"p1", "p2"}
None == "none"
MaxI == 3

VARIABLES headF, rowsF, markF,
          headI, lists, movesI, markI, hasI, rowsI,
          pend, late, crons, fails,
          follows, rowsX,
          row, pc, rX, rY, retries, others
vars == <<headF, rowsF, markF, headI, lists, movesI, markI, hasI, rowsI, pend, late, crons, fails,
          follows, rowsX, row, pc, rX, rY, retries, others>>
kbF == <<headF, rowsF, markF>>
kbI == <<headI, lists, movesI, markI, hasI, rowsI>>
d1 == <<pend, late, crons, fails>>

Init == /\ headF = 1 /\ rowsF = TRUE /\ markF = 1
        /\ headI = 1 /\ lists = [k \in 1..MaxI |-> FALSE] /\ movesI = FALSE /\ markI = 1
        /\ hasI = [k \in 1..MaxI |-> FALSE] /\ rowsI = FALSE
        /\ pend = {} /\ late = Late /\ crons = 0 /\ fails = 0
        /\ follows = [p \in People |-> IF p = "p1" THEN "x" ELSE None] /\ rowsX = TRUE
        /\ row = "none" /\ pc = "read" /\ rX = 0 /\ rY = 0 /\ retries = 0 /\ others = 0

\* The compile's rewrites of x to y, where they hold.
MoveAll == /\ follows' = [p \in People |-> IF follows[p] = "x" THEN "y" ELSE follows[p]]
           /\ rowsX' = FALSE

\* ---- the merge ---------------------------------------------------------------------------

Read == /\ pc = "read"
        /\ rX' = headF /\ rY' = headI
        /\ pc' = CASE headF = 1 -> "row"
                   [] row \in {"open", "deleted"} -> "mark"
                   [] OTHER -> "ended"
        /\ UNCHANGED <<kbF, kbI, d1, follows, rowsX, row, retries, others>>

UpsertRow == /\ pc = "row"
             /\ row' = IF row = "deleted" THEN row ELSE "open"
             /\ pc' = IF FixOrder THEN "w1" ELSE "w2"
             /\ UNCHANGED <<kbF, kbI, d1, follows, rowsX, rX, rY, retries, others>>

W1 == /\ pc = "w1"
      /\ IF headF = rX
            THEN /\ headF' = 2 /\ pend' = pend \cup {<<"F", 2>>} /\ pc' = "mark"
            ELSE /\ pc' = "ended" /\ UNCHANGED <<headF, pend>>
      /\ UNCHANGED <<rowsF, markF, kbI, late, crons, fails, follows, rowsX, row, rX, rY,
                     retries, others>>

Mark == /\ pc = "mark"
        /\ row' = IF row = "open" THEN "deleted" ELSE row
        /\ pc' = IF FixOrder THEN "w2" ELSE "finish"
        /\ UNCHANGED <<kbF, kbI, d1, follows, rowsX, rX, rY, retries, others>>

\* Transfer: x's file created in I where I has none (as the head is, not as read), else skipped.
W2T == /\ pc = "w2"
       /\ CASE hasI[headI] -> /\ pc' = IF FixOrder THEN "finish" ELSE "w1"
                              /\ UNCHANGED <<headI, hasI, pend>>
             [] headI < MaxI ->
                  /\ headI' = headI + 1 /\ hasI' = [hasI EXCEPT ![headI + 1] = TRUE]
                  /\ pend' = pend \cup {<<"I", headI + 1>>}
                  /\ pc' = IF FixOrder THEN "finish" ELSE "w1"
             [] OTHER -> /\ pc' = "ended" /\ UNCHANGED <<headI, hasI, pend>>
       /\ UNCHANGED <<kbF, lists, movesI, markI, rowsI, late, crons, fails, follows, rowsX, row,
                      rX, rY, retries, others>>

Wm == /\ pc = "w2"
      /\ CASE lists[rY] -> /\ pc' = IF FixOrder THEN "finish" ELSE "w1"
                           /\ UNCHANGED <<headI, lists, pend>>
           [] headI = rY /\ headI < MaxI ->
                /\ headI' = headI + 1 /\ lists' = [lists EXCEPT ![headI + 1] = TRUE]
                /\ pend' = pend \cup {<<"I", headI + 1>>}
                /\ pc' = IF FixOrder THEN "finish" ELSE "w1"
           [] OTHER -> /\ pc' = "ended" /\ UNCHANGED <<headI, lists, pend>>
      /\ UNCHANGED <<kbF, movesI, markI, hasI, rowsI, late, crons, fails, follows, rowsX, row, rX,
                     rY, retries, others>>

W2 == IF Transfer THEN W2T ELSE Wm

Finish == /\ pc = "finish"
          /\ IF Transfer
                THEN /\ row' = IF row \in {"open", "deleted"} THEN "done" ELSE row
                     /\ UNCHANGED <<follows, rowsX>>
             ELSE IF ~FixFinish
                THEN /\ row' = "done" /\ UNCHANGED <<follows, rowsX>>
                ELSE IF row \in {"open", "deleted"} /\ ~rowsF
                        THEN /\ MoveAll /\ row' = "done"
                        ELSE UNCHANGED <<follows, rowsX, row>>
          /\ pc' = "ended"
          /\ UNCHANGED <<kbF, kbI, d1, rX, rY, retries, others>>

Die == /\ pc \notin {"ended"}
       /\ pc' = "ended"
       /\ UNCHANGED <<kbF, kbI, d1, follows, rowsX, row, rX, rY, retries, others>>

Retry == /\ pc = "ended" /\ retries < MaxRetry /\ row # "done"
         /\ retries' = retries + 1 /\ pc' = "read"
         /\ UNCHANGED <<kbF, kbI, d1, follows, rowsX, row, rX, rY, others>>

\* ---- the others --------------------------------------------------------------------------

\* Someone writes y (a rename): a commit of I as its head was, its compile pending.
OtherWrite == /\ Other /\ others = 0 /\ headI < MaxI
              /\ others' = 1 /\ headI' = headI + 1
              /\ lists' = [lists EXCEPT ![headI + 1] = lists[headI]]
              /\ hasI' = [hasI EXCEPT ![headI + 1] = hasI[headI]]
              /\ pend' = pend \cup {<<"I", headI + 1>>}
              /\ UNCHANGED <<kbF, movesI, markI, rowsI, late, crons, fails, follows, rowsX, row,
                             pc, rX, rY, retries>>

StoreF(k) == /\ rowsF' = (k = 1) /\ markF' = k
             /\ UNCHANGED <<headF, kbI, follows, rowsX>>

StoreI(k) == /\ IF lists[k] /\ ~movesI /\ ~rowsF THEN MoveAll ELSE UNCHANGED <<follows, rowsX>>
             /\ movesI' = lists[k] /\ markI' = k /\ rowsI' = hasI[k]
             /\ UNCHANGED <<kbF, headI, lists, hasI>>

Store == \E c \in pend :
           /\ pend' = pend \ {c}
           /\ IF c[1] = "F" THEN StoreF(c[2]) ELSE StoreI(c[2])
           /\ UNCHANGED <<late, crons, fails, row, pc, rX, rY, retries, others>>

LateStore == /\ late /\ late' = FALSE
             /\ StoreF(1)
             /\ UNCHANGED <<pend, crons, fails, row, pc, rX, rY, retries, others>>

Fail == /\ fails < MaxFail
        /\ \E c \in pend : pend' = pend \ {c}
        /\ fails' = fails + 1
        /\ UNCHANGED <<kbF, kbI, late, crons, follows, rowsX, row, pc, rX, rY, retries, others>>

\* syncCatalogs: a team whose watermark is not its head has its head compiled.
Cron == /\ crons < MaxCron
        /\ \/ markF # headF /\ pend' = pend \cup {<<"F", headF>>}
           \/ markI # headI /\ pend' = pend \cup {<<"I", headI>>}
        /\ crons' = crons + 1
        /\ UNCHANGED <<kbF, kbI, late, fails, follows, rowsX, row, pc, rX, rY, retries, others>>

\* p2 follows x: the insert holds only while x is a topic in D1 (and, FixBlock, not merged away).
Follow == /\ follows["p2"] = None /\ (rowsF \/ (Transfer /\ rowsI))
          /\ (~FixBlock \/ row \notin {"deleted", "done"} \/ (Transfer /\ row = "done"))
          /\ follows' = [follows EXCEPT !["p2"] = "x"]
          /\ UNCHANGED <<kbF, kbI, d1, rowsX, row, pc, rX, rY, retries, others>>

Next == \/ Read \/ UpsertRow \/ W1 \/ Mark \/ W2 \/ Finish \/ Die \/ Retry
        \/ OtherWrite \/ Store \/ LateStore \/ Fail \/ Cron \/ Follow

Spec == Init /\ [][Next]_vars

TypeOK == /\ headF \in 1..2 /\ markF \in 1..2 /\ headI \in 1..MaxI /\ markI \in 1..MaxI
          /\ follows \in [People -> {None, "x", "y"}]
          /\ row \in {"none", "open", "deleted", "done"}

Settled == /\ pc = "ended" /\ pend = {} /\ ~late /\ markF = headF /\ markI = headI

\* Done and settled: nothing is left under x.
Converged == ~Transfer /\ Settled /\ row = "done" => /\ \A p \in People : follows[p] # "x"
                                                    /\ ~rowsX

\* Transfer: x's file in one knowledge base at a time (F's head has it while it is commit 1).
OneFile == Transfer => ~(headF = 1 /\ hasI[headI])

\* Transfer, done and settled: x is I's topic in D1, and its follows and answers are still of x.
Landed == Transfer /\ Settled /\ row = "done" => /\ rowsI /\ ~rowsF /\ follows["p1"] = "x"
                                                /\ rowsX

\* x's threads keep their rows until y lists x.
Kept == ~lists[headI] => rowsX
====
