---- MODULE PartnerPairs ----
(* A pair of a customer and a partner (`org_partners`), its requests (`org_partner_requests`), the
   pairs' sync (src/orgpartners.js `sync`: the cron's every 20 minutes, and the admin team's list
   loads, `live` rounds one after another while the review's queue is open, in other isolates)
   and the people who decide. docs/STATE-MACHINES.md, "Partner pair" and "Partner request";
   docs/models/README.md runs it.

   One pair, and two of the actions, `link` and `end` (`review` is filed and settled as they are).
   What Clef finds (`truth`) is abstracted to what `partnerWants` makes of it: whether the pair is a
   candidate, and a fingerprint per action where Clef would ask it, else "no". A sync wants at most
   one request of a pair (its else-ifs), from the decision it read: none, a `link` (Clef unsure or
   a hint); confirmed, an `end` (quiet and judged ended); ended, a `link` (posting again);
   dismissed, nothing.

   A sync, each step one D1 statement or batch:
     SRead      Promise.all: SELECT * FROM org_partners (`kept`, the decision it goes by), and the
                facts and evidence, the isolate's (up to 5 minutes old: with Stale, the truth
                before the last change)
     SBatch     db.batch: the candidate's upsert (signals, span: never a decision), and the DELETE
                of a pair `kept` says nobody decided that is no candidate, WHERE confirmed_at IS
                NULL AND dismissed_at IS NULL (FixDeleteGuard). Clef is asked then, and the quiet
                judged: tens of seconds, none of it a column this model holds.
     SSnap      clefRequests: SELECT Clef's requests (`mine`): what is open, and the (action,
                fingerprint) of those declined or withdrawn, not filed again (FixDeclined)
     SCheck     createPartnerRequest's reads: the pair (a `link` of a confirmed partner, an `end`
                of an ended one are refused) and the open one of the action
     SInsert    its INSERT ... ON CONFLICT DO NOTHING, into the partial unique index of the open
                ones (FixIndex). FixClefInsert: Clef's is INSERT ... SELECT ... WHERE NOT EXISTS
                a decision of the pair that settles it, nor one of Clef's of the action and
                fingerprint declined or withdrawn
     SWithdraw  UPDATE ... SET status = 'withdrawn' WHERE id = ? AND status = 'open', each of
                Clef's open ones it does not want
   The admin team (decidePartner, endPartner, which the request thread's buttons call too):
     Decide     INSERT ... ON CONFLICT DO UPDATE of the decision
     Settle     settleRequests: UPDATE the open ones of SETTLES[decision] ... RETURNING id.
                FixSettleBatch: in the same db.batch as Decide; else a statement after it
     Crash      the Worker request ends between the two: D1 overloaded on the second write (a write
                is not asked again), an exception
     Close      closePartnerRequest, declined or withdrawn: UPDATE ... WHERE status = 'open'
   Others:
     Active     markActive, a thread's agent: UPDATE Clef's open `end` to withdrawn
     ACheck     a person's createPartnerRequest, or an agent's askOrAdd: their reads
     AInsert    its INSERT ... ON CONFLICT DO NOTHING
     Change     what Clef finds changes, one thing at a time (new posts, a verdict)

   Timing: none assumed. Syncs overlap in any order (two cron runs, a list load during one, two
   admins' `live` rounds), and a person or an agent acts between any two statements of a sync,
   also within a clefRequests run, which takes milliseconds. A sync that fails stops wherever it
   is (clefRequests' failure is caught and logged): a prefix of its steps, which the checker sees.

   Promises:
     OneOpen          at most one open request per pair and action
     NoRefile         Clef never files a request while one of its own of the same action and
                      fingerprint is declined or withdrawn
     DecidedKept      a sync never deletes a pair someone decided, nor changes its decision
     DecisionSettles  once a decision is made, no request it settles is open, but one a person
                      asked since: Clef never asks what was decided while its sync ran

   Left out: merges (and their withdrawals), undo, the `review` action, Clef's verdict and the
   quiet columns (`p`, `fingerprint`, `quiet_since`, `ended_p`: no decision is written there), the
   announcements, more pairs (a pair's rows and requests are its own: no statement here reads or
   writes two pairs' in a way one pair does not show).

   Code (compared with this model; `npm run models -- --stamp PartnerPairs` after comparing again):
     src/orgpartners.js sync fe109fc6
     src/orgpartners.js partnerWants 6f3d507f
     src/orgpartners.js decidePartner 71c78fe5
     src/orgpartners.js endPartner cadd27e2
     src/partnerrequests.js createPartnerRequest 62893026
     src/partnerrequests.js askOrAdd e7870c83
     src/partnerrequests.js markActive d7af99c4
     src/partnerrequests.js closePartnerRequest 5f5b2168
     src/partnerrequests.js settleRequests 43adbdcf
     src/partnerrequests.js clefRequests 76b8e91d
*)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Syncs,          \* the syncs, each runs once
          FPs,            \* fingerprints
          MaxChanges, MaxReqs, MaxDecide, MaxCrash, MaxClose, MaxActive, MaxAsk,
          Stale,          \* a sync may read the facts as they were before the last change
          FixIndex, FixDeclined, FixDeleteGuard, FixSettleBatch, FixClefInsert

Actions == {"link", "end"}
Decisions == {"confirmed", "ended", "dismissed"}
NoFP == "no"
Truths == [cand : BOOLEAN, link : FPs \cup {NoFP}, end : FPs \cup {NoFP}]
\* SETTLES (src/partnerrequests.js), and the status each closes with.
Settles(d, a) == \/ d = "confirmed" /\ a = "link"
                 \/ d = "ended" /\ a = "end"
                 \/ d = "dismissed"
None == [a |-> "none", fp |-> NoFP]
\* What Clef finds changes one thing at a time: the pair is a candidate or not, or what it would
\* ask of an action (asked or not, or on other evidence).
Moves(t) == {u \in Truths : u # t /\ Cardinality({f \in {"cand", "link", "end"} : u[f] # t[f]}) = 1}

VARIABLES truth, prev, changes,
          row,          \* [exists, dec]: dec "none" or one of Decisions
          lastDec,      \* what the admin team decided last (ghost)
          epoch,        \* decisions made (ghost)
          reqs,         \* <<[action, by, fp, status, epoch]>>
          spc, skept, sview, swant, swd,
          ppc, pd, decides, crashes, closes, actives,
          apc, aa, asks,
          refiled, lost

vars == <<truth, prev, changes, row, lastDec, epoch, reqs, spc, skept, sview, swant, swd,
          ppc, pd, decides, crashes, closes, actives, apc, aa, asks, refiled, lost>>

Ids == 1..Len(reqs)
IsOpen(i) == reqs[i].status = "open"
OpenOf(a) == {i \in Ids : IsOpen(i) /\ reqs[i].action = a}

Init == /\ truth \in {t \in Truths : t.cand}
        /\ prev = truth /\ changes = 0
        /\ row = [exists |-> FALSE, dec |-> "none"]
        /\ lastDec = "none" /\ epoch = 0
        /\ reqs = <<>>
        /\ spc = [s \in Syncs |-> "idle"]
        /\ skept = [s \in Syncs |-> "absent"]
        /\ sview = [s \in Syncs |-> truth]
        /\ swant = [s \in Syncs |-> None]
        /\ swd = [s \in Syncs |-> {}]
        /\ ppc = "idle" /\ pd = "none"
        /\ decides = 0 /\ crashes = 0 /\ closes = 0 /\ actives = 0
        /\ apc = "idle" /\ aa = "link" /\ asks = 0
        /\ refiled = FALSE /\ lost = FALSE

\* What a sync wants of the pair (`partnerWants`), from the decision it read and its facts.
WantOf(k, v) ==
  CASE k \in {"none", "absent"} -> IF v.cand /\ v.link # NoFP
                                     THEN [a |-> "link", fp |-> v.link] ELSE None
    [] k = "confirmed" -> IF v.end # NoFP THEN [a |-> "end", fp |-> v.end] ELSE None
    [] k = "ended" -> IF v.link # NoFP THEN [a |-> "link", fp |-> v.link] ELSE None
    [] OTHER -> None

Change == /\ changes < MaxChanges
          /\ truth' \in Moves(truth)
          /\ prev' = truth /\ changes' = changes + 1
          /\ UNCHANGED <<row, lastDec, epoch, reqs, spc, skept, sview, swant, swd, ppc, pd,
                         decides, crashes, closes, actives, apc, aa, asks, refiled, lost>>

SKeep == UNCHANGED <<truth, prev, changes, lastDec, epoch, ppc, pd, decides, crashes, closes,
                     actives, apc, aa, asks>>

SRead(s) == /\ spc[s] = "idle"
            /\ skept' = [skept EXCEPT ![s] = IF row.exists THEN row.dec ELSE "absent"]
            /\ sview' \in {[sview EXCEPT ![s] = t] : t \in IF Stale THEN {truth, prev} ELSE {truth}}
            /\ spc' = [spc EXCEPT ![s] = "batch"]
            /\ SKeep /\ UNCHANGED <<row, reqs, swant, swd, refiled, lost>>

SBatch(s) ==
  /\ spc[s] = "batch"
  /\ IF sview[s].cand
       THEN row' = [row EXCEPT !.exists = TRUE]              \* the upsert: signals and span
       ELSE IF skept[s] = "none" /\ (FixDeleteGuard => row.dec = "none")
              THEN row' = [exists |-> FALSE, dec |-> "none"]  \* the DELETE
              ELSE UNCHANGED row
  /\ lost' = (lost \/ (lastDec # "none" /\ ~row'.exists) \/ row'.dec # lastDec)
  /\ spc' = [spc EXCEPT ![s] = "snap"]
  /\ SKeep /\ UNCHANGED <<reqs, skept, sview, swant, swd, refiled>>

SSnap(s) ==
  LET w == IF sview[s].cand \/ skept[s] \in Decisions THEN WantOf(skept[s], sview[s]) ELSE None
      mine == {i \in Ids : reqs[i].by = "clef"}
      open == {i \in mine : IsOpen(i)}
      closed == {<<reqs[i].action, reqs[i].fp>> : i \in {j \in mine :
                   reqs[j].status \in {"declined", "withdrawn"}}}
      file == /\ w # None
              /\ \A i \in open : reqs[i].action # w.a
              /\ FixDeclined => <<w.a, w.fp>> \notin closed
  IN /\ spc[s] = "snap"
     /\ swant' = [swant EXCEPT ![s] = w]
     /\ swd' = [swd EXCEPT ![s] = {i \in open : w = None \/ reqs[i].action # w.a}]
     /\ spc' = [spc EXCEPT ![s] = IF file THEN "check" ELSE "withdraw"]
     /\ SKeep /\ UNCHANGED <<row, reqs, skept, sview, refiled, lost>>

\* createPartnerRequest's reads of the pair and of the open one.
Refused(by, a) == \/ a = "link" /\ row.dec = "confirmed"
                  \/ a = "end" /\ row.dec = "ended"
                  \/ OpenOf(a) # {}

SCheck(s) == /\ spc[s] = "check"
             /\ spc' = [spc EXCEPT ![s] = IF Refused("clef", swant[s].a) THEN "withdraw" ELSE "insert"]
             /\ SKeep /\ UNCHANGED <<row, reqs, skept, sview, swant, swd, refiled, lost>>

\* FixClefInsert: Clef's INSERT ... SELECT ... WHERE NOT EXISTS: nothing the pair's decision
\* settles, and none of its own of the action and fingerprint declined or withdrawn.
ClefBarred(a, fp) ==
  \/ row.exists /\ Settles(row.dec, a)
  \/ \E i \in Ids : /\ reqs[i].by = "clef" /\ reqs[i].action = a /\ reqs[i].fp = fp
                   /\ reqs[i].status \in {"declined", "withdrawn"}

Insert(by, a, fp) ==
  IF /\ FixIndex => OpenOf(a) = {}
     /\ (by = "clef" /\ FixClefInsert) => ~ClefBarred(a, fp)
    THEN reqs' = Append(reqs, [action |-> a, by |-> by, fp |-> fp, status |-> "open",
                               epoch |-> epoch])
    ELSE UNCHANGED reqs

SInsert(s) ==
  /\ spc[s] = "insert" /\ Len(reqs) < MaxReqs
  /\ Insert("clef", swant[s].a, swant[s].fp)
  /\ refiled' = (refiled \/ (Len(reqs') > Len(reqs) /\ \E i \in Ids :
                   /\ reqs[i].by = "clef" /\ reqs[i].action = swant[s].a
                   /\ reqs[i].fp = swant[s].fp /\ reqs[i].status \in {"declined", "withdrawn"}))
  /\ spc' = [spc EXCEPT ![s] = "withdraw"]
  /\ SKeep /\ UNCHANGED <<row, skept, sview, swant, swd, lost>>

SWithdraw(s, i) ==
  /\ spc[s] = "withdraw" /\ i \in swd[s]
  /\ reqs' = IF IsOpen(i) THEN [reqs EXCEPT ![i].status = "withdrawn"] ELSE reqs
  /\ swd' = [swd EXCEPT ![s] = @ \ {i}]
  /\ SKeep /\ UNCHANGED <<row, spc, skept, sview, swant, refiled, lost>>

SDone(s) == /\ spc[s] = "withdraw" /\ swd[s] = {}
            /\ spc' = [spc EXCEPT ![s] = "done"]
            /\ SKeep /\ UNCHANGED <<row, reqs, skept, sview, swant, swd, refiled, lost>>

SettleAll(d) == [i \in Ids |-> IF IsOpen(i) /\ Settles(d, reqs[i].action)
                                 THEN [reqs[i] EXCEPT !.status = d] ELSE reqs[i]]

PKeep == UNCHANGED <<truth, prev, changes, spc, skept, sview, swant, swd, apc, aa, asks,
                     refiled, lost>>

Decide(d) == /\ ppc = "idle" /\ decides < MaxDecide
             /\ row' = [exists |-> TRUE, dec |-> d]
             /\ lastDec' = d /\ epoch' = epoch + 1 /\ decides' = decides + 1
             /\ IF FixSettleBatch
                  THEN /\ reqs' = SettleAll(d) /\ UNCHANGED <<ppc, pd>>
                  ELSE /\ ppc' = "settle" /\ pd' = d /\ UNCHANGED reqs
             /\ PKeep /\ UNCHANGED <<crashes, closes, actives>>

Settle == /\ ppc = "settle"
          /\ reqs' = SettleAll(pd)
          /\ ppc' = "idle" /\ pd' = "none"
          /\ PKeep /\ UNCHANGED <<row, lastDec, epoch, decides, crashes, closes, actives>>

Crash == /\ ppc = "settle" /\ crashes < MaxCrash
         /\ ppc' = "idle" /\ pd' = "none" /\ crashes' = crashes + 1
         /\ PKeep /\ UNCHANGED <<row, lastDec, epoch, reqs, decides, closes, actives>>

Close(i, st) == /\ closes < MaxClose /\ IsOpen(i)
                /\ reqs' = [reqs EXCEPT ![i].status = st]
                /\ closes' = closes + 1
                /\ PKeep /\ UNCHANGED <<row, lastDec, epoch, ppc, pd, decides, crashes, actives>>

Active == /\ actives < MaxActive /\ row.exists /\ row.dec \in {"none", "confirmed"}
          /\ reqs' = [i \in Ids |-> IF IsOpen(i) /\ reqs[i].by = "clef" /\ reqs[i].action = "end"
                                      THEN [reqs[i] EXCEPT !.status = "withdrawn"] ELSE reqs[i]]
          /\ actives' = actives + 1
          /\ PKeep /\ UNCHANGED <<row, lastDec, epoch, ppc, pd, decides, crashes, closes>>

AKeep == UNCHANGED <<truth, prev, changes, row, lastDec, epoch, spc, skept, sview, swant, swd,
                     ppc, pd, decides, crashes, closes, actives, refiled, lost>>

ACheck(a) == /\ apc = "idle" /\ asks < MaxAsk
             /\ asks' = asks + 1 /\ aa' = a
             /\ apc' = IF Refused("person", a) THEN "idle" ELSE "insert"
             /\ AKeep /\ UNCHANGED reqs

AInsert == /\ apc = "insert" /\ Len(reqs) < MaxReqs
           /\ Insert("person", aa, NoFP)
           /\ apc' = "idle"
           /\ AKeep /\ UNCHANGED <<aa, asks>>

Next == \/ Change \/ Settle \/ Crash \/ Active \/ AInsert
        \/ \E d \in Decisions : Decide(d)
        \/ \E a \in Actions : ACheck(a)
        \/ \E i \in Ids, st \in {"declined", "withdrawn"} : Close(i, st)
        \/ \E s \in Syncs : \/ SRead(s) \/ SBatch(s) \/ SSnap(s) \/ SCheck(s) \/ SInsert(s)
                            \/ SDone(s) \/ \E i \in swd[s] : SWithdraw(s, i)

Spec == Init /\ [][Next]_vars

TypeOK == /\ truth \in Truths /\ prev \in Truths
          /\ row.exists \in BOOLEAN /\ row.dec \in Decisions \cup {"none"}
          /\ \A i \in Ids : /\ reqs[i].action \in Actions /\ reqs[i].by \in {"clef", "person"}
                            /\ reqs[i].status \in {"open", "declined", "withdrawn"} \cup Decisions
          /\ spc \in [Syncs -> {"idle", "batch", "snap", "check", "insert", "withdraw", "done"}]
          /\ ppc \in {"idle", "settle"}

OneOpen == \A a \in Actions : Cardinality(OpenOf(a)) <= 1

NoRefile == ~refiled

DecidedKept == ~lost

DecisionSettles == ppc = "idle" =>
  \A i \in Ids : (IsOpen(i) /\ Settles(row.dec, reqs[i].action))
                   => (reqs[i].by = "person" /\ reqs[i].epoch = epoch)
====
