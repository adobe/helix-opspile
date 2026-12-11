---- MODULE TopicMoves ----
(* The compile of a team's topic tree and its moves: what D1 keeps under a path a topic had
   (follows of kind `area`, thread_areas) rewritten to the path it has now, while a write's compile
   and the cron's run at once, either of them perhaps of an older commit. src/catalog.js
   `storeCatalog` over src/areas.js `areaStatements` and `topicRewrites`, src/agent/kbwrite.js
   `compileTree`, src/catalogsync.js `syncCatalogs`, src/follows.js `setPersonFollowBy`.
   docs/STATE-MACHINES.md, "Catalog compile"; docs/models/README.md runs it.

   Team Y's knowledge base goes through three commits: 1 has topic a, 2 moves it to b (b lists a in
   `moved_from`), 3 moves it to c (c lists b and a). Two writes push 2 and 3 (git orders the
   pushes; a write compiles the tree it pushed, so the first may compile after the second), then
   each compiles:
     Push     the push: the head is its commit
     Read     storeCatalog's reads before its batch (none now, CatalogMoves.tla; with ~FixAtBatch,
              as the code once did, the team's topic moves and the other teams' paths)
     Store    the batch, one D1 transaction: the team's rows of `areas` are its commit's tree, each
              move's rewrites (follows of the old path to the new) where it is new and its old path
              is no team's topic, `topic_moves` the commit's moves, the watermark
              (`catalog_commit`) the commit compiled
              (then a row of `taxonomy_changes`, a log nothing here reads: not modelled)
     Fail     compileTree's catch: nothing stored, the watermark as it was
   The cron runs `MaxCron` times: Mark reads the watermark (its SELECT of knowledge_bases), List
   the head (listFiles; a head that is the watermark it read is skipped), then Read and Store of
   the commit it listed, as a write's.
   Two people follow once each (setPersonFollowBy, setTeamFollowBy): Check, knownTarget, finds a
   path that is a topic in D1 then; Insert writes the follow, with FixFollow only while the path
   is a topic as the insert runs (`INSERT … SELECT … WHERE` it is), else as Check found it.
   Team X's tree has path a throughout when `Other` (a path is a path, whichever team's it is).
   Labels: a label job that asked with an older tree writes thread_areas under its paths; the
   thread's next label writes them again, as thread_tech's are, and is not modelled.

   Promises: once no compile or follow is running and the watermark is the head (Settled), D1's
   rows are the head's tree and every follow is of a topic D1 has (Converged); and no rewrite moves
   a follow off a path that is a topic of another team's tree (Kept).

   Code (compared with this model; `npm run models -- --stamp TopicMoves` after comparing again):
     src/catalog.js storeCatalog 43358dc2
     src/areas.js areaStatements 7eb1a763
     src/areas.js topicRewrites 86e392ab
     src/agent/kbwrite.js compileTree 9e8775b4
     src/catalogsync.js syncCatalogs 231e7785
     src/follows.js setPersonFollowBy 751f53bd
     src/follows.js setTeamFollowBy 807c2d77
     src/follows.js insertTopicFollow e39dd6eb
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Other,       \* team X's tree has path a
          MaxCron,     \* cron runs
          MaxFail,     \* compiles that fail, in all
          FixAtBatch,  \* a move's rewrites decide in the batch, from what D1 has then
          FixReplace,  \* the batch replaces the team's topic_moves with its commit's
          FixLive,     \* a move whose old path is a topic of a team's tree rewrites nothing
          FixMark,     \* the watermark is the commit compiled, not the head when it is stored
          FixFollow    \* a follow is inserted only while its path is a topic

Writers == {"w1", "w2"}
People == {"p1", "p2"}
None == "none"

Tree(k) == CASE k = 1 -> {"a"} [] k = 2 -> {"b"} [] k = 3 -> {"c"}
Moves(k) == CASE k = 1 -> {} [] k = 2 -> {<<"a", "b">>} [] k = 3 -> {<<"b", "c">>, <<"a", "c">>}
XRows == IF Other THEN {"a"} ELSE {}

VARIABLES head, rows, moves, mark, follows, stolen, fails,
          wpc, wk, wmoves, wlive,
          cpc, ck, cmoves, clive, runs, cmark,
          fpc, fwant
vars == <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
          cpc, ck, cmoves, clive, runs, cmark, fpc, fwant>>
cron == <<cpc, ck, cmoves, clive, runs, cmark>>
people == <<fpc, fwant>>

Init == /\ head = 1 /\ rows = Tree(1) /\ moves = Moves(1) /\ mark = 1
        /\ follows = [p \in People |-> None] /\ stolen = FALSE /\ fails = 0
        /\ wpc = [w \in Writers |-> "push"] /\ wk = [w \in Writers |-> 0]
        /\ wmoves = [w \in Writers |-> {}] /\ wlive = [w \in Writers |-> {}]
        /\ cpc = "idle" /\ ck = 0 /\ cmoves = {} /\ clive = {} /\ runs = 0 /\ cmark = 0
        /\ fpc = [p \in People |-> "check"] /\ fwant = [p \in People |-> None]

\* The batch of commit k, `seen` and `live` what a compile read before it.
Store(k, seen, live) ==
  LET had == IF FixAtBatch THEN moves ELSE seen
      paths == IF FixAtBatch THEN XRows \cup Tree(k) ELSE live \cup Tree(k)
      fresh == {m \in Moves(k) : m \notin had /\ (~FixLive \/ m[1] \notin paths)}
      to(p) == CHOOSE m \in fresh : m[1] = follows[p]
      moved(p) == \E m \in fresh : m[1] = follows[p]
  IN /\ follows' = [p \in People |-> IF moved(p) THEN to(p)[2] ELSE follows[p]]
     /\ stolen' = (stolen \/ \E p \in People : moved(p) /\ follows[p] \in XRows)
     /\ rows' = Tree(k)
     /\ moves' = IF FixReplace THEN Moves(k) ELSE moves \cup Moves(k)
     /\ mark' = IF FixMark THEN k ELSE head

\* git puts the pushes in one order: the head moves on by one.
Push(w) == /\ wpc[w] = "push" /\ head < 3
           /\ head' = head + 1 /\ wk' = [wk EXCEPT ![w] = head + 1]
           /\ wpc' = [wpc EXCEPT ![w] = "read"]
           /\ UNCHANGED <<rows, moves, mark, follows, stolen, fails, wmoves, wlive, cron, people>>

WRead(w) == /\ wpc[w] = "read"
            /\ wmoves' = [wmoves EXCEPT ![w] = moves] /\ wlive' = [wlive EXCEPT ![w] = XRows]
            /\ wpc' = [wpc EXCEPT ![w] = "store"]
            /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wk, cron, people>>

WStore(w) == /\ wpc[w] = "store"
             /\ Store(wk[w], wmoves[w], wlive[w])
             /\ wpc' = [wpc EXCEPT ![w] = "done"]
             /\ UNCHANGED <<head, fails, wk, wmoves, wlive, cron, people>>

WFail(w) == /\ wpc[w] \in {"read", "store"} /\ fails < MaxFail
            /\ fails' = fails + 1 /\ wpc' = [wpc EXCEPT ![w] = "done"]
            /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, wk, wmoves, wlive, cron, people>>

\* syncCatalogs: the watermark first, then the head; one that is the watermark read is skipped.
Mark == /\ cpc = "idle" /\ runs < MaxCron
        /\ runs' = runs + 1 /\ cmark' = mark /\ cpc' = "list"
        /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
                       ck, cmoves, clive, people>>

List == /\ cpc = "list"
        /\ IF head = cmark THEN /\ cpc' = "idle" /\ UNCHANGED ck
                            ELSE /\ cpc' = "read" /\ ck' = head
        /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
                       cmoves, clive, runs, cmark, people>>

CRead == /\ cpc = "read"
         /\ cmoves' = moves /\ clive' = XRows /\ cpc' = "store"
         /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
                        ck, runs, cmark, people>>

CStore == /\ cpc = "store"
          /\ Store(ck, cmoves, clive)
          /\ cpc' = "idle"
          /\ UNCHANGED <<head, fails, wpc, wk, wmoves, wlive, ck, cmoves, clive, runs, cmark, people>>

CFail == /\ cpc \in {"read", "store"} /\ fails < MaxFail
         /\ fails' = fails + 1 /\ cpc' = "idle"
         /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, wpc, wk, wmoves, wlive,
                        ck, cmoves, clive, runs, cmark, people>>

\* knownTarget: a path that is a topic in D1 now, any team's.
Check(p) == /\ fpc[p] = "check"
            /\ \E t \in rows \cup XRows : fwant' = [fwant EXCEPT ![p] = t]
            /\ fpc' = [fpc EXCEPT ![p] = "insert"]
            /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
                           cron>>

\* The insert: with FixFollow, a follow only of a path that is a topic as it runs (else "no such
\* area", and nothing written).
Insert(p) == /\ fpc[p] = "insert"
             /\ follows' = IF ~FixFollow \/ fwant[p] \in rows \cup XRows
                              THEN [follows EXCEPT ![p] = fwant[p]] ELSE follows
             /\ fpc' = [fpc EXCEPT ![p] = "done"]
             /\ UNCHANGED <<head, rows, moves, mark, stolen, fails, wpc, wk, wmoves, wlive, cron,
                            fwant>>

Next == \/ \E w \in Writers : Push(w) \/ WRead(w) \/ WStore(w) \/ WFail(w)
        \/ Mark \/ List \/ CRead \/ CStore \/ CFail
        \/ \E p \in People : Check(p) \/ Insert(p)

Spec == Init /\ [][Next]_vars

Paths == {"a", "b", "c"}
TypeOK == /\ head \in 1..3 /\ mark \in 1..3 /\ rows \subseteq Paths
          /\ follows \in [People -> Paths \cup {None}] /\ fails \in 0..MaxFail
          /\ cpc \in {"idle", "list", "read", "store"} /\ runs \in 0..MaxCron

Settled == /\ \A w \in Writers : wpc[w] \in {"push", "done"}
           /\ \A p \in People : fpc[p] \in {"check", "done"}
           /\ cpc = "idle" /\ mark = head

\* Settled, D1 is the head's tree and every follow is of one of its topics (or another team's).
Converged == Settled => /\ rows = Tree(head)
                        /\ \A p \in People : follows[p] \in {None} \cup rows \cup XRows

\* A follow of another team's topic stays its.
Kept == ~stolen
====
