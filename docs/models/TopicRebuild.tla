---- MODULE TopicRebuild ----
(* A Rebuild of the Topics page that proposes topics, and the weekly cron, on the topic maps
   and their turns to be reconciled. src/topicrebuild.js `askRebuild`, `runRebuild`,
   `reconcileThenSplit` and `runSplit` (the split's own job, src/topicsplit.js `splitStored`);
   src/topicsapi.js `rebuildTopics`; src/topicmap.js `claimReconcile`, `afterBuilt` and
   `sweepTopicMap`; src/crontries.js `claimTry`; src/topicdrafts.js `reconcileMap` (its miss
   counts, one batch); src/topicrebuild.js `endStaleRebuilds` (the sweep of turns).
   docs/STATE-MACHINES.md, "Topic rebuild"; docs/models/README.md runs it.

   Time is counted in steps (`now`, Tick), Gap of them MIN_RECONCILE_GAP, Stale of them
   STALE_DAYS, Backoff CRON_RETRY_MS and Grace TURN_GRACE_MS. Each map is a row of topic_maps:
   built (`built`, at `bat`), its turn taken at `rat` (`reconciled_at`, None for none), its
   reconcile's batch landed `recs` times.
     Rebuild   two people (or one in two tabs), once each. Ask: the INSERT of topic_rebuilds,
               only while no other is open and no map took its turn in the last Gap, and the
               queue job sent; else a map only, built in the request, which takes no turn.
     Job       two queue consumers (the TOPICS queue runs one at a time, a batch of one; two
               stand for that and for jobs the normalize queue still carries, queued there
               before TOPICS was, or where it is not bound), each taking a delivery of an open
               Rebuild's job: WStart (an
               ended Rebuild builds nothing; with FixResume one whose row has a map goes on from
               it, splitting a map reconciled and not split, else ending, and with FixGiveBack
               giving back a turn whose batch never landed; one whose build was
               taken and has no map ends; else the build taken, the map built and recorded),
               WClaim, WReconcile (the batch, or a failure, which gives the turn back with
               FixRelease, and ends it), WSend (the split's job queued, the Rebuild left open),
               WEnd. They take the splits' jobs too (WTakeSplit, the cron's and a Rebuild's):
               WSplit splits the map (again, it changes nothing) and ends its Rebuild. A
               consumer dies at any step (WDie), MaxDie in all, after the reconcile too: the
               queue delivers that job again.
     Cron      a run, any number of times, by each of Crons (two isolates at once): CCheck (with
               FixStale, due when the newest map that took a turn is Stale old, or none did; else
               when the newest map is), then CTry: with FixBackoff and FixAttempt the cron's try
               (`cron_tries`, claimTry), taken while its last is Backoff old, in one statement
               with FixTryClaim (else read, and written by CTryWrite whatever happened between);
               without FixAttempt, as before it, the cron's own last map Backoff old. Then the
               build, of the clock the try was taken at (buildTopicMap's `now`): a map, or a build
               that fails or throws (D1 overloaded), MaxBuildFail in all, which writes nothing;
               then CClaim (as of the run's clock, the build's: afterBuilt's `now`) and
               CReconcile as the job's, which queues the split's job; two reconciles may fail
               (MaxFail). A job's build may fail too, and ends its Rebuild; a Rebuild reads and
               takes no try. A run dies between its turn and its batch (CDie), MaxCronDie in all:
               no queue delivers a cron run again, and its map keeps the turn.
     Sweep     the cron's light job, at any time: with FixSweep, every turn Grace old whose
               reconcile never landed given back in one statement (`WHERE NOT EXISTS` its
               `topic_reconciles` row), the Rebuilds' as the cron's.
     Claim     with FixClaim, one statement: the map takes its turn only while it has none and no
               map took one in the last Gap; else (the guard read, then written: Broken) CRead
               decides from what it read and CWrite writes the turn whatever happened between.

   Left out: a delivery of the same job at once with another, between its build's start and its
   map's record (the queue's rare duplicate), ends the Rebuild ("stopped while it built"), and
   the other's map is then recorded nowhere and only shows (runRebuild's `WHERE done_at IS NULL`):
   no reconcile, so nothing the promises speak of. A delivery again comes once the invocation that
   took the turn is over (the queue retries a job after its invocation ended), so its give-back
   lands no turn under a batch still to come; a duplicate delivery at once would, and is left out
   as above. A Rebuild let go after ASK_MS gives its map's turn back too (endStaleRebuilds, by its
   Rebuild's row), the same way, its invocation surely over by then: the Sweep, later, stands for
   it here. A cron run that dies between its reconcile and the split's queue leaves the map
   unsplit, which the page says: it keeps its turn, its reconcile landed.

   Timing: a step of the clock may come between any two statements, so a map built long ago may
   take its turn now, but a run that took its turn lands its batch, fails or dies before the clock
   is Life past the turn's time (Lives: an invocation lives fifteen minutes at most, the cron's and
   a queue job's alike, and the cron's turn is of its run's start), which Grace exceeds (thirty
   minutes; TopicRebuildBrokenGrace.cfg sweeps at Life, under a run still to land its batch). A
   Rebuild whose jobs all died stays open here; the code lets it go after ASK_MS (twenty minutes,
   longer than a queue job lives). The bounds are split to check in a few seconds each, at once:
   TopicRebuild.cfg a consumer dying and its job delivered again, and a cron run dying (three maps,
   no build or reconcile fails: 133 k states), TopicRebuildFails.cfg two builds and a reconcile
   failing (two maps, no consumer dies: 99 k), TopicRebuildCrons.cfg two cron runs at once (two
   maps, nothing fails: 74 k). By hand, `npx everystate -workers auto` with TopicRebuild.cfg's
   MaxFail = 1 checks the deaths and a failed reconcile together (357 k).

   Promises: a map's reconcile lands once at most (OnePerMap); two maps that took their turns
   took them Gap apart or more, so a draft's misses (STALE_MAPS) and the candidates' "again" are
   counted at most once a Gap (Paced); a reconcile that failed holds no turn (NoFailedTurn); the
   cron never takes Stale since the last reconcile for fresh (NoLostWeek); and a reconcile or a
   build that fails again and again, or two runs at once, have the cron try a map once a Backoff,
   not every run (NoStorm); a Rebuild builds one map at most, however often its job is delivered
   (OneMapPerRebuild: TopicRebuildBrokenResume.cfg builds again on the delivery after a death, as
   the first production Rebuild did); only a reconciled map is split (SplitReconciled); and once
   all is quiet no turn is held without its reconcile (NoStuckTurn: TopicRebuildBrokenGiveBack.cfg
   keeps the turn of a job that died between its turn and its batch, TopicRebuildBrokenSweep.cfg
   that of a cron run, which the cron's next runs count as the week's reconcile); and a turn whose
   reconcile landed is kept, no give-back taking it and no batch landing after one
   (LandedKeepsTurn).

   Code (compared with this model; `npm run models -- --stamp TopicRebuild` after comparing again):
     src/topicrebuild.js askRebuild c4584edd
     src/topicrebuild.js runRebuild 4e60a3ca
     src/topicsapi.js rebuildTopics 3ddcd5c5
     src/topicmap.js claimReconcile a48013e9
     src/topicmap.js afterBuilt 979fad30
     src/topicmap.js sweepTopicMap a831dcea
     src/crontries.js claimTry f28285f6
     src/topicrebuild.js reconcileThenSplit 96c46963
     src/topicrebuild.js runSplit 16788ce0
     src/topicdrafts.js reconcileMap 9a604ad5
     src/topicrebuild.js endStaleRebuilds ced8dda6
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Gap,        \* steps of the clock: MIN_RECONCILE_GAP
          FixResume,  \* a job delivered again goes on from its Rebuild's row: no second map
          FixGiveBack, \* ... and gives back a turn its map took whose reconcile never landed
          Stale,      \* ... STALE_DAYS
          MaxTime,    \* the clock's last step
          MaxMaps,    \* maps built, in all
          MaxDie,     \* consumers that die, in all
          MaxFail,    \* reconciles that fail, in all
          FixClaim,   \* the turn taken in one conditional statement
          FixRelease, \* a failed reconcile gives its turn back
          FixStale,   \* the cron counts its week from the newest map that took a turn
          Backoff,    \* steps of the clock: CRON_RETRY_MS
          FixBackoff, \* the cron builds no map while its last try (or map) is Backoff young
          MaxBuildFail, \* builds that fail, in all
          FixAttempt,  \* the back-off counts from the cron's try, not from the maps it built
          FixTryClaim, \* the try taken in one conditional statement
          Crons,       \* cron runs that may be at once
          MaxCronDie,  \* cron runs that die between their turn and their batch, in all
          Life,        \* steps of the clock a run lives past its turn's time at most
          Grace,       \* steps of the clock: TURN_GRACE_MS
          FixSweep     \* the cron gives back a turn Grace old whose reconcile never landed

None == 99
Maps == 1..MaxMaps
Asks == {"r1", "r2"}
Consumers == {"w1", "w2"}

VARIABLES now, nmaps, built, bat, rat, recs, failed, ask, queue, wpc, wask, wmap, wok,
          cpc, cmap, cok, dies, fails, lost, cbuilt, storm, tried, ctry, decided, bfails,
          amap, astart, abuilt, split, squeue, wjob, cdies, cdied
vars == <<now, nmaps, built, bat, rat, recs, failed, ask, queue, wpc, wask, wmap, wok,
          cpc, cmap, cok, dies, fails, lost, cbuilt, storm, tried, ctry, decided, bfails,
          amap, astart, abuilt, split, squeue, wjob, cdies, cdied>>
\* Each Rebuild's row: its map (`topic_rebuilds.map`, 0 none) and its build taken
\* (`started_at`), and the maps it built (of the model only); each map's split landed
\* (`topic_reconciles.report.split`) and its split jobs queued (`{ topicsplit }`); which job a
\* consumer holds.
rb == <<amap, astart, abuilt, split, squeue, wjob>>
\* When the cron last built a map (None: never); its try (`cron_tries.tried_at`, None: never);
\* what each run's read of it saw (Broken); when a run last set out to build (`decided`, of
\* the model only), and whether one set out again sooner than Backoff after that.
cronv == <<cbuilt, storm, tried, ctry, decided>>
\* Cron runs that died holding a turn, and of each map whether one held its turn when it died
\* ("dead"), and the sweep of turns ran since that turn was Grace old ("swept"): of the model only.
sweepv == <<cdies, cdied>>

Init == /\ now = 0 /\ nmaps = 0
        /\ built = [m \in Maps |-> FALSE] /\ bat = [m \in Maps |-> 0]
        /\ rat = [m \in Maps |-> None] /\ recs = [m \in Maps |-> 0]
        /\ failed = [m \in Maps |-> FALSE]
        /\ ask = [a \in Asks |-> "none"] /\ queue = [a \in Asks |-> 0]
        /\ wpc = [w \in Consumers |-> "idle"] /\ wask = [w \in Consumers |-> "r1"]
        /\ wmap = [w \in Consumers |-> 1] /\ wok = [w \in Consumers |-> FALSE]
        /\ cpc = [c \in Crons |-> "idle"] /\ cmap = [c \in Crons |-> 1]
        /\ cok = [c \in Crons |-> FALSE]
        /\ dies = 0 /\ fails = 0 /\ lost = FALSE /\ cbuilt = None /\ storm = FALSE
        /\ tried = None /\ ctry = [c \in Crons |-> FALSE] /\ decided = None /\ bfails = 0
        /\ amap = [a \in Asks |-> 0] /\ astart = [a \in Asks |-> FALSE]
        /\ abuilt = [a \in Asks |-> 0] /\ split = [m \in Maps |-> FALSE]
        /\ squeue = [m \in Maps |-> 0] /\ wjob = [w \in Consumers |-> "map"]
        /\ cdies = 0 /\ cdied = [m \in Maps |-> "no"]

Turned == {m \in Maps : rat[m] # None}
\* No map took its turn in the last Gap before `t` (the claim's and the ask's NOT EXISTS: a turn
\* of a later time than `t` is one too).
GapAt(t) == \A m \in Turned : t >= rat[m] + Gap
GapHolds == GapAt(now)
LastTurn == IF Turned = {} THEN None ELSE CHOOSE t \in {rat[m] : m \in Turned} :
              \A m \in Turned : rat[m] <= t
Newest == IF nmaps = 0 THEN None ELSE bat[nmaps]
\* Timing: a run lands its batch, fails or dies before the clock is Life past its turn's time
\* (the cron's: of its build, which it claims as of), the clock waiting for it: an invocation lives
\* fifteen minutes at most, the cron's or a queue job's.
Lives == /\ \A c \in Crons : cpc[c] \in {"claim", "write", "reconcile"} =>
                               now + 1 <= bat[cmap[c]] + Life
         /\ \A w \in Consumers : wpc[w] = "reconcile" => now + 1 <= rat[wmap[w]] + Life

Tick == /\ now < MaxTime /\ now' = now + 1 /\ Lives
        /\ UNCHANGED <<nmaps, built, bat, rat, recs, failed, ask, queue, wpc, wask, wmap, wok,
                       cpc, cmap, cok, dies, fails, lost, cronv, bfails, rb, sweepv>>

\* A new map, of the clock now (buildTopicMap's INSERT).
Build(m) == /\ built' = [built EXCEPT ![m] = TRUE] /\ bat' = [bat EXCEPT ![m] = now]
            /\ nmaps' = m

\* rebuildTopics: askRebuild's INSERT … WHERE NOT EXISTS, then the job sent; else a 409 while
\* another is open, or a map only.
Ask(a) == /\ ask[a] = "none"
          /\ IF (\A b \in Asks : ask[b] # "open") /\ GapHolds
               THEN /\ ask' = [ask EXCEPT ![a] = "open"] /\ queue' = [queue EXCEPT ![a] = 1]
                    /\ UNCHANGED <<nmaps, built, bat>>
               ELSE /\ ask' = [ask EXCEPT ![a] = "map"] /\ UNCHANGED queue
                    /\ IF (\A b \in Asks : ask[b] # "open") /\ nmaps < MaxMaps
                         THEN Build(nmaps + 1) ELSE UNCHANGED <<nmaps, built, bat>>
          /\ UNCHANGED <<now, rat, recs, failed, wpc, wask, wmap, wok, cpc, cmap, cok, dies, fails,
                         lost, cronv, bfails, rb, sweepv>>

\* The claim, of map m by a process whose pc and flag are updated by the caller: with FixClaim
\* the conditional UPDATE; else the read (`ok` what it saw) and later the unconditional write. A
\* Rebuild's job claims as of the clock after its build; the cron as of its run's (`now`, the
\* clock of its try and its build: `bat`).
ClaimAt(m, t) == rat[m] = None /\ GapAt(t)
ClaimNow(m) == ClaimAt(m, now)
TakeTurnAt(m, t) == rat' = [rat EXCEPT ![m] = t]
TakeTurn(m) == TakeTurnAt(m, now)

\* reconcileMap's batch (recs), or a failure (reconcileAfter's catch): the turn given back.
Land(m) == recs' = [recs EXCEPT ![m] = @ + 1] /\ UNCHANGED <<rat, failed, fails>>
Fail(m) == /\ fails < MaxFail /\ fails' = fails + 1 /\ failed' = [failed EXCEPT ![m] = TRUE]
           /\ IF FixRelease THEN rat' = [rat EXCEPT ![m] = None] ELSE UNCHANGED rat
           /\ UNCHANGED recs

\* ---- the Rebuild's queue jobs --------------------------------------------------------------
\* A consumer that is idle again remembers nothing of its job.
Forget(w) == /\ wask' = [wask EXCEPT ![w] = "r1"] /\ wmap' = [wmap EXCEPT ![w] = 1]
             /\ wok' = [wok EXCEPT ![w] = FALSE] /\ wjob' = [wjob EXCEPT ![w] = "map"]
\* Every open Rebuild whose map is m, ended (topic_rebuilds.done_at).
EndOf(m) == ask' = [a \in Asks |-> IF ask[a] = "open" /\ amap[a] = m THEN "done" ELSE ask[a]]

\* A delivery of a Rebuild's job (`{ topicmap }`).
WTake(w) == /\ wpc[w] = "idle"
            /\ \E a \in Asks : /\ queue[a] > 0
                               /\ queue' = [queue EXCEPT ![a] = @ - 1]
                               /\ wask' = [wask EXCEPT ![w] = a]
            /\ wpc' = [wpc EXCEPT ![w] = "start"]
            /\ UNCHANGED <<now, nmaps, built, bat, rat, recs, failed, ask, wmap, wok, cpc, cmap,
                           cok, dies, fails, lost, cronv, bfails, amap, astart, abuilt, split,
                           squeue, wjob, sweepv>>
\* runRebuild: an ended Rebuild builds nothing. With FixResume, one whose row has a map goes on
\* from it (reconciled and not split: the split, in this invocation; else the end, with what
\* stopped it), and one whose build was taken and has no map ends ("stopped while it built");
\* else the build taken (`started_at`) and the map built and recorded (`map`: the two statements
\* as one step here, a death between them being a death in the build), or a build that fails,
\* which ends it; one that throws is WDie.
WStart(w) == /\ wpc[w] = "start"
             /\ LET a == wask[w] IN
                CASE ask[a] # "open" ->
                       /\ wpc' = [wpc EXCEPT ![w] = "idle"] /\ Forget(w)
                       /\ UNCHANGED <<nmaps, built, bat, bfails, amap, astart, abuilt, rat>>
                  [] FixResume /\ amap[a] # 0 ->
                       /\ wmap' = [wmap EXCEPT ![w] = amap[a]]
                       /\ wpc' = [wpc EXCEPT ![w] = IF recs[amap[a]] > 0 /\ ~split[amap[a]]
                                                   THEN "split" ELSE "end"]
                       /\ rat' = IF FixGiveBack /\ recs[amap[a]] = 0
                                 THEN [rat EXCEPT ![amap[a]] = None] ELSE rat
                       /\ UNCHANGED <<nmaps, built, bat, bfails, wask, wok, wjob, amap, astart,
                                      abuilt>>
                  [] FixResume /\ astart[a] ->
                       /\ wpc' = [wpc EXCEPT ![w] = "end"]
                       /\ UNCHANGED <<nmaps, built, bat, bfails, wask, wmap, wok, wjob, amap,
                                      astart, abuilt, rat>>
                  [] nmaps < MaxMaps ->
                       /\ astart' = [astart EXCEPT ![a] = TRUE]
                       /\ \/ /\ Build(nmaps + 1) /\ wmap' = [wmap EXCEPT ![w] = nmaps + 1]
                             /\ amap' = [amap EXCEPT ![a] = nmaps + 1]
                             /\ abuilt' = [abuilt EXCEPT ![a] = @ + 1]
                             /\ wpc' = [wpc EXCEPT ![w] = "claim"] /\ UNCHANGED bfails
                          \/ /\ bfails < MaxBuildFail /\ bfails' = bfails + 1
                             /\ wpc' = [wpc EXCEPT ![w] = "end"]
                             /\ UNCHANGED <<nmaps, built, bat, wmap, amap, abuilt>>
                       /\ UNCHANGED <<wask, wok, wjob, rat>>
                  [] OTHER ->
                       /\ wpc' = [wpc EXCEPT ![w] = "idle"] /\ Forget(w)
                       /\ UNCHANGED <<nmaps, built, bat, bfails, amap, astart, abuilt, rat>>
             /\ UNCHANGED <<now, recs, failed, ask, queue, cpc, cmap, cok, dies, fails,
                            lost, cronv, split, squeue, sweepv>>
WClaim(w) == /\ wpc[w] = "claim"
             /\ LET m == wmap[w] IN
                  IF FixClaim
                    THEN IF ClaimNow(m)
                           THEN TakeTurn(m) /\ wpc' = [wpc EXCEPT ![w] = "reconcile"]
                           ELSE UNCHANGED rat /\ wpc' = [wpc EXCEPT ![w] = "end"]
                    ELSE /\ wok' = [wok EXCEPT ![w] = ClaimNow(m)] /\ UNCHANGED rat
                         /\ wpc' = [wpc EXCEPT ![w] = "write"]
             /\ IF FixClaim THEN UNCHANGED wok ELSE TRUE
             /\ UNCHANGED <<now, nmaps, built, bat, recs, failed, ask, queue, wask, wmap, cpc, cmap,
                            cok, dies, fails, lost, cronv, bfails, rb, sweepv>>
WWrite(w) == /\ wpc[w] = "write"
             /\ IF wok[w] THEN TakeTurn(wmap[w]) ELSE UNCHANGED rat
             /\ wpc' = [wpc EXCEPT ![w] = IF wok[w] THEN "reconcile" ELSE "end"]
             /\ UNCHANGED <<now, nmaps, built, bat, recs, failed, ask, queue, wask, wmap, wok, cpc,
                            cmap, cok, dies, fails, lost, cronv, bfails, rb, sweepv>>
\* The reconcile's batch, or a failure, which ends the Rebuild; landed, its split queued next.
WReconcile(w) == /\ wpc[w] = "reconcile"
                 /\ \/ Land(wmap[w]) /\ wpc' = [wpc EXCEPT ![w] = "send"]
                    \/ Fail(wmap[w]) /\ wpc' = [wpc EXCEPT ![w] = "end"]
                 /\ UNCHANGED <<now, nmaps, built, bat, ask, queue, wask, wmap, wok, cpc, cmap,
                                cok, dies, lost, cronv, bfails, rb, sweepv>>
\* reconcileThenSplit's send of `{ topicsplit, rebuild }`; the job acked, its Rebuild open.
WSend(w) == /\ wpc[w] = "send"
            /\ squeue' = [squeue EXCEPT ![wmap[w]] = @ + 1]
            /\ wpc' = [wpc EXCEPT ![w] = "idle"] /\ Forget(w)
            /\ UNCHANGED <<now, nmaps, built, bat, rat, recs, failed, ask, queue, cpc, cmap, cok,
                           dies, fails, lost, cronv, bfails, amap, astart, abuilt, split, sweepv>>
\* A delivery of a split's job (`{ topicsplit }`), the cron's or a Rebuild's.
WTakeSplit(w) == /\ wpc[w] = "idle"
                 /\ \E m \in Maps : /\ squeue[m] > 0
                                    /\ squeue' = [squeue EXCEPT ![m] = @ - 1]
                                    /\ wmap' = [wmap EXCEPT ![w] = m]
                 /\ wjob' = [wjob EXCEPT ![w] = "split"]
                 /\ wpc' = [wpc EXCEPT ![w] = "split"]
                 /\ UNCHANGED <<now, nmaps, built, bat, rat, recs, failed, ask, queue, wask, wok,
                                cpc, cmap, cok, dies, fails, lost, cronv, bfails, amap, astart,
                                abuilt, split, sweepv>>
\* runSplit / splitStored: the map read back and split (run again, it changes nothing), and its
\* Rebuild ended.
WSplit(w) == /\ wpc[w] = "split"
             /\ split' = [split EXCEPT ![wmap[w]] = TRUE]
             /\ EndOf(wmap[w])
             /\ wpc' = [wpc EXCEPT ![w] = "idle"] /\ Forget(w)
             /\ UNCHANGED <<now, nmaps, built, bat, rat, recs, failed, queue, cpc, cmap, cok, dies,
                            fails, lost, cronv, bfails, amap, astart, abuilt, squeue, sweepv>>
\* The Rebuild ended, with what stopped it.
WEnd(w) == /\ wpc[w] = "end"
           /\ ask' = [ask EXCEPT ![wask[w]] = "done"]
           /\ wpc' = [wpc EXCEPT ![w] = "idle"] /\ Forget(w)
           /\ UNCHANGED <<now, nmaps, built, bat, rat, recs, failed, queue, cpc, cmap, cok, dies,
                          fails, lost, cronv, bfails, amap, astart, abuilt, split, squeue, sweepv>>
\* The consumer dies (CPU, the isolate): the queue delivers its job again.
WDie(w) == /\ wpc[w] \in {"start", "claim", "write", "reconcile", "send", "split", "end"}
           /\ dies < MaxDie
           /\ dies' = dies + 1
           /\ IF wjob[w] = "split"
                THEN squeue' = [squeue EXCEPT ![wmap[w]] = @ + 1] /\ UNCHANGED queue
                ELSE queue' = [queue EXCEPT ![wask[w]] = @ + 1] /\ UNCHANGED squeue
           /\ wpc' = [wpc EXCEPT ![w] = "idle"] /\ Forget(w)
           /\ UNCHANGED <<now, nmaps, built, bat, rat, recs, failed, ask, cpc, cmap, cok, fails,
                          lost, cronv, bfails, amap, astart, abuilt, split, sweepv>>

\* ---- the cron ---------------------------------------------------------------------------------
Stale_ == IF FixStale THEN LastTurn = None \/ now >= LastTurn + Stale
                     ELSE Newest = None \/ now >= Newest + Stale
ShouldBe == LastTurn = None \/ now >= LastTurn + Stale
\* CRON_RETRY_MS: the cron's last try is Backoff old (claimTry's WHERE), or, before there was one,
\* its own last map is, whatever its reconcile came to.
TryFree == tried = None \/ now >= tried + Backoff
MapRested == cbuilt = None \/ now >= cbuilt + Backoff
\* A run sets out to build a map: too soon when one did less than Backoff before.
SetOut == /\ storm' = (storm \/ (decided # None /\ now < decided + Backoff))
          /\ decided' = now
\* sweepTopicMap's read, one statement: fresh, or waiting (the try, or before it the cron's own
\* last map, Backoff young), or on to the try.
Rested == ~FixBackoff \/ IF FixAttempt THEN TryFree ELSE MapRested
CCheck(c) == /\ cpc[c] = "idle"
             /\ lost' = (lost \/ (~Stale_ /\ ShouldBe))
             /\ cpc' = [cpc EXCEPT ![c] = IF Stale_ /\ Rested /\ nmaps < MaxMaps THEN "try"
                                          ELSE "idle"]
             /\ UNCHANGED <<now, nmaps, built, bat, rat, recs, failed, ask, queue, wpc, wask, wmap,
                            wok, cmap, cok, dies, fails, cronv, bfails, rb, sweepv>>
\* buildTopicMap, of the clock the try was taken at (its `now`): a map (the cron's: `cbuilt`, read
\* only without FixAttempt), or a build that fails or throws, which writes nothing; the try
\* stays taken. MaxMaps reached (a bound of the model only): nothing.
CronBuild(c) == IF nmaps < MaxMaps
                  THEN \/ /\ Build(nmaps + 1) /\ cmap' = [cmap EXCEPT ![c] = nmaps + 1]
                          /\ cpc' = [cpc EXCEPT ![c] = "claim"]
                          /\ cbuilt' = IF FixAttempt THEN cbuilt ELSE now
                          /\ UNCHANGED bfails
                       \/ /\ bfails < MaxBuildFail /\ bfails' = bfails + 1
                          /\ cpc' = [cpc EXCEPT ![c] = "idle"]
                          /\ UNCHANGED <<nmaps, built, bat, cmap, cbuilt>>
                  ELSE /\ UNCHANGED <<nmaps, built, bat, cmap, cbuilt, bfails, rb>>
                       /\ cpc' = [cpc EXCEPT ![c] = "idle"]
CronIdle(c) == /\ cpc' = [cpc EXCEPT ![c] = "idle"]
               /\ UNCHANGED <<nmaps, built, bat, cmap, cbuilt, bfails, rb>>
\* The try, then the build: claimTry's upsert `WHERE tried_at <= now - CRON_RETRY_MS`, which
\* another run may have taken since the read; else (Broken) its read, written by CTryWrite
\* whatever happened between. Without FixAttempt (or FixBackoff) the build, as the read decided.
CTry(c) == /\ cpc[c] = "try"
           /\ CASE ~FixBackoff \/ ~FixAttempt -> SetOut /\ CronBuild(c) /\ UNCHANGED <<tried, ctry>>
             [] FixTryClaim ->
                   /\ IF TryFree THEN tried' = now /\ SetOut /\ CronBuild(c)
                      ELSE UNCHANGED <<tried, storm, decided>> /\ CronIdle(c)
                   /\ UNCHANGED ctry
             [] OTHER ->
                   /\ ctry' = [ctry EXCEPT ![c] = TryFree] /\ cpc' = [cpc EXCEPT ![c] = "trywrite"]
                   /\ UNCHANGED <<tried, storm, decided, nmaps, built, bat, cmap, cbuilt, bfails,
                                  rb>>
           /\ UNCHANGED <<now, rat, recs, failed, ask, queue, wpc, wask, wmap, wok, cok, dies,
                          fails, lost, rb, sweepv>>
CTryWrite(c) == /\ cpc[c] = "trywrite"
                /\ IF ctry[c] THEN tried' = now /\ SetOut /\ CronBuild(c)
                   ELSE UNCHANGED <<tried, storm, decided>> /\ CronIdle(c)
                /\ ctry' = [ctry EXCEPT ![c] = FALSE]
                /\ UNCHANGED <<now, rat, recs, failed, ask, queue, wpc, wask, wmap, wok, cok, dies,
                               fails, lost, rb, sweepv>>
CClaim(c) == /\ cpc[c] = "claim"
             /\ LET m == cmap[c] IN
                  IF FixClaim
                    THEN IF ClaimAt(m, bat[m])
                           THEN TakeTurnAt(m, bat[m]) /\ cpc' = [cpc EXCEPT ![c] = "reconcile"]
                           ELSE UNCHANGED rat /\ cpc' = [cpc EXCEPT ![c] = "idle"]
                    ELSE /\ cok' = [cok EXCEPT ![c] = ClaimAt(m, bat[m])] /\ UNCHANGED rat
                         /\ cpc' = [cpc EXCEPT ![c] = "write"]
             /\ IF FixClaim THEN UNCHANGED cok ELSE TRUE
             /\ cmap' = [cmap EXCEPT ![c] = IF FixClaim /\ ~ClaimAt(cmap[c], bat[cmap[c]])
                                                 THEN 1 ELSE @]
             /\ UNCHANGED <<now, nmaps, built, bat, recs, failed, ask, queue, wpc, wask, wmap, wok,
                            dies, fails, lost, cronv, bfails, rb, sweepv>>
CWrite(c) == /\ cpc[c] = "write"
             /\ IF cok[c] THEN TakeTurnAt(cmap[c], bat[cmap[c]]) ELSE UNCHANGED rat
             /\ cpc' = [cpc EXCEPT ![c] = IF cok[c] THEN "reconcile" ELSE "idle"]
             /\ cok' = [cok EXCEPT ![c] = FALSE]
             /\ cmap' = [cmap EXCEPT ![c] = IF cok[c] THEN @ ELSE 1]
             /\ UNCHANGED <<now, nmaps, built, bat, recs, failed, ask, queue, wpc, wask, wmap, wok,
                            dies, fails, lost, cronv, bfails, rb, sweepv>>
\* The cron's reconcile, its split queued in the same step (reconcileThenSplit; a run that dies
\* between them is not modelled: its map is unsplit, and the page says so).
CReconcile(c) == /\ cpc[c] = "reconcile"
                 /\ \/ Land(cmap[c]) /\ squeue' = [squeue EXCEPT ![cmap[c]] = @ + 1]
                    \/ Fail(cmap[c]) /\ UNCHANGED squeue
                 /\ cpc' = [cpc EXCEPT ![c] = "idle"] /\ cmap' = [cmap EXCEPT ![c] = 1]
                 /\ UNCHANGED <<now, nmaps, built, bat, ask, queue, wpc, wask, wmap, wok, cok,
                                dies, lost, cronv, bfails, amap, astart, abuilt, split, wjob,
                                sweepv>>
\* The cron's run dies between its turn and its batch (CPU, memory, D1, a deploy), MaxCronDie in
\* all: no queue delivers it again, and its map keeps the turn.
CDie(c) == /\ cpc[c] = "reconcile" /\ cdies < MaxCronDie
           /\ cdies' = cdies + 1 /\ cdied' = [cdied EXCEPT ![cmap[c]] = "dead"]
           /\ cpc' = [cpc EXCEPT ![c] = "idle"] /\ cmap' = [cmap EXCEPT ![c] = 1]
           /\ UNCHANGED <<now, nmaps, built, bat, rat, recs, failed, ask, queue, wpc, wask, wmap,
                          wok, cok, dies, fails, lost, cronv, bfails, rb>>

\* ---- the sweep of turns ------------------------------------------------------------------------
\* endStaleRebuilds, a light job of the cron's tick, at any time: with FixSweep, in one statement,
\* every turn Grace old whose reconcile never landed (`WHERE NOT EXISTS` its `topic_reconciles`
\* row) given back. Only a run that changes something is a step (one that changes nothing is a
\* stutter): a turn given back, or a dead run's turn found Grace old, which without FixSweep
\* it keeps.
Unlanded(m) == rat[m] # None /\ recs[m] = 0 /\ now >= rat[m] + Grace
Sweep == /\ \E m \in Maps : Unlanded(m) /\ (FixSweep \/ cdied[m] = "dead")
         /\ rat' = [m \in Maps |-> IF FixSweep /\ Unlanded(m) THEN None ELSE rat[m]]
         /\ cdied' = [m \in Maps |-> IF cdied[m] = "dead" /\ Unlanded(m) THEN "swept" ELSE cdied[m]]
         /\ UNCHANGED <<now, nmaps, built, bat, recs, failed, ask, queue, wpc, wask, wmap, wok,
                        cpc, cmap, cok, dies, fails, lost, cronv, bfails, rb, cdies>>

Next == \/ Tick
        \/ \E a \in Asks : Ask(a)
        \/ \E w \in Consumers : WTake(w) \/ WStart(w) \/ WClaim(w) \/ WWrite(w) \/ WReconcile(w)
                                \/ WSend(w) \/ WTakeSplit(w) \/ WSplit(w) \/ WEnd(w) \/ WDie(w)
        \/ \E c \in Crons : CCheck(c) \/ CTry(c) \/ CTryWrite(c) \/ CClaim(c) \/ CWrite(c)
                            \/ CReconcile(c) \/ CDie(c)
        \/ Sweep

Spec == Init /\ [][Next]_vars

TypeOK == /\ now \in 0..MaxTime /\ nmaps \in 0..MaxMaps
          /\ rat \in [Maps -> (0..MaxTime) \cup {None}] /\ recs \in [Maps -> 0..3]
          /\ ask \in [Asks -> {"none", "open", "map", "done"}]
          /\ cdied \in [Maps -> {"no", "dead", "swept"}]

OnePerMap == \A m \in Maps : recs[m] <= 1

Paced == \A m1, m2 \in Turned : m1 # m2 =>
          (rat[m1] >= rat[m2] + Gap \/ rat[m2] >= rat[m1] + Gap)

NoFailedTurn == \A m \in Maps : failed[m] => rat[m] = None

NoLostWeek == ~lost

NoStorm == ~storm

\* A Rebuild builds one map at most, however often its job is delivered.
OneMapPerRebuild == \A a \in Asks : abuilt[a] <= 1

\* Only a reconciled map is split.
SplitReconciled == \A m \in Maps : split[m] => recs[m] > 0

\* Once nothing runs, no job waits and the cron's sweep ran after the turn of each of its dead runs
\* was Grace old (no queue delivers a cron run again: the sweep is what comes), every turn taken is
\* a reconcile that landed: none holds off the next Rebuild or the cron's week for nothing.
Quiet == /\ \A w \in Consumers : wpc[w] = "idle"
         /\ \A c \in Crons : cpc[c] = "idle"
         /\ \A a \in Asks : queue[a] = 0
         /\ \A m \in Maps : cdied[m] = "dead" => rat[m] = None \/ recs[m] > 0
NoStuckTurn == Quiet => \A m \in Maps : rat[m] # None => recs[m] > 0

\* A turn whose reconcile landed is kept: no give-back takes it, and no batch lands after one,
\* which would leave a reconcile counted without its turn, and another map free to take one
\* inside the gap.
LandedKeepsTurn == \A m \in Maps : recs[m] > 0 => rat[m] # None
====
