---- MODULE ReadFlush ----
(* The read watermark and the room's read flush: a read from the inbox to the room, D1 and back.
   A person's read goes to the room's storage, then to D1, then is announced to the other
   pages: `TeamRoom.read` and `TeamRoom.alarm` in src/room.js (the `read:*` keys, the alarm, the
   conditional delete), `advanceWatermark` in src/threads.js, which every other writer of a
   watermark uses too (`recordAppPost` in src/postapp.js, `indexMessage`, reactions, another
   room's flush). docs/STATE-MACHINES.md, "Read watermark" and "Room read flush";
   docs/models/README.md runs it.

   One person, threads `Keys`, read positions `Ats` (0 is "nothing": no key, no watermark).
   The room is a Durable Object: one event at a time between `await`s, and a storage call
   (get, put, delete, list, getAlarm, setAlarm) lets no other event in (the input gate), so the
   storage calls that follow one another with no other await are one action. What lets other
   events in is D1 (`recipients` asks it when a scoped socket is connected, `advanceWatermark`
   writes it). Only one `alarm()` runs at a time, and while it runs `getAlarm()` is null unless
   someone called `setAlarm` since it started (Cloudflare's Alarms API).

   A read, `TeamRoom.read` (from `webSocketMessage` or `/read`; the page's `sendRead`):
     Put        storage.get(key), then storage.put(key) if newer than what is pending
     SetAlarm   storage.getAlarm(), then setAlarm(now + FLUSH_MS) if none
     Bcast      broadcast({ type: 'read' }): `recipients` reads D1 for a scoped socket
     BcastFail  D1 overloaded there, or the request died on its way: read() throws
   FixOrder: SetAlarm comes before Bcast, as in the code (else after it, as it was).

   The flush, `TeamRoom.alarm`, as in the code (FixAnnounce):
     AlarmStart  the alarm fires: storage.list('read:')                      (alarmSet is null now)
     Write(k)    advanceWatermark(k): the conditional upsert of `watermarks`, for each key listed,
                 in the order listed
     WriteFail   D1 overloaded (nothing written), or timed out after writing: alarm() throws
     Drop(k)     a key of `Poison` (its person deleted: the FOREIGN KEY of `watermarks.person`)
                 fails for good (`lasting`): logged, nothing written, deleted with the others
                 (FixPoison; else Stuck(k): alarm() throws, on every run)
     Wrote       the writes are done
     Announce    flushed(): `{ type: 'reads' }` to the sockets, with the bookmark of the D1
                 session that wrote (FixBookmark, as in the code; else none, as it was)
     AnnounceFail  `recipients` failed in flushed(): alarm() throws, nothing is announced
     Settle      storage.get(key) of each key listed, deleted unless it holds another `at`
                 (FixDelete); then, if one was kept and getAlarm() is null, setAlarm
   As it was (~FixAnnounce), each Write(k) was followed by its key's delete (Check), the loop by
   the setAlarm (End), and the announcement came last.
   A throw is retried by the runtime (alarmSet again). Its last retry's throw is not: with
   FixRetry, alarm() then catches it and sets an alarm of its own (RETRY_MS later); without, no
   alarm is set but what a read set during the run. MaxFail counts failures in all: a failure
   in the model stands for each of the retries, or for the last.

   Elsewhere:
     Post        another writer's advanceWatermark (a post, a reaction, recordAppPost, another
                 room's flush of the same read)
     Replicate   a read replica of D1 catches up with the primary (when Replicas)
     Reload      a page heard `reads` and reloads (reloadSoon, heardRead in ui/inbox.js): it reads
                 a copy at least as new as the bookmark, else whatever copy is nearest

   Timing: none is modelled; every order is allowed. What breaks the promises without the fixes
   needs none: an overloaded D1 (a few seconds at a time) and a replica that is behind the
   primary by more than the page's half-second reload. A request is assumed to die only at its
   D1 awaits, not between two storage calls with nothing between them.

   Left out: a read the page sent that never reached `read()` (`webSocketMessage` asks D1 first
   for a scoped reader: the page holds it 30 s, then sends it again on the next open); which
   sockets hear of a thread (`recipients`): the model's pages hear of every thread, so
   WrittenAnnounced reads "to the sockets that hear of its thread"; a room with none announces
   nothing, and needs not. A D1 that fails for good: the flush is then tried every RETRY_MS.
   A key that becomes poison later (its person deleted during the run) is one of `Poison` from
   the start: what matters is that its writes fail. `lasting` drops only SQLite's constraint
   failures, which asking again never changes: every other error is a WriteFail of the model,
   retried. A lasting error it does not know is a Stuck of the model, as it was: logged on every
   run until it is added to the list.

   Found (the broken configurations are the code as it was):
     ReadFlushBroken          a read is kept, its broadcast throws (D1 overloaded, a scoped socket
                              connected) before setAlarm, no alarm is set: nothing writes it
     ReadFlushBrokenBookmark  `reads` carried no bookmark: with read replication on, the page's
                              reload read a copy without the write, the thread still unread
     ReadFlushBrokenAnnounce  a read is written and its key deleted, then `recipients` throws in
                              flushed() (D1 overloaded, a scoped socket connected), or the next
                              key's write does: the retry lists nothing of it, and the read is
                              in D1 but never announced; the other pages do not reload
     ReadFlushBrokenRetry     the last retry's write throws: no alarm, the read kept unwritten
                              until the room's next read
     ReadFlushBrokenPoison    a read whose person was deleted is listed first: its write throws
                              on every run, and the room's other reads are never written
   And what removing a guard of the code breaks:
     ReadFlushBrokenDelete    the flush deletes a key that a newer read put during its write
     ReadFlushBrokenMax       advanceWatermark without `WHERE excluded.read_at > read_at`
   ReadFlushNoReplicas: without read replication, the bookmark is not needed.

   Promises:
     WatermarkNeverBack  no write moves a watermark back
     ReadKept            once nothing is running or set to run, every read the room took is in D1
     WrittenAnnounced    and every read a flush wrote to D1 is announced as `reads` (or a newer
                         one of its thread is)
     ReadWritten         every read the room took of a key not in Poison gets to D1 (liveness,
                         under fairness of the steps that are not failures)
     AnnouncedInD1       what `reads` announces is in D1 (the primary) when it is announced
     ReloadSeesIt        and a page that reloads on it reads it there (any copy it reads)

   Code (compared with this model; `npm run models -- --stamp ReadFlush` after comparing again):
     src/room.js TeamRoom.read ee09ea39
     src/room.js TeamRoom.alarm 4ea0913b
     src/room.js lasting a5b43662
     src/room.js TeamRoom.flushed d0edefd7
     src/room.js TeamRoom.webSocketMessage 6e1a8672
     src/threads.js advanceWatermark eb33e0f8
     src/postapp.js recordAppPost febc92aa
     ui/inbox.js sendRead 2e0c6c5d
     ui/inbox.js heardRead 246fbee0
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Keys,        \* threads
          MaxAt,       \* read positions 1..MaxAt
          NR,          \* reads sent to the room
          MaxFail,     \* D1 failures, in all
          Replicas,    \* D1 read replication is on
          FixOrder,    \* read() sets the alarm before it broadcasts
          FixDelete,   \* the flush deletes a key only if it still holds what it wrote
          FixMax,      \* advanceWatermark writes only a newer read_at
          FixBookmark, \* `reads` carries the bookmark of the session that wrote
          FixAnnounce, \* the flush deletes its keys after it announced them, not before
          FixRetry,    \* the alarm's last retry sets an alarm of its own (else it gives up)
          Poison,      \* keys whose write can never succeed (their person was deleted)
          FixPoison    \* the flush drops a key whose write fails for good (else it throws)

Ats == 1..MaxAt
Reads == 1..NR
Max(a, b) == IF a > b THEN a ELSE b
Written(old, new) == IF FixMax THEN Max(old, new) ELSE new
None == [k \in Keys |-> 0]
First == CHOOSE k \in Keys : TRUE
\* storage.list returns its keys in order, and the loop writes them so.
Least(S) == CHOOSE k \in S : \A j \in S : k <= j

VARIABLES store,    \* read:<key> in the room's storage (0: none)
          alarmSet, \* getAlarm() is not null
          apc,      \* where alarm() is
          listed,   \* what its list() returned
          todo,     \* the keys of it not done yet
          cur,      \* the key it is at
          newer,    \* a newer read was kept
          written,  \* <<key, at, bookmark>> written by this run of alarm()
          wm,       \* watermarks.read_at at the primary
          rep,      \* at the replica the pages read
          rpc,      \* where each read() is
          got,      \* the newest read of each key the room took
          ann,      \* `reads` announced, not reloaded yet
          stale,    \* a page reloaded on `reads` and read the thread unread
          wrote,    \* the newest read of each key a flush wrote to D1 (also one that threw)
          told,     \* the newest read of each key announced as `reads`
          fails
vars == <<store, alarmSet, apc, listed, todo, cur, newer, written, wm, rep, rpc, got, ann,
          stale, wrote, told, fails>>
heard == <<ann, stale, told>>
alarm == <<listed, todo, cur, newer, written>>

Init == /\ store = None /\ alarmSet = FALSE /\ apc = "idle"
        /\ listed = None /\ todo = {} /\ cur = First
        /\ newer = FALSE /\ written = {}
        /\ wm = None /\ rep = None
        /\ rpc = [r \in Reads |-> "none"] /\ got = None
        /\ ann = {} /\ stale = FALSE /\ wrote = None /\ told = None /\ fails = 0

\* ---- TeamRoom.read

Put(r) == /\ rpc[r] = "none"
          /\ \E k \in Keys, a \in Ats :
               /\ store' = IF a > store[k] THEN [store EXCEPT ![k] = a] ELSE store
               /\ got' = [got EXCEPT ![k] = Max(got[k], a)]
          /\ rpc' = [rpc EXCEPT ![r] = IF FixOrder THEN "alarm" ELSE "bcast"]
          /\ UNCHANGED <<alarmSet, apc, alarm, wm, rep, heard, wrote, fails>>

SetAlarm(r) == /\ rpc[r] = "alarm"
               /\ alarmSet' = TRUE
               /\ rpc' = [rpc EXCEPT ![r] = IF FixOrder THEN "bcast" ELSE "done"]
               /\ UNCHANGED <<store, apc, alarm, wm, rep, got, heard, wrote, fails>>

Bcast(r) == /\ rpc[r] = "bcast"
            /\ rpc' = [rpc EXCEPT ![r] = IF FixOrder THEN "done" ELSE "alarm"]
            /\ UNCHANGED <<store, alarmSet, apc, alarm, wm, rep, got, heard, wrote, fails>>

BcastFail(r) == /\ rpc[r] = "bcast" /\ fails < MaxFail
                /\ fails' = fails + 1
                /\ rpc' = [rpc EXCEPT ![r] = "done"]
                /\ UNCHANGED <<store, alarmSet, apc, alarm, wm, rep, got, heard, wrote>>

\* ---- TeamRoom.alarm

\* alarm() threw: the runtime runs it again, unless that was its last retry: then, with
\* FixRetry, alarm() set one of its own (`retryCount`, RETRIES), else none is set but what a
\* read set during the run. (Its locals are cleared, in all the steps that end it, so that runs
\* that end alike are one state.)
Thrown == /\ apc' = "idle"
          /\ alarmSet' \in IF FixRetry THEN {TRUE} ELSE {TRUE, alarmSet}
          /\ listed' = None /\ todo' = {} /\ cur' = First /\ written' = {} /\ newer' = FALSE
Throw == Thrown /\ fails' = fails + 1

AlarmStart == /\ apc = "idle" /\ alarmSet
              /\ alarmSet' = FALSE
              /\ listed' = store
              /\ todo' = {k \in Keys : store[k] # 0}
              /\ newer' = FALSE /\ written' = {}
              /\ apc' = "loop"
              /\ UNCHANGED <<store, cur, wm, rep, rpc, got, heard, wrote, fails>>

\* advanceWatermark(k). With FixAnnounce the loop only writes; else each write is followed by
\* its key's Check.
Write(k) == /\ apc = "loop" /\ todo # {} /\ k = Least(todo) /\ k \notin Poison
            /\ wm' = [wm EXCEPT ![k] = Written(wm[k], listed[k])]
            /\ wrote' = [wrote EXCEPT ![k] = Max(wrote[k], listed[k])]
            /\ written' = written \cup {<<k, listed[k], IF FixBookmark THEN wm'[k] ELSE 0>>}
            /\ IF FixAnnounce
                 THEN /\ todo' = todo \ {k} /\ UNCHANGED <<cur, apc>>
                 ELSE /\ cur' = k /\ apc' = "check" /\ UNCHANGED todo
            /\ UNCHANGED <<store, alarmSet, listed, newer, rep, rpc, got, heard, fails>>

WriteFail(k) == /\ apc = "loop" /\ todo # {} /\ k = Least(todo) /\ fails < MaxFail
                /\ \E took \in IF k \in Poison THEN {FALSE} ELSE BOOLEAN :
                     /\ wm' = IF took THEN [wm EXCEPT ![k] = Written(wm[k], listed[k])] ELSE wm
                     /\ wrote' = IF took THEN [wrote EXCEPT ![k] = Max(wrote[k], listed[k])]
                                         ELSE wrote
                /\ Throw
                /\ UNCHANGED <<store, rep, rpc, got, heard>>

\* A poison key's write fails for good (a FOREIGN KEY constraint: not D1 being overloaded).
\* FixPoison: logged, and its key left to the delete as if written; nothing written, nothing
\* announced. Else alarm() throws, on every run, and the keys after it are never written.
Drop(k) == /\ FixPoison /\ apc = "loop" /\ todo # {} /\ k = Least(todo) /\ k \in Poison
           /\ IF FixAnnounce
                THEN /\ todo' = todo \ {k} /\ UNCHANGED <<cur, apc>>
                ELSE /\ cur' = k /\ apc' = "check" /\ UNCHANGED todo
           /\ UNCHANGED <<store, alarmSet, listed, newer, written, wm, rep, rpc, got, heard,
                          wrote, fails>>

Stuck(k) == /\ ~FixPoison /\ apc = "loop" /\ todo # {} /\ k = Least(todo) /\ k \in Poison
            /\ Thrown
            /\ UNCHANGED <<store, wm, rep, rpc, got, heard, wrote, fails>>

\* Whether the key `k` holds a newer read than the one listed: kept then (FixDelete).
Newer(k) == FixDelete /\ store[k] # 0 /\ store[k] # listed[k]

\* ~FixAnnounce: storage.get(key), and its delete, after each write.
Check == /\ apc = "check"
         /\ IF Newer(cur)
              THEN /\ newer' = TRUE /\ UNCHANGED store
              ELSE /\ store' = [store EXCEPT ![cur] = 0] /\ UNCHANGED newer
         /\ todo' = todo \ {cur} /\ cur' = First
         /\ apc' = "loop"
         /\ UNCHANGED <<alarmSet, listed, written, wm, rep, rpc, got, heard, wrote, fails>>

\* ~FixAnnounce: the loop is done, a newer read gets its alarm, then the announcement.
End == /\ ~FixAnnounce /\ apc = "loop" /\ todo = {}
       /\ alarmSet' = (alarmSet \/ newer)
       /\ apc' = IF written = {} THEN "idle" ELSE "announce"
       /\ listed' = None /\ newer' = FALSE
       /\ UNCHANGED <<store, todo, cur, written, wm, rep, rpc, got, heard, wrote, fails>>

\* FixAnnounce: the loop is done, the announcement comes next (if anything was written).
Wrote == /\ FixAnnounce /\ apc = "loop" /\ todo = {}
         /\ apc' = IF written = {} THEN "settle" ELSE "announce"
         /\ UNCHANGED <<store, alarmSet, alarm, wm, rep, rpc, got, heard, wrote, fails>>

SetMax(S) == CHOOSE m \in S : \A x \in S : x <= m

Announce == /\ apc = "announce"
            /\ ann' = ann \cup written
            /\ told' = [k \in Keys |-> SetMax({told[k]} \cup {e[2] : e \in {x \in written : x[1] = k}})]
            /\ written' = {} /\ apc' = IF FixAnnounce THEN "settle" ELSE "idle"
            /\ UNCHANGED <<store, alarmSet, listed, todo, cur, newer, wm, rep, rpc, got, stale,
                           wrote, fails>>

AnnounceFail == /\ apc = "announce" /\ fails < MaxFail
                /\ Throw
                /\ UNCHANGED <<store, wm, rep, rpc, got, heard, wrote>>

\* FixAnnounce: storage.get and delete of every key listed, then setAlarm if one was newer:
\* storage calls only, one after another, so one step.
Settle == /\ apc = "settle"
          /\ store' = [k \in Keys |-> IF listed[k] # 0 /\ ~Newer(k) THEN 0 ELSE store[k]]
          /\ alarmSet' = (alarmSet \/ \E k \in Keys : listed[k] # 0 /\ Newer(k))
          /\ apc' = "idle" /\ listed' = None
          /\ UNCHANGED <<todo, cur, newer, written, wm, rep, rpc, got, heard, wrote, fails>>

\* ---- elsewhere

Post == /\ \E k \in Keys, a \in Ats : wm' = [wm EXCEPT ![k] = Written(wm[k], a)]
        /\ UNCHANGED <<store, alarmSet, apc, alarm, rep, rpc, got, heard, wrote, fails>>

Replicate == /\ Replicas /\ rep # wm
             /\ rep' = wm
             /\ UNCHANGED <<store, alarmSet, apc, alarm, wm, rpc, got, heard, wrote, fails>>

\* The copy a page reads: the replica, but at least as new as the bookmark it was given.
Copy(k, b) == IF Replicas THEN Max(rep[k], b) ELSE wm[k]

Reload == /\ \E e \in ann :
               /\ stale' = (stale \/ Copy(e[1], e[3]) < e[2])
               /\ ann' = ann \ {e}
          /\ UNCHANGED <<store, alarmSet, apc, alarm, wm, rep, rpc, got, told, wrote, fails>>

Next == \/ \E r \in Reads : Put(r) \/ SetAlarm(r) \/ Bcast(r) \/ BcastFail(r)
        \/ AlarmStart \/ Check \/ End \/ Wrote \/ Announce \/ AnnounceFail \/ Settle
        \/ \E k \in Keys : Write(k) \/ WriteFail(k) \/ Drop(k) \/ Stuck(k)
        \/ Post \/ Replicate \/ Reload

\* The room runs what it was given to run: the steps of read() and of alarm() that are not
\* failures, and the runtime fires a set alarm. (Failures are bounded by MaxFail; a poison key's
\* throw is not, it is the code's.)
Fairness == /\ \A r \in Reads : WF_vars(SetAlarm(r)) /\ WF_vars(Bcast(r))
            /\ WF_vars(AlarmStart) /\ WF_vars(Check) /\ WF_vars(End) /\ WF_vars(Wrote)
            /\ WF_vars(Announce) /\ WF_vars(Settle)
            /\ \A k \in Keys : WF_vars(Write(k)) /\ WF_vars(Drop(k)) /\ WF_vars(Stuck(k))

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK == /\ store \in [Keys -> 0..MaxAt] /\ wm \in [Keys -> 0..MaxAt]
          /\ rep \in [Keys -> 0..MaxAt] /\ got \in [Keys -> 0..MaxAt]
          /\ apc \in {"idle", "loop", "check", "announce", "settle"}
          /\ rpc \in [Reads -> {"none", "alarm", "bcast", "done"}]
          /\ written \subseteq Keys \X Ats \X (0..MaxAt)
          /\ ann \subseteq Keys \X Ats \X (0..MaxAt)
          /\ wrote \in [Keys -> 0..MaxAt] /\ told \in [Keys -> 0..MaxAt]
          /\ fails \in 0..MaxFail

Quiet == apc = "idle" /\ ~alarmSet /\ \A r \in Reads : rpc[r] \in {"none", "done"}

ReadKept == Quiet => \A k \in Keys \ Poison : wm[k] >= got[k]

\* Every read the room took of a key that can be written gets to D1, whatever key cannot.
ReadWritten == \A k \in Keys \ Poison, a \in Ats : [](got[k] >= a => <>(wm[k] >= a))

\* Every read a flush wrote is announced, once nothing is running or set to run: the sockets that
\* hear of its thread reload on it (the model's pages hear of every thread).
WrittenAnnounced == Quiet => \A k \in Keys : told[k] >= wrote[k]

AnnouncedInD1 == \A e \in ann : wm[e[1]] >= e[2]

ReloadSeesIt == ~stale

WatermarkNeverBack == [][\A k \in Keys : wm'[k] >= wm[k]]_wm
====
