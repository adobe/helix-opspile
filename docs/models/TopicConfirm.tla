---- MODULE TopicConfirm ----
(* Any follow confirms a draft topic: a follow's conditional write of the file, a second tab's, the
   cron's sweep of the followed drafts, a person's dismissal and another person's edit of the same
   file, and the compile of the tree into D1, all at once. src/topicconfirm.js `confirmTopic` and
   `confirmFollowedDrafts`, src/following.js `changeFollow`, src/follows.js `setPersonFollowBy`
   (its insert), src/topicsapi.js `changeArea` (a dismissal), src/agent/kbwrite.js `writeKnowledge`
   (a change with a `base` is written only over the blob it was read from: a 409 otherwise, also
   when the push is rejected and it starts over), src/catalogsync.js `syncCatalogs`.
   docs/STATE-MACHINES.md, "Catalog compile"; docs/models/README.md runs it.

   One file, a draft at first. Its blob is `ver`, each write a new one. D1's row of it (`d1`) is
   what a compile stored: a compile reads the file, then stores what it read (CRead, CStore), so an
   older read may land after a newer one, as a write's compile and the cron's do.
   Two tabs follow (two people, or one person's two tabs: setPersonFollowBy's INSERT OR IGNORE
   keeps one row):
     Insert   the INSERT … SELECT … WHERE the path is a confirmed or a draft topic in D1 (else 400)
     Look     confirmTopic's SELECT of the path's row: a draft in D1 goes on, else nothing to do
     Read     readText: the file's status and blob
     Write    writeKnowledge from that blob: `status: confirmed` and `confirmed: { by, at, via:
              follow }` where the file is still a draft (else nothing written: it says what it is);
              a 409 or the knowledge base unreachable (Fail, at Read or Write) leaves it pending
     Unfollow the DELETE of the row; the file as it is
   The dismissal (PUT /api/areas status dismissed): Read in the request, then Write from that blob;
   with FixDismiss only a draft is dismissed (one confirmed by then is answered 409: retire it).
   An edit (a person renames the draft, PUT /api/areas title): a new blob, the status as it was,
   so a follow's write from the blob before is a 409 and the draft stays one.
   A Confirm of New and proposed (PUT /api/areas status confirmed, `from: draft`; the admin team or
   the team's managers): Read in the request, then Write from that blob, a follow's confirmation
   without the follow (`via: page`); with FixPage only over a draft (one confirmed meanwhile is
   answered as it is, `already`, one dismissed a 409), else over whatever the file is.
   The cron runs again and again: Find, its SELECT of the followed drafts in D1 (with ~FixSweep it
   finds none: the cron not confirming them), of which it takes one (CONFIRMS_PER_RUN, as 1);
   Read and Write as a tab's, as the first follower. With `Stuck`, another followed draft, first by
   id, whose write fails every time: with FixRotate the runs take turns (by the run's scheduled
   time, the next window of the ids each run), else every run takes the first by id.
   With ~FixKeep, a compile drops the follows of a path that is no confirmed topic in what it
   stored (as a "no follow of a draft" rule would).

   State space: what a step read (a tab's, the dismissal's, the page's, a compile's, the cron
   run's) is forgotten once nothing reads it again, and which tab is which does not matter
   (SYMMETRY Perms; the promises are safety only), so TopicConfirmStuck.cfg checks some 257,000
   states (53,000 before the page's Confirm).
   Bigger bounds, by hand (`npx everystate -workers auto`, Dec 2026, before the page's Confirm):
   Stuck with three tabs,
   MaxCompile 3 and MaxFail 2, 401,164 states, no error; BrokenRotate at MaxCompile 3 and MaxFail 2
   still fails Confirmed.

   Timing: one assumed, that runs 20 minutes apart have turns one apart (`turn`, from their
   scheduled time); else every order of the steps.

   Promises: the confirmation is written once (OneCommit); a dismissal and a confirmation never
   replace each other, and an unfollow undoes neither (Kept); a follow stays until unfollowed
   (FollowKept); and once as many cron runs as there are followed drafts (one run with no Stuck,
   two with it) have started after the tabs, the dismissal and the edit were done and ended with
   no failure of this file's read or write (`after`), a draft somebody follows is confirmed
   (Confirmed).

   Code (compared with this model; `npm run models -- --stamp TopicConfirm` after comparing again):
     src/topicconfirm.js confirmTopic 98f580aa
     src/topicconfirm.js confirmFollowedDrafts c0695dee
     src/following.js changeFollow aeba547e
     src/following.js confirmed 65f24087
     src/follows.js setPersonFollowBy 751f53bd
     src/follows.js insertTopicFollow e39dd6eb
     src/topicsapi.js changeArea 58234b71
*)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS MaxCompile,  \* compiles
          MaxFail,     \* reads and writes that fail (a 409 from outside, unreachable), in all
          FixCond,     \* a confirmation is written from the blob it read, only over it
          FixDismiss,  \* only a draft is dismissed
          FixPage,     \* a Confirm of the page writes only over a draft
          FixSweep,    \* the cron confirms the followed drafts it finds
          FixKeep,     \* a compile keeps every follow
          Stuck,       \* another followed draft, first by id, whose write always fails
          FixRotate,   \* the cron's runs take turns over the followed drafts
          T            \* the tabs (two)

Tabs == T
\* Which tab is which: any (SYMMETRY Perms in the configurations; safety only).
Perms == Permutations(T)
Statuses == {"draft", "confirmed", "dismissed"}
MaxVer == 6

VARIABLES file, ver, d1, follows, wants, commits, overwrote, fails,
          tpc, ts, tv,
          dpc, ds, dv, epc, ppc, ps, pv,
          cpc, cs, compiles,
          spc, ss, sv, sstart, after, turn
vars == <<file, ver, d1, follows, wants, commits, overwrote, fails, tpc, ts, tv, dpc, ds, dv, epc,
          ppc, ps, pv, cpc, cs, compiles, spc, ss, sv, sstart, after, turn>>
tabs == <<tpc, ts, tv>>
dism == <<dpc, ds, dv>>
page == <<ppc, ps, pv>>
comp == <<cpc, cs, compiles>>
sweep == <<spc, ss, sv, sstart, after, turn>>

Init == /\ file = "draft" /\ ver = 0 /\ d1 = "draft"
        /\ follows = {} /\ wants = {} /\ commits = 0 /\ overwrote = FALSE /\ fails = 0
        /\ tpc = [t \in Tabs |-> "insert"] /\ ts = [t \in Tabs |-> "draft"] /\ tv = [t \in Tabs |-> 0]
        /\ dpc = "read" /\ ds = "draft" /\ dv = 0 /\ epc = "edit"
        /\ ppc = "read" /\ ps = "draft" /\ pv = 0
        /\ cpc = "idle" /\ cs = "draft" /\ compiles = 0
        /\ spc = "idle" /\ ss = "draft" /\ sv = 0 /\ sstart = FALSE /\ after = 0
        /\ turn = 0

\* Nobody but the cron is still at it: the tabs (before their unfollow), the dismissal, the edit,
\* the page's Confirm.
Quiet == /\ \A t \in Tabs : tpc[t] \in {"done", "gone"}
         /\ dpc = "done" /\ epc = "done" /\ ppc = "done"

\* What any step but the cron's does to `after`: the runs before it say nothing of it.
Moved == after' = 0 /\ UNCHANGED turn

\* A run ended: counted when it started with all else done (`start`).
Ran(start) == after' = IF start THEN IF after < 2 THEN after + 1 ELSE 2 ELSE 0

\* A confirmation written from blob `v` read as status `s`: `{file, ver, commits, overwrote}`.
Confirm(s, v) ==
  IF s # "draft" THEN UNCHANGED <<file, ver, commits, overwrote>>
  ELSE IF FixCond /\ ver # v THEN UNCHANGED <<file, ver, commits, overwrote>>  \* the 409
  ELSE /\ file' = "confirmed" /\ ver' = ver + 1 /\ commits' = commits + 1
       /\ overwrote' = (overwrote \/ file = "dismissed")

Insert(t) == /\ tpc[t] = "insert"
             /\ IF d1 \in {"draft", "confirmed"}
                  THEN /\ follows' = follows \cup {t} /\ wants' = wants \cup {t}
                       /\ tpc' = [tpc EXCEPT ![t] = "look"]
                  ELSE /\ tpc' = [tpc EXCEPT ![t] = "done"] /\ UNCHANGED <<follows, wants>>
             /\ Moved
             /\ UNCHANGED <<file, ver, d1, commits, overwrote, fails, ts, tv, dism, epc, page, comp,
                            spc, ss, sv, sstart>>

Look(t) == /\ tpc[t] = "look"
           /\ tpc' = [tpc EXCEPT ![t] = IF d1 = "draft" THEN "read" ELSE "done"]
           /\ Moved
           /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, fails, ts, tv, dism,
                          epc, page, comp, spc, ss, sv, sstart>>

TRead(t) == /\ tpc[t] = "read"
            /\ ts' = [ts EXCEPT ![t] = file] /\ tv' = [tv EXCEPT ![t] = ver]
            /\ tpc' = [tpc EXCEPT ![t] = "write"]
            /\ Moved
            /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, fails, dism, epc,
                           page, comp, spc, ss, sv, sstart>>

\* What a tab read, forgotten once it is done: nothing reads it again (fewer states).
Forget(t) == ts' = [ts EXCEPT ![t] = "draft"] /\ tv' = [tv EXCEPT ![t] = 0]

TWrite(t) == /\ tpc[t] = "write" /\ ver < MaxVer
             /\ Confirm(ts[t], tv[t])
             /\ tpc' = [tpc EXCEPT ![t] = "done"]
             /\ Forget(t)
             /\ Moved
             /\ UNCHANGED <<d1, follows, wants, fails, dism, epc, page, comp, spc, ss, sv, sstart>>

TFail(t) == /\ tpc[t] \in {"read", "write"} /\ fails < MaxFail
            /\ fails' = fails + 1 /\ tpc' = [tpc EXCEPT ![t] = "done"]
            /\ Forget(t)
            /\ Moved
            /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, dism, epc, page, comp,
                           spc, ss, sv, sstart>>

Unfollow(t) == /\ tpc[t] = "done" /\ t \in follows
               /\ follows' = follows \ {t} /\ wants' = wants \ {t}
               /\ tpc' = [tpc EXCEPT ![t] = "gone"]
               /\ Moved
               /\ UNCHANGED <<file, ver, d1, commits, overwrote, fails, ts, tv, dism, epc, page,
                              comp, spc, ss, sv, sstart>>

DRead == /\ dpc = "read"
         /\ ds' = file /\ dv' = ver /\ dpc' = "write"
         /\ Moved
         /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, fails, tabs, epc, page,
                        comp, spc, ss, sv, sstart>>

\* changeArea: refused for a topic that is no draft (with FixDismiss), a 409 for a new blob.
DWrite == /\ dpc = "write" /\ ver < MaxVer
          /\ IF (FixDismiss /\ ds # "draft") \/ ver # dv
               THEN UNCHANGED <<file, ver, overwrote>>
               ELSE /\ file' = "dismissed" /\ ver' = ver + 1
                    /\ overwrote' = (overwrote \/ file = "confirmed")
          /\ dpc' = "done" /\ ds' = "draft" /\ dv' = 0
          /\ Moved
          /\ UNCHANGED <<d1, follows, wants, commits, fails, tabs, epc, page, comp, spc, ss, sv,
                         sstart>>

\* A rename: a blob of its own, the status kept.
Edit == /\ epc = "edit" /\ ver < MaxVer
        /\ ver' = ver + 1 /\ epc' = "done"
        /\ Moved
        /\ UNCHANGED <<file, d1, follows, wants, commits, overwrote, fails, tabs, dism, page, comp,
                       spc, ss, sv, sstart>>

\* The page's Confirm (changeArea with `from: draft`): the file read in the request.
PRead == /\ ppc = "read"
         /\ ps' = file /\ pv' = ver /\ ppc' = "write"
         /\ Moved
         /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, fails, tabs, dism, epc,
                        comp, spc, ss, sv, sstart>>

\* Its write from that blob (a 409 for a new one): with FixPage only over a draft, nothing written
\* for one confirmed (`already`) or dismissed (a 409) by then; else over whatever it read.
PWrite == /\ ppc = "write" /\ ver < MaxVer
          /\ IF ver # pv \/ (FixPage /\ ps # "draft")
               THEN UNCHANGED <<file, ver, commits, overwrote>>
               ELSE /\ file' = "confirmed" /\ ver' = ver + 1 /\ commits' = commits + 1
                    /\ overwrote' = (overwrote \/ file = "dismissed")
          /\ ppc' = "done" /\ ps' = "draft" /\ pv' = 0
          /\ Moved
          /\ UNCHANGED <<d1, follows, wants, fails, tabs, dism, epc, comp, spc, ss, sv, sstart>>

PFail == /\ ppc \in {"read", "write"} /\ fails < MaxFail
         /\ fails' = fails + 1 /\ ppc' = "done" /\ ps' = "draft" /\ pv' = 0
         /\ Moved
         /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, tabs, dism, epc, comp,
                        spc, ss, sv, sstart>>

CRead == /\ cpc = "idle" /\ compiles < MaxCompile
         /\ cs' = file /\ cpc' = "store" /\ compiles' = compiles + 1
         /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, fails, tabs, dism, epc,
                        page, sweep>>

\* The batch: D1's row is what was read; with ~FixKeep the follows of a path that is no confirmed
\* topic go with it.
CStore == /\ cpc = "store"
          /\ d1' = cs /\ cpc' = "idle" /\ cs' = "draft"
          /\ IF ~FixKeep /\ cs # "confirmed"
               THEN /\ follows' = {} /\ UNCHANGED wants
               ELSE UNCHANGED <<follows, wants>>
          /\ UNCHANGED <<file, ver, commits, overwrote, fails, tabs, dism, epc, page, compiles,
                         sweep>>

\* The cron's SELECT and its pick of one: this file's draft when D1 has it followed, and the stuck
\* one, first by id, when there is one; with both, by turn (FixRotate), else the first. A run that
\* takes the stuck one, or none, ends there.
SFind == /\ spc = "idle"
         /\ turn' = IF FixRotate /\ Stuck THEN 1 - turn ELSE turn
         /\ LET mine == FixSweep /\ follows # {} /\ d1 = "draft"
                pick == IF mine /\ (~Stuck \/ turn = 1) THEN "mine" ELSE "other"
            IN IF pick = "mine"
                 THEN /\ spc' = "read" /\ sstart' = Quiet /\ UNCHANGED after
                 ELSE /\ spc' = "idle" /\ Ran(Quiet) /\ UNCHANGED sstart
         /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, fails, tabs, dism, epc,
                        page, comp, ss, sv>>

SRead == /\ spc = "read"
         /\ ss' = file /\ sv' = ver /\ spc' = "write"
         /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, fails, tabs, dism, epc,
                        page, comp, sstart, after, turn>>

SWrite == /\ spc = "write" /\ ver < MaxVer
          /\ Confirm(ss, sv)
          /\ spc' = "idle" /\ Ran(sstart) /\ ss' = "draft" /\ sv' = 0 /\ sstart' = FALSE
          /\ UNCHANGED <<d1, follows, wants, fails, tabs, dism, epc, page, comp, turn>>

SFail == /\ spc \in {"read", "write"} /\ fails < MaxFail
         /\ fails' = fails + 1 /\ spc' = "idle" /\ after' = 0
         /\ ss' = "draft" /\ sv' = 0 /\ sstart' = FALSE
         /\ UNCHANGED <<file, ver, d1, follows, wants, commits, overwrote, tabs, dism, epc, page,
                        comp, turn>>

Next == \/ \E t \in Tabs : Insert(t) \/ Look(t) \/ TRead(t) \/ TWrite(t) \/ TFail(t) \/ Unfollow(t)
        \/ DRead \/ DWrite \/ Edit
        \/ PRead \/ PWrite \/ PFail
        \/ CRead \/ CStore
        \/ SFind \/ SRead \/ SWrite \/ SFail

Spec == Init /\ [][Next]_vars

TypeOK == /\ file \in Statuses /\ d1 \in Statuses /\ ver \in 0..MaxVer
          /\ follows \subseteq Tabs /\ wants \subseteq Tabs /\ fails \in 0..MaxFail

\* One confirmation commit, however many follow or confirm at once.
OneCommit == commits <= 1

\* Neither a confirmation (a follow's or the page's) nor a dismissal is written over the other.
Kept == ~overwrote

\* A follow stays until its follower unfollows.
FollowKept == follows = wants

\* Once a run per followed draft ran after all else, this one's not failing, it is confirmed.
Confirmed == (after >= (IF Stuck THEN 2 ELSE 1) /\ spc = "idle" /\ follows # {})
               => file \in {"confirmed", "dismissed"}
====
