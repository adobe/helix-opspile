---- MODULE ChannelMembers ----
(* Whether a person is a member of a Teams team's channel, as `channel_members` has it: the last
   listing of the team's members, and the team's notices of who was added or left laid over it.
   src/membernotices.js and src/suggest.js `refreshMembers`, `listNoticedTeam`;
   docs/STATE-MACHINES.md, "Channel member list"; docs/models/README.md runs it. One person, one standard channel of the team, at
   first never listed: a private or shared channel's members are its own, so no notice of one is
   taken, and none is laid over its listing (`membership`, migration 0129).

   Teams posts a notice in the team as someone is added or removed (Event); a change may also come
   with none (SilentEvent). Graph lists a change up to Lag after it, and a notice's queue job is
   delivered at any time after it was posted, in any order, and again (Deliver, Redeliver). Each
   step below is one D1 batch, or one call:
     Deliver    takeMemberNotice: recordMemberNotice upserts the person's notice into
                `member_notices` if it is newer than the one there (FixNewer), then writes the
                latest notice into the channel's rows if the channel was listed and the notice is
                no older than Grace before the listing (`members_from`; FixAge); a notice that
                someone was added then sends a `{ members }` job (FixList)
     JobSkip    listNoticedTeam finds the team listed: `members_from` is set (FixRead: else it
                reads `members_at`, which a failed listing and a claim move too)
     JobList    listNoticedTeam finds it never listed, and lists it: ListStart, as below
     ListStart  refreshMembers begins at `now` (s)
     ListFail   Graph failed: `members_at` and `members_error` move, `members_from` does not
                (FixFrom: else it is the listing's time, as `members_at` was). A job's listing
                refused (403, a team gone) is given up; one throttled or failing for a moment
                throws, and the queue delivers the job again (FixRetry), within MaxRedeliver, or
                gives it up
     ListWrite  Graph's list, then one batch: the listed rows, the team's latest notices no older
                than Grace before s laid over them (overlayNotices; FixOverlay, FixAge), and
                `members_from` = s. Graph's list is the team as it was at any time from Lag
                before s until now (Graph, Was): what a call at any moment between the two could
                have answered. Only the batch reads it, so the call is no step of its own: as one,
                it added nothing but states of a listing that had called and not yet written
                (711,247 states at these bounds, 205,096 without them: the same ones, once what a
                listing saw is left out)
   Two listings may run at once: the cron's, a post's (`learnMembers`, the only one that claims),
   an agent's (src/agent/members.js) and the jobs'. A claim moves `members_at` only; what a job
   would read if it read that (Tried) is any listing written or failed. Whose a listing is does not
   matter here but for the jobs: the cron lists only the admin team's channels, and a mention or an
   agent may never list one, so none of theirs needs to run. The one channel stands for the team's
   standard channels (a job reads whether any of them was listed), and every notice here is one
   that asks for a listing if it says someone was added: posted within the last day, and not
   imported (`asksListing`). Which listing is which does not matter either: Listings is a symmetry
   set (Perms), which halves the states again.

   Timing assumed: Graph lists a change no later than Grace after it (Lag <= Grace), and may list
   none of a tick's changes until the next (Lag >= 1: a call and a change in one tick come in
   either order).
   Bounds (ChannelMembers.cfg): five ticks, two changes, two listings, one redelivery (of a
   notice or a job); six ticks or three changes hold too (`npx everystate -workers auto`, by
   hand).

   Promises: once every notice is delivered and no listing is running, a channel that was listed
   has the person as they are, if every change came with a notice (Noticed); and whatever came
   with none, once a listing began more than Grace after the last change (Converges). Once a notice
   that someone was added was delivered and every job has run, the channel was listed, unless
   Graph refused a job's listing or the queue gave it up (Listed).

   Code (compared with this model; `npm run models -- --stamp ChannelMembers` after comparing again):
     src/membernotices.js recordMemberNotice afbdf234
     src/membernotices.js takeMemberNotice 39b73df5
     src/membernotices.js asksListing 60c3900f
     src/membernotices.js overlayNotices d1799f15
     src/suggest.js refreshMembers f5e523cb
     src/suggest.js listNoticedTeam 3ec27ae0
*)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS MaxT,         \* the clock's last tick
          Grace,        \* NOTICE_GRACE_MS, in ticks
          Lag,          \* how far behind Graph's list may be, in ticks
          MaxEvents,    \* changes of membership, in all
          Silent,       \* whether a change may come without a notice
          MaxRedeliver, \* notices delivered again, in all
          Listings,     \* listings that may run, at once or one after the other (model values)
          FixOverlay,   \* a listing lays the recent notices over what Graph listed
          FixNewer,     \* a notice replaces only an older one
          FixAge,       \* only notices no older than Grace before the listing count
          FixFrom,      \* a failed listing does not move `members_from`
          FixList,      \* a notice that someone was added sends a listing job
          FixRead,      \* the job reads `members_from`, not `members_at`
          FixRetry      \* a job's listing that failed for a moment is delivered again

ASSUME Lag \in 1..Grace

Ticks == 0..MaxT
None == [at |-> -1, v |-> FALSE]
Notices == [at : Ticks, v : BOOLEAN]

VARIABLES clock, truth, hist, inbox, sent, stored, rows, from, lastChange, silent, events,
          redelivered, pc, s,
          jobs,   \* `{ members }` jobs in the queue
          byJob,  \* which listings are a job's
          gaveUp  \* a job's listing was refused, or the queue gave the job up
vars == <<clock, truth, hist, inbox, sent, stored, rows, from, lastChange, silent, events,
          redelivered, pc, s, jobs, byJob, gaveUp>>
job == <<jobs, byJob, gaveUp>>

\* Not a member, never listed, no notice.
Init == /\ clock = 0 /\ truth = FALSE /\ hist = [t \in Ticks |-> FALSE]
        /\ inbox = {} /\ sent = {} /\ stored = None /\ rows = FALSE /\ from = -1
        /\ lastChange = -1 /\ silent = FALSE /\ events = 0 /\ redelivered = 0
        /\ pc = [l \in Listings |-> "idle"] /\ s = [l \in Listings |-> 0]
        /\ jobs = 0 /\ byJob = [l \in Listings |-> FALSE] /\ gaveUp = FALSE

Tick == /\ clock < MaxT /\ clock' = clock + 1
        /\ UNCHANGED <<truth, hist, inbox, sent, stored, rows, from, lastChange, silent, events,
                       redelivered, pc, s>> /\ UNCHANGED job

\* Added or removed now: at most one change a tick (Teams' times are to the millisecond).
Change == /\ events < MaxEvents /\ lastChange < clock
          /\ truth' = ~truth
          /\ hist' = [t \in Ticks |-> IF t >= clock THEN ~truth ELSE hist[t]]
          /\ lastChange' = clock /\ events' = events + 1

Event == /\ Change
         /\ inbox' = inbox \cup {[at |-> clock, v |-> ~truth]}
         /\ sent' = sent \cup {[at |-> clock, v |-> ~truth]}
         /\ UNCHANGED <<clock, stored, rows, from, silent, redelivered, pc, s>>
         /\ UNCHANGED job

SilentEvent == /\ Silent /\ Change /\ silent' = TRUE
               /\ UNCHANGED <<clock, inbox, sent, stored, rows, from, redelivered, pc, s>>
               /\ UNCHANGED job

Recent(n, since) == ~FixAge \/ n.at >= since - Grace

\* takeMemberNotice: recordMemberNotice's batch (the upsert, then the latest notice into the listed
\* channel's rows), then the job, for a notice that someone was added. One step: sending the job
\* reads nothing, and a notice's job that dies between them is delivered again.
Apply(n) == LET st == IF ~FixNewer \/ n.at > stored.at THEN n ELSE stored
            IN /\ stored' = st
               /\ rows' = IF from # -1 /\ Recent(st, from) THEN st.v ELSE rows
               /\ jobs' = IF FixList /\ n.v THEN jobs + 1 ELSE jobs
               /\ UNCHANGED <<byJob, gaveUp>>

Deliver == \E n \in inbox :
             /\ inbox' = inbox \ {n} /\ Apply(n)
             /\ UNCHANGED <<clock, truth, hist, sent, from, lastChange, silent, events,
                            redelivered, pc, s>>

Redeliver == \E n \in sent :
               /\ redelivered < MaxRedeliver /\ redelivered' = redelivered + 1 /\ Apply(n)
               /\ UNCHANGED <<clock, truth, hist, inbox, sent, from, lastChange, silent, events,
                              pc, s>>

\* `members_at` is set: a listing was written or failed (a post's claim sets it sooner).
Tried == \E l \in Listings : pc[l] = "done"

\* What listNoticedTeam reads to say the team was listed.
SeenListed == IF FixRead THEN from # -1 ELSE Tried

JobSkip == /\ jobs > 0 /\ SeenListed /\ jobs' = jobs - 1
           /\ UNCHANGED <<clock, truth, hist, inbox, sent, stored, rows, from, lastChange, silent,
                          events, redelivered, pc, s, byJob, gaveUp>>

JobList(l) == /\ jobs > 0 /\ ~SeenListed /\ pc[l] = "idle" /\ jobs' = jobs - 1
              /\ pc' = [pc EXCEPT ![l] = "fetch"] /\ s' = [s EXCEPT ![l] = clock]
              /\ byJob' = [byJob EXCEPT ![l] = TRUE]
              /\ UNCHANGED <<clock, truth, hist, inbox, sent, stored, rows, from, lastChange,
                             silent, events, redelivered, gaveUp>>

\* The cron's, a post's or an agent's.
ListStart(l) == /\ pc[l] = "idle"
                /\ pc' = [pc EXCEPT ![l] = "fetch"] /\ s' = [s EXCEPT ![l] = clock]
                /\ UNCHANGED <<clock, truth, hist, inbox, sent, stored, rows, from, lastChange,
                               silent, events, redelivered, jobs, byJob, gaveUp>>

\* A job's listing that failed: refused, or the queue's last delivery, is given up; throttled, it
\* is delivered again (FixRetry; without it, the job is done as if it had listed).
Retry(l) == IF ~byJob[l] THEN UNCHANGED <<jobs, redelivered, gaveUp>>
            ELSE \/ gaveUp' = TRUE /\ UNCHANGED <<jobs, redelivered>>
                 \/ /\ ~FixRetry /\ UNCHANGED <<jobs, redelivered, gaveUp>>
                 \/ /\ FixRetry /\ redelivered < MaxRedeliver
                    /\ jobs' = jobs + 1 /\ redelivered' = redelivered + 1 /\ UNCHANGED gaveUp

\* A listing done: when it began and whose it was are not read again, and are forgotten, so that
\* its finished states are one.
Finish(l) == /\ pc' = [pc EXCEPT ![l] = "done"] /\ s' = [s EXCEPT ![l] = 0]
             /\ byJob' = [byJob EXCEPT ![l] = FALSE]

ListFail(l) == /\ pc[l] = "fetch"
               /\ from' = IF FixFrom THEN from ELSE s[l]
               /\ Retry(l) /\ Finish(l)
               /\ UNCHANGED <<clock, truth, hist, inbox, sent, stored, rows, lastChange, silent,
                              events>>

\* Whether they were a member at t: not before the clock began (Init). A change at t is in hist[t]
\* at once; a call to Graph in the same tick before it saw hist[t - 1], which Lag >= 1 covers.
Was(t) == IF t < 0 THEN FALSE ELSE hist[t]

\* What Graph may have listed for listing l, by now: each value once, so that a write has one
\* successor for each.
Graph(l) == {Was(t) : t \in (s[l] - Lag)..clock}

ListWrite(l) == /\ pc[l] = "fetch"
                /\ rows' \in IF FixOverlay /\ stored # None /\ Recent(stored, s[l])
                               THEN {stored.v} ELSE Graph(l)
                /\ from' = s[l] /\ Finish(l)
                /\ UNCHANGED <<clock, truth, hist, inbox, sent, stored, lastChange, silent,
                               events, redelivered, jobs, gaveUp>>

Next == \/ Tick \/ Event \/ SilentEvent \/ Deliver \/ Redeliver \/ JobSkip
        \/ \E l \in Listings : JobList(l) \/ ListStart(l) \/ ListFail(l) \/ ListWrite(l)

\* Which listing is which: any (SYMMETRY Perms in the configurations; safety only).
Perms == Permutations(Listings)

Spec == Init /\ [][Next]_vars

TypeOK == /\ clock \in Ticks /\ truth \in BOOLEAN /\ rows \in BOOLEAN
          /\ inbox \subseteq Notices /\ sent \subseteq Notices
          /\ stored \in Notices \cup {None} /\ from \in Ticks \cup {-1}
          /\ pc \in [Listings -> {"idle", "fetch", "done"}]
          /\ jobs \in Nat /\ gaveUp \in BOOLEAN

Settled == inbox = {} /\ \A l \in Listings : pc[l] \in {"idle", "done"}

\* Every change came with a notice: the rows say who is in, whichever order it all ran in.
Noticed == (Settled /\ from # -1 /\ ~silent) => rows = truth

\* A change without one shows once a listing began more than Grace after it.
Converges == (Settled /\ from # -1 /\ from - Grace > lastChange) => rows = truth

\* Someone was added to a team never listed: once the notices are delivered and the jobs have run,
\* it was listed, unless a job's listing was given up. With Noticed, they are in.
Listed == (Settled /\ jobs = 0 /\ (\E n \in sent : n.v) /\ ~gaveUp) => from # -1
====
