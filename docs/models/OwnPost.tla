---- MODULE OwnPost ----
(* A message the opspile app posted itself, as a thread agent reads it: `verdictsOf` in
   src/agent/delivery.js, `ownPosts` and `appAccounts` in src/ownposts.js, `keepWithheld`,
   `mirror` and `forget` in src/agent/withheld.js. docs/STATE-MACHINES.md, "Injection verdict";
   `npm run models` checks it.

   The app's post is never a prompt injection. A read knows it for the app's when D1 names its
   author and the app's account on the platform is known (`appAccounts`, kept per isolate; a
   lookup that fails, Slack down, is not kept and is asked again by the next read), or a person
   posted it as the app (`app_posts`), or the agent did (`posted`). A read that knows it does not
   check it, and forgets what was kept of it before (`forget`: the D1 row first, then the stored
   verdict, then `own:<id>` in the object's `withheldKept`, so that it does so once). A read that
   does not know it checks it as any bot's message, as before: WithheldRelease.tla's Get, Screen,
   Recheck and Mirror, here without edits and releases. Reads run at once in the agent's object,
   interleaving at every await, each a reader r:
     Look      `ownPosts`: the app's account was looked up (Knows) or not
     Get       `storage.get(verdict:<id>)`: a stored verdict is the reader's
     Screen    none: Clef's check, which flags it or passes it
     Recheck   `storage.get` again, then `storage.put` the reader's own where none is stored
     MirrorGet `keepWithheld`, one at a time (`mirroring`): a reader that knows the post forgets
               it unless `own:<id>` is kept (ForgetRow, ForgetVerdict); one that does not reads
               the verdict as stored now (MirrorWrite next)
     MirrorWrite `insert` of a withholding verdict, once per object (`<id>@`, kept), which takes
               `own:<id>` back (Reforget): the next read that knows the post forgets it again.
               Without Reforget, as the first version of this: it is forgotten once per object
   Each D1 write may fail (the copy throws, is logged, and the read goes on: the row stays as it
   was). Die: the object restarts (its `withheldKept` is gone, every read half way too, and is
   read again). Timing: none is modelled. Bounds: three readers, two deaths.
   OwnPostBroken.cfg forgets once per object: a read that did not know the post copies a row of
   it after one that knew forgot it, and every later read that knows it leaves the row.
   Left out: edits and releases (WithheldRelease.tla; a release of the app's post leaves nothing
   for the inbox to show: GET /api/thread shows no row of one, when it can look the account up);
   the verdicts from before `withheld:kept` (`backfill`), copied once per agent, which a read that
   knows the post forgets as any row.

   Promise (Settled): once every read is done and the last copy to D1 was of a read that knew the
   post for the app's, the inbox lists no row of it.

   Code (compared with this model; `npm run models -- --stamp OwnPost` after comparing):
     src/agent/delivery.js verdictsOf 8f536dcd
     src/ownposts.js ownPosts 71a50f9b
     src/ownposts.js appAccounts e7449c1c
     src/agent/withheld.js keepWithheld 5dc391a6
     src/agent/withheld.js mirror 5318e9ac
     src/agent/withheld.js forget c3c51753
*)
EXTENDS Naturals

CONSTANTS Readers,   \* reads of the message by the agent, at once
          MaxDie,    \* restarts of the object
          Reforget   \* copying a row of the post takes `own:<id>` back

RBusy == {"look", "get", "screen", "recheck", "mirror", "forget", "unstore", "write"}

VARIABLES verdict,  \* the stored verdict: none, flagged or passed
          d1,       \* the D1 row: none or withheld
          rpc,      \* reader r's step
          knows,    \* whether reader r knew the post for the app's
          held,     \* the verdict reader r holds
          mv,       \* the verdict reader r's copy writes
          lock,     \* the reader whose copy is under way, or 0
          once,     \* `<id>@` in `withheldKept`: a row of it copied by this object
          own,      \* `own:<id>` in `withheldKept`: forgotten by this object
          last,     \* whose copy finished last: "knew", "not", or "none"
          dies
vars == <<verdict, d1, rpc, knows, held, mv, lock, once, own, last, dies>>
kept == <<once, own>>

Init == /\ verdict = "none" /\ d1 = "none"
        /\ rpc = [r \in Readers |-> "idle"] /\ knows = [r \in Readers |-> FALSE]
        /\ held = [r \in Readers |-> "none"] /\ mv = [r \in Readers |-> "none"]
        /\ lock = 0 /\ once = FALSE /\ own = FALSE /\ last = "none" /\ dies = 0

Read(r) == /\ rpc[r] = "idle" /\ rpc' = [rpc EXCEPT ![r] = "look"]
           /\ UNCHANGED <<verdict, d1, knows, held, mv, lock, kept, last, dies>>

\* `ownPosts`: D1's author and the app's account, looked up, or not (the lookup failed).
Look(r) == /\ rpc[r] = "look"
           /\ \E k \in BOOLEAN : /\ knows' = [knows EXCEPT ![r] = k]
                                 /\ rpc' = [rpc EXCEPT ![r] = IF k THEN "mirror" ELSE "get"]
           /\ UNCHANGED <<verdict, d1, held, mv, lock, kept, last, dies>>

Get(r) == /\ rpc[r] = "get"
          /\ IF verdict # "none"
               THEN held' = [held EXCEPT ![r] = verdict] /\ rpc' = [rpc EXCEPT ![r] = "mirror"]
               ELSE rpc' = [rpc EXCEPT ![r] = "screen"] /\ UNCHANGED held
          /\ UNCHANGED <<verdict, d1, knows, mv, lock, kept, last, dies>>

Screen(r) == /\ rpc[r] = "screen"
             /\ \E v \in {"flagged", "passed"} : held' = [held EXCEPT ![r] = v]
             /\ rpc' = [rpc EXCEPT ![r] = "recheck"]
             /\ UNCHANGED <<verdict, d1, knows, mv, lock, kept, last, dies>>

RecheckPut(r) == /\ rpc[r] = "recheck" /\ rpc' = [rpc EXCEPT ![r] = "mirror"]
                 /\ IF verdict # "none"
                      THEN held' = [held EXCEPT ![r] = verdict] /\ UNCHANGED verdict
                      ELSE verdict' = held[r] /\ UNCHANGED held
                 /\ UNCHANGED <<d1, knows, mv, lock, kept, last, dies>>

\* `keepWithheld`'s turn. A reader that knows the post forgets it, once per object (`own`).
MirrorGet(r) == /\ rpc[r] = "mirror" /\ lock = 0
                /\ IF knows[r] /\ own
                     THEN /\ rpc' = [rpc EXCEPT ![r] = "done"] /\ last' = "knew"
                          /\ UNCHANGED <<lock, mv>>
                     ELSE IF knows[r]
                     THEN /\ rpc' = [rpc EXCEPT ![r] = "forget"] /\ lock' = r
                          /\ UNCHANGED <<last, mv>>
                     ELSE /\ rpc' = [rpc EXCEPT ![r] = "write"] /\ lock' = r
                          /\ mv' = [mv EXCEPT ![r] = verdict] /\ UNCHANGED last
                /\ UNCHANGED <<verdict, d1, knows, held, kept, dies>>

\* `forget`: DELETE FROM agent_withheld, which may fail (the copy throws: nothing more is done).
ForgetRow(r) == /\ rpc[r] = "forget"
                /\ \E ok \in BOOLEAN :
                     IF ok THEN d1' = "none" /\ rpc' = [rpc EXCEPT ![r] = "unstore"] /\ UNCHANGED <<lock, last>>
                     ELSE rpc' = [rpc EXCEPT ![r] = "done"] /\ lock' = 0 /\ last' = "none"
                          /\ UNCHANGED d1
                /\ UNCHANGED <<verdict, knows, held, mv, kept, dies>>

\* `storage.delete(verdict:<id>)`, then `own:<id>` is kept.
ForgetVerdict(r) == /\ rpc[r] = "unstore" /\ rpc' = [rpc EXCEPT ![r] = "done"]
                    /\ verdict' = "none" /\ own' = TRUE /\ lock' = 0 /\ last' = "knew"
                    /\ UNCHANGED <<d1, knows, held, mv, once, dies>>

\* `insert` of a withholding verdict, once per object (`once`), which may fail.
MirrorWrite(r) == /\ rpc[r] = "write" /\ rpc' = [rpc EXCEPT ![r] = "done"] /\ lock' = 0
                  /\ \E ok \in BOOLEAN :
                       IF ok /\ mv[r] = "flagged" /\ ~once
                         THEN /\ d1' = "withheld" /\ once' = TRUE
                              /\ own' = IF Reforget THEN FALSE ELSE own
                              /\ last' = "not"
                         ELSE /\ UNCHANGED <<d1, once, own>>
                              /\ last' = IF ok THEN "not" ELSE "none"
                  /\ mv' = [mv EXCEPT ![r] = "none"]
                  /\ UNCHANGED <<verdict, knows, held, dies>>

\* The object restarts: `withheldKept` is gone, and every read half way is read again.
Restart == /\ dies < MaxDie /\ dies' = dies + 1
           /\ \E r \in Readers : rpc[r] \in RBusy
           /\ rpc' = [r \in Readers |-> IF rpc[r] \in RBusy THEN "idle" ELSE rpc[r]]
           /\ lock' = 0 /\ mv' = [r \in Readers |-> "none"] /\ once' = FALSE /\ own' = FALSE
           /\ last' = "none"
           /\ UNCHANGED <<verdict, d1, knows, held>>

Next == \/ Restart
        \/ \E r \in Readers : \/ Read(r) \/ Look(r) \/ Get(r) \/ Screen(r) \/ RecheckPut(r)
                              \/ MirrorGet(r) \/ ForgetRow(r) \/ ForgetVerdict(r) \/ MirrorWrite(r)

Spec == Init /\ [][Next]_vars

TypeOK == /\ verdict \in {"none", "flagged", "passed"} /\ d1 \in {"none", "withheld"}
          /\ \A r \in Readers : /\ rpc[r] \in RBusy \cup {"idle", "done"}
                                /\ knows[r] \in BOOLEAN
                                /\ held[r] \in {"none", "flagged", "passed"}
                                /\ mv[r] \in {"none", "flagged", "passed"}
          /\ lock \in Readers \cup {0} /\ once \in BOOLEAN /\ own \in BOOLEAN
          /\ last \in {"knew", "not", "none"} /\ dies \in 0..MaxDie

\* Once every read is done, and the last copy was of a read that knew the post, no row of it.
Settled == (\A r \in Readers : rpc[r] = "done") /\ last = "knew" => d1 = "none"
====
