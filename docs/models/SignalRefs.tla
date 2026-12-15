---- MODULE SignalRefs ----
(* A KB's signal references. An editor's post-push check and the cron both call indexSignalRefs.
   One KB, two runs. Version zero is the missing row. Each run reads its version (Begin), reads
   a Git head (Read), then the immutable tree and blobs of that commit (Files). A failed read
   or invalid declaration is a problem, not a snapshot with no references. Checking an already
   indexed head skips the blobs. Save is one conditional UPSERT, even for an unchanged head or
   a failure. Lost writes, failed D1 reads and deaths before Save publish nothing (stuttering).
   A fresh check can follow any successful or failed check. No timing or ordering assumed.

   Push changes the head; a later push can revert it. The generation distinguishes two reads
   of the same commit for the checker only. Commit 1 has a feed; commit 2 is a valid removal.
   NoRegression: no successful check older than an already published one can replace it.
   CompleteOnly: failure never publishes a partial snapshot. The index can lag a Git push until
   the next successful run; this checks safety, not eventual cron scheduling.

   Code (compared with this model; `npm run models -- --stamp SignalRefs` after comparing):
     src/signalrefs.js indexSignalRefs 0dc5afd2
     src/signalrefs.js snapshot 9ffbd229
     src/agent/repos.js treeFiles 3a354d03
*)
EXTENDS Naturals
CONSTANTS Runs, MaxPush, MaxRuns, Guard, Keep
VARIABLES generation, version, indexed, latest, pc, seen, snap, failed, starts, stale, partial
vars == <<generation, version, indexed, latest, pc, seen, snap, failed, starts, stale, partial>>
Head(g) == 1 + (g % 2)

Init == /\ generation = 0 /\ version = 0 /\ indexed = 0 /\ latest = 0
        /\ pc = [r \in Runs |-> "idle"] /\ seen = [r \in Runs |-> 0]
        /\ snap = [r \in Runs |-> 0] /\ failed = [r \in Runs |-> FALSE]
        /\ starts = 0 /\ stale = FALSE /\ partial = FALSE

Push == /\ generation < MaxPush /\ generation' = generation + 1
        /\ UNCHANGED <<version, indexed, latest, pc, seen, snap, failed, starts, stale, partial>>

Begin(r) == /\ pc[r] = "idle" /\ starts < MaxRuns
            /\ starts' = starts + 1 /\ pc' = [pc EXCEPT ![r] = "read"]
            /\ seen' = [seen EXCEPT ![r] = version]
            /\ UNCHANGED <<generation, version, indexed, latest, snap, failed, stale, partial>>

Read(r) == /\ pc[r] = "read" /\ snap' = [snap EXCEPT ![r] = generation]
           /\ pc' = [pc EXCEPT ![r] = "files"]
           /\ UNCHANGED <<generation, version, indexed, latest, seen, failed, starts, stale, partial>>

Files(r) == /\ pc[r] = "files"
            /\ \E f \in BOOLEAN : failed' = [failed EXCEPT ![r] = f]
            /\ pc' = [pc EXCEPT ![r] = "save"]
            /\ UNCHANGED <<generation, version, indexed, latest, seen, snap, starts, stale, partial>>

Save(r) == /\ pc[r] = "save"
           /\ LET wins == ~Guard \/ version = seen[r]
                  publish == wins /\ (~failed[r] \/ ~Keep)
              IN /\ version' = IF wins THEN version + 1 ELSE version
                 /\ indexed' = IF publish THEN Head(snap[r]) ELSE indexed
                 /\ latest' = IF publish THEN snap[r] ELSE latest
                 /\ stale' = (stale \/ (publish /\ snap[r] < latest /\ indexed # Head(snap[r])))
                 /\ partial' = (partial \/ (publish /\ failed[r]))
           /\ pc' = [pc EXCEPT ![r] = "idle"]
           /\ UNCHANGED <<generation, seen, snap, failed, starts>>

Next == Push \/ (\E r \in Runs : Begin(r) \/ Read(r) \/ Files(r) \/ Save(r))
Spec == Init /\ [][Next]_vars
TypeOK == /\ generation \in 0..MaxPush /\ version \in 0..MaxRuns
          /\ indexed \in 0..2 /\ latest \in 0..generation
NoRegression == ~stale
CompleteOnly == ~partial
====
