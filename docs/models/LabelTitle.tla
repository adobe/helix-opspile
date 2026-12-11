---- MODULE LabelTitle ----
(* A thread's title (docs/STATE-MACHINES.md, "Thread title"): label jobs draft one and ask Clef
   whether it fits (src/label.js `titleThread`, `labelThread`), a draft it rejects asks the thread's
   agent for one (src/agent/stub.js `askForTitle`, src/agent/retitle.js `retitle`), and the agent
   sets it (set_title, src/label.js `setTitle`). docs/models/README.md runs it.

   One thread, its label row: `title`, `by` (the agent's or not), `wanted` (a mark, 0 for none:
   the label's time when Clef rejected a draft and no title it accepts was left) and `asked`.
   Titles are "none", "good" (one Clef accepts), "bad" (one it rejects: a guess, written before
   this, `Init`) and "agent". Label jobs run at any time, at once (a message's, the sweep's, a
   relabel's), each these steps, each one D1 statement or call:
     Read    SELECT title, title_by FROM labels                        (was, by)
     Ask     the agent's title: none asked. Else the title model drafts good, bad or none, or the
             title model or Clef fails; Clef checks a draft, and on a rejection or none the title it
             had (`was`): kept when it accepts it. A failure, or the agent's title, writes no title
             (KEEP). A rejection that leaves none wants one.
     Write   the label's upsert: title, title_wanted and title_asked as the row is then, where it
             has the agent's title or the job writes none (CASE WHEN labels.title_by = 'agent' OR
             ?17), else the job's; a wanted one keeps the row's mark and its asked, or is a new one
     Send    a label that wants a title sends `{ retitle }` (src/normalizer.js), or the send fails
             and the queue delivers the label job again (at most MaxFail in all, with the others)
     Retry   that delivery finds the label as written (`unchanged`) and sends `{ retitle }` while
             the row wants a title, unasked (a retry comes within RESEND_MS of the label; later
             jobs that find it unchanged send nothing, and are left out)
   A retitle job (delivered again, and retried) is:
     RRead   SELECT title_wanted, title_asked; the entry's agent, and its title_by: none wanted,
             asked already, the agent's title, or no agent: done, nothing marked
     RTell   the agent's retitle: submitted once per mark (the harness takes `retitle:<mark>`
             once), or the call fails and the queue retries the job (at most MaxFail in all)
     RMark   UPDATE title_asked WHERE title_wanted = the mark AND title_asked IS NULL
   The agent sets the title at any time, asked or not (SetTitle: the entry's title and title_by, and
   no mark, in one batch), and the thread's agent may be turned on while the jobs run (TurnOn).

   Promises: the agent's title holds (AgentKept); no label job whose title model answered leaves
   a title Clef rejects (NoBad); and once nothing runs, a mark that a label wrote while the thread
   had an agent was told to it (Told).

   Code (compared with this model; `npm run models -- --stamp LabelTitle` after comparing again):
     src/label.js titleThread e363c309
     src/label.js setTitle cb91f7f7
     src/label.js labelThread a81e440f
     src/agent/stub.js askForTitle 002f0ff2
     src/agent/retitle.js retitle bc950607
*)
EXTENDS Naturals

CONSTANTS NJobs,         \* label jobs
          MaxFail,       \* retitle calls that fail, in all
          StartOn,       \* the thread has an agent from the start
          FixAgentGuard, \* the upsert leaves the agent's title as it is (labels.title_by)
          FixKeep,       \* a failed title model writes no title, not the one the job read
          FixCheckWas,   \* on a rejection, the title it had stays only when Clef accepts it
          FixTellFirst,  \* a retitle job marks the label asked after the agent took it, not before
          FixSkipUnmarked, \* a retitle job that finds no agent marks nothing
          FixResend      \* a label job's retry sends the retitle job while one is wanted, unasked

J == 1..NJobs
KEEP == "keep"
Titles == {"none", "good", "bad", "agent"}

VARIABLES row, marks, agentOn, pc, was, by, res, want, answered, rpc, rmark, fails, told,
          writtenOn
vars == <<row, marks, agentOn, pc, was, by, res, want, answered, rpc, rmark, fails, told,
          writtenOn>>

Init == /\ row = [title |-> "bad", by |-> FALSE, wanted |-> 0, asked |-> FALSE]
        /\ marks = 0 /\ agentOn = StartOn
        /\ pc = [j \in J |-> "start"]
        /\ was = [j \in J |-> "none"] /\ by = [j \in J |-> FALSE]
        /\ res = [j \in J |-> "none"] /\ want = [j \in J |-> FALSE]
        /\ answered = [j \in J |-> FALSE]
        /\ rpc = [j \in J |-> "none"] /\ rmark = [j \in J |-> 0]
        /\ fails = 0 /\ told = {} /\ writtenOn = {}

Read(j) == /\ pc[j] = "start"
           /\ was' = [was EXCEPT ![j] = row.title] /\ by' = [by EXCEPT ![j] = row.by]
           /\ pc' = [pc EXCEPT ![j] = "ask"]
           /\ UNCHANGED <<row, marks, agentOn, res, want, answered, rpc, rmark, fails, told,
                          writtenOn>>

\* What Clef keeps of the title the job read, when no draft fits.
Kept(j) == IF ~FixCheckWas THEN (IF was[j] = "agent" THEN "none" ELSE was[j])
           ELSE IF was[j] = "good" THEN "good" ELSE "none"

Ask(j) == /\ pc[j] = "ask"
          /\ IF by[j]
               THEN /\ res' = [res EXCEPT ![j] = KEEP] /\ want' = [want EXCEPT ![j] = FALSE]
                    /\ UNCHANGED answered
               ELSE \E a \in {"good", "bad", "none", "fail"} :
                      /\ res' = [res EXCEPT ![j] =
                           CASE a = "good" -> "good"
                             [] a = "fail" -> IF FixKeep THEN KEEP ELSE was[j]
                             [] OTHER -> Kept(j)]
                      /\ want' = [want EXCEPT ![j] = (a = "bad" /\ Kept(j) = "none")]
                      /\ answered' = [answered EXCEPT ![j] = (a # "fail")]
          /\ pc' = [pc EXCEPT ![j] = "write"]
          /\ UNCHANGED <<row, marks, agentOn, was, by, rpc, rmark, fails, told, writtenOn>>

Write(j) == /\ pc[j] = "write"
            /\ LET guarded == (FixAgentGuard /\ row.by) \/ res[j] = KEEP
                   mark == IF row.wanted # 0 THEN row.wanted ELSE marks + 1
               IN /\ row' = IF guarded THEN row
                            ELSE [title |-> res[j], by |-> row.by,
                                  wanted |-> IF want[j] THEN mark ELSE 0,
                                  asked |-> want[j] /\ row.asked]
                  /\ marks' = IF ~guarded /\ want[j] /\ row.wanted = 0 THEN marks + 1 ELSE marks
                  /\ writtenOn' = IF ~guarded /\ want[j] /\ agentOn
                                    THEN writtenOn \cup {mark} ELSE writtenOn
            /\ pc' = [pc EXCEPT ![j] = IF want[j] THEN "send" ELSE "done"]
            /\ UNCHANGED <<agentOn, was, by, res, want, answered, rpc, rmark, fails, told>>

Send(j) == /\ pc[j] = "send"
           /\ \/ /\ rpc' = [rpc EXCEPT ![j] = "queued"] /\ pc' = [pc EXCEPT ![j] = "done"]
                 /\ UNCHANGED fails
              \/ /\ fails < MaxFail /\ fails' = fails + 1
                 /\ pc' = [pc EXCEPT ![j] = "retry"] /\ UNCHANGED rpc
           /\ UNCHANGED <<row, marks, agentOn, was, by, res, want, answered, rmark, told,
                          writtenOn>>

Retry(j) == /\ pc[j] = "retry"
            /\ rpc' = [rpc EXCEPT ![j] = IF FixResend /\ row.wanted # 0 /\ ~row.asked
                                           THEN "queued" ELSE rpc[j]]
            /\ pc' = [pc EXCEPT ![j] = "done"]
            /\ UNCHANGED <<row, marks, agentOn, was, by, res, want, answered, rmark, fails, told,
                           writtenOn>>

RRead(j) == /\ rpc[j] = "queued"
            /\ rmark' = [rmark EXCEPT ![j] = row.wanted]
            /\ rpc' = [rpc EXCEPT ![j] =
                 IF row.wanted = 0 \/ row.asked \/ row.by THEN "done"
                 ELSE IF ~agentOn THEN (IF FixSkipUnmarked THEN "done" ELSE "skipmark")
                 ELSE IF FixTellFirst THEN "tell" ELSE "markfirst"]
            /\ UNCHANGED <<row, marks, agentOn, pc, was, by, res, want, answered, fails, told,
                           writtenOn>>

\* The mark, as askForTitle writes it: only while the label still wants that one, unasked.
Marked(m) == IF row.wanted = m /\ ~row.asked THEN [row EXCEPT !.asked = TRUE] ELSE row

RTell(j) == /\ rpc[j] = "tell"
            /\ \/ /\ told' = told \cup {rmark[j]}
                  /\ rpc' = [rpc EXCEPT ![j] = IF FixTellFirst THEN "mark" ELSE "done"]
                  /\ UNCHANGED fails
               \/ /\ fails < MaxFail /\ fails' = fails + 1
                  /\ rpc' = [rpc EXCEPT ![j] = "queued"] /\ UNCHANGED told
            /\ UNCHANGED <<row, marks, agentOn, pc, was, by, res, want, answered, rmark,
                           writtenOn>>

RMark(j) == /\ rpc[j] \in {"mark", "markfirst", "skipmark"}
            /\ row' = Marked(rmark[j])
            /\ rpc' = [rpc EXCEPT ![j] = IF rpc[j] = "markfirst" THEN "tell" ELSE "done"]
            /\ UNCHANGED <<marks, agentOn, pc, was, by, res, want, answered, rmark, fails, told,
                           writtenOn>>

\* A job the queue delivers again: it starts over.
Again(j) == /\ rpc[j] = "done" /\ fails < MaxFail
            /\ fails' = fails + 1 /\ rpc' = [rpc EXCEPT ![j] = "queued"]
            /\ UNCHANGED <<row, marks, agentOn, pc, was, by, res, want, answered, rmark, told,
                           writtenOn>>

SetTitle == /\ agentOn /\ row.title # "agent"
               /\ row' = [title |-> "agent", by |-> TRUE, wanted |-> 0, asked |-> FALSE]
               /\ UNCHANGED <<marks, agentOn, pc, was, by, res, want, answered, rpc, rmark,
                              fails, told, writtenOn>>

TurnOn == /\ ~agentOn /\ agentOn' = TRUE
          /\ UNCHANGED <<row, marks, pc, was, by, res, want, answered, rpc, rmark, fails, told,
                         writtenOn>>

Next == \/ TurnOn
        \/ SetTitle
        \/ \E j \in J : Read(j) \/ Ask(j) \/ Write(j) \/ Send(j) \/ Retry(j) \/ RRead(j)
                        \/ RTell(j) \/ RMark(j) \/ Again(j)

Spec == Init /\ [][Next]_vars

TypeOK == /\ row.title \in Titles /\ row.by \in BOOLEAN /\ row.wanted \in 0..NJobs
          /\ row.asked \in BOOLEAN /\ fails \in 0..MaxFail
          /\ pc \in [J -> {"start", "ask", "write", "send", "retry", "done"}]
          /\ rpc \in [J -> {"none", "queued", "tell", "mark", "markfirst", "skipmark", "done"}]

Quiet == \A j \in J : pc[j] = "done" /\ rpc[j] \in {"none", "done"}

\* The agent's title holds: no label job writes over it.
AgentKept == row.by => row.title = "agent"

\* A title Clef rejects (the guess from before) does not outlive a label whose model answered.
NoBad == row.title = "bad" => \A j \in J : ~(pc[j] = "done" /\ answered[j])

\* Once nothing runs, the agent was told the mark a label wrote while there was an agent.
Told == (Quiet /\ row.wanted \in writtenOn) => row.wanted \in told
====
