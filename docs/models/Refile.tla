---- MODULE Refile ----
(* Channel filing: a channel's threads re-filed after a rule change or a rename (src/refile.js).
   docs/STATE-MACHINES.md, "Channel filing"; docs/models/README.md runs it.

   One channel, its threads (thread 1 has a row and one file from the start, thread 2 starts with a
   message), folders (a folder is where the rules file the channel, `channels/<org>/<team>/…`: its
   first two segments) and two changes, one after the other, each a folder the channel is to be
   filed under from then on: a rule change in the admin pages (`applyRules` in src/admin.js, with
   `plan` and `enqueueMoves`) or a rename (`followChange`, from `getChannel` in src/lookup.js, or
   `updateChannelName` there, for an event that renames a channel or regroups a portal one).
   `want` is where the rules and the channel's row file it now; `row[t]` is thread t's
   `threads.path` (and org, team: one value); `rec[t]` its `threads.refile_from` (FixRecord), the
   folders some of its files may be in but the row's; `loc[i]` the folders that hold file i in
   CHANNELS.

   A change is these steps, each one D1 statement (or reads that answer the same), or a send:
     Plan     `plan`: SELECT the channel, then its threads' rows: it moves where one differs (a
              rename asks only where the rules file it elsewhere than before: `was`, `now`)
     Write    the rules saved (`write()` in `applyRules`), or the channel's row (`getChannel`,
              `updateChannelName`)
     Read     `enqueueMoves`: SELECT thread, path FROM threads
     Send     `enqueueMoves`: the `refile` job, with those threads and their folders
   in the order Write, Plan, Read, Send for a rule change (Plan, Write, … without FixPlan) and
   Plan, Read, Send, Write for a rename, whose job waits 30 seconds (CHANGE_DELAY_SECONDS).
   A rule change can fail once its rules are saved ("change" in Failing: ChangeFail), at Plan, Read
   or Send (D1 overloaded, the queue refusing the send): nothing is queued, and the page says so.
   The next change, the same saved again or any other, plans every channel the rules file
   elsewhere than its rows (FixReplan), so it queues those moves too. A plan of only the channels
   a change files elsewhere than the rules before it (`since`, read before its Write) finds
   nothing to move when the same change is saved again, and the channel stays where it was
   (RefileBrokenReplan). A rename that fails is retried by the channel's next message
   (`getChannel`) or the event's redelivery (`updateChannelName`), and is left out.

   A message (`processKey` in src/normalizer.js) is:
     Classify `classify(cache.rules, channel)`: where the rules say now, or said when its batch
              loaded them (`cache.rules` is loaded once a batch), or the channel's row said
     File     `writeMessage`: its file, in that folder
     Index    `indexMessage`: its thread's row points there; with FixMoved, the same batch reads
              what the row said before (and its refile_from); with FixRecord, the upsert adds the
              folder the row named to refile_from where it names another now
     Check    (FixMoved, FixStale) the channel's row and the rules again, and a `refile` job of
              the thread, from the folder its row said before, its own and refile_from's, where
              the row was elsewhere (FixMoved), they file the channel elsewhere now (FixStale) or
              refile_from named a folder; when those reads fail, the same job all the same
              (FixSpare). Nothing clears refile_from here: the job does, once it moved them.
   A message that fails after File, or once done, is delivered again, and classified again; with
   "message" in Die, also one whose isolate goes away between Index and Check, or whose check's
   send the queue refuses (the check's or the spare one: thrown, and delivered again).

   A `refile` job (`refile`, `refileLeased`) is:
     Lease    UPDATE channels SET refile_by … WHERE the lease is free or ran out, or (FixHandover)
              is the one handed to this job (`lease`, its token); else the job goes back to the
              queue (30 s), without a token, as many times as it takes
     Rules    SELECT the channel's row, `loadRules`: `cls`
     Rows     SELECT the channel's threads: each one's folder (`pathOf`)
     then for each thread of the job, in order:
     Begin    its folders: those it was queued with, its row's and (FixRecord) its refile_from's,
              but the one of `cls`; with FixRecord, where there are any and it read a row,
              UPDATE threads SET refile_from = … and the folder it moves them to; or the budget
              (MAX_OBJECTS) is spent, and this thread and the rest are left
     Move     `moveFolder` of each folder: its files to the same names below `cls`; or the budget
              runs out in the middle (copied, not yet deleted), and the thread is left with the
              folders not done (FixLeftTo: and its new folder, where some of its files are now;
              the code leaves the folder it stopped in, and those after it are its row's or
              refile_from's, in the order it moves them)
     Row      UPDATE threads SET path = cls, once its folders are moved, and (FixRecord)
              refile_from without them and `cls` (`clearDerived` before it is left out: it changes
              no row's path)
     Recheck  (FixRecheck) the channel's row and the rules again: where they file it elsewhere
              than `cls` now, every thread of the job is left for another job, from `cls`
     Release  UPDATE channels SET refile_by = NULL WHERE refile_by = this job's; with FixHandover,
              where D1 turns that away (ReleaseFail), the lease goes with the job of Left
     Left     the threads it did not get to, a job of their own (FixHandover: with the lease,
              where it has it still, even with no thread: that job takes it and gives it back)
   A job can fail at every step after Lease, MaxFail times in all with the messages: thrown (the
   lease is given back; FixThrown: what it left, and the new folder of the thread it was moving, go
   to a job of their own first) or the isolate gone (the lease stays until it runs out): with "job"
   in Die, also while it moves a folder, some of its files moved, or once it gave the lease back,
   before it queued what it left (or the queue refusing that send, which throws: the same).
   D1 that turns a step away when overloaded turns the release after it away too, often: without
   FixHandover, the lease stays until it runs out, and every job of the channel waits 15 minutes
   for it (RefileBrokenHandover: a job's retry, and those of the next changes, wait on a lease no
   job holds). With it, the job again goes to the queue with the lease (`handOver`), and takes it;
   the queue refusing that send rethrows the step's error: a death, the lease runs out.
   The queue delivers the same job again, as it was queued. Five retries before `dead_jobs` are
   more than MaxFail: no job dies here (a dead one is lost: STATE-MACHINES.md, "Job pipeline").

   Timing (with `Timing`): a job runs for less than its lease (15 minutes), so a lease runs out only
   once its job is gone. A rename's job waits 30 s: longer than a message takes from Classify to
   Index, so it starts after the rename's row is written and every message that read the old row is
   indexed. A rule change's statements follow one another within milliseconds: a message does not
   go from Classify to Index between two of them. A rule change's job waits for nothing, and a batch
   that loaded the rules before the change was saved files its messages with them for as long as
   the batch runs: seconds, longer than a job. A lease handed over may run out too (the queue
   slower than 15 minutes): its job then waits as any other.

   A check that fails (CheckFail) is modelled: with FixSpare it queues the thread from both folders.
   Without FixRecord, a message's retry after its isolate went away finds its own row and cannot
   tell where the thread was filed before (RefileBrokenRecord), and a job's retry names where the
   files were, not where it put them (RefileBrokenRecordJob). With FixRecord, FixSpare, FixThrown
   and (for a thread that had a row) FixStale are kept by refile_from too, at these bounds: the code
   keeps all three, and their Broken configurations leave FixRecord out, as before it.
   Left out: a channel D1 does not know (the model's is always known), whose job moves nothing and
   takes the folders it names out of refile_from (`forget`; test/refile.test.js); a job with no
   thread (a lease handed over with nothing left), which the code gives back without reading
   (here: Rules, Rows and Recheck read, and move nothing); a release D1 made but did not answer
   (the lease is free, and the job handed it is a job as any); a file put in
   the new folder and not yet deleted from the old one when the isolate goes away (in both: it
   hides nothing); a message or job the queue gives up on (`dead_jobs`); and the cron, which reads
   no refile_from.

   The changes come one after the other. Scenario "other" is a rule change, then one that files the
   channel where the first did (the same saved again, or a change of another channel): it plans the
   channel again where the first change's job has not moved it yet, or where the first change
   failed ("change").

   Bounds: two threads, three folders, two changes, one message, and one failure or one budget
   cut. `Failing` says which failures a configuration has: the check's reads ("check"), a message
   that fails after File or dies before its check ("message"), a message delivered again once done
   ("again"), a job that throws or dies ("job"), or a rule change that fails once it is saved
   ("change"). npm test has each kind in a configuration of its own (under 4 s each alone, with
   everything on: Die = both, FixRecord), so the cap of 15 s holds on CI:
     Refile.cfg        undo, a budget cut                                     97,679 states
     RefileNew.cfg     undo, a new thread, a cut                             123,992
     RefileCheck.cfg   undo, "check", "message" (and its death)               56,046
     RefileDie.cfg     undo, "job" (and its death)                           177,241
     RefileOther.cfg   other, "change", "job" (and its death)                 61,247
     RefileFail.cfg    rename, "check", "message", "job" (and their deaths)  160,069
     RefileAgain.cfg   rename, "again"                                       215,987
   RefileBrokenRecord and RefileBrokenRecordJob are RefileCheck and RefileDie without FixRecord;
   RefileBrokenHandover is RefileDie without FixHandover; RefileBrokenReplan is RefileOther with
   "change" alone, without FixReplan.
   Every failure at once, and bigger bounds, are checked by hand: from a copy of RefileCheck.cfg
   with Failing = {"check", "message", "again", "job", "change"} and Die = {"message", "job"}, for
   each Scenario ("undo", "rules", "rename", "other"),
     Messages "old" or "new", MaxFail = 1, MaxCuts = 1      0.5 to 10.8 million states
     Messages "both", MaxFail = 1, MaxCuts = 0              8.7 to 138.8 million
     Messages "both", MaxFail = 0, MaxCuts = 1              2.0 to 28.7 million
   and, for a job that dies once its release failed (two failures: FixHandover), with Failing = Die
   = {"job"}, MaxCuts = 0, MaxFail = 2, Messages "old" and "both"    0.2 to 339.7 million
   each with `npx everystate -workers auto -config <that copy> docs/models/Refile.tla` (seconds
   to six minutes each, and 21 GB for the largest), all of them ok.

   Promises, once no change, message or job is running or queued:
     Filed     every thread's row is where the channel is filed now (`want`)
     Readable  every file is in the folder its thread's row names (the inbox reads a thread's
               messages from there: `folderFiles`, src/api.js). Copies left elsewhere by a message
               delivered again are not looked at.
     Cleared   no thread's refile_from names a folder (else each of its messages queues a job)
   and at every moment:
     OneMover  one job at a time moves the channel
     Unblocked a held lease is its running job's, or handed to a job queued (or about to be), or
               its job's isolate went away (it runs out then): no job waits on a lease that a
               job's error left behind

   Code (compared with this model; `npm run models -- --stamp Refile` after comparing again):
     src/refile.js plan cb6e394e
     src/refile.js enqueueMoves 4861dd1a
     src/refile.js followChange 4c6107bd
     src/refile.js followMessage 24dc5d0b
     src/refile.js moveFolder b91e79c2
     src/refile.js classified c62b7726
     src/refile.js refileLeased 8c6c486a
     src/refile.js refile b2cc36fa
     src/admin.js applyRules a89b20b0
     src/lookup.js getChannel 61132b7b
     src/lookup.js updateChannelName 4a107fcd
     src/threads.js indexMessage 43b397d1
     src/threads.js withoutFolders 414ab57c
     src/threads.js withFolder 04a58c38
     src/normalizer.js processKey 8df158d7
*)
EXTENDS Integers, FiniteSets

CONSTANTS Scenario,    \* which changes, below
          Messages,    \* "both": a message on thread 1 and one that starts thread 2; "old", "new"
          MaxFail,     \* failures of jobs and messages, in all
          MaxCuts,     \* jobs whose budget runs out
          UseLease,    \* a job takes the channel's lease before it reads the rules
          ReadPath,    \* a job moves the folder of each thread's row too, not only its job's
          Timing,
          FixPlan,     \* a rule change plans its moves once the rules are saved
          FixLeftTo,   \* a thread left half moved is left with the folder it was moved to as well
          FixThrown,   \* a job that throws while it moves a thread queues its new folder
          FixRecheck,  \* a job reads the rules again once through, and goes again where they changed
          FixMoved,    \* a message that moved its thread's row queues the move of its old folder
          FixStale,    \* a message reads the rules again once filed, and queues its thread's move
          FixSpare,    \* a check that fails queues its thread's move all the same
          Failing,     \* who may fail: "message", "job" (a config each keeps npm test quick)
          Die,         \* who may die (not throw) at any step: "message", "job"
          FixRecord,   \* threads.refile_from: the folders a thread's files may be in but its row's
          FixHandover, \* a lease D1 does not take back goes to the job after (`lease`, a token)
          FixReplan    \* a rule change plans every channel filed otherwise, not only those it moves

NONE == -1
Threads == {1, 2}
\* Each change: the folder it files the channel under, a rule change or a rename.
ChangeTo == CASE Scenario = "undo" -> <<1, 0>>        \* a rule change, and one that takes it back
              [] Scenario = "rules" -> <<1, 2>>       \* two rule changes
              [] Scenario = "rename" -> <<1, 0>>      \* a rename, and a rule change
              [] Scenario = "other" -> <<1, 1>>       \* a rule change, and one of another channel
ChangeKind == CASE Scenario = "rename" -> <<"rename", "rule">>
                [] OTHER -> <<"rule", "rule">>
Folders == {0, 1, 2}
\* The thread of each message.
MsgThread == CASE Messages = "both" -> <<1, 2>>
               [] Messages = "old" -> <<1>>
               [] Messages = "new" -> <<2>>
K == 2
Msgs == DOMAIN MsgThread
\* The job of change k, and the jobs it becomes (waiting, retried, left); K + m, message m's.
Jobs == 1..(K + Cardinality(Msgs))
\* The files: 0 is thread 1's first message, there from the start, m is message m's.
Items == {0} \cup Msgs
ItemThread(i) == IF i = 0 THEN 1 ELSE MsgThread[i]
Running == {"rules", "rows", "begin", "move", "row", "recheck", "release"}
\* The lease (`leaseIs`): free; its job runs ("live"); its job is over, and the job after it has its
\* token ("handed"); its job's isolate went away, or the queue refused the job the lease went with
\* ("gone"); its job threw and D1 did not take it back ("kept"). The last two run out (Expire).
LeaseIs == {"free", "live", "handed", "gone", "kept"}
NoThreads == [t \in Threads |-> {}]
NoRows == [t \in Threads |-> NONE]

VARIABLES want, row, loc,          \* the rules, the threads' rows, the files
          cpc, cdiff, csnap,       \* the changes: step, moves found, rows read
          jpc, jq, jcls, jpath, jt, jfrom, jleft, jblock,  \* the jobs
          lease, leaseIs,          \* channels.refile_by: whose, and what of its job (LeaseIs)
          mpc, mcls, mold, mwait,  \* the messages
          fails, cuts,
          rec, mrec, jrec          \* threads.refile_from, and what a message, a job read of it
vars == <<want, row, loc, cpc, cdiff, csnap, jpc, jq, jcls, jpath, jt, jfrom, jleft, jblock,
          lease, leaseIs, mpc, mcls, mold, mwait, fails, cuts, rec, mrec, jrec>>
chg == <<cpc, cdiff, csnap>>
job == <<jpc, jq, jcls, jpath, jt, jfrom, jleft, jblock, jrec>>
msg == <<mpc, mcls, mold, mwait, mrec>>

Order(k) == CASE ChangeKind[k] = "rename" -> <<"plan", "read", "send", "write">>
              [] FixPlan -> <<"write", "plan", "read", "send">>
              [] OTHER -> <<"plan", "write", "read", "send">>
After(k, s) == LET o == Order(k)
                   i == CHOOSE i \in 1..4 : o[i] = s IN IF i = 4 THEN "done" ELSE o[i + 1]
\* Changes come one after the other: a person does not save a rule while the last save runs.
Turn(k) == IF k = 1 THEN TRUE ELSE cpc[k - 1] = "done"

Init == /\ want = 0
        /\ row = [t \in Threads |-> IF t = 1 THEN 0 ELSE NONE]
        /\ loc = [i \in Items |-> IF i = 0 THEN {0} ELSE {}]
        /\ cpc = [k \in 1..K |-> Order(k)[1]] /\ cdiff = [k \in 1..K |-> FALSE]
        /\ csnap = [k \in 1..K |-> NoThreads]
        /\ jpc = [j \in Jobs |-> "none"] /\ jq = [j \in Jobs |-> NoThreads]
        /\ jcls = [j \in Jobs |-> NONE] /\ jpath = [j \in Jobs |-> NoRows]
        /\ jt = [j \in Jobs |-> 1] /\ jfrom = [j \in Jobs |-> {}]
        /\ jleft = [j \in Jobs |-> NoThreads] /\ jblock = [j \in Jobs |-> {}]
        /\ lease = 0 /\ leaseIs = "free"
        /\ mpc = [m \in Msgs |-> "idle"] /\ mcls = [m \in Msgs |-> NONE]
        /\ mold = [m \in Msgs |-> NONE] /\ mwait = [m \in Msgs |-> {}]
        /\ fails = 0 /\ cuts = 0
        /\ rec = NoThreads /\ mrec = [m \in Msgs |-> {}] /\ jrec = [j \in Jobs |-> NoThreads]

---------------------------------------------------------------------------------------------
\* Changes

\* Where the rules filed the channel before change k: a rule change reads them before its Write
\* (`since`, without FixReplan), and the changes come one after the other (a change that failed
\* once its Write was saved: ChangeFail).
Before(k) == IF k = 1 THEN 0 ELSE ChangeTo[k - 1]

\* A rule change plans the channel where the rules file it elsewhere than its rows; without
\* FixReplan, only where it files it elsewhere than the rules before it (`since`), and the moves of
\* a change that failed are not planned again. A rename, where the rules file it elsewhere than
\* before (`was`, `now`).
Plan(k) == /\ cpc[k] = "plan" /\ Turn(k)
           /\ cdiff' = [cdiff EXCEPT ![k] =
                /\ IF ChangeKind[k] = "rule" THEN FixReplan \/ Before(k) # ChangeTo[k]
                                             ELSE want # ChangeTo[k]
                /\ \E t \in Threads : row[t] # NONE /\ row[t] # ChangeTo[k]]
           /\ cpc' = [cpc EXCEPT ![k] = After(k, "plan")]
           /\ UNCHANGED <<want, row, loc, csnap, job, lease, leaseIs, msg, fails, cuts, rec>>

\* With Timing, a rename's job (30 s later) waits for the messages that read the row before this.
Write(k) == /\ cpc[k] = "write" /\ Turn(k)
            /\ want' = ChangeTo[k]
            /\ jblock' = IF ChangeKind[k] = "rename"
                           THEN [jblock EXCEPT ![k] = {m \in Msgs : mpc[m] \in {"file", "index"}}]
                           ELSE jblock
            /\ cpc' = [cpc EXCEPT ![k] = After(k, "write")]
            /\ UNCHANGED <<row, loc, cdiff, csnap, jpc, jq, jcls, jpath, jt, jfrom, jleft, jrec,
                           lease, leaseIs, msg, fails, cuts, rec>>

Read(k) == /\ cpc[k] = "read"
           /\ csnap' = [csnap EXCEPT ![k] =
                [t \in Threads |-> IF cdiff[k] /\ row[t] # NONE THEN {row[t]} ELSE {}]]
           /\ cpc' = [cpc EXCEPT ![k] = After(k, "read")]
           /\ UNCHANGED <<want, row, loc, cdiff, job, lease, leaseIs, msg, fails, cuts, rec>>

Send(k) == /\ cpc[k] = "send"
           /\ IF csnap[k] # NoThreads
                THEN /\ jpc' = [jpc EXCEPT ![k] = "queued"]
                     /\ jq' = [jq EXCEPT ![k] = csnap[k]]
                ELSE UNCHANGED <<jpc, jq>>
           /\ cpc' = [cpc EXCEPT ![k] = After(k, "send")]
           /\ cdiff' = [cdiff EXCEPT ![k] = FALSE] /\ csnap' = [csnap EXCEPT ![k] = NoThreads]
           /\ UNCHANGED <<want, row, loc, jcls, jpath, jt, jfrom, jleft, jblock, jrec, lease,
                          leaseIs, msg, fails, cuts, rec>>

\* A rule change that fails once its rules are saved ("change" in Failing): its plan's reads, the
\* threads' read or the queue refusing its send. Nothing is queued, and the page says it failed:
\* the next change (the same saved again, or another) is the one to queue its moves. The last change
\* does not fail: no change comes after it here.
Saved(k) == LET o == Order(k)
                w == CHOOSE i \in 1..4 : o[i] = "write" IN {o[i] : i \in (w + 1)..4}
ChangeFail(k) == /\ k < K /\ ChangeKind[k] = "rule" /\ "change" \in Failing
                 /\ cpc[k] \in Saved(k) /\ fails < MaxFail
                 /\ fails' = fails + 1
                 /\ cpc' = [cpc EXCEPT ![k] = "done"]
                 /\ cdiff' = [cdiff EXCEPT ![k] = FALSE]
                 /\ csnap' = [csnap EXCEPT ![k] = NoThreads]
                 /\ UNCHANGED <<want, row, loc, job, lease, leaseIs, msg, cuts, rec>>

---------------------------------------------------------------------------------------------
\* Messages

\* With Timing, a message classified between a rule change's Write and its Send is not indexed
\* before that Send: those statements follow one another within milliseconds.
Gap(k) == ChangeKind[k] = "rule" /\ cpc[k] \in (IF FixPlan THEN {"plan", "read", "send"}
                                                           ELSE {"read", "send"})

\* A message's work is done: what it read is forgotten.
MsgReset(m) == /\ mcls' = [mcls EXCEPT ![m] = NONE] /\ mold' = [mold EXCEPT ![m] = NONE]
               /\ mwait' = [mwait EXCEPT ![m] = {}] /\ mrec' = [mrec EXCEPT ![m] = {}]

Classify(m) == /\ mpc[m] = "idle"
               /\ mcls' = [mcls EXCEPT ![m] = want]
               /\ mwait' = [mwait EXCEPT ![m] = {k \in 1..K : Gap(k)}]
               /\ mpc' = [mpc EXCEPT ![m] = "file"]
               /\ UNCHANGED <<want, row, loc, chg, job, lease, leaseIs, mold, mrec, fails, cuts,
                              rec>>

File(m) == /\ mpc[m] = "file"
           /\ loc' = [loc EXCEPT ![m] = @ \cup {mcls[m]}]
           /\ mpc' = [mpc EXCEPT ![m] = "index"]
           /\ UNCHANGED <<want, row, chg, job, lease, leaseIs, mcls, mold, mwait, mrec, fails,
                          cuts, rec>>

\* One batch: the thread's row as it was (path, refile_from), and the upsert, which with FixRecord
\* adds the folder the row named to refile_from where it names another now.
Index(m) == /\ mpc[m] = "index"
            /\ Timing => \A k \in mwait[m] : cpc[k] = "done"
            /\ LET t == MsgThread[m] IN
                 /\ row' = [row EXCEPT ![t] = mcls[m]]
                 /\ mold' = [mold EXCEPT ![m] = row[t]]
                 /\ mrec' = [mrec EXCEPT ![m] = rec[t]]
                 /\ rec' = IF FixRecord /\ row[t] # NONE /\ row[t] # mcls[m]
                             THEN [rec EXCEPT ![t] = @ \cup {row[t]}] ELSE rec
            /\ mpc' = [mpc EXCEPT ![m] = IF FixMoved \/ FixStale THEN "check" ELSE "done"]
            /\ UNCHANGED <<want, loc, chg, job, lease, leaseIs, mcls, mwait, fails, cuts>>

\* What a message's check queues its thread from: its folder, the one its row named before where
\* that was another (FixMoved), and those refile_from named.
MsgFrom(m) == {mcls[m]} \cup (IF FixMoved /\ mold[m] # NONE /\ mold[m] # mcls[m]
                                THEN {mold[m]} ELSE {}) \cup mrec[m]
\* (A job of the message's that is still queued or running takes this one's place: the model has
\* one job per message.)
Check(m) == /\ mpc[m] = "check"
            /\ jpc[K + m] \in {"none", "done"}
            /\ LET t == MsgThread[m]
                   moved == FixMoved /\ mold[m] # NONE /\ mold[m] # mcls[m]
                   stale == FixStale /\ want # mcls[m]
               IN IF moved \/ stale \/ mrec[m] # {}
                    THEN /\ jpc' = [jpc EXCEPT ![K + m] = "queued"]
                         /\ jq' = [jq EXCEPT ![K + m] = [u \in Threads |->
                                                          IF u = t THEN MsgFrom(m) ELSE {}]]
                    ELSE UNCHANGED <<jpc, jq>>
            /\ mpc' = [mpc EXCEPT ![m] = "done"]
            /\ MsgReset(m)
            /\ UNCHANGED <<want, row, loc, chg, jcls, jpath, jt, jfrom, jleft, jblock, jrec, lease,
                           leaseIs, fails, cuts, rec>>

\* The check's reads failed (D1 overloaded, or anything else). With FixSpare its thread is queued
\* all the same, from both folders (and refile_from's), and the message is done (logged); without,
\* the error is thrown and the message delivered again, whose Index finds its own row.
CheckFail(m) == /\ mpc[m] = "check" /\ fails < MaxFail /\ "check" \in Failing
                /\ fails' = fails + 1
                /\ IF FixSpare
                     THEN /\ jpc[K + m] \in {"none", "done"}
                          /\ jpc' = [jpc EXCEPT ![K + m] = "queued"]
                          /\ jq' = [jq EXCEPT ![K + m] = [u \in Threads |->
                                     IF u = MsgThread[m]
                                       THEN {mcls[m]} \cup mrec[m]
                                            \cup (IF mold[m] = NONE THEN {} ELSE {mold[m]})
                                       ELSE {}]]
                          /\ mpc' = [mpc EXCEPT ![m] = "done"]
                     ELSE /\ mpc' = [mpc EXCEPT ![m] = "idle"]
                          /\ UNCHANGED <<jpc, jq>>
                /\ MsgReset(m)
                /\ UNCHANGED <<want, row, loc, chg, jcls, jpath, jt, jfrom, jleft, jblock, jrec,
                               lease, leaseIs, cuts, rec>>

\* Failed after its file was written ("message" in Failing), or delivered again once done
\* ("again"); with "message" in Die, its isolate gone before its check queued the job, or the queue
\* refusing that send (the check's, or the spare one: thrown).
MsgFail(m) == /\ \/ /\ "message" \in Failing
                    /\ mpc[m] \in {"index"} \cup (IF "message" \in Die THEN {"check"} ELSE {})
                 \/ "again" \in Failing /\ mpc[m] = "done"
              /\ fails < MaxFail
              /\ fails' = fails + 1
              /\ mpc' = [mpc EXCEPT ![m] = "idle"]
              /\ MsgReset(m)
              /\ UNCHANGED <<want, row, loc, chg, job, lease, leaseIs, cuts, rec>>

---------------------------------------------------------------------------------------------
\* `refile` jobs

\* The first thread of job j at or after i, or 3.
NextT(j, i) == IF i <= 1 /\ jq[j][1] # {} THEN 1 ELSE IF i <= 2 /\ jq[j][2] # {} THEN 2 ELSE 3
Done == IF FixRecheck THEN "recheck" ELSE "release"
\* What comes after thread t: the next one, or the end.
NextStep(j, t) == IF NextT(j, t + 1) = 3 THEN Done ELSE "begin"

Ready(j) == /\ jpc[j] = "queued"
            /\ (Timing /\ j <= K) => (/\ cpc[j] = "done"
                                     /\ \A m \in jblock[j] : mpc[m] \notin {"file", "index"})

\* UPDATE channels SET refile_by WHERE it is free, ran out, or (FixHandover) is the token the job
\* was handed: a job that finds it taken waits (30 s) and tries again.
Lease(j) == /\ Ready(j)
            /\ UseLease => \/ lease = 0
                           \/ FixHandover /\ lease = j /\ leaseIs = "handed"
            /\ lease' = IF UseLease THEN j ELSE lease
            /\ leaseIs' = IF UseLease THEN "live" ELSE leaseIs
            /\ jpc' = [jpc EXCEPT ![j] = "rules"]
            /\ UNCHANGED <<want, row, loc, chg, jq, jcls, jpath, jt, jfrom, jleft, jblock, jrec,
                           msg, fails, cuts, rec>>

Rules(j) == /\ jpc[j] = "rules"
            /\ jcls' = [jcls EXCEPT ![j] = want]
            /\ jpc' = [jpc EXCEPT ![j] = "rows"]
            /\ UNCHANGED <<want, row, loc, chg, jq, jpath, jt, jfrom, jleft, jblock, jrec, lease,
                           leaseIs, msg, fails, cuts, rec>>

\* SELECT the channel's threads: each one's path, and (FixRecord) its refile_from. (Kept of the
\* job's threads only: it looks at no other.)
Rows(j) == /\ jpc[j] = "rows"
           /\ jpath' = [jpath EXCEPT ![j] = [t \in Threads |-> IF jq[j][t] = {} THEN NONE ELSE row[t]]]
           /\ jrec' = [jrec EXCEPT ![j] = [t \in Threads |->
                                             IF FixRecord /\ jq[j][t] # {} THEN rec[t] ELSE {}]]
           /\ jt' = [jt EXCEPT ![j] = NextT(j, 1)]
           /\ jpc' = [jpc EXCEPT ![j] = IF NextT(j, 1) = 3 THEN Done ELSE "begin"]
           /\ UNCHANGED <<want, row, loc, chg, jq, jcls, jfrom, jleft, jblock, lease, leaseIs,
                          msg, fails, cuts, rec>>

\* Thread t and the threads after it are left for another job, t with folders `rest`.
LeaveFrom(j, t, rest) == [u \in Threads |-> IF u = t THEN rest
                                            ELSE IF u > t THEN jq[j][u] ELSE jleft[j][u]]

\* The folders job j has thread t's files in: those it was queued with, its row's, refile_from's.
Known(j, t) == jq[j][t] \cup jrec[j][t]
               \cup (IF ReadPath /\ jpath[j][t] # NONE THEN {jpath[j][t]} ELSE {})

\* With FixRecord, a thread with folders to move and a row when it read them: UPDATE threads SET
\* refile_from = refile_from and its new folder, before it moves a file there.
Begin(j) == /\ jpc[j] = "begin"
            /\ LET t == jt[j]
                   from == Known(j, t) \ {jcls[j]}
               IN \/ /\ jfrom' = [jfrom EXCEPT ![j] = from]
                     /\ jpc' = [jpc EXCEPT ![j] = IF from = {} THEN "row" ELSE "move"]
                     /\ rec' = IF FixRecord /\ from # {} /\ jpath[j][t] # NONE
                                 THEN [rec EXCEPT ![t] = @ \cup {jcls[j]}] ELSE rec
                     /\ UNCHANGED <<jleft, cuts>>
                  \/ /\ cuts < MaxCuts                  \* the budget is spent
                     /\ cuts' = cuts + 1
                     /\ jleft' = [jleft EXCEPT ![j] = LeaveFrom(j, t, jq[j][t])]
                     /\ jpc' = [jpc EXCEPT ![j] = Done]
                     /\ UNCHANGED <<jfrom, rec>>
            /\ UNCHANGED <<want, row, loc, chg, jq, jcls, jpath, jt, jblock, jrec, lease,
                           leaseIs, msg, fails>>

\* UPDATE threads SET org, team, kind, path WHERE thread = ?: nothing for a thread with no row.
\* With FixRecord, refile_from loses the folders it moved, and the one it moved them to.
RowUpdate(j) == /\ jpc[j] = "row"
                /\ LET t == jt[j] IN
                     /\ row' = [row EXCEPT ![t] = IF @ = NONE THEN NONE ELSE jcls[j]]
                     /\ rec' = IF FixRecord /\ row[t] # NONE
                                 THEN [rec EXCEPT ![t] = @ \ (Known(j, t) \cup {jcls[j]})]
                                 ELSE rec
                     /\ jpc' = [jpc EXCEPT ![j] = NextStep(j, t)]
                     /\ jt' = [jt EXCEPT ![j] = NextT(j, t + 1)]
                /\ UNCHANGED <<want, loc, chg, jq, jcls, jpath, jfrom, jleft, jblock, jrec, lease,
                               leaseIs, msg, fails, cuts>>

\* `moveFolder` of folder f: every file of the thread there, to the same name below `cls`.
Move(j) == /\ jpc[j] = "move"
           /\ \E f \in jfrom[j] :
              LET t == jt[j]
                  to == jcls[j]
                  rest == jfrom[j] \ {f}
                  next == IF rest # {} THEN "move" ELSE "row"
              IN \/ /\ loc' = [i \in Items |-> IF ItemThread(i) = t /\ f \in loc[i]
                                                  THEN (loc[i] \ {f}) \cup {to} ELSE loc[i]]
                    /\ jfrom' = [jfrom EXCEPT ![j] = rest]
                    /\ jpc' = [jpc EXCEPT ![j] = next]
                    /\ UNCHANGED <<jleft, cuts, jt>>
                 \/ /\ cuts < MaxCuts                  \* the budget runs out half way: copied,
                    /\ \E i \in Items : ItemThread(i) = t /\ f \in loc[i]    \* not deleted yet
                    /\ cuts' = cuts + 1
                    /\ loc' = [i \in Items |-> IF ItemThread(i) = t /\ f \in loc[i]
                                                  THEN loc[i] \cup {to} ELSE loc[i]]
                    /\ jleft' = [jleft EXCEPT ![j] =
                                   LeaveFrom(j, t, jfrom[j] \cup (IF FixLeftTo THEN {to} ELSE {}))]
                    /\ jpc' = [jpc EXCEPT ![j] = Done]
                    /\ UNCHANGED <<jfrom, jt>>
           /\ UNCHANGED <<want, row, chg, jq, jcls, jpath, jblock, jrec, lease, leaseIs, msg,
                          fails, rec>>

\* The channel's row and the rules again: where they file it elsewhere than `cls` now, every
\* thread of the job is left for another, from where this one put it (and what it did not do).
Recheck(j) == /\ jpc[j] = "recheck"
              /\ jleft' = IF want = jcls[j] THEN jleft
                          ELSE [jleft EXCEPT ![j] = [t \in Threads |->
                                 IF jq[j][t] = {} THEN {} ELSE jleft[j][t] \cup {jcls[j]}]]
              /\ jpc' = [jpc EXCEPT ![j] = "release"]
              /\ UNCHANGED <<want, row, loc, chg, jq, jcls, jpath, jt, jfrom, jblock, jrec, lease,
                             leaseIs, msg, fails, cuts, rec>>

Release(j) == /\ jpc[j] = "release"
              /\ lease' = IF lease = j THEN 0 ELSE lease
              /\ leaseIs' = IF lease = j THEN "free" ELSE leaseIs
              /\ jpc' = [jpc EXCEPT ![j] = "left"]
              /\ UNCHANGED <<want, row, loc, chg, jq, jcls, jpath, jt, jfrom, jleft, jblock, jrec,
                             msg, fails, cuts, rec>>

\* A job's work is over: what it read is forgotten.
JobReset(j) == /\ jleft' = [jleft EXCEPT ![j] = NoThreads]
               /\ jblock' = [jblock EXCEPT ![j] = {}]
               /\ jcls' = [jcls EXCEPT ![j] = NONE] /\ jpath' = [jpath EXCEPT ![j] = NoRows]
               /\ jt' = [jt EXCEPT ![j] = 1] /\ jfrom' = [jfrom EXCEPT ![j] = {}]
               /\ jrec' = [jrec EXCEPT ![j] = NoThreads]

\* With the lease handed over (ReleaseFail), the job of what it left is sent even with nothing in
\* it: that job takes the lease, and gives it back.
Left(j) == /\ jpc[j] = "left"
           /\ IF jleft[j] # NoThreads \/ (lease = j /\ leaseIs = "handed")
                THEN /\ jpc' = [jpc EXCEPT ![j] = "queued"]
                     /\ jq' = [jq EXCEPT ![j] = jleft[j]]
                ELSE /\ jpc' = [jpc EXCEPT ![j] = "done"]
                     /\ UNCHANGED jq
           /\ JobReset(j)
           /\ UNCHANGED <<want, row, loc, chg, lease, leaseIs, msg, fails, cuts, rec>>

\* A step failed: thrown, and the lease given back (`refile`): unless D1 turns that statement away
\* too (overloaded, as it did the step), or it was the statement that failed (without FixHandover:
\* with it, that is ReleaseFail). Then, with FixHandover, the job again goes to the queue with the
\* lease (`handOver`), and this one is done; the queue refusing that send is a death ("job" in Die):
\* the lease runs out. Without, it stays until it runs out all the same ("kept"), and every job of
\* the channel waits: 15 minutes. With FixThrown, what it left and the new folder of the thread it
\* was moving went to a job of their own first (here: merged into the job delivered again). The
\* queue delivers the same job again.
JobThrow(j) == /\ jpc[j] \in Running /\ fails < MaxFail /\ "job" \in Failing
               /\ ~(FixHandover /\ jpc[j] = "release")
               /\ fails' = fails + 1
               /\ IF lease # j THEN UNCHANGED <<lease, leaseIs>>
                  ELSE \/ /\ jpc[j] # "release"
                          /\ lease' = 0 /\ leaseIs' = "free"
                       \/ /\ UNCHANGED lease
                          /\ leaseIs' \in
                               IF ~FixHandover THEN {"kept"}
                               ELSE {"handed"} \cup (IF "job" \in Die THEN {"gone"} ELSE {})
               /\ jq' = IF ~FixThrown THEN jq
                         ELSE [jq EXCEPT ![j] = [t \in Threads |-> jq[j][t] \cup jleft[j][t]
                                \cup (IF jpc[j] \in {"move", "row"} /\ t = jt[j]
                                       THEN {jcls[j]} ELSE {})]]
               /\ jpc' = [jpc EXCEPT ![j] = "queued"]
               /\ JobReset(j)
               /\ UNCHANGED <<want, row, loc, chg, msg, cuts, rec>>

\* (FixHandover) Done, but D1 turned the release away: the job of what it left (Left) goes with the
\* lease, even with nothing in it, and takes it at once. The queue refusing that send, or the
\* isolate gone before it, is a death (JobDie, at "release" or "left"): the lease runs out, and
\* the job is delivered again as it was queued.
ReleaseFail(j) == /\ FixHandover /\ jpc[j] = "release" /\ lease = j
                  /\ fails < MaxFail /\ "job" \in Failing
                  /\ fails' = fails + 1
                  /\ leaseIs' = "handed"
                  /\ jpc' = [jpc EXCEPT ![j] = "left"]
                  /\ UNCHANGED <<want, row, loc, chg, jq, jcls, jpath, jt, jfrom, jleft, jblock,
                                 jrec, lease, msg, cuts, rec>>

\* The isolate gone: the lease stays until it runs out, and the queue delivers the job again as it
\* was queued. Without "job" in Die, only where it is not moving a thread and holds nothing it left
\* (the rest was left out before). With it, also while it moves a folder, some of the files of
\* that folder moved (`moveFolder` puts each, then deletes it: one put but not deleted yet is in
\* both folders, which never hides a file, and is left out), or with what it left not queued yet:
\* that send refused, or the isolate gone before it (Left).
JobDie(j) == /\ fails < MaxFail /\ "job" \in Failing
             /\ \/ /\ jpc[j] \in Running \ {"move", "row"} /\ jleft[j] = NoThreads
                   /\ UNCHANGED loc
                \/ /\ "job" \in Die
                   /\ jpc[j] \in Running \cup {"left"}
                   /\ UNCHANGED loc
                \/ /\ "job" \in Die /\ jpc[j] = "move"
                   /\ \E f \in jfrom[j], moved \in SUBSET {i \in Items : ItemThread(i) = jt[j]} :
                        loc' = [i \in Items |-> IF i \in moved /\ f \in loc[i]
                                                  THEN (loc[i] \ {f}) \cup {jcls[j]} ELSE loc[i]]
             /\ fails' = fails + 1
             /\ leaseIs' = IF lease = j THEN "gone" ELSE leaseIs
             /\ jpc' = [jpc EXCEPT ![j] = "queued"]
             /\ JobReset(j)
             /\ UNCHANGED <<want, row, chg, jq, lease, msg, cuts, rec>>

\* The lease ran out (15 minutes). With Timing, only that of a job that no longer runs.
Expire == /\ lease # 0
          /\ Timing => leaseIs # "live"
          /\ lease' = 0 /\ leaseIs' = "free"
          /\ UNCHANGED <<want, row, loc, chg, job, msg, fails, cuts, rec>>

Next == \/ \E k \in 1..K : Plan(k) \/ Write(k) \/ Read(k) \/ Send(k) \/ ChangeFail(k)
        \/ \E m \in Msgs : \/ Classify(m) \/ File(m) \/ Index(m) \/ Check(m)
                           \/ CheckFail(m) \/ MsgFail(m)
        \/ \E j \in Jobs : \/ Lease(j) \/ Rules(j) \/ Rows(j) \/ Begin(j) \/ RowUpdate(j)
                           \/ Move(j) \/ Recheck(j) \/ Release(j) \/ Left(j) \/ JobThrow(j)
                           \/ ReleaseFail(j) \/ JobDie(j)
        \/ Expire

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------------------------

TypeOK == /\ want \in Folders
          /\ row \in [Threads -> Folders \cup {NONE}]
          /\ loc \in [Items -> SUBSET Folders]
          /\ rec \in [Threads -> SUBSET Folders]
          /\ lease \in {0} \cup Jobs /\ fails \in 0..MaxFail /\ cuts \in 0..MaxCuts
          /\ leaseIs \in LeaseIs /\ (lease = 0) = (leaseIs = "free")
          /\ jpc \in [Jobs -> {"none", "queued", "left", "done"} \cup Running]
          /\ mpc \in [Msgs -> {"idle", "file", "index", "check", "done"}]

Quiet == /\ \A k \in 1..K : cpc[k] = "done"
         /\ \A m \in Msgs : mpc[m] = "done"
         /\ \A j \in Jobs : jpc[j] \in {"none", "done"}

OneMover == Cardinality({j \in Jobs : jpc[j] \in Running}) <= 1

Filed == Quiet => \A t \in Threads : row[t] # NONE => row[t] = want

Readable == Quiet => \A i \in Items : loc[i] # {} => row[ItemThread(i)] \in loc[i]

\* Nothing is left on record: else every message of the thread queues a job again, for good.
Cleared == Quiet => rec = NoThreads

\* The channel's other jobs wait for its lease only while the job that holds it runs, or has handed
\* it to the job after it (which is queued, and takes it at once), or is gone (its isolate, or a
\* send the queue refused: the lease runs out). Never 15 minutes for a job that threw.
Unblocked == lease # 0 => CASE leaseIs = "live" -> jpc[lease] \in Running
                            [] leaseIs = "handed" -> jpc[lease] \in {"left", "queued"}
                            [] leaseIs = "gone" -> TRUE
                            [] OTHER -> FALSE
====
