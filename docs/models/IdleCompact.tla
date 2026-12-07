---- MODULE IdleCompact ----
(* Compacting an idle thread: the thread agent's own schedule driving pi-durable-extras'
   `compactOnIdle` (`arm`, `fire`). `armCompact`, `scheduleAt` and `compactIdle` in
   src/agent/idlecompact.js; the package's `arm`, `fire` and `advance` (its idle watch,
   @ai-ecoverse/pi-durable-extras/idle) as they are in 1.2.0, the version package.json pins.
   docs/STATE-MACHINES.md, "Idle compaction"; `npm run models` checks it.

   The thread is a run of quiet stretches: each model message (a customer's, the agent's answer)
   starts one (`stretch`, its newest message), and `clock` says how long it has been quiet: 0, 65
   minutes (1), and 65 more after its claim (2). The agent's object is a Durable Object: a storage
   call or a schedule lets no other event in, so what follows one with no other await is one
   action; pi's reads and commits let other events in, and each commit is atomic.
   An arm (a turn's end, noticed by keepTurnSoon: more than once for one end, and for a seed's):
     ARead     `arm`: the conversation's view, read outside the commit (its newest message)
     ACommit   `arm`'s commit: the session doc's watch advanced with that view (a newer stretch
               resets it; an older view leaves it), the due time its stretch and claim give
     ASched    `scheduleAt`: storage.get('compact-idle'); one kept for the same due or later is
               the end (due times only move on: an earlier one was read before a later
               message); else cancelSchedule of the kept one (one not fired yet),
               schedule(due, 'compactIdle', { token: due }), storage.put
   A schedule, once due (`compactIdle`):
     Fire      storage.get; another token than the payload's is the end (superseded); else
               storage.delete, and `now` is taken: the stretch and clock of this moment
     Pending   harness.pending of the thread's session (RootOnly), or of every session: work
               there is the end (busy; the end of that work arms it again)
     View      `fire`: the view, outside the commit; whether a summary heads it (`small`)
     Claim     `fire`'s commit: the watch advanced with the view; a newer stretch than `now`'s,
               or a stretch not quiet for long enough, is early; else the stretch is claimed
               (first) or was (not first: the end). Without Claim, every wake is a first one
     Early     `scheduleAt` of the due `fire` gave back
     Live      onIdle: pi's live doc (a run, a compaction pending: busy), then the view's tokens
               (a summary placed in this stretch: small); either is the end
     Compact   `compact`: pi's commit that starts the compaction task
   Elsewhere: Message (a customer's message starts a run), RunEnds (its answer, and an arm), Again
   (a turn's end noticed again), a seed's session (SeedStart, SeedYield with an arm, SeedSettle:
   its work settles after its last hook), Place (pi places the summary, at a turn boundary), Tick,
   and Restart: the object restarts between two steps; a callback half way runs again from Fire,
   an arm half way is gone (keepTurnSoon's timer is in memory).
   Deploy (OldKey): the key and schedule the code before kept (no due, nothing in the session
   doc), at the latest turn's end, in place of an arm.
   Timing: a schedule fires at its due, never before (`scheduleAt` rounds up to the second), and a
   summary is placed within the 65 minutes after it started; no other time is assumed. Bounds:
   IdleCompact.cfg has a customer's message and its run, IdleCompactAgain.cfg one turn's end
   noticed twice and a seed beside it; both a restart and the deploy. IdleCompactBroken.cfg asks
   every session in Pending (with a seed, whose end comes before its work settles: the stretch is
   never compacted), IdleCompactBrokenClaim.cfg leaves the claim out (compacted twice). Left out: an agent out of `compacting` or with an unusable model (the
   end, before Pending), a run parked on a tool (busy for Pending as for a run), the wait for the
   summary, and the token count itself (a thread's context is large until a summary is placed).

   Promises: a quiet stretch is compacted at most once; and once nothing is left to run, the
   latest stretch was compacted (or a summary placed in it), unless the object restarted half way
   through an arm or a callback.

   Code (compared with this model; `npm run models -- --stamp IdleCompact` after comparing):
     src/agent/idlecompact.js scheduleAt 9f675db5
     src/agent/idlecompact.js armCompact 77de497f
     src/agent/idlecompact.js compactIdle 9147e915
*)
EXTENDS Naturals

CONSTANTS MaxStretch,  \* model messages, the first answer's included (odd: a run ended)
          MaxAgain,    \* turn ends noticed again
          MaxSched,    \* schedules in all
          MaxRestart,  \* restarts of the agent's object
          Seeds,       \* seeds (0 or 1): a session of its own, beside the thread's
          OldKey,      \* the deploy: what the code before kept, at the latest turn's end
          RootOnly,    \* Pending asks the thread's session only, not every session
          Claim        \* `fire` claims a quiet stretch in its commit

Stretches == 1..MaxStretch
\* The arms: the first turn's end (but for OldKey), each run's end, each seed's, and Again.
MaxArm == 1 + (MaxStretch - 1) \div 2 + Seeds + MaxAgain
Arms == 1..MaxArm
Scheds == 1..MaxSched
Rounds == {"q", "c", "old"}       \* due when quiet, 65 min after the claim, the code before's
Toks == Stretches \X Rounds
NONE == [id |-> 0, tok |-> <<0, "q">>]
ABusy == {"read", "commit", "sched"}
FBusy == {"pending", "view", "claim", "early", "live", "compact"}

VARIABLES stretch, clock, running, seed, watch, key, nsched, tokOf, fpc, fs, fc, fview, fsmall,
          ftok, apc, aview, atok, agains, compactions, compPending, smallAt, restarts, cut
vars == <<stretch, clock, running, seed, watch, key, nsched, tokOf, fpc, fs, fc, fview, fsmall,
          ftok, apc, aview, atok, agains, compactions, compPending, smallAt, restarts, cut>>
fire == <<fpc, fs, fc, fview, fsmall, ftok>>
arm == <<apc, aview, atok, agains>>
thread == <<stretch, clock, running, seed>>

Init == \E old \in (IF OldKey THEN BOOLEAN ELSE {FALSE}) :
          /\ stretch = 1 /\ clock = 0 /\ running = FALSE /\ seed = "none"
          /\ watch = [s |-> 0, c |-> FALSE]
          /\ key = IF old THEN [id |-> 1, tok |-> <<1, "old">>] ELSE NONE
          /\ nsched = IF old THEN 1 ELSE 0
          /\ tokOf = [i \in Scheds |-> <<1, "old">>]
          /\ fpc = [i \in Scheds |-> IF old /\ i = 1 THEN "wait" ELSE "none"]
          /\ fs = [i \in Scheds |-> 1] /\ fc = [i \in Scheds |-> 0]
          /\ fview = [i \in Scheds |-> 1] /\ fsmall = [i \in Scheds |-> FALSE]
          /\ ftok = [i \in Scheds |-> <<1, "q">>]
          /\ apc = [i \in Arms |-> IF ~old /\ i = 1 THEN "read" ELSE "none"]
          /\ aview = [i \in Arms |-> 1] /\ atok = [i \in Arms |-> <<1, "q">>] /\ agains = 0
          /\ compactions = [s \in Stretches |-> 0] /\ compPending = FALSE /\ smallAt = 0
          /\ restarts = 0 /\ cut = FALSE

\* `advance`: a view of a newer stretch resets the watch; an older one leaves it.
Advance(w, v) == IF v > w.s THEN [s |-> v, c |-> FALSE] ELSE w
\* `dueAt`: the stretch's quiet time, or 65 minutes after its claim.
Due(w) == <<w.s, IF w.c THEN "c" ELSE "q">>
\* A schedule fires at its due: its stretch is over, or quiet for long enough.
Ripe(t) == t[1] < stretch \/ (t[1] = stretch /\ clock >= IF t[2] = "c" THEN 2 ELSE 1)

\* A turn's end noticed: keepTurnSoon's armCompact, in the first free arm.
StartArm == \E i \in Arms : /\ apc[i] = "none"
                            /\ \A j \in Arms : j < i => apc[j] # "none"
                            /\ apc' = [apc EXCEPT ![i] = "read"]

\* Due times in order: by stretch, then quiet before claimed. The code before's has none.
Rank(r) == IF r = "c" THEN 1 ELSE 0
NotBefore(a, b) == a[2] # "old" /\ (a[1] > b[1] \/ (a[1] = b[1] /\ Rank(a[2]) >= Rank(b[2])))

\* `scheduleAt(t)`: a kept one for the same time or later stays; else its schedule is cancelled
\* (one not fired yet) and replaced. `self`, a callback that calls it (0: an arm), is then done.
ScheduleAt(t, self) ==
  LET done(f) == IF self = 0 THEN f ELSE [f EXCEPT ![self] = "done"]
  IN IF key # NONE /\ NotBefore(key.tok, t)
       THEN /\ UNCHANGED <<key, nsched, tokOf>> /\ fpc' = done(fpc)
       ELSE /\ nsched < MaxSched
            /\ nsched' = nsched + 1
            /\ tokOf' = [tokOf EXCEPT ![nsched + 1] = t]
            /\ fpc' = done([i \in Scheds |-> IF i = nsched + 1 THEN "wait"
                                           ELSE IF i = key.id /\ fpc[i] = "wait" THEN "cancelled"
                                           ELSE fpc[i]])
            /\ key' = [id |-> nsched + 1, tok |-> t]

----
ARead(i) == /\ apc[i] = "read" /\ apc' = [apc EXCEPT ![i] = "commit"]
            /\ aview' = [aview EXCEPT ![i] = stretch]
            /\ UNCHANGED <<thread, watch, key, nsched, tokOf, fire, atok, agains, compactions,
                           compPending, smallAt, restarts, cut>>

ACommit(i) == /\ apc[i] = "commit" /\ apc' = [apc EXCEPT ![i] = "sched"]
              /\ watch' = Advance(watch, aview[i])
              /\ atok' = [atok EXCEPT ![i] = Due(watch')]
              /\ UNCHANGED <<thread, key, nsched, tokOf, fire, aview, agains, compactions,
                             compPending, smallAt, restarts, cut>>

ASched(i) == /\ apc[i] = "sched" /\ apc' = [apc EXCEPT ![i] = "done"]
             /\ ScheduleAt(atok[i], 0)
             /\ UNCHANGED <<thread, watch, fs, fc, fview, fsmall, ftok, aview, atok, agains,
                            compactions, compPending, smallAt, restarts, cut>>

----
Fire(i) == /\ fpc[i] = "wait" /\ Ripe(tokOf[i])
           /\ IF key # NONE /\ key.tok = tokOf[i]
                THEN /\ key' = NONE /\ fpc' = [fpc EXCEPT ![i] = "pending"]
                     /\ fs' = [fs EXCEPT ![i] = stretch] /\ fc' = [fc EXCEPT ![i] = clock]
                ELSE /\ fpc' = [fpc EXCEPT ![i] = "done"] /\ UNCHANGED <<key, fs, fc>>
           /\ UNCHANGED <<thread, watch, nsched, tokOf, fview, fsmall, ftok, arm,
                          compactions, compPending, smallAt, restarts, cut>>

Pending(i) == /\ fpc[i] = "pending"
              /\ LET busy == running \/ (~RootOnly /\ seed \in {"running", "yielded"})
                 IN fpc' = [fpc EXCEPT ![i] = IF busy THEN "done" ELSE "view"]
              /\ UNCHANGED <<thread, watch, key, nsched, tokOf, fs, fc, fview, fsmall, ftok,
                             arm, compactions, compPending, smallAt, restarts, cut>>

View(i) == /\ fpc[i] = "view" /\ fpc' = [fpc EXCEPT ![i] = "claim"]
           /\ fview' = [fview EXCEPT ![i] = stretch]
           /\ fsmall' = [fsmall EXCEPT ![i] = smallAt = stretch]
           /\ UNCHANGED <<thread, watch, key, nsched, tokOf, fs, fc, ftok, arm,
                          compactions, compPending, smallAt, restarts, cut>>

ClaimStep(i) ==
  /\ fpc[i] = "claim"
  /\ LET next == Advance(watch, fview[i])
         late == IF next.c THEN fc[i] >= 2 ELSE fc[i] >= 1
     IN IF next.s > fs[i] \/ ~late
          THEN /\ watch' = next /\ fpc' = [fpc EXCEPT ![i] = "early"]
               /\ ftok' = [ftok EXCEPT ![i] = Due(next)]
          ELSE /\ watch' = [next EXCEPT !.c = TRUE] /\ UNCHANGED ftok
               /\ fpc' = [fpc EXCEPT ![i] = IF next.c /\ Claim THEN "done" ELSE "live"]
  /\ UNCHANGED <<thread, key, nsched, tokOf, fs, fc, fview, fsmall, arm,
                 compactions, compPending, smallAt, restarts, cut>>

Early(i) == /\ fpc[i] = "early" /\ ScheduleAt(ftok[i], i)
            /\ UNCHANGED <<thread, watch, fs, fc, fview, fsmall, ftok, arm,
                           compactions, compPending, smallAt, restarts, cut>>

Live(i) == /\ fpc[i] = "live"
           /\ fpc' = [fpc EXCEPT ![i] = IF running \/ compPending \/ fsmall[i] THEN "done"
                                         ELSE "compact"]
           /\ UNCHANGED <<thread, watch, key, nsched, tokOf, fs, fc, fview, fsmall, ftok,
                          arm, compactions, compPending, smallAt, restarts, cut>>

Compact(i) == /\ fpc[i] = "compact" /\ fpc' = [fpc EXCEPT ![i] = "done"]
              /\ compactions' = [compactions EXCEPT ![fs[i]] = @ + 1]
              /\ compPending' = TRUE
              /\ UNCHANGED <<thread, watch, key, nsched, tokOf, fs, fc, fview, fsmall, ftok,
                             arm, smallAt, restarts, cut>>

----
Message == /\ ~running /\ stretch + 2 <= MaxStretch
           /\ stretch' = stretch + 1 /\ clock' = 0 /\ running' = TRUE
           /\ UNCHANGED <<seed, watch, key, nsched, tokOf, fire, arm, compactions,
                          compPending, smallAt, restarts, cut>>

RunEnds == /\ running /\ StartArm
           /\ stretch' = stretch + 1 /\ clock' = 0 /\ running' = FALSE
           /\ UNCHANGED <<seed, watch, key, nsched, tokOf, fire, aview, atok, agains,
                          compactions, compPending, smallAt, restarts, cut>>

Again == /\ ~running /\ agains < MaxAgain /\ agains' = agains + 1 /\ StartArm
         /\ UNCHANGED <<thread, watch, key, nsched, tokOf, fire, aview, atok, compactions,
                        compPending, smallAt, restarts, cut>>

SeedStart == /\ seed = "none" /\ Seeds > 0 /\ seed' = "running"
             /\ UNCHANGED <<stretch, clock, running, watch, key, nsched, tokOf, fire, arm,
                            compactions, compPending, smallAt, restarts, cut>>

\* Its last hook: keepTurnSoon arms, when the thread's turn is not working.
SeedYield == /\ seed = "running" /\ seed' = "yielded"
             /\ IF running THEN UNCHANGED apc ELSE StartArm
             /\ UNCHANGED <<stretch, clock, running, watch, key, nsched, tokOf, fire, aview,
                            atok, agains, compactions, compPending, smallAt, restarts, cut>>

SeedSettle == /\ seed = "yielded" /\ seed' = "done"
              /\ UNCHANGED <<stretch, clock, running, watch, key, nsched, tokOf, fire, arm,
                             compactions, compPending, smallAt, restarts, cut>>

Place == /\ compPending /\ ~running /\ compPending' = FALSE /\ smallAt' = stretch
         /\ UNCHANGED <<thread, watch, key, nsched, tokOf, fire, arm, compactions,
                        restarts, cut>>

\* A summary is placed within the 65 minutes after it started.
Tick == /\ ~running /\ ~compPending
        /\ \/ clock = 0 /\ clock' = 1
           \/ clock = 1 /\ watch.s = stretch /\ watch.c /\ clock' = 2
        /\ UNCHANGED <<stretch, running, seed, watch, key, nsched, tokOf, fire, arm,
                       compactions, compPending, smallAt, restarts, cut>>

Restart == /\ restarts < MaxRestart /\ restarts' = restarts + 1
           /\ cut' = (cut \/ \E i \in Scheds : fpc[i] \in FBusy \/ \E i \in Arms : apc[i] \in ABusy)
           /\ fpc' = [i \in Scheds |-> IF fpc[i] \in FBusy THEN "wait" ELSE fpc[i]]
           /\ apc' = [i \in Arms |-> IF apc[i] \in ABusy THEN "done" ELSE apc[i]]
           /\ UNCHANGED <<thread, watch, key, nsched, tokOf, fs, fc, fview, fsmall, ftok,
                          aview, atok, agains, compactions, compPending, smallAt>>

Next == \/ Message \/ RunEnds \/ Again \/ SeedStart \/ SeedYield \/ SeedSettle \/ Place
        \/ Tick \/ Restart
        \/ \E i \in Arms : ARead(i) \/ ACommit(i) \/ ASched(i)
        \/ \E i \in Scheds : Fire(i) \/ Pending(i) \/ View(i) \/ ClaimStep(i) \/ Early(i)
                             \/ Live(i) \/ Compact(i)

Spec == Init /\ [][Next]_vars

TypeOK == /\ stretch \in Stretches /\ clock \in 0..2 /\ watch.s \in 0..MaxStretch
          /\ nsched \in 0..MaxSched /\ \A s \in Stretches : compactions[s] \in 0..3
          /\ \A i \in Scheds : tokOf[i] \in Toks
          /\ agains \in 0..MaxAgain

\* The bounds leave room: a schedule is never wanted where none is left.
Room == nsched < MaxSched

Quiet == /\ \A i \in Scheds : fpc[i] \in {"none", "cancelled", "done"}
         /\ \A i \in Arms : apc[i] \in {"none", "done"}
         /\ ~running /\ seed \notin {"running", "yielded"} /\ ~compPending /\ clock >= 1

AtMostOnce == \A s \in Stretches : compactions[s] <= 1
NoneLost == Quiet /\ ~cut => compactions[stretch] = 1 \/ smallAt = stretch
====
