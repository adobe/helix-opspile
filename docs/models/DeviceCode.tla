---- MODULE DeviceCode ----
(* A device sign-in of an MCP client, decided once and redeemed once: one row of `oauth_devices`
   (src/oauth.js), from a machine's start to its tokens. docs/STATE-MACHINES.md, "Device sign-in
   of an MCP client"; docs/models/README.md runs it.

   A machine starts it (Start: startDevice's INSERT) and polls. People type its code (Deciders: the
   person whose machine it is, and anyone else the code was sent to, or who has two tabs), and polls
   overlap (Pollers: a client that did not wait for its last answer; Others: polls by another client
   that got hold of the device code). Each step is one D1 statement:
     Look     devicePage, a code typed: SELECT the row, still undecided and in time; the question
              is shown. A code that finds none shows the page again, and changes nothing
     Decide   decideDevice: UPDATE approved, person WHERE approved IS NULL AND expires_at > now
              RETURNING; the answer reaches the person, or is lost after it was written (DecideLost:
              the request died), and they click again
     Again    decideDevice, when that wrote no row: SELECT the row this person decided, so that a
              second click says what the first one did; else the code is gone
     Read     redeemDevice: SELECT the row; another client's, one that ran out, one denied or not
              decided ends the poll there. It is one request with Take: one `now` for both
     Take     redeemDevice: DELETE WHERE client AND approved = 1 AND expires_at > now RETURNING; no
              row is no token
     Issue    issue: INSERT the tokens, for the person the DELETE returned
   A poll may die between Take and Issue (Die, MaxDie times in all, with DecideLost): the code is
   used up, and the machine starts again, as for an authorization code. The ten minutes run out
   at any step (Expire), and then the cron takes the row away (Prune: pruneOauth).

   The broken configurations take a guard away:
     DeviceCodeBroken.cfg         Once = FALSE: the UPDATE without `approved IS NULL`, as the page
                                  that showed the question already looked
     DeviceCodeBrokenRedeem.cfg   Returning = FALSE: tokens for the row Read found, whatever the
                                  DELETE says
     DeviceCodeBrokenExpiry.cfg   InTime = FALSE: Read and Take do not look at expires_at
     DeviceCodeBrokenLate.cfg     DecideInTime = FALSE: nor does the UPDATE
     DeviceCodeBrokenClient.cfg   OwnClient = FALSE: Read and Take do not look at the client

   Timing: none is assumed; the steps interleave in any order. A request's `now` is taken when it
   starts, so Take goes by the time Read did, ms before.

   Left out: `polled_at` (a poll of an undecided row writes it, and nothing else reads it: what a
   too early poll is told changes nothing here), the limits of DEVICE_LIMIT, the nonce that ties an
   answer to its question, and what becomes of the tokens ("Opspile OAuth codes and tokens").

   Promises:
     DecidedOnce   one answer is written, and only the person who gave it is told that it counts
     RedeemedOnce  one poll at most gets tokens
     OnlyApproved  tokens are for the person who approved, and there are none after a denial
     NoLate        no poll that began after the code ran out gets tokens, and nobody is told that
                   they approved one that had
     OnlyOwn       the client that started it gets the tokens, no other
     NotLost       a sign-in goes away in time only for its tokens: another client's poll does not
                   use it up

   Code (compared with this model; `npm run models -- --stamp DeviceCode` after comparing again):
     src/oauth.js startDevice d83e39a6
     src/oauth.js devicePage f2066c74
     src/oauth.js decideDevice cc497ff6
     src/oauth.js redeemDevice 604a9d23
     src/oauth.js issue 6fa481f4
     src/oauth.js pruneOauth 237f95e6
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Deciders,     \* people who type the code
          Pollers,      \* polls of the client that started it
          Others,       \* polls of another client
          MaxDie,       \* requests that die half way, in all
          Once,         \* the UPDATE asks for an undecided row
          Returning,    \* tokens only for a row the DELETE returned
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
                 /\ saw' = [saw EXCEPT ![p] = IF hit THEN row.person ELSE saw[p]]
                 /\ ppc' = [ppc EXCEPT ![p] = IF hit \/ ~Returning THEN "issue" ELSE "idle"]
           /\ UNCHANGED <<expired, dpc, told, began, tokens, deaths, writes, late>>

Issue(p) == /\ ppc[p] = "issue" /\ ppc' = [ppc EXCEPT ![p] = "idle"]
            /\ tokens' = [tokens EXCEPT ![p] = saw[p]]
            /\ UNCHANGED <<row, expired, dpc, told, began, saw, deaths, writes, late>>

Die(p) == /\ ppc[p] = "issue" /\ deaths < MaxDie
          /\ deaths' = deaths + 1 /\ ppc' = [ppc EXCEPT ![p] = "idle"]
          /\ UNCHANGED <<row, expired, dpc, told, began, saw, tokens, writes, late>>

Expire == /\ row.there /\ ~expired /\ expired' = TRUE
          /\ UNCHANGED <<row, dpc, told, ppc, began, saw, tokens, deaths, writes, late>>

Prune == /\ expired /\ row.there /\ row' = Absent
         /\ UNCHANGED <<expired, dpc, told, ppc, began, saw, tokens, deaths, writes, late>>

Next == \/ Start \/ Expire \/ Prune
        \/ \E d \in Deciders : \/ Look(d) \/ Again(d)
                               \/ \E a \in {"yes", "no"} : Decide(d, a) \/ DecideLost(d, a)
        \/ \E p \in Polls : Read(p) \/ Take(p) \/ Issue(p) \/ Die(p)

Spec == Init /\ [][Next]_vars

Answers == {None, "yes", "no"}
TypeOK == /\ row.there \in BOOLEAN /\ row.approved \in Answers
          /\ row.person \in Deciders \cup {None}
          /\ dpc \in [Deciders -> {"idle", "asked", "again", "done"}]
          /\ told \in [Deciders -> Answers \cup {"gone"}]
          /\ ppc \in [Polls -> {"idle", "take", "issue"}]
          /\ tokens \in [Polls -> Deciders \cup {None}] /\ deaths \in 0..MaxDie

Got == {p \in Polls : tokens[p] # None}

DecidedOnce == /\ Cardinality(writes) <= 1
               /\ \A d \in Deciders : told[d] \in {"yes", "no"} => <<d, told[d]>> \in writes
RedeemedOnce == Cardinality(Got) <= 1
OnlyApproved == \A p \in Got : <<tokens[p], "yes">> \in writes /\ <<tokens[p], "no">> \notin writes
NoLate == ~late /\ \A p \in Got : ~began[p]
OnlyOwn == Got \subseteq Pollers
NotLost == (writes # {} /\ ~row.there /\ ~expired /\ deaths = 0)
             => \E p \in Pollers : tokens[p] # None \/ ppc[p] = "issue"
====
