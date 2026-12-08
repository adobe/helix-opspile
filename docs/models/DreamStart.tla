---- MODULE DreamStart ----
(* A dream's session and prompt, in the knowledge-base agent: `dream`, `known` and `dreamsOf` in
   src/agent/dream.js, with pi-durable-extras' `dreams` (its `start` and `record`, as they are in
   1.2.0, the version package.json pins). docs/STATE-MACHINES.md, "Dream"; `npm run models` checks it.

   The cron asks the agent for dream `id` (`ThreadAgent.dream`), and asks again while the row is
   unsubmitted or its state `unknown`: two asks may run at once (two cron runs, the sweep's and a
   start's), and one may die half way (the agent's object restarts), to be asked again later. Each
   ask, a caller c:
     Known     `known`: the session the code before kept (`dream-session:<id>`, Legacy), recorded
               in pi's doc (`record`, one commit: nothing when it is there), then its pointer
               deleted. One step here: once the doc has it, an ask with the pointer and one
               without it do the same, and a restart between them records it again, as nothing
     Snap      `start`: the doc's record of the dream, read outside a commit
     Create    none there: `sessions.create({ init })`, one commit that makes the session and, in
               `init`, records it; another's record there fails the commit, and the ask reads the
               record again (Guard). Without Guard, as the code before: the session is made, and
               its pointer written after (Point), last writer wins
     Read      `tx.submissionByRequest(session, dream:<id>)`, in a commit of its own
     Submit    none there: `harness.submit(prompt, { operationId: dream:<id>, session })`, which
               pi drops when that session has it already
   Restart: the object restarts between two steps; an ask half way is gone, and asked again. The
   cron asks until the row is submitted (`dream` answered) and its state is known.
   Timing: none is modelled. Bounds: two asks, a session the code before made (DreamStartLegacy.cfg,
   submitted or not) or none. DreamStartBroken.cfg is the code before (no Guard): two asks at once
   make two sessions, and the dream runs in both. Left out: the model check and syncTools (the end, before anything),
   the run itself, the state (`state`, reads only), and the sweep's timeout.

   Promises: a dream has one session and one run (its prompt submitted once, in one session);
   and once no ask is left half way and one answered, its prompt is in.

   Code (compared with this model; `npm run models -- --stamp DreamStart` after comparing):
     src/agent/dream.js dreamsOf faa119fa
     src/agent/dream.js known 2da0b836
     src/agent/dream.js dream 9a55794a
*)
EXTENDS Naturals

CONSTANTS Callers,     \* asks, at once or one after the other
          MaxRestart,  \* restarts of the agent's object
          Legacy,      \* the dream was started by the code before (its session there)
          Guard        \* the session is recorded in the commit that makes it

MaxConv == 3
Convs == 1..MaxConv
Busy == {"known", "snap", "create", "point", "read", "submit"}

VARIABLES convs, rec, subs, pc, mine, seen, before, answered, restarts, cut
vars == <<convs, rec, subs, pc, mine, seen, before, answered, restarts, cut>>

Init == /\ \E pre \in (IF Legacy THEN {0, 1} ELSE {0}) :
             /\ convs = IF Legacy THEN 1 ELSE 0
             /\ subs = [k \in Convs |-> IF k = 1 THEN pre ELSE 0]
        /\ rec = 0
        /\ pc = [c \in Callers |-> "idle"]
        /\ mine = [c \in Callers |-> 0] /\ seen = [c \in Callers |-> 0]
        /\ before = [c \in Callers |-> FALSE]
        /\ answered = FALSE /\ restarts = 0 /\ cut = FALSE

\* The cron asks (again) while no ask answered: one not running.
Ask(c) == /\ pc[c] \in {"idle", "done"} /\ ~answered
          /\ pc' = [pc EXCEPT ![c] = "known"]
          /\ UNCHANGED <<convs, rec, subs, mine, seen, before, answered, restarts, cut>>

\* `known`, then `record`: the legacy session is the dream's when no other is.
Known(c) == /\ pc[c] = "known" /\ pc' = [pc EXCEPT ![c] = "snap"]
            /\ rec' = IF Legacy /\ rec = 0 THEN 1 ELSE rec
            /\ UNCHANGED <<convs, subs, mine, seen, before, answered, restarts, cut>>

Snap(c) == /\ pc[c] = "snap" /\ seen' = [seen EXCEPT ![c] = rec]
           /\ IF rec # 0
                THEN pc' = [pc EXCEPT ![c] = "read"] /\ mine' = [mine EXCEPT ![c] = rec]
                ELSE pc' = [pc EXCEPT ![c] = "create"] /\ UNCHANGED mine
           /\ UNCHANGED <<convs, rec, subs, before, answered, restarts, cut>>

\* `sessions.create({ init })`: one commit. With Guard, `init` finds another's record and fails it.
Create(c) == /\ pc[c] = "create" /\ convs < MaxConv
             /\ IF Guard
                  THEN IF rec = 0
                         THEN /\ convs' = convs + 1 /\ rec' = convs + 1
                              /\ mine' = [mine EXCEPT ![c] = convs + 1]
                              /\ pc' = [pc EXCEPT ![c] = "read"]
                         ELSE /\ UNCHANGED <<convs, rec>>
                              /\ mine' = [mine EXCEPT ![c] = rec]
                              /\ pc' = [pc EXCEPT ![c] = "read"]
                  ELSE /\ convs' = convs + 1 /\ UNCHANGED rec
                       /\ mine' = [mine EXCEPT ![c] = convs + 1]
                       /\ pc' = [pc EXCEPT ![c] = "point"]
             /\ UNCHANGED <<subs, seen, before, answered, restarts, cut>>

\* The code before: the pointer, written after the session was made.
Point(c) == /\ pc[c] = "point" /\ rec' = mine[c] /\ pc' = [pc EXCEPT ![c] = "read"]
            /\ UNCHANGED <<convs, subs, mine, seen, before, answered, restarts, cut>>

Read(c) == /\ pc[c] = "read" /\ before' = [before EXCEPT ![c] = subs[mine[c]] > 0]
           /\ pc' = [pc EXCEPT ![c] = "submit"]
           /\ UNCHANGED <<convs, rec, subs, mine, seen, answered, restarts, cut>>

\* The harness's submit: pi drops a known operation id of the session.
Submit(c) == /\ pc[c] = "submit" /\ pc' = [pc EXCEPT ![c] = "done"] /\ answered' = TRUE
             /\ subs' = IF before[c] \/ subs[mine[c]] > 0 THEN subs
                        ELSE [subs EXCEPT ![mine[c]] = 1]
             /\ UNCHANGED <<convs, rec, mine, seen, before, restarts, cut>>

Restart == /\ restarts < MaxRestart /\ restarts' = restarts + 1
           /\ cut' = (cut \/ \E c \in Callers : pc[c] \in Busy)
           /\ pc' = [c \in Callers |-> IF pc[c] \in Busy THEN "idle" ELSE pc[c]]
           /\ UNCHANGED <<convs, rec, subs, mine, seen, before, answered>>

Next == \/ Restart
        \/ \E c \in Callers : Ask(c) \/ Known(c) \/ Snap(c) \/ Create(c) \/ Point(c) \/ Read(c)
                              \/ Submit(c)

Spec == Init /\ [][Next]_vars

Runs == subs[1] + subs[2] + subs[3]

TypeOK == /\ convs \in 0..MaxConv /\ rec \in 0..MaxConv
          /\ \A k \in Convs : subs[k] \in 0..1

\* The dream has one session: the code before's, or one made now.
OneSession == convs <= 1
OneRun == Runs <= 1
Quiet == \A c \in Callers : pc[c] \in {"idle", "done"}
Submitted == Quiet /\ answered => Runs = 1
====
