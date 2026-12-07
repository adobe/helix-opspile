---- MODULE ChannelMembers ----
(* Whether a person is a member of a Teams team's channel, as `channel_members` has it: the last
   listing of the team's members, and the team's notices of who was added or left laid over it.
   src/membernotices.js and src/suggest.js `refreshMembers`; docs/STATE-MACHINES.md, "Channel
   member list"; docs/models/README.md runs it. One person, one listed standard channel of the team:
   a private or shared channel's members are its own, so no notice of one is taken, and none is
   laid over its listing (`membership`, migration 0129).

   Teams posts a notice in the team as someone is added or removed (Event); a change may also come
   with none (SilentEvent). Graph lists a change up to Lag after it, and a notice's queue job is
   delivered at any time after it was posted, in any order, and again (Deliver, Redeliver). Each
   step below is one D1 batch, or one call:
     Deliver    recordMemberNotice: upsert the person's notice into `member_notices` if it is newer
                than the one there (FixNewer), then write the latest notice into the channel's rows
                if the channel was listed and the notice is no older than Grace before the listing
                (`members_from`; FixAge)
     ListStart  refreshMembers begins at `now` (s)
     ListFetch  Graph's list: the team as it was at any time from Lag before now
     ListFail   Graph failed: `members_at` and `members_error` move, `members_from` does not
                (FixFrom: else it is the listing's time, as `members_at` was)
     ListWrite  one batch: the listed rows, the team's latest notices no older than Grace before s
                laid over them (overlayNotices; FixOverlay, FixAge), and `members_from` = s
   Two listings may run at once: the cron's, a post's (`learnMembers`, the only one that claims)
   and an agent's (src/agent/members.js). A claim moves `members_at` only, which changes nothing
   here.

   Timing assumed: Graph lists a change no later than Grace after it (Lag <= Grace).
   Bounds (ChannelMembers.cfg): five ticks, two changes, two listings, one redelivery; three
   changes hold too (`npx everystate -workers auto`, by hand).

   Promises: once every notice is delivered and no listing is running, a channel that was listed
   has the person as they are, if every change came with a notice (Noticed); and whatever came
   with none, once a listing began more than Grace after the last change (Converges).

   Code (compared with this model; `npm run models -- --stamp ChannelMembers` after comparing again):
     src/membernotices.js recordMemberNotice afbdf234
     src/membernotices.js overlayNotices d1799f15
     src/suggest.js refreshMembers f5e523cb
*)
EXTENDS Integers, FiniteSets

CONSTANTS MaxT,         \* the clock's last tick
          Grace,        \* NOTICE_GRACE_MS, in ticks
          Lag,          \* how far behind Graph's list may be, in ticks
          MaxEvents,    \* changes of membership, in all
          Silent,       \* whether a change may come without a notice
          MaxRedeliver, \* notices delivered again, in all
          Listings,     \* listings that may run, at once or one after the other
          FixOverlay,   \* a listing lays the recent notices over what Graph listed
          FixNewer,     \* a notice replaces only an older one
          FixAge,       \* only notices no older than Grace before the listing count
          FixFrom       \* a failed listing does not move `members_from`

Ticks == 0..MaxT
None == [at |-> -1, v |-> FALSE]
Notices == [at : Ticks, v : BOOLEAN]

VARIABLES clock, truth, hist, inbox, sent, stored, rows, from, lastChange, silent, events,
          redelivered, pc, s, snap
vars == <<clock, truth, hist, inbox, sent, stored, rows, from, lastChange, silent, events,
          redelivered, pc, s, snap>>

\* Not a member, never listed, no notice.
Init == /\ clock = 0 /\ truth = FALSE /\ hist = [t \in Ticks |-> FALSE]
        /\ inbox = {} /\ sent = {} /\ stored = None /\ rows = FALSE /\ from = -1
        /\ lastChange = -1 /\ silent = FALSE /\ events = 0 /\ redelivered = 0
        /\ pc = [l \in Listings |-> "idle"] /\ s = [l \in Listings |-> 0]
        /\ snap = [l \in Listings |-> FALSE]

Tick == /\ clock < MaxT /\ clock' = clock + 1
        /\ UNCHANGED <<truth, hist, inbox, sent, stored, rows, from, lastChange, silent, events,
                       redelivered, pc, s, snap>>

\* Added or removed now: at most one change a tick (Teams' times are to the millisecond).
Change == /\ events < MaxEvents /\ lastChange < clock
          /\ truth' = ~truth
          /\ hist' = [t \in Ticks |-> IF t >= clock THEN ~truth ELSE hist[t]]
          /\ lastChange' = clock /\ events' = events + 1

Event == /\ Change
         /\ inbox' = inbox \cup {[at |-> clock, v |-> ~truth]}
         /\ sent' = sent \cup {[at |-> clock, v |-> ~truth]}
         /\ UNCHANGED <<clock, stored, rows, from, silent, redelivered, pc, s, snap>>

SilentEvent == /\ Silent /\ Change /\ silent' = TRUE
               /\ UNCHANGED <<clock, inbox, sent, stored, rows, from, redelivered, pc, s, snap>>

Recent(n, since) == ~FixAge \/ n.at >= since - Grace

\* recordMemberNotice's batch: the upsert, then the latest notice into the listed channel's rows.
Apply(n) == LET st == IF ~FixNewer \/ n.at > stored.at THEN n ELSE stored
            IN /\ stored' = st
               /\ rows' = IF from # -1 /\ Recent(st, from) THEN st.v ELSE rows

Deliver == \E n \in inbox :
             /\ inbox' = inbox \ {n} /\ Apply(n)
             /\ UNCHANGED <<clock, truth, hist, sent, from, lastChange, silent, events,
                            redelivered, pc, s, snap>>

Redeliver == \E n \in sent :
               /\ redelivered < MaxRedeliver /\ redelivered' = redelivered + 1 /\ Apply(n)
               /\ UNCHANGED <<clock, truth, hist, inbox, sent, from, lastChange, silent, events,
                              pc, s, snap>>

ListStart(l) == /\ pc[l] = "idle"
                /\ pc' = [pc EXCEPT ![l] = "fetch"] /\ s' = [s EXCEPT ![l] = clock]
                /\ UNCHANGED <<clock, truth, hist, inbox, sent, stored, rows, from, lastChange,
                               silent, events, redelivered, snap>>

ListFetch(l) == /\ pc[l] = "fetch"
                /\ \E t \in (IF clock > Lag THEN clock - Lag ELSE 0)..clock :
                     snap' = [snap EXCEPT ![l] = hist[t]]
                /\ pc' = [pc EXCEPT ![l] = "write"]
                /\ UNCHANGED <<clock, truth, hist, inbox, sent, stored, rows, from, lastChange,
                               silent, events, redelivered, s>>

ListFail(l) == /\ pc[l] = "fetch"
               /\ pc' = [pc EXCEPT ![l] = "done"]
               /\ from' = IF FixFrom THEN from ELSE s[l]
               /\ UNCHANGED <<clock, truth, hist, inbox, sent, stored, rows, lastChange, silent,
                              events, redelivered, s, snap>>

ListWrite(l) == /\ pc[l] = "write"
                /\ rows' = IF FixOverlay /\ stored # None /\ Recent(stored, s[l])
                             THEN stored.v ELSE snap[l]
                /\ from' = s[l]
                /\ pc' = [pc EXCEPT ![l] = "done"]
                /\ UNCHANGED <<clock, truth, hist, inbox, sent, stored, lastChange, silent,
                               events, redelivered, s, snap>>

Next == \/ Tick \/ Event \/ SilentEvent \/ Deliver \/ Redeliver
        \/ \E l \in Listings : ListStart(l) \/ ListFetch(l) \/ ListFail(l) \/ ListWrite(l)

Spec == Init /\ [][Next]_vars

TypeOK == /\ clock \in Ticks /\ truth \in BOOLEAN /\ rows \in BOOLEAN
          /\ inbox \subseteq Notices /\ sent \subseteq Notices
          /\ stored \in Notices \cup {None} /\ from \in Ticks \cup {-1}
          /\ pc \in [Listings -> {"idle", "fetch", "write", "done"}]

Settled == inbox = {} /\ \A l \in Listings : pc[l] \in {"idle", "done"}

\* Every change came with a notice: the rows say who is in, whichever order it all ran in.
Noticed == (Settled /\ from # -1 /\ ~silent) => rows = truth

\* A change without one shows once a listing began more than Grace after it.
Converges == (Settled /\ from # -1 /\ from - Grace > lastChange) => rows = truth
====
