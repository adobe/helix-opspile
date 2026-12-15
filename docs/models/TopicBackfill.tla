---- MODULE TopicBackfill ----
(* A thread's answers about the topics under its areas (docs/STATE-MACHINES.md, "Topic answers"):
   label jobs ask them down the tree and write them with the label, and the backfill asks a
   thread the ones it has no answer to, while both run at once. src/label.js `labelThread` over
   `askDown`, `askTopics` and `topicsToAsk`, src/follows.js `threadAreaStatements`,
   src/topicbackfill.js `queueTopicBackfills`, `backfillTopics` and `backfillStatements`.
   docs/models/README.md runs it.

   One thread in area a (thread_areas row a), two topics under it: p, there from the start, and q,
   compiled while the jobs run (Compile: a new file, so the threads from before have no answer).
   Its label, from before this, answered neither (labels.subtopics NULL). `ans` is
   labels.subtopics (none: no key, not asked), `rows` thread_areas, `gen` labels.labeled_at,
   which every label writes anew.
   Label jobs (a message's, the sweep's, a relabel's) run at once, each these steps:
     LLabel   SELECT … subtopics FROM labels: what the label before said (`lwas`)
     LRead    topicsFor: the tree as it is then
     LAsk     Clef: the area's call (the thread in a or not; its failure fails the whole job,
              which the queue delivers again, and is not modelled), then, where it is in a, each
              topic of the tree it read in a call of its own (p is confirmed, q a draft: their
              calls are apart), each answering yes, no or failing (at most MaxFail in all)
     LWrite   the label's batch: labels (labeled_at, subtopics: the answers; of a failed call's
              paths what the label before said, keepFailed, with FixKeepFailed, else none),
              thread_areas deleted and written again (the area, the yeses). The paths under a
              failed one, which keepFailed keeps too, are one level down and not modelled.
   Backfill jobs: the cron queues one while the thread is in a and a topic of the tree has no
   answer (Cron: its query, and the claim in topic_backfills); a job may be delivered twice, or
   late beside the next day's, so NFill of them run at once, each these steps:
     FLabel   SELECT labeled_at, subtopics FROM labels
     FRows    topicsFor and SELECT area FROM thread_areas, at once: the topics under the paths it
              is in that the label it read did not answer (none to ask: done)
     FAsk     Clef, each yes, no or failing (at most MaxFail in all, with the labels')
     FWrite   backfillStatements, one batch: per path answered, its row of thread_areas (an
              upsert for a yes, a delete for a no), then its key of labels.subtopics, each only
              while labeled_at is the one read (FixGen) and the path has no answer (FixUnasked);
              with ~FixBatch the row's statement holds no guard. A failed call writes nothing
              (FixFail), else a no.

   Promises: no path is asked without its answer, and no row is without one (Paired); a path is
   answered only where the thread is in its parent (Within), and only by the label that is the
   thread's or a backfill that read it (Current: a backfill's answer never comes in over a newer
   label's); no answer replaces another but a label's (NoOverwrite); no failure is stored as an
   answer (NoFailure); a label whose call failed takes the thread out of no topic it read it was in
   (NoLoss: a follow loses no thread because Clef timed out); and once the jobs are done, every
   topic of the tree has an answer where the thread is in its area (Complete: a failed call is asked
   again). A job's locals go back to their start once it no longer reads them (a finished label's, a
   backfill's past its write), so that dead values do not multiply the states. The configurations
   run a label job beside two backfill jobs, a call failing (50 k states); two label jobs (NLabels =
   2) hold too, by hand (1.8 M states, 40 s with the native checker).

   Code (compared with this model; `npm run models -- --stamp TopicBackfill` after comparing again):
     src/label.js labelThread c6f971d8
     src/label.js askDown 466f9fc9
     src/label.js askTopics d0a71fc5
     src/label.js topicsToAsk f28c2316
     src/label.js keepFailed 3bd1f9be
     src/follows.js threadAreaStatements 3161fda5
     src/topicbackfill.js queueTopicBackfills 92cf643d
     src/topicbackfill.js backfillTopics 33416fac
     src/topicbackfill.js backfillStatements 35e01fb8
*)
EXTENDS Naturals, FiniteSets

CONSTANTS NLabels,     \* label jobs
          NFill,       \* backfill jobs at once
          MaxFail,     \* Clef calls that fail, in all
          FixGen,      \* a backfill writes only while labeled_at is the one it read
          FixUnasked,  \* a backfill writes a path only while it has no answer
          FixBatch,    \* a backfill's row of thread_areas holds the same guard as its answer
          FixFail,     \* a failed call writes nothing: its paths stay unasked
          FixKeepFailed \* a label keeps what the label before said of a failed call's path

L == 1..NLabels
F == 1..NFill
A == "a"
Paths == {"p", "q"}
None == "none"
Results == {"yes", "no", "fail"}

VARIABLES tree, rows, ans, tag, fake, gen, clock, fails, over, lost,
          lpc, lwas, ltree, lin, lres,
          fpc, fgen, fasked, fneed, fres
vars == <<tree, rows, ans, tag, fake, gen, clock, fails, over, lost, lpc, lwas, ltree, lin,
          lres, fpc, fgen, fasked, fneed, fres>>
labels == <<lpc, lwas, ltree, lin, lres>>
fills == <<fpc, fgen, fasked, fneed, fres>>

Init == /\ tree = {"p"} /\ rows = {A}
        /\ ans = [x \in Paths |-> None] /\ tag = [x \in Paths |-> 0]
        /\ fake = [x \in Paths |-> FALSE]
        /\ gen = 1 /\ clock = 1 /\ fails = 0 /\ over = 0 /\ lost = FALSE
        /\ lpc = [l \in L |-> "label"] /\ lwas = [l \in L |-> [x \in Paths |-> None]]
        /\ ltree = [l \in L |-> {}]
        /\ lin = [l \in L |-> FALSE] /\ lres = [l \in L |-> [x \in Paths |-> None]]
        /\ fpc = [f \in F |-> "idle"] /\ fgen = [f \in F |-> 0]
        /\ fasked = [f \in F |-> {}] /\ fneed = [f \in F |-> {}]
        /\ fres = [f \in F |-> [x \in Paths |-> None]]

\* What a call's result keeps: a failure nothing (FixFail), else a no.
Kept(r) == IF r = "fail" THEN (IF FixFail THEN None ELSE "no") ELSE r
NFails(res) == Cardinality({x \in Paths : res[x] = "fail"})

Compile == /\ tree = {"p"} /\ tree' = Paths
           /\ UNCHANGED <<rows, ans, tag, fake, gen, clock, fails, over, lost, labels, fills>>

LLabel(l) == /\ lpc[l] = "label"
             /\ lwas' = [lwas EXCEPT ![l] = ans] /\ lpc' = [lpc EXCEPT ![l] = "read"]
             /\ UNCHANGED <<tree, rows, ans, tag, fake, gen, clock, fails, over, lost, ltree, lin,
                            lres, fills>>

LRead(l) == /\ lpc[l] = "read"
            /\ ltree' = [ltree EXCEPT ![l] = tree] /\ lpc' = [lpc EXCEPT ![l] = "ask"]
            /\ UNCHANGED <<tree, rows, ans, tag, fake, gen, clock, fails, over, lost, lwas, lin,
                           lres, fills>>

LAsk(l) == /\ lpc[l] = "ask"
           /\ \E inA \in BOOLEAN, r \in [Paths -> Results] :
                LET res == [x \in Paths |-> IF inA /\ x \in ltree[l] THEN r[x] ELSE None]
                IN /\ fails + NFails(res) <= MaxFail
                   /\ fails' = fails + NFails(res)
                   /\ lres' = [lres EXCEPT ![l] = res] /\ lin' = [lin EXCEPT ![l] = inA]
           /\ lpc' = [lpc EXCEPT ![l] = "write"]
           /\ UNCHANGED <<tree, rows, ans, tag, fake, gen, clock, over, lost, lwas, ltree,
                          fills>>

\* Of a failed call's path, what the label before said, with FixKeepFailed (keepFailed).
Carried(l, x) == FixKeepFailed /\ lres[l][x] = "fail" /\ lwas[l][x] # None

LWrite(l) == /\ lpc[l] = "write"
             /\ LET a == [x \in Paths |-> IF Carried(l, x) THEN lwas[l][x] ELSE Kept(lres[l][x])]
                IN /\ ans' = a
                   /\ rows' = (IF lin[l] THEN {A} ELSE {}) \cup {x \in Paths : a[x] = "yes"}
                   /\ lost' = (lost \/ \E x \in Paths : lres[l][x] = "fail" /\ lwas[l][x] = "yes"
                                                    /\ a[x] # "yes")
             /\ clock' = clock + 1 /\ gen' = clock + 1
             /\ tag' = [x \in Paths |-> clock + 1]
             /\ fake' = [x \in Paths |-> lres[l][x] = "fail" /\ ~FixFail /\ ~Carried(l, x)]
             /\ lpc' = [lpc EXCEPT ![l] = "done"]
             /\ lwas' = [lwas EXCEPT ![l] = [x \in Paths |-> None]]
             /\ ltree' = [ltree EXCEPT ![l] = {}] /\ lin' = [lin EXCEPT ![l] = FALSE]
             /\ lres' = [lres EXCEPT ![l] = [x \in Paths |-> None]]
             /\ UNCHANGED <<tree, fails, over, fills>>

\* The cron's query: in a, a topic of the tree without an answer.
Due == A \in rows /\ \E x \in tree : ans[x] = None

Cron(f) == /\ fpc[f] = "idle" /\ Due
           /\ fpc' = [fpc EXCEPT ![f] = "label"]
           /\ UNCHANGED <<tree, rows, ans, tag, fake, gen, clock, fails, over, lost, labels,
                          fgen, fasked, fneed, fres>>

FLabel(f) == /\ fpc[f] = "label"
             /\ fgen' = [fgen EXCEPT ![f] = gen]
             /\ fasked' = [fasked EXCEPT ![f] = {x \in Paths : ans[x] # None}]
             /\ fpc' = [fpc EXCEPT ![f] = "rows"]
             /\ UNCHANGED <<tree, rows, ans, tag, fake, gen, clock, fails, over, lost, labels,
                            fneed, fres>>

FRows(f) == /\ fpc[f] = "rows"
            /\ LET need == IF A \in rows THEN {x \in tree : x \notin fasked[f]} ELSE {}
               IN /\ fneed' = [fneed EXCEPT ![f] = need]
                  /\ fpc' = [fpc EXCEPT ![f] = IF need = {} THEN "idle" ELSE "ask"]
                  /\ fgen' = [fgen EXCEPT ![f] = IF need = {} THEN 0 ELSE fgen[f]]
            /\ fasked' = [fasked EXCEPT ![f] = {}]
            /\ UNCHANGED <<tree, rows, ans, tag, fake, gen, clock, fails, over, lost, labels,
                           fres>>

FAsk(f) == /\ fpc[f] = "ask"
           /\ \E r \in [Paths -> Results] :
                LET res == [x \in Paths |-> IF x \in fneed[f] THEN r[x] ELSE None]
                IN /\ fails + NFails(res) <= MaxFail
                   /\ fails' = fails + NFails(res)
                   /\ fres' = [fres EXCEPT ![f] = res]
           /\ fpc' = [fpc EXCEPT ![f] = "write"] /\ fneed' = [fneed EXCEPT ![f] = {}]
           /\ UNCHANGED <<tree, rows, ans, tag, fake, gen, clock, over, lost, labels, fgen,
                          fasked>>

FWrite(f) == /\ fpc[f] = "write"
             /\ LET v(x) == Kept(fres[f][x])
                    written == {x \in Paths : fres[f][x] # None /\ v(x) # None}
                    holds(x) == (~FixGen \/ gen = fgen[f]) /\ (~FixUnasked \/ ans[x] = None)
                    ok == {x \in written : holds(x)}
                    row == IF FixBatch THEN ok ELSE written
                IN /\ ans' = [x \in Paths |-> IF x \in ok THEN v(x) ELSE ans[x]]
                   /\ tag' = [x \in Paths |-> IF x \in ok THEN fgen[f] ELSE tag[x]]
                   /\ fake' = [x \in Paths |-> IF x \in ok THEN fres[f][x] = "fail" ELSE fake[x]]
                   /\ rows' = (rows \ {x \in row : v(x) = "no"}) \cup {x \in row : v(x) = "yes"}
                   /\ over' = over + Cardinality({x \in ok : ans[x] # None})
             /\ fpc' = [fpc EXCEPT ![f] = "idle"] /\ fgen' = [fgen EXCEPT ![f] = 0]
             /\ fres' = [fres EXCEPT ![f] = [x \in Paths |-> None]]
             /\ UNCHANGED <<tree, gen, clock, fails, lost, labels, fasked, fneed>>

Next == \/ Compile
        \/ \E l \in L : LLabel(l) \/ LRead(l) \/ LAsk(l) \/ LWrite(l)
        \/ \E f \in F : Cron(f) \/ FLabel(f) \/ FRows(f) \/ FAsk(f) \/ FWrite(f)

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK == /\ tree \subseteq Paths /\ rows \subseteq Paths \cup {A}
          /\ ans \in [Paths -> {None, "yes", "no"}] /\ fails \in 0..MaxFail
          /\ lpc \in [L -> {"label", "read", "ask", "write", "done"}]
          /\ fpc \in [F -> {"idle", "label", "rows", "ask", "write"}]

\* No path is asked without its answer: a row of thread_areas is a yes, and a yes has its row.
Paired == \A x \in Paths : (x \in rows) <=> (ans[x] = "yes")

\* A path is answered only where the thread is in its parent, as the thread's label says.
Within == \A x \in Paths : ans[x] # None => A \in rows

\* Every answer is of the label that is the thread's, or of a backfill that read that label.
Current == \A x \in Paths : ans[x] # None => tag[x] = gen

\* A backfill writes only a path without an answer: none replaces a label's, or another's.
NoOverwrite == over = 0

\* A failed call is no answer.
NoFailure == \A x \in Paths : ~fake[x]

\* A label whose call failed takes the thread out of no topic the label before put it in.
NoLoss == ~lost

\* Once the jobs are done, every topic of the tree is answered where the thread is in a.
Complete == <>[](A \in rows => \A x \in tree : ans[x] # None)
====
