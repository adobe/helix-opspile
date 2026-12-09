---- MODULE TeamMerge ----
(* Merging a team into another while another merge runs: src/teammerge.js `mergeTeams` over
   src/admin.js `applyRules` and the refile jobs (src/refile.js). docs/STATE-MACHINES.md, "Merged
   team"; docs/models/README.md runs it.

   Three teams, each with a person and a channel whose rule files it under the team, and the
   merges of `Merges` (from -> into) at once. Each merge runs these steps, each one D1 statement,
   batch or call:
     Check    SELECT both teams: one gone is a 404, and the merge is done
     Batch    statements(), one batch: the rules that name `from` name `into`, `from`'s members join
              `into` (INSERT ... SELECT ... JOIN teams t ON t.slug = into), `from`'s row goes and
              its members with it (ON DELETE CASCADE). With FixHolds, every statement holds only
              while `into` has its row (HOLDS)
     Gone     SELECT `from`: still there, the batch changed nothing (Gone, 409), and it is done
     Plan     applyRules plans after its write, with the rules then: every channel filed under
              `from` whose rule files it elsewhere is queued (`only`)
   A queued channel is re-filed under what its rule says when the job runs (Refile): a job reads
   the rules again (src/refile.js). A lost job is Refile.tla's (FixReplan), not this model's.

   Promises: nobody is left on no team (Placed), and once every merge is done and every job has
   run, every channel is filed under the team its rule names, a team that exists (Filed).

   Code (compared with this model; `npm run models -- --stamp TeamMerge` after comparing again):
     src/teammerge.js statements a22a825d
     src/teammerge.js mergeTeams 38e5492f
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Merges,   \* merge -> <<from, into>>
          FixHolds  \* the batch's statements hold only while `into` has its row

Teams == {"a", "b", "c"}
\* The bounds of the configurations: a into b, b into c, and a into b again, at once.
Chain == <<<<"a", "b">>, <<"b", "c">>, <<"a", "b">>>>

M == DOMAIN Merges
From(m) == Merges[m][1]
Into(m) == Merges[m][2]

VARIABLES exists, members, rule, filed, queued, pc
vars == <<exists, members, rule, filed, queued, pc>>

\* A person and a channel per team: p_a on a, channel a filed under a.
Init == /\ exists = [t \in Teams |-> TRUE]
        /\ members = [t \in Teams |-> {t}]
        /\ rule = [c \in Teams |-> c]
        /\ filed = [c \in Teams |-> c]
        /\ queued = {}
        /\ pc = [m \in M |-> "check"]

Check(m) == /\ pc[m] = "check"
            /\ pc' = [pc EXCEPT ![m] = IF exists[From(m)] /\ exists[Into(m)] THEN "batch" ELSE "done"]
            /\ UNCHANGED <<exists, members, rule, filed, queued>>

Batch(m) == LET f == From(m)
                i == Into(m)
                holds == ~FixHolds \/ exists[i]
            IN /\ pc[m] = "batch"
               /\ IF holds
                    THEN /\ rule' = [c \in Teams |-> IF rule[c] = f THEN i ELSE rule[c]]
                         \* The INSERT ... SELECT joins `into`'s row: none, no one joins.
                         /\ members' = [t \in Teams |->
                                          IF t = f THEN {}
                                          ELSE IF t = i /\ exists[i] THEN members[i] \cup members[f]
                                          ELSE members[t]]
                         /\ exists' = [exists EXCEPT ![f] = FALSE]
                    ELSE UNCHANGED <<rule, members, exists>>
               /\ pc' = [pc EXCEPT ![m] = "gone"]
               /\ UNCHANGED <<filed, queued>>

Gone(m) == /\ pc[m] = "gone"
           /\ pc' = [pc EXCEPT ![m] = IF exists[From(m)] THEN "done" ELSE "plan"]
           /\ UNCHANGED <<exists, members, rule, filed, queued>>

Plan(m) == /\ pc[m] = "plan"
           /\ queued' = queued \cup {c \in Teams : filed[c] = From(m) /\ rule[c] # filed[c]}
           /\ pc' = [pc EXCEPT ![m] = "done"]
           /\ UNCHANGED <<exists, members, rule, filed>>

Refile(c) == /\ c \in queued
             /\ filed' = [filed EXCEPT ![c] = rule[c]]
             /\ queued' = queued \ {c}
             /\ UNCHANGED <<exists, members, rule, pc>>

Next == \/ \E m \in M : Check(m) \/ Batch(m) \/ Gone(m) \/ Plan(m)
        \/ \E c \in Teams : Refile(c)

Spec == Init /\ [][Next]_vars

TypeOK == /\ exists \in [Teams -> BOOLEAN]
          /\ members \in [Teams -> SUBSET Teams]
          /\ rule \in [Teams -> Teams] /\ filed \in [Teams -> Teams]
          /\ queued \subseteq Teams
          /\ pc \in [M -> {"check", "batch", "gone", "plan", "done"}]

\* Everyone is on a team that exists, at every step.
Placed == \A p \in Teams : \E t \in Teams : exists[t] /\ p \in members[t]

Quiet == (\A m \in M : pc[m] = "done") /\ queued = {}

\* At rest, every channel is where its rule says, under a team that exists.
Filed == Quiet => \A c \in Teams : filed[c] = rule[c] /\ exists[rule[c]]
====
