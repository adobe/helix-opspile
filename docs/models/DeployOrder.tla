---- MODULE DeployOrder ----
(* The order of CI's deploys to production, and which of them deploy. The `deploy` job of
   .github/workflows/ci.yml; docs/STATE-MACHINES.md, "Deploy"; README, "Develop and deploy".

   The merge queue pushes commits 1..N to main, in that order, each one after the queue's checks
   passed it; each push starts a run of CI of its own. Its deploy job waits for the run's tests,
   then joins one concurrency group (`deploy-prod`, cancel-in-progress off), where one job runs at
   a time. Its steps, and GitHub's:
     Push      the queue pushes the next commit: main's head moves on
     Tested    a run's tests and models pass, in any order (an older commit's may finish last), and
               its deploy job joins the group (Join): it starts when none runs; else it waits.
               With `queue: max` (FixQueue) every job waits; without it, GitHub keeps one waiting,
               and cancels the one that waited before
     Rerun     someone re-runs a finished run's deploy job by hand: it joins the group the same way
     Check     the job's first step after its checkout (the run's own commit, github.sha): it goes
               on only while that commit is main's head (`git ls-remote`), and else skips every
               other step (FixHead); without FixHead, it goes on always, as before
     Deploy    the migrations, the portal, the renderer and the inbox, from that checkout, when the
               check said so; then the job ends, and one that waited starts, in any order (GitHub
               keeps them in the order they began to wait, but does not promise it)
   Assumed: every run's tests pass (its commit passed them in the queue: a run whose tests fail
   leaves its commit undeployed until it is re-run), fewer than 100 jobs wait (more are
   cancelled), and a deploy that started finishes: one that failed half way is re-run (Rerun).

   Promises: once every commit was pushed and tested and no deploy runs, production is the newest
   commit (NewestLast), and no deploy moves production to an older commit (NeverBack).

   Code (compared with this model; `npm run models -- --stamp DeployOrder` after comparing again):
     .github/workflows/ci.yml deploy 8e7dbb7b
*)
EXTENDS Naturals, FiniteSets

CONSTANTS N,         \* commits the queue pushes, 1..N; commit 0 is live at the start
          Reruns,    \* deploy jobs re-run by hand, in all
          FixQueue,  \* `queue: max`: every job waits its turn, none is cancelled
          FixHead    \* a job deploys only while its own commit is main's head

Commits == 0..N
\* Job j <= N is commit j's push run's; the ones above it are the re-runs, in order.
Jobs == 1..(N + Reruns)

VARIABLES head,     \* main's head: the newest commit pushed
          tested,   \* the commits whose runs' tests passed
          own,      \* job -> the commit of its run (github.sha), which it checks out
          running,  \* the job that runs, or 0
          waiting,  \* the jobs waiting for it
          step,     \* the running job's next step
          go,       \* what its check said: deploy
          prod,     \* the commit production runs
          reruns    \* re-runs so far
vars == <<head, tested, own, running, waiting, step, go, prod, reruns>>

Init == /\ head = 0 /\ tested = {}
        /\ own = [j \in Jobs |-> IF j <= N THEN j ELSE 0]
        /\ running = 0 /\ waiting = {} /\ step = "check" /\ go = FALSE
        /\ prod = 0 /\ reruns = 0

\* Job j joins the group: it runs when none does; else it waits, with the others or in place of
\* the one that waited.
Join(j) == IF running = 0
             THEN /\ running' = j /\ step' = "check" /\ UNCHANGED waiting
             ELSE /\ waiting' = IF FixQueue THEN waiting \cup {j} ELSE {j}
                  /\ UNCHANGED <<running, step>>

Push == /\ head < N
        /\ head' = head + 1
        /\ UNCHANGED <<tested, own, running, waiting, step, go, prod, reruns>>

Tested(c) == /\ c \in 1..head /\ c \notin tested
             /\ tested' = tested \cup {c}
             /\ Join(c)
             /\ UNCHANGED <<head, own, go, prod, reruns>>

\* A run's deploy job is re-run once it ended (it ran, or was cancelled), as a new job.
Rerun == /\ reruns < Reruns
         /\ \E c \in tested :
              /\ \A j \in ({running} \cup waiting) \ {0} : own[j] # c
              /\ own' = [own EXCEPT ![N + reruns + 1] = c]
              /\ Join(N + reruns + 1)
         /\ reruns' = reruns + 1
         /\ UNCHANGED <<head, tested, go, prod>>

Check == /\ running # 0 /\ step = "check"
         /\ go' = (~FixHead \/ own[running] = head)
         /\ step' = "deploy"
         /\ UNCHANGED <<head, tested, own, running, waiting, prod, reruns>>

\* Deployed, or skipped: the job ends, and one that waited starts.
Deploy == /\ running # 0 /\ step = "deploy"
          /\ prod' = IF go THEN own[running] ELSE prod
          /\ step' = "check"
          /\ IF waiting = {}
               THEN running' = 0 /\ UNCHANGED waiting
               ELSE \E j \in waiting : running' = j /\ waiting' = waiting \ {j}
          /\ UNCHANGED <<head, tested, own, go, reruns>>

Next == \/ Push \/ Rerun \/ Check \/ Deploy
        \/ \E c \in 1..N : Tested(c)

Spec == Init /\ [][Next]_vars

TypeOK == /\ head \in Commits /\ tested \subseteq 1..N /\ own \in [Jobs -> Commits]
          /\ running \in Jobs \cup {0} /\ waiting \subseteq Jobs
          /\ step \in {"check", "deploy"} /\ go \in BOOLEAN
          /\ prod \in Commits /\ reruns \in 0..Reruns
          \* GitHub starts a waiting job as the running one ends: none waits while none runs.
          /\ (running = 0) => (waiting = {})
          /\ (~FixQueue) => (Cardinality(waiting) <= 1)

Settled == head = N /\ tested = 1..N /\ running = 0

\* Once every run deployed, skipped or was cancelled, production is the newest commit.
NewestLast == Settled => prod = N

\* No deploy rolls production back to an older commit.
NeverBack == [][prod' >= prod]_prod
====
