---- MODULE TopicDecision ----
(* A decision the cron prepares for the Topics page: the agent of a proposal's knowledge base is
   asked about it, in a session that writes nothing, and its answer is kept for a person, who
   applies or dismisses it.
   src/topicdecisions.js `runDecisions` (with `dueDecisions`, `startDecision` and `submit`),
   `sweepDecisions`, `preparedDecisions` (`sameProposal`) and `decideProposal`;
   src/agent/topicdecision.js `topicDecision` (the session and its prompt, once: pi-durable-extras'
   `dreams`, as DreamStart.tla checks it) and `recordDecision` (prepare_decision's write).
   docs/STATE-MACHINES.md, "Topic decisions"; `npm run models` checks it.

   One proposal's subject (a technology of the catalog, a balance proposal's key), of version
   `pv`: a proposal that changed (the next map's threads moved past MATCH, the catalog entry it is
   about was edited, a balance proposal's paths) is a new version, which no row of an older one
   stands for (`sameProposal`).
   Cron runs, two at once, MaxRounds in all, each:
     Begin      the sweep's list: the open rows
     Sweep      one of them: not taken, asked again (the agent takes it, or does not answer: kept
                as its error); taken, its session settled without an answer (`unanswered`), or
                open too long (`timeout`): ended, a failure; or still running, left as it is
     Check      `dueDecisions`, after the sweep: the proposal is still proposed, no row of its
                subject is open, none of its version is done or decided, and (with Retry) a
                failed one does not count as asked; what it read: the newest row (`seen`) and the
                version
     Start      with Guard, `startDecision`: the row inserted in one statement with the check that
                the subject has no open row and none newer than `seen`. Without Guard, the check
                and the insert are two statements, as a SELECT before an INSERT
     Submit     the new row handed to the agent, which takes it or does not answer
     Die        the run dies at any step: what it did stays
   The session, once a row is taken:
     Answer     prepare_decision: with Cond, `recordDecision`'s one statement, the answer and the
                row's end only while it is open; without it, written whatever the row is (a late
                answer over a timeout)
   The proposal:
     Change     it changes (a new version): the map moving on, a person's edit of the catalog
     Drop       the newest map proposes it no more
   Two people (two tabs), each:
     Look       the page shows a prepared change: a done row of the proposal's version
                (`preparedDecisions`), while it is proposed and nobody decided it
     DCheck     `decideProposal`'s reads: with Fresh, refused (a 409) unless the row seen is
                still the proposal's prepared change (`at`) and the proposal still proposed; the
                version it read
     DClaim     `claim`: with OneClaim, in one statement, only while nobody decided or holds it;
                with Fresh, in the same statement, only while no newer map proposes the catalog's
                changes (Change and Drop stand for a newer map: a person's edit of the catalog
                between the reads and the write is the write's to refuse, create-only and from
                the blob it read); else decided as it is

   Timing: none assumed. RETRY_MS (the wait before a failed proposal is asked again) only delays a
   start, and is left out; so is CLAIM_MS (a dead apply's claim taken again: the apply's writes
   are create-only and from the blob it read, so a second one is a conflict).

   Promises: at most one open row of a subject (OneOpen); at most one prepared change of a version
   of the proposal, and none from a failure (OnePrepared); a person applies only the change of
   the proposal as it is (Fresh); one decision of it (OneDecision); and, once every run is done,
   one began after the last failure or change and no row of an older version is still open, the
   proposal is prepared or being prepared (AllIn).

   Code (compared with this model; `npm run models -- --stamp TopicDecision` after comparing):
     src/topicdecisions.js runDecisions 56956cac
     src/topicdecisions.js dueDecisions c716b7f5
     src/topicdecisions.js startDecision 7c3690a4
     src/topicdecisions.js submit d424f782
     src/topicdecisions.js sweepDecisions 88fef98c
     src/topicdecisions.js sameProposal d1949eda
     src/topicdecisions.js preparedDecisions 33411f81
     src/topicdecisions.js decideProposal 80310cfe
     src/topicdecisions.js claim f08d8bfb
     src/agent/topicdecision.js topicDecision deac0471
     src/agent/topicdecision.js recordDecision e33d1cf8
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs,       \* cron runs at once
          People,     \* people (tabs) deciding at once
          MaxRounds,  \* cron runs in all
          MaxFail,    \* failures in all: an ask not answered, a run that dies, a timeout
          MaxVer,     \* versions of the proposal
          Guard,      \* the row inserted with the check of its subject, in one statement
          Cond,       \* the answer written only while the row is open
          Retry,      \* a failed row does not count as the proposal asked
          Fresh,      \* a decision checks that what was seen is still the prepared change
          OneClaim    \* a decision takes its claim conditionally

MaxRows == 3
Rows == 1..MaxRows
States == {"none", "open", "done", "failed"}

VARIABLES st, rv, sub, n, pv, present,
          pc, todo, seen, sver, mine, rounds, fails, owed,
          ppc, looked, lv, decided, decisions, bad
vars == <<st, rv, sub, n, pv, present, pc, todo, seen, sver, mine, rounds, fails, owed,
          ppc, looked, lv, decided, decisions, bad>>

Init == /\ st = [r \in Rows |-> "none"] /\ rv = [r \in Rows |-> 0]
        /\ sub = [r \in Rows |-> FALSE] /\ n = 0 /\ pv = 1 /\ present = TRUE
        /\ pc = [p \in Runs |-> "idle"] /\ todo = [p \in Runs |-> {}]
        /\ seen = [p \in Runs |-> 0] /\ sver = [p \in Runs |-> 0] /\ mine = [p \in Runs |-> 0]
        /\ rounds = 0 /\ fails = 0 /\ owed = FALSE
        /\ ppc = [x \in People |-> "idle"] /\ looked = [x \in People |-> 0]
        /\ lv = [x \in People |-> 0]
        /\ decided = FALSE /\ decisions = 0 /\ bad = FALSE

Rowv == <<st, rv, sub, n>>
Prop == <<pv, present>>
Cron == <<pc, todo, seen, sver, mine, rounds, fails, owed>>
Person == <<ppc, looked, lv, decided, decisions, bad>>

Open == {r \in 1..n : st[r] = "open"}
\* The proposal's prepared change: a done row of its version (sameProposal).
Prepared == {r \in 1..n : st[r] = "done" /\ rv[r] = pv}

\* A failure: counted, and owed a run after it.
Fail == fails' = fails + 1 /\ owed' = TRUE

Begin(p) == /\ pc[p] \in {"idle", "done"} /\ rounds < MaxRounds
            /\ rounds' = rounds + 1 /\ owed' = FALSE
            /\ pc' = [pc EXCEPT ![p] = "sweep"] /\ todo' = [todo EXCEPT ![p] = Open]
            /\ UNCHANGED <<Rowv, Prop, seen, sver, mine, fails, Person>>

\* The agent asked: it takes the row, or does not answer (kept open, with the error).
Ask(r) == \/ sub' = [sub EXCEPT ![r] = TRUE] /\ UNCHANGED <<fails, owed>>
          \/ fails < MaxFail /\ Fail /\ UNCHANGED sub

Sweep(p) == /\ pc[p] = "sweep" /\ todo[p] # {}
            /\ \E r \in todo[p] :
                 /\ todo' = [todo EXCEPT ![p] = @ \ {r}]
                 /\ IF st[r] # "open" THEN UNCHANGED <<st, sub, fails, owed>>
                    ELSE IF ~sub[r]
                      THEN \/ Ask(r) /\ UNCHANGED st
                           \/ fails < MaxFail /\ Fail /\ st' = [st EXCEPT ![r] = "failed"]
                              /\ UNCHANGED sub
                      ELSE \/ UNCHANGED <<st, sub, fails, owed>>
                           \/ fails < MaxFail /\ Fail /\ st' = [st EXCEPT ![r] = "failed"]
                              /\ UNCHANGED sub
            /\ UNCHANGED <<rv, n, Prop, pc, seen, sver, mine, rounds, Person>>

SweepDone(p) == /\ pc[p] = "sweep" /\ todo[p] = {}
                /\ pc' = [pc EXCEPT ![p] = "check"]
                /\ UNCHANGED <<Rowv, Prop, todo, seen, sver, mine, rounds, fails, owed, Person>>

\* dueDecisions, of what the run reads now.
Due == /\ present /\ ~decided /\ Open = {}
       /\ ~\E r \in 1..n : rv[r] = pv /\ (st[r] = "done" \/ (~Retry /\ st[r] = "failed"))

Check(p) == /\ pc[p] = "check"
            /\ IF Due
                 THEN /\ pc' = [pc EXCEPT ![p] = "start"]
                      /\ seen' = [seen EXCEPT ![p] = n] /\ sver' = [sver EXCEPT ![p] = pv]
                 ELSE pc' = [pc EXCEPT ![p] = "done"] /\ UNCHANGED <<seen, sver>>
            /\ UNCHANGED <<Rowv, Prop, todo, mine, rounds, fails, owed, Person>>

\* startDecision: with Guard, only while the subject has no open row and none newer than seen.
Start(p) == /\ pc[p] = "start"
            /\ IF n < MaxRows /\ (~Guard \/ (Open = {} /\ n = seen[p]))
                 THEN /\ n' = n + 1 /\ st' = [st EXCEPT ![n + 1] = "open"]
                      /\ rv' = [rv EXCEPT ![n + 1] = sver[p]]
                      /\ mine' = [mine EXCEPT ![p] = n + 1] /\ pc' = [pc EXCEPT ![p] = "submit"]
                 ELSE pc' = [pc EXCEPT ![p] = "done"] /\ UNCHANGED <<n, st, rv, mine>>
            /\ UNCHANGED <<sub, Prop, todo, seen, sver, rounds, fails, owed, Person>>

Submit(p) == /\ pc[p] = "submit" /\ pc' = [pc EXCEPT ![p] = "done"]
             /\ Ask(mine[p])
             /\ UNCHANGED <<st, rv, n, Prop, todo, seen, sver, mine, rounds, Person>>

Die(p) == /\ pc[p] \in {"sweep", "check", "start", "submit"} /\ fails < MaxFail
          /\ Fail /\ pc' = [pc EXCEPT ![p] = "done"]
          /\ UNCHANGED <<Rowv, Prop, todo, seen, sver, mine, rounds, Person>>

\* prepare_decision: with Cond, only while the row is open.
Answer(r) == /\ r \in 1..n /\ sub[r] /\ st[r] # "done" /\ (Cond => st[r] = "open")
             /\ st' = [st EXCEPT ![r] = "done"]
             \* An answer of a version gone by leaves the proposal to ask again.
             /\ owed' = (owed \/ rv[r] # pv)
             /\ UNCHANGED <<rv, sub, n, Prop, pc, todo, seen, sver, mine, rounds, fails, Person>>

Change == /\ pv < MaxVer /\ pv' = pv + 1 /\ owed' = TRUE
          /\ UNCHANGED <<Rowv, present, pc, todo, seen, sver, mine, rounds, fails, Person>>

Drop == /\ present /\ present' = FALSE
        /\ UNCHANGED <<Rowv, pv, Cron, Person>>

Look(x) == /\ ppc[x] = "idle" /\ present /\ ~decided
           /\ \E r \in Prepared : looked' = [looked EXCEPT ![x] = r]
           /\ ppc' = [ppc EXCEPT ![x] = "looked"]
           /\ UNCHANGED <<Rowv, Prop, Cron, lv, decided, decisions, bad>>

DCheck(x) == /\ ppc[x] = "looked"
             /\ IF ~Fresh \/ (present /\ looked[x] \in Prepared)
                  THEN ppc' = [ppc EXCEPT ![x] = "claim"] /\ lv' = [lv EXCEPT ![x] = pv]
                  ELSE ppc' = [ppc EXCEPT ![x] = "done"] /\ UNCHANGED lv
             /\ UNCHANGED <<Rowv, Prop, Cron, looked, decided, decisions, bad>>

DClaim(x) == /\ ppc[x] = "claim" /\ ppc' = [ppc EXCEPT ![x] = "done"]
             /\ LET r == looked[x]
                    ok == ~Fresh \/ (present /\ pv = lv[x])
                    free == ~OneClaim \/ ~decided
                IN IF ok /\ free
                     THEN /\ decided' = TRUE /\ decisions' = decisions + 1
                          /\ bad' = (bad \/ ~present \/ rv[r] # pv)
                     ELSE UNCHANGED <<decided, decisions, bad>>
             /\ UNCHANGED <<Rowv, Prop, Cron, looked, lv>>

Next == \/ \E p \in Runs : Begin(p) \/ Sweep(p) \/ SweepDone(p) \/ Check(p) \/ Start(p)
                            \/ Submit(p) \/ Die(p)
        \/ \E r \in Rows : Answer(r)
        \/ Change \/ Drop
        \/ \E x \in People : Look(x) \/ DCheck(x) \/ DClaim(x)

Spec == Init /\ [][Next]_vars

TypeOK == /\ n \in 0..MaxRows /\ pv \in 1..MaxVer /\ fails \in 0..MaxFail
          /\ \A r \in Rows : st[r] \in States /\ rv[r] \in 0..MaxVer
          /\ decisions \in 0..Cardinality(People)

\* One open row of a subject: the agent asked once at a time.
OneOpen == Cardinality(Open) <= 1
\* One prepared change of a version, and only of an answer: a failure is none.
OnePrepared == \A v \in 1..MaxVer :
                 Cardinality({r \in 1..n : st[r] = "done" /\ rv[r] = v}) <= 1
\* A person applies the change of the proposal as it is, while it is proposed.
FreshDecision == ~bad
\* One decision of it.
OneDecision == decisions <= 1
\* Asked again until it is in.
Quiet == \A p \in Runs : pc[p] \in {"idle", "done"}
AllIn == (Quiet /\ ~owed /\ rounds > 0 /\ present /\ ~decided /\ n < MaxRows
          /\ ~\E r \in Open : rv[r] # pv)
           => \E r \in 1..n : rv[r] = pv /\ (st[r] = "done" \/ (st[r] = "open" /\ sub[r]))
====
