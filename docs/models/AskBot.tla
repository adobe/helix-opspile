---- MODULE AskBot ----
(* One `ask_bot` call (askBotTools in src/agent/tools.js, src/agent/askbot.js) and the bot it
   asks: the post, the record, the parks and wakes of the call, and the bot answering in the
   Slack thread as it likes. docs/STATE-MACHINES.md, "Question to a bot"; `npm run models`
   checks it.

   The call's steps, each one call or one D1 statement (before them, whose the conversation is,
   `asker`: a thread's key, or a knowledge base's sidebar conversation, `kbAsker`; read once, and
   a refusal posts nothing, so it is the call's start and not a step of its own):
     Post      postQuestion: chat.postMessage (once the channel is checked)
     Record    recordAsk: INSERT … ON CONFLICT DO UPDATE (RecordFail: D1 failed, logged, and
               the call goes on)
     ParkFirst the first park: deadline the wait from now, nothing seen yet
     Wake      the harness wakes the park at or after its `until` (late, as an alarm may be);
               execute runs with the checkpoint (`api.checkpoint`: poll) (Checkpoint: without
               that branch, a wake runs the call from its start)
     Poll      readReplies, then settle with the checkpoint's `sig`, `since`, `edits` and
               `first`: answered, partial or silent, or another park (`until` a poll later, the
               new ones)
     PollFail  readReplies failed with a TRANSIENT error: another park before the deadline, else
               the call fails
     Die       the object dies: a call cut off while it runs is `interrupted`, never run again
               (not replay-safe); a wake cut off is woken again from the same park
   The bot, once the question is posted: a placeholder (Placeholder: within the placeholder
   time of the question; a slow bot's, SlowBot, later too, in the words of a bot at work or in
   others, `words`), or its answer; a status line, the placeholder changed while the bot is
   at work (StatusEdit: "I am checking Jira.", short); edits of the answer, each a new signature,
   which leave it short or make it long (STATUS_MAX); its answer as a new message instead of the
   status line, which it deletes (Replace); finishing; or silence.
   settle tells them apart (`working`): a placeholder is unedited, and early, or short and in the
   words of a bot at work (WordsRule, `atWork`; without it, a slow bot's placeholder left for
   longer than the hold time is taken for its answer); a status line is a reply the call saw
   change STATUS_CHANGES (2) times or more, and short (ChangesRule; without it, a status line the
   bot leaves unchanged for the quiet time is taken for its answer). A reply that is neither, but
   the first the call saw, alone, short and unedited, counts only once unchanged for the hold time
   (`held`, HoldRule; without it, a slow bot's placeholder in other words is taken for its
   answer after the quiet time). What the call tells the agent of either guess (`unsure`) is
   not modeled: no promise is about it. The call has one reply at a time here, and the bot replaces it
   once at most, so a flag (`other`) is the checkpoint's `first`.
   Timing, which settle relies on and the model assumes (Tick): a bot that is writing its answer
   changes it again within the quiet time, or has finished; so does a bot at work with its status
   line, until the call has seen it change twice; a slow bot whose late placeholder is not in the
   words of a bot at work changes it within the hold time. Only an early placeholder, a late one
   in a bot at work's words, and a status line seen changing twice wait longer before they change.
   A bot that waits longer than that between two changes of an answer is answered for what it had
   written, and one that leaves a placeholder in other words longer than the hold time is answered
   with it, as unsure; a fast bot whose whole answer comes within the placeholder time, unedited,
   is a placeholder until the deadline (partial), and so is a short answer the bot changed twice
   as the call watched. An answer in a bot at work's words is left out: it would only wait for the
   deadline too, which none of the promises minds.
   Time is in steps: Poll < Placeholder < Quiet < Hold < Wait, as TIMING and WAIT have them. It
   starts with the question (Tick): every time is measured from it, so steps before it would only
   be the same runs again, later and shorter.

   Promises: a call posts at most once, whatever wakes it (OnePost); an answer is the bot's
   answer as it finished it, never a placeholder nor half of one it is still writing
   (RealAnswer); a call never parks past its deadline, so it ends a poll after it at the latest
   (Bounded).

   AskBot.cfg checks the call, its deaths and failed reads, with a bot that edits its placeholder
   into its answer; AskBotStatus.cfg with a bot that may be at work too (StatusBot: status lines,
   Replace), and without failed reads, to stay within npm test's time; AskBotSlow.cfg with a slow
   bot (SlowBot: its placeholder late, and left for longer than the quiet time), with one edit and
   without failed reads.

   AskBotBrokenCheckpoint.cfg is execute without its `api.checkpoint` branch: a wake posts the
   question again. AskBotBrokenPlaceholder.cfg is settle without its placeholder: a bot thinking
   longer than the quiet time is answered with its "thinking…". AskBotBrokenStatus.cfg is settle
   without its status lines: a bot at work that leaves its status line for the quiet time is
   answered with it ("I am checking Jira."). AskBotBrokenSlow.cfg is settle as it was before the
   slow bot's rules, neither words nor hold: a slow bot's placeholder, posted after the
   placeholder time and left for the quiet time, is answered with. AskBotBrokenWords.cfg is settle
   without the words: a slow bot at work for longer than the hold time is answered with its
   placeholder. AskBotBrokenHold.cfg is settle without the hold: one whose placeholder is in other
   words is answered with it after the quiet time. AskBotBrokenDeadline.cfg is poll without the
   deadline: a silent bot keeps the call parked for ever.

   Code (compared with this model; `npm run models -- --stamp AskBot` after comparing):
     src/agent/askbot.js postQuestion f7bb5482
     src/agent/askbot.js recordAsk bacd9fdf
     src/agent/askbot.js settle 85897beb
     src/agent/tools.js askBotTools 255aa76b
*)
EXTENDS Integers

CONSTANTS Poll, Placeholder, Quiet, Hold, \* TIMING.poll, .placeholder, .quiet, .hold
          Wait,                           \* the wait
          T,                              \* the last step of time
          MaxEdits, MaxDie, MaxFail,
          StatusBot,                      \* the bot may be one at work: status lines, Replace
          SlowBot,                        \* the bot may post its placeholder late, in any words
          Checkpoint,                     \* a wake polls from its checkpoint
          PlaceholderRule,                \* settle tells a placeholder from an answer
          WordsRule,                      \* and a late one by its words (atWork)
          HoldRule,                       \* holds a first reply, alone, short, unedited, longer
          ChangesRule,                    \* and tells a status line, by its changes, from an answer
          Deadline                        \* settle and the TRANSIENT path end at the deadline

None == -1

\* The call: chg, the changes of the reply it has seen (changesSeen, its checkpoint's `edits`,
\* up to STATUS_CHANGES), and other, whether it saw another reply before this one (`first`). The
\* bot: its reply (bot), its edits (ver), when it was posted (posted), last changed (last), whether
\* it is longer than a status line (long), and whether its placeholder is in the words of a bot at
\* work (words).
VARIABLES t, pc, posts, rows, asked, deadline, until, sig, since, result, seen, dies, fails,
          chg, other, bot, ver, posted, last, long, words
vars == <<t, pc, posts, rows, asked, deadline, until, sig, since, result, seen, dies, fails,
          chg, other, bot, ver, posted, last, long, words>>

Has == bot \in {"thinking", "streaming", "final"}
\* signature(replies): which reply there is (its ts) and its edits, or none.
Sig == IF Has THEN 1 + ver + (MaxEdits + 1) * posted ELSE 0
\* changesSeen: the same reply as the last read saw, edited since, counts one more change; one
\* seen for the first time has changed once if edited.
Same == sig # None /\ sig > 0 /\ (sig - 1) \div (MaxEdits + 1) = posted
Chg == IF ~Has THEN 0
       ELSE IF ~Same THEN (IF ver > 0 THEN 1 ELSE 0)
       ELSE IF ver # (sig - 1) % (MaxEdits + 1) /\ chg < 2 THEN chg + 1 ELSE chg
\* settle's `one.ts !== firstSeen`: the call saw another reply of the bot's before this one.
Other == other \/ (Has /\ sig # None /\ sig > 0 /\ ~Same)
\* settle's `provisional`: a placeholder (unedited: posted within the placeholder time, or short
\* and in the words of a bot at work) or a status line (seen changing twice, and short).
Provisional == PlaceholderRule /\ Has
               /\ \/ ver = 0 /\ posted - asked < Placeholder
                  \/ WordsRule /\ ver = 0 /\ ~long /\ words
                  \/ ChangesRule /\ Chg >= 2 /\ ~long
\* settle's `held`: neither, but the first reply the call saw, alone, short and unedited.
Held == PlaceholderRule /\ HoldRule /\ Has /\ ~Provisional /\ ver = 0 /\ ~long /\ ~Other

Init == /\ t = 0 /\ pc = "start" /\ posts = 0 /\ rows = 0
        /\ asked = None /\ deadline = None /\ until = None /\ sig = None /\ since = None
        /\ result = "none" /\ seen = None /\ dies = 0 /\ fails = 0 /\ chg = 0 /\ other = FALSE
        /\ bot = "none" /\ ver = 0 /\ posted = None /\ last = None /\ long = FALSE
        /\ words = FALSE

Botless == UNCHANGED <<bot, ver, posted, last, long, words>>
Callless == UNCHANGED <<pc, posts, rows, asked, deadline, until, sig, since, result, seen, dies,
                        fails, chg, other>>

Post == /\ pc = "start"
        /\ posts' = posts + 1
        /\ asked' = IF asked = None THEN t ELSE asked
        /\ pc' = "posted"
        /\ UNCHANGED <<t, rows, deadline, until, sig, since, result, seen, dies, fails, chg,
                       other>>
        /\ Botless

Record == /\ pc = "posted"
          /\ \/ rows' = rows + 1
             \/ UNCHANGED rows                                   \* RecordFail
          /\ pc' = "recorded"
          /\ UNCHANGED <<t, posts, asked, deadline, until, sig, since, result, seen, dies, fails,
                         chg, other>>
          /\ Botless

ParkFirst == /\ pc = "recorded"
             /\ deadline' = t + Wait /\ until' = t + Poll
             /\ sig' = None /\ since' = None /\ chg' = 0 /\ other' = FALSE
             /\ pc' = "parked"
             /\ UNCHANGED <<t, posts, rows, asked, result, seen, dies, fails>> /\ Botless

Wake == /\ pc = "parked" /\ t >= until
        /\ pc' = IF Checkpoint THEN "polling" ELSE "start"
        /\ UNCHANGED <<t, posts, rows, asked, deadline, until, sig, since, result, seen, dies,
                       fails, chg, other>>
        /\ Botless

Poll1 == /\ pc = "polling"
         /\ LET quiet == IF Sig = sig /\ since # None THEN since ELSE t IN
              IF Has /\ ~Provisional /\ t - quiet >= (IF Held THEN Hold ELSE Quiet)
                THEN /\ result' = "answered" /\ seen' = ver /\ pc' = "done"
                     /\ UNCHANGED <<until, sig, since, chg, other>>
              ELSE IF Deadline /\ t >= deadline
                THEN /\ result' = (IF Has THEN "partial" ELSE "silent") /\ pc' = "done"
                     /\ UNCHANGED <<until, sig, since, seen, chg, other>>
              ELSE /\ until' = t + Poll /\ sig' = Sig /\ since' = quiet /\ chg' = Chg
                   /\ other' = Other /\ pc' = "parked"
                   /\ UNCHANGED <<result, seen>>
         /\ UNCHANGED <<t, posts, rows, asked, deadline, dies, fails>> /\ Botless

PollFail == /\ pc = "polling" /\ fails < MaxFail
            /\ fails' = fails + 1
            /\ IF ~Deadline \/ t < deadline
                 THEN /\ until' = t + Poll /\ pc' = "parked" /\ UNCHANGED result
                 ELSE /\ result' = "failed" /\ pc' = "done" /\ UNCHANGED until
            /\ UNCHANGED <<t, posts, rows, asked, deadline, sig, since, seen, dies, chg, other>>
            /\ Botless

Die == /\ dies < MaxDie /\ pc \in {"start", "posted", "recorded", "polling"}
       /\ dies' = dies + 1
       /\ pc' = IF pc = "polling" THEN "parked" ELSE "interrupted"
       /\ UNCHANGED <<t, posts, rows, asked, deadline, until, sig, since, result, seen, fails,
                      chg, other>>
       /\ Botless

\* The bot, once asked. A placeholder and a status line are short; an answer short or long. Only
\* a placeholder's words count (`atWork` is asked of an unedited reply only): an edit drops them.
Late == posted - asked >= Placeholder
Placeholder1 == /\ bot = "none" /\ posts > 0 /\ (SlowBot \/ t - asked < Placeholder)
                /\ bot' = "thinking" /\ posted' = t /\ last' = t /\ long' = FALSE
                /\ words' \in IF SlowBot /\ t - asked >= Placeholder THEN BOOLEAN ELSE {FALSE}
                /\ UNCHANGED <<t, ver>> /\ Callless
Answer == /\ bot = "none" /\ posts > 0
          /\ bot' = "streaming" /\ posted' = t /\ last' = t /\ long' \in BOOLEAN
          /\ UNCHANGED <<t, ver, words>> /\ Callless
StatusEdit == /\ StatusBot /\ bot = "thinking" /\ ver < MaxEdits
              /\ ver' = ver + 1 /\ last' = t /\ words' = FALSE
              /\ UNCHANGED <<t, bot, posted, long>> /\ Callless
Edit == /\ bot \in {"thinking", "streaming"} /\ ver < MaxEdits
        /\ bot' = "streaming" /\ ver' = ver + 1 /\ last' = t /\ long' \in BOOLEAN
        /\ words' = FALSE
        /\ UNCHANGED <<t, posted>> /\ Callless
Replace == /\ StatusBot /\ bot = "thinking" /\ t > posted
           /\ bot' = "streaming" /\ ver' = 0 /\ posted' = t /\ last' = t /\ long' \in BOOLEAN
           /\ words' = FALSE
           /\ UNCHANGED t /\ Callless
Finish == /\ bot = "streaming" /\ bot' = "final"
          /\ UNCHANGED <<t, ver, posted, last, long, words>> /\ Callless
Silence == /\ bot = "none" /\ posts > 0 /\ bot' = "gone"
           /\ UNCHANGED <<t, ver, posted, last, long, words>> /\ Callless

\* Time, from the question on (steps before it would only be the same runs again, later and
\* shorter). A bot writing its answer changes it again within the quiet time, or has finished; so
\* does one at work with its status line, until the call has seen it change twice; and a slow bot
\* changes a late placeholder that is not in the words of a bot at work within the hold time.
Tick == /\ t < T /\ posts > 0
        /\ bot = "streaming" => t + 1 - last < Quiet
        /\ bot = "thinking" /\ ver > 0 /\ chg < 2 => t + 1 - last < Quiet
        /\ bot = "thinking" /\ ver = 0 /\ Late /\ ~words => t + 1 - last < Hold
        /\ t' = t + 1
        /\ Callless /\ Botless

Next == \/ Post \/ Record \/ ParkFirst \/ Wake \/ Poll1 \/ PollFail \/ Die
        \/ Placeholder1 \/ Answer \/ StatusEdit \/ Edit \/ Replace \/ Finish \/ Silence \/ Tick

Spec == Init /\ [][Next]_vars

TypeOK == /\ t \in 0..T /\ posts \in 0..2 /\ rows \in 0..2 /\ dies \in 0..MaxDie
          /\ pc \in {"start", "posted", "recorded", "parked", "polling", "done", "interrupted"}
          /\ result \in {"none", "answered", "partial", "silent", "failed"}
          /\ bot \in {"none", "thinking", "streaming", "final", "gone"} /\ ver \in 0..MaxEdits
          /\ chg \in 0..2 /\ other \in BOOLEAN /\ long \in BOOLEAN /\ words \in BOOLEAN

OnePost == posts <= 1

RealAnswer == result = "answered" => bot = "final" /\ seen = ver

Bounded == pc = "parked" => until < deadline + Poll
====
