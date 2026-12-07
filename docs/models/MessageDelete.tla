---- MODULE MessageDelete ----
(* A reply sent from the inbox and taken back by Undo: the page (ui/inbox.js, "taking a send
   back" and "replies kept until they arrive"), POST /api/delete (`remove` in src/edit.js, and the
   platforms' deletes), and the NORMALIZE jobs that write the message's pile-2 file
   (`writeMessage` in src/channels.js) and its D1 row (`indexMessage`), which run at once.
   docs/STATE-MACHINES.md, "Message delete"; docs/models/README.md runs it.

   The platform took the reply (`postedId`); the toast says so, with Undo. Its jobs (Jobs: the
   post's, an edit's, the deletion's, a post's again: a redelivery) are these steps each:
     Read      `readFile`: the file and its etag                        (got, seen)
     Put       `writeMessage`'s put of `merge(got, op)`, nothing when that is `got`: over the
               object it read (its etag, or none there) or read again, with FixPut; blindly
               without. `WRITE_TRIES` reads again, more than up to four jobs at once can need.
     Index     `indexMessage`: `deleted = MAX(deleted, excluded.deleted)`, one statement
   The deletion's job runs once the platform deleted it.

   The page (one, then the page a reload or a crash leaves: Deaths):
     Click     Undo, in the page that sent it, once: `takeBack` keeps the reply as being taken
               back (`undoing`, FixKeep), in the page and in localStorage (`saveSending`), also
               one whose message had come
     Ask       POST /api/delete (`deleteSent`)
     Serve     `remove`: deleted in D1 already, it answers ok; else the platform deletes it, and
               a message gone already is gone as asked (FixGone; without, the portal said 404).
               Microsoft's 429 or 503 is asked again within it (src/graphretry.js): a delete
               does the same twice, and one that went the first time is gone already, so it
               stays one step; one still throttled is refused, as Hear refused
     Drop      the request lost before the Worker, or on it before the platform (MaxLost in all)
     Hear      ok: the reply goes and its text is back in the box. Refused: it stays, sent.
               No answer, or the Worker's 5xx: asked again, Tries in all, then the text is back
               all the same, unsure (FixAgain; without, the page gave up: `write` threw)
     Settle    the thread's render (`openThread`): a reply whose message is in the thread goes,
               unless it is being taken back (`sendingStays`, FixKeep)
     Die       a reload or a crash: the page's memory goes, its request goes on without it
     Reload    `restoreSending`: the next page has what the store has, and asks again for a
               reply being taken back (FixKeep)

   Promises:
     TombstoneFinal  once the deletion's job wrote, the file is deleted for good
     NewestKept      once the edit's job wrote, the file is never older while live
     TextKept        a deleted reply's text is in the box, or the page or its store has the reply
     UndoEnds        a reply is being taken back only while its page asks

   Left out: several tabs (`followSending` copies `undoing`, and a tab that has one keeps it until
   a page asks again), Undo of a new thread (`unpost`: not kept in localStorage, and it asks again
   as `takeBack` does), Delete in the message's menu (`deleteNow`: the text is not put back),
   refusals other than gone already (403, `cant_delete_message`: the reply stays sent, as Hear
   refused), a day's expiry of a kept reply, the five minutes `state.deleting` shows it, and the
   box past a reload (text back in it is the person's, as what they type: a reload loses both).

   Bounds: the four jobs above, Tries = 2, MaxLost = 2, Deaths = 1 (MessageDelete.cfg). Each
   Broken configuration turns one fix off and fails: BrokenPut and BrokenPutEdit (the deletion's
   or the edit's write put over by a job that read before it), BrokenAgain (a lost answer leaves
   the reply being taken back), BrokenKeep (a reload during Undo forgets it, and the reply settles
   while the deletion goes on), BrokenGone (asked again after a lost answer, the deletion of the
   message gone already is refused, and the reply settles on its tombstone, its text nowhere).

   Code (compared with this model; `npm run models -- --stamp MessageDelete` after comparing again):
     src/channels.js merge 346f00dd
     src/channels.js readFile 7750dc4e
     src/channels.js writeMessage 5a6f320c
     src/threads.js indexMessage 8791ae17
     src/edit.js remove d042a1ad
     src/edit.js deleteAsUser 6e2c7723
     src/agent/posting.js deleteAsApp 4402357d
     src/teamsbot.js deleteInTeams 030eca96
     src/portal/store.js deleteMessage 0777c4d1
     ui/inbox.js deleteSent 27b08712
     ui/inbox.js takeBack d3083082
     ui/inbox.js sendingStays 6720bea9
     ui/inbox.js restoredReply 1d76925c
     ui/inbox.js saveSending 4d38ad46
     ui/inbox.js restoreSending a542f400
*)
EXTENDS Naturals, Sequences

CONSTANTS Jobs,      \* the queue jobs of the message's file: "post", "edit", "delete"
          Tries,     \* asks of one Undo (DELETE_TRIES)
          MaxLost,   \* requests or answers lost, in all
          Deaths,    \* reloads or crashes of the page
          FixPut,    \* writeMessage puts only over the object it read
          FixAgain,  \* takeBack asks again without an answer, then puts the text back
          FixKeep,   \* the reply stays while it is being taken back, and a reload asks again
          FixGone    \* a deletion of a message gone already answers ok

\* The bounds of the configurations: the post's job, an edit's, the deletion's, the post's again.
PostEditDeleteAgain == <<"post", "edit", "delete", "post">>

J == DOMAIN Jobs
Files == {"none", "v1", "v2", "gone"}
Op(k) == CASE k = "post" -> "v1" [] k = "edit" -> "v2" [] k = "delete" -> "gone"
Order(f) == CASE f = "none" -> 0 [] f = "v1" -> 1 [] f = "v2" -> 2 [] f = "gone" -> 3
\* `merge`: a tombstone stays one, and otherwise the newer version wins.
Merge(f, k) == IF f = "gone" \/ Op(k) = "gone" THEN "gone"
               ELSE IF Order(Op(k)) > Order(f) THEN Op(k) ELSE f

VARIABLES platform, file, etag, pc, got, seen, indexed,
          alive, deaths, mem, stored, box, undo, tries, req, orphan, lost
jobVars == <<file, etag, pc, got, seen, indexed>>
pageVars == <<alive, deaths, mem, stored, box, undo, tries, req, orphan, lost>>
vars == <<platform, jobVars, pageVars>>

Init == /\ platform = "live" /\ file = "none" /\ etag = 0 /\ indexed = FALSE
        /\ pc = [j \in J |-> "read"] /\ got = [j \in J |-> "none"] /\ seen = [j \in J |-> 0]
        /\ alive = TRUE /\ deaths = 0 /\ mem = "sent" /\ stored = "sent" /\ box = FALSE
        /\ undo = "no" /\ tries = 0 /\ req = "none" /\ orphan = FALSE /\ lost = 0

\* ---- the jobs

Read(j) == /\ pc[j] = "read"
           /\ Jobs[j] # "delete" \/ platform = "gone"
           /\ got' = [got EXCEPT ![j] = file] /\ seen' = [seen EXCEPT ![j] = etag]
           /\ pc' = [pc EXCEPT ![j] = "put"]
           /\ UNCHANGED <<platform, file, etag, indexed, pageVars>>

Put(j) == /\ pc[j] = "put"
          /\ LET next == Merge(got[j], Jobs[j]) IN
               IF next = got[j]
                 THEN /\ pc' = [pc EXCEPT ![j] = "index"] /\ UNCHANGED <<file, etag>>
                 ELSE IF FixPut /\ etag # seen[j]
                   THEN /\ pc' = [pc EXCEPT ![j] = "read"] /\ UNCHANGED <<file, etag>>
                   ELSE /\ file' = next /\ etag' = etag + 1
                        /\ pc' = [pc EXCEPT ![j] = "index"]
          /\ got' = [got EXCEPT ![j] = "none"] /\ seen' = [seen EXCEPT ![j] = 0]
          /\ UNCHANGED <<platform, indexed, pageVars>>

Index(j) == /\ pc[j] = "index"
            /\ indexed' = (indexed \/ Jobs[j] = "delete")
            /\ pc' = [pc EXCEPT ![j] = "done"]
            /\ UNCHANGED <<platform, file, etag, got, seen, pageVars>>

\* ---- the page and the Worker

Click == /\ alive /\ deaths = 0 /\ undo = "no"
         /\ undo' = "asking"
         /\ IF FixKeep THEN mem' = "undoing" /\ stored' = "undoing"
                       ELSE UNCHANGED <<mem, stored>>
         /\ UNCHANGED <<platform, jobVars, alive, deaths, box, tries, req, orphan, lost>>

Ask == /\ alive /\ undo = "asking" /\ req = "none"
       /\ req' = "flying" /\ tries' = tries + 1
       /\ UNCHANGED <<platform, jobVars, alive, deaths, mem, stored, box, undo, orphan, lost>>

Answer == IF indexed \/ platform = "live" \/ FixGone THEN "ok" ELSE "refused"

\* `remove`, its answer heard or lost on the way back.
Serve(heard) == /\ req = "flying"
                /\ heard \/ lost < MaxLost
                /\ platform' = "gone"
                /\ req' = IF heard THEN Answer ELSE "lost"
                /\ lost' = IF heard THEN lost ELSE lost + 1
                /\ UNCHANGED <<jobVars, alive, deaths, mem, stored, box, undo, tries, orphan>>

Drop == /\ req = "flying" /\ lost < MaxLost
        /\ req' = "lost" /\ lost' = lost + 1
        /\ UNCHANGED <<platform, jobVars, alive, deaths, mem, stored, box, undo, tries, orphan>>

\* The request of a page that died: the Worker serves it, or it never got there.
Orphan(served) == /\ orphan
                  /\ orphan' = FALSE
                  /\ platform' = IF served THEN "gone" ELSE platform
                  /\ UNCHANGED <<jobVars, alive, deaths, mem, stored, box, undo, tries, req, lost>>

Back == mem' = "none" /\ stored' = "none" /\ box' = TRUE /\ undo' = "done"

Hear == /\ alive /\ req \in {"ok", "refused", "lost"}
        /\ req' = "none"
        /\ CASE req = "ok" -> Back
             [] req = "refused" ->
                  /\ mem' = IF mem = "undoing" THEN "sent" ELSE mem
                  /\ stored' = IF mem = "undoing" THEN "sent" ELSE stored
                  /\ undo' = "done" /\ UNCHANGED box
             [] req = "lost" ->
                  IF ~FixAgain THEN undo' = "done" /\ UNCHANGED <<mem, stored, box>>
                  ELSE IF tries < Tries THEN UNCHANGED <<mem, stored, box, undo>>
                  ELSE Back
        /\ UNCHANGED <<platform, jobVars, alive, deaths, tries, orphan, lost>>

Settle == /\ alive /\ mem = "sent" /\ file # "none"
          /\ mem' = "none" /\ stored' = "none"
          /\ UNCHANGED <<platform, jobVars, alive, deaths, box, undo, tries, req, orphan, lost>>

Die == /\ alive /\ deaths < Deaths
       /\ alive' = FALSE /\ deaths' = deaths + 1 /\ mem' = "none"
       /\ orphan' = (req = "flying") /\ req' = "none"
       /\ UNCHANGED <<platform, jobVars, stored, box, undo, tries, lost>>

Reload == /\ ~alive
          /\ alive' = TRUE /\ mem' = stored /\ tries' = 0
          /\ undo' = IF FixKeep /\ stored = "undoing" THEN "asking" ELSE "done"
          /\ UNCHANGED <<platform, jobVars, deaths, stored, box, req, orphan, lost>>

Next == \/ \E j \in J : Read(j) \/ Put(j) \/ Index(j)
        \/ Click \/ Ask \/ Serve(TRUE) \/ Serve(FALSE) \/ Drop \/ Hear \/ Settle
        \/ Orphan(TRUE) \/ Orphan(FALSE) \/ Die \/ Reload

Spec == Init /\ [][Next]_vars

TypeOK == /\ platform \in {"live", "gone"} /\ file \in Files /\ etag \in 0..Len(Jobs)
          /\ pc \in [J -> {"read", "put", "index", "done"}]
          /\ got \in [J -> Files] /\ seen \in [J -> 0..Len(Jobs)]
          /\ mem \in {"none", "sent", "undoing"} /\ stored \in {"none", "sent", "undoing"}
          /\ undo \in {"no", "asking", "done"} /\ req \in {"none", "flying", "ok", "refused", "lost"}
          /\ tries \in 0..Tries /\ lost \in 0..MaxLost /\ deaths \in 0..Deaths

Wrote(k) == \E j \in J : Jobs[j] = k /\ pc[j] \in {"index", "done"}

TombstoneFinal == Wrote("delete") => file = "gone"

NewestKept == Wrote("edit") => file \in {"v2", "gone"}

TextKept == platform = "live" \/ box \/ mem # "none" \/ stored # "none"

UndoEnds == (alive /\ undo # "asking") => mem # "undoing"
====
