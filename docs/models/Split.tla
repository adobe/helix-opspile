---- MODULE Split ----
(* Thread grouping: a split root stays out of its group, and a routed one in it.
   `dethread` and `splitOut` in src/rethread.js, the sweep that finishes a split
   (`sweepRethreads`, then `rethread`), and `target` and `routeReply` in src/post.js.
   docs/STATE-MACHINES.md, "Thread grouping"; docs/models/README.md runs it.

   Three roots of one channel: G, the first of a group; S, a conversation's root that Clef
   folded into G (`logical_via = 'clef'`); B, the root S's author posted right after it, folded
   into G as S's burst. Or (`Alone`) S a topic of its own, and B in it as its burst, until a
   re-threading folds S into G. People reply in S's platform thread (`Reply`): each reply is a
   message job, delivered at least once, that calls `dethread(S)` (src/normalizer.js). Its
   steps, each one D1 statement or one call:
     Read       SELECT * FROM threads (S): resume a split (`split_from`), or `splittable`
     Split      UPDATE logical_via = 'split', split_from
                  WHERE logical_thread = <read> AND routed_at IS NULL           (GuardRouted)
     File       markRootFile(S): its pile-2 file loses `logicalThread`             (R2)
     Next       SELECT the next root, B: still a burst of the group, and not routed?
     Move       UPDATE B SET logical_thread = S WHERE it is still the group's burst,
                  not routed                                                    (GuardBurst)
     BFile      markRootFile(B, S)                                                 (R2)
     Clear      teamsOf, notifyRoom, UPDATE split_from = NULL WHERE split_from = <group>
   A step's call may fail, before or after it took effect (a D1 or R2 call that timed out, D1
   overloaded, the isolate gone): the job is delivered again from the top, or, the last time,
   recorded in dead_jobs and dropped (`Fail`, MaxFail in all). `sweepRethreads` sends
   `{ rethread }` for a split whose `split_from` is set an hour after it was decided (`Sweep`);
   `rethread` sees the split (`Gate`) and calls `dethread`, as above.

   Somebody replies to the group in the inbox (`Routes`): `target(G)` picks the member that was
   active last (`Target`), `routeReply` sets its `routed_at` WHERE logical_thread = G AND
   routed_at IS NULL (`Route`), and the post goes out (`Post`): in S's platform thread, it is a
   person's reply there, whose job calls `dethread(S)`.

   A re-threading of S runs too (`Forced`): a forced one (scripts/replay.mjs --rethread), or the
   retry of S's first decision, whose job died after its write. Its steps:
     FRead      SELECT S: a split is resumed (dethread, in FJ), a routed root is left
     FDecide    embedding, Vectorize and Clef, seconds: G, or a topic of its own (a root with a
                  reply of its own is not folded)
     FWrite     UPDATE S's decision WHERE it is not split, nor routed           (GuardRethread)
     FFile      markRootFile(S, <decision>)                                        (R2)
     FNext      SELECT the next root: B, by S's author, continues S (it was S's burst); free if
                  it is not split, and in no group or in S's own (`joined`)
     FBurst     UPDATE B into S's group as its burst WHERE neither B nor S is split (GuardTail)
     FMoved     SELECT the roots in S's own group, or joined: B
     FMove      UPDATE B into S's group WHERE neither B nor S is split           (GuardTail)
     FMFile     markRootFile(B, <group>), if it moved                              (R2)
     FCheck     SELECT S: split meanwhile, `splitOut` again, in FJ, from S's file on,
                  after everything this job wrote                               (GuardCheck)
   Unless `FDies`, the re-threading's job (and its `splitOut` of FCheck) runs to its end; with
   it, any step may fail as a dethread job's, and the job is delivered again from FRead, or
   dropped (`FFail`). GuardFrom is `split_from`, written with the split and cleared last. Each
   `Guard` constant is the code as it is; a `SplitBroken*.cfg` takes one away.

   Timing: none assumed. A reply, a post and a re-threading come at any moment, between any two
   steps of a job, and the sweep may send a split out while its jobs still run (it waits an
   hour, and they are done in minutes, but the model holds without that).

   Promises:
     RoutedStays  a root the inbox replied in for its group stays in that group;
     SplitStays   a split root stays split: neither a re-threading nor a burst pulls it back;
     NoChain      no root ends up in a group whose key is in another group (but between a
                  re-threading's write of S and its move of the roots in S's own group);
     FinishedRows once nothing runs and the sweep has nothing to send, every split is
                  finished in D1: no `split_from` left, its burst root with it (unless that one
                  was routed);
     Finished     and the root files say so too.
   Split.cfg and SplitAlone.cfg check them all, the re-threading running to its end.
   SplitDies.cfg lets it die (not Alone: a re-threading that dies between folding S and moving
   B leaves a chain, which is re-threading's own) and checks the rows: a root file can then be
   left naming G, if the job dies after its file write landed after the split's, and before its
   FCheck. Nothing reads `logicalThread` back.

   Left out: the re-threading's vector and skeleton joins (alerts only, and an alert is never
   split); replies in B's platform thread (a burst member's own split, `apart`); a group whose
   key is folded meanwhile; two re-threadings of S at once.

   Code (compared with this model; `npm run models -- --stamp Split` after comparing again):
     src/rethread.js dethread 94df5723
     src/rethread.js splitOut 0dbbac0b
     src/rethread.js splittable 1f16222f
     src/rethread.js rethread 5c26029e
     src/rethread.js sweepRethreads 96757eca
     src/post.js target 4f38834a
     src/post.js routeReply 54ea9eef
*)
EXTENDS Naturals

CONSTANTS NReplies,      \* people's replies in S's platform thread
          MaxFail,       \* calls that fail, or jobs that die, in all
          Forced,        \* a re-threading of S runs too
          Routes,        \* somebody replies to the group in the inbox
          GuardFrom,     \* split_from is written with the split, and cleared last
          GuardRouted,   \* the split's UPDATE requires routed_at IS NULL
          GuardBurst,    \* splitOut's UPDATE of B requires that B is still the group's burst
          GuardRethread, \* re-threading's write leaves a split root, and a routed one, alone
          Alone,         \* S may also start as a root of its own, B as its burst
          FDies,         \* the re-threading's job may die, and be delivered again
          GuardTail,     \* re-threading's later UPDATEs leave a split root, and S split, alone
          GuardCheck     \* re-threading reads S again at its end, and finishes a split it finds

None == "none"
Members == {"S", "B"}
PostJob == NReplies + 1     \* the job of the inbox's post, in S's platform thread
SW == NReplies + 2          \* the sweep's job
FJ == NReplies + 3          \* the re-threading's call of dethread, for a split it finds
Jobs == 1..(NReplies + 3)
Idle == {"idle", "done"}

VARIABLES lt,        \* threads.logical_thread
          via,       \* threads.logical_via
          sf,        \* threads.split_from of S
          routed,    \* threads.routed_at IS NOT NULL
          file,      \* logicalThread in the root's pile-2 file
          replies,   \* people's replies in S's platform thread so far
          fails,     \* failures so far
          splitOnce, \* S's split was written
          pc, grp,   \* each job's step, and the group it read
          spc, sto,  \* the inbox's reply: its step, and the platform thread it goes to
          fpc, fdec, \* the re-threading: its step, and its decision
          fjoin,     \* the re-threading's `joined` has B
          fix        \* FJ finishes a split the re-threading found at its end (FCheck)
vars == <<lt, via, sf, routed, file, replies, fails, splitOnce, pc, grp, spc, sto, fpc, fdec,
          fjoin, fix>>

\* Folded: S in G by Clef, B with it as its burst. Alone: S a topic of its own, B its burst.
Init == /\ \E alone \in (IF Alone THEN BOOLEAN ELSE {FALSE}) :
             /\ lt = [t \in Members |-> IF ~alone THEN "G" ELSE IF t = "S" THEN None ELSE "S"]
             /\ file = lt
             /\ via = [t \in Members |-> IF t = "B" THEN "burst" ELSE IF alone THEN None
                                                                    ELSE "clef"]
        /\ sf = None
        /\ routed = [t \in Members |-> FALSE]
        /\ replies = 0 /\ fails = 0 /\ splitOnce = FALSE
        /\ pc = [j \in Jobs |-> "idle"] /\ grp = [j \in Jobs |-> None]
        /\ spc = "idle" /\ sto = None
        /\ fpc = "idle" /\ fdec = None /\ fjoin = FALSE /\ fix = FALSE

\* `answered(S)`: a person replied in S's platform thread, or the inbox's post is there.
Answered == replies > 0 \/ pc[PostJob] # "idle"

Restart(j) == IF j = SW THEN "gate" ELSE "read"

Others == <<spc, sto, fpc, fdec, fjoin, fix>>
Goto(j, s) == pc' = [pc EXCEPT ![j] = s]

\* The queue delivers the job again, or (its fifth attempt) records it in dead_jobs.
Fail(j) == /\ fails < MaxFail
           /\ (j = FJ /\ fix) => FDies    \* that is the re-threading's job
           /\ fails' = fails + 1
           /\ \E again \in BOOLEAN : Goto(j, IF again THEN Restart(j) ELSE "done")

\* ---- dethread and splitOut, for a reply's job, the sweep's, the re-threading's ----

Reply == /\ replies < NReplies
         /\ replies' = replies + 1
         /\ Goto(replies + 1, "read")
         /\ UNCHANGED <<lt, via, sf, routed, file, fails, splitOnce, grp, spc, sto, fpc, fdec, fjoin, fix>>

\* sweepRethreads: `split_from IS NOT NULL AND logical_via = 'split'`, an hour on.
Sweep == /\ pc[SW] \in Idle
         /\ via["S"] = "split" /\ sf # None
         /\ Goto(SW, "gate")
         /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, grp, Others>>

\* rethread: a split with `split_from` is resumed by dethread, anything else is left.
Gate(j) == /\ pc[j] = "gate"
           /\ Goto(j, IF via["S"] = "split" /\ sf # None THEN "read" ELSE "done")
           /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, grp, Others>>

\* dethread's SELECT, and splittable (S is no burst: `answered`).
Read(j) == /\ pc[j] = "read"
           /\ IF via["S"] = "split" /\ sf # None
                THEN grp' = [grp EXCEPT ![j] = sf] /\ Goto(j, "file")
              ELSE IF lt["S"] # None /\ via["S"] \notin {"reply", "burst"} /\ ~routed["S"]
                      /\ Answered
                THEN grp' = [grp EXCEPT ![j] = lt["S"]] /\ Goto(j, "split")
              ELSE Goto(j, "done") /\ UNCHANGED grp
           /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, Others>>

SplitCond(j) == /\ lt["S"] = grp[j]
                /\ GuardRouted => ~routed["S"]
DoSplit(j) == /\ lt' = [lt EXCEPT !["S"] = None]
              /\ via' = [via EXCEPT !["S"] = "split"]
              /\ sf' = IF GuardFrom THEN grp[j] ELSE None
              /\ splitOnce' = TRUE

Split(j) == /\ pc[j] = "split"
            /\ \/ /\ IF SplitCond(j)
                       THEN DoSplit(j) /\ Goto(j, "file")
                       ELSE Goto(j, "done") /\ UNCHANGED <<lt, via, sf, splitOnce>>
                  /\ UNCHANGED fails
               \/ /\ Fail(j)
                  /\ \/ SplitCond(j) /\ DoSplit(j)
                     \/ UNCHANGED <<lt, via, sf, splitOnce>>
            /\ UNCHANGED <<routed, file, replies, grp, Others>>

File(j) == /\ pc[j] = "file"
           /\ \/ file' = [file EXCEPT !["S"] = None] /\ Goto(j, "next") /\ UNCHANGED fails
              \/ Fail(j) /\ (file' = [file EXCEPT !["S"] = None] \/ UNCHANGED file)
           /\ UNCHANGED <<lt, via, sf, routed, replies, splitOnce, grp, Others>>

\* B goes along while it is a burst of the group, or of S (a try before moved it already).
BurstOf(j) == lt["B"] \in {grp[j], "S"} /\ via["B"] = "burst" /\ ~routed["B"]

NextRoot(j) == /\ pc[j] = "next"
               /\ Goto(j, IF BurstOf(j) THEN "move" ELSE "clear")
               /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, grp, Others>>

MoveCond(j) == GuardBurst => BurstOf(j)

Move(j) == /\ pc[j] = "move"
           /\ \/ /\ IF MoveCond(j)
                      THEN lt' = [lt EXCEPT !["B"] = "S"] /\ Goto(j, "bfile")
                      ELSE UNCHANGED lt /\ Goto(j, "clear")
                 /\ UNCHANGED fails
              \/ Fail(j) /\ ((MoveCond(j) /\ lt' = [lt EXCEPT !["B"] = "S"]) \/ UNCHANGED lt)
           /\ UNCHANGED <<via, sf, routed, file, replies, splitOnce, grp, Others>>

BFile(j) == /\ pc[j] = "bfile"
            /\ \/ file' = [file EXCEPT !["B"] = "S"] /\ Goto(j, "clear") /\ UNCHANGED fails
               \/ Fail(j) /\ (file' = [file EXCEPT !["B"] = "S"] \/ UNCHANGED file)
            /\ UNCHANGED <<lt, via, sf, routed, replies, splitOnce, grp, Others>>

Cleared(j) == sf' = IF sf = grp[j] THEN None ELSE sf

Clear(j) == /\ pc[j] = "clear"
            /\ \/ Cleared(j) /\ Goto(j, "done") /\ UNCHANGED fails
               \/ Fail(j) /\ (Cleared(j) \/ UNCHANGED sf)
            /\ UNCHANGED <<lt, via, routed, file, replies, splitOnce, grp, Others>>

\* ---- a reply to the group in the inbox: target, routeReply, the post ----

Target == /\ Routes /\ spc = "idle"
          /\ \E t \in {"G"} \cup {m \in Members : lt[m] = "G"} :
               /\ sto' = t
               /\ spc' = IF t = "G" THEN "done" ELSE "route"
          /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, pc, grp, fpc, fdec, fjoin, fix>>

Route == /\ spc = "route"
         /\ routed' = IF lt[sto] = "G" /\ ~routed[sto] THEN [routed EXCEPT ![sto] = TRUE]
                                                      ELSE routed
         /\ spc' = "post"
         /\ UNCHANGED <<lt, via, sf, file, replies, fails, splitOnce, pc, grp, sto, fpc, fdec, fjoin, fix>>

\* The post goes out (or fails, routed_at staying): in S's platform thread, its job dethreads S.
Post == /\ spc = "post"
        /\ spc' = "done"
        /\ \/ sto = "S" /\ Goto(PostJob, "read")
           \/ UNCHANGED pc
        /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, grp, sto, fpc, fdec, fjoin, fix>>

\* ---- a re-threading of S: rethread ----

\* Its job dies, before or after the step took effect: delivered again from the top (`again`),
\* or recorded in dead_jobs and dropped.
FFail == /\ FDies /\ fails < MaxFail
         /\ fails' = fails + 1
         /\ \E again \in BOOLEAN : fpc' = IF again THEN "again" ELSE "done"

\* The group it puts S in: G, or S's own (`logical || key`).
FGroup == IF fdec = None THEN "S" ELSE fdec

FRead == /\ Forced /\ fpc \in {"idle", "again"}
         /\ fjoin' = FALSE
         /\ IF via["S"] = "split"
              THEN /\ fpc' = "done"
                   /\ IF sf # None THEN Goto(FJ, "read") ELSE UNCHANGED pc
              ELSE /\ fpc' = IF routed["S"] /\ lt["S"] # None THEN "done" ELSE "decide"
                   /\ UNCHANGED pc
         /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, grp, spc, sto, fdec, fix>>

FDecide == /\ fpc = "decide"
           /\ \E d \in (IF Answered THEN {None} ELSE {None, "G"}) : fdec' = d
           /\ fpc' = "write"
           /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, pc, grp, spc, sto,
                          fjoin, fix>>

FCond == GuardRethread => (via["S"] # "split" /\ ~(routed["S"] /\ lt["S"] # None))
DoFWrite == /\ lt' = [lt EXCEPT !["S"] = fdec]
            /\ via' = [via EXCEPT !["S"] = IF fdec = None THEN None ELSE "clef"]

FWrite == /\ fpc = "write"
          /\ \/ /\ IF FCond THEN DoFWrite /\ fpc' = "file"
                                ELSE UNCHANGED <<lt, via>> /\ fpc' = "done"
                /\ UNCHANGED fails
             \/ FFail /\ ((FCond /\ DoFWrite) \/ UNCHANGED <<lt, via>>)
          /\ UNCHANGED <<sf, routed, file, replies, splitOnce, pc, grp, spc, sto, fdec, fjoin, fix>>

\* markRootFile(S, logical).
FFile == /\ fpc = "file"
         /\ \/ file' = [file EXCEPT !["S"] = fdec] /\ fpc' = "next" /\ UNCHANGED fails
            \/ FFail /\ (file' = [file EXCEPT !["S"] = fdec] \/ UNCHANGED file)
         /\ UNCHANGED <<lt, via, sf, routed, replies, splitOnce, pc, grp, spc, sto, fdec, fjoin, fix>>

\* The next root, B, by S's author minutes later, continues S (it was S's burst): `nextFree` is
\* that it is not split and in no group, or in one of `joined` (S's own). Clef is not asked
\* (`separate`): B is in a group.
FNext == /\ fpc = "next"
         /\ fpc' = IF via["B"] # "split" /\ lt["B"] \in {None, "S"} THEN "burst" ELSE "moved"
         /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, pc, grp, spc, sto,
                        fdec, fjoin, fix>>

\* GuardTail: the tail's UPDATEs require that neither the root they move nor S is split.
TailCond == GuardTail => (via["S"] # "split" /\ via["B"] # "split")
DoBurst == lt' = [lt EXCEPT !["B"] = FGroup] /\ via' = [via EXCEPT !["B"] = "burst"]

\* UPDATE B SET logical_thread = <group>, logical_via = 'burst'; `joined` gets B.
FBurst == /\ fpc = "burst"
          /\ \/ /\ IF TailCond THEN DoBurst /\ fjoin' = TRUE
                                   ELSE UNCHANGED <<lt, via, fjoin>>
                /\ fpc' = "moved" /\ UNCHANGED fails
             \/ FFail /\ ((TailCond /\ DoBurst) \/ UNCHANGED <<lt, via>>) /\ UNCHANGED fjoin
          /\ UNCHANGED <<sf, routed, file, replies, splitOnce, pc, grp, spc, sto, fdec, fix>>

\* SELECT the roots in one of `joined`, or in it: B, if it is in S's group or was joined.
FMoved == /\ fpc = "moved"
          /\ fpc' = IF lt["B"] = "S" \/ fjoin THEN "move" ELSE "check"
          /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, pc, grp, spc, sto,
                         fdec, fjoin, fix>>

DoMove == lt' = [lt EXCEPT !["B"] = FGroup]

\* UPDATE B SET logical_thread = <group>, then markRootFile(B, group) if it changed (FMFile).
FMove == /\ fpc = "move"
         /\ \/ /\ IF TailCond THEN DoMove /\ fpc' = "mfile"
                                  ELSE UNCHANGED lt /\ fpc' = "check"
               /\ UNCHANGED fails
            \/ FFail /\ ((TailCond /\ DoMove) \/ UNCHANGED lt)
         /\ UNCHANGED <<via, sf, routed, file, replies, splitOnce, pc, grp, spc, sto, fdec, fjoin, fix>>

FMFile == /\ fpc = "mfile"
          /\ \/ file' = [file EXCEPT !["B"] = FGroup] /\ fpc' = "check" /\ UNCHANGED fails
             \/ FFail /\ (file' = [file EXCEPT !["B"] = FGroup] \/ UNCHANGED file)
          /\ UNCHANGED <<lt, via, sf, routed, replies, splitOnce, pc, grp, spc, sto, fdec, fjoin, fix>>

\* GuardCheck: S is read again once the tail is written; split meanwhile, the split is finished
\* again (`splitOut`, from its root file on, in FJ), after everything this job wrote.
FCheck == /\ fpc = "check"
          /\ fpc' = "done"
          /\ IF GuardCheck /\ via["S"] = "split"
               THEN /\ Goto(FJ, "file")
                    /\ grp' = [grp EXCEPT ![FJ] = IF sf # None THEN sf ELSE fdec]
                    /\ fix' = TRUE
               ELSE UNCHANGED <<pc, grp, fix>>
          /\ UNCHANGED <<lt, via, sf, routed, file, replies, fails, splitOnce, spc, sto, fdec,
                         fjoin>>

Next == \/ Reply \/ Sweep \/ Target \/ Route \/ Post
        \/ FRead \/ FDecide \/ FWrite \/ FFile \/ FNext \/ FBurst \/ FMoved \/ FMove \/ FMFile
        \/ FCheck
        \/ \E j \in Jobs : \/ Gate(j) \/ Read(j) \/ Split(j) \/ File(j) \/ NextRoot(j)
                           \/ Move(j) \/ BFile(j) \/ Clear(j)

Spec == Init /\ [][Next]_vars

Groups == {None, "G", "S"}
TypeOK == /\ lt \in [Members -> Groups] /\ file \in [Members -> Groups]
          /\ via \in [Members -> {None, "clef", "burst", "split"}]
          /\ sf \in {None, "G"} /\ routed \in [Members -> BOOLEAN]
          /\ replies \in 0..NReplies /\ fails \in 0..MaxFail
          /\ pc \in [Jobs -> {"idle", "gate", "read", "split", "file", "next", "move", "bfile",
                              "clear", "done"}]
          /\ fpc \in {"idle", "again", "decide", "write", "file", "next", "burst", "moved", "move",
                      "mfile", "check", "done"}
          /\ fdec \in {None, "G"} /\ fjoin \in BOOLEAN

RoutedStays == \A t \in Members : routed[t] => lt[t] = "G"
SplitStays == splitOnce => lt["S"] = None /\ via["S"] = "split"
\* (but for the moment between a re-threading's write of S and its move of S's own roots)
NoChain == lt["B"] = "S" /\ lt["S"] # None => fpc \in {"file", "next", "burst", "moved", "move"}

Quiet == /\ \A j \in Jobs : pc[j] \in Idle
         /\ spc \in Idle /\ fpc \in Idle
         /\ ~(via["S"] = "split" /\ sf # None)
FinishedRows == Quiet => /\ sf = None
                         /\ splitOnce => (routed["B"] \/ lt["B"] = "S")
Finished == /\ FinishedRows
            /\ (Quiet /\ splitOnce) => /\ file["S"] = None
                                      /\ (routed["B"] \/ file["B"] = "S")
====
