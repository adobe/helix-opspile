---- MODULE JoinImport ----
(* The history import of a Slack channel the app is in but the inbox never imported: the cron
   claims it and sends its job, and the queue's job imports it. `importJoined` and `startImport`
   in src/autojoin.js, `begin` and `runImport` in src/history.js. docs/STATE-MACHINES.md, "Slack
   auto-join"; docs/models/README.md runs it.

   Cron runs (`joinPublicChannels`, every twenty minutes, and two may overlap when one is slow)
   are numbered by their `run`, the time they started: a larger number is a newer run, whatever
   order their steps go in. Each takes these steps for the channel, each one D1 statement or one
   call:
     Read      importJoined: SELECT the channel's history_imports row          (seen)
     Claim     startImport: INSERT the row of its `run` ON CONFLICT DO NOTHING, and only when it
               inserted one, on                                                [FixClaim]
               before: a row written by what Read saw, INSERT OR REPLACE       [~FixClaim]
               Its `updated_at` is its `run`: nothing else wrote it (~touched).
     Send      NORMALIZE.send of the job: sent (SendOk), not sent and thrown (SendFail), or sent
               and thrown all the same (SendLost: a timeout); at most MaxFail in all
     Unclaim   the claim taken back after a throw, DELETE WHERE run AND:
                 updated_at = run AND pages = 0 AND cursor IS NULL AND skip = 0
                 AND done_at IS NULL                                     [Guard = "untouched"]
                 pages = 0 AND cursor IS NULL AND skip = 0 AND done_at IS NULL, before
                                                                           [Guard = "unmoved"]
                 pages = 0 AND cursor IS NULL AND done_at IS NULL, before  [Guard = "pages"]
                 nothing more                                              [Guard = "none"]
     Die       the isolate goes, or D1 is overloaded, between Claim and the end (MaxDie)
   A job, at least once (Redeliver, MaxDup in all), as src/history.js's:
     Begin     begin: INSERT the row of the job's `run` ON CONFLICT DO UPDATE WHERE it is newer,
               which writes `updated_at` (touched); and WHERE it is the job's own run that no page
               moved yet, the same as it was but `updated_at` (and its error)        [FixBegin]
     Page      runImport: SELECT the row, and when it is the job's run and not done, read a page
               of the channel and store its threads in pile 1 (imported: the store does not read
               the row, so the SELECT and it are one step here)
     Move      runImport: UPDATE the row on from where the page started, while it is still the
               job's run there: to done, or part of the first page (`skip`, when it stored its
               budget: pages and cursor are as they were), after which the job goes on from there;
               a row gone or replaced moves nothing, and no next page goes. The first page and the
               rest stand for the whole import: they go the same way (docs/STATE-MACHINES.md,
               "History import"). A delivery that dies after its store is delivered again.

   Promises:
     NoStuckClaim  once nothing runs, a row is done unless something died: a claim that no job
                   goes on from would keep every later run from importing the channel.
     NoRepeat      no cron run claims a channel whose import stored anything already.
   A claim left by a Die is that gap: `scripts/import.mjs --resume` sends it on.
   Left out: the lookup before the claim, and the ended row (LOOKUP_FAILED) of a channel Slack
   would not describe, which no job goes on from and the cron deletes a week later; a page's error
   kept on the row (it writes `updated_at`, and the queue retries the page) and the job's retries
   running out. Timestamps are taken as distinct: a job's `now` is not its claim's `run`.

   Code (compared with this model; `npm run models -- --stamp JoinImport` after comparing again):
     src/autojoin.js startImport eb5d191b
     src/autojoin.js importJoined de000aaa
     src/history.js begin 97acdb35
     src/history.js runImport 7eb2b5aa
*)
EXTENDS Naturals

CONSTANTS R,          \* cron runs, 1..R in the order of their `run`
          MaxFail,    \* sends that throw, in all
          MaxDie,     \* runs that die after their claim, in all
          MaxDup,     \* jobs the queue delivers again, in all
          FixClaim,   \* Claim inserts only where there is no row
          FixBegin,   \* Begin writes the row of its own run that no page moved yet
          Guard       \* what Unclaim asks of the row besides its run:
                      \* "untouched", "unmoved", "pages" or "none"

Runs == 1..R
\* `at`: 0 no page moved it, 1 part of the first (skip), 2 done. `touched`: `updated_at` is not
\* the claim's `run`, since something but the claim wrote the row.
NoRow == [ex |-> FALSE, run |-> 0, at |-> 0, touched |-> FALSE]
Claimed(r) == [ex |-> TRUE, run |-> r, at |-> 0, touched |-> FALSE]
Begun(r) == [ex |-> TRUE, run |-> r, at |-> 0, touched |-> TRUE]

VARIABLES row, pc, seen, job, fails, dies, dups, imported, repeat
vars == <<row, pc, seen, job, fails, dies, dups, imported, repeat>>

\* What Unclaim asks of the row, besides its run.
Untouched == CASE Guard = "untouched" -> row.at = 0 /\ ~row.touched
               [] Guard = "unmoved" -> row.at = 0
               [] Guard = "pages" -> row.at # 2
               [] OTHER -> TRUE

Init == /\ row = NoRow
        /\ pc = [r \in Runs |-> "read"] /\ seen = [r \in Runs |-> FALSE]
        /\ job = [r \in Runs |-> "none"]
        /\ fails = 0 /\ dies = 0 /\ dups = 0 /\ imported = FALSE /\ repeat = FALSE

Read(r) == /\ pc[r] = "read"
           /\ seen' = [seen EXCEPT ![r] = row.ex]
           /\ pc' = [pc EXCEPT ![r] = "claim"]
           /\ UNCHANGED <<row, job, fails, dies, dups, imported, repeat>>

Claim(r) == /\ pc[r] = "claim"
            /\ IF (FixClaim /\ ~row.ex) \/ (~FixClaim /\ ~seen[r])
                 THEN /\ row' = Claimed(r)
                      /\ repeat' = (repeat \/ imported)
                      /\ pc' = [pc EXCEPT ![r] = "send"]
                 ELSE /\ pc' = [pc EXCEPT ![r] = "done"]
                      /\ UNCHANGED <<row, repeat>>
            /\ UNCHANGED <<seen, job, fails, dies, dups, imported>>

SendOk(r) == /\ pc[r] = "send"
             /\ job' = [job EXCEPT ![r] = "queued"]
             /\ pc' = [pc EXCEPT ![r] = "done"]
             /\ UNCHANGED <<row, seen, fails, dies, dups, imported, repeat>>

SendFail(r) == /\ pc[r] = "send" /\ fails < MaxFail
               /\ fails' = fails + 1
               /\ pc' = [pc EXCEPT ![r] = "unclaim"]
               /\ UNCHANGED <<row, seen, job, dies, dups, imported, repeat>>

SendLost(r) == /\ pc[r] = "send" /\ fails < MaxFail
               /\ fails' = fails + 1
               /\ job' = [job EXCEPT ![r] = "queued"]
               /\ pc' = [pc EXCEPT ![r] = "unclaim"]
               /\ UNCHANGED <<row, seen, dies, dups, imported, repeat>>

Unclaim(r) == /\ pc[r] = "unclaim"
              /\ row' = IF row.ex /\ row.run = r /\ Untouched THEN NoRow ELSE row
              /\ pc' = [pc EXCEPT ![r] = "done"]
              /\ UNCHANGED <<seen, job, fails, dies, dups, imported, repeat>>

Die(r) == /\ pc[r] \in {"send", "unclaim"} /\ dies < MaxDie
          /\ dies' = dies + 1
          /\ pc' = [pc EXCEPT ![r] = "done"]
          /\ UNCHANGED <<row, seen, job, fails, dups, imported, repeat>>

Begin(r) == /\ job[r] = "queued"
            /\ row' = CASE ~row.ex \/ r > row.run -> Begun(r)
                        [] FixBegin /\ r = row.run /\ row.at = 0 -> [row EXCEPT !.touched = TRUE]
                        [] OTHER -> row
            /\ job' = [job EXCEPT ![r] = "page"]
            /\ UNCHANGED <<pc, seen, fails, dies, dups, imported, repeat>>

Page(r) == /\ job[r] = "page"
           /\ IF row.ex /\ row.run = r /\ row.at < 2
                THEN /\ imported' = TRUE
                     /\ job' = [job EXCEPT ![r] = "move"]
                ELSE /\ job' = [job EXCEPT ![r] = "over"]
                     /\ UNCHANGED imported
           /\ UNCHANGED <<row, pc, seen, fails, dies, dups, repeat>>

Move(r) == /\ job[r] = "move"
           /\ IF row.ex /\ row.run = r /\ row.at < 2
                THEN \E to \in (row.at + 1)..2 :
                       /\ row' = [row EXCEPT !.at = to, !.touched = TRUE]
                       /\ job' = [job EXCEPT ![r] = IF to = 2 THEN "over" ELSE "page"]
                ELSE /\ job' = [job EXCEPT ![r] = "over"]
                     /\ UNCHANGED row
           /\ UNCHANGED <<pc, seen, fails, dies, dups, imported, repeat>>

Redeliver(r) == /\ job[r] \in {"page", "move", "over"} /\ dups < MaxDup
                /\ dups' = dups + 1
                /\ job' = [job EXCEPT ![r] = "queued"]
                /\ UNCHANGED <<row, pc, seen, fails, dies, imported, repeat>>

Next == \E r \in Runs : \/ Read(r) \/ Claim(r) \/ SendOk(r) \/ SendFail(r) \/ SendLost(r)
                        \/ Unclaim(r) \/ Die(r) \/ Begin(r) \/ Page(r) \/ Move(r)
                        \/ Redeliver(r)

Spec == Init /\ [][Next]_vars

TypeOK == /\ row \in [ex : BOOLEAN, run : 0..R, at : 0..2, touched : BOOLEAN]
          /\ pc \in [Runs -> {"read", "claim", "send", "unclaim", "done"}]
          /\ job \in [Runs -> {"none", "queued", "page", "move", "over"}]
          /\ fails \in 0..MaxFail /\ dies \in 0..MaxDie /\ dups \in 0..MaxDup

Quiet == \A r \in Runs : pc[r] = "done" /\ job[r] \in {"none", "over"}

NoStuckClaim == (Quiet /\ dies = 0) => (row.ex => row.at = 2)

NoRepeat == ~repeat
====
