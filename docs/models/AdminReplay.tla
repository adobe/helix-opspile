---- MODULE AdminReplay ----
(* An unmentioned admin-bot command filed for its author, at most once: `replayAdminCommand` in
   src/adminreplay.js, which the normalizer runs for every Teams message it files (processKey).
   docs/STATE-MACHINES.md, "Replayed admin-bot command"; `npm run models` checks it.

   One message, delivered to the normalizer several times (Deliveries): its pile-1 object again (a
   queue job delivered twice, or at once in two batches), a replay of the channel, and its edits,
   which are new objects of the same Teams message id. Each delivery, as the code is (Late = FALSE,
   Guard = "conflict"):
     Claim    claimReplay: INSERT the row, status 'claimed', ON CONFLICT DO NOTHING; a delivery
              that wrote no row (changes = 0) stops
     Submit   env.TEAMS_ADMIN.submit: admin-bot files it (`filings`), and the call answers, or
              throws (before or after it took effect: here after, the worse case)
     Settle   settleReplay: UPDATE status 'filed' (or 'refused') when it answered, 'unknown' when
              it threw, WHERE status = 'claimed'
   The checks before the claim (the parse, the mention, the bot of the team, its answer in the
   thread) are reads of things a delivery does not change, and left out. A delivery dies between
   two steps (`Die`: the isolate goes, or a D1 statement fails with D1 overloaded and the job
   throws), MaxDie times in all, and the queue delivers it again from the start.

   The broken configurations take a guard away:
     AdminReplayBroken.cfg      Guard = "read": SELECT whether a row is there, then INSERT OR
                                REPLACE, two steps; two deliveries at once both find none
     AdminReplayBrokenLate.cfg  Late: the row is written after the call, as the code would that
                                only records what it did; a delivery that dies between the two
                                is delivered again and files again

   Timing: none is modelled; the steps interleave in any order.

   Promises:
     AtMostOnce   admin-bot files the message at most once, however often it is delivered.
     Recorded     the row says filed only of a message that was.
     Settled      once no delivery runs, a claim is settled, unless a delivery died after it
                  claimed (it stays 'claimed': it is not filed again, at the price of none).

   Code (compared with this model; `npm run models -- --stamp AdminReplay` after comparing):
     src/adminreplay.js claimReplay 1d0032b3
     src/adminreplay.js settleReplay 1c9fb4f1
     src/adminreplay.js replayAdminCommand 5e3f8393
*)
EXTENDS Naturals

CONSTANTS Deliveries, \* deliveries of the message: again, a replay, an edit
          MaxDie,     \* deliveries that die half way, in all
          Guard,      \* the claim: "conflict" (INSERT ON CONFLICT DO NOTHING), "read" (SELECT,
                      \* then INSERT OR REPLACE)
          Late        \* the row is written after the call

VARIABLES row, filings, pc, threw, deaths, cut
vars == <<row, filings, pc, threw, deaths, cut>>

Busy == {"read", "claim", "submit", "settle", "look"}

Init == /\ row = "none" /\ filings = 0
        /\ pc = [d \in Deliveries |-> "idle"]
        /\ threw = [d \in Deliveries |-> FALSE]
        /\ deaths = 0 /\ cut = FALSE

First == IF Late THEN "look" ELSE IF Guard = "read" THEN "read" ELSE "claim"

\* The normalizer takes the delivery (again, after it died).
Start(d) == /\ pc[d] = "idle" /\ pc' = [pc EXCEPT ![d] = First]
            /\ UNCHANGED <<row, filings, threw, deaths, cut>>

\* Guard = "read": the SELECT before the INSERT.
Read(d) == /\ pc[d] = "read"
           /\ pc' = [pc EXCEPT ![d] = IF row = "none" THEN "claim" ELSE "done"]
           /\ UNCHANGED <<row, filings, threw, deaths, cut>>

\* claimReplay. With Guard = "read", INSERT OR REPLACE: it always writes.
Claim(d) == /\ pc[d] = "claim"
            /\ IF Guard = "conflict" /\ row # "none"
                 THEN pc' = [pc EXCEPT ![d] = "done"] /\ UNCHANGED row
                 ELSE /\ row' = "claimed"
                      /\ pc' = [pc EXCEPT ![d] = IF Late THEN "settle" ELSE "submit"]
            /\ UNCHANGED <<filings, threw, deaths, cut>>

\* Late: what the code would check instead of a claim, the row, read before the call.
Look(d) == /\ pc[d] = "look"
           /\ pc' = [pc EXCEPT ![d] = IF row = "none" THEN "submit" ELSE "done"]
           /\ UNCHANGED <<row, filings, threw, deaths, cut>>

\* TEAMS_ADMIN.submit: admin-bot files it; the call answers or throws.
Submit(d) == /\ pc[d] = "submit" /\ filings' = filings + 1
             /\ \E t \in BOOLEAN : threw' = [threw EXCEPT ![d] = t]
             /\ pc' = [pc EXCEPT ![d] = IF Late THEN "claim" ELSE "settle"]
             /\ UNCHANGED <<row, deaths, cut>>

\* settleReplay: UPDATE … WHERE status = 'claimed'.
Settle(d) == /\ pc[d] = "settle" /\ pc' = [pc EXCEPT ![d] = "done"]
             /\ row' = IF row = "claimed" THEN (IF threw[d] THEN "unknown" ELSE "filed") ELSE row
             /\ UNCHANGED <<filings, threw, deaths, cut>>

\* A delivery dies half way; the queue delivers it again.
Die(d) == /\ pc[d] \in Busy /\ deaths < MaxDie
          /\ deaths' = deaths + 1
          /\ cut' = (cut \/ pc[d] \in {"submit", "settle"})
          /\ pc' = [pc EXCEPT ![d] = "idle"]
          /\ UNCHANGED <<row, filings, threw>>

Next == \E d \in Deliveries : Start(d) \/ Read(d) \/ Claim(d) \/ Look(d) \/ Submit(d)
                              \/ Settle(d) \/ Die(d)

Spec == Init /\ [][Next]_vars

TypeOK == /\ row \in {"none", "claimed", "filed", "unknown"}
          /\ filings \in 0..3 /\ deaths \in 0..MaxDie

AtMostOnce == filings <= 1
Recorded == row = "filed" => filings = 1
Quiet == \A d \in Deliveries : pc[d] \in {"idle", "done"}
Settled == Quiet /\ row = "claimed" => cut
====
