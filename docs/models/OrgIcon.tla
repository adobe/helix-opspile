---- MODULE OrgIcon ----
(* A customer's icon: its file in the customer's knowledge base and `orgs.icon`, which writes of
   the file keep with it after their push, while the admin team's picker writes the column alone.
   src/orgicon.js and src/agent/kbwrite.js `writeKnowledge`; docs/STATE-MACHINES.md, "Customer's
   icon"; docs/models/README.md runs it.

   Writes of the file (`customer_icon`'s set or remove, the editor's Delete) run at once, each
   these steps, each one D1 statement or one call:
     ReadWas   orgIconBefore: SELECT orgs.icon                          (was), before the clone
     Push      writeKnowledge's push, a fast-forward: git puts them in one order, and a rejected
               one is applied again on the newer head. A delete of no file pushes nothing.
     ReadHead  headIcon: the icon file at the head of the repository    (h)
     Write     writeOrgIcon: with a file, UPDATE icon = its address WHERE icon IS NULL, or `was`,
               or a knowledge base's address; with none, UPDATE icon = NULL WHERE it is one
     Verify    headIcon again: the same, done; else ReadHead again (another write pushed)
     SyncFail  D1 or Artifacts failed after the push: storeIcon logs it, and stops
   The admin team's picker (POST /api/admin/orgs) writes the column once, at any time (AdminSet).
   Every write of the file pushes once, so the head moves at most once per write, and Verify sends
   a write back at most that often: below syncOrgIcon's SYNC_TRIES for up to four at once.

   Promises: once every write is done and none failed, and the admin team wrote nothing, the column
   is the address of the file at the head, or no knowledge base's when it has none; and an icon
   the admin team set after every write began is the column at the end, failures or not.

   Code (compared with this model; `npm run models -- --stamp OrgIcon` after comparing again):
     src/orgicon.js orgIconBefore b6816002
     src/orgicon.js headIcon 2ca2bd6d
     src/orgicon.js writeOrgIcon 433beb06
     src/orgicon.js syncOrgIcon 5a0afa23
*)
EXTENDS Naturals

CONSTANTS Writes,   \* writer -> the file it leaves at the head: "X", "Y", or "none" (a delete)
          Admin,    \* the admin team's picker writes the column once, at any time
          MaxFail,  \* syncs that fail, in all
          FixHead,  \* ReadHead reads the head, and Verify reads it again (not the write's own tree)
          FixWas    \* a file's Write replaces only no icon, `was`, or a knowledge base's

\* The bounds of the configurations: two writes of a picture and a delete, at once.
TwoSetsAndADelete == <<"X", "Y", "none">>

W == DOMAIN Writes
Url(v) == IF v = "X" THEN "kbX" ELSE "kbY"
IsKb(i) == i \in {"kbX", "kbY"}
Icons == {"W", "P", "none", "kbX", "kbY"}

VARIABLES head, icon, pc, was, h, fails, adminDone, adminAfter
vars == <<head, icon, pc, was, h, fails, adminDone, adminAfter>>

\* No file yet, and an icon the admin team set before: a domain's favicon.
Init == /\ head = "none" /\ icon = "W"
        /\ pc = [w \in W |-> "start"]
        /\ was = [w \in W |-> "none"] /\ h = [w \in W |-> "none"]
        /\ fails = 0 /\ adminDone = FALSE /\ adminAfter = FALSE

ReadWas(w) == /\ pc[w] = "start"
              /\ was' = [was EXCEPT ![w] = icon]
              /\ pc' = [pc EXCEPT ![w] = "push"]
              /\ UNCHANGED <<head, icon, h, fails, adminDone, adminAfter>>

Push(w) == /\ pc[w] = "push"
           /\ IF Writes[w] = "none" /\ head = "none"
                THEN /\ pc' = [pc EXCEPT ![w] = "done"] /\ UNCHANGED head   \* nothing to delete
                ELSE /\ head' = Writes[w] /\ pc' = [pc EXCEPT ![w] = "sync"]
           /\ UNCHANGED <<icon, was, h, fails, adminDone, adminAfter>>

ReadHead(w) == /\ pc[w] = "sync"
               /\ h' = [h EXCEPT ![w] = IF FixHead THEN head ELSE Writes[w]]
               /\ pc' = [pc EXCEPT ![w] = "write"]
               /\ UNCHANGED <<head, icon, was, fails, adminDone, adminAfter>>

Write(w) == /\ pc[w] = "write"
            /\ icon' = IF h[w] = "none"
                         THEN (IF IsKb(icon) THEN "none" ELSE icon)
                         ELSE (IF ~FixWas \/ icon = "none" \/ icon = was[w] \/ IsKb(icon)
                                 THEN Url(h[w]) ELSE icon)
            /\ pc' = [pc EXCEPT ![w] = "verify"]
            /\ UNCHANGED <<head, was, h, fails, adminDone, adminAfter>>

Verify(w) == /\ pc[w] = "verify"
             /\ pc' = [pc EXCEPT ![w] = IF ~FixHead \/ head = h[w] THEN "done" ELSE "sync"]
             /\ UNCHANGED <<head, icon, was, h, fails, adminDone, adminAfter>>

SyncFail(w) == /\ pc[w] \in {"sync", "write", "verify"} /\ fails < MaxFail
               /\ fails' = fails + 1
               /\ pc' = [pc EXCEPT ![w] = "done"]
               /\ UNCHANGED <<head, icon, was, h, adminDone, adminAfter>>

AdminSet == /\ Admin /\ ~adminDone
            /\ icon' = "P" /\ adminDone' = TRUE
            /\ adminAfter' = \A w \in W : pc[w] # "start"
            /\ UNCHANGED <<head, pc, was, h, fails>>

Next == \/ AdminSet
        \/ \E w \in W : ReadWas(w) \/ Push(w) \/ ReadHead(w) \/ Write(w) \/ Verify(w)
                        \/ SyncFail(w)

Spec == Init /\ [][Next]_vars

TypeOK == /\ head \in {"none", "X", "Y"} /\ icon \in Icons /\ fails \in 0..MaxFail
          /\ pc \in [W -> {"start", "push", "sync", "write", "verify", "done"}]

Quiet == \A w \in W : pc[w] = "done"

\* The column follows the file, whichever order the writes ran in.
FollowsHead == (Quiet /\ fails = 0 /\ ~adminDone)
                 => IF head = "none" THEN ~IsKb(icon) ELSE icon = Url(head)

\* What the admin team set after every write began stays.
AdminKept == (Quiet /\ adminDone /\ adminAfter) => icon = "P"
====
