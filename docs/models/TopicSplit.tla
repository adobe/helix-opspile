---- MODULE TopicSplit ----
(* Splitting a topic: the weekly maps' splits of one topic and the cron's writes of their parts,
   a person confirming or dismissing a part, and the compile, all at once, two maps' builds at once
   too. src/topicsplit.js `splitMap` (OPEN_SPLIT, DISMISSED_SPLIT); src/topicdrafts.js
   `writeDrafts` and `writeDraft` (the claim, the re-match, the record in `topic_writes` with its
   `split`, the file created only where there is none) and `reconcileMap` (the deletion of the
   candidates of the maps before the previous one). docs/STATE-MACHINES.md, "Topic splits";
   docs/models/README.md runs it. TopicDrafts.tla checks the writer and the removal themselves.
   Which paths a map splits (the balance's pressure moves the thresholds, src/topicbalance.js
   `leanOf`) is not modelled: every map splits T. The balance's batch after the split's writes
   only `topic_balance` (TopicBalance.tla).

   One topic T. Each map m splits it again, and its part is a path of its own (`file[m]`): the
   worst case, a split of other parts than the last one's (another number of parts), which no
   centre or path of an earlier part matches. D1 has its compiled row (`d1[m]`), its candidate
   (`cand[m]`, deleted with the maps before the previous one: `gone`) and the records of its
   writes (`rec[m][r]`: none, open, done; `fresh` while younger than OPEN_MS), two at most: one a
   run that died left, and the one of the run that took its claim over.
     Build(m)   the map inserted (topic_maps) and reconciled: the candidates of the maps before
                m - 1 deleted. Two builds may be under way at once (two cron runs, or the cron and
                a Rebuild's job): TopicRebuild.tla has one of them reconciled a MIN_RECONCILE_GAP,
                which this model does not count on.
     SRead(m)   splitMap's read: whether T's split is open or dismissed (`busy`), what picks the
                paths whose parts may be candidates (among several, those whose area the map's
                reconcile counted the most threads of uncovered first: one path here).
     SStore(m)  its batch: the part `once` (not a part of the map before, any map's may be),
                `no` (dismissed), `waiting` (open), `later` (busy as read) or `new`; with FixBatch
                open and dismissed are decided in the batch, else as read.
     Writers    two cron runs. WStart: the newest map as read (proposeTopics). WClaim: its
                candidate `new` or `checked`, or `writing` whose claimer died, and no other write
                holds a claim.
                WRematch: a file of its path in D1 is a match, or, with a record open, a write
                that died after its push (`written late`, that record done). WRecord: a record of
                its own (topic_writes, `split` T). WWrite: the file, where there is none; a 409 or
                a failure deletes its own record and leaves it `checked` (`no` after WRITE_TRIES,
                never written: fewer parts, as Checked's). WDone: its record done,
                the candidate written. Die: at any step, what it did kept.
     Checked(m) Clef's check of the part (checkCandidates), before any write of it: it says no, or
                failed CHECK_TRIES times, and the part is `no`, for its map, never written. `new`
                stands for new, named (a check that failed fewer times leaves it so) and checked
                before a claim: a claim takes a part that passed, and a part that passed is
                checked no more.
     Person     confirms (a follow) or dismisses a draft part, in its file.
     Compile    CRead, CStore, MaxCompile times; an older read may land last.
     Expire(m)  the record is OPEN_MS old: by then what its write pushed is compiled.
   OPEN_SPLIT: a candidate of another map `new`, `checked` or `writing` (FixPending), or a record
   fresh or whose path is a draft in D1 (FixOpen). DISMISSED_SPLIT (FixDismissed): a recorded part
   dismissed in D1, and none confirmed.

   Timing: a claim and its record are statements a run sends back to back (writeDraft's re-match
   and centre between them: milliseconds), and no map's reconcile lands between them (Timing:
   Build waits; ~Timing, a reconcile of a concurrent build deletes the claimed candidate there). A
   write's push is compiled before its record is a day old (Expire).

   Promises: at most one split's parts are drafts at once (OneSplit), and no part is written once
   a person dismissed one and confirmed none (NoResplit).

   Bounds. A step's locals go back to their start once nothing reads them (a writer's map and
   record when it is idle, the split's read after its batch, the compile's read after its store),
   and which run and which record slot is which does not matter (SYMMETRY Perms; safety only), so
   that dead and swapped values do not multiply the states. TopicSplit.cfg: two maps, two
   compiles, one write failing or a run dying (43 k states); TopicSplitThree.cfg: three maps, one
   compile, nothing failing (62 k). Three maps with two compiles and one failure hold too, by hand
   (800 k states, ten seconds with one worker, four with `-workers auto`).

   Code (compared with this model; `npm run models -- --stamp TopicSplit` after comparing again):
     src/topicsplit.js splitMap 068944ae
     src/topicsplit.js OPEN_SPLIT f9634690
     src/topicsplit.js DISMISSED_SPLIT 1d1f060e
     src/topicdrafts.js writeDrafts f638c8b7
     src/topicdrafts.js writeDraft bbfdc40e
     src/topicdrafts.js checkCandidates f4faaefb
     src/topicdrafts.js reconcileMap 9a604ad5
*)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS MaxMaps,      \* maps built, each splitting T
          MaxCompile,   \* compiles
          MaxFail,      \* writes that fail, and runs that die, in all
          FixOpen,      \* a recorded part, fresh or a draft, keeps the split open
          FixPending,   \* ... and so does another map's part that may still be written
          FixBatch,     \* open and dismissed decided in the batch, not from the read before it
          FixDismissed, \* a dismissed split is proposed no more
          Timing,       \* no reconcile between a claim and its record
          W,            \* the cron runs that write (model values: which is which does not matter)
          R             \* a path's records, two at most (model values, as W)

M == 1..MaxMaps
Pending == {"new", "checked", "writing"}
Files == {"none", "draft", "confirmed", "dismissed"}

\* Which run and which record slot is which: any (SYMMETRY Perms in the configurations; safety
\* only).
Perms == Permutations(W) \cup Permutations(R)
None == "none"

VARIABLES newest, cand, spc, sread, file, d1, csnap, cpc, compiles, rec, fresh, wpc, wmap, wrec,
          fails, resplit
vars == <<newest, cand, spc, sread, file, d1, csnap, cpc, compiles, rec, fresh, wpc, wmap, wrec,
          fails, resplit>>
split == <<spc, sread>>
comp == <<csnap, cpc, compiles>>
writers == <<wpc, wmap, wrec>>

Init == /\ newest = 0 /\ cand = [m \in M |-> "none"]
        /\ spc = [m \in M |-> "idle"] /\ sread = [m \in M |-> FALSE]
        /\ file = [m \in M |-> "none"] /\ d1 = [m \in M |-> "none"]
        /\ csnap = [m \in M |-> "none"] /\ cpc = "idle" /\ compiles = 0
        /\ rec = [m \in M |-> [r \in R |-> "none"]] /\ fresh = [m \in M |-> [r \in R |-> FALSE]]
        /\ wpc = [w \in W |-> "idle"] /\ wmap = [w \in W |-> 0] /\ wrec = [w \in W |-> None]
        /\ fails = 0 /\ resplit = FALSE

\* OPEN_SPLIT, as map m's statements see D1.
Open(m) == \/ FixPending /\ \E j \in M \ {m} : cand[j] \in Pending
           \/ FixOpen /\ \E j \in M, r \in R : rec[j][r] # "none"
                                          /\ (fresh[j][r] \/ d1[j] = "draft")

\* A part of T's split is recorded (topic_writes, `split` T).
Recorded(j) == \E r \in R : rec[j][r] # "none"

\* DISMISSED_SPLIT.
Dismissed == /\ FixDismissed
             /\ \E j \in M : Recorded(j) /\ d1[j] = "dismissed"
             /\ ~\E j \in M : Recorded(j) /\ d1[j] = "confirmed"

\* A writer holding its claim, alive.
Holding(w) == wpc[w] \in {"rematch", "record", "write", "done"}

\* ---- the maps and their splits ---------------------------------------------------------------

Build(m) == /\ newest = m - 1
            /\ Timing => ~\E w \in W : wpc[w] \in {"rematch", "record"} /\ wmap[w] < m - 1
            /\ newest' = m
            /\ cand' = [j \in M |-> IF j < m - 1 /\ cand[j] # "none" THEN "gone" ELSE cand[j]]
            /\ UNCHANGED <<split, file, d1, comp, rec, fresh, writers, fails, resplit>>

SRead(m) == /\ spc[m] = "idle" /\ newest >= m
            /\ sread' = [sread EXCEPT ![m] = Open(m) \/ Dismissed]
            /\ spc' = [spc EXCEPT ![m] = "store"]
            /\ UNCHANGED <<newest, cand, file, d1, comp, rec, fresh, writers, fails, resplit>>

SStore(m) == /\ spc[m] = "store"
             /\ \E again \in BOOLEAN :
                  cand' = [cand EXCEPT ![m] =
                    IF ~again THEN "once"
                    ELSE IF (IF FixBatch THEN Dismissed ELSE FALSE) THEN "no"
                    ELSE IF (IF FixBatch THEN Open(m) ELSE FALSE) THEN "waiting"
                    ELSE IF sread[m] THEN "later"
                    ELSE "new"]
             /\ spc' = [spc EXCEPT ![m] = "done"] /\ sread' = [sread EXCEPT ![m] = FALSE]
             /\ UNCHANGED <<newest, file, d1, comp, rec, fresh, writers, fails, resplit>>

\* ---- the writers ------------------------------------------------------------------------------

WStart(w) == /\ wpc[w] = "idle" /\ newest >= 1
             /\ wmap' = [wmap EXCEPT ![w] = newest] /\ wpc' = [wpc EXCEPT ![w] = "picked"]
             /\ UNCHANGED <<newest, cand, split, file, d1, comp, rec, fresh, wrec, fails, resplit>>

WClaim(w) == /\ wpc[w] = "picked"
             /\ LET m == wmap[w] IN
                  /\ \/ cand[m] \in {"new", "checked"}
                     \/ cand[m] = "writing" /\ ~\E x \in W : Holding(x) /\ wmap[x] = m
                  /\ ~\E x \in W \ {w} : Holding(x)
                  /\ cand' = [cand EXCEPT ![m] = "writing"]
             /\ wpc' = [wpc EXCEPT ![w] = "rematch"]
             /\ UNCHANGED <<newest, split, file, d1, comp, rec, fresh, wmap, wrec, fails, resplit>>

\* The writer done, its locals back to their start: they are read no more.
Idle(w) == /\ wpc' = [wpc EXCEPT ![w] = "idle"] /\ wmap' = [wmap EXCEPT ![w] = 0]
           /\ wrec' = [wrec EXCEPT ![w] = None]

\* No candidate to claim, or the run ends.
WEnd(w) == /\ wpc[w] = "picked"
           /\ Idle(w)
           /\ UNCHANGED <<newest, cand, split, file, d1, comp, rec, fresh, fails, resplit>>

\* The run dies at any step, what it did kept: its claim goes stale.
Die(w) == /\ wpc[w] \in {"rematch", "record", "write", "done"} /\ fails < MaxFail
          /\ Idle(w) /\ fails' = fails + 1
          /\ UNCHANGED <<newest, cand, split, file, d1, comp, rec, fresh, resplit>>

\* What a writer's end does to its candidate, while it is still the one it claimed.
Leave(m, to) == cand' = [cand EXCEPT ![m] = IF cand[m] = "writing" THEN to ELSE cand[m]]

WRematch(w) == /\ wpc[w] = "rematch"
               /\ LET m == wmap[w] IN
                    IF d1[m] # "none" /\ \E r \in R : rec[m][r] = "open"
                      THEN /\ \E r \in R : rec[m][r] = "open"
                                /\ rec' = [rec EXCEPT ![m][r] = "done"]
                           /\ Leave(m, "written") /\ Idle(w)
                    ELSE IF d1[m] # "none"
                      THEN /\ Leave(m, "matched") /\ Idle(w)
                           /\ UNCHANGED rec
                    ELSE /\ UNCHANGED <<cand, rec, wmap, wrec>>
                         /\ wpc' = [wpc EXCEPT ![w] = "record"]
               /\ UNCHANGED <<newest, split, file, d1, comp, fresh, fails, resplit>>

WRecord(w) == /\ wpc[w] = "record"
              /\ \E r \in R :
                   /\ rec[wmap[w]][r] = "none"
                   /\ rec' = [rec EXCEPT ![wmap[w]][r] = "open"]
                   /\ fresh' = [fresh EXCEPT ![wmap[w]][r] = TRUE]
                   /\ wrec' = [wrec EXCEPT ![w] = r]
              /\ wpc' = [wpc EXCEPT ![w] = "write"]
              /\ UNCHANGED <<newest, cand, split, file, d1, comp, wmap, fails, resplit>>

\* A writer's own record deleted (`DELETE … WHERE id = ? AND done_at IS NULL`).
Unrecord(w) == /\ rec' = [rec EXCEPT ![wmap[w]][wrec[w]] = "none"]
               /\ fresh' = [fresh EXCEPT ![wmap[w]][wrec[w]] = FALSE]

\* Whether the files say a person dismissed T's split: a part dismissed, none confirmed.
DismissedNow == /\ \E j \in M : file[j] = "dismissed"
                /\ ~\E j \in M : file[j] = "confirmed"

WWrite(w) == /\ wpc[w] = "write"
             /\ LET m == wmap[w] IN
                  IF file[m] = "none"
                    THEN /\ file' = [file EXCEPT ![m] = "draft"]
                         /\ resplit' = (resplit \/ DismissedNow)
                         /\ wpc' = [wpc EXCEPT ![w] = "done"]
                         /\ UNCHANGED <<cand, rec, fresh, wmap, wrec>>
                    ELSE /\ Unrecord(w)
                         /\ Leave(m, "checked") /\ Idle(w)
                         /\ UNCHANGED <<file, resplit>>
             /\ UNCHANGED <<newest, split, d1, comp, fails>>

WFail(w) == /\ wpc[w] = "write" /\ fails < MaxFail
            /\ Unrecord(w) /\ Leave(wmap[w], "checked")
            /\ fails' = fails + 1 /\ Idle(w)
            /\ UNCHANGED <<newest, split, file, d1, comp, resplit>>

WDone(w) == /\ wpc[w] = "done"
            /\ rec' = [rec EXCEPT ![wmap[w]][wrec[w]] = "done"]
            /\ Leave(wmap[w], "written")
            /\ Idle(w)
            /\ UNCHANGED <<newest, split, file, d1, comp, fresh, fails, resplit>>

Checked(m) == /\ cand[m] = "new"
              /\ cand' = [cand EXCEPT ![m] = "no"]
              /\ UNCHANGED <<newest, split, file, d1, comp, rec, fresh, writers, fails, resplit>>

\* ---- people, the compile, the clock ----------------------------------------------------------

Confirm(m) == /\ file[m] = "draft"
              /\ file' = [file EXCEPT ![m] = "confirmed"]
              /\ UNCHANGED <<newest, cand, split, d1, comp, rec, fresh, writers, fails, resplit>>

Dismiss(m) == /\ file[m] = "draft"
              /\ file' = [file EXCEPT ![m] = "dismissed"]
              /\ UNCHANGED <<newest, cand, split, d1, comp, rec, fresh, writers, fails, resplit>>

CRead == /\ cpc = "idle" /\ compiles < MaxCompile
         /\ csnap' = file /\ cpc' = "store" /\ compiles' = compiles + 1
         /\ UNCHANGED <<newest, cand, split, file, d1, rec, fresh, writers, fails, resplit>>

CStore == /\ cpc = "store"
          /\ d1' = csnap /\ cpc' = "idle" /\ csnap' = [m \in M |-> "none"]
          /\ UNCHANGED <<newest, cand, split, file, compiles, rec, fresh, writers, fails, resplit>>

\* A day after the record: what its write pushed is compiled by then, and no live run holds it.
Expire(m, r) == /\ fresh[m][r] /\ d1[m] = file[m] /\ ~(cpc = "store" /\ csnap[m] # file[m])
                /\ ~\E w \in W : Holding(w) /\ wmap[w] = m
                /\ fresh' = [fresh EXCEPT ![m][r] = FALSE]
             /\ UNCHANGED <<newest, cand, split, file, d1, comp, rec, writers, fails, resplit>>

Next == \/ \E m \in M : Build(m) \/ SRead(m) \/ SStore(m) \/ Confirm(m) \/ Dismiss(m)
                        \/ Checked(m)
                        \/ \E r \in R : Expire(m, r)
        \/ \E w \in W : WStart(w) \/ WClaim(w) \/ WEnd(w) \/ Die(w) \/ WRematch(w)
                        \/ WRecord(w) \/ WWrite(w) \/ WFail(w) \/ WDone(w)
        \/ CRead \/ CStore

Spec == Init /\ [][Next]_vars

TypeOK == /\ newest \in 0..MaxMaps /\ file \in [M -> Files] /\ d1 \in [M -> Files]
          /\ cand \in [M -> {"none", "once", "no", "waiting", "later", "new", "checked", "writing",
                             "written", "matched", "gone"}]
          /\ rec \in [M -> [R -> {"none", "open", "done"}]] /\ fails \in 0..MaxFail

\* At most one split's parts are drafts at once.
OneSplit == Cardinality({m \in M : file[m] = "draft"}) <= 1

\* No part is written once a person dismissed T's split.
NoResplit == ~resplit
====
