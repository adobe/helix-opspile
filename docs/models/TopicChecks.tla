---- MODULE TopicChecks ----
(* Clef's checks of the cron's candidate topics, and the writes of their drafts: the cron runs take
   turns over the candidates whose check (or write) fails, and let one go after CHECK_TRIES
   (WRITE_TRIES) failures, so that one whose check always fails (its threads gone, Clef failing on
   them), or whose write always fails (its knowledge base unreachable), takes no other candidate's
   turn. src/topicdrafts.js `checkCandidates` (and `nameCandidates`, which starts each named
   candidate's tries at none; a check that passes starts its writes' at none), and, with `Write`,
   `writeDrafts` and `writeDraft`. docs/STATE-MACHINES.md, "Topic drafts"; docs/models/README.md
   runs it.

   Two named candidates of one map: `s`, first by customers, whose check fails every time, and
   `g`, whose check passes but may fail MaxFail times. The order the code falls back to is the
   rank of src/topiccoverage.js (RANK: the threads of its area left uncovered, stored on the row by
   the batch that wrote it and fixed for the map, times its customers, then its customers): with
   FixRank it puts CovFirst first (`g`: an area less covered, fewer customers), else customers
   alone (the code before). A cron run (Pick, Claim, Ask, Store) takes the first candidate that is
   named and not claimed by this run's time: with FixRotate those never tried first, then the one
   whose last failed check is oldest (the claim's time it keeps), each by the rank, else by the
   rank alone. The claim is
   the UPDATE … WHERE state = 'named' AND claimed_at is none or stale. A failed check adds a try:
   with FixCap the candidate is `no` at CHECK_TRIES (for its map only), else named again. A check
   that passes makes it `checked`. With `Write` the step is a draft's write: its centre is written
   before the file (`centre`), the file on a write that passes (`file`), and a failed write (no
   409: TopicDrafts.tla has those) takes the centre away again with FixDrop, else leaves a centre
   of no file, which would match the next map's cluster to nothing. Clef's decision of the team
   whose knowledge base it goes to (src/topicteams.js `teamFor`) comes first, and no answer is a
   failed write before its centre: a try more, the claim's time kept, `no` at WRITE_TRIES (as a
   write whose centre `FixDrop` took away: nothing left). A run takes one candidate here,
   where the code takes CHECKS_PER_RUN (two) checks and one write: a candidate is starved by as many
   failing ones ahead of it as a run takes.

   Timing: a run's checks end within CLAIM_MS (ten minutes, the runs twenty apart), so a claim of
   an earlier run is stale by the next and two runs check no candidate at once: the runs are one
   after the other here (the claim's WHERE is what keeps two of them apart otherwise).

   Promises: no candidate's check (write) is tried more than CHECK_TRIES (WRITE_TRIES) times in a
   map (Bounded); `g` is settled within two runs and two more for each of its failures, whatever
   `s` does and whichever the rank puts first (Settled); between runs no centre is left of a
   draft not written (NoOrphan); and of candidates none of which was tried, a run takes the one
   the rank puts first, so the areas least covered get their checks and drafts first (Ranked).

   Code (compared with this model; `npm run models -- --stamp TopicChecks` after comparing again):
     src/topicdrafts.js writeDrafts f638c8b7
     src/topicdrafts.js writeDraft bbfdc40e
     src/topicdrafts.js checkCandidates f4faaefb
     src/topicdrafts.js nameCandidates 276b3de8
*)
EXTENDS Naturals

CONSTANTS MaxRuns,    \* cron runs
          MaxFail,    \* failed checks of g
          Tries,      \* CHECK_TRIES
          FixRotate,  \* the runs take turns: never tried first, then the oldest attempt
          FixCap,     \* a candidate is let go after Tries failed checks
          Write,      \* the step is a draft's write, not Clef's check
          FixDrop,    \* a failed write takes the centre it wrote away
          CovFirst,   \* the candidate the rank (its area's uncovered threads x customers) puts first
          FixRank     \* the order falls back to the rank, not to the customers alone

C == {"s", "g"}
\* By customers: s first (more customers).
Customers(c) == IF c = "s" THEN 0 ELSE 1
\* The rank (RANK): CovFirst first; the code before had the customers alone.
Rank(c) == IF FixRank THEN (IF c = CovFirst THEN 0 ELSE 1) ELSE Customers(c)

VARIABLES state, claimed, tries, asks, gfails, now, pc, pick, ok, centre, file, misranked
vars == <<state, claimed, tries, asks, gfails, now, pc, pick, ok, centre, file, misranked>>

Init == /\ state = [c \in C |-> "named"] /\ claimed = [c \in C |-> 0]
        /\ tries = [c \in C |-> 0] /\ asks = [c \in C |-> 0] /\ gfails = 0
        /\ now = 0 /\ pc = "idle" /\ pick = "none" /\ ok = FALSE
        /\ centre = [c \in C |-> FALSE] /\ file = [c \in C |-> FALSE]
        /\ misranked = FALSE

Eligible(c, t) == state[c] = "named" /\ (claimed[c] = 0 \/ claimed[c] < t)

\* The ORDER BY: `claimed_at IS NOT NULL, claimed_at, RANK`, or RANK alone.
Before(a, b) == IF FixRotate
                  THEN \/ claimed[a] = 0 /\ claimed[b] # 0
                       \/ (claimed[a] = 0) = (claimed[b] = 0)
                          /\ \/ claimed[a] < claimed[b]
                             \/ claimed[a] = claimed[b] /\ Rank(a) < Rank(b)
                  ELSE Rank(a) < Rank(b)

\* A run starts: its time, and the first eligible candidate (none: nothing to check). Taking
\* another than CovFirst while both are due and neither was tried is a misranked pick.
Pick == /\ pc = "idle" /\ now < MaxRuns
        /\ now' = now + 1
        /\ LET due == {c \in C : Eligible(c, now + 1)} IN
             IF due = {} THEN /\ pick' = "none" /\ pc' = "idle" /\ UNCHANGED misranked
             ELSE /\ pick' = CHOOSE c \in due : \A d \in due \ {c} : Before(c, d)
                  /\ pc' = "claim"
                  /\ misranked' = (misranked \/ (due = C /\ \A c \in C : claimed[c] = 0
                                                   /\ pick' # CovFirst))
        /\ UNCHANGED <<state, claimed, tries, asks, gfails, ok, centre, file>>

Claim == /\ pc = "claim"
         /\ IF Eligible(pick, now)
              THEN /\ claimed' = [claimed EXCEPT ![pick] = now] /\ pc' = "ask"
              ELSE /\ pc' = "idle" /\ UNCHANGED claimed
         /\ UNCHANGED <<state, tries, asks, gfails, now, pick, ok, centre, file, misranked>>

\* Clef on its threads, or the write (its centre first, then the file): s fails always, g passes or
\* fails (MaxFail times at most).
Ask == /\ pc = "ask"
       /\ asks' = [asks EXCEPT ![pick] = @ + 1]
       /\ \/ /\ pick = "g" /\ ok' = TRUE /\ UNCHANGED gfails
          \/ /\ pick = "s" /\ ok' = FALSE /\ UNCHANGED gfails
          \/ /\ pick = "g" /\ gfails < MaxFail /\ ok' = FALSE /\ gfails' = gfails + 1
       /\ centre' = IF Write THEN [centre EXCEPT ![pick] = TRUE] ELSE centre
       /\ file' = IF Write /\ ok' THEN [file EXCEPT ![pick] = TRUE] ELSE file
       /\ pc' = "store"
       /\ UNCHANGED <<state, claimed, tries, now, pick, misranked>>

\* The UPDATE … WHERE state = 'named' AND claimed_at = the run's.
Store == /\ pc = "store"
         /\ IF state[pick] = "named" /\ claimed[pick] = now
              THEN IF ok
                THEN /\ state' = [state EXCEPT ![pick] = "checked"]
                     /\ claimed' = [claimed EXCEPT ![pick] = 0] /\ UNCHANGED tries
                ELSE /\ tries' = [tries EXCEPT ![pick] = @ + 1]
                     /\ IF FixCap /\ tries[pick] + 1 >= Tries
                          THEN /\ state' = [state EXCEPT ![pick] = "no"]
                               /\ claimed' = [claimed EXCEPT ![pick] = 0]
                          ELSE /\ UNCHANGED state
                               /\ claimed' = [claimed EXCEPT ![pick] = IF FixRotate THEN now ELSE 0]
              ELSE UNCHANGED <<state, claimed, tries>>
         /\ centre' = IF Write /\ FixDrop /\ ~ok /\ ~file[pick]
                        THEN [centre EXCEPT ![pick] = FALSE] ELSE centre
         /\ pc' = "idle"
         /\ UNCHANGED <<asks, gfails, now, pick, ok, file, misranked>>

Next == Pick \/ Claim \/ Ask \/ Store

Spec == Init /\ [][Next]_vars

TypeOK == /\ state \in [C -> {"named", "checked", "no"}] /\ now \in 0..MaxRuns
          /\ gfails \in 0..MaxFail

\* No check asked more than CHECK_TRIES times in a map.
Bounded == \A c \in C : asks[c] <= Tries

\* g is settled within two runs, and two more for each of its failures.
Settled == (pc = "idle" /\ now >= 2 + 2 * gfails) => state["g"] # "named"

\* Between runs, every centre is of a draft written.
NoOrphan == pc = "idle" => \A c \in C : centre[c] => file[c]

\* Of candidates none of which was tried, the one the rank puts first is taken first.
Ranked == ~misranked
====
