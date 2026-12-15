---- MODULE DeployOrder ----
(* The order of CI's deploys to production, and which commit each deploys. The `deploy` job of
   .github/workflows/ci.yml; docs/STATE-MACHINES.md, "Deploy"; README, "Develop and deploy".

   The merge queue pushes commits 1..N to main, in that order, each one after the queue's checks
   passed it; each push starts a run of CI of its own. Its deploy job waits for the run's tests,
   then joins one concurrency group (`deploy-prod`, cancel-in-progress off), where GitHub keeps one
   job running and one waiting. Its steps, and GitHub's:
     Push      the queue pushes the next commit: main's head moves on
     Tested    a run's tests and models pass, in any order (an older commit's may finish last), and
               its deploy job joins the group (Join): it starts when none runs; else it waits, and
               the job that waited before is cancelled
     Rerun     someone re-runs a finished run's deploy job by hand: it joins the group the same way
     Checkout  actions/checkout, the job's first step: main's head as it is now (`ref: main`), or,
               without FixHead, the run's own commit (github.sha), as before
     Migrate   `cf d1 migrations apply`: applies the migrations of the checkout that D1 does not have
               yet, so the schema is that of the newest checkout that ran (they are additive)
     Deploy    the portal, the renderer and the inbox, from the same checkout; then the job ends,
               and the one that waited starts
   Assumed: every run's tests pass (its commit passed them in the queue), and a deploy that started
   finishes: one that failed half way is someone's to run again (Rerun).

   Promises: once every commit was pushed and tested and no deploy runs, production is the newest
   commit (NewestLast); no deploy moves production to an older commit (NeverBack); and the code
   deployed never meets a schema older than its own (SchemaFirst).

   Code (compared with this model; `npm run models -- --stamp DeployOrder` after comparing again):
     .github/workflows/ci.yml deploy 2d922b79
*)
EXTENDS Naturals

CONSTANTS N,             \* commits the queue pushes, 1..N; commit 0 is live at the start
          Reruns,        \* deploy jobs re-run by hand, in all
          FixHead,       \* Checkout takes main's head (`ref: main`), not the run's own commit
          SameCheckout   \* Migrate applies the checkout's migrations, not the run's commit's

Commits == 0..N
\* Job j <= N is commit j's push run's; the ones above it are the re-runs, in order.
Jobs == 1..(N + Reruns)
Max(a, b) == IF a > b THEN a ELSE b

VARIABLES head,     \* main's head: the newest commit pushed
          tested,   \* the commits whose runs' tests passed
          own,      \* job -> the commit of its run (github.sha)
          running,  \* the job deploying, or 0
          waiting,  \* the job waiting for it, or 0
          step,     \* the running job's next step
          co,       \* the commit the running job checked out
          schema,   \* the migrations D1 has: those of this commit
          prod,     \* the commit production runs
          reruns    \* re-runs so far
vars == <<head, tested, own, running, waiting, step, co, schema, prod, reruns>>

Init == /\ head = 0 /\ tested = {}
        /\ own = [j \in Jobs |-> IF j <= N THEN j ELSE 0]
        /\ running = 0 /\ waiting = 0 /\ step = "checkout" /\ co = 0
        /\ schema = 0 /\ prod = 0 /\ reruns = 0

\* Job j joins the group: it runs when none does; else it waits, in place of the one that waited.
Join(j) == IF running = 0
             THEN /\ running' = j /\ step' = "checkout" /\ UNCHANGED waiting
             ELSE /\ waiting' = j /\ UNCHANGED <<running, step>>

Push == /\ head < N
        /\ head' = head + 1
        /\ UNCHANGED <<tested, own, running, waiting, step, co, schema, prod, reruns>>

Tested(c) == /\ c \in 1..head /\ c \notin tested
             /\ tested' = tested \cup {c}
             /\ Join(c)
             /\ UNCHANGED <<head, own, co, schema, prod, reruns>>

\* A run's deploy job is re-run once it ended (it ran, or was cancelled), as a new job.
Rerun == /\ reruns < Reruns
         /\ \E c \in tested :
              /\ \A j \in {running, waiting} \ {0} : own[j] # c
              /\ own' = [own EXCEPT ![N + reruns + 1] = c]
              /\ Join(N + reruns + 1)
         /\ reruns' = reruns + 1
         /\ UNCHANGED <<head, tested, co, schema, prod>>

Checkout == /\ running # 0 /\ step = "checkout"
            /\ co' = IF FixHead THEN head ELSE own[running]
            /\ step' = "migrate"
            /\ UNCHANGED <<head, tested, own, running, waiting, schema, prod, reruns>>

Migrate == /\ running # 0 /\ step = "migrate"
           /\ schema' = Max(schema, IF SameCheckout THEN co ELSE own[running])
           /\ step' = "deploy"
           /\ UNCHANGED <<head, tested, own, running, waiting, co, prod, reruns>>

\* Deployed: the job ends, and the one that waited starts.
Deploy == /\ running # 0 /\ step = "deploy"
          /\ prod' = co
          /\ running' = waiting /\ waiting' = 0 /\ step' = "checkout"
          /\ UNCHANGED <<head, tested, own, co, schema, reruns>>

Next == \/ Push \/ Rerun \/ Checkout \/ Migrate \/ Deploy
        \/ \E c \in 1..N : Tested(c)

Spec == Init /\ [][Next]_vars

TypeOK == /\ head \in Commits /\ tested \subseteq 1..N /\ own \in [Jobs -> Commits]
          /\ running \in Jobs \cup {0} /\ waiting \in Jobs \cup {0}
          /\ step \in {"checkout", "migrate", "deploy"}
          /\ co \in Commits /\ schema \in Commits /\ prod \in Commits
          /\ reruns \in 0..Reruns
          \* GitHub starts the waiting job as the running one ends: none waits while none runs.
          /\ (running = 0) => (waiting = 0)

Settled == head = N /\ tested = 1..N /\ running = 0

\* Once every run deployed or was cancelled, production is the newest commit.
NewestLast == Settled => prod = N

\* The code deployed never meets an older schema: its migrations ran before it.
SchemaFirst == prod <= schema

\* No deploy rolls production back to an older commit.
NeverBack == [][prod' >= prod]_prod
====
