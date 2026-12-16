---- MODULE PortalConsolidation ----
(* Releasing an empty portal reservation to its verified-domain catch. One admin has the
   action open on one pending or approved request. One ordinary approval or decline can race
   it, as can a first post on the source and a change to eligibility. Routing in the inbox
   is checked before the call, not atomic with the portal. No other inbox configuration edits
   here. An earlier approval can still write the inbox stub after cleanup.

   Block: a second actor, suspension, revocation, audience or catch change invalidates the offer.
   Move: consolidationBatch rechecks the offer in the first write; its receipt guards all other
   writes in that D1 batch. A failure rolls back; a lost answer leaves the receipt. Retrying
   cannot claim the removed source again. Clean: retireReservation, also after a lost answer.
   StartPost: authorize admitted the original actor. Post: the first message batch creates the
   source channel only with its mapping (migration 0004, integration_channel), or rolls back.
   A send retried on the destination is not a post on the source.

   Code:
     src/portal/consolidate.js eligible f334c633
     src/portal/consolidate.js consolidationBatch 379b764d
     src/portal/consolidate.js consolidateAccess 6b92b1d8
     src/integrationrequests.js consolidateIntegration b0ffb210
     src/integrationrequests.js retireReservation 5954048d
     src/portal/integration.js provision f8209877
*)
EXTENDS Naturals
CONSTANTS CheckClaim, CheckPost
VARIABLES offer, state, blocked, post, stub, filing, unsafe
vars == <<offer, state, blocked, post, stub, filing, unsafe>>

Init == /\ offer \in {"pending", "approved"} /\ state = offer
        /\ post = "none" /\ blocked = FALSE /\ unsafe = FALSE
        /\ stub = TRUE /\ filing = (state = "pending")

Block == /\ ~blocked /\ blocked' = TRUE
         /\ UNCHANGED <<offer, state, post, stub, filing, unsafe>>

File == /\ filing /\ filing' = FALSE /\ stub' = TRUE
        /\ UNCHANGED <<offer, state, blocked, post, unsafe>>

Decide == /\ state = "pending" /\ ~filing /\ state' \in {"approved", "declined"}
          /\ UNCHANGED <<offer, blocked, post, stub, filing, unsafe>>

Eligible == state = offer /\ ~blocked /\ post # "written"
Move == /\ state # "moved" /\ (Eligible \/ ~CheckClaim)
        /\ state' = "moved" /\ unsafe' = ~Eligible
        /\ UNCHANGED <<offer, blocked, post, stub, filing>>

Clean == /\ state = "moved" /\ stub /\ stub' = FALSE
         /\ UNCHANGED <<offer, state, blocked, post, filing, unsafe>>

StartPost == /\ state = "approved" /\ post = "none" /\ post' = "authorized"
             /\ UNCHANGED <<offer, state, blocked, stub, filing, unsafe>>

Post == /\ post = "authorized"
        /\ post' = IF state = "moved" /\ CheckPost THEN "rolledBack" ELSE "written"
        /\ UNCHANGED <<offer, state, blocked, stub, filing, unsafe>>

Next == Block \/ File \/ Decide \/ Move \/ Clean \/ StartPost \/ Post
Spec == Init /\ [][Next]_vars
TypeOK == /\ state \in {"pending", "approved", "declined", "moved"}
          /\ post \in {"none", "authorized", "written", "rolledBack"}
          /\ <<blocked, stub, filing, unsafe>> \in [1..4 -> BOOLEAN]
Fresh == ~unsafe
NoHistoryMoved == state = "moved" => post # "written"
CleanupOnlyAfterMove == ~stub => state = "moved"
====
