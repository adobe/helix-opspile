---- MODULE TopicDrafts ----
(* Drafts from the cron: the reconcile of a topic map, the cron's writes of drafts, a follow (and
   its confirmation), a person's dismissal, the compile of the tree into D1 and the removal of a
   stale draft, all on the files of one cluster at once. src/topicdrafts.js `reconcileMap` (with
   `reconcile` and `matchCluster`), `writeDrafts`, `writeDraft`, `removeDraft` and
   `removeStaleDrafts`; src/follows.js `setPersonFollowBy` (FOLLOWABLE_TOPIC, its insert);
   src/topicconfirm.js `confirmTopic`; src/topicsapi.js `changeArea` (a dismissal);
   src/agent/kbwrite.js `writeKnowledge` (a change with a `base` is written only over that blob, a
   `create` only where there is no file, a 409 otherwise, also after a rejected push).
   docs/STATE-MACHINES.md, "Topic drafts"; docs/models/README.md runs it.

   One cluster k, found again map after map, and two paths its draft may be written at (the namer
   may name it either). Per path: the file (`file`, its blob `ver`), D1's compiled row of it
   (`d1`: what a compile read, stored, so an older read may land last), its row of topic_centres
   (`centre`), that row's removal mark (`mark`, `topic_centres.removing`), and whether no cluster
   matched it for STALE_MAPS maps (`stale`, the maps a map at a time as one).
     Reconcile  RRead: D1's rows and the centres; the cluster is in this map or not (`present`).
                (It reads each area's coverage too, src/topiccoverage.js, stored on the
                candidates as their rank: an order of the cron's runs over a map's candidates,
                one cluster here, which decides none of the promises.)
                RStore, the batch: a match clears `stale` of the paths matched (a cluster that is
                the whole of its area is the area's, no candidate: a match to this model); no
                cluster sets it of the drafts read; a cluster that matched nothing is the newest
                map's candidate,
                its path named once (FixOnce; else each writer names its own), the previous
                candidate let go.
     Writers    two cron runs. WClaim: a candidate named (or one whose run died, Die),
                and with FixOnce only while no other write holds its claim. WRematch: a file
                of its path in D1, or a centre of another path, is a match; a path being removed
                waits. WCentre: its centre and its record (`recs`, open rows of topic_writes)
                first. WWrite: the file, created only where there is none (FixAbsent), else over
                whatever is there; a 409 leaves the candidate to a later run, its centre kept (a
                file is there). WDone: the record done. WFail, a failure that is no 409: the
                record goes, and the centre with it while D1 has no file of the path, unless
                (FixDrop) another run's record of the path is open: a run that died after its
                push, its file there but not compiled yet.
     Follow     a person, at a path: Insert (the INSERT … WHERE the path is a draft or confirmed in
                D1, and, with FixMark and FixMarkKept, not marked), Look (a draft in D1), Read, and
                the conditional write of `confirmed`; a failed read or write leaves it pending.
                (The insert also refuses a path merged into another knowledge base, which no
                step here does: TopicMerge.tla.)
     Dismissal  a person: Read a draft, write `dismissed` from that blob.
     Compile    CRead, CStore, MaxCompile times.
     Removal    RmMark: in one statement, a draft in D1 that is stale and that nobody follows gets
                its mark: with FixMarkKept in topic_centres, which no compile writes; with
                ~FixMarkKept on its compiled row (status `removing`), which a compile puts back;
                with ~FixMark none at all (the follow guard only). RmRead: the file, a draft
                still. RmRecheck: the follow guard, the misses (and the mark, on the row) again.
                RmDelete: from the blob read. A 409, a failure or a guard that no longer holds
                takes the mark away. Cleanup: a removed file's centre row goes once the compile
                took the path out of D1. A removal that dies is taken over by a later run from its
                mark (`was`); not modelled: it keeps the path unfollowable longer, nothing more.

   Timing: none assumed, but two. A claim holds while its run is alive (CLAIM_MS, ten minutes,
   against a write of seconds): a run that dies (Die, at any step) leaves it stale. A removed
   path is let go (Cleanup) a day after its deletion (REMOVED_MS), by when a compile that read the
   file before the deletion has stored what it read: an older read landing later than that would
   make the path followable again with no file.

   Promises: a path somebody follows keeps its file (FollowedKept); the cluster is never written
   again while a file of it is dismissed, nor over one (NoReproposal); and one file at most stands
   for it (OneFile).

   Code (compared with this model; `npm run models -- --stamp TopicDrafts` after comparing again):
     src/topicdrafts.js reconcileMap 9a604ad5
     src/topicdrafts.js reconcile ed79d466
     src/topicdrafts.js matchCluster d789b9e9
     src/topicdrafts.js nameCandidates 276b3de8
     src/topicdrafts.js writeDrafts 74d817c0
     src/topicdrafts.js writeDraft bbfdc40e
     src/topicdrafts.js removeDraft 86de6cb4
     src/topicdrafts.js removeStaleDrafts 044705cb
     src/follows.js FOLLOWABLE_TOPIC b9521486
     src/topicconfirm.js confirmTopic 98f580aa
*)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxMaps,      \* topic maps reconciled
          MaxCompile,   \* compiles
          MaxFail,      \* reads and writes that fail, in all
          FixOnce,      \* a candidate's path named once, and one write at a time
          FixAbsent,    \* a draft created only where there is no file
          FixDismissed, \* the reconcile matches dismissed files too
          FixMark,      \* the removal makes the path unfollowable before it deletes the file
          FixMarkKept,  \* ... in a row no compile writes (topic_centres), not the compiled one
          FixDrop       \* a failed write takes its centre away only while no other write of
                        \* the path is open

P == {"p1", "p2"}
W == {"w1", "w2"}
None == "none"
Files == {"none", "draft", "confirmed", "dismissed"}
MaxVer == 6
\* Runs that die, in all (each leaves a record open, `recs`, that nothing closes).
MaxDeaths == 1

VARIABLES file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed,
          cand, cpath,
          rpc, rseen, rpresent, rdrafts,
          wpc, wp, recs, deaths,
          fpc, fp, fs, fv,
          dpc, dp, dv,
          cpc, csnap, compiles,
          mpc, mp, mv
vars == <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed, cand, cpath,
          rpc, rseen, rpresent, rdrafts, wpc, wp, recs, deaths, fpc, fp, fs, fv, dpc, dp, dv,
          cpc, csnap, compiles, mpc, mp, mv>>
recon == <<rpc, rseen, rpresent, rdrafts>>
writers == <<wpc, wp, recs, deaths>>
follower == <<fpc, fp, fs, fv>>
dism == <<dpc, dp, dv>>
comp == <<cpc, csnap, compiles>>
rem == <<mpc, mp, mv>>

Init == /\ file = [p \in P |-> "none"] /\ ver = [p \in P |-> 0] /\ d1 = [p \in P |-> "none"]
        /\ centre = [p \in P |-> FALSE] /\ mark = [p \in P |-> FALSE]
        /\ stale = [p \in P |-> FALSE] /\ follows = {} /\ maps = 0 /\ fails = 0
        /\ reproposed = FALSE /\ cand = "none" /\ cpath = None
        /\ rpc = "idle" /\ rseen = FALSE /\ rpresent = TRUE /\ rdrafts = {}
        /\ wpc = [w \in W |-> "idle"] /\ wp = [w \in W |-> None]
        /\ recs = [p \in P |-> 0] /\ deaths = 0
        /\ fpc = "idle" /\ fp = None /\ fs = "none" /\ fv = 0
        /\ dpc = "idle" /\ dp = None /\ dv = 0
        /\ cpc = "idle" /\ csnap = [p \in P |-> "none"] /\ compiles = 0
        /\ mpc = "idle" /\ mp = None /\ mv = 0

\* What the reconcile and a writer match: a file in D1, or a centre (a draft being written); with
\* ~FixDismissed, not a dismissed one.
Counted(p) == FixDismissed \/ d1[p] # "dismissed"
Matches == {p \in P : (d1[p] # "none" \/ centre[p]) /\ Counted(p)}

\* The path may be followed: a draft or confirmed in D1, and not marked for removal.
Followable(p) == /\ d1[p] \in {"draft", "confirmed"}
                 /\ ~(FixMark /\ FixMarkKept /\ mark[p])

\* A writer whose claim holds.
Holding(w) == wpc[w] # "idle"

\* ---- the reconcile --------------------------------------------------------------------------

RRead == /\ rpc = "idle" /\ maps < MaxMaps
         /\ \E present \in BOOLEAN :
              /\ rpresent' = present
              /\ rseen' = (Matches # {})
              /\ rdrafts' = {p \in P : d1[p] \in {"draft", "removing"}}
         /\ rpc' = "store"
         /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed, cand,
                        cpath, writers, follower, dism, comp, rem>>

\* The batch, from what RRead found: a new map's candidate replaces the last's.
RStore == /\ rpc = "store"
          /\ maps' = maps + 1 /\ rpc' = "idle"
          /\ IF ~rpresent
               THEN /\ stale' = [p \in P |-> stale[p] \/ p \in rdrafts]
                    /\ cand' = "none" /\ cpath' = None
               ELSE IF rseen
                 THEN /\ stale' = [p \in P |-> FALSE]
                      /\ cand' = "none" /\ cpath' = None
                 ELSE /\ UNCHANGED stale
                      /\ cand' = "named"
                      /\ IF FixOnce THEN \E p \in P : cpath' = p ELSE cpath' = None
          /\ UNCHANGED <<file, ver, d1, centre, mark, follows, fails, reproposed, rseen, rpresent,
                         rdrafts, writers, follower, dism, comp, rem>>

\* ---- the writers ----------------------------------------------------------------------------

WClaim(w) == /\ wpc[w] = "idle"
             /\ \/ cand = "named"
                \/ cand = "writing" /\ \A x \in W : ~Holding(x)
             /\ FixOnce => \A x \in W \ {w} : ~Holding(x)
             /\ cand' = "writing"
             /\ IF FixOnce THEN wp' = [wp EXCEPT ![w] = cpath]
                ELSE \E p \in P : wp' = [wp EXCEPT ![w] = p]
             /\ wpc' = [wpc EXCEPT ![w] = "rematch"]
             /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed,
                            cpath, recon, recs, deaths, follower, dism, comp, rem>>

\* The run dies at any step, what it did kept: its claim goes stale, and another run takes the
\* candidate over.
Die(w) == /\ wpc[w] # "idle" /\ deaths < MaxDeaths
          /\ wpc' = [wpc EXCEPT ![w] = "idle"] /\ deaths' = deaths + 1
          /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed,
                         cand, cpath, recon, wp, recs, follower, dism, comp, rem>>

\* What a writer's end does to the candidate, when it is still the one it claimed.
Leave(to) == cand' = IF cand = "writing" THEN to ELSE cand

WRematch(w) == /\ wpc[w] = "rematch"
               /\ LET p == wp[w] IN
                    IF (d1[p] # "none" /\ Counted(p))
                       \/ \E q \in P \ {p} : centre[q] /\ Counted(q)
                      THEN /\ Leave("matched") /\ wpc' = [wpc EXCEPT ![w] = "idle"]
                    ELSE IF mark[p]
                      THEN /\ Leave("named") /\ wpc' = [wpc EXCEPT ![w] = "idle"]
                    ELSE /\ UNCHANGED cand /\ wpc' = [wpc EXCEPT ![w] = "centre"]
               /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed,
                              cpath, recon, wp, recs, deaths, follower, dism, comp, rem>>

WCentre(w) == /\ wpc[w] = "centre"
              /\ centre' = [centre EXCEPT ![wp[w]] = TRUE]
              /\ recs' = [recs EXCEPT ![wp[w]] = @ + 1]
              /\ stale' = [stale EXCEPT ![wp[w]] = FALSE]
              /\ wpc' = [wpc EXCEPT ![w] = "write"]
              /\ UNCHANGED <<file, ver, d1, mark, follows, maps, fails, reproposed, cand, cpath,
                             recon, wp, deaths, follower, dism, comp, rem>>

WWrite(w) == /\ wpc[w] = "write" /\ ver[wp[w]] < MaxVer
             /\ LET p == wp[w] IN
                  IF FixAbsent /\ file[p] # "none"
                    THEN /\ Leave("named") /\ UNCHANGED <<file, ver, reproposed>>
                    ELSE /\ file' = [file EXCEPT ![p] = "draft"] /\ ver' = [ver EXCEPT ![p] = @ + 1]
                         /\ reproposed' = (reproposed \/ \E q \in P : file[q] = "dismissed")
                         /\ UNCHANGED cand
             /\ LET refused == FixAbsent /\ file[wp[w]] # "none" IN
                  /\ wpc' = [wpc EXCEPT ![w] = IF refused THEN "idle" ELSE "done"]
                  /\ recs' = IF refused THEN [recs EXCEPT ![wp[w]] = @ - 1] ELSE recs
             /\ UNCHANGED <<d1, centre, mark, stale, follows, maps, fails, cpath, recon, wp, deaths,
                            follower, dism, comp, rem>>

\* Pushed: its record done (a run that dies first leaves it open, with the file there).
WDone(w) == /\ wpc[w] = "done"
            /\ Leave("written") /\ wpc' = [wpc EXCEPT ![w] = "idle"]
            /\ recs' = [recs EXCEPT ![wp[w]] = @ - 1]
            /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed,
                           cpath, recon, wp, deaths, follower, dism, comp, rem>>

\* A failure that is no 409: its record goes, and with it the centre it wrote, of a path in no
\* file of D1 and not being removed, unless another run's write of the path is open (FixDrop).
WFail(w) == /\ wpc[w] = "write" /\ fails < MaxFail
            /\ fails' = fails + 1 /\ Leave("named") /\ wpc' = [wpc EXCEPT ![w] = "idle"]
            /\ recs' = [recs EXCEPT ![wp[w]] = @ - 1]
            /\ LET p == wp[w] IN
                 centre' = IF d1[p] = "none" /\ ~mark[p] /\ (FixDrop => recs[p] = 1)
                             THEN [centre EXCEPT ![p] = FALSE] ELSE centre
            /\ UNCHANGED <<file, ver, d1, mark, stale, follows, maps, reproposed, cpath,
                           recon, wp, deaths, follower, dism, comp, rem>>

\* ---- a follow, and its confirmation (TopicConfirm.tla) ---------------------------------------

FInsert(p) == /\ fpc = "idle"
              /\ IF Followable(p)
                   THEN /\ follows' = follows \cup {p} /\ fpc' = "look" /\ fp' = p
                   ELSE /\ fpc' = "done" /\ UNCHANGED <<follows, fp>>
              /\ UNCHANGED <<file, ver, d1, centre, mark, stale, maps, fails, reproposed, cand,
                             cpath, recon, writers, fs, fv, dism, comp, rem>>

FLook == /\ fpc = "look"
         /\ fpc' = IF d1[fp] = "draft" THEN "read" ELSE "done"
         /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed, cand,
                        cpath, recon, writers, fp, fs, fv, dism, comp, rem>>

FRead == /\ fpc = "read"
         /\ fs' = file[fp] /\ fv' = ver[fp] /\ fpc' = "write"
         /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed, cand,
                        cpath, recon, writers, fp, dism, comp, rem>>

FWrite == /\ fpc = "write" /\ ver[fp] < MaxVer
          /\ IF fs = "draft" /\ ver[fp] = fv
               THEN /\ file' = [file EXCEPT ![fp] = "confirmed"]
                    /\ ver' = [ver EXCEPT ![fp] = @ + 1]
               ELSE UNCHANGED <<file, ver>>
          /\ fpc' = "done"
          /\ UNCHANGED <<d1, centre, mark, stale, follows, maps, fails, reproposed, cand, cpath,
                         recon, writers, fp, fs, fv, dism, comp, rem>>

FFail == /\ fpc \in {"read", "write"} /\ fails < MaxFail
         /\ fails' = fails + 1 /\ fpc' = "done"
         /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, reproposed, cand, cpath,
                        recon, writers, fp, fs, fv, dism, comp, rem>>

\* ---- a dismissal ----------------------------------------------------------------------------

DRead(p) == /\ dpc = "idle" /\ file[p] = "draft"
            /\ dp' = p /\ dv' = ver[p] /\ dpc' = "write"
            /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed,
                           cand, cpath, recon, writers, follower, comp, rem>>

DWrite == /\ dpc = "write" /\ ver[dp] < MaxVer
          /\ IF ver[dp] = dv /\ file[dp] = "draft"
               THEN /\ file' = [file EXCEPT ![dp] = "dismissed"]
                    /\ ver' = [ver EXCEPT ![dp] = @ + 1]
               ELSE UNCHANGED <<file, ver>>
          /\ dpc' = "done"
          /\ UNCHANGED <<d1, centre, mark, stale, follows, maps, fails, reproposed, cand, cpath,
                         recon, writers, follower, dp, dv, comp, rem>>

\* ---- the compile ----------------------------------------------------------------------------

CRead == /\ cpc = "idle" /\ compiles < MaxCompile
         /\ csnap' = file /\ cpc' = "store" /\ compiles' = compiles + 1
         /\ UNCHANGED <<file, ver, d1, centre, mark, stale, follows, maps, fails, reproposed, cand,
                        cpath, recon, writers, follower, dism, rem>>

\* The team's rows as read: a mark on a row (~FixMarkKept) is put back to what the file says.
CStore == /\ cpc = "store"
          /\ d1' = csnap /\ cpc' = "idle"
          /\ UNCHANGED <<file, ver, centre, mark, stale, follows, maps, fails, reproposed, cand,
                         cpath, recon, writers, follower, dism, csnap, compiles, rem>>

\* ---- the removal ----------------------------------------------------------------------------

\* Takes the mark of the path being removed away.
Unmark(p) == /\ mark' = [mark EXCEPT ![p] = FALSE]
             /\ d1' = IF FixMark /\ ~FixMarkKept /\ d1[p] = "removing"
                        THEN [d1 EXCEPT ![p] = "draft"] ELSE d1

RmMark(p) == /\ mpc = "idle" /\ stale[p] /\ d1[p] = "draft" /\ p \notin follows /\ ~mark[p]
             /\ IF FixMark /\ ~FixMarkKept THEN d1' = [d1 EXCEPT ![p] = "removing"]
                ELSE UNCHANGED d1
             /\ mark' = [mark EXCEPT ![p] = TRUE]
             /\ mp' = p /\ mpc' = "read"
             /\ UNCHANGED <<file, ver, centre, stale, follows, maps, fails, reproposed, cand, cpath,
                            recon, writers, follower, dism, comp, mv>>

RmRead == /\ mpc = "read"
          /\ IF file[mp] = "draft"
               THEN /\ mv' = ver[mp] /\ mpc' = "recheck" /\ UNCHANGED <<mark, d1>>
               ELSE /\ Unmark(mp) /\ mpc' = "idle" /\ UNCHANGED mv
          /\ UNCHANGED <<file, ver, centre, stale, follows, maps, fails, reproposed, cand, cpath,
                         recon, writers, follower, dism, comp, mp>>

RmRecheck == /\ mpc = "recheck"
             /\ IF mp \in follows \/ ~stale[mp]
                   \/ (FixMark /\ ~FixMarkKept /\ d1[mp] # "removing")
                  THEN /\ Unmark(mp) /\ mpc' = "idle"
                  ELSE /\ mpc' = "delete" /\ UNCHANGED <<mark, d1>>
             /\ UNCHANGED <<file, ver, centre, stale, follows, maps, fails, reproposed, cand, cpath,
                            recon, writers, follower, dism, comp, mp, mv>>

\* From the blob read; the mark (in topic_centres) stays until Cleanup.
RmDelete == /\ mpc = "delete" /\ ver[mp] < MaxVer
            /\ IF ver[mp] = mv /\ file[mp] # "none"
                 THEN /\ file' = [file EXCEPT ![mp] = "none"] /\ ver' = [ver EXCEPT ![mp] = @ + 1]
                      /\ UNCHANGED <<mark, d1>>
                 ELSE /\ Unmark(mp) /\ UNCHANGED <<file, ver>>
            /\ mpc' = "idle"
            /\ UNCHANGED <<centre, stale, follows, maps, fails, reproposed, cand, cpath, recon,
                           writers, follower, dism, comp, mp, mv>>

RmFail == /\ mpc \in {"read", "delete"} /\ fails < MaxFail
          /\ fails' = fails + 1 /\ Unmark(mp) /\ mpc' = "idle"
          /\ UNCHANGED <<file, ver, centre, stale, follows, maps, reproposed, cand, cpath, recon,
                         writers, follower, dism, comp, mp, mv>>

\* removeStaleDrafts' first batch: a removed path compiled out of D1 is let go, a day after its
\* deletion: by then a compile that read the file before it has stored (timing, below).
Cleanup(p) == /\ mark[p] /\ file[p] = "none" /\ d1[p] = "none" /\ ~(mpc # "idle" /\ mp = p)
              /\ ~(cpc = "store" /\ csnap[p] # "none")
              /\ mark' = [mark EXCEPT ![p] = FALSE] /\ centre' = [centre EXCEPT ![p] = FALSE]
              /\ stale' = [stale EXCEPT ![p] = FALSE]
              /\ UNCHANGED <<file, ver, d1, follows, maps, fails, reproposed, cand, cpath, recon,
                             writers, follower, dism, comp, rem>>

Next == \/ RRead \/ RStore
        \/ \E w \in W : WClaim(w) \/ Die(w) \/ WRematch(w) \/ WCentre(w) \/ WWrite(w) \/ WDone(w)
                     \/ WFail(w)
        \/ \E p \in P : FInsert(p) \/ DRead(p) \/ RmMark(p) \/ Cleanup(p)
        \/ FLook \/ FRead \/ FWrite \/ FFail
        \/ DWrite
        \/ CRead \/ CStore
        \/ RmRead \/ RmRecheck \/ RmDelete \/ RmFail

Spec == Init /\ [][Next]_vars

TypeOK == /\ file \in [P -> Files] /\ d1 \in [P -> Files \cup {"removing"}]
          /\ follows \subseteq P /\ fails \in 0..MaxFail /\ maps \in 0..MaxMaps
          /\ cand \in {"none", "named", "writing", "written", "matched"}

\* A path somebody follows has its file.
FollowedKept == \A p \in follows : file[p] # "none"

\* The cluster is not written again once a file of it is dismissed.
NoReproposal == ~reproposed

\* One file at most stands for the cluster.
OneFile == Cardinality({p \in P : file[p] # "none"}) <= 1
====
