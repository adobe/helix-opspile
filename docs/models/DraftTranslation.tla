---- MODULE DraftTranslation ----
(* A draft's translation, which the inbox shows under the draft: of the version it shows only.
   src/drafts.js `draftTranslation`, src/translate.js `translateDraft` and `keep`, ui/inbox.js
   `draftTranslationOf` and `loadDraftTranslation`; docs/STATE-MACHINES.md, "Translation";
   docs/models/README.md runs it.

   The draft is saved again at any time (Save: a new version, its `updated_at`; the text may be
   one it had before), and a page learns of it later, skipping versions (Learn: the room event;
   the page then makes a new `draftTranslations` entry, `tr`, for the version it shows). A page
   asks for the translation while its `tr` has none and none is on its way (Ask:
   `loadDraftTranslation`; again a minute after one failed), so a page may have two on their way,
   one of a `tr` it left. A request, GET /api/draft/translation, takes these steps, each one D1
   statement or one call:
     ReadDraft  draftsFor: SELECT the draft, its text and version together, at a read replica,
                which may be behind the primary
     ReadCache  translateDraft: SELECT source, body FROM translations WHERE message = <thread>|draft;
                the row is the answer when its source is the hash of the text read
     Model      the model translates the text
     Keep       keep: INSERT … ON CONFLICT DO UPDATE, its source and body in one statement
     Respond    the answer, `for` the version read, reaches the page, whose `loadDraftTranslation`
                keeps it on the `tr` it asked for when that is the version of the `tr`
   A request can fail at any step (Fail: the model, D1, the Worker or the network): what it kept
   stays, and the page asks again. The cron deletes the row at any time (Prune). Two pages ask.

   Promises: an answer is a translation of the text of the version it is `for` (Answers), and
   the translation a page shows under the draft is of the text it shows (Shows).

   Code (compared with this model; `npm run models -- --stamp DraftTranslation` after comparing
   again):
     src/drafts.js draftsFor d6d0a2c6
     src/drafts.js draftTranslation 274b1c1b
     src/translate.js keep dfe78a03
     src/translate.js translateDraft 8dcb15ee
     ui/inbox.js draftTranslationOf 646f1ffa
     ui/inbox.js loadDraftTranslation 5307c3af
*)
EXTENDS Naturals

CONSTANTS Body,       \* version -> the draft's text
          Pages,      \* the pages that show the draft
          MaxReq,     \* requests, in all
          FixSource,  \* the row is the answer only when its source is the hash of the text read
          FixFor      \* the page keeps an answer only when it is `for` the version it shows

\* The bounds of the configurations: three versions, the third with the first one's text again;
\* two pages with two requests in all (DraftTranslation.cfg), or one with four
\* (DraftTranslationRetries.cfg).
ABA == <<"A", "B", "A">>

Versions == DOMAIN Body
Texts == {Body[v] : v \in Versions}
MaxVer == CHOOSE v \in Versions : \A w \in Versions : w <= v
Reqs == 1..MaxReq
Stages == {"free", "read", "cache", "model", "keep", "respond", "gone"}
Busy == {"read", "cache", "model", "keep", "respond"}
\* A translation is written as the text it is of; "fail" is no answer, "none" no row or no item.
\* What a request no longer needs (a failed one's version and text, a done one's all) is cleared.
Free == [stage |-> "free", page |-> CHOOSE p \in Pages : TRUE, gen |-> 0, u |-> 1,
         b |-> Body[1], out |-> "fail"]

VARIABLES ver, seen, gen, tr, row, req
vars == <<ver, seen, gen, tr, row, req>>

Init == /\ ver = 1
        /\ seen = [p \in Pages |-> 1]
        /\ gen = [p \in Pages |-> 0]
        /\ tr = [p \in Pages |-> [item |-> "none", loading |-> FALSE]]
        /\ row = "none"
        /\ req = [k \in Reqs |-> Free]

Save == /\ ver < MaxVer
        /\ ver' = ver + 1
        /\ UNCHANGED <<seen, gen, tr, row, req>>

Learn(p) == /\ seen[p] # ver
            /\ seen' = [seen EXCEPT ![p] = ver]
            /\ gen' = [gen EXCEPT ![p] = @ + 1]
            /\ tr' = [tr EXCEPT ![p] = [item |-> "none", loading |-> FALSE]]
            /\ UNCHANGED <<ver, row, req>>

\* The first free request: which one is no matter.
Ask(p, k) == /\ req[k].stage = "free" /\ \A j \in 1..(k - 1) : req[j].stage # "free"
             /\ tr[p].item = "none" /\ ~tr[p].loading
             /\ req' = [req EXCEPT ![k] = [Free EXCEPT !.stage = "read", !.page = p,
                                                      !.gen = gen[p]]]
             /\ tr' = [tr EXCEPT ![p].loading = TRUE]
             /\ UNCHANGED <<ver, seen, gen, row>>

ReadDraft(k) == /\ req[k].stage = "read"
                /\ \E v \in 1..ver :
                     req' = [req EXCEPT ![k].stage = "cache", ![k].u = v, ![k].b = Body[v]]
                /\ UNCHANGED <<ver, seen, gen, tr, row>>

ReadCache(k) == /\ req[k].stage = "cache"
                /\ req' = IF row # "none" /\ (row = req[k].b \/ ~FixSource)
                            THEN [req EXCEPT ![k].stage = "respond", ![k].out = row]
                            ELSE [req EXCEPT ![k].stage = "model"]
                /\ UNCHANGED <<ver, seen, gen, tr, row>>

Model(k) == /\ req[k].stage = "model"
            /\ req' = [req EXCEPT ![k].stage = "keep", ![k].out = req[k].b]
            /\ UNCHANGED <<ver, seen, gen, tr, row>>

Keep(k) == /\ req[k].stage = "keep"
           /\ row' = req[k].b
           /\ req' = [req EXCEPT ![k].stage = "respond"]
           /\ UNCHANGED <<ver, seen, gen, tr>>

Fail(k) == /\ req[k].stage \in Busy /\ ~(req[k].stage = "respond" /\ req[k].out = "fail")
           /\ req' = [req EXCEPT ![k] = [Free EXCEPT !.stage = "respond", !.page = req[k].page,
                                                      !.gen = req[k].gen]]
           /\ UNCHANGED <<ver, seen, gen, tr, row>>

\* The answer reaches the `tr` it was asked for; one the page left keeps it, and shows nothing.
Respond(k) == LET p == req[k].page
                  r == req[k]
              IN /\ r.stage = "respond"
                 /\ req' = [req EXCEPT ![k] = [Free EXCEPT !.stage = "gone"]]
                 /\ tr' = IF gen[p] = r.gen
                            THEN [tr EXCEPT ![p] = [loading |-> FALSE,
                                   item |-> IF r.out # "fail" /\ (r.u = seen[p] \/ ~FixFor)
                                              THEN r.out ELSE "none"]]
                            ELSE tr
                 /\ UNCHANGED <<ver, seen, gen, row>>

Prune == /\ row # "none"
         /\ row' = "none"
         /\ UNCHANGED <<ver, seen, gen, tr, req>>

Next == \/ Save \/ Prune
        \/ \E p \in Pages : Learn(p) \/ \E k \in Reqs : Ask(p, k)
        \/ \E k \in Reqs : ReadDraft(k) \/ ReadCache(k) \/ Model(k) \/ Keep(k) \/ Fail(k)
                           \/ Respond(k)

Spec == Init /\ [][Next]_vars

TypeOK == /\ ver \in Versions /\ seen \in [Pages -> Versions]
          /\ tr \in [Pages -> [item : Texts \cup {"none"}, loading : BOOLEAN]]
          /\ row \in Texts \cup {"none"}
          /\ \A k \in Reqs : req[k].stage \in Stages /\ req[k].out \in Texts \cup {"fail"}

\* What the server answers is of the text of the version it names.
Answers == \A k \in Reqs : (req[k].stage = "respond" /\ req[k].out # "fail")
                             => req[k].out = Body[req[k].u]

\* Under the draft, the translation of that draft's text, never of another version's.
Shows == \A p \in Pages : tr[p].item # "none" => tr[p].item = Body[seen[p]]
====
