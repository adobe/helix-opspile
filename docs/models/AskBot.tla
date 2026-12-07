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
   time of the question), or its answer; a status line, the placeholder changed while the bot is
   at work (StatusEdit: "I am checking Jira.", short); edits of the answer, each a new signature,
   which leave it short or make it long (STATUS_MAX); its answer as a new message instead of the
   status line, which it deletes (Replace); finishing; or silence.
   settle tells them apart (`working`): a placeholder is unedited and early; a status line is a
   reply the call saw change STATUS_CHANGES (2) times or more, and short (ChangesRule; without it,
   a status line the bot leaves unchanged for the quiet time is taken for its answer).
   Timing, which settle relies on and the model assumes (Tick): a bot that is writing its answer
   changes it again within the quiet time, or has finished; so does a bot at work with its status
   line, until the call has seen it change twice; only a placeholder, and a status line seen
   changing twice, wait longer before they change. A bot that waits longer than that between two
   changes of an answer is answered for what it had written; a fast bot whose whole answer comes
   within the placeholder time, unedited, is a placeholder until the deadline (partial), and so is
   a short answer the bot changed twice as the call watched.
   Time is in steps: Poll < Placeholder < Quiet < Wait, as TIMING and WAIT have them.

   Promises: a call posts at most once, whatever wakes it (OnePost); an answer is the bot's
   answer as it finished it, never a placeholder nor half of one it is still writing
   (RealAnswer); a call never parks past its deadline, so it ends a poll after it at the latest
   (Bounded).

   AskBot.cfg checks the call, its deaths and failed reads, with a bot that edits its placeholder
   into its answer; AskBotStatus.cfg with a bot that may be at work too (StatusBot: status lines,
   Replace), and without failed reads, to stay within npm test's time.

   AskBotBrokenCheckpoint.cfg is execute without its `api.checkpoint` branch: a wake posts the
   question again. AskBotBrokenPlaceholder.cfg is settle without its placeholder: a bot thinking
   longer than the quiet time is answered with its "thinking…". AskBotBrokenStatus.cfg is settle
   without its status lines: a bot at work that leaves its status line for the quiet time is
   answered with it ("I am checking Jira."). AskBotBrokenDeadline.cfg is poll without the
   deadline: a silent bot keeps the call parked for ever.

   Code (compared with this model; `npm run models -- --stamp AskBot` after comparing):
     src/agent/askbot.js postQuestion f7bb5482
     src/agent/askbot.js recordAsk bacd9fdf
     src/agent/askbot.js settle 8fcf28dc
     src/agent/tools.js askBotTools 4ad9807d
*)
EXTENDS Integers

CONSTANTS Poll, Placeholder, Quiet, Wait, \* TIMING.poll, .placeholder, .quiet; the wait
          T,                              \* the last step of time
          MaxEdits, MaxDie, MaxFail,
          StatusBot,                      \* the bot may be one at work: status lines, Replace
          Checkpoint,                     \* a wake polls from its checkpoint
          PlaceholderRule,                \* settle tells a placeholder from an answer
          ChangesRule,                    \* and a status line, by its changes, from an answer
          Deadline                        \* settle and the TRANSIENT path end at the deadline

None == -1

\* The call: chg, the changes of the reply it has seen (changesSeen, its checkpoint's `edits`,
\* up to STATUS_CHANGES). The bot: its reply (bot), its edits (ver), when it was posted (posted),
\* last changed (last), and whether it is longer than a status line (long).
VARIABLES t, pc, posts, rows, asked, deadline, until, sig, since, result, seen, dies, fails,
          chg, bot, ver, posted, last, long
vars == <<t, pc, posts, rows, asked, deadline, until, sig, since, result, seen, dies, fails,
          chg, bot, ver, posted, last, long>>

Has == bot \in {"thinking", "streaming", "final"}
\* signature(replies): which reply there is (its ts) and its edits, or none.
Sig == IF Has THEN 1 + ver + (MaxEdits + 1) * posted ELSE 0
\* changesSeen: the same reply as the last read saw, edited since, counts one more change; one
\* seen for the first time has changed once if edited.
Same == sig # None /\ sig > 0 /\ (sig - 1) \div (MaxEdits + 1) = posted
Chg == IF ~Has THEN 0
       ELSE IF ~Same THEN (IF ver > 0 THEN 1 ELSE 0)
       ELSE IF ver # (sig - 1) % (MaxEdits + 1) /\ chg < 2 THEN chg + 1 ELSE chg
\* settle's `provisional`: a placeholder (unedited, posted within the placeholder time) or a
\* status line (seen changing twice, and short).
Provisional == PlaceholderRule /\ Has
               /\ \/ ver = 0 /\ posted - asked < Placeholder
                  \/ ChangesRule /\ Chg >= 2 /\ ~long

Init == /\ t = 0 /\ pc = "start" /\ posts = 0 /\ rows = 0
        /\ asked = None /\ deadline = None /\ until = None /\ sig = None /\ since = None
        /\ result = "none" /\ seen = None /\ dies = 0 /\ fails = 0 /\ chg = 0
        /\ bot = "none" /\ ver = 0 /\ posted = None /\ last = None /\ long = FALSE

Botless == UNCHANGED <<bot, ver, posted, last, long>>
Callless == UNCHANGED <<pc, posts, rows, asked, deadline, until, sig, since, result, seen, dies,
                        fails, chg>>

Post == /\ pc = "start"
        /\ posts' = posts + 1
        /\ asked' = IF asked = None THEN t ELSE asked
        /\ pc' = "posted"
        /\ UNCHANGED <<t, rows, deadline, until, sig, since, result, seen, dies, fails, chg>>
        /\ Botless

Record == /\ pc = "posted"
          /\ \/ rows' = rows + 1
             \/ UNCHANGED rows                                   \* RecordFail
          /\ pc' = "recorded"
          /\ UNCHANGED <<t, posts, asked, deadline, until, sig, since, result, seen, dies, fails,
                         chg>>
          /\ Botless

ParkFirst == /\ pc = "recorded"
             /\ deadline' = t + Wait /\ until' = t + Poll
             /\ sig' = None /\ since' = None /\ chg' = 0
             /\ pc' = "parked"
             /\ UNCHANGED <<t, posts, rows, asked, result, seen, dies, fails>> /\ Botless

Wake == /\ pc = "parked" /\ t >= until
        /\ pc' = IF Checkpoint THEN "polling" ELSE "start"
        /\ UNCHANGED <<t, posts, rows, asked, deadline, until, sig, since, result, seen, dies,
                       fails, chg>>
        /\ Botless

Poll1 == /\ pc = "polling"
         /\ LET quiet == IF Sig = sig /\ since # None THEN since ELSE t IN
              IF Has /\ ~Provisional /\ t - quiet >= Quiet
                THEN /\ result' = "answered" /\ seen' = ver /\ pc' = "done"
                     /\ UNCHANGED <<until, sig, since, chg>>
              ELSE IF Deadline /\ t >= deadline
                THEN /\ result' = (IF Has THEN "partial" ELSE "silent") /\ pc' = "done"
                     /\ UNCHANGED <<until, sig, since, seen, chg>>
              ELSE /\ until' = t + Poll /\ sig' = Sig /\ since' = quiet /\ chg' = Chg
                   /\ pc' = "parked"
                   /\ UNCHANGED <<result, seen>>
         /\ UNCHANGED <<t, posts, rows, asked, deadline, dies, fails>> /\ Botless

PollFail == /\ pc = "polling" /\ fails < MaxFail
            /\ fails' = fails + 1
            /\ IF ~Deadline \/ t < deadline
                 THEN /\ until' = t + Poll /\ pc' = "parked" /\ UNCHANGED result
                 ELSE /\ result' = "failed" /\ pc' = "done" /\ UNCHANGED until
            /\ UNCHANGED <<t, posts, rows, asked, deadline, sig, since, seen, dies, chg>>
            /\ Botless

Die == /\ dies < MaxDie /\ pc \in {"start", "posted", "recorded", "polling"}
       /\ dies' = dies + 1
       /\ pc' = IF pc = "polling" THEN "parked" ELSE "interrupted"
       /\ UNCHANGED <<t, posts, rows, asked, deadline, until, sig, since, result, seen, fails,
                      chg>>
       /\ Botless

\* The bot, once asked. A placeholder and a status line are short; an answer short or long.
Placeholder1 == /\ bot = "none" /\ posts > 0 /\ t - asked < Placeholder
                /\ bot' = "thinking" /\ posted' = t /\ last' = t /\ long' = FALSE
                /\ UNCHANGED <<t, ver>> /\ Callless
Answer == /\ bot = "none" /\ posts > 0
          /\ bot' = "streaming" /\ posted' = t /\ last' = t /\ long' \in BOOLEAN
          /\ UNCHANGED <<t, ver>> /\ Callless
StatusEdit == /\ StatusBot /\ bot = "thinking" /\ ver < MaxEdits
              /\ ver' = ver + 1 /\ last' = t
              /\ UNCHANGED <<t, bot, posted, long>> /\ Callless
Edit == /\ bot \in {"thinking", "streaming"} /\ ver < MaxEdits
        /\ bot' = "streaming" /\ ver' = ver + 1 /\ last' = t /\ long' \in BOOLEAN
        /\ UNCHANGED <<t, posted>> /\ Callless
Replace == /\ StatusBot /\ bot = "thinking" /\ t > posted
           /\ bot' = "streaming" /\ ver' = 0 /\ posted' = t /\ last' = t /\ long' \in BOOLEAN
           /\ UNCHANGED t /\ Callless
Finish == /\ bot = "streaming" /\ bot' = "final"
          /\ UNCHANGED <<t, ver, posted, last, long>> /\ Callless
Silence == /\ bot = "none" /\ posts > 0 /\ bot' = "gone"
           /\ UNCHANGED <<t, ver, posted, last, long>> /\ Callless

\* Time; a bot writing its answer changes it again within the quiet time, or has finished; so
\* does one at work with its status line, until the call has seen it change twice.
Tick == /\ t < T
        /\ bot = "streaming" => t + 1 - last < Quiet
        /\ bot = "thinking" /\ ver > 0 /\ chg < 2 => t + 1 - last < Quiet
        /\ t' = t + 1
        /\ Callless /\ Botless

Next == \/ Post \/ Record \/ ParkFirst \/ Wake \/ Poll1 \/ PollFail \/ Die
        \/ Placeholder1 \/ Answer \/ StatusEdit \/ Edit \/ Replace \/ Finish \/ Silence \/ Tick

Spec == Init /\ [][Next]_vars

TypeOK == /\ t \in 0..T /\ posts \in 0..2 /\ rows \in 0..2 /\ dies \in 0..MaxDie
          /\ pc \in {"start", "posted", "recorded", "parked", "polling", "done", "interrupted"}
          /\ result \in {"none", "answered", "partial", "silent", "failed"}
          /\ bot \in {"none", "thinking", "streaming", "final", "gone"} /\ ver \in 0..MaxEdits
          /\ chg \in 0..2 /\ long \in BOOLEAN

OnePost == posts <= 1

RealAnswer == result = "answered" => bot = "final" /\ seen = ver

Bounded == pc = "parked" => until < deadline + Poll
====
