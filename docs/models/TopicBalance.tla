---- MODULE TopicBalance ----
(* The balance engine's proposals, map after map: one proposal (one `key`) that each weekly map's
   balance may make, a person dismissing it, a split or a merge of its paths opening and closing,
   and the job of a map delivered again, all at once, two maps' jobs at once too.
   src/topicbalance.js `balanceMap` (its read of the map before's proposals, `previousBalance`, and its batch, the
   state decided by BALANCE_STATE), `planBalance` (`again`) and `dismissBalance`.
   docs/STATE-MACHINES.md, "Topic balance"; docs/models/README.md runs it. What the prepared
   decisions' cron does with a `proposed` row is its own model's: this one checks what it may pick.

   D1 has the proposal's row of each map (`row[m]`: none, once, waiting, no, proposed, stale; gone
   once a later map's batch deleted the maps before the previous one), the maps whose balance ran
   (`runs`, topic_balance_runs, a map that proposed nothing too), the dismissal (`dismissed`,
   topic_balance_dismissed, kept for good) and whether a split or a merge of its paths is open
   (`open`: OPEN_SPLIT, a draft under it, an open `topic_merges` row; it opens and closes with
   writes this model does not follow).
     Build(m)   map m inserted (topic_maps); maps are built one after the other, but their split
                jobs, and so their balances, may run at once and in any order.
     BRead(m)   balanceMap's read: the map before's rows (`previousBalance`), so whether it made
                the proposal (`again`, planBalance: its key there, a split's parts at MATCH), and,
                for ~FixBatch and ~FixOpen, whether it is dismissed and open, as read.
     BStore(m)  its batch: the rows of the maps before m - 1 deleted, m recorded in `runs`, with
                FixStale the older maps' proposed rows made stale, and, where the map makes the
                proposal (a map may balance cleanly and make none), the row `INSERT OR IGNORE` by
                map and key: stale (a newer map ran, FixStale), no (dismissed), waiting (open),
                once (not again), proposed. With
                FixBatch dismissed, with FixOpen open, is decided in the batch (BALANCE_STATE),
                else as read.
                With ~FixAgain a proposal is proposed on first sight.
     Redeliver(m) the job delivered again after its batch (the split's report not written yet):
                read and stored again, at most MaxRedeliver times in all.
     Dismiss    a person, POST /api/topics/balance/dismiss: while a row of it exists, one batch
                keeps the dismissal and, with FixRows, turns its rows no. One who may not change
                the areas of its paths' teams is refused before it, and writes nothing.
     Open/Close a split or a merge of its paths opens, or closes.

   Timing: none assumed; every step may land between any two others.

   Promises: no row is proposed once its key is dismissed (NoDismissedProposed); none is stored
   proposed while a split or a merge of its paths is open (NotWhileOpen); one is proposed only
   after the map before made it too (TwoMaps); and no row is proposed once a newer map balanced,
   whatever it proposed (NewestStands): what the cron picks is the newest map's or nothing.

   Code (compared with this model; `npm run models -- --stamp TopicBalance` after comparing again):
     src/topicbalance.js balanceMap eb61d9cb
     src/topicbalance.js previousBalance ada0ce3f
     src/topicbalance.js planBalance d9fc8811
     src/topicbalance.js BALANCE_STATE bbf3859f
     src/topicbalance.js dismissBalance ea8d22ba
*)
EXTENDS Naturals, TLC

CONSTANTS MaxMaps,      \* maps built, each proposing it
          MaxRedeliver, \* jobs delivered again, in all
          FixBatch,     \* dismissed decided in the batch, not from the read before it
          FixOpen,      \* ... and open too
          FixRows,      \* a dismissal turns the proposal's rows no
          FixAgain,     \* proposed only when the map before made it too
          FixStale      \* a newer map's balance leaves no older map's row proposed

M == 1..MaxMaps
Stored == {"once", "waiting", "no", "proposed", "stale"}

VARIABLES newest, row, bpc, rprev, rdis, ropen, dismissed, open, redo, made, badOpen, runs
vars == <<newest, row, bpc, rprev, rdis, ropen, dismissed, open, redo, made, badOpen, runs>>
reads == <<rprev, rdis, ropen>>

Init == /\ newest = 0 /\ row = [m \in M |-> "none"] /\ bpc = [m \in M |-> "idle"]
        /\ rprev = [m \in M |-> FALSE] /\ rdis = [m \in M |-> FALSE]
        /\ ropen = [m \in M |-> FALSE]
        /\ dismissed = FALSE /\ open = FALSE /\ redo = 0
        /\ made = [m \in M |-> FALSE] /\ badOpen = FALSE /\ runs = {}

Build(m) == /\ newest = m - 1
            /\ newest' = m
            /\ UNCHANGED <<row, bpc, reads, dismissed, open, redo, made, badOpen, runs>>

BRead(m) == /\ bpc[m] = "idle" /\ newest >= m
            /\ rprev' = [rprev EXCEPT ![m] = m > 1 /\ row[m - 1] \in Stored]
            /\ rdis' = [rdis EXCEPT ![m] = dismissed]
            /\ ropen' = [ropen EXCEPT ![m] = open]
            /\ bpc' = [bpc EXCEPT ![m] = "store"]
            /\ UNCHANGED <<newest, row, dismissed, open, redo, made, badOpen, runs>>

BStore(m) == /\ bpc[m] = "store"
             /\ \E makes \in BOOLEAN :
                LET dis == IF FixBatch THEN dismissed ELSE rdis[m]
                    opn == IF FixOpen THEN open ELSE ropen[m]
                    again == IF FixAgain THEN rprev[m] ELSE TRUE
                    newer == FixStale /\ \E j \in runs : j > m
                    state == IF newer THEN "stale" ELSE IF dis THEN "no"
                             ELSE IF opn THEN "waiting"
                             ELSE IF ~again THEN "once" ELSE "proposed"
                    fresh == makes /\ row[m] = "none"
                IN /\ row' = [j \in M |-> IF j = m /\ fresh THEN state
                                        ELSE IF j < m - 1 /\ row[j] # "none" THEN "gone"
                                        ELSE IF FixStale /\ j < m /\ row[j] = "proposed"
                                          THEN "stale"
                                        ELSE row[j]]
                   /\ made' = [made EXCEPT ![m] = made[m] \/ makes]
                   /\ runs' = runs \cup {m}
                   /\ badOpen' = (badOpen \/ (fresh /\ state = "proposed" /\ open))
             /\ bpc' = [bpc EXCEPT ![m] = "done"]
             /\ rprev' = [rprev EXCEPT ![m] = FALSE] /\ rdis' = [rdis EXCEPT ![m] = FALSE]
             /\ ropen' = [ropen EXCEPT ![m] = FALSE]
             /\ UNCHANGED <<newest, dismissed, open, redo>>

Redeliver(m) == /\ bpc[m] = "done" /\ redo < MaxRedeliver
                /\ bpc' = [bpc EXCEPT ![m] = "idle"] /\ redo' = redo + 1
                /\ UNCHANGED <<newest, row, reads, dismissed, open, made, badOpen, runs>>

Dismiss == /\ ~dismissed /\ \E m \in M : row[m] \in Stored
           /\ dismissed' = TRUE
           /\ row' = IF FixRows THEN [m \in M |-> IF row[m] \in Stored THEN "no" ELSE row[m]]
                     ELSE row
           /\ UNCHANGED <<newest, bpc, reads, open, redo, made, badOpen, runs>>

Toggle == /\ open' = ~open
          /\ UNCHANGED <<newest, row, bpc, reads, dismissed, redo, made, badOpen, runs>>

Next == \/ \E m \in M : Build(m) \/ BRead(m) \/ BStore(m) \/ Redeliver(m)
        \/ Dismiss \/ Toggle

Spec == Init /\ [][Next]_vars

TypeOK == /\ newest \in 0..MaxMaps
          /\ row \in [M -> {"none", "gone"} \cup Stored]
          /\ bpc \in [M -> {"idle", "store", "done"}]
          /\ redo \in 0..MaxRedeliver

\* No row is proposed once its key is dismissed: the prepared decisions' cron picks none.
NoDismissedProposed == dismissed => \A m \in M : row[m] # "proposed"

\* No row is stored proposed while a split or a merge of its paths is open.
NotWhileOpen == ~badOpen

\* No row is proposed once a newer map balanced, whatever that map proposed.
NewestStands == \A m \in M : row[m] = "proposed" => ~\E j \in runs : j > m

\* A row is proposed only after the map before made the proposal too.
TwoMaps == \A m \in M : row[m] = "proposed" => m > 1 /\ made[m - 1]
====
