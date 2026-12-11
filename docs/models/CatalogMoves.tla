---- MODULE CatalogMoves ----
(* The compile of a team's catalog and its moves: what D1 keeps under an id a technology had
   (team_follows, person_follows, thread_tech, extraction rules, the portal's requests) rewritten
   to the id it has now, while a write's compile and the cron's run at once, either of them
   perhaps of an older commit. src/catalog.js `storeCatalog` over `rewrites`,
   src/agent/kbwrite.js `compileTree`, src/catalogsync.js `syncCatalogs`, src/follows.js
   `setTeamFollow` and `setPersonFollow` over `insertTechFollow`. As TopicMoves.tla for the topics, which the same batch
   compiles. docs/STATE-MACHINES.md, "Catalog compile"; docs/models/README.md runs it.

   Team Y's knowledge base goes through three commits: 1 has technology a, 2 moves it to b (b's
   file lists a in `moved_from`), 3 moves it to c (c lists b and a). Two writes push 2 and 3 (git
   orders the pushes; a write compiles the tree it pushed, so the first may compile after the
   second), then each compiles:
     Push     the push: the head is its commit
     Read     storeCatalog's reads before its batch (none now; with ~FixAtBatch, as the code once
              did, the team's `tech_moves` and the other teams' ids of tech_stack)
     Store    the batch, one D1 transaction: the team's rows of tech_stack are its commit's
              catalog, each move's rewrites (the follows of the old id to the new) where it is new
              and its old id is no team's technology, `tech_moves` the commit's moves, the
              watermark (`catalog_commit`) the commit compiled
              (then a row of `taxonomy_changes`, a log nothing here reads: not modelled)
     Fail     compileTree's catch: nothing stored, the watermark as it was
   The cron runs `MaxCron` times: Mark reads the watermark (its SELECT of knowledge_bases), List
   the head (listFiles; a head that is the watermark it read is skipped), then Read and Store of
   the commit it listed, as a write's.
   A team and a person follow once each (setTeamFollow, setPersonFollow): Check, `known`, finds an
   id that is an enabled technology in D1 then; Insert writes the follow, with FixFollow only while
   the id is one as the insert runs (`INSERT … SELECT … WHERE` it is), else as Check found it.
   Team X's catalog has id a throughout when `Other` (an id is one technology, whichever team's
   file it is). A row written in D1 (no file, `path` NULL) is deleted by a move of its id as the
   follows are rewritten, and is not modelled apart. Labels: a label job that asked with an older
   catalog writes thread_tech under its ids; the thread's next label writes them again.

   Promises: once no compile or follow is running and the watermark is the head (Settled), D1's
   rows are the head's catalog and every follow is of a technology D1 has (Converged); and no
   rewrite moves a follow off an id that is a technology of another team's catalog (Kept).

   Code (compared with this model; `npm run models -- --stamp CatalogMoves` after comparing again):
     src/catalog.js storeCatalog 43358dc2
     src/catalog.js rewrites 47da56a7
     src/agent/kbwrite.js compileTree 9e8775b4
     src/catalogsync.js syncCatalogs 231e7785
     src/follows.js setTeamFollow 564eef77
     src/follows.js setPersonFollow 788a2c39
     src/follows.js insertTechFollow 29717616
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Other,       \* team X's catalog has id a
          MaxCron,     \* cron runs
          MaxFail,     \* compiles that fail, in all
          FixAtBatch,  \* a move's rewrites decide in the batch, from what D1 has then
          FixReplace,  \* the batch replaces the team's tech_moves with its commit's
          FixLive,     \* a move whose old id is a technology of a team's catalog rewrites nothing
          FixMark,     \* the watermark is the commit compiled, not the head when it is stored
          FixFollow    \* a follow is inserted only while its id is a technology

Writers == {"w1", "w2"}
Followers == {"team", "person"}
None == "none"

Catalog(k) == CASE k = 1 -> {"a"} [] k = 2 -> {"b"} [] k = 3 -> {"c"}
Moves(k) == CASE k = 1 -> {} [] k = 2 -> {<<"a", "b">>} [] k = 3 -> {<<"b", "c">>, <<"a", "c">>}
XRows == IF Other THEN {"a"} ELSE {}

VARIABLES head, rows, moves, mark, follows, stolen, fails,
          wpc, wk, wmoves, wlive,
          cpc, ck, cmoves, clive, runs, cmark,
          fpc, fwant
vars == <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
          cpc, ck, cmoves, clive, runs, cmark, fpc, fwant>>
cron == <<cpc, ck, cmoves, clive, runs, cmark>>
followers == <<fpc, fwant>>

Init == /\ head = 1 /\ rows = Catalog(1) /\ moves = Moves(1) /\ mark = 1
        /\ follows = [f \in Followers |-> None] /\ stolen = FALSE /\ fails = 0
        /\ wpc = [w \in Writers |-> "push"] /\ wk = [w \in Writers |-> 0]
        /\ wmoves = [w \in Writers |-> {}] /\ wlive = [w \in Writers |-> {}]
        /\ cpc = "idle" /\ ck = 0 /\ cmoves = {} /\ clive = {} /\ runs = 0 /\ cmark = 0
        /\ fpc = [f \in Followers |-> "check"] /\ fwant = [f \in Followers |-> None]

\* The batch of commit k, `seen` and `live` what a compile read before it.
Store(k, seen, live) ==
  LET had == IF FixAtBatch THEN moves ELSE seen
      ids == IF FixAtBatch THEN XRows \cup Catalog(k) ELSE live \cup Catalog(k)
      fresh == {m \in Moves(k) : m \notin had /\ (~FixLive \/ m[1] \notin ids)}
      to(f) == CHOOSE m \in fresh : m[1] = follows[f]
      moved(f) == \E m \in fresh : m[1] = follows[f]
  IN /\ follows' = [f \in Followers |-> IF moved(f) THEN to(f)[2] ELSE follows[f]]
     /\ stolen' = (stolen \/ \E f \in Followers : moved(f) /\ follows[f] \in XRows)
     /\ rows' = Catalog(k)
     /\ moves' = IF FixReplace THEN Moves(k) ELSE moves \cup Moves(k)
     /\ mark' = IF FixMark THEN k ELSE head

\* git puts the pushes in one order: the head moves on by one.
Push(w) == /\ wpc[w] = "push" /\ head < 3
           /\ head' = head + 1 /\ wk' = [wk EXCEPT ![w] = head + 1]
           /\ wpc' = [wpc EXCEPT ![w] = "read"]
           /\ UNCHANGED <<rows, moves, mark, follows, stolen, fails, wmoves, wlive, cron, followers>>

WRead(w) == /\ wpc[w] = "read"
            /\ wmoves' = [wmoves EXCEPT ![w] = moves] /\ wlive' = [wlive EXCEPT ![w] = XRows]
            /\ wpc' = [wpc EXCEPT ![w] = "store"]
            /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wk, cron, followers>>

WStore(w) == /\ wpc[w] = "store"
             /\ Store(wk[w], wmoves[w], wlive[w])
             /\ wpc' = [wpc EXCEPT ![w] = "done"]
             /\ UNCHANGED <<head, fails, wk, wmoves, wlive, cron, followers>>

WFail(w) == /\ wpc[w] \in {"read", "store"} /\ fails < MaxFail
            /\ fails' = fails + 1 /\ wpc' = [wpc EXCEPT ![w] = "done"]
            /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, wk, wmoves, wlive, cron,
                           followers>>

\* syncCatalogs: the watermark first, then the head; one that is the watermark read is skipped.
Mark == /\ cpc = "idle" /\ runs < MaxCron
        /\ runs' = runs + 1 /\ cmark' = mark /\ cpc' = "list"
        /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
                       ck, cmoves, clive, followers>>

List == /\ cpc = "list"
        /\ IF head = cmark THEN /\ cpc' = "idle" /\ UNCHANGED ck
                            ELSE /\ cpc' = "read" /\ ck' = head
        /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
                       cmoves, clive, runs, cmark, followers>>

CRead == /\ cpc = "read"
         /\ cmoves' = moves /\ clive' = XRows /\ cpc' = "store"
         /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
                        ck, runs, cmark, followers>>

CStore == /\ cpc = "store"
          /\ Store(ck, cmoves, clive)
          /\ cpc' = "idle"
          /\ UNCHANGED <<head, fails, wpc, wk, wmoves, wlive, ck, cmoves, clive, runs, cmark,
                         followers>>

CFail == /\ cpc \in {"read", "store"} /\ fails < MaxFail
         /\ fails' = fails + 1 /\ cpc' = "idle"
         /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, wpc, wk, wmoves, wlive,
                        ck, cmoves, clive, runs, cmark, followers>>

\* known: an id that is a technology of tech_stack now, any team's.
Check(f) == /\ fpc[f] = "check"
            /\ \E t \in rows \cup XRows : fwant' = [fwant EXCEPT ![f] = t]
            /\ fpc' = [fpc EXCEPT ![f] = "insert"]
            /\ UNCHANGED <<head, rows, moves, mark, follows, stolen, fails, wpc, wk, wmoves, wlive,
                           cron>>

\* The insert: with FixFollow, a follow only of an id that is a technology as it runs (else "no
\* tech stack has that technology", and nothing written).
Insert(f) == /\ fpc[f] = "insert"
             /\ follows' = IF ~FixFollow \/ fwant[f] \in rows \cup XRows
                              THEN [follows EXCEPT ![f] = fwant[f]] ELSE follows
             /\ fpc' = [fpc EXCEPT ![f] = "done"]
             /\ UNCHANGED <<head, rows, moves, mark, stolen, fails, wpc, wk, wmoves, wlive, cron,
                            fwant>>

Next == \/ \E w \in Writers : Push(w) \/ WRead(w) \/ WStore(w) \/ WFail(w)
        \/ Mark \/ List \/ CRead \/ CStore \/ CFail
        \/ \E f \in Followers : Check(f) \/ Insert(f)

Spec == Init /\ [][Next]_vars

Ids == {"a", "b", "c"}
TypeOK == /\ head \in 1..3 /\ mark \in 1..3 /\ rows \subseteq Ids
          /\ follows \in [Followers -> Ids \cup {None}] /\ fails \in 0..MaxFail
          /\ cpc \in {"idle", "list", "read", "store"} /\ runs \in 0..MaxCron

Settled == /\ \A w \in Writers : wpc[w] \in {"push", "done"}
           /\ \A f \in Followers : fpc[f] \in {"check", "done"}
           /\ cpc = "idle" /\ mark = head

\* Settled, D1 is the head's catalog and every follow is of one of its technologies (or another
\* team's).
Converged == Settled => /\ rows = Catalog(head)
                        /\ \A f \in Followers : follows[f] \in {None} \cup rows \cup XRows

\* A follow of another team's technology stays its.
Kept == ~stolen
====
