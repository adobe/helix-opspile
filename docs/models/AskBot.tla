---- MODULE AskBot ----
(* One `ask_bot` call (askBotTools in src/agent/tools.js, src/agent/askbot.js) and the bot it
   asks: the post, the record, the parks and wakes of the call, and the bot answering in the
   Slack thread as it likes. docs/STATE-MACHINES.md, "Question to a bot"; `npm run models`
   checks it.

   The call's steps, each one call or one D1 statement:
     Post      postQuestion: chat.postMessage (once the channel is checked)
     Record    recordAsk: INSERT … ON CONFLICT DO UPDATE (RecordFail: D1 failed, logged, and
               the call goes on)
     ParkFirst the first park: deadline the wait from now, nothing seen yet
     Wake      the harness wakes the park at or after its `until` (late, as an alarm may be);
               execute runs with the checkpoint (`api.checkpoint`: poll) (Checkpoint: without
               that branch, a wake runs the call from its start)
     Poll      readReplies, then settle with the checkpoint's `sig` and `since`: answered, partial
               or silent, or another park (`until` a poll later, the new `sig` and `since`)
     PollFail  readReplies failed with a TRANSIENT error: another park before the deadline, else
               the call fails
     Die       the object dies: a call cut off while it runs is `interrupted`, never run again
               (not replay-safe); a wake cut off is woken again from the same park
   The bot, once the question is posted: a placeholder (Placeholder: within the placeholder
   time of the question), or its answer; edits, each a new signature; finishing; or silence.
   Timing, which settle relies on and the model assumes (Tick): a bot that is writing its answer
   changes it again within the quiet time, or has finished; only a placeholder waits longer
   before it changes. A bot that waits longer than that between two changes of an answer is
   answered for what it had written; a fast bot whose whole answer comes within the placeholder
   time, unedited, is a placeholder until the deadline (partial).
   Time is in steps: Poll < Placeholder < Quiet < Wait, as TIMING and WAIT have them.

   Promises: a call posts at most once, whatever wakes it (OnePost); an answer is the bot's
   answer as it finished it, never a placeholder nor half of one it is still writing
   (RealAnswer); a call never parks past its deadline, so it ends a poll after it at the latest
   (Bounded).

   AskBotBrokenCheckpoint.cfg is execute without its `api.checkpoint` branch: a wake posts the
   question again. AskBotBrokenPlaceholder.cfg is settle without its placeholder: a bot thinking
   longer than the quiet time is answered with its "thinking…". AskBotBrokenDeadline.cfg is poll
   without the deadline: a silent bot keeps the call parked for ever.

   Code (compared with this model; `npm run models -- --stamp AskBot` after comparing):
     src/agent/askbot.js postQuestion f7bb5482
     src/agent/askbot.js recordAsk bacd9fdf
     src/agent/askbot.js settle ba92e6cb
     src/agent/tools.js askBotTools 78dc7534
*)
EXTENDS Integers

CONSTANTS Poll, Placeholder, Quiet, Wait, \* TIMING.poll, .placeholder, .quiet; the wait
          T,                              \* the last step of time
          MaxEdits, MaxDie, MaxFail,
          Checkpoint,                     \* a wake polls from its checkpoint
          PlaceholderRule,                \* settle tells a placeholder from an answer
          Deadline                        \* settle and the TRANSIENT path end at the deadline

None == -1

VARIABLES t, pc, posts, rows, asked, deadline, until, sig, since, result, seen, dies, fails,
          bot, ver, posted, last
vars == <<t, pc, posts, rows, asked, deadline, until, sig, since, result, seen, dies, fails,
          bot, ver, posted, last>>

Has == bot \in {"thinking", "streaming", "final"}
\* signature(replies): the reply's edits, and whether there is one.
Sig == IF Has THEN ver + 1 ELSE 0
\* settle's `provisional`: one reply, unedited, posted within the placeholder time.
Provisional == PlaceholderRule /\ Has /\ ver = 0 /\ posted - asked < Placeholder

Init == /\ t = 0 /\ pc = "start" /\ posts = 0 /\ rows = 0
        /\ asked = None /\ deadline = None /\ until = None /\ sig = None /\ since = None
        /\ result = "none" /\ seen = None /\ dies = 0 /\ fails = 0
        /\ bot = "none" /\ ver = 0 /\ posted = None /\ last = None

Botless == UNCHANGED <<bot, ver, posted, last>>
Callless == UNCHANGED <<pc, posts, rows, asked, deadline, until, sig, since, result, seen, dies,
                        fails>>

Post == /\ pc = "start"
        /\ posts' = posts + 1
        /\ asked' = IF asked = None THEN t ELSE asked
        /\ pc' = "posted"
        /\ UNCHANGED <<t, rows, deadline, until, sig, since, result, seen, dies, fails>> /\ Botless

Record == /\ pc = "posted"
          /\ \/ rows' = rows + 1
             \/ UNCHANGED rows                                   \* RecordFail
          /\ pc' = "recorded"
          /\ UNCHANGED <<t, posts, asked, deadline, until, sig, since, result, seen, dies, fails>>
          /\ Botless

ParkFirst == /\ pc = "recorded"
             /\ deadline' = t + Wait /\ until' = t + Poll
             /\ sig' = None /\ since' = None
             /\ pc' = "parked"
             /\ UNCHANGED <<t, posts, rows, asked, result, seen, dies, fails>> /\ Botless

Wake == /\ pc = "parked" /\ t >= until
        /\ pc' = IF Checkpoint THEN "polling" ELSE "start"
        /\ UNCHANGED <<t, posts, rows, asked, deadline, until, sig, since, result, seen, dies,
                       fails>>
        /\ Botless

Poll1 == /\ pc = "polling"
         /\ LET quiet == IF Sig = sig /\ since # None THEN since ELSE t IN
              IF Has /\ ~Provisional /\ t - quiet >= Quiet
                THEN /\ result' = "answered" /\ seen' = ver /\ pc' = "done"
                     /\ UNCHANGED <<until, sig, since>>
              ELSE IF Deadline /\ t >= deadline
                THEN /\ result' = (IF Has THEN "partial" ELSE "silent") /\ pc' = "done"
                     /\ UNCHANGED <<until, sig, since, seen>>
              ELSE /\ until' = t + Poll /\ sig' = Sig /\ since' = quiet /\ pc' = "parked"
                   /\ UNCHANGED <<result, seen>>
         /\ UNCHANGED <<t, posts, rows, asked, deadline, dies, fails>> /\ Botless

PollFail == /\ pc = "polling" /\ fails < MaxFail
            /\ fails' = fails + 1
            /\ IF ~Deadline \/ t < deadline
                 THEN /\ until' = t + Poll /\ pc' = "parked" /\ UNCHANGED result
                 ELSE /\ result' = "failed" /\ pc' = "done" /\ UNCHANGED until
            /\ UNCHANGED <<t, posts, rows, asked, deadline, sig, since, seen, dies>> /\ Botless

Die == /\ dies < MaxDie /\ pc \in {"start", "posted", "recorded", "polling"}
       /\ dies' = dies + 1
       /\ pc' = IF pc = "polling" THEN "parked" ELSE "interrupted"
       /\ UNCHANGED <<t, posts, rows, asked, deadline, until, sig, since, result, seen, fails>>
       /\ Botless

\* The bot, once asked.
Placeholder1 == /\ bot = "none" /\ posts > 0 /\ t - asked < Placeholder
                /\ bot' = "thinking" /\ posted' = t /\ last' = t
                /\ UNCHANGED <<t, ver>> /\ Callless
Answer == /\ bot = "none" /\ posts > 0
          /\ bot' = "streaming" /\ posted' = t /\ last' = t
          /\ UNCHANGED <<t, ver>> /\ Callless
Edit == /\ bot \in {"thinking", "streaming"} /\ ver < MaxEdits
        /\ bot' = "streaming" /\ ver' = ver + 1 /\ last' = t
        /\ UNCHANGED <<t, posted>> /\ Callless
Finish == /\ bot = "streaming" /\ bot' = "final"
          /\ UNCHANGED <<t, ver, posted, last>> /\ Callless
Silence == /\ bot = "none" /\ posts > 0 /\ bot' = "gone"
           /\ UNCHANGED <<t, ver, posted, last>> /\ Callless

\* Time; a bot writing its answer changes it again within the quiet time, or has finished.
Tick == /\ t < T
        /\ bot = "streaming" => t + 1 - last < Quiet
        /\ t' = t + 1
        /\ Callless /\ Botless

Next == \/ Post \/ Record \/ ParkFirst \/ Wake \/ Poll1 \/ PollFail \/ Die
        \/ Placeholder1 \/ Answer \/ Edit \/ Finish \/ Silence \/ Tick

Spec == Init /\ [][Next]_vars

TypeOK == /\ t \in 0..T /\ posts \in 0..2 /\ rows \in 0..2 /\ dies \in 0..MaxDie
          /\ pc \in {"start", "posted", "recorded", "parked", "polling", "done", "interrupted"}
          /\ result \in {"none", "answered", "partial", "silent", "failed"}
          /\ bot \in {"none", "thinking", "streaming", "final", "gone"} /\ ver \in 0..MaxEdits

OnePost == posts <= 1

RealAnswer == result = "answered" => bot = "final" /\ seen = ver

Bounded == pc = "parked" => until < deadline + Poll
====
