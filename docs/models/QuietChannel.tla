---- MODULE QuietChannel ----
(* A quiet channel of the quiet experiment's `quiet` arm: its agents let messages pass while
   nobody who uses the inbox has posted there for a week, and wake once someone does. src/quiet.js
   (`noteInboxPost`, `wake`, `awake`), `tell` in src/agent/delivery.js, and `processKey` in
   src/normalizer.js; docs/STATE-MACHINES.md, "Quiet channel"; docs/models/README.md runs it.

   One channel, threads 1..NT, each with its agent. `awake` is whether the channel's latest post
   by someone who uses the inbox (`inbox_posts.at`) is less than a week old: a post makes it so,
   and the week passing (Expire, at any time, MaxExpire times) makes it quiet again, with nothing
   written. `rows` are the threads with a `quiet_skips` row.

   A message from outside the inbox (Arrive) pokes its thread's agent: a `{ agent }` job.
   List is a deploy that lists thread NT in QUIET_EXEMPT (its channel, or its channel and its
   root's bot; `exempt`), at any time, a row of its from before there or not; `listed` is how
   many messages it had then.
   A post of someone who uses the inbox, in thread p, is a normalizer job of these steps, each one
   D1 statement or one call. Post i is at time i (`inbox_posts.at`), and the jobs run in any order;
   `latest` is the post `inbox_posts` keeps (0: none, or one from before):
     Note     noteInboxPost's upsert (FixOrder: before Select): a post later than the one kept is
              written, and the channel is awake; the one kept, its job delivered again
              (FixReplay), is written the same. Written, it goes on to Select; not (an older one,
              or without FixReplay the one kept), to the message's own poke alone
     Select   wake: SELECT thread FROM quiet_skips              (the rows as they are then)
     Poke     wake's pokes of those, then the message's own poke (`processKey`: after the note);
              a read or a send the queue refuses throws, and the job is delivered again: from
              Note, which finds its post kept (or a later one)
   An agent's job (`tell`; one at a time per agent: `deliver` runs them in turn) is:
     Read     the entry's messages after its mark (pile 2): none unseen is the end
     Check    `awake`'s read of the channel and of its own row: awake, it goes on (Clear where it
              has a row); quiet, Insert. Listed (`exempt`; FixExempt), it goes on whatever the
              channel, Clear where it has a row
     Insert   its row (INSERT ... ON CONFLICT); a D1 that fails here is a turn taken (Deliver)
     Recheck  (FixRecheck) the channel read again: awake, Clear; quiet, the end: let pass, its
              messages unseen and its row there. Without FixRecheck, Insert is the end
     Clear    DELETE its row
     Deliver  harness.submit and the mark: the messages Read had are told. One that throws is
              delivered again by the queue (MaxFail in all)

   A person's edit of a message the agent was told is one more message here: it pokes the agent,
   Read finds it (`edits`, EditDelivery.tla), and it waits in a quiet channel, or is told, as a
   message is.

   Promise: once no job is queued or running, an agent whose thread has messages it was not told
   is in a quiet channel, and has its row, so that the next post wakes it (NoneForgotten); and a
   listed agent was told every message, once one came after it was listed (ListedTold). Those
   from before wait, with its row, for the next post or message.

   Timing: none is modelled (the week may pass between any two steps). Left out: the experiment's
   other arm and the window (where `awake` lets everything through), the turns that wait for
   nothing (a wrap-up, a wake-up, a watch, a link note: let pass, they are dropped, as for an agent
   turned off; a sidebar message is answered), the counts, the posts as the app (the same Note,
   with no message), and more than WAKE_MAX rows (the rest wait for their next message or post).

   Code (compared with this model; `npm run models -- --stamp QuietChannel` after comparing):
     src/quiet.js wake af51c7b1
     src/quiet.js noteInboxPost 49f41e0a
     src/quiet.js stateOf 7cbcc1dd
     src/quiet.js exempt 12b0c506
     src/quiet.js awake e3291e90
     src/agent/delivery.js tell cd5a59ba
     src/normalizer.js processKey 8df158d7
*)
EXTENDS Naturals, FiniteSets

CONSTANTS NT,          \* threads of the channel
          MaxMsg,      \* messages from outside the inbox, in all
          MaxPost,     \* posts of someone who uses the inbox, in all
          MaxExpire,   \* times a week passes with no post
          MaxFail,     \* jobs that throw and are delivered again, in all
          FixRecheck,  \* an agent that wrote its row reads the channel again, which decides
          FixOrder,    \* a post writes inbox_posts before it reads the rows
          FixExempt,   \* a listed agent's turn is taken, whatever the channel
          FixReplay    \* the post kept, its job delivered again, reads the rows again

Threads == 1..NT
Posts == 1..MaxPost

VARIABLES arrived, mark, awake, rows, queued, apc, seen, ppc, pthread, sel, latest,
          msgs, expires, fails, exempt, listed
vars == <<arrived, mark, awake, rows, queued, apc, seen, ppc, pthread, sel, latest,
          msgs, expires, fails, exempt, listed>>

\* Quiet from the start: nobody who uses the inbox posted in the last week.
Init == /\ arrived = [t \in Threads |-> 0] /\ mark = [t \in Threads |-> 0]
        /\ awake = FALSE /\ rows = {}
        /\ queued = [t \in Threads |-> 0]
        /\ apc = [t \in Threads |-> "idle"] /\ seen = [t \in Threads |-> 0]
        /\ ppc = [i \in Posts |-> "none"] /\ pthread = [i \in Posts |-> 1]
        /\ sel = [i \in Posts |-> {}] /\ latest = 0
        /\ msgs = 0 /\ expires = 0 /\ fails = 0
        /\ exempt = [t \in Threads |-> FALSE] /\ listed = [t \in Threads |-> 0]

Agents == <<apc, seen>>
PostVars == <<ppc, pthread, sel, latest>>

\* A message from outside the inbox: its thread's agent is poked.
Arrive(t) == /\ msgs < MaxMsg
             /\ msgs' = msgs + 1
             /\ arrived' = [arrived EXCEPT ![t] = @ + 1]
             /\ queued' = [queued EXCEPT ![t] = @ + 1]
             /\ UNCHANGED <<mark, awake, rows, Agents, PostVars, expires, fails, exempt, listed>>

\* A week passes since the latest post.
Expire == /\ expires < MaxExpire /\ awake
          /\ expires' = expires + 1 /\ awake' = FALSE
          /\ UNCHANGED <<arrived, mark, rows, queued, Agents, PostVars, msgs, fails, exempt,
                         listed>>

\* Someone who uses the inbox posts in thread t: the message, and its normalizer job.
Post(i, t) == /\ ppc[i] = "none"
              /\ arrived' = [arrived EXCEPT ![t] = @ + 1]
              /\ pthread' = [pthread EXCEPT ![i] = t]
              /\ ppc' = [ppc EXCEPT ![i] = IF FixOrder THEN "note" ELSE "select"]
              /\ UNCHANGED <<mark, awake, rows, queued, Agents, sel, latest, msgs, expires, fails,
                             exempt, listed>>

\* Whether post i's upsert writes: later than the one kept, or (FixReplay) the one kept.
Writes(i) == latest < i \/ (FixReplay /\ latest = i)

Note(i) == /\ ppc[i] = "note"
           /\ latest' = IF latest < i THEN i ELSE latest
           /\ awake' = (latest < i \/ awake)
           /\ ppc' = [ppc EXCEPT ![i] = IF FixOrder /\ Writes(i) THEN "select" ELSE "poke"]
           \* Not written, it wakes nobody: the message's own poke alone.
           /\ sel' = IF FixOrder /\ ~Writes(i) THEN [sel EXCEPT ![i] = {}] ELSE sel
           /\ UNCHANGED <<arrived, mark, rows, queued, Agents, pthread, msgs, expires, fails,
                          exempt, listed>>

Select(i) == /\ ppc[i] = "select"
             /\ sel' = [sel EXCEPT ![i] = rows]
             /\ ppc' = [ppc EXCEPT ![i] = IF FixOrder THEN "poke" ELSE "note"]
             /\ UNCHANGED <<arrived, mark, awake, rows, queued, Agents, pthread, latest, msgs,
                            expires, fails, exempt, listed>>

Poke(i) == /\ ppc[i] = "poke"
           /\ \/ /\ queued' = [t \in Threads |->
                                 queued[t] + (IF t \in sel[i] \cup {pthread[i]} THEN 1 ELSE 0)]
                 /\ ppc' = [ppc EXCEPT ![i] = "done"]
                 /\ UNCHANGED fails
              \/ /\ fails < MaxFail
                 /\ fails' = fails + 1
                 /\ ppc' = [ppc EXCEPT ![i] = IF FixOrder THEN "note" ELSE "select"]
                 /\ UNCHANGED queued
           /\ UNCHANGED <<arrived, mark, awake, rows, Agents, pthread, sel, latest, msgs, expires,
                          exempt, listed>>

\* An agent's job: the messages after its mark.
Read(t) == /\ apc[t] = "idle" /\ queued[t] > 0
           /\ queued' = [queued EXCEPT ![t] = @ - 1]
           /\ seen' = [seen EXCEPT ![t] = arrived[t]]
           /\ apc' = [apc EXCEPT ![t] = IF arrived[t] > mark[t] THEN "check" ELSE "idle"]
           /\ UNCHANGED <<arrived, mark, awake, rows, PostVars, msgs, expires, fails, exempt,
                          listed>>

Check(t) == /\ apc[t] = "check"
            /\ apc' = [apc EXCEPT ![t] =
                 IF FixExempt /\ exempt[t] THEN (IF t \in rows THEN "clear" ELSE "deliver")
                 ELSE IF ~awake THEN "insert"
                 ELSE IF t \in rows THEN "clear" ELSE "deliver"]
            /\ UNCHANGED <<arrived, mark, awake, rows, queued, seen, PostVars, msgs, expires,
                           fails, exempt, listed>>

Insert(t) == /\ apc[t] = "insert"
             /\ \/ /\ rows' = rows \cup {t}
                   /\ apc' = [apc EXCEPT ![t] = IF FixRecheck THEN "recheck" ELSE "idle"]
                   /\ UNCHANGED fails
                \* D1 failed: a turn taken, as without the experiment.
                \/ /\ fails < MaxFail /\ fails' = fails + 1
                   /\ apc' = [apc EXCEPT ![t] = "deliver"]
                   /\ UNCHANGED rows
             /\ UNCHANGED <<arrived, mark, awake, queued, seen, PostVars, msgs, expires, exempt,
                            listed>>

Recheck(t) == /\ apc[t] = "recheck"
              /\ apc' = [apc EXCEPT ![t] = IF awake THEN "clear" ELSE "idle"]
              /\ UNCHANGED <<arrived, mark, awake, rows, queued, seen, PostVars, msgs, expires,
                             fails, exempt, listed>>

Clear(t) == /\ apc[t] = "clear"
            /\ rows' = rows \ {t}
            /\ apc' = [apc EXCEPT ![t] = "deliver"]
            /\ UNCHANGED <<arrived, mark, awake, queued, seen, PostVars, msgs, expires, fails,
                           exempt, listed>>

Deliver(t) == /\ apc[t] = "deliver"
              /\ \/ /\ mark' = [mark EXCEPT ![t] = IF seen[t] > @ THEN seen[t] ELSE @]
                    /\ UNCHANGED <<queued, fails>>
                 \* It threw: the queue delivers the job again.
                 \/ /\ fails < MaxFail /\ fails' = fails + 1
                    /\ queued' = [queued EXCEPT ![t] = @ + 1]
                    /\ UNCHANGED mark
              /\ apc' = [apc EXCEPT ![t] = "idle"]
              /\ UNCHANGED <<arrived, awake, rows, seen, PostVars, msgs, expires, exempt, listed>>

\* A deploy lists thread NT in QUIET_EXEMPT; the others stay in the experiment.
List(t) == /\ t = NT /\ ~exempt[t]
           /\ exempt' = [exempt EXCEPT ![t] = TRUE]
           /\ listed' = [listed EXCEPT ![t] = arrived[t]]
           /\ UNCHANGED <<arrived, mark, awake, rows, queued, Agents, PostVars, msgs, expires,
                          fails>>

Next == \/ Expire
        \/ \E t \in Threads : Arrive(t) \/ Read(t) \/ Check(t) \/ Insert(t) \/ Recheck(t)
                              \/ Clear(t) \/ Deliver(t) \/ List(t)
        \/ \E i \in Posts : Note(i) \/ Select(i) \/ Poke(i) \/ \E t \in Threads : Post(i, t)

Spec == Init /\ [][Next]_vars

TypeOK == /\ awake \in BOOLEAN /\ rows \subseteq Threads
          /\ \A t \in Threads : mark[t] <= arrived[t] /\ seen[t] <= arrived[t]
          /\ exempt \in [Threads -> BOOLEAN] /\ listed \in [Threads -> Nat]
          /\ apc \in [Threads -> {"idle", "check", "insert", "recheck", "clear", "deliver"}]
          /\ ppc \in [Posts -> {"none", "note", "select", "poke", "done"}]
          /\ latest \in 0..MaxPost

\* Nothing queued or running: every job is done, and every post's.
Settled == /\ \A t \in Threads : apc[t] = "idle" /\ queued[t] = 0
           /\ \A i \in Posts : ppc[i] \in {"none", "done"}

NoneForgotten == Settled =>
  \A t \in Threads : mark[t] < arrived[t] => (~awake /\ t \in rows)
\* A listed agent with a message since it was listed was told them all, however quiet the channel.
ListedTold == Settled =>
  \A t \in Threads : exempt[t] /\ arrived[t] > listed[t] => mark[t] = arrived[t]
====
