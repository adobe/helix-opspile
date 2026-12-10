---- MODULE ConceptEdit ----
(* A long concept read in pages and written back whole: git_read (`readPages`, `pageOf` in
   src/agent/pages.js, `readText` in src/agent/repos.js) and kb_write (`apply` in
   src/agent/kbwrite.js, `shrinkProblem` and `droppedEnd` in src/agent/shrink.js);
   docs/STATE-MACHINES.md, "Concept read and written back"; `npm run models` checks it.

   The concept is longer than a page: its first page's lines (p1) and its last's (p2), each about
   half of it (pageOf cuts a long file into pages of about the same size), so each is far more than
   the MIN_LOSS kb_write lets a change drop of the file's end unsaid. An agent A changes a line of
   the first page, in these steps, each one tool call:
     Read1   git_read: the head's first page, and its blob hash h
     Read2   git_read with the offset and hash the first page gave: page 2 of version h, whatever
             the head is now (Pin). Without Pin, page 2 of the head, and its hash, which A then
             takes as its base
     Skip    A writes without reading page 2: what it got was cut (pi's bound, which a tool
             result without an output schema gave a codemode script), or it did not read on
     Write   kb_write of what it read, its change made, with its base: refused when the head is
             not the base (a colleague wrote since), and (Guard) when it drops the head's end;
             A reads again after a refusal, up to MaxTries
   A colleague B writes the file once, at any time, one step (its own read and write are A's
   steps again): a line added to the first page's part or the last's, from the head.
   Timing: none is modelled. Bounds: one agent, one colleague, two tries. Nobody here means to
   remove anything (`shorten`): whatever a write leaves out is lost.

   Promise: no line that was in the file is ever gone.
   ConceptEditBrokenPin.cfg: page 2 of the head and its hash as base: B's line in the first page
   is written over. ConceptEditBrokenGuard.cfg: no check of what a write drops: a write from the
   first page only deletes the end, as the cut script result did.

   Code (compared with this model; `npm run models -- --stamp ConceptEdit` after comparing):
     src/agent/pages.js pageOf 619ab7a0
     src/agent/pages.js readPages 64496d32
     src/agent/repos.js readText 46a29453
     src/agent/kbwrite.js apply 30f1adb0
     src/agent/shrink.js droppedEnd e813bfdd
     src/agent/shrink.js shrinkProblem 11f58570
*)
EXTENDS Naturals

CONSTANTS MaxTries,  \* A's writes, refused ones included
          Pin,       \* a later page is read by the hash the first one gave
          Guard      \* kb_write refuses a change that drops the end of its file unsaid

Lines == {"x", "y", "a", "b"}
Empty == [p1 |-> {}, p2 |-> {}]
LinesOf(f) == f.p1 \cup f.p2
MaxVer == MaxTries + 2

VARIABLES file, ver, hist, ever, pc, seen1, seen2, h, base, tries, bDone
vars == <<file, ver, hist, ever, pc, seen1, seen2, h, base, tries, bDone>>

\* A concept of two pages: x in the first one's part, y in the last's.
Init == /\ file = [p1 |-> {"x"}, p2 |-> {"y"}]
        /\ ver = 0
        /\ hist = [v \in 0..MaxVer |-> IF v = 0 THEN [p1 |-> {"x"}, p2 |-> {"y"}] ELSE Empty]
        /\ ever = {"x", "y"}
        /\ pc = "read1" /\ seen1 = {} /\ seen2 = {} /\ h = 0 /\ base = 0
        /\ tries = 0 /\ bDone = FALSE

Commit(f) == /\ file' = f /\ ver' = ver + 1 /\ hist' = [hist EXCEPT ![ver + 1] = f]
             /\ ever' = ever \cup LinesOf(f)

\* The colleague: a line added to either part of the head, base the head.
BWrite == /\ ~bDone /\ ver < MaxVer /\ bDone' = TRUE
          /\ \E part \in {"p1", "p2"} :
               Commit(IF part = "p1" THEN [file EXCEPT !.p1 = @ \cup {"b"}]
                                     ELSE [file EXCEPT !.p2 = @ \cup {"b"}])
          /\ UNCHANGED <<pc, seen1, seen2, h, base, tries>>

Read1 == /\ pc = "read1" /\ tries < MaxTries
         /\ seen1' = file.p1 /\ h' = ver /\ base' = ver /\ pc' = "read2"
         /\ UNCHANGED <<file, ver, hist, ever, seen2, tries, bDone>>

Read2 == /\ pc = "read2"
         /\ IF Pin THEN seen2' = hist[h].p2 /\ base' = h
                   ELSE seen2' = file.p2 /\ base' = ver
         /\ pc' = "write"
         /\ UNCHANGED <<file, ver, hist, ever, seen1, h, tries, bDone>>

Skip == /\ pc = "read2" /\ seen2' = {} /\ pc' = "write"
        /\ UNCHANGED <<file, ver, hist, ever, seen1, h, base, tries, bDone>>

\* What kb_write refuses unsaid: the head's end gone, none of its last page's lines kept.
Drops(f) == file.p2 # {} /\ f.p2 \cap file.p2 = {}

Write == /\ pc = "write" /\ ver < MaxVer /\ tries' = tries + 1
         /\ LET f == [p1 |-> seen1 \cup {"a"}, p2 |-> seen2] IN
              IF base = ver /\ ~(Guard /\ Drops(f))
                THEN Commit(f) /\ pc' = "done"
                ELSE pc' = "read1" /\ UNCHANGED <<file, ver, hist, ever>>
         /\ UNCHANGED <<seen1, seen2, h, base, bDone>>

Next == BWrite \/ Read1 \/ Read2 \/ Skip \/ Write

Spec == Init /\ [][Next]_vars

TypeOK == /\ file.p1 \subseteq Lines /\ file.p2 \subseteq Lines /\ ver \in 0..MaxVer
          /\ pc \in {"read1", "read2", "write", "done"} /\ tries \in 0..MaxTries

\* Every line the file ever had, it has.
NoLoss == ever \subseteq LinesOf(file)
====
