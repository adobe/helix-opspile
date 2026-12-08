---- MODULE LabelTitle ----
(* A thread's title, as label jobs write it: `labelThread` and `titleThread` in src/label.js,
   with src/grounded.js. docs/STATE-MACHINES.md, "Thread label"; docs/models/README.md runs it.

   Messages arrive one by one (`Posts`: whether each says something of its own, `saysNothing`),
   and label jobs run at any time, at once, and again (a message's job, the sweep, a relabel). A
   job is these steps, each one D1 statement, R2 read or call:
     ReadRow     SELECT * FROM threads, and the reactions           (through: what it labels)
     ReadLabel   SELECT labeled_through, title FROM labels          (was); the same through, and
                 not forced: unchanged, and nothing is written
     ReadFolder  threadMessages: the thread's files                 (snap: at least through)
     Ask         titleThread: no message of snap says something: no title, and no call. Else the
                 title model answers a title its messages ground, a guess (a topic they do not
                 name, `grounded` false), none, or fails. A guess or none is no title: `was`
                 stays while snap grounds it, else none. A failure is no title to write (KEEP).
     Write       the label's upsert: title = excluded.title, or for KEEP the row's title as it is
                 then (CASE WHEN ?17 THEN labels.title)
   A title is a read's: k is a title written from the first k messages, grounded in them. Messages
   are not deleted here (a deleted one's words ground no title the next label writes).

   Promises: no job writes a guess, and a guess written before does not outlive a job whose model
   answered; and a title is grounded in messages that say something of their own. Not promised: a
   job that read fewer messages may write after one that read more, and the label is then the
   older read's, its title and `labeled_through` too, so the next label or the sweep
   (`sweepLabels`, labeled_through < last_at) writes it again, as its other fields.

   Code (compared with this model; `npm run models -- --stamp LabelTitle` after comparing again):
     src/label.js titleThread 8c87f80b
     src/label.js labelThread 71ffd53d
*)
EXTENDS Naturals, Sequences

CONSTANTS Posts,      \* the messages, in order: TRUE for one that says something of its own
          NJobs,      \* label jobs
          Force,      \* jobs are forced (POST /api/admin/relabel): never unchanged
          FixNothing, \* the model is not asked when no message says something (`saysNothing`)
          FixGround,  \* a title that names nothing the messages say is none (`grounded`)
          FixClear,   \* a job writes the title it has, none too (not COALESCE with the row's)
          FixKeep     \* a failed title model writes the row's title then, not `was` it read

\* A caret, then its answer and another message: the case of the report.
CaretThenAnswer == <<FALSE, TRUE, FALSE>>

NONE == 0
GUESS == 98
KEEP == 99
M == Len(Posts)
J == 1..NJobs
Titles == {NONE, GUESS} \cup (1..M)
Grounded(t, s) == t \in 1..s
Says(s) == \E i \in 1..s : Posts[i]

VARIABLES n, row, pc, through, was, snap, title, failed, wrote
vars == <<n, row, pc, through, was, snap, title, failed, wrote>>

\* The root is there, and a title written before this change: a guess.
Init == /\ n = 1
        /\ row = [through |-> 0, title |-> GUESS]
        /\ pc = [j \in J |-> "start"]
        /\ through = [j \in J |-> 0] /\ was = [j \in J |-> NONE] /\ snap = [j \in J |-> 0]
        /\ title = [j \in J |-> NONE] /\ failed = [j \in J |-> FALSE]
        /\ wrote = [j \in J |-> FALSE]

Arrive == /\ n < M
          /\ n' = n + 1
          /\ UNCHANGED <<row, pc, through, was, snap, title, failed, wrote>>

ReadRow(j) == /\ pc[j] = "start"
              /\ through' = [through EXCEPT ![j] = n]
              /\ pc' = [pc EXCEPT ![j] = "label"]
              /\ UNCHANGED <<n, row, was, snap, title, failed, wrote>>

ReadLabel(j) == /\ pc[j] = "label"
                /\ was' = [was EXCEPT ![j] = row.title]
                /\ pc' = [pc EXCEPT ![j] = IF ~Force /\ row.through = through[j]
                                             THEN "done" ELSE "folder"]
                /\ UNCHANGED <<n, row, through, snap, title, failed, wrote>>

ReadFolder(j) == /\ pc[j] = "folder"
                 /\ snap' = [snap EXCEPT ![j] = n]
                 /\ pc' = [pc EXCEPT ![j] = "ask"]
                 /\ UNCHANGED <<n, row, through, was, title, failed, wrote>>

\* What a guess or no answer leaves: the title it had while its messages ground it.
Fallback(j) == IF Grounded(was[j], snap[j]) THEN was[j] ELSE NONE

Ask(j) == /\ pc[j] = "ask"
          /\ IF FixNothing /\ ~Says(snap[j])
               THEN /\ title' = [title EXCEPT ![j] = NONE]
                    /\ UNCHANGED failed
               ELSE \E a \in {"grounded", "guess", "none", "fail"} :
                      \* With nothing said, "grounded" stands for a guess that a mention's name
                      \* grounds ("Follow-up for Ada" for "@Ada ^").
                      /\ title' = [title EXCEPT ![j] =
                           CASE a = "grounded" -> snap[j]
                             [] a = "guess" -> IF FixGround THEN Fallback(j) ELSE GUESS
                             [] a = "none" -> Fallback(j)
                             [] a = "fail" -> IF FixKeep THEN KEEP ELSE was[j]]
                      /\ failed' = [failed EXCEPT ![j] = (a = "fail")]
          /\ pc' = [pc EXCEPT ![j] = "write"]
          /\ UNCHANGED <<n, row, through, was, snap, wrote>>

Write(j) == /\ pc[j] = "write"
            /\ row' = [through |-> through[j],
                       title |-> IF title[j] = KEEP \/ (~FixClear /\ title[j] = NONE)
                                   THEN row.title ELSE title[j]]
            /\ wrote' = [wrote EXCEPT ![j] = TRUE]
            /\ pc' = [pc EXCEPT ![j] = "done"]
            /\ UNCHANGED <<n, through, was, snap, title, failed>>

Next == \/ Arrive
        \/ \E j \in J : ReadRow(j) \/ ReadLabel(j) \/ ReadFolder(j) \/ Ask(j) \/ Write(j)

Spec == Init /\ [][Next]_vars

TypeOK == /\ n \in 1..M /\ row.through \in 0..M /\ row.title \in Titles
          /\ pc \in [J -> {"start", "label", "folder", "ask", "write", "done"}]
          /\ title \in [J -> Titles \cup {KEEP}]

\* No job writes a guess, and none outlives a job whose model answered.
NoGuess == row.title = GUESS => \A j \in J : wrote[j] => failed[j]

\* A title is grounded in messages that say something of their own.
TitleSays == row.title \in 1..M => Says(row.title)
====
