---- MODULE OwnBot ----
(* The opspile app's own account on a platform, which is Adobe's without an admin saying so:
   `claimOwn`, `settleOwnBots` and `setBot` in src/ourbots.js, `resolveAuthor` in
   src/normalizer.js. docs/STATE-MACHINES.md, "Adobe's bot"; `npm run models` checks it.

   D1 has the account (`identities.ours`, `ours_by`) and the side of each of its messages
   (`messages.staff`), one of them ("old") written before anyone knew the account. What writes them:
   Normalizing a message j of the account, a queue job, delivered again when it died:
     Read      the identity: settled already, and the message is Adobe's, or not
     Look      `appAccountsSoon`: the platform says it is the app's, or it is down
     Settle    `settleOwn`: one batch, the account and every message of it in D1; it may fail,
               and the message is Adobe's all the same
     Insert    `indexMessage` writes the message, on the side Read or Look gave
   An admin says it is external (`setBot`), where the platform could not say it is the app's:
     Say       UPDATE identities, unless the account was settled meanwhile (Guard): refused then
     Side      SELECT: the side the account is on now
     Move      UPDATE its messages to that side
   The cron, any number of runs:
     Pick      SELECT: the account while it is not settled, or was settled lately (Recheck)
     Heal      the platform asked, down or not; `settleOwn`
   Timing: a job or an admin's request that read the account before it was settled ends within
   RECHECK_MS (a day) of that, and the cron runs in what is left of it: Recheck is always true here.
   Bounds: two messages, one death, one admin's say.
   OwnBotBroken.cfg has the cron look at an account only until it is settled: a job that asked
   while the platform was down writes its message on the customer's side after, for good.
   OwnBotBrokenGuard.cfg has the admin's write land on an account settled since it was read.
   Left out: other bots (`appAccounts` does not name them, nothing here writes them), and
   the isolates' memory of the accounts (a platform that answers or not, at any time).

   Promises: once no job and no admin is under way, a cron run after that which the platform
   answered leaves the account settled and all its messages on Adobe's side (Settled); and an
   account settled stays so (Kept).

   Code (compared with this model; `npm run models -- --stamp OwnBot` after comparing):
     src/ourbots.js settleOwn e7a15762
     src/ourbots.js claimOwn 66913501
     src/ourbots.js settleOwnBots f5b6a831
     src/ourbots.js setBot 0f3fba12
     src/normalizer.js resolveAuthor b8a5e1fc
*)
EXTENDS Naturals

CONSTANTS Jobs,     \* messages being normalized
          MaxDie,   \* jobs that die and are delivered again, in all
          Recheck,  \* the cron looks at the messages of an account settled lately too
          Guard     \* an admin's write leaves a settled account alone

VARIABLES ours,   \* the account: "unsaid", "external" (an admin's), or "app" (settled)
          staff,  \* the messages' side in D1: "absent", "no", "yes"
          pc,     \* job j's step
          side,   \* the side job j writes
          apc,    \* the admin's step
          aside,  \* the side the admin's request moves the messages to
          cpc,    \* the cron's step
          quiet,  \* whether nothing else was under way when the cron's run began
          healed, \* a run that began so has ended, the platform having answered
          lost,   \* a settled account was taken back
          dies
vars == <<ours, staff, pc, side, apc, aside, cpc, quiet, healed, lost, dies>>

Messages == Jobs \cup {"old"}
Flag(b) == IF b THEN "yes" ELSE "no"
All(s) == [m \in Messages |-> IF staff[m] = "absent" THEN "absent" ELSE s]
Idle == (\A j \in Jobs : pc[j] = "done") /\ apc = "done"

Init == /\ ours = "unsaid"
        /\ staff = [m \in Messages |-> IF m = "old" THEN "no" ELSE "absent"]
        /\ pc = [j \in Jobs |-> "read"] /\ side = [j \in Jobs |-> "no"]
        /\ apc = "say" /\ aside = "no"
        /\ cpc = "pick" /\ quiet = FALSE /\ healed = FALSE /\ lost = FALSE /\ dies = 0

Read(j) == /\ pc[j] = "read"
           /\ side' = [side EXCEPT ![j] = Flag(ours = "app")]
           /\ pc' = [pc EXCEPT ![j] = IF ours = "app" THEN "insert" ELSE "look"]
           /\ UNCHANGED <<ours, staff, apc, aside, cpc, quiet, healed, lost, dies>>

Look(j) == /\ pc[j] = "look"
           /\ \/ /\ side' = [side EXCEPT ![j] = "yes"] /\ pc' = [pc EXCEPT ![j] = "settle"]
              \/ /\ UNCHANGED side /\ pc' = [pc EXCEPT ![j] = "insert"]    \* the platform is down
           /\ UNCHANGED <<ours, staff, apc, aside, cpc, quiet, healed, lost, dies>>

Settle(j) == /\ pc[j] = "settle"
             /\ \/ ours' = "app" /\ staff' = All("yes")
                \/ UNCHANGED <<ours, staff>>                                \* D1 failed
             /\ pc' = [pc EXCEPT ![j] = "insert"]
             /\ UNCHANGED <<side, apc, aside, cpc, quiet, healed, lost, dies>>

Insert(j) == /\ pc[j] = "insert"
             /\ staff' = [staff EXCEPT ![j] = side[j]]
             /\ pc' = [pc EXCEPT ![j] = "done"]
             /\ UNCHANGED <<ours, side, apc, aside, cpc, quiet, healed, lost, dies>>

Die(j) == /\ pc[j] \in {"look", "settle", "insert"} /\ dies < MaxDie
          /\ dies' = dies + 1 /\ pc' = [pc EXCEPT ![j] = "read"]
          /\ UNCHANGED <<ours, staff, side, apc, aside, cpc, quiet, healed, lost>>

Say == /\ apc = "say"
       /\ \/ /\ ours = "app" /\ Guard                                       \* refused
             /\ apc' = "done" /\ UNCHANGED <<ours, lost>>
          \/ /\ ours # "app" \/ ~Guard
             /\ lost' = (lost \/ ours = "app")
             /\ ours' = "external" /\ apc' = "side"
          \/ apc' = "done" /\ UNCHANGED <<ours, lost>>                      \* no admin says so
       /\ UNCHANGED <<staff, pc, side, aside, cpc, quiet, healed, dies>>

Side == /\ apc = "side" /\ aside' = Flag(ours = "app") /\ apc' = "move"
        /\ UNCHANGED <<ours, staff, pc, side, cpc, quiet, healed, lost, dies>>

Move == /\ apc = "move" /\ staff' = All(aside) /\ apc' = "done"
        /\ UNCHANGED <<ours, pc, side, aside, cpc, quiet, healed, lost, dies>>

Pick == /\ cpc = "pick" /\ ~healed
        /\ quiet' = Idle
        /\ IF ours # "app" \/ Recheck THEN cpc' = "heal" /\ UNCHANGED healed
                                      ELSE healed' = Idle /\ UNCHANGED cpc
        /\ UNCHANGED <<ours, staff, pc, side, apc, aside, lost, dies>>

Heal == /\ cpc = "heal" /\ cpc' = "pick"
        /\ \/ ours' = "app" /\ staff' = All("yes") /\ healed' = quiet
           \/ UNCHANGED <<ours, staff, healed>>                             \* the platform is down
        /\ UNCHANGED <<pc, side, apc, aside, quiet, lost, dies>>

Next == \/ \E j \in Jobs : Read(j) \/ Look(j) \/ Settle(j) \/ Insert(j) \/ Die(j)
        \/ Say \/ Side \/ Move \/ Pick \/ Heal

Spec == Init /\ [][Next]_vars

TypeOK == /\ ours \in {"unsaid", "external", "app"}
          /\ staff \in [Messages -> {"absent", "no", "yes"}] /\ dies \in 0..MaxDie

Settled == healed => ours = "app" /\ \A m \in Messages : staff[m] = "yes"

Kept == ~lost
====
