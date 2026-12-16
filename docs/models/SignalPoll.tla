---- MODULE SignalPoll ----
(* A signal source's poll: `pollSignals`, `leaseSource` and `pollSource` in src/signals.js, with
   `pollChannel`, which reads a channel's messages after the source's cursor. docs/STATE-MACHINES.md,
   "Signal source"; docs/models.

   Messages arrive in the channel one after another (Arrive: 1, 2, …, N). A poll, r (two may run
   at once: two cron runs, two isolates), is these steps, each one D1 statement, one batch or one
   call:
     Start    `leaseSource`: UPDATE sources SET lease WHERE leased_until < now; nothing where
              another holds it, or the source is off or retired. A pause or retirement before
              the claim just skips this poll.                                    [Lease = TRUE]
     Read     `pollChannel`: the cursor as the run read the source's row, and the messages
              after it, up to the newest (a feed's poll the same: what it says now, or said at
              the run's first read of it, status.adobe.com's one document). The code reads
              them in pages, each after the last (CHANNEL_PAGES of CHANNEL_BATCH, fewer where the
              run's RUN_PAGES are spent, one at least): messages come
              in order, so the pages are a prefix of them, which this read stands for, and the
              cursor is the last of the prefix
     Fetch    a feed answers or fails (`pollFeed`; Fails). Identical feeds may reuse one answer
              in this run. Items and validators are still written under each source's lease.
              A channel's read fails where the
              channel became individual since it was declared, and answers otherwise
     Items    `writeItems`: INSERT … ON CONFLICT DO UPDATE of what it read, by ref
     Cursor   the UPDATE of the cursor (and validators, polled_at), WHERE lease = the run's
              [Guard]; after a failure only `failed_at` and `error`, no cursor [~StoreFail].
              With Order = "cursor", the cursor written before the items, as a first draft did
   A run may die between two steps (Die: the isolate goes, D1 throws), MaxDie times; its lease
   stays until it lapses (Expire).

   Timing: a poll takes seconds (a 10 s fetch timeout), its lease LEASE_MS (five minutes): it
   lapses only once its run is dead (Timing).

   Left out: what an item says (an update of a ref writes it again, which is the same set), the
   prune (items older than KEEP_DAYS; messages here are all recent), where a channel with no
   cursor starts (a week before the poll's `now`, which every message here is after), and a
   message whose time is older than the cursor when it arrives (a backfill), which the cursor
   passes: a limit of reading by time that the docs name.

   Promises:
     NoSkip           every message the cursor has passed is an item.
     CursorMonotone   the cursor never moves back, which would read messages again for nothing.

   Code (compared with this model; `npm run models -- --stamp SignalPoll` after comparing):
     src/signals.js leaseSource 876a2139
     src/signals.js pollChannel 41f7c1e2
     src/signals.js pollSource 80e1308f
     src/signals.js pollSignals f3d2762a
*)
EXTENDS Naturals

CONSTANTS Runs,       \* polls, at once or one after another
          N,          \* messages that arrive
          MaxRuns,    \* polls that start, in all
          MaxDie,     \* polls that die half way, in all
          Lease,      \* a poll takes the source's lease first
          Guard,      \* the cursor is written as the lease's holder only
          Fails,      \* a fetch may fail
          StoreFail,  \* a failed poll writes its cursor too
          Order,      \* "items" (items, then the cursor) or "cursor" (the cursor first)
          Timing      \* a lease lapses only under a dead poll

Busy == {"read", "fetch", "items", "cursor"}

VARIABLES posted, cursor, items, holder, pc, snap, upto, ok, started, dies, regressed
vars == <<posted, cursor, items, holder, pc, snap, upto, ok, started, dies, regressed>>

Init == /\ posted = 0 /\ cursor = 0 /\ items = {}
        /\ holder = "none"
        /\ pc = [r \in Runs |-> "idle"]
        /\ snap = [r \in Runs |-> 0] /\ upto = [r \in Runs |-> 0]
        /\ ok = [r \in Runs |-> TRUE]
        /\ started = 0 /\ dies = 0 /\ regressed = FALSE

Arrive == /\ posted < N /\ posted' = posted + 1
          /\ UNCHANGED <<cursor, items, holder, pc, snap, upto, ok, started, dies, regressed>>

Start(r) == /\ pc[r] = "idle" /\ started < MaxRuns
            /\ IF Lease THEN holder = "none" /\ holder' = r ELSE UNCHANGED holder
            /\ started' = started + 1 /\ pc' = [pc EXCEPT ![r] = "read"]
            /\ UNCHANGED <<posted, cursor, items, snap, upto, ok, dies, regressed>>

Read(r) == /\ pc[r] = "read"
           /\ snap' = [snap EXCEPT ![r] = cursor] /\ upto' = [upto EXCEPT ![r] = posted]
           /\ pc' = [pc EXCEPT ![r] = "fetch"]
           /\ UNCHANGED <<posted, cursor, items, holder, ok, started, dies, regressed>>

Fetch(r) == /\ pc[r] = "fetch"
            /\ \E a \in (IF Fails THEN {TRUE, FALSE} ELSE {TRUE}) : ok' = [ok EXCEPT ![r] = a]
            /\ pc' = [pc EXCEPT ![r] = IF Order = "items" THEN "items" ELSE "cursor"]
            /\ UNCHANGED <<posted, cursor, items, holder, snap, upto, started, dies, regressed>>

Items(r) == /\ pc[r] = "items"
            /\ items' = IF ok[r] THEN items \cup (snap[r] + 1)..upto[r] ELSE items
            /\ pc' = [pc EXCEPT ![r] = IF Order = "items" THEN "cursor" ELSE "idle"]
            /\ holder' = IF Order = "items" \/ holder # r THEN holder ELSE "none"
            /\ UNCHANGED <<posted, cursor, snap, upto, ok, started, dies, regressed>>

\* The cursor's UPDATE, which gives the lease back: WHERE lease = the run's (Guard).
Cursor(r) == /\ pc[r] = "cursor"
             /\ LET mine == ~Guard \/ holder = r
                    write == mine /\ (ok[r] \/ StoreFail)
                IN /\ cursor' = IF write THEN upto[r] ELSE cursor
                   /\ regressed' = (regressed \/ (write /\ upto[r] < cursor))
             /\ pc' = [pc EXCEPT ![r] = IF Order = "items" THEN "idle" ELSE "items"]
             /\ holder' = IF Order = "items" /\ holder = r THEN "none" ELSE holder
             /\ UNCHANGED <<posted, items, snap, upto, ok, started, dies>>

Die(r) == /\ pc[r] \in Busy /\ dies < MaxDie
          /\ pc' = [pc EXCEPT ![r] = "dead"] /\ dies' = dies + 1
          /\ UNCHANGED <<posted, cursor, items, holder, snap, upto, ok, started, regressed>>

Expire == /\ holder # "none" /\ (~Timing \/ pc[holder] = "dead")
          /\ holder' = "none"
          /\ UNCHANGED <<posted, cursor, items, pc, snap, upto, ok, started, dies, regressed>>

Next == \/ Arrive \/ Expire
        \/ \E r \in Runs : Start(r) \/ Read(r) \/ Fetch(r) \/ Items(r) \/ Cursor(r) \/ Die(r)

Spec == Init /\ [][Next]_vars

TypeOK == /\ cursor \in 0..N /\ posted \in 0..N /\ items \subseteq 1..N
          /\ holder \in Runs \cup {"none"}

NoSkip == \A m \in 1..cursor : m \in items
CursorMonotone == ~regressed
====
