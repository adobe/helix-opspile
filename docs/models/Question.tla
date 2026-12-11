---- MODULE Question ----
(* A question of the agent or an admin, and how its answer is told to the agent or the request.
   `createQuestion`, `closeQuestion` and `markTold` in src/questions.js, the agent's
   `ask_teammate` (`askTeammate`, src/agent/question.js) that asks again, and the question's
   actions in src/requestthreads.js (`questionKind`), which close it and tell the thread's agent
   (`tellAgent`, `ThreadAgent.answered`: `harness.submit` with the operation id `question:<id>`,
   which drops one it knows) or, for a question an admin asked from a request, write how it ended
   into that request's log (`tellRequest`). docs/STATE-MACHINES.md, "Question"; docs/models.

   The questions here are those of one thread and person, in the order they were asked. Two
   answers may come at once (two tabs, or two people at one address), each these steps:
     Close    closeQuestion: UPDATE status, answers WHERE id AND status = 'open' AND deadline > now
     Read     getQuestion: SELECT the question as it is now
     Tell     Kind = "agent": agent.answered (harness.submit, a known operation id dropped); it
              may fail before or after it took effect (the Durable Object did not answer)
              Kind = "request": logEntry, INSERT INTO request_log
     Mark     markTold: UPDATE told_at WHERE told_at IS NULL
   With Batch, Kind = "request" (the code as it is), Close, Tell and Mark are one batch in
   `tellRequest`: the note, then the close and its told_at, on the same condition; without it (the
   code before, QuestionBrokenLog.cfg), four steps as for the agent. The agent asks
   the same person again (createQuestion): Expire (UPDATE status = 'expired' WHERE open AND
   deadline <= now), Waiting (SELECT the open one: refused if there is one), Insert (INSERT, which
   the partial unique index refuses, as a throw, while one is open). A deadline passes at any time
   (`Late`). An answer may die between any two steps (the isolate goes, or D1 overloaded fails a
   statement and nothing catches it), MaxDie times in all.

   Timing: none assumed. Each step is milliseconds; two answers and the agent's asking may
   interleave in any order, and the deadline may pass between any two of them.

   Question.cfg checks Kind = "agent", QuestionRequest.cfg Kind = "request". Left out: a tell that
   took effect and then failed leaves told_at NULL, and the page tells the person the agent was
   not told, so they may tell it again in the sidebar (a second input of a person, not this one).
   An ask `askTeammate` refuses before createQuestion (a fact alone, no purpose, nobody it may
   ask, a question below its person's bar or one Clef could not judge) writes nothing, and is no
   step here: the odds behind the bar (`missOdds`) are read at each ask and kept nowhere, and
   `mayAsk`, before Clef is asked, reads what Waiting and the open limit will check, so a
   question they would refuse is refused as they would, and createQuestion checks again.

   Promises:
     OneOpen       at most one open question per thread and person.
     HeardOnce     the agent takes the answer to a question at most once, and what it took is
                   what the question says was answered.
     InTime        a question is answered only before its deadline, never once it expired.
     ToldAtIsTrue  told_at is written only of a question whose answer was told.
     Logged        Kind = "request": once nothing runs, every question answered has its answer
                   in the request's log, once.

   Code (compared with this model; `npm run models -- --stamp Question` after comparing again):
     src/questions.js createQuestion 76e8a7d4
     src/questions.js mayAsk 87ed1e2f
     src/questions.js closeQuestion 8f230a3c
     src/questions.js closeStatement 60c69fd2
     src/questions.js markTold 5a00d55a
     src/agent/question.js askTeammate 00878e25
     src/agent/question.js answered 9fa3aaec
     src/requestthreads.js tellAgent 55d7547b
     src/requestthreads.js tellRequest 79b4f122
     src/requestthreads.js questionKind 9ade60ad
*)
EXTENDS Naturals, FiniteSets

CONSTANTS N,          \* questions the agent may ask the person, one after another
          Answerers,  \* answers that may come at once
          MaxDie,     \* answers that die half way, in all
          Kind,       \* "agent": told to the thread's agent; "request": logged in the request
          OpenGuard,  \* the close is WHERE status = 'open'
          DeadGuard,  \* the close is WHERE deadline > now
          Batch       \* Kind = "request": close, log and told_at in one batch

Qs == 1..N
Live == {"close", "read", "tell", "mark"}

VARIABLES status, answer, late, asked, apc, atgt, seen, heard, heardAnswer, ops, logged,
          toldAt, gpc, dies, lateClose
vars == <<status, answer, late, asked, apc, atgt, seen, heard, heardAnswer, ops, logged,
          toldAt, gpc, dies, lateClose>>

Init == /\ status = [q \in Qs |-> "none"] /\ answer = [q \in Qs |-> "none"]
        /\ late = [q \in Qs |-> FALSE] /\ asked = 0
        /\ apc = [a \in Answerers |-> "idle"] /\ atgt = [a \in Answerers |-> 1]
        /\ seen = [a \in Answerers |-> "none"]
        /\ heard = [q \in Qs |-> 0] /\ heardAnswer = [q \in Qs |-> "none"] /\ ops = {}
        /\ logged = [q \in Qs |-> 0] /\ toldAt = [q \in Qs |-> FALSE]
        /\ gpc = "expire" /\ dies = 0 /\ lateClose = FALSE

Open(q) == status[q] = "open"
AnyOpen == \E q \in Qs : Open(q)

\* ---- the agent asks (createQuestion) ----
Expire == /\ gpc = "expire" /\ asked < N
          /\ status' = [q \in Qs |-> IF Open(q) /\ late[q] THEN "expired" ELSE status[q]]
          /\ gpc' = "waiting"
          /\ UNCHANGED <<answer, late, asked, apc, atgt, seen, heard, heardAnswer, ops, logged, toldAt, dies, lateClose>>
Waiting == /\ gpc = "waiting"
           /\ gpc' = IF AnyOpen THEN "expire" ELSE "insert"     \* refused: one waits already
           /\ UNCHANGED <<status, answer, late, asked, apc, atgt, seen, heard, heardAnswer, ops, logged, toldAt, dies, lateClose>>
Insert == /\ gpc = "insert"
          /\ IF AnyOpen
               THEN UNCHANGED <<status, asked>>                  \* the unique index: it throws
               ELSE /\ status' = [status EXCEPT ![asked + 1] = "open"]
                    /\ asked' = asked + 1
          /\ gpc' = "expire"
          /\ UNCHANGED <<answer, late, apc, atgt, seen, heard, heardAnswer, ops, logged, toldAt, dies, lateClose>>

\* A question's deadline passes.
Late(q) == /\ Open(q) /\ ~late[q]
           /\ late' = [late EXCEPT ![q] = TRUE]
           /\ UNCHANGED <<status, answer, asked, apc, atgt, seen, heard, heardAnswer, ops, logged, toldAt, gpc, dies, lateClose>>

\* ---- an answer (questionKind's act) ----
Closes(q) == /\ (OpenGuard => Open(q)) /\ status[q] # "none"
             /\ (DeadGuard => ~late[q])

\* The person opens the question while it waits, and answers.
Start(a) == /\ apc[a] = "idle"
            /\ \E q \in Qs : Open(q) /\ atgt' = [atgt EXCEPT ![a] = q]
            /\ apc' = [apc EXCEPT ![a] = "close"]
            /\ UNCHANGED <<status, answer, late, asked, seen, heard, heardAnswer, ops, logged, toldAt, gpc, dies, lateClose>>

\* closeQuestion (and, with Batch, logEntry and markTold with it).
Close(a) == /\ apc[a] = "close"
            /\ LET q == atgt[a] IN
                 IF Closes(q)
                   THEN /\ status' = [status EXCEPT ![q] = "answered"]
                        /\ answer' = [answer EXCEPT ![q] = a]
                        /\ lateClose' = (lateClose \/ late[q] \/ status[q] = "expired")
                        /\ IF Kind = "request" /\ Batch
                             THEN /\ logged' = [logged EXCEPT ![q] = @ + 1]
                                  /\ toldAt' = [toldAt EXCEPT ![q] = TRUE]
                                  /\ apc' = [apc EXCEPT ![a] = "end"]
                             ELSE /\ apc' = [apc EXCEPT ![a] = "read"]
                                  /\ UNCHANGED <<logged, toldAt>>
                   ELSE /\ apc' = [apc EXCEPT ![a] = "end"]      \* 409: not waiting any more
                        /\ UNCHANGED <<status, answer, lateClose, logged, toldAt>>
            /\ UNCHANGED <<late, asked, atgt, seen, heard, heardAnswer, ops, gpc, dies>>

\* getQuestion: what is told is the question as it reads now.
Read(a) == /\ apc[a] = "read"
           /\ seen' = [seen EXCEPT ![a] = answer[atgt[a]]]
           /\ apc' = [apc EXCEPT ![a] = "tell"]
           /\ UNCHANGED <<status, answer, late, asked, atgt, heard, heardAnswer, ops, logged, toldAt, gpc, dies, lateClose>>

\* tellAgent's agent.answered, or tellRequest's logEntry. The agent hears the answer as the
\* question reads now (`answer`), once per operation id.
Tell(a) == /\ apc[a] = "tell"
           /\ LET q == atgt[a] IN
                IF Kind = "agent"
                  THEN \/ /\ IF q \in ops
                               THEN UNCHANGED <<heard, heardAnswer>>
                               ELSE /\ heard' = [heard EXCEPT ![q] = @ + 1]
                                    /\ heardAnswer' = [heardAnswer EXCEPT ![q] = seen[a]]
                          /\ ops' = ops \cup {q}
                          /\ \/ apc' = [apc EXCEPT ![a] = "mark"]
                             \/ apc' = [apc EXCEPT ![a] = "end"]  \* it took it, the call failed
                       \/ /\ apc' = [apc EXCEPT ![a] = "end"]     \* it did not answer
                          /\ UNCHANGED <<heard, heardAnswer, ops>>
                     /\ UNCHANGED logged
                  ELSE /\ logged' = [logged EXCEPT ![q] = @ + 1]
                       /\ apc' = [apc EXCEPT ![a] = "mark"]
                       /\ UNCHANGED <<heard, heardAnswer, ops>>
           /\ UNCHANGED <<status, answer, late, asked, atgt, seen, toldAt, gpc, dies, lateClose>>

Mark(a) == /\ apc[a] = "mark"
           /\ toldAt' = [toldAt EXCEPT ![atgt[a]] = TRUE]
           /\ apc' = [apc EXCEPT ![a] = "end"]
           /\ UNCHANGED <<status, answer, late, asked, atgt, seen, heard, heardAnswer, ops, logged, gpc, dies, lateClose>>

Die(a) == /\ apc[a] \in Live /\ apc[a] # "close" /\ dies < MaxDie
          /\ apc' = [apc EXCEPT ![a] = "dead"] /\ dies' = dies + 1
          /\ UNCHANGED <<status, answer, late, asked, atgt, seen, heard, heardAnswer, ops, logged, toldAt, gpc, lateClose>>

Next == \/ Expire \/ Waiting \/ Insert
        \/ \E q \in Qs : Late(q)
        \/ \E a \in Answerers : Start(a) \/ Close(a) \/ Read(a) \/ Tell(a) \/ Mark(a) \/ Die(a)

Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in [Qs -> {"none", "open", "answered", "expired"}]
          /\ answer \in [Qs -> Answerers \cup {"none"}]
          /\ apc \in [Answerers -> Live \cup {"idle", "end", "dead"}]
          /\ asked \in 0..N /\ dies \in 0..MaxDie

OneOpen == Cardinality({q \in Qs : Open(q)}) <= 1

HeardOnce == \A q \in Qs : heard[q] <= 1 /\ (heard[q] = 1 => heardAnswer[q] = answer[q])

InTime == ~lateClose

ToldAtIsTrue == \A q \in Qs : toldAt[q] => (IF Kind = "agent" THEN heard[q] > 0 ELSE logged[q] > 0)

Quiet == \A a \in Answerers : apc[a] \in {"idle", "end", "dead"}

Logged == Kind = "request" =>
            \A q \in Qs : /\ logged[q] <= 1
                          /\ Quiet /\ status[q] = "answered" => logged[q] = 1
====
