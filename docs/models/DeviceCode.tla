---- MODULE DeviceCode ----
(* A device sign-in of an MCP client, decided once and redeemed once: one row of `oauth_devices`
   (src/oauth.js), from a machine's start to its tokens. docs/STATE-MACHINES.md, "Device sign-in
   of an MCP client"; docs/models/README.md runs it.

   A machine starts it (Start: startDevice's INSERT) and polls. People type its code (Deciders: the
   person whose machine it is, and anyone else the code was sent to, or who has two tabs), and polls
   overlap (Pollers: a client that did not wait for its last answer; Others: polls by another client
   that got hold of the device code). Each step is one request to D1, a statement or a batch, which
   D1 runs as one transaction:
     Look     devicePage, a code typed: SELECT the row, still undecided and in time; the question
              is shown. A code that finds none shows the page again, and changes nothing
     Decide   decideDevice: UPDATE approved, person WHERE approved IS NULL AND expires_at > now
              RETURNING, and before it, in the batch, an approval's connection INSERTed from the
              same row under the same conditions; the answer reaches the person, or is lost after
              it was written (DecideLost: the request died), and they click again
     Again    decideDevice, when that wrote no row: SELECT the row this person decided, so that a
              second click says what the first one did; else the code is gone
     Read     redeemDevice: SELECT the row; another client's, one that ran out, one denied or not
              decided ends the poll there. It is one request with Take: one `now` for both
     Take     redeem: INSERT the tokens for the person of the row WHERE client AND approved = 1 AND
              expires_at > now, and DELETE that row; no row is no token
   The ten minutes run out at any step (Expire), and then the cron takes the row away (Prune:
   pruneOauth).

   The broken configurations take a guard away:
     DeviceCodeBroken.cfg         Once = FALSE: the UPDATE without `approved IS NULL`, as the page
                                  that showed the question already looked
     DeviceCodeBrokenRedeem.cfg   Returning = FALSE: tokens for the row Read found, whether it is
                                  still there or not
     DeviceCodeBrokenExpiry.cfg   InTime = FALSE: Read and Take do not look at expires_at
     DeviceCodeBrokenLate.cfg     DecideInTime = FALSE: nor does the UPDATE
     DeviceCodeBrokenClient.cfg   OwnClient = FALSE: Read and Take do not look at the client

   Timing: none is assumed; the steps interleave in any order. A request's `now` is taken when it
   starts, so Take goes by the time Read did, ms before.

   Left out: `polled_at` (a poll of an undecided row writes it, and nothing else reads it: what a
   too early poll is told changes nothing here), the limits of DEVICE_LIMIT, the nonce that ties an
   answer to its question, and what becomes of the tokens and of an approval its person takes back
   (AgentConnection.tla).

   Promises:
     DecidedOnce   one answer is written, and only the person who gave it is told that it counts
     RedeemedOnce  one poll at most gets tokens
     OnlyApproved  tokens are for the person who approved, and there are none after a denial
     NoLate        no poll that began after the code ran out gets tokens, and nobody is told that
                   they approved one that had
     OnlyOwn       the client that started it gets the tokens, no other
     NotLost       a sign-in goes away in time only for its tokens: neither another client's poll
                   nor one that dies uses it up

   Code (compared with this model; `npm run models -- --stamp DeviceCode` after comparing again):
     src/oauth.js startDevice d83e39a6
     src/oauth.js devicePage f2066c74
     src/oauth.js decideDevice 475a68c2
     src/oauth.js redeemDevice 684da14a
     src/oauth.js redeem 94312aec
     src/oauth.js pruneOauth d988b9da
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Deciders,     \* people who type the code
          Pollers,      \* polls of the client that started it
          Others,       \* polls of another client
          MaxDie,       \* answers written, and lost
          Once,         \* the UPDATE asks for an undecided row
          Returning,    \* tokens only for a row that is still there
          InTime,       \* a poll looks at expires_at
          DecideInTime, \* the UPDATE does
          OwnClient     \* a poll looks at the client

Polls == Pollers \cup Others
None == "none"

VARIABLES row, expired, dpc, told, ppc, began, saw, tokens, deaths, writes, late
vars == <<row, expired, dpc, told, ppc, began, saw, tokens, deaths, writes, late>>

Absent == [there |-> FALSE, approved |-> None, person |-> None]

Init == /\ row = Absent /\ expired = FALSE
        /\ dpc = [d \in Deciders |-> "idle"] /\ told = [d \in Deciders |-> None]
        /\ ppc = [p \in Polls |-> "idle"]
        /\ began = [p \in Polls |-> FALSE]        \* the code had run out when the poll began
        /\ saw = [p \in Polls |-> None]           \* whom its tokens would be for
        /\ tokens = [p \in Polls |-> None]        \* whom its tokens are for
        /\ deaths = 0
        /\ writes = {}                            \* the answers written, by whom
        /\ late = FALSE                           \* one was, after the code ran out

Start == /\ writes = {} /\ ~row.there /\ ~expired
         /\ row' = [Absent EXCEPT !.there = TRUE]
         /\ UNCHANGED <<expired, dpc, told, ppc, began, saw, tokens, deaths, writes, late>>

Look(d) == /\ dpc[d] = "idle"
           /\ row.there /\ row.approved = None /\ ~expired
           /\ dpc' = [dpc EXCEPT ![d] = "asked"]
           /\ UNCHANGED <<row, expired, told, ppc, began, saw, tokens, deaths, writes, late>>

Matches == /\ row.there /\ (Once => row.approved = None) /\ (DecideInTime => ~expired)
Written(d, a) == /\ row' = [row EXCEPT !.approved = a, !.person = d]
                 /\ writes' = writes \cup {<<d, a>>}
                 /\ late' = (late \/ expired)

Decide(d, a) == /\ dpc[d] = "asked"
                /\ IF Matches
                     THEN /\ Written(d, a)
                          /\ told' = [told EXCEPT ![d] = a] /\ dpc' = [dpc EXCEPT ![d] = "done"]
                     ELSE /\ dpc' = [dpc EXCEPT ![d] = "again"]
                          /\ UNCHANGED <<row, told, writes, late>>
                /\ UNCHANGED <<expired, ppc, began, saw, tokens, deaths>>

\* Written, but the person never hears of it: they click again, the same answer or the other.
DecideLost(d, a) == /\ dpc[d] = "asked" /\ deaths < MaxDie /\ Matches
                    /\ Written(d, a) /\ deaths' = deaths + 1
                    /\ UNCHANGED <<expired, dpc, told, ppc, began, saw, tokens>>

Again(d) == /\ dpc[d] = "again" /\ dpc' = [dpc EXCEPT ![d] = "done"]
            /\ told' = [told EXCEPT ![d] = IF row.there /\ row.person = d THEN row.approved
                                           ELSE "gone"]
            /\ UNCHANGED <<row, expired, ppc, began, saw, tokens, deaths, writes, late>>

Mine(p) == OwnClient => p \in Pollers

\* A poll that ends here (not decided, denied, run out, unknown) may come again: it stays idle.
Read(p) == /\ ppc[p] = "idle" /\ tokens[p] = None
           /\ row.there /\ Mine(p) /\ (InTime => ~expired) /\ row.approved = "yes"
           /\ ppc' = [ppc EXCEPT ![p] = "take"]
           /\ began' = [began EXCEPT ![p] = expired]
           /\ saw' = [saw EXCEPT ![p] = row.person]
           /\ UNCHANGED <<row, expired, dpc, told, tokens, deaths, writes, late>>

Take(p) == /\ ppc[p] = "take"
           /\ LET hit == row.there /\ row.approved = "yes"
              IN /\ row' = IF hit THEN Absent ELSE row
                 /\ tokens' = [tokens EXCEPT ![p] = IF hit THEN row.person
                                                    ELSE IF Returning THEN None ELSE saw[p]]
                 /\ ppc' = [ppc EXCEPT ![p] = "idle"]
           /\ UNCHANGED <<expired, dpc, told, began, saw, deaths, writes, late>>

Expire == /\ row.there /\ ~expired /\ expired' = TRUE
          /\ UNCHANGED <<row, dpc, told, ppc, began, saw, tokens, deaths, writes, late>>

Prune == /\ expired /\ row.there /\ row' = Absent
         /\ UNCHANGED <<expired, dpc, told, ppc, began, saw, tokens, deaths, writes, late>>

Next == \/ Start \/ Expire \/ Prune
        \/ \E d \in Deciders : \/ Look(d) \/ Again(d)
                               \/ \E a \in {"yes", "no"} : Decide(d, a) \/ DecideLost(d, a)
        \/ \E p \in Polls : Read(p) \/ Take(p)

Spec == Init /\ [][Next]_vars

Answers == {None, "yes", "no"}
TypeOK == /\ row.there \in BOOLEAN /\ row.approved \in Answers
          /\ row.person \in Deciders \cup {None}
          /\ dpc \in [Deciders -> {"idle", "asked", "again", "done"}]
          /\ told \in [Deciders -> Answers \cup {"gone"}]
          /\ ppc \in [Polls -> {"idle", "take"}]
          /\ tokens \in [Polls -> Deciders \cup {None}] /\ deaths \in 0..MaxDie

Got == {p \in Polls : tokens[p] # None}

DecidedOnce == /\ Cardinality(writes) <= 1
               /\ \A d \in Deciders : told[d] \in {"yes", "no"} => <<d, told[d]>> \in writes
RedeemedOnce == Cardinality(Got) <= 1
OnlyApproved == \A p \in Got : <<tokens[p], "yes">> \in writes /\ <<tokens[p], "no">> \notin writes
NoLate == ~late /\ \A p \in Got : ~began[p]
OnlyOwn == Got \subseteq Pollers
NotLost == (writes # {} /\ ~row.there /\ ~expired) => \E p \in Pollers : tokens[p] # None
====
