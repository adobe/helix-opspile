# State machines

opspile has ten status columns, `channel_requests.status`, `bash_requests.status`,
`tool_requests.status`, `portal_requests.status`, `org_merge_requests.status`,
`org_partner_requests.status`, `member_requests.status`, `github_install_requests.status`,
`follow_reports.status` and `questions.status` (and the customer portal, in its own database, `lobbies.status` and
`integration_requests.status`). Everything
else that has a lifecycle keeps it in the shape of its data: a nullable timestamp, a watermark, whether a row exists, a lease,
a key in a Durable Object's storage, a flag in the page. Those are state machines all the same, and
this is the list of them, so that a change to one can start from what it is.

Each entry gives the states, where they live, and what keeps the transitions right.

## The rules they follow

Most bugs in these machines have been one of three kinds. Before changing a lifecycle, check it
against these.

1. **A retry must not skip what the first try did not finish.** A job's guard ("this was done") is
   written last, after everything it guards. If a guard has to be written first, what is left to do
   is written with it, as a column a sweep can find. See re-threading and re-filing.
2. **A failure that may pass is not a final state.** Storing the outcome of a failed attempt as
   though it were the answer ends the machine there. Keep it open, and let the queue or a sweep ask
   again. See backfills and injection verdicts.
3. **"Refused" and "do not know" are different states.** A lost answer says nothing about what
   happened. See the reply send.

Those whose steps interleave have a TLA+ model in [docs/models](models/README.md), which `npm test`
checks; an entry says where it has one. A change to such a lifecycle changes its model too.

And one for writes: **a write to shared state names what it started from**, as a version
(`drafts.updated_at`), a sealed value (`mcp_servers.oauth`) or a status (`WHERE status = 'open'`), so
that whoever comes second finds out instead of overwriting.

## Threads and messages

**Message file.** absent → live → edited → tombstone. `merge` in `src/channels.js`: a file only moves
to a newer `version` (or, at the same version, to what a higher `FORMAT` writes differently: its
body or `dropped`), and a tombstone is final, so a replay in any order comes out the same. Jobs of
one message run at once (its post and, seconds later, its deletion by Undo), so `writeMessage` puts
only over the object it read (its etag, or none there) and, when another write came first, reads
and merges again, five times at most; a blind put let a post that read before the deletion wrote
put the live message back over its tombstone. What makes
one is the platform's deletion event (Slack `message_deleted`, a Discord deletion the poller found,
a portal message's `deletedAt`) or, on Teams, a fetched copy with `deletedDateTime` or the `deleted`
change notification itself, since Graph answers 404 for a deleted channel message. A message restored
on the platform afterwards stays a tombstone.

**Weekly trend count.** A live counted message contributes one to its platform thread and UTC
week. Migration 0123 seeds the counts; insert, update and delete triggers keep them transactionally.
The last contribution leaving removes the row. Logical groups and channel kinds are resolved
when read, not stored in the counts.

**Team inbox entry totals.** `inbox_groups` (migration 0124) holds, per team and inbox entry
(`COALESCE(logical_thread, thread)`), how many of its threads count, their messages and their
newest activity: what `teamPage` (src/api.js) grouped from every thread of the team on each load.
A thread counts unless it is `ignore` or a channel thread with no message with an author
(`hasPost`). Triggers on `threads` (insert, delete, and an update of `team`, `logical_thread`,
`kind`, `last_at`, `any_at` or `messages`) add the new values to the entry the thread is in now and
take the old ones from the one it was in, in the same transaction; the newest activity is looked
up again only when the thread that had it leaves its entry, stops counting or gets older. Triggers
on `messages` count a channel thread's entry again when a message with an author comes or goes and
the thread has no person's message (`last_at` NULL), the one case where messages decide whether a
thread counts. The row of an entry nothing counts in is removed. A migration that rebuilds
`threads` or `messages` drops these triggers: it creates them again.

**Read watermark.** One moving position per person and thread (`watermarks`, `advanceWatermark` in
`src/threads.js`). The write is conditional on being newer, so it never moves back. Posting moves
it: one's own message as it is indexed, a post as the opspile app as it is sent (`recordAppPost`).
What the viewer sees as read is the later of it and their last post anywhere in the thread's inbox
entry (`inboxReadFacts`, computed with the unread counts in one query): a group's other threads, and a thread folded in after the post, are read up to
there too. Nothing read (before either) counts toward the red badge, or makes a thread unread.
Before a bot's answer to you counted (migration 0121), the inbox read a thread up to its last
person's message (`last_at`) only: that migration moved every watermark that had read that far past
the bots' replies after it (`any_at`), so old threads did not come back unread. Its model is
[ReadFlush.tla](models/ReadFlush.tla), with the room's read flush.

**Room reconnect.** A closed socket reserves its room until its retry. Failed handshakes back off
from three seconds to about a minute, with jitter. From the second failure on, the tab refreshes
its allowed rooms at most once per minute for this view and drops rooms no longer listed. A
successful connection resets the delay; changing view cancels old retries. The server checks
access on every connection.

**Room read flush.** idle → pending → flushed (`read:*` and the alarm, `src/room.js`). A read sets
the alarm before it is broadcast, which reads D1 and may fail: a pending read always has an alarm.
The flush deletes a key only if it still holds what was written: D1 lets other events in, and a
newer read may have arrived. It deletes them only after it announced them: a throw before then (D1
overloaded, in a write or in `recipients`) leaves them for the retry, which writes them again (a
no-op) and announces them. A read whose write fails for good (its person was deleted: a FOREIGN
KEY constraint; only SQLite's constraint failures, `lasting` in `src/room.js`: any other error
may pass, and is retried) is logged and deleted with the others, unannounced,
so that it does not hold up the room's other reads on every run. The runtime retries a throw six times, then sets no alarm: the last
retry catches its throw and sets an alarm of its own, five minutes later, so no kept read waits for
the room's next read. The room announces a read twice: `read` when it is pending, `reads`
once it is flushed, with the bookmark of the D1 session that wrote it, so that with read
replication on a reload reads a copy that has it. Until then the inbox has the thread unread, so
the other pages reload on `reads`, not on `read` (`heardRead` in `ui/inbox.js`), and the page that
sent a read holds it for 30 seconds (`readsSent`, `keepReads`): a reload meanwhile shows the thread
read unless something came in after the read. An open conversation advances each platform thread
through the messages the pane actually showed, including bot replies. A live arrival advances it
when the reader is following the conversation or reaches the bottom. An HTTP receipt that fails
transiently is retried once. [ReadFlush.tla](models/ReadFlush.tla) models it.

**Thread grouping.** undecided → new topic, or folded by burst, reply, incident, monitor, Clef,
vector or skeleton → (a folded conversation root that gets a person's reply in its own platform
thread, or a burst member that somebody else answered in its own, as the root of its group
before it) splitting
→ split (`threads.logical_*` and `split_from`, `src/rethread.js`). `skeleton_hash` is written
before the work that can fail, and `rethreaded_at` after all of it. So a retry starts from the top,
and a hash without a decision means the job died, which `sweepRethreads` picks up. For a keyed
alert (kind `alert`), the marker is unique to the root; the match uses the indexed message's
`alert_key`. The decision reads the candidate's group
in its UPDATE: when a firing's copy joins the original while its recovery joins the copy, either
the copy's scan takes the recovery with it, or the recovery sees the original. AlertFold.tla
checks the three indexed roots with retries; AlertFoldBroken.cfg reads the group separately and
leaves the recovery pointing at the copy, a chain. A root skipped on purpose (a system notice) has no
hash. One that is skipped after a job died on it (its file is gone, or an edit emptied it) gets
`rethreaded_at`, since asking again finds the same. Split is final: `logical_via = 'split'`,
`logical_thread` cleared and `rethreaded_at` moved to the split (for the export sweep), and neither
a forced re-threading nor a burst pulls it in again. The split is conditional on the group the root
is in (`WHERE logical_thread = ?`), so it only undoes the fold it saw. Since that write is its guard
and comes first, it writes what is left with it: `split_from`, the group it left. While that is set,
the split is unfinished (its root file, the burst roots that go along, the open inboxes), and the
reply's retry, a later reply, or re-threading (which `sweepRethreads` sends out for it an hour
after `rethreaded_at`) finishes it; each step can be done again, a burst root that moved already is
moved again, and `split_from` is cleared last. A fold as an addressed reply
(`logical_via = 'reply'`: the root @-mentions somebody of the conversation, minutes after its latest
message) is never split: the conversation went on in that platform thread, so the replies there are
the group's. A burst member is split only as above (`apart` in `src/rethread.js`), by a reply to it
or to the root before it, whichever comes second. Routed is final the other way:
a folded root whose platform thread got one of its group's replies (the entry's latest, `target` in
`src/post.js`) gets `routed_at`, set once (`routed_at IS NULL`) and before the post goes out, so the
reply cannot arrive first and split it. It is never cleared, also not when the post fails: a root
kept in its group is no harm, and a lost answer may have been posted. Neither `dethread` nor a
forced re-threading moves it, nor does a split take it along in a burst. A deleted root takes no
one in (no burst joins it), but a group whose first root is deleted later keeps its key: the inbox
reads its entry from the members that are still there (`latestMember`, `fold` in `src/api.js`).
Since a reply in the inbox and a re-threading can come between any two steps, every write of the
split, of the burst it takes along and of a re-threading's decision is conditional: on the group it
read, on `routed_at IS NULL`, and (a re-threading's) on the root being neither split nor routed
meanwhile. So are the re-threading's writes after its decision, the burst root after it and the
roots that move with it: on neither that root nor the re-threaded one being split meanwhile. A split
can still land between its decision and its last root file, and write its files before the
re-threading does: so it reads the root again at its end, and finishes a split it finds once more
(`splitOut`), after its own writes. Only a re-threading that dies in that gap leaves a root file
naming the group (nothing reads it back; the rows are right). [docs/models/Split.tla](models/Split.tla)
checks it, with the retries, dead jobs and the sweep.

**Thread label.** unlabeled → current → stale (`labels.labeled_through`, `src/label.js`). Labeling
what was labeled already is a no-op. `sweepLabels` picks up recent threads with a person's message
after their label. `labeled_through` means that Clef read the thread, so nothing else writes it: a
thread whose files are missing is recorded in `dead_jobs`, and the sweep leaves it for a day.
Its title is written with it, below.
A label written before migration 0059 has no `tech` (null, not `{}`): the thread view then shows no
technologies until the thread is labeled again (`POST /api/admin/relabel`).

**Thread title.** none → titled (Clef accepted the draft) | wanted → asked → the agent's
(`labels.title`, `title_by`, `title_wanted`, `title_asked`, migration 0135; `titleThread` and
`setTitle` in `src/label.js`, `askForTitle` in `src/agent/stub.js`, `src/agent/retitle.js`). Every
label of a channel thread drafts a title with the title model and asks Clef whether it fits the
messages (`titleQuestion`, at least `TITLE_MIN`); a thread of messages that say nothing
(`saysNothing`) gets none without asking. A draft Clef accepts is the title, and the thread wants
none. One it rejects is no title: the title the thread had stays when Clef accepts it, and otherwise
the thread has none and wants one (`title_wanted`, the label's time, kept by the next rejections and
cleared by an accepted draft or the agent's title). A label that leaves it wanting one sends `{
retitle }` after its write, and the label job's retry, which finds the label unchanged, sends it
again while it wants one unasked (within half an hour of the label, `RESEND_MS`: a thread without
an agent wants one for good, and other jobs that find its label unchanged send nothing), so a job
that died between the two loses no ask. That job asks
the entry's agent (its `retitle`, set_title in the `label` tool), once per mark (the operation id),
and marks the label asked only after the agent took it and only while it still wants that mark,
so a job that dies before is asked again by its retry. Not when it is
asked already, its entry has the agent's title, or there is no agent (turned off, `label` off, a
quiet channel): then it keeps wanting one, untold, and keeps the title it had (one Clef accepts) or
shows its first words, until a draft Clef accepts, or the next label once it has an agent. The
agent's title (set_title, any time) holds: `title_by` is `agent`, the entry's threads want none,
and no label job writes the title again or asks the title model, until the agent sets another. The
label's upsert leaves the title as the row has it then where it has the agent's title, and where
the job writes none (the title model or Clef failed, or the agent's title was read), not the one
the job read, which another job or the agent may have replaced: so no job writes over the agent's
title, a guess written before goes with the next label whose model answered, and none comes back
(docs/models/LabelTitle.tla, with label and retitle jobs at once, delivered again and failing, and
the agent turned on meanwhile). A job that read fewer messages can still write after one that read
more, its whole label with its older `labeled_through`, which the next label or the sweep writes
again.

**What a thread shows, by index.** `thread_tech` (migration 0072, `src/follows.js`) is derived from
`labels.tech`: one row per technology, written in the same `db.batch` as the label (all of the
thread's rows deleted, then what the label shows inserted), so the two never disagree, and the
migration fills it from the labels there were. A label without `tech` has no rows, as above. It is
what following a technology reads (below); a relabel that changes it says what it gained and lost,
and the label job tells the rooms of the teams that follow those (`announceFollowed` in
`src/normalizer.js`), best effort, as every room's.

**Topic answers.** unasked → answered → asked again by the next label, per thread and path below the
areas (`labels.subtopics`, `thread_areas`, `topic_backfills`, migration 0153; src/label.js
`askDown`, src/topicbackfill.js). A path is answered when its key is in `labels.subtopics`; NULL or
no key is unasked, never no. Each label writes the thread's whole set: its keys, and their rows of
`thread_areas` (all of the thread's deleted, the areas and the yeses inserted), in the label's
batch, so the two never disagree. A path of a call that failed keeps what the label before said of
it, and so do the paths under it (`keepFailed`, of the label read before its Clef calls): a timeout
takes the thread out of no topic it was in; one the label before had not answered has neither key
nor row. The backfill asks what a label left unasked or could not ask (a topic written after it):
the cron claims a thread in `topic_backfills` (only while today's claims are fewer than
BACKFILL_PER_DAY, so two runs at once queue no more, and not within a day of its last, so a job
under way or delivered late is not sent beside itself) and sends its `{ topics }` jobs a minute
apart. The claim paces; it is no answer, and all that a job whose Clef call failed leaves, so the
thread is asked again the next day. A job reads the label (`labeled_at`, `subtopics`), then the
thread's rows and the tree, asks, and writes in one batch, per path, its row of `thread_areas` and
then its key, each only while `labeled_at` is the one it read (every label writes it anew) and the
path has no key. So a label written in between wins (the backfill writes nothing; that label asked
its paths, or the next backfill does), a job delivered twice at once keeps the first answer, and no
row is without its answer. A move (`topic_moves`) rewrites the rows and not the keys (as labels keep
the ids they were written with): a moved path's row has no key until the backfill asks it again, and
is replaced then. Model: [TopicBackfill.tla](models/TopicBackfill.tla) (a label and two backfill
jobs at once, a topic compiled meanwhile, calls failing; `Broken` configurations: no `labeled_at`
guard, no guard on the key, the row's statement without the guard, a failed call stored as a no, a
relabel's failed call dropping what the label before said).

**Following a technology.** not followed → followed → not followed: a row in `team_follows` or
`person_follows` (migration 0072), nothing else. A team's area is the same, a row in
`team_follows_by` (migration 0105), worked out with `thread_areas` each time as the technologies are
with `thread_tech`; and so is what a person follows besides, a row in `person_follows_by` (a
customer, a person, an area, an account, a thread: migrations 0087, 0107). A followed thread is its
key: a re-threading that folds it into another entry brings that entry along, and taking the follow
back is the only way out. Configuration, like the shares: whose inbox has a
thread is worked out from it, its thread's `thread_tech` and its group each time
(`followingTeams`, `followersOf`), never stored, so a relabel, a re-threading or a follow taken back
moves the thread in or out of the inboxes at once, and nothing has to be undone. A person's row
counts for them whenever they are signed in, on an ops team or not (`COUNTED_PERSON_FOLLOWS`); one
who may no longer sign in (off every team, outside `SIGNIN_DOMAINS`) keeps the row, which opens
nothing, as nothing of theirs is asked for, and `entryFollowers` leaves them out. A relabel's room event names the technologies it gained or lost (`tech`), so
a person whose thread no longer shows what they follow still hears of it, and their inbox lets it go.

**Customer marks.** none → starred, unstarred and/or muted → (undone, or acted on) none
(`customer_marks`, migrations 0099 and 0137, `setMark` in `src/standing.js`). One row per person and
customer, each mark the time it was last set: setting it again moves it on, an undo puts back the
time it answered (`was`), an unmute (`PUT /api/follows { mute: false }`) clears it, and a row with
none left goes. Nothing is cleared by what happens later; what a mark does is worked out from its
time each time. `starred_at`: the customer is one of their regulars whatever their posting hours
say, and first in the column, above those with unread threads, even when inactive (`withStarred`,
added after `standingOf` has worked out the regulars). `unstarred_at`: their messages there before
it do not count toward their regulars (they may become one again by what they post after).
Unstarring is the one mark that changes two: it sets `unstarred_at` and clears `starred_at` in one
write, so a starred customer that is a regular by its posting hours too leaves the regulars as well;
one that is a regular by its star alone (by its hours as the unstar reads them) only loses the star,
`unstarred_at` left as it was, so its hours keep counting and a little more posting makes it a
regular, as it would have before it was starred. It answers the star it cleared (`starred`), and its
undo puts back both (`at` and `starred`; without `starred` the star stays as it is). A mute leaves
the star: the customer's threads leave the list all the same, and once the mute is lifted it is a
regular again. `muted_at`: the mute holds until they act on the customer, a
message of theirs in any of its threads after it (`mutedOrgs`); while it holds, none of the
customer's threads are in their personal view's list, neither by their channels nor by what they
follow (`inPersonalInbox` in `src/shares.js`), whoever else posts or mentions them. Their messages
before it do not count toward their regulars or being active. Muting changes the list only, not what
they may see or work (`inPersonalView`, `mayWork`). A mute and their follow of the customer are one
or the other (`changeFollow` in `src/following.js`): following it clears `muted_at`, and muting it
deletes the follow, in the same request; the Undo of either puts back both.

**Resolution.** Clef decides → resolved → reopened → Clef decides. Not stored: `resolution` in
`src/resolve.js` works it out from the staff ✅ on the root, the thread agent's resolution (an
`agent_labels` row, which counts as a ✅ from its `at`), the latest customer message and
`labeled_through`. A reopened thread stays open until Clef has read that message. `isResolved` is the
rule for everyone but the page, which has its own copy. The Resolve button's undo deletes the
agent's row as well as the person's ✅, so a thread only the agent resolved can be opened again by
anyone on the team.

**The agent's labels.** none → set → no longer held (`agent_labels`, `src/agentlabels.js`): one
row per platform thread and question, replaced by the agent's next answer, never stored as
expired. Whether a row holds is worked out on each read (`holds`): a kind always, the urgency and
the next actor while no person has posted after its `at` (`threads.last_at`, which bots do not
move, so the agent's own posts keep them). A row is written on the entry's latest member, and the
same question is deleted on the others in the same batch, so one row speaks for the group.

**Status pile.** critical, hot, you, waiting, silent, team, quiet. Not stored: `statusOf` in
`ui/inbox.js`, from the thread, the viewer and the clock (for normal and low urgency, a clock
that stops on weekends: `waitedFor`). Since nothing announces that time has
passed, the page looks again every minute while it is on screen.

**Channel filing.** filed → moving → re-filed (`src/refile.js`). "Moving" is not stored: a job's
payload and `threads.path` say where it stands. The watermarks of what has to be redone are cleared
before the thread row moves, since a retry compares against that row. Two things start a move: a
rule change in the admin pages (`plan`, `enqueueMoves`), and a change in what the rules read of one
channel (`followChange`): its name, its Teams team's name, its Slack Connect teams or a customer
portal channel's group (its customer's name), from a Slack rename event, a Teams notice of a
rename (which looks the channel up again), a portal event that names the channel
(`updateChannelName`; one without a group leaves it) or a lookup that finds them changed (a day
after the last, also from the cron). That one queues jobs only when the rules
classify the channel differently than before, before the channel's row is written (the row is
the guard: a failure to queue fails the job with the old row, and its retry finds the change
again; the jobs wait 30 seconds, so they read the new row), and before the message that came
with the change is filed: that message points its thread's row at the new folder, so a job moves both the folder it
was queued with and the row's. A rename event older than the channel's row (`fetched_at`: out of
order, or a replay of pile 1) changes nothing, and the write says so again, so of two handled at
once the later wins. A job from `followChange` carries the classification it moved from (`was`):
a thread a newer message already re-filed in its row still gets its derived data redone.
One job at a time moves a channel: a lease on its row (`channels.refile_by`, `refile_until`, 15
minutes at most), taken before the job reads the rules and given back when it is done, before it
queues the threads it did not get to. A job that finds it taken goes back to the queue for 30
seconds and reads the rules then, so the last rule change files the channel; one that dies keeps
it until it runs out. Two at once, each with the rules as they were when it started, once left
rows pointing at folders whose files the other had moved elsewhere. D1 that is overloaded turns a
job's statement away, and then, as often, the release after it: the lease would stay 15 minutes,
while that job's retry and the job of every change after it wait on it. So a job whose release
fails hands the lease over instead (`handOver`): the job again (where a step threw) or the job of
what it left (where it was done, even with nothing left) goes to the queue with the lease's token
(`lease`), and takes the lease where it still holds it (`refile_by` is the token), as one that is
free; a token whose lease ran out and went to another job waits as any job, without it. Where the
queue refuses that send too, the step's error is thrown, and the lease runs out. A handed-over job
counts as overloaded in its batch: the rest of the batch goes back to the queue (`shed`).
A rule change plans every channel the rules file elsewhere than its threads, not only those it
files elsewhere: a change that fails once it is saved (its plan's reads, the threads' read, the
queue refusing its send) has queued nothing, and the next change, the same saved again or any
other, queues those moves (`FixReplan`; planning only what a change moved found nothing to move
then, for good). The Unassigned list (Customers, Review) shows a channel the rules file under an
org already, whose threads have not moved yet, as being re-filed, not as one to assign
(`unassignedOrg`, `left`); its "Re-file again" saves the assignment again, for a job that was lost.
A rule change plans its moves once it is saved (`applyRules`), and a job reads the channel's row and
the rules again once through: when they changed meanwhile (an assignment undone while its job moved
the channel, whose plan found the rows not moved yet), every thread it filed goes again. A retry is
the job as it was queued, which names where the threads were, not where it put them: what it moved
and has not written in a row yet (a thread left half moved when the budget ran out, or the thread it
was moving when it threw) goes to the job of what it left, with its new folder, so rules changed by
then move it from there too. A message is filed with the rules its batch read (`cache.rules`), which
may be from before a change whose job has moved the thread since; so once filed, it reads its
thread's row as it was (in the batch that writes it: `indexMessage`), the channel's row and the rules
again, and queues its thread's move from both folders when the row said another folder or the rules
file the channel elsewhere now (`followMessage`). When that check fails (D1 overloaded, or anything
else), the thread is queued from both folders all the same and the message goes on: delivered again,
it would find its own row and no longer know where the thread was. Where a thread's files may be
besides its row's folder is on record in the row itself (`threads.refile_from`, migration 0127: a
JSON array of folders), written before anything could lose it: the upsert that points the row at
another folder adds the one it named (no statement of its own), and a job adds the folder it moves
a thread's files to before it moves the first (one statement per thread it moves). A message's
check, and a job, move the thread from those folders too, and the job's row update takes away what
it moved and the folder it moved it to, and every other it read (a folder no channel's, with
nothing it could move); a job of a channel D1 does not know takes away the folders it names. Nothing
else clears it, so a message that reads one queues the thread's move again until a job has. So a message whose isolate goes away between its row and
the check, or whose `refile` send the queue refuses, is delivered again and finds the earlier
folder there; a job whose isolate goes away while it moves a thread, or before it queued what it
left, is delivered again and finds the folder it moved the files to there. A message the queue
gives up on leaves it for the thread's next message or job. [Refile.tla](models/Refile.tla) models
all of this (`Die`, `FixRecord`, `FixHandover`, `FixReplan`, Scenario "other").

**A follow rule's share.** wanted → shared → gone (`channel_teams` rows with `added_by`
`rule:<id>`; `src/followrules.js`). Not stored as a state: `syncFollowRules` works out what the
follow rules want from the rules and `channels` and writes the difference, after every rule change
(`applyRules` in `src/admin.js`, once the rules are saved) and on the cron, which also catches a
channel seen or renamed since and a sync that failed. It only adds where no row is (a share by hand
of the same channel and team stays a share by hand) and only deletes `WHERE added_by = 'rule:<id>'`,
so it never takes away a share by hand. A channel filed under the rule's team is not shared with it.
`DELETE /api/admin/share` refuses a rule's share: the cron would add it again. A team that follows
a customer is a follow rule of field `org` (`PUT /api/admin/org-follows` writes and deletes it): its
shares come and go with the channels the rules file under that customer, as a merge or a manual
assignment to another org changes them.

**Rule conflict.** open → settled or kept → open again (`src/ruleconflicts.js`). Computed from the
team rules and the channels on every read, never stored; a settled one is gone because the rules
changed, or because a manual assignment now decides each of its channels. A pair of rules whose
conflict is folded into another's (a narrower rule of the same team against the same rule) is no
conflict of its own: it is settled with that one, and its key is never listed. A kept one is a row of `rule_conflict_keeps` (migration 0086) with the conflict's
`fingerprint` (its rules, the folded ones too, and the channels both match): it is hidden while the fingerprint holds, and
open again once a rule or a channel of it changes. Settling names what it started from: the
fingerprint the page showed, or 409.

**Channel request.** open → confirmed, declined or withdrawn (`src/requests.js`). The one real status
column, and `CHECK` keeps it to those four; a partial unique index allows one open request per channel
and team. Every close is `WHERE status = 'open'`. Confirming claims the request first, then assigns;
a failed assignment settles it by what happened, in one batch that looks the assignment up itself
(`reopenRequest`): confirmed (`assigned`) if the channel is assigned to or shared with the team by
then, else open again, else (a newer one is open) withdrawn. A claim whose confirm died half way
(`status = 'confirmed'`, `outcome` NULL) is settled the same way by the cron once it is fifteen
minutes old (`sweepClaims`). [ClaimThenAct.tla](models/ClaimThenAct.tla) models it with
membership requests. `move` (migration 0071) is fixed when the
request is made: a move request confirms as a move whoever holds the channel, the others move it
only out of the admin team and share it otherwise.

**Merged org.** an org of its own ⇄ merged into another (`org_merges`, migration 0091;
`src/orgmerge.js`). Whether the row exists is the state, and the rules carry it: `loadRules` adds
each row as a rule of target `merge`, and `classify` files what the other rules give a merged slug
under the one it went into (`mergedOrg`), so every caller of the rules agrees, the normalizer too.
The merge is a rule change (`applyRules`, `only` the merged org's channels): planned with the
merge among the rules, its row written, then the moves queued, so a failure before the row moves
nothing and one after it leaves the moves to the queue, as any rule change. A merge into an org that
was itself merged is refused (409); what was merged into the merged org is pointed at the new one in
the same batch, so there is never a chain to follow. Undoing it deletes the row (and gives the org
its `orgs` row back, kept on the merge's); its channels move back the same way. What moved with it
(servers, secrets, follows, knowledge-base entries) stays.

**Merged team.** a team ⇄ gone, its channels and people the other team's (`src/teammerge.js`). Not
stored as a state: the merged team's row is deleted, and its rules name the other team. The merge is
a rule change (`applyRules`, `only` the channels with threads of the merged team, wherever the
rules file them): planned with the rewritten rules, refused when a channel of its threads would stay
under it (`left`), then one batch (the rules rewritten, its members, shares, follows and setup
moved, its own switches and catalog rows deleted, its row deleted), then the moves queued, so a
failure before the batch changes nothing and one after it leaves the moves to the queue (the next
rule change plans them again, `FixReplan` in [Refile.tla](models/Refile.tla)). Until a channel's
job has run, its threads are filed under a team that is gone. The knowledge base is copied after
the batch, `MAX_CHANGES` a commit: one that fails leaves the merge done and says what was not
copied. Every statement of the batch holds only while the team it goes into still has its row, and
the merged team's row is looked up after it: a merge into a team that another merge took away
first changes nothing and answers 409, so no one is moved into a team that is gone
([TeamMerge.tla](models/TeamMerge.tla), `FixHolds`). No undo.

**Duplicate pair.** unasked → Clef's verdict → stale → asked again; and dismissed ⇄ not
(`org_pairs`, src/orgmerge.js). A verdict is kept with the `fingerprint` of what Clef was shown
(both orgs' names, channels, domains and the signals): while it holds, Clef is not asked again; once
it changes, the old verdict is shown (`stale`) until the next list asks, at most `ASK_PER_LIST` a
load. A verdict Clef did not give (an error, a timeout) is no row: the next load asks. Dismissed
(`dismissed_at`) takes a pair off everyone's list but the admin team's until somebody asks for its
merge.

**Partner domain.** found ⇄ not found, and over either the admin team's row: set by hand
(a name, a partner org) or excluded, ⇄ none (`partner_domains`, migrations 0013 and 0109;
src/partners.js). Migration 0122 keeps the *counts*, not the verdict, in D1: on the regular cron,
when at least half an hour old, `refreshDomainCounts` replaces the counts by org and domain and
their timestamp in one batch. No timestamp means never built; a timestamp with no counts means
successfully empty. A cold isolate uses counts less than an hour old, unless forgotten locally
since they were made or explicitly asked for fresh. Otherwise it reads the live messages.
It derives the domains and each customer's mail domains (`customerMail`) and keeps them only
until the inputs are an hour old (`DERIVED_MS`); the first request after expiry waits for new ones
(a refresh nobody awaits could be cancelled with the response, and the old domains trusted for
another hour). A request shares only its own derivation (src/isolatecache.js: in Workers, one
request may not await another's I/O); while another's is on its way, it answers what was found
before, and the first time derives them itself. Whatever changes what they are
derived from in this Worker forgets them in its isolate (`forgetPartnerDomains`, as `forgetFacts`
for the duplicate search): an org's name, type or icon saved or reset, a portal customer's org
made, a merge or its undoing, and every edit of `partner_domains`; its next request derives them
anew. **The other isolates lag up to an hour**, as they do for a change of the threads themselves.
A derivation that fails, or takes longer than `LOOK_MS`, is not an answer: the request gets what
was found before (none, the first time), the time it was found stays, and after a failure the
requests of the next minute (`RETRY_MS`) get that too, without asking D1 (an overloaded D1 is not
asked for every message by each of them); the first request after the minute derives them again. The admin team's rows are read on every request and win over what is found,
so an override shows at once everywhere; deleting one (`DELETE /api/admin/partner-domains`) is the
way back to found, an `excluded` row the way to say no. A domain that stops being found keeps its
row, which then stands alone.

**Partner pair.** candidate → Clef's verdict → stale → asked again; confirmed or dismissed ⇄
neither; and gone (`org_partners`, migration 0110, src/orgpartners.js). A candidate's row is written
by a list load or a cron run (`sync`) with its signals and score; Clef's verdict is kept with the
`fingerprint` of what it was shown, and asked again once that changes, `ASK_PER_LIST` a load or a
run; one Clef did not give leaves `p` null, for the next. A `sync` reads the facts first and the
rows after them, so the decisions it goes by are never older than what it found (the cron's scans
take a minute). A pair's page (`?pair=`, `onePair`) writes
only a candidate's first verdict, of that pair, where it has none, and files no request; where Clef
gives none, the isolate keeps that for `UNANSWERED_MS` (five minutes) and the pair's pages show "no
verdict yet" without asking again meanwhile (the next sync asks as ever). Confirmed (`confirmed_at`) and dismissed
(`dismissed_at`) exclude each other: one replaces the other, and `undo` clears only its own (a
confirmation's takes its dates with it: `since`, and an end). Clef's word on a pair nobody decided
is one of three bands: sure (`p` above `UNSURE_HIGH`, 0.65), unsure (`UNSURE_LOW`, 0.35, to
`UNSURE_HIGH`), and below; with `LIKELY` (0.5) inside the unsure band (`standingOf` says which). A
decided pair is not asked about and stays whatever its signals; one nobody decided is deleted by the
first `sync` that does not find it a candidate (its signals fell under `CANDIDATE` or to one
`kb`, `place` or `facts` signal alone, a partner's mail domains changed, an org was retyped or
merged), where the DELETE still finds nobody decided it: the sync read the pair long before. A **hint** (`hintOnly`: nothing but a `facts` signal of values no other customer's or
partner's threads name) is a candidate Clef is never asked about: each `sync` clears a verdict it
has (`p`, `fingerprint` and `checked_at` null, given on what pairs them no more), so it is not
linked, and files a `link` request on `facts:<digest of the values>` instead; a second signal makes
it an ordinary candidate, asked as any (its fingerprint is Clef's then, not the hint's), and Clef
withdraws the hint's request. Likely, for everyone at Adobe (`partnersOf`, `customersOf`), is confirmed, or not
dismissed with `p` at least `LIKELY`. A merge copies the merged org's decided rows to the org kept
(`merged_from`), not over a decision of its own: a row it adds is `merged_new`, and on a candidate
the kept org had only the decision is written. Undoing it deletes the rows it added, clears the
decision it wrote on the others (their signals, Clef's verdict and fingerprint stay), and the merged
org's own rows, kept all along, count again. A decision by hand since makes the row the kept org's.
A verdict Clef did not give (a timeout, an error, no number) is not written: `p` and the
`fingerprint` stay as they were, and the next load or run asks again. Without the partner domains
(src/partners.js `partnerDomainLookup` not `found`: no look succeeded in the isolate yet, D1 failed
or was slow) a `sync` writes, deletes and asks nothing and answers the rows as they are
(`skipped`): the partners' people would be nobody's, and every pair would drop and lose its
verdict. What a look found before counts as found while the next one fails.

A pair of partners of now (confirmed, or likely and not decided) is quiet ⇄ not (`quiet_since`,
migration 0118, `quietOf`): every `sync` writes it, quiet once its last sign (its people's last post
in the customer's threads, or `seen_at`, an agent's `active`) is `LAPSED_DAYS` old while the
customer's threads went on `GOING_ON_DAYS` after; not quiet once its people post again, an agent
records `active` (which clears it at once), or it is decided otherwise. Quiet is no end. Of a quiet
pair, Clef's judgement whether it ended (`ended_p`) is kept with the day it was quiet since
(`ended_fingerprint`) and when (`ended_checked_at`): asked again once that day changes, or after
`ENDED_RECHECK_DAYS`; none it did not give is written.

A pair's span (`first_at`, `last_at`, migration 0112) is what the threads show: every `sync` writes
it where it changed, a decided pair's too. Over the decision: confirmed → ended (`until`, with
`ended_by` and `ended_at`: a former partner; `POST /api/admin/org-partners/end`, which confirms
one nobody had) → confirmed again (a confirmation clears `until`; `/end` with `undo` too). A
confirmation keeps `since` unless it gives one; a dismissal clears `since` and `until`. The admin
team's Undo on the pair's page takes back the last of them: an end (`/end` `undo`: confirmed
again), else a confirmation (`/confirm` `undo`: neither, its dates gone), else a dismissal
(`/dismiss` `undo`: neither); what Clef says counts again then.

**Partner request.** open → confirmed, ended or dismissed (the pair decided), declined (the pair
left as it is) or withdrawn (`org_partner_requests`, migration 0112, src/partnerrequests.js), a
thread of the admin team's inbox (`request:partner:<id>`) in either. One waits per pair and action
(`link`, `end`, `review`: a partial unique index, migration 0118): asking again answers 409 with
the one that waits, and an agent's evidence (`org_partner_evidence`) is added to it instead
(`askOrAdd`; a `review`'s to any of the pair's that waits), which announces it again. A `review`
is settled by any decision on the pair. A
decision on the pair, from the thread or the pair's page, closes the requests it settles
(`settleRequests`, in one batch with the decision: both or neither): a confirmation the `link` ones
(`confirmed`), an end the `end` ones (`ended`), a dismissal both (`dismissed`); an `end` that waits
stays open over a confirmation, and a `link` over an end. Whoever asked takes theirs back, the admin team any; a merge withdraws the merged org's
that wait, saying into which org (an undo does not bring them back). An undo of a decision on the
pair's page opens no request again. Clef's (`requested_by` `clef`, filed by each `sync` from
`partnerWants`) carry the `fingerprint` of what they were found on: one waits per pair and action as
any; one a person turned down (declined, or withdrawn by a person: `turnedDown`) is not filed
again on the same fingerprint, while one Clef withdrew itself, or an agent did, is filed again by
the next sync that wants it (a sync on older facts may have taken back what a newer one filed);
none is filed that the pair's decision settles (the INSERT checks both: a sync read the pair and
Clef's requests long before, and a decision or another sync may have come between); and Clef withdraws its
own that wait once the sync does not want them, with why in `reason`; an agent's `active` on the pair
withdraws Clef's open `end` too (`decided_by` `agent`), its evidence going to it. A sync wants an
`end` of a quiet confirmed pair only where Clef judged it ended (`ENDED_P`, on the day it is quiet
since), and of a quiet pair nobody decided a `review` instead (`ended:<day>`: ending it would
confirm it too), so
its `end` requests filed on silence alone are withdrawn ("Clef does not judge it ended …"). A sync
wants a `link` of a pair nobody decided only while it is a hint (`hintOnly`, on `facts:<digest of
the values>`), or while Clef is unsure of it (its `p` in the band, on Clef's fingerprint) or sure of it while its signals conflict (`conflictOf`: of one kind alone that
is no posting together, on Clef's fingerprint; a quiet pair is no conflict). So a pair Clef becomes sure of has its `link` withdrawn ("Clef is
sure of it, …: it counts as a partner without a decision"), the ones the first syncs filed for
likely pairs among them, and one it finds unlikely too ("Clef finds it unlikely now, …"); the
rest, a lapsed partner posting again and the like, say "Clef no longer finds it so". Without the partner domains, a
`sync` files and withdraws nothing. Filing one announces it to the admin team's room (Clef's, once
a sync). [docs/models/PartnerPairs.tla](models/PartnerPairs.tla) models the pairs' sync, the
decisions and the requests, with syncs at once: one open per pair and action, Clef never asking
again what a person turned down nor asking what was decided, what Clef wants on the facts of now
asked by the next sync, a decided pair kept.

**Org overview kept.** Stored, not kept per isolate (see "Stored overviews"): a decision on a pair
of a customer and a partner (`POST /api/admin/org-partners/confirm`, `/dismiss`, `/end`, with `undo`
too) changes both orgs' inputs (`orgInputs`: the decided rows of `org_partners`), so the next view
of either counts it again, in every isolate.

**Thread org.** found → found again (its `p` and `via` move) or gone; dismissed ⇄ shown
(`thread_orgs`, migration 0111, src/threadlinks.js). A row per inbox entry (its key at the time),
org and role (`about`: the customer a partner's thread is about; `partner`: a partner whose people
post in a customer's or a public thread; `customer`: a customer whose people post in a public
thread, migration 0113, which puts the thread where the customer's followers have its threads).
Every link job (`{ link }`, a minute after a `labeled` result) writes
what it finds for its roles and deletes the rows of those roles it no longer finds, unless dismissed,
and every row of a role the thread's org type has not (`ROLES`: an org retyped, a channel filed under
another org; all of them for a vendor's or an internal org's thread). Until then a row of role
`customer` counts only while the thread's org is public (`PUBLIC_NOW`, src/follows.js), so a retyped
org's threads leave the customers' followers at once;
`found_at` moves only when `p` or `via` changed. Shown is not dismissed, `p` at least `ABOUT_MIN`,
and an org not merged. A dismissed row (`dismissed_at`, by whoever may work the thread) is kept
through every job, so the org stays off the thread until `undo` clears it. Nothing else writes
them: a change of the pairs (`org_partners`) or of the partner domains shows at the thread's next
labelling, and a thread re-threaded into another keeps its rows under its old key, which the entry
still reads (every member's key).

**Thread link.** candidate → asked (`p`) → shown or not; dismissed ⇄ shown (`thread_links`,
migrations 0111, 0120). A pair of entries (`a` < `b`), written by the link job of either: a
candidate's row with its `score` (the highest seen), Clef asked once (`checked_at`) for at most
`RELATED_ASK` new ones a job found by meaning and `FACTS_ASK` found by their facts alone, a failed
ask leaving `p` null for the next; `owner` set once both threads' facts name the same rare owner
(never between two customers), and kept. A candidate by its facts (src/factweights.js) is one whose
specific facts in common weigh `FACTS_MIN` (`facts`, `shared`: written by each job that finds it
by them, so a value a partner explains since, or that grew common, weighs less at the next) and
whose vectors are `RELATED_MIN` alike; one whose vectors are not is no row, and the next job looks
again. A row is never deleted: one no longer found (older than `RELATED_DAYS` or `FACTS_DAYS`, its
vector changed, its facts explained by a partner now) keeps its verdict and the facts it was last
found by. Shown is not dismissed and `owner`, or `p` at least `RELATED_P`, or `p` null and `score`
at least `RELATED_SURE`: the facts make a candidate, never a shown link. A link that becomes shown
tells the agents of both threads once (`relatedUpdate`); a dismissed one is not asked about again
and tells nobody.

**Fact index kept.** not kept → kept → stale (`factIndex`, src/factweights.js). Every channel
thread's facts by inbox entry and org, with `factWeights`' tf-idf over the entries, kept per
isolate by the D1 binding for `INDEX_MS` (ten minutes), as the owners are (src/threadlinks.js) and
the partners' evidence (src/orgpartners.js `evidence`, which reads it, `fresh` with it). Nothing
forgets it but `forgetFactIndex` (tests): a thread's new facts are read anew by its own link job
(and count for the spread of their values at once), and in the weights and the others' jobs within
the ten minutes; a pair a job missed so is found by the other thread's next job. A fact's weight is worked out from it each time, never stored but
on a link (`thread_links.facts`) or a pair's signals (`org_partners.signals`).

**Org merge request.** open → merged, declined or withdrawn (`org_merge_requests`, migration 0091).
One open request per pair, either way round (checked before the insert). Every close is `WHERE status
= 'open'`, and the merge closes every open request of its pair in the batch that writes the merge.

**GitHub App request.** open → installed, dismissed or withdrawn (`github_install_requests`,
migration 0119, src/githubrequests.js), a thread of the admin team's inbox
(`request:github:<id>`) in either. Only for one of Adobe's GitHub organizations, as
`ADOBE_GITHUB_ORGS` lists them: the list is the only source, so a customer's or a partner's
organization is never asked about, however many threads name it. The cron's sync (every 20
minutes) files one once `MIN_THREADS` (5) inbox entries of the last `WINDOW_DAYS` (90, by their
latest message by a person) name the organization in a `repo` or `site` fact, a re-threaded group
counting once, and no installation of the app on that account is allowed (`github_installations`,
by account, case aside): one open per account (a partial unique index; `INSERT OR IGNORE`, so two
syncs file one). While it is open each sync writes its counts as the threads are now (only what
changed), and it stays open under `MIN_THREADS`: it was asked, and the repositories are named
still. It closes as `installed` once an installation on the account is allowed, whoever allowed it
its `decided_by`: at once when the admin team allows one, from the request's **Allow** (offered
while GitHub lists an installation there that nobody allowed) or the tools and MCP servers (`PUT
/api/kb/github/installation`), and on the next sync for an allowance written any other way. The
sync takes it back (`withdrawn`, why in `reason`) once the organization is no longer listed, or no
entry of the window names it. **Dismiss** (the admin team) writes `quiet_until` (30, 90 or 365
days): until then no sync files another for the account; after it, one does if the threads still
call for it, a new row, and the dismissed one stays a resolved thread. A revoked allowance closes
nothing and reopens nothing: the next sync files a new request if the threads still name the
account. Every close is `WHERE status = 'open'`, so a dismissal and an allowance at once leave one
decision. What the request says of the app (its install link, an installation waiting to be
allowed) is read when it is shown, from `github_apps` and GitHub (cached five minutes); GitHub not
answering leaves that out and decides nothing.

**Request thread.** waiting → decided, and for a conflict → gone (src/requestthreads.js). What a
request is in the admin team's inbox follows from its own row (a channel, membership, portal or
merge request: its `status`; a thread agent's tool request, kind `tool`, in the inbox of who decides
it: its `status` as the clock reads it, see "Tool request") or, for the kinds without one, from what they are now (a bot's `ours`,
an account's `person`, a pair of accounts' `account_pairs` row, a conflict's `kept`, or whether it is a conflict still); nothing here is a
state of its own but two tables. `request_threads` (migration 0100) has a row for each request of
those kinds from the first listing that found it waiting (`opened_at`, its thread's start, as such a
request has no time of its own; one decided before that has none, and starts at its decision); a
conflict the listing no longer finds is closed (`closed_at`), and kept with its title as a resolved
thread, and one found again is open again from then on. A listing where a kind's list failed closes
nothing, so a failure is not taken for a settlement. `request_log` is the decision log, only ever
added to: the notes, and the decisions taken from the thread of a kind without a row to say them;
a kind with a row shows the row's decision, so one taken elsewhere (a manager withdraws it, an
assignment answers it) shows too. A decision is taken by the request's admin route, as the person,
only when the request still offers it (the action is looked up in what it offers now), so a request
decided meanwhile refuses it as the route does (`WHERE status = 'open'`). Whoever decides has the
thread read up to the decision (their watermark, written before the room is told), as a note of
theirs is: it does not come back unread for them.

**Question.** open → answered, passed or unknown; open → expired (`questions.status`, migration
0104, `src/questions.js`, `src/agent/question.js`). The agent asks (`ask_teammate`), and only the
person it asks closes it, from its thread in their inbox (src/requestthreads.js, kind `question`):
with a button (Answer, Ask someone else, I don't know), or with a reply typed in its thread's box
(`addNote`, the kind's `reply`), which is their answer in their own words (answered, no answer item
by item, the words its note), or unknown when Clef says it declines (`replyClosing`; without Clef's
answer, answered). The typed reply's words go in one batch before the close, into the thread's log
on the opposite condition (`noteUnlessOpen`): the question's note when the close closes it, else a
note of the thread's, never both and never neither. Someone else's reply closes nothing (the
question is only its person's to open, and `reply` checks it is them);
`CHECK` keeps the status to those five, and the close is `WHERE status = 'open' AND deadline > now`,
so of two answers, or an answer at the deadline, one wins. Expired is read off the clock (an open one
past its `deadline`, three days) and written only when the agent asks the same person on the same
thread again, which closes it first so that the partial unique index (one open per thread and
person) makes room. A closed question is never unread for its person (`closedRead` in
`requestEntries`): nothing comes into its thread after it for them (the expiry's line is the
inbox's, at the deadline), so neither its line nor anything else of it counts. `told_at` is
written after the agent took the answer (`ThreadAgent.answered`);
one it could not be told stays closed, untold, and its thread says so. An admin asks the same way
from a request of the admin team's inbox ("Ask a colleague", src/requestthreads.js; `asked_by`,
migration 0117): its `thread` is the request's key, and closing it writes how it ended into that
request's `request_log`, as a note of whoever answered, and `told_at`, in one batch with the close
(`tellRequest`), so an answered one always has its note there, once; an expired one writes nothing
there. An ask `askTeammate` refuses writes nothing and tells nobody, and is no transition: a fact
alone, nobody it may ask, and a question that does not clear the bar of the person it asks (Clef's
need below `barOf` of their odds, or no answer from Clef while they have a bar). The odds are read
anew at each ask, from the rows above, and kept nowhere: a typed decline is unknown, a miss as an
I don't know is. [Question.tla](models/Question.tla) models both, typed replies among the answers
(QuestionBrokenWho.cfg: someone else's reply closes it; QuestionBrokenReply.cfg: its note apart
from its close, lost when the close lost and the isolate went).

**Membership request.** open → confirmed (added, or member: on the team already), declined or
withdrawn (`member_requests`, migration 0096; `src/memberrequests.js`). One open request per team and
address (a partial unique index). Confirming claims it first (`WHERE status = 'open'`), then adds the
person: a failure settles it by what happened, in one batch that looks the person up itself
(`reopenMemberRequest`): confirmed (`added`) if they are on the team by then, else open again, and if
someone asked again meanwhile the reopened one is closed as withdrawn instead, so the newer stands
(`UPDATE OR IGNORE`). A claim whose confirm died half way is settled the same way by the cron once it
is fifteen minutes old (`sweepMemberClaims`). Adding the person on the team's page confirms their
open requests (`member`). [ClaimThenAct.tla](models/ClaimThenAct.tla) models it with channel
requests.

**Replayed admin-bot command.** absent → claimed → filed, refused or unknown (`admin_replays`,
migration 0134; `src/adminreplay.js`). A Teams message that starts with an admin-bot command but
does not mention the bot, which Teams therefore never delivered to it, is filed through
teams-admin-agent by the normalizer (docs/ARCHITECTURE.md, "Mentions"). Its row, keyed by the Teams
message id, is claimed before the call (`INSERT … ON CONFLICT DO NOTHING`), so a redelivery, a
replay or an edit of the message, which are the same id, finds it and files nothing; the answer
settles it (`WHERE status = 'claimed'`). Nothing goes back: a refusal is admin-bot's answer, and a
call that threw, or a delivery that died after its claim, may have filed it, so it is never asked
again (`unknown`, or left `claimed`): filing twice posts two approval cards and two answers, and a
command that went nowhere leaves its author waiting for an answer that never comes, which they see.
[AdminReplay.tla](models/AdminReplay.tla) models it.

**Adobe's bot.** undecided → Adobe's ⇄ external (`identities.ours`: NULL, 1, 0; `src/ourbots.js`).
While undecided, a bot that posted is an open request, a thread of the admin team's inbox
(`unreviewedCount`); the answer resolves it. Only the admin team writes it, from that thread, never
back to NULL, and the identity's refresh (`getIdentity`) leaves it out of its upsert. The bot's
messages are not rewritten: a message's frontmatter keeps the side it was written with, and the
thread view follows the flag over it once it is decided (`accountAuthor` in `src/api.js`);
`messages.staff` is set to match on every change.

The opspile app's own account (`appAccounts`, `src/ownposts.js`) is the exception: undecided,
Adobe's or external → its own (`ours` 1, `ours_by` `opspile`), for good, with its messages'
`staff`, in one batch (`settleOwn`). Its first message does it (`claimOwn`), or the cron
(`settleOwnBots`), never an admin, whose say is refused then (409). While its platform cannot say
that it is the app's, it stays as it was, a message of it goes on the side the account had, and the
next message (after a minute) or cron run asks again. The cron also sets the messages of an account
settled in the last day (`RECHECK_MS`), since a job that asked before may write its message after.
Model: [OwnBot](models/OwnBot.tla).

**Alert bot.** conversations ⇄ alerts only (`identities.alerts`: NULL or 0, 1; `src/alertbots.js`),
independent of the side. Only the admin page writes it, and the identity's refresh leaves it out of
its upsert. A thread's kind follows from it and its root's author (`threadKind`, `kindOf`): written
with every message, and again by a re-filing, which a change of the flag queues for every channel
the bot started threads in. Until those jobs ran, the threads keep the kind they had; `plan`
lists those channels as moving.

**A bot's name and picture.** the platform's ⇄ an admin's (`identities.display_name`,
`display_avatar`: NULL or set; `src/ourbots.js`). Only the admin page writes them, and the
identity's refresh leaves them out of its upsert. Setting or clearing the name rewrites
`messages.author` of the bot's messages (and `threads.last_author` where it was the bot's old
name); their frontmatter keeps the name they were written with, which `accountAuthor` replaces in
the thread view.

**An account that is staff by itself.** a customer's (a host tenant's admin account, before
migration 0097) → staff → linked ⇄ unlinked (`identities.staff`, `person`, `linked_by`,
`linked_at`; `src/lookup.js`, `src/accountlinks.js`). Two kinds: a host tenant's admin account,
which the Teams lookup says is staff (`isHostAdmin`: a member, not a guest, of the host tenant,
its user name `owner_…`) on every refresh, as the migration said of the ones seen before; and a
Discord account with one of the `DISCORD_STAFF_ROLES`, which the Discord lookup says on every
refresh. Unlinked, it waits in the admin team's inbox (`unlinkedCount`): a Teams one always, a
Discord one once it wrote a message. Linking is the admin team's, in the account's thread of its
inbox, and only of an account that is staff by itself and that no mail address links (on
Discord: that its person did not connect, `person` set with `linked_at` NULL, which stays
theirs), to a staff person; on Discord the link is of the user's rows in every guild that are staff
by themselves and nobody connected, or that the admin team linked. The refresh keeps a link
(`linked_at` set: `person` is not looked up by mail address), whatever the role says later, and
the person's disconnecting Discord leaves it (`disconnect` in `src/post.js` takes back only what
connecting made); only the admin team takes it back (all three NULL), which it can as long as the
link is there, staff or not. Nothing else links one: not a candidate the thread offers, not an
agent's proposal (below), not a mail address or a merge key. A change of side or person rewrites
`messages.person`, `staff` and, from the admin page, `author` of its messages, and `last_staff`
and `last_author` of the threads they are in (`relabelAccount`); their frontmatter keeps what
they were written with, which `accountAuthor` replaces in the thread view, until a replay writes
them again: there its name is the one `toAuthor` gives the account now (its person's while
linked, its own once unlinked), the messages written while it was linked too.

**A proposal of whose a staff account is.** none → proposed → answered (deleted) | declined
(`account_proposals`, migration 0116; `proposeAccountLink` in `src/accountlinks.js`). A thread
agent's `request_account_link` files one, of an account that waits to be linked (above) and a
staff person in D1, once per account and person, with a note in the account's thread
(`request_log`); it links nothing. Linking the account, to whomever, deletes its open proposals
(the decision is in the log). Declining one sets `declined_at` and `declined_by` and keeps the row:
the same person is neither proposed for the account again nor suggested. A person's row deleted
takes theirs with it. Unlinking the account later brings no proposal back.

**A person's name.** none → named (`people.name`: NULL or `''`, then set; `nameFill` in
`src/personsql.js`). A row made from a mail address alone has none: a first sign-in no account
names, a colleague added to a team by address, an account link. Once named, it stays: the first
sign-in names a new row from an account with its address (`personByEmail`), adding someone to a
team names a row that has none (`addMember` in `src/admin.js`), and the person names their own,
from the name they are signed in with, else from their own accounts (`ACCOUNT_NAME`), when they
open the inbox (`GET /api/me`, `withName` in `src/inboxperson.js`, which reads first and writes
only when an account names them) and when they write in a thread's sidebar (`addSidebarMessage`,
in the batch that writes the message). Each write asks that the row have none
(`COALESCE(name, '') = ''`), so whoever comes second changes nothing; none writes a mail address,
nor names anyone but the signed-in person (not while an admin views as them). A failed write
leaves the row nameless, named the next time. Until then, and where nothing names it, whatever
shows them names them as their card does (`NAME`): an account's name, else their mail address's
start, never "someone".

## Drafts and replies

**Shared draft.** none → version N → used or discarded → undo window → agent told (`src/drafts.js`,
`src/agent/discard.js`). `updated_at` is the version, and a save or discard names the one it started
from. A save from a draft that is gone is a conflict too. The agent hears of a discard after 30
seconds, past the inbox's 8-second Undo, and not at all if the draft came back; a note whose D1
failed is armed again a minute later and longer each time (`orLater`, `src/agent/later.js`, an hour
in all), and told once (`discard:<version>`); [LateCallback.tla](models/LateCallback.tla) models
it, with the Undo. Each step is an
event in `draft_events` (`src/draftevents.js`): saved, then sent (`how`: me, app, agent) or
discarded (by a person, or by the agent: withdrawn). Undo is a save of the same text, with no
draft, by the person who discarded it, within a minute (`UNDO_SECONDS`): it deletes the discard's
event and the draft goes on with its `created_at` and `origin`, as if it had not been discarded.
`origin` (who saved the first version) stays through every version and every move into a group;
`origin_body` follows only that person's saves, and an Undo too: a discard by somebody else of a
draft that is not its `origin_body` keeps that in `draft_undo` until the Undo takes it or its
minute is over (pruned at the next discard and by the cron).

**A draft's files.** stored → named by a version → sent, or gone (`drafts.files`, `src/draftfiles.js`).
A picture is put into `FILES` (`drafts/<id>`) before the save that names it, so a version never
names one that is not there; a save that fails leaves it unnamed, and the bucket's 30-day rule
deletes it. A save keeps the files it does not name (`files` left out) or the ones it lists by id,
and the agent's replace them. Nothing deletes a file when its draft is sent or discarded: the rule
does. A discard keeps the draft's files on its event (`draft_events.files`), and its Undo gives
them back with the text. A draft over 30 days old names files that are gone (the inbox says so,
and sends nothing). Taken into the reply box, they are in its tray, each knowing its id
(`draftFile`): taking the draft in again adds only those not there, and a save from the box
keeps on the draft only those still in the tray. Sent, they go as the reply's own files, checked against the channel's rule
then.

**Offer to let the agent post.** not asked → asked → switched on, or declined (`src/postoffer.js`,
`offerPosting` in `ui/inbox.js`). Nothing is stored for it but its end: it is worked out on every
send of a draft whose `origin` is the agent, from the person's `sent` events in the channel
(`OFFER_AFTER`, three), whether they may switch **Post messages** there, and the switches. Asked is
a note in the inbox that stays until it is answered; a yes is the channel's switch on, which ends it
for everyone, a no is the channel in the person's `postingDeclined` (`person_settings`), for them
only. A note that goes any other way (the next note replaces it, the page is left) is no answer: the
next of the agent's drafts they send asks again. Any switch row for the channel, on or off, ends it
too: the channel was decided on.

**Reply send.** sending → sent → delivered → settled, or failed → retried or discarded, or unknown →
retried or sent again (`state.sending`, `ui/inbox.js`; `src/postkeys.js`). The same key on every retry
makes a retry safe: `post_keys` goes claimed → answered, or is removed when the platform refused. A
claim with no answer means nobody knows, and then only the person can decide to send it again. A key
lasts a day, so after that Retry turns into Send again. A reply as the bot (`sendAsApp`) shows the same
way, looking like the bot's replies, from sending to sent; one that did not go out leaves the thread
and the draft line says why. Once sent it waits up to three minutes to come back, not one.
A reply the platform took and named (`postedId`) settles only when a message with that id is in the
thread: after a minute (three as the bot) it says it is sent and not back yet, with Hide, and it goes
after a day. One the platform did not name (Slack's uploads) still goes after the minute. Every
reply in a thread the inbox has is kept in localStorage meanwhile (`opspile.sending.<person>`, by id;
`saveSending`): the next page restores it, a reply that was sending as unknown under the same key
(one as the bot keeps its key too, and its Retry goes as the bot), one that was sent as delivered and
waiting. A reply with files keeps their names only: restored
unsent, it cannot be retried (`filesLost`), only discarded. Not-sent replies expire after a week.
Tabs share the store: one gone in another tab (arrived, discarded) goes, one that moved on there
takes its state. ↑ (⌘↑) in the empty reply box while your last reply is sending or sent and not
back is that reply, not the one before: it is asked for (`state.editArriving`) and opens to edit
when it settles, unless the thread changed, an edit or typing started, or a minute passed (three
as the bot). One that did not go out (failed, unknown) is put in focus instead, not the one before.
"Not sent" means the platform refused: an answer that says nothing (Slack's error page or
`internal_error`, Graph's 5xx, D1 busy after the platform may have taken it) is unknown, and keeps
the claim. A reply as the bot keeps its key until it went out, and a tab where a reply went out
takes no other tab's "not sent" of it (`followSending`). A reply the platform took and named can be
taken back for ten seconds (`UNDO_MS`, the Undo under its bubble, `undoLine`, `takeBack`): sent
or delivered → undone, which deletes it as it was sent (Message delete, below), takes it out of
`state.sending` and puts its text and files back in the thread's reply box. It is a step after the send, on a message
the platform named: no key, claim or retry changes. Its model is
[ReplySend.tla](models/ReplySend.tla); the Undo's is [MessageDelete.tla](models/MessageDelete.tla).

**Reaction made here.** asked → taken → settled, or refused (`state.reacting`, `ui/inbox.js`). It
shows on the message at once. It goes once the thread's reactions agree after the platform took it,
when the platform refused it, or after a minute. A second click on the same emoji replaces it.

**Microsoft's throttling.** sent → refused for now (429, or 503) → waited → sent again → answered,
or given back with when to try again (`graphFetch` in `src/graphretry.js`). Teams takes about one
change a second from one person and in one channel, and resolving a thread writes two or three
reactions in a row. Every call to Graph and the Bot Connector goes through `graphFetch`: a 429 goes
again whatever the request (Microsoft did nothing), a 503 only for one that does the same twice (a
GET, PUT or DELETE, a reaction, an edit; never a post or a renamed upload), and a streamed body
never. It waits Microsoft's `Retry-After` and an exponential backoff with equal jitter on top, so
that what was refused together comes back apart: `tries` at most and `budgetMs` of waiting in all
(`INTERACTIVE` unless asked otherwise, as a person may wait, 4 tries and 8 s; `BACKGROUND` where
nobody does, 5 and 30 s: queue jobs, the cron, Graph's notifications, an agent's post). A wait past the budget is not waited: the refusal goes back at once. The inbox answers
it 429 (502 for Teams' 503: a 503 is D1 busy to the page), with `throttled: { platform, status,
retryAfter }` and `Retry-After`, and logs it (`refusal`); a reply refused so is not claimed (its
key goes, "Reply send"), so Retry posts it. The page says what was not done, that Microsoft Teams
is rate limiting the inbox, and counts down to when to try again, its Try again waiting until then
(`throttledToast`; a reply's Retry, `tickRetries`). Its model is
[GraphRetry.tla](models/GraphRetry.tla).

**Reply box.** empty, own text, holds the draft, diverged (`boxState` in `ui/inbox.js`, from
`{ text, from, base }`). Only a box that holds the draft unchanged follows it. A part of the
draft taken in (Edit selection, Add selection to reply) is the draft diverged, cut down to that
part: it names the version, so a reply with it uses the draft up, as a part sent from the line
does. A box with text of its own (own, diverged) is kept in localStorage, per person and inbox
entry (`opspile.composers.<person>`, `saveComposers`), a moment after each change and when the
page is hidden or left, and put back by the next page (`restoreComposers`); a box that holds the
draft unchanged or is empty leaves the store. A tab writes only the boxes it changed, and reads
the store once, as it loads: the last tab to change a thread's box wins. Kept for a week; not
while viewing as somebody else, nor the new thread's composer.

**Draft line.** closed → open → closed (`draftOpen`, `ui/inbox.js`): **View draft**, a click, shows
all of the draft on its line, rendered; a mouse resting on the line for `HOVER_DELAY_MS` opens it
too (`draftPeek` names the thread it opened), and leaving closes only what it opened, unless text
is selected in it: then it stays open, as View draft leaves it, so the selection is there to copy.
While the pointer's is open its button is Keep draft open, which makes it View draft's (`draftPeek`
cleared): it stays open wherever the pointer goes, the sidebar too. Hide draft and
Escape close either; a new line not under the pointer, or another thread's, drops the pointer's. The
open line grows upwards from the pane's bottom edge, so it stays under the pointer. The state changes
at once; only the line's height follows, growing or shrinking (`resizeDraft`), and a re-render while
it moves goes on from where it is. The reply box
only ever holds what you typed or took in: a source shown beside the draft leaves it alone (it used
to show the draft too, a second copy next to an opened line).

**Reply box's rows.** hidden → growing → shown → folding → hidden (`foldRow`, `ui/inbox.js`; the
row's `__fold` holds its running animations): the tray of files, the draft line and the command
cards. A change within the open thread grows or folds a row, and a later change takes over from
where it is; a row that comes with the thread (a new element, its `__html` unset) is there at once,
as it is with reduced motion and in the phone's drawer. A folding row still holds what it held,
inert, and is emptied once it is hidden; a page in the background, which draws no frames, gets
there a moment after the animation would have ended (`settled`).

**New-thread composer.** editing → posting → awaiting → opened, or still awaited after five minutes
(`state.compose`, `state.awaiting`, `started`). From posting on, the pane shows the thread as it will
look (`renderStarted`), with a reply box whose replies wait for the platform's id of the thread
(`started.ready`), then go out as any reply does; a failed post goes back to editing, with the
text and those replies. A thread posted by accident is taken back for ten seconds (the Undo under
its first message, "Posted", `undoLine`, or the toast's where the pane moved on, `unpost`): its
first message is deleted, and the composer has its text again, in the channel, with what its
reply box held; not once a reply went into it (those cannot be stopped), which
says to delete them from their menus. The team's room saying the
thread is here opens it at once; the page also asks, less often each time. Every navigation clears
`awaiting`, so a thread that arrives late does not take over the screen.

**Message edit.** viewing → editing → saving → shown until the platform echoes it (`state.editing`,
`state.edits`). A failed save opens the editor again with the text. The overlay ends when the edit
comes back, or after a minute.

**Message delete.** shown → deleting → shown deleted until the platform echoes it, or shown again
when the platform refused (`state.deleting`, `ui/inbox.js`; `remove` in `src/edit.js`). The
message's ⋮ (Delete message, after a confirmation), a sent reply's Undo and the in-page agent's
`delete_message` all take it. The overlay ends when the thread has the message deleted, or after
five minutes. Nothing is written to the piles: the platform's deletion comes back through ingestion,
and a tombstone is final (Message file, above), so a deletion that arrives before the message's own
event still wins. A delete is idempotent (a message already gone answers `ok`: the portal's
`remove`, Graph's and the Bot Connector's 404), so asking again after a lost answer is safe, and it
needs no key. Before the message is back, one's own post is
known by its answer in `post_keys` (a day).

The Undo of a sent reply is sent → undoing → gone with its text back in the box, or sent again
when refused (`takeBack`). `undoing` is kept on the reply, in localStorage too: the thread does not
settle it when its message arrives (`sendingStays`; its bubble hides once the message is there),
another tab follows it, and the next page asks again for one its page left (`restoreSending`).
Without an answer, or with a 5xx, it asks again (`deleteSent`, three times, 1.5 s and then 3 s
later); with none still, the text goes back all the same and the toast says it may not be deleted.
The new thread's Undo (`unpost`) asks the same way, but is not kept. The page's and the jobs' steps
in any order are [MessageDelete.tla](models/MessageDelete.tla): the text is never lost, the
tombstone stays, and an Undo ends.

## Agents

**Thread agent.** first contact → delivered → idle armed → wrapped up, or skipped; off at any point,
and resting in a quiet channel ("Quiet channel", below) (`mark` and `idle` in storage,
`src/agent/delivery.js`). The schedule is armed before the mark
moves, because a retry finds nothing unseen afterwards. Deliveries run one at a time. The
wrap-up experiment's `none` arm (`WRAPUP` in `src/experiments.js`, `wrapsUp`) is read when the
wrap-up fires, after the mark check, not when it is armed: every delivery arms it as before, and
in the arm it ends unsaid while the window is open, changing nothing (the next message arms the
next). So no wrap-up that comes due after the window closes is left out, which deciding at the
arming would do to a message just before the close; a callback `orLater` runs again reads the
arm again, so one that failed before the window opened is skipped by its retry inside it. The
agent's own wake-ups (below) are not the wrap-up: they come in both arms. **Every schedule callback of the
agent that reads D1** (the wrap-up, a wake-up, a discard's note, a command request's deadline and
watchdog) is armed again when it throws, a minute later and twice as long each time, six times (an
hour: `orLater`, `src/agent/later.js`), instead of being thrown to the Agents SDK, which tries a
callback three times within a second or so and then drops it, while D1 turns queries away for
minutes at times. Each reads what it acts on again when it runs, and tells the agent under an
operation id the harness takes once (`idle:<mark>`), so running again changes nothing that was
done. [LateCallback.tla](models/LateCallback.tla) models the wrap-up and the discard's note under it:
told once, never for a mark a message moved past before the callback read it, and told in the
end, unless the experiment skipped it, which it does only while its window is open (its
`BrokenArm` configuration reads the arm when the wrap-up is armed instead, and leaves one out
after the window).

**Edits told to a thread agent.** told as posted → edited → told as edited (`edits` in storage, by
message id, the version told; `tell` in `src/agent/delivery.js`). A person's edit is written to
pile 2 and pokes the agent as a message does; the delivery tells each message whose `editedAt` is
later than the version `edits` keeps for it, then keeps the versions with the mark in one
`storage.put`. One watermark for every edit would lose an edit that lands after a later one was
told; the operation id (`edits:<id>@<editedAt>,…`) names the versions, so a delivery told again
after it failed is dropped by the harness, and one with an edit more is not. An agent from before
`edits` takes what its messages say then as what it was told, once.
[EditDelivery.tla](models/EditDelivery.tla) checks that what `edits` says was told was, and that
every edit is told in the end, with edits landing out of order, a submit that throws before or
after it took effect, and a put that fails.

**Memory rows.** held → inserted, or dropped (`MemoryLog` in `src/agent/memorylog.js`). An agent
holds the rows of what pi stored and of its traces in memory, and inserts them `FLUSH_DELAY_MS`
after the first; a failed insert, an eviction before it and past `MAX_HELD` drop them, and are
not tried again. The backfill (`memoryRows`, a cursor of conversation and entry the caller hands
back; `npm run memory:backfill` inserts the rows) writes the transcript again, from the start or
where it stopped. Nothing reads what
it wrote to decide, and a row is keyed by what it records (the agent, conversation and entry; the
trace and span) with the same content however often it is written, so the live writes and a
backfill in any order are the same rows, and there is no model.

**Agent action rows.** none → recorded (`agent_actions`, migration 0132, `src/agentactions.js`). A
tool records a row once its action took effect, by the agent's name: kb_write and draw_stack once
their commit was pushed (one that changed nothing, or was refused, records none), resolve_thread,
label_thread and set_title once the label is stored, ask_teammate, sidebar_followup, the wake-ups
and request_membership once they are. A row that could not be written is lost, not tried again, and
fails nothing: what the action changed stays the record, and the rows only count, for the COGS
dashboard, what the experiments' arms did. Nothing reads one to decide, so there is no model.

**Experiment states.** none → counted → counted again, hourly, while the window is open
(`experiment_states`, migration 0132, `keepExperimentStates` in `src/experimentstates.js`, from the
twenty-minute cron). For an experiment with `states`, a run whose day's latest count is an hour old
or more counts its arms' threads (those with a message in the window so far), and replaces the
day's rows in one batch, so a day's rows are always one count's; the day before keeps its last, how
that day ended, and the window's last day's is how the window did. Two runs at once write the same
day's rows from the same tables, the later batch's last; nothing reads them to decide, so there is
no model.

**Experiment plan and metric versions.** none → version 1 → version 2 → … (`experiment_plans`,
`experiment_metrics`, migration 0139, `savePlan` and `saveMetric` in `src/experimentplans.js`). A
save inserts the next version, `(experiment, version)` the key, after the one its form was made
from; another save of the same version meets the key and is told to load the plan again (409), so
two tabs never both write version n + 1, and nothing is overwritten. When a version was saved
decides what it is, read against the start of the window in force when it was saved (the code's,
else the version before's: `inForceFrom`, `planState`), so that a later version that moves the
start does not change what the earlier ones were: before it, the registration (the latest of those
locked once it opens); once it opened, an amendment, and every later version too, which needs a
reason (`savePlan` judges it by the window in force, not by the start the save says), and an
outcome only after the window's end. A metric is retired and restored the same way, by a version
with `retired` or without. A save reads the versions, checks the form's version against
the latest, and inserts the next: two tabs can interleave those steps.
[PlanVersions.tla](models/PlanVersions.tla) checks that a version is written once, each from the
one before, and that every version saved once the window had opened gives its reason: with two
tabs saving at once, a clock, and a save that moves the start; without the key, the version check,
or the window in force, each of which breaks it. **Experiment events.** none → added
→ removed (`experiment_events`): drawn on the timeline, read by nothing else.

**Models' lineup.** AGENT_MODEL alone → version 1 → 2 → … (`model_lineups`, `src/lineups.js`):
which model is the base and which ones new threads are split between, in effect from its `at` until
the next one's. A save asks the models it adds first, then inserts the version after the one its
form was made from, only while that is the latest (`WHERE MAX(version) = ?`): of two tabs one
wins, the other is told to load the page again. An agent reads the latest as Pi opens and before it
is told anything (`syncLineup`), keeps it in storage (`model:lineup`), and never replaces it by an
older one read late; when D1 does not answer it goes on with the one it has, and one that never read
any fails, to be tried again. **A thread's model** (`arm:model`, `src/agent/arms.js`): undecided →
pinned to a model of the lineup, or to none, for good. Decided once, as Pi first opens (its opens
share the decision, `ThreadAgent.currentArm`): an agent with nothing delivered or metered (`mark`,
`cogs:usage`), in a lineup of more than one model, gets the one its name's hash says, any other
none. Kept in storage first, then written to D1 (`agent_arms`), then marked `recorded`: a failed
write is tried again at the next open. The thread asks its pin's model while the lineup has it, else
the base (`askedModel`), and what it uses counts for the pin's phase while that version is the
latest (`livePin`). [ModelLineups.tla](models/ModelLineups.tla) checks two tabs and two reads:
without the version check a save undoes one it never saw, without the newer-only rule an agent
goes back to a lineup that is over, without the shared decision two opens pin a thread twice.

**Experiments' past.** none → built → an hour old → built again → each experiment built after its
window closed, for good → all built for good (`snapshots/experiment-pasts.json` in the `CHANNELS`
bucket, its `at` and, once every experiment with `past` is built for good, `done` in the object's
custom metadata; `sweepPasts` in `src/experimentpast.js`). The five-minute cron, in turn with the
tick's other heavy jobs ("Cron schedule"), builds it once its `at` is STALE_MS old, from when the
first window opens; only where the agents' memory is set up. A build reads the last one, keeps the
experiments in it built for good (`settled`: SETTLE_MS after the window closed with every team read,
or RETRY_MS after it whatever failed), reads everything again for the others (every team's memory as
its user, a page at a time, and three reads of D1) and replaces the object whole, its metadata
too, `done` only where every part it wrote is settled. Two builds at once write the same comparison
of the same sources, the later one's last; one that started before an experiment's last build and
writes after it puts back an earlier one, without `done`, which the next build an hour later
replaces. A team whose memory could not be read is named in that experiment's `failed`, and its
units are short until the next build; a build that fails before it writes leaves the last one. The
dashboard only reads it (`readPasts`). [ExperimentPasts.tla](models/ExperimentPasts.tla) checks that
once the object says `done` every part is a last build that read every team, or one from a day after
its window: with two cron runs at once, a team failing, and done judged by the clock, kept from the
object before, or settled whatever failed, each of which breaks it.

**Agent wake-up.** set → due → told, or dropped (`wakeups` in the agent's storage,
`src/agent/wakeups.js`). One the agent set with `wakeup_after` is due at its time; one set with
`wakeup_after_idle` is armed again from every later message, by `armIdle` when the wrap-up is,
before the mark moves, and a schedule whose `mark` is not the wake-up's is stale and does nothing.
Due, it leaves the list once the agent was told (`wakeup:<id>`, which the harness takes once, so it
wakes it once), as the list is then (one set meanwhile stays): one whose D1 or harness failed before
is still there when `orLater` runs it again. It left the list first, as it was, and was lost to
any failure after. A message that rearms an idle one while the agent is told of it (`rearmIdle`
during the submit) does not wake it again: the wake-up promises one wake, the delivery removes it
by id, and the rearmed schedule finds nothing; the message itself reaches the agent by delivery. One
whose submit failed after the rearm is told by the rearmed schedule, the one `orLater` armed with
the old mark skipping. An agent turned off since drops it unsaid. At most five wait.
[Wakeup.tla](models/Wakeup.tla) models it, a rearm during delivery too: told once, and gone from
the list only then.

A **reminder** a person set (`setReminder`, a `sidebar` id and their `person` in the same list) is
an idle wake-up whose due step is different (`tellReminder`): their message is written to the
thread's sidebar under the id it kept (looked for first, since an insert of one that is there
throws and a retry after a failure past the write would never get on; one not written whose person
may not use the sidebar any more, `maySee`, is dropped unsaid), then the agent is told it
(`sidebar:<id>`, taken once), then it leaves the list, as the list is then. Cancelling one
(`cancelReminder`) removes it from the list and cancels its schedule; a run that has read the list
by then goes on, told once. [Reminder.tla](models/Reminder.tla) models it: told once, and only of a
message the sidebar has; once no callback is left it was cancelled, or told and gone.

**Agent watch.** set → told (again and again) → unwatched or ran out (`agent_watches`, migration
0104, `src/agent/watches.js`, `src/watches.js`). `seen` is the watermark: the latest message's time
of a watched thread, a GitHub item's `updated_at`. An update moves it first, and only from the value
it read (`WHERE COALESCE(seen, '') = ?`), so two jobs of one burst, or two polls, tell the agent
once. An update its agent did not take (its object did not answer, or could not check its access)
puts `seen` back where it was, and the queue delivers a thread's job again, the next poll a
GitHub item's. A thread's job puts it back wherever it is past what the job read: a later job may
have moved it on meanwhile and told only its own messages, and the retry tells the job's again
(some twice, none lost); a GitHub item's is conditional on what it wrote. A thread's change is
submitted to the agent by where it starts and ends (`watch:<id>:<since>:<latest>`), so a retry
that ends where a later job's change ended is not taken for it (docs/models/Watch.tla). A GitHub watch is due at `poll_after`, which every poll
moves (later for a quiet item, a failing one by `failures`, and past GitHub's reset when it limits
the installation); its `etag` makes the poll conditional. One whose channel surely no longer reads
the account (`githubAccess` answers an error) is deleted before anything of the item is read; one
whose access could not be checked (D1 or GitHub did not answer: it throws) is kept, and backs off. Past
`expires_at` the cron deletes the row and tells the agent; `unwatch_related` deletes it at once. The
isolates keep the watched threads' keys a minute (`watchedKeys`): a new watch can miss what is posted
in that minute elsewhere.

**Agent feedback.** kept → filed, or given up (`agent_feedback`, `src/agent/feedback.js`). The
row is written before GitHub is asked, with that try counted in `attempts`; `filed_at` (and the
issue it went to) is written last, after the issue or comment exists. A failed try keeps its
`error` and the row stays open: the cron (`sweepFeedback`) tries again the rows over five minutes
old, each claimed first by the `attempts` it read (`WHERE attempts = ?`), up to five tries and
for a week; after that it stays kept, unfiled. A row given an `issue` that is no longer an open
feedback issue when it is filed becomes a new issue instead. A crash between the issue and
`filed_at` files it twice; the footer's `fb_…` says which.

**Browser request.** pending → (connected) → (approved) → done, or pending → denied | refused
(`browser_requests`, src/browserrequests.js, migrations 0157, 0159 and 0160). The agent asks with
`request_browser` in the sidebar, for up to eight sites (`sites`, the first also `allow`) and
the scopes it needs (`can`: read, and any of interact, eval and storage), each shown on its card:
what the person saw there is the most a lease of it may hold. One open request per thread (the
insert asks in the same statement), for 30 minutes. Anyone who may work the thread connects their
terminal from its card (enroll, below) or denies it; a deny names `approved_at IS NULL`, an
approval `status = 'pending'`, so the two cannot both win. Once the listener is trusted,
ThreadLease's next check tells the agent, as a sidebar message of who connected it:
`connected_at` is set where it is NULL, so two checks or a second enrollment tell it once, and it
is set back when telling fails, so the next check tries again. `start` needs the open request
unapproved, and a job that does not fit it (src/agent/browserscope.js `leaseFits`: every site the
same or narrower, every scope one it asked for, no longer) is retired before the terminal can
fetch it (its `/job/<id>` answers 410; the notice the terminal may already have carries no scope)
and refuses the request. Native grants all of it or less (`granted`). While the lease runs:

- **A command** runs only with a scope both the request and the current grant have (`opFits`; a
  grant the host cannot read is read alone), checked again before its result is returned; only
  while the job's request is still open (a D1 read at the command's check: End now, below, ends
  the request first); and only with a scope the grant's record has (`recorded`: a widening is
  used once its audit row is written, a command waiting for the write in flight, a narrowing at
  once). One of a lease not approved yet goes on for the requester to refuse (E_PENDING).
- **`slicc lease expand`** asks only within the request: the kernel's facade connection is
  screened (src/agent/leasefacade.js `screened`, `expandFits`), and an ask past it is answered
  EACCES before the requester, and so the terminal, sees it. More needs a new request.
- **A scope record** (the operator extended, narrowed or widened it in the console) that widens
  the lease past the request ends it: the requester has taken it already, and the host never sees
  where a `goto` goes, so it could not hold the lease to fewer sites. `ThreadLease.job` throws, the
  requester stops the job, and the request is done (`outcome` `E_WIDENED`).
- **The grant and its deadline** are written to the request (`approvedBrowserRequest`, sets
  `expires_at` and `granted`) at approval and at each record since, one write at a time and always
  the latest (`ThreadLease.sync`); a failed write is written again at the minute's recheck. So the
  request stays open, and its card counts down, for as long as the operator extended it. One past
  its end stays done. The job's end is written after the write in flight.
- **The audit trail** (`browser_grants`, migration 0160) has a row for each change of the grant:
  the approval, each change a scope record brings (`changeOf`: widened, narrowed, changed,
  extended, shortened, or expanded, by what the agent asked for with `slicc lease expand`), and
  the end (its reason: native's E_REVOKED or E_EXPIRED, the host's E_WIDENED, or E_STOPPED for the
  agent's own `slicc lease stop`; who ended it in the inbox). Each row is the request's id,
  thread, operator, sites, scopes, `expires_at`, the kind of change and its time, and is written
  in the same D1 batch as the change of `browser_requests` it records, on the same condition: the
  approval's on the state it read (`approved_at`, `expires_at`, `granted`), an end's on the
  request still running. So the two never disagree, and a write that loses a race writes no row.
  A change that is none (the same grant written again) is no write. Rows are never updated or
  deleted (triggers refuse it). An end the host never heard of (the object was evicted past the
  lease's time) has no end row; the last row's `expires_at` bounds it.
- **End now** on the card (POST /api/agent/lease `revoke`, src/agent/stub.js `revokeBrowser`), for
  the lease's operator and the admin team: the request is made done first, from pending, approved
  and before its end, with `outcome` E_REVOKED, `ended_by` and its end row in one batch
  (`revokeBrowserRequest`), so it races an approval's or a scope record's write by the state
  each names (an End before the approval was recorded ends nothing: 409). Then the thread agent
  is told (`ThreadAgent.stopBrowser`, `ThreadLease.stop`): it retires the enrollment, which closes
  the requester, and the job ends as a terminal's revoke ends it; its end writes nothing, the
  request being done. Should the agent not answer, the job's next command is refused (its request
  is no longer open), and its minute's recheck retires it (`closed`; never on a D1 read that
  failed).

A result needs the job's request still open. A job's end makes an approved request done; a native
denial before approval denies it; anything else (a stop, a review that timed out) is no answer and
leaves it pending. Expired (pending past its deadline, never approved) and done (approved, past
`expires_at`) are read off the clock. [BrowserRequest.tla](models/BrowserRequest.tla) checks that
no terminal is offered a lease past the request or shown an ask past it (`Expand`), no running
lease holds more (`Scope`, partial grants too), no command is admitted outside the request and
the grant (`Run`), no text is returned for a request no longer open, the agent is told once
and never lost, the request's grant and its audit trail never disagree (`Agree`; a row written
apart from its change breaks it), no command runs on a grant without its audit row
(`AuditedRun`), and none after End now, told to the agent or not (`NoRunAfterEnd`).

**Operator's native browser session.** A live thread goes unenrolled → staff enrolled → broker
pinned → waiting on a verified native terminal. It can cycle waiting → pending → individually
approved → waiting (or pending → denied → waiting). Only the requester's long-lived signing
identity, tagged with the current assignment, lives in private DO storage. No holder, terminal
pin, grant or deadline is durable. Reassignment rotates the key; eviction or parent disconnect
requires new staff enrollment. Trust remembered on the operator's machine permits requests
only, never approval. The enrollment and each fresh job have separate lifetimes.

`ThreadLease` (src/agent/threadlease.js) compares the generation across setup and policy reads;
request/result gates also check the live enrollment and a result's particular active holder and
native deadline, which only the operator moves (a result whose deadline changed while its release
is checked is withheld). Primary reads recheck the operator's right to work the anchor thread,
current image, agent, switches and assignment. An idle listener also rechecks once a minute.
Migration 0128 versions assignments lazily; switching away and back is still a change. The
kernel hook of an old image cannot reach its replacement. [ThreadLease.tla](models/ThreadLease.tla)
checks a late result across job or enrollment replacement, and across the operator's extension of
the deadline (`Extend`), and that the request's record of the deadline follows the extensions in
order (`InStep`). Authentication and native scope are slicc's, not implemented a second time in
the inbox; the inbox only keeps a lease to its request (above).

The enrollment is memory only, and its quiet WebSocket is no activity to the runtime, which
evicts an object without requests or events after 70-140 s. So each enrollment holds the
object (`keep`, `touch`, the Agents SDK's `keepAlive` heartbeat) from enroll until `retire` releases
it; a hold that arrives after its enrollment was retired is released at once. A linked
listener that has had no job for an hour (`IDLE_MS`, native slicc's own idle limit) is retired,
so the hold is bounded. A deploy or runtime restart still drops the enrollment: enroll again.
[ThreadLeaseHold.tla](models/ThreadLeaseHold.tla) checks that no quiet eviction drops a live
enrollment and that no hold outlives its enrollment.

**Computer's browser session.** none → made → ended (`browser-session` in the agent's storage,
`browserHost` in `src/agent/browser.js`). The first CDP connection of a computer's program makes
a Chromium session on Browser Run and keeps its id; every later one connects to it, after an
eviction too. Browser Run ends it ten minutes after its last connection, which nobody is told:
the next connection it refuses forgets the id and makes another, once, and a second refusal
fails the connection. Connections at once share one making (the promise is set before anything
is awaited). A new image ends it (`DELETE`, and the id goes), also one an evicted object left in
storage without a host to end it (`computerBrowser`'s `end`): else the next kernel, back on the
browser image while it lives, would find its tabs. A kernel that fails to boot only lets its host
go (`detach`): the image is the same, and the next one finds the tabs, as after an eviction.

**Agent turn.** working → done or failed. Worked out from the transcript (`src/agent/turn.js`). A turn
that stopped half way with no run pending counts as failed after 15 minutes. A finished one is kept
in D1 (`agent_turns`, one row per entry, `src/agent/kept.js`) for `GET /api/thread`: written a moment
after the answer, or by `status()` when it differs from the last one kept (in the agent's storage,
`kept-turn`). An older turn never replaces a newer one; no turn (a reset) deletes the row. A turn in
progress is never kept there. A turn that answers a sidebar message is kept as its answer instead
(`sidebar_messages`, below), and the row stays the turn before it. A compaction that summarized the latest
turn's input leaves no turn in the transcript: that is not a reset, and the kept turn stays
(`cut` from `latestTurn`, `keepTurn` in `src/agent/agent.js`).

**Agent live turn.** absent → kept, then replaced by every newer reading (`agent_live`, one row per
entry, `keepLive` in `src/agent/kept.js`): the latest turn as `latestTurn` reads it, in any state,
sidebar turns included, `null` before the first. The agent writes it a moment after it accepts work
(`harness.submit`), after each round of tools, after an answer or a failed request, and from
`status()`; only when it changed since the last one kept (`live-turn` in the agent's storage), and a
working one again a third of the stuck time after the last, so a long turn stays fresh. `at` is when
the transcript was read, and the write is conditional on it being newer, so readings that cross keep
the latest. `GET /api/agent` answers from the row, without the agent's object. It asks the agent
instead when there is no row (an agent that has not worked since migration 0070) or the row has said
`working` for 15 minutes without being written again (its object stopped half way): the agent's
answer, `failed` once the transcript says so, is kept again then. A row is never deleted; a thread
whose channel's agent is turned off is answered `enabled: false` before it is read.

**Expert suggestion.** suggested → withdrawn, or fulfilled (`expert_suggestions`, `suggestExpert`
in `src/experts.js`). Withdrawing deletes the row; suggesting the person again replaces it, with
the new reason. Fulfilled is not stored: the person is in the thread (a message or a mention of
theirs), so the row stays but the header and `list_experts` leave it out, and it no longer counts
toward the three a thread may have. Both go by the person, whichever of their accounts was named.

**Renderer kernel.** none → booting → booted (src/graphviz/worker.js, one per isolate of the
renderer Worker). The first layout boots it; a failed boot leaves none, and the next layout
tries again. A layout that runs past its ten seconds ends the kernel, back to none: whatever it
was stuck in goes with it.

**Stack drawing.** none → drawn → drawn again (`stack.md` of a customer's knowledge base,
`src/stack.js`). Whether the file exists is the state; its `generated` stamp says who drew it last
and when. The first drawing is a create (refused when one appeared meanwhile); every later one
names the `base` it was drawn from, so an agent never draws over a colleague's or a person's newer
one unseen; nor does it draw while the file cannot be read, which is not none. A write that cannot
be drawn is refused, so `drawn` always parses. Deleting the file
in the editor goes back to none; the inbox then draws nothing. `org_stacks` follows every write
of the file (its parts, or `[]`); one missing is filled in by the cron. The inbox keeps an
answer of `GET /api/kb/stack` for a minute (`stackOf`, `ui/inbox.js`).

**Concept read and written back.** read (a page at a time) → written, or refused → read again (a
concept of a knowledge base, `git_read` and `kb_write`: `src/agent/pages.js`, `src/agent/shrink.js`,
`apply` in `src/agent/kbwrite.js`; docs/models/ConceptEdit.tla). Not stored: the agent holds what
it read, and writes the concept whole from it, so what it did not read it deletes. A long file
comes to the model in pages of whole lines of about the same size, each saying how to read on,
and to a codemode script whole (pi bounds neither below what they hold). A later page is read by
the blob hash the first gave, so all of them are of one version even when a colleague writes the
file in between, and the write's `base` is that version: their write is then a conflict, and the
agent reads again, instead of a page of theirs stitched to a page of the old one and written over
it. An agent's change that would drop the end of its file (at least 1 KB, put back by less than
half) or leave less than half of it is refused unless it says `shorten`, so a write from fewer
pages than the file has (each far more than 1 KB), or from any other cut text, is refused too.
Nothing is written when one change of a write is refused.

**Customer's icon.** none → the knowledge base's → replaced (by another of its own, or by the admin
team's) or removed (`icon.png` and its kin at the root of a customer's knowledge base, and
`orgs.icon`; `src/orgicon.js`, docs/models/OrgIcon.tla). The file is the picture, `orgs.icon` what
the inbox shows: the file's address on the Worker, with its blob hash in it. Every write that
touches the file reads the column before it (`orgIconBefore`) and keeps it after its push
(`syncOrgIcon`, from `writeKnowledge`): it reads the file at the head, not its own tree (another
write of the file may have pushed after it), writes the column from that, and reads the head again,
until the head stayed. A file sets the column only over no icon, the one read before the write or
a knowledge base's address, and no file clears only a knowledge base's address, so an icon the
admin team set since the write began is never replaced or cleared. `customer_icon` deletes another
kind's file in the same commit, so there is one at most. The admin team's picker writes the column
alone, which leaves the file behind (`customer_icon`'s `show` says so); setting it again from the
agent makes it the icon again. A failure after the push leaves the file written and the column as
it was, logged: the next write of the file keeps it. A merge copies the merged org's file into the
knowledge base of the org it went into where that shows it now (`mergeIcon` in src/orgmerge.js),
which makes it the other's own. The picture is served by its hash, so a new one is a new address,
and nothing is kept stale.

**Agent polling.** idle → polling → due while hidden (`loadAgent`, `ui/inbox.js`). A failed request
asks again; after five in a row the spinner goes. It polls also where the agent's note is hidden
(`traces` off): only drawing the note depends on that setting.

**Sidebar's tab.** at rest → pressed → pulling → let go (`wireSideTab`, `ui/inbox.js`). A press
that moves less than `PULL_SLOP` is a click, which opens or closes the panel as `a` does. Pulling
takes the panel's motion over (`side.pulling`; `sideMotion.p` follows the pointer, and a thread
drawn again meanwhile leaves it there, `placeSidePanel`); a pull on a closed panel enters the
sidebar first. Let go, the panel opens or goes from where it is (`moveSide`, `exitSide`): by the
flick's direction when it was quick, else by whether it was more than half out. Its wiggle is
`tabSaw`: the open thread's agent as the tab last knew it (the latest turn's start and whether it
works); a change wiggles it, the thread just opened sets it without one.

**Injection verdict.** unchecked → passed or flagged → released (`verdict:<id>`,
`src/agent/delivery.js`, `src/agent/withheld.js`). A failed check is not a verdict: it is not
stored, the queue retries the delivery, and reading the thread asks again. A check finishes by
reading the verdict again, and a verdict stored meanwhile stands: another read's, or a release.
A verdict is of a version of the message (`edited`, its `editedAt`): an edit is checked again,
and the new verdict replaces the old one. A release is of a version too, the one the person was
shown: an edit after it is checked again, reads as usual when the check passes it, and is withheld
when it flags it, to be released again for that version. A check that fails withholds the edit, as
it does a new message. A read of the text before an edit never puts its verdict over the edit's
(`laterThan`). The verdicts of the entry's own threads are copied into `agent_withheld`, of their
version (`edited`, migration 0148), one copy at a time and as stored then (`mirroring`), so that an
earlier read's copy never lands after a later one's; each once per object and version, the
verdicts from before that once per agent (`withheld:kept`). A withholding verdict inserts its row,
or makes the row of an earlier version its own (withheld, `released_*` cleared); an edit a check
passed deletes the row of the version before. The inbox shows a row only beside the version it is
of. A person releases one (`POST /api/agent/release` with the version they were shown,
`releaseMessage` in `src/agent/stub.js`): a row or a verdict of another version answers 409; else
the agent's verdict becomes passed with `released` (again: the same `released`), then the row of
that version takes `released_*` where it has none, and only that request tells the agent in its
sidebar. A request that dies between the two leaves the agent reading it and the inbox still
offering it; the next release finds it released, takes the row and tells the agent. Model:
[WithheldRelease](models/WithheldRelease.tla).

The opspile app's own posts (`src/ownposts.js`: by its account on the platform, the Slack app's
bot user, the Teams bot, the Discord bot or the portal's bot account; or a post a person made as
the app, `app_posts`; or one the agent made, `posted`) are never checked: their verdict is `OWN`,
and nothing is stored of them. A read that knows one for the app's forgets what was kept of it
before (`forget`: its `agent_withheld` row, then its verdict), once per object (`own:<id>` in
`withheldKept`); a read that could not look the app's account up (Slack down) checks it as any
bot's, and a row it copies takes `own:<id>` back, so that the next read that knows it forgets it
again. GET /api/thread shows no row of one, whatever the agent kept. Model:
[OwnPost](models/OwnPost.tla).

**Agent uploads.** empty → mounted → expired (`uploads`, `uploads-expiry`). The schedule is armed
before the list is stored, so a failure tries again.

**Computer image.** one image ⇄ another (`agent_tool_options`, the team's `image`; `image` in
the agent's storage, the one its Workspace was made for; `src/agent/kernel.js`). A team without
a row, or with a value no image can have, has `base`. The agent compares them before each
delivery (`syncTools`), as it does its tools: a change ends the kernel if one runs, drops the
Workspace, and is stored before the next command makes a new one, over the same files. A command
still running in the old kernel is ended. An image the bucket does not have is still the team's
choice: the kernel does not boot, the command fails saying why, and nothing falls back. The
kernel's own root stays in the agent's SQLite from one image to the next (`slicc_*`: `/root`,
`/etc`, `/tmp`). The shell itself was a choice too, just-bash ⇄ slicc-kernel (`runtime`), until
just-bash was removed: migration 0076 deleted the teams' rows, and an agent's stored `runtime` is
read by nothing.

**Kernel image.** Not a state of the agent: a kernel mounts its team's image from the bucket at
every boot, read-only, and keeps nothing of it (`src/agent/image.js`). What has an order is the
bucket (`scripts/computer-images.mjs`): blobs are written first, then the layers that name them,
then the manifests that name the layers, then the index, so nothing ever names what is not there;
and layers and blobs are named by their content and never deleted, so a kernel that booted on an
older manifest goes on reading its layers after an upload. A running kernel keeps the image it
booted with until it boots again.

**Command request.** pending → running → done, timeout or failed; pending → denied or expired
(`bash_requests.status`, `src/bashrequests.js`, `src/agent/bashrequest.js`). A script request
(`kind: 'codemode'`, `request_codemode`, `src/agent/scriptrequest.js`) is one too, with the same
lifecycle. The agent asks (`request_bash`, `request_codemode`), and a person runs or denies it; `CHECK` keeps the status to those seven, and every
transition is `WHERE status = …`, so of two clicks, or a click at the deadline, one wins and the
other is told who did. The deadline's schedule is armed before the request is stored (a deadline
with no request does nothing), and a request past its deadline reads as expired before the schedule
has written it, so it cannot be run in between. A run is claimed in the agent's own object, after
its watchdog is armed: the values a person filled in live only in that object's memory, so a run
whose object restarted is one nobody is running, which the watchdog (the timeout and 30 seconds
later) settles as failed. It never runs again by itself: a command may not be safe to repeat. A
nonzero exit is `done`, not failed: the command ran. Exit code 124 is `timeout` only when the run
took its whole timeout: the shell says it stopped a run no other way, and a command can exit with
124 by itself. The kernel's shell says it with the signal that ended bash (143, or 137), under the
same condition. `told_at` is written last, after the agent was
told how the request ended; one that ended untold (the agent's storage failed) is told at its
deadline, without what the command printed, which is kept nowhere. The deadline reads the request
again when its expire changed nothing (a click at the deadline lands between the two), and asks
again later, up to five times, for one still running then or one it could not tell either (once the
watchdog has had its last word: the timeout and 330 seconds). The agent is told once whatever asks
again: each tell is the operation `bash:<id>`, which the harness takes once. The deadline or the
watchdog whose D1 failed is armed again, a minute later and longer each time, for an hour
(`orLater`): thrown to the Agents SDK, which tries three times in a second or so, an overload of a
few minutes dropped it, a deadline then never told and a lost run left `running`. A script runs as the person
who clicked only while that click's request lasts: each of its tool calls goes back to the Worker
that serves it, so the object claims it, runs it and tells the agent before it answers; one whose
object or click went away under it is lost, as a command whose object restarted, and the watchdog
settles it as failed. A script that threw is `done`, with its `error`, as a nonzero exit is. [CommandRequest.tla](models/CommandRequest.tla) models
it: runs once, one click wins, told once and truly, and every request ends told.
`sidebar`, the sidebar message a request was asked in answer to, is written with it and never
changes: where the inbox shows it follows from whether that conversation shows, not from state.

**Tool request.** pending → granted → revoked; pending → denied (`tool_requests.status`,
`src/toolrequests.js`, `src/agent/toolrequest.js`, `decideTool` in `src/agent/stub.js`). The agent
asks (`request_tool`) only while it answers a sidebar message, whose id the request keeps, and a
person who may work the thread decides, but where the request is routed (`approvers`, migration
0146): another team's MCP server is granted only by that team's managers or the admin team, and a
global server only the admin team switches only by the admin team; who only works the thread may
still deny it or end a grant early, which take nothing from anyone. Who decides is stored as the
agent asks, from its target (minutes old at most), and asked again as someone clicks
(`approversNow`, from the server's owner and the thread's team then), the stricter winning: an
agent that asked before it saw a refile, or a thread refiled since, does not make another team's
server the thread's own. Another customer's server is granted by nobody. A routed request is also
a thread of the inbox of who decides it (`src/requestthreads.js`, kind `tool`): its state is the
request's, read when the thread is, and its Grant, Deny and End now are `decideTool`'s, so nothing
of its own can disagree with the sidebar's card. `CHECK` keeps the status to those four, and every
transition is `WHERE status = …` with its clock (`deadline` for a decision, `expires_at` for an
end), so of two clicks one wins and the other is told who did. Two states are read off the clock
and never written: a pending request past its `deadline` (24 hours) is `expired`, a grant past its
`expires_at` (24 hours after it was granted) has `ended`; both let the agent ask again, and nothing
wakes up for them. One request of a tool is open (pending before its deadline, or granted before
its `expires_at`) at a time: the agent is told of the open one instead, and the insert asks so in
the same statement (`insertToolRequest`, `INSERT … SELECT … WHERE NOT EXISTS`), so two calls at
once (a codemode script's, which run as they are made) store one, and a revoke leaves no other
grant of the tool in force. The deadline is read off the clock, so no unique index can say it.
A grant is not installed by the decision: the agent reads its grants with its
switches (`toolsFor`, `serversFor`, `serverWithHeaders`) before each input, and the person's
sidebar message that says it was granted is one, so the agent has it from the turn that answers
it. An ending is noticed the same way, at the next input (`revoke` also asks the agent to read
them at once); a turn running across an ending keeps the tool until it ends. Granted or denied
says so as a sidebar message of the person's; when the agent cannot be told, the message is
deleted and the decision stands. When that read fails (D1 overloaded), the agent keeps
its switches as they were and goes without what only a grant gave it, for that input (`nextTools`,
src/agent/agenttools.js; it keeps which of its tools are granted, `granted-tools`): a revoke holds,
and a few seconds of D1 do not take the switches away. The next read that works gives a grant back
while it lasts. A grant switches nothing on: another team's server reaches the thread only by it,
as its own switches count only where the thread is that team's (`serverWithHeaders` asks as the
agent connects), so the agent connects to it no more once it ended or was revoked.
[ToolGrant.tla](models/ToolGrant.tla) models the asking, the decisions and the agent's reading of
its grants; [ToolApproval.tla](models/ToolApproval.tla) who grants another team's server, across
refiles and a stale target, and what the agent connects to after.

**Personal MCP server.** asked → granted by its owner → called in their sidebar turns → ended
(`src/agent/personal.js`; a tool request whose `approvers` is `person:<id>`). A person's own server
or their GitHub is never on in a channel: a thread's agent gets it by its owner's grant only, and
only the owner grants it (`mayApprove`, asked again as they click, from the server's row:
`approversNow`), once it works (`personalGrantProblem`); anyone who works the thread may deny it or
end it early. Who the agent may ask for is the author of the sidebar message it answers, never
anyone else. Granted, it is in the agent's catalog while the grant lasts and the server is on, but
each call asks who the turn answers now, from the turn's latest input (`currentSpeaker`): a turn on
the thread's messages, another colleague's sidebar message, or one a thread message was steered
into calls nothing, and is told why. Nothing about it is stored: it is read off the transcript
as the script calls, so no state can disagree. A client opened in the owner's turn is dropped at the
next input's sync if the grant ended, as for any server ("Tool request"). Switched off or removed,
it leaves the catalog at the next sync, and a connection finds none. Modelled in
[PersonalServer.tla](models/PersonalServer.tla).

**Sidebar message.** asked → answered (or failed → answered) (`sidebar_messages`, `src/sidebar.js`,
`src/agent/sidebar.js`). The person's row is written before the agent is told, and deleted when the
agent did not take it, so an answer is only ever kept for a message the thread has (the insert
selects it). The answer's id is the message's with `:answer`: a turn kept twice writes one answer, a
failed one is replaced by the next attempt's, and a finished one by nothing. It is never dated
before its message. Whether a turn is the sidebar's is not stored: it is read from the turn's input
(`turnSidebar`), at every `post_message` and `add_reaction`, which refuse while it is, and when the
transcript cannot be read, unless the colleague whose message the turn answers (`currentSpeaker`,
read again from the latest input: nobody once a thread message was steered in) granted the thread
post_message themselves and the grant is in force (`sidebarRefusal`, `grantedBy`: not a colleague's
grant, not the team's switch, not a failed read; [SidebarPost.tla](models/SidebarPost.tla)), and
at `request_membership`, which then files for the sidebar message's
author only, and for nobody when it cannot say which message that is. A delivery follows a pending sidebar message
instead of steering into it (`whenBusy`), so no other input becomes its turn's; one that did anyway
ends it as failed (`sidebarTurns`). Answers are kept from every sidebar turn of the transcript, each
once per state and text (`sidebar-kept` in the agent's storage, written after them, and only when it changed), so a turn
queued right behind one does not hide it. Answered, a message may be followed up (→ followed up,
up to three times, within a week of it: `addSidebarFollowup`), by a later turn's `sidebar_followup`:
`<id>:followup:<n>`, `n` one more than the follow-ups it has, never while a sidebar turn runs.

**Knowledge base's sidebar.** asked → answered (or failed → answered), in a conversation that is
one person's (`kb_chat_messages`, migration 0104, `src/kbchat.js`, `src/agent/kbchat.js`). As a
thread's sidebar message: the person's row is written before the agent is told and deleted when it
did not take it; the answer's id is the message's with `:answer`, written only for a message of
that conversation (the insert selects it), replaced only while it is failed, never dated before
its message. A conversation (`kc_…`) exists once it has a row, and is only ever the person's who
wrote it: the API finds it by knowledge base and person (`isChatOf`), so an id someone else knows
is none. Its session in the knowledge-base agent (`chat-session:<chat>`, `chat-of:<session>` and
`seed-pin:<session>` in its storage) is made and pinned before the first input is submitted, as a
seed's is, so no turn of it writes another knowledge base. Which conversations have an answer not
kept yet is `chats-open` (added before the input is submitted, left once nothing of the
conversation is pending or working); what was kept of each is `chat-kept:<chat>`, written after the
answers, so a failed write is tried again. They are kept at every round of tools and answer
(`keepTurn`, a knowledge-base agent's), and whenever the page asks while an answer waits
(`chatState`), so a missed timer is no lost answer. A new conversation is only the page's until
its first message (`fresh`). Whether its person may have the knowledge base changed is not a state
of the conversation: it is asked at every message (`mayWrite`) and kept with the session for the
turns it starts (`write` in `chat-of:<session>`), so someone who joins or leaves the team counts
from their next message. A command its agent asks for there is a command request as any (below),
with `chat` set: only that conversation's person decides it, on the page, and how it ended is told
to that session as a sidebar message of theirs, with a line of theirs in the conversation, written
before it is submitted and taken back when it could not be.

**Sidebar answer seen.** unseen → seen, and unseen again when a failed answer is replaced
(`sidebar_messages.seen_at`, migration 0078, `seeSidebar` in `src/sidebar.js`). Only the person it
answers (`person` on the agent's row) has it unseen, and only they mark it, by id: the inbox does
when the answer shows to them (the panel beside the thread, or its conversation unfolded in it),
on screen and not viewing as someone else (`seeSide`, `ui/inbox.js`). The write is conditional
(`seen_at IS NULL`), so an answer that came after what was shown stays unseen, and the replace of
a failed one clears it, since that is a new answer. The page hides what it marked at once
(`sideSeen`), whatever a reload in between brings, and gives it back if the write failed; the
answers kept before the migration count as seen. Unseen answers are the list's purple badge
(`sideNew`), and keep the thread in unread only.

**Sidebar mode.** off → on → off (`side.key`, `ui/inbox.js`): one thread at a time, left by ✕,
Esc, or opening another thread. What was typed in the sidebar box stays per thread in the tab, and
a message the inbox did not take goes back into it. Where it shows is not a state of its own: it
is worked out from the content area's width (`side.wide`, `syncSideRoom`), whenever the
thread's column changes its width; not from the thread's own, which the panel changes. With room, the mode is the panel beside the thread
(`sidePaneled`), which someone who may not talk to the agent can open too, to read; without, it is
the thread's reply box turned into the sidebar's (`sideInline`), only for who may talk to it. The
panel is the open thread's: it goes whenever `side.key` is not the open thread (`syncReading`).
The panel's motion is not a state either: as you enter or leave the sidebar (`side.motion`, only
while that render runs) it moves from gone (`sideMotion.p` 0) to open (1) or back, out of the
line that was picked (`side.joined`, kept until the panel is gone) where that line is in sight,
else sliding in from the edge; otherwise, and with reduced motion, it is there or gone at once.
Another thread opened (or the thread closed) while it is open, it is leaving (`sideMotion.leaving`):
it slides out to the edge in the shorter `--side-leave`, joined to no line, `inert` so that its box
is not wired to the thread that opens (`wireSide`); going back into its line already, it slides
out from where it is. Gone is only when the motion back ends (`goneSidePanel`, which clears
`leaving` and `inert`): a render while it goes does not cut it short, and entering again turns it
around. Open, the line it is joined to and the bridge to it (`#side-join`) close it, as ✕ does.

**Seed session.** none → pinned to a knowledge base (`seed-pin:*`, `src/agent/seed.js`). The pin is
written before the pointer, and before anything is submitted, so two seeds at once make two pinned
sessions and never an unpinned one.

**Dream.** due → started → taken → ended (done, unanswered or timeout) (`kb_dreams`, `src/dreams.js`;
the session in the knowledge-base agent, `src/agent/dream.js`, pi-durable-extras' `dreams`). The row
is written before the agent is asked, in one statement with the check that there is no open dream
for the customer and none started since its latest message, so a quiet spell dreams once. Then the
agent is asked (`submitted_at`); a refusal keeps the error and leaves the row open, and every cron
run asks an unsubmitted row again, the same dream: the agent makes its session once, recorded in pi's
session doc `pi-durable-extras.dream` in the commit that makes it (two asks at once make one
session), and submits its prompt once (`dream:<id>`, not again when it is there). A taken row is
asked where it stands; `unknown` (a session made but nothing submitted) is asked again, and settled,
it ends with the knowledge base's entries. A row open for three hours ends as `timeout`, whatever
the agent still does. A dream's session writes kb-org only: its pin refuses any other kb_write
before it runs, and kb_write asks `pinOf`, which says kb-org for a dream's session. A dream started
before the package (`dream-session:<id>`, `dream-of:<session>` and `seed-pin:<session>` in the
agent's storage) is recorded in the doc when it is asked about again, and its `dream-session:<id>`
deleted then, so later asks record nothing. Modelled in
[DreamStart](models/DreamStart.tla).

**Agent experiment arm.** before → in an arm → after (`src/experiments.js`). Not stored: worked
out from the clock and the agent's name at every model request (the retention and model it asks
for) and at every metering (the tag on its tokens), so a deploy or an eviction cannot leave an agent
in the wrong arm. The tokens metered first after the window opens or closes may include a round from
just before it, counted with the arm of the moment. That is the cache experiment's.

**Short prompt installed.** full → short → full (the prompt experiment's arm, `PROMPT`;
`opspile-short-prompt` in the agent's registry, `src/agent/shortprompt.js`). Not stored: the arm of
the moment is installed when Pi opens, and before the agent is told anything (`syncPrompt`, first in
`syncTools`) the arm is asked again and the extension installed again when it changed, so a turn
already running keeps its prompt until its next input, and the request after the change writes
the other prompt to the cache. An extension installed out of the arm is empty, so the change back
takes away `guide` and the tools' pointers to it too. Its tool calls are counted (`tool_calls`,
`tool_errors`) with the arm of the moment of each call.

**Playbooks told.** not told → told at a version (`playbooks:told` in the agent's storage, by
`<repo>:<path>`, the hash it was told; `src/agent/playbooks.js`, the playbooks experiment's `clef`
arm only). With every delivery of new messages, the playbooks not told at their current hash are
asked about; those Clef is sure of go with the messages, and are written as told only once the
delivery was submitted, so one that failed tells them again. A playbook that changed (another hash)
is asked about again; one deleted is never asked about, and its entry stays. A playbook Clef was
not sure of is asked about again with the next delivery.

**Quiet channel.** awake → quiet → awake again (`inbox_posts`, `quiet_skips`, `src/quiet.js`; the
quiet experiment, QUIET in src/experiments.js). Awake while the channel's latest post by someone
who uses the inbox (a person with a read the inbox kept, `watermarks.via = 'open'`; a message of
theirs, or one they posted as the app, `app_posts`) is less than a week old. Only that time is
stored, and only ever later (`noteInboxPost`: an upsert `WHERE excluded.at > inbox_posts.at`, or
the same post again, written by the normalizer before the message pokes its agent, and by
`recordAppPost`, which it never fails): quiet is that time and the clock, so a channel goes quiet
with nothing written, and no cron keeps it. In the experiment's `quiet` arm, an agent asks before
every turn of its own
(`awake`: one D1 read of both tables); in a quiet channel it takes none but a sidebar message's.
Where it let messages pass, its row in `quiet_skips` is written first and the channel read again,
which decides, while a post writes `inbox_posts` first and reads the rows after (`wake`): whichever
of the two comes second sees the other, so an agent is never left with messages it was not told
in a channel that is awake. The post pokes the agents of the rows it read; a row stays until its
agent takes a turn on its messages, so a poke that was lost is made again by the next post, and
one made twice is harmless. A wake that fails (its read, or the queue's send) fails the job, and
the queue delivers it again: the post is the one kept by then (the same `at` and `person`), which
the upsert writes again, the same, and so wakes the rows again; an older post wakes nobody. The
mark does not move past messages let pass: the woken agent reads them all, the whole thread if it
was never told any of it. A wrap-up, wake-up, watch or link note let pass is dropped, as for an
agent turned off. [QuietChannel.tla](models/QuietChannel.tla) models it; without the second read
(QuietChannelBrokenRecheck), with the post reading the rows before its write
(QuietChannelBrokenOrder), or with the post delivered again waking nobody, as it was kept already
(QuietChannelBrokenReplay), an agent of an awake channel keeps its messages. The turns are counted
in both arms (`quiet_turns`: a statement per turn, an upsert that adds one), and the model's cost
after each to the last one taken (`quiet:turn` in the agent's storage); a count that fails is
not made again. A thread `QUIET_EXEMPT` lists (its channel, or its channel and the bot that
posted its root) is out of the experiment, as outside the window: every turn taken, none counted;
one on messages deletes the row it left before it was listed. QuietChannel.tla lists a thread at
any time (`List`): once a message comes after it, every message is told
(QuietChannelBrokenExempt, which lets the channel decide for it, leaves one in a quiet channel).

**Idle compaction.** none → armed → compacted, or skipped (`compact-idle` in the agent's storage,
`src/agent/idlecompact.js`, and the session doc `pi-durable-extras.compact-on-idle` in pi's storage;
thread agents only). Every turn that ends asks pi-durable-extras' `arm` when the thread's
conversation is due: 65 minutes after its newest model message (a compaction is not one), or after
the claim of a stretch already handled. The schedule (`{ token: due }`) replaces the kept one,
unless that one is for the same time or later (due times only move on: an earlier one was read
before a later message). Due, a schedule whose token is not the kept one's does nothing; else the
key is deleted before anything else, then it skips an agent out of `compacting`, or with the
thread's work pending (that work's end arms it again; a seed's session's work is not the thread's),
and asks `fire`, which claims the quiet stretch in pi's commit, once: a message since makes it early
(armed again for the new due), a stretch claimed before is the end, and the first claim skips a
thread busy in pi's live doc or under 100k tokens, or compacts. The summary is pi-durable's, placed
at once (at the next turn boundary, if a turn started meanwhile): the transcript
(`harness.messages()`, the trace) starts at it after, and older entries stay in pi's storage. A
restart half way loses that stretch's compaction, until the next turn's end. The key and schedule
of the code before (no `due`) fire as one of these. Modelled in
[IdleCompact](models/IdleCompact.tla).

**Asked model unusable.** usable → unusable for ten minutes → usable (`unusable` in
`src/agent/model.js`, per isolate). A request the model asked instead of the session's (the
lineup's for this thread; `askedModel`) refuses before any answer
(`unusableModel`) goes to the session's model instead, and the asked model is not asked again
until the time is up; meanwhile `threadModel` names the session's. Not stored, so a new isolate
asks again; other failures are the request's, retried as any.

**MCP tool catalog.** unknown → checked → stale or error (`src/agent/mcp.js`). A failed check keeps
the servers the agent had. A change of configuration, or an hour, asks again.

**MCP tool call.** pending → answered, or idle, total or script (`callTool` in
`src/agent/mcpclient.js`; not stored). The call carries a progress token: each progress
notification gives it `timeoutMs` again (120 s, `CALL_TIMEOUT_MS`; a global server's `slow` tools
the whole 280 s), and a timer of its own ends it 280 s after it began (`MAX_CALL_MS`), whatever the
server said, before the codemode script's five minutes do (a script's own `timeout_ms` may end it
sooner: an abort, as any end of the script). Every end but an answer cancels it at
the server (`notifications/cancelled`). The SDK's `maxTotalTimeout` is not used: it is checked only
when progress comes, and then fails the call without telling the server. An answer after the end is
dropped. Modelled in [McpCall.tla](models/McpCall.tla).

**MCP server in a channel.** follows the server → on or off on its own → follows again (a row in
`mcp_server_switches`, or none, over `mcp_servers.enabled`; `src/mcpadmin.js`). Not stored as a
state: `serversFor` works it out per channel, and `serverWithHeaders` asks again on every connect,
so a catalog from before a switch cannot reach a server that is off. Deleting the server deletes its
switches.

## Credentials

**MCP OAuth grant.** none → signing in → connected → rejected (`grantState` in
`src/agent/mcpoauth.js`, from the `oauth_*` columns of `mcp_servers`, or of `person_mcp_servers`
for a person's own server, whose grant is theirs). One refresh at a time, under the `oauth_lock`
lease, which gives back only its own lease, and gives the server up within it (10 s). Disconnecting
and signing in do not wait for it, so a refresh writes only over the sealed grant it started from.
One that lost revokes what it got, unless the grant is still the same one. What the server gave a
refresh is all there is of the grant once it rotates refresh tokens, so a write D1 fails is asked
again (`insist`), twice. Disconnecting, or a change that forgets the grant (`resetOauth` in
src/agent/mcpoauth.js), forgets first and then revokes what its write replaced, read in the same batch:
a refresh may have stored another refresh token since. The model is
[OAuthGrant.tla](models/OAuthGrant.tla), for both grants.

**FluffyJaws grant.** none → signing in → connected → rejected → signing in → connected
(`grantState` in `src/agent/fluffyjaws.js`, from the row of `mcp_global_grants`). The same rules as
the MCP OAuth grant: one refresh at a time under `refresh_lock`, a refresh writes only over the
sealed tokens it started from, and one that lost revokes what it got unless the grant is the same.
Connecting again revokes the grant before once the new one is kept (the one its write replaced, read
in the same batch), and revokes the new one when the row is gone; disconnecting deletes the row and
revokes what it deleted (`RETURNING`). Modelled with the MCP OAuth grant in
[OAuthGrant.tla](models/OAuthGrant.tla) (`OAuthGrantFluffy.cfg`).

**GitHub user grant.** none → signing in → connected → rejected → signing in → connected, or
stale (`grantState` in `src/agent/githubuser.js`, from a person's row of `github_user_grants`). The
FluffyJaws grant's rules, one row per person: one refresh at a time under `refresh_lock`, a refresh
writes only over the sealed tokens it started from (GitHub uses each refresh token once), one that
lost revokes the access token it got unless the grant is the same, and a write D1 fails is asked
again (`insist`). Connecting again revokes the access token before once the new one is kept (the
one its write replaced, read in the same batch), and the new one when the row is gone;
disconnecting deletes the row and revokes the whole authorization at GitHub (`RETURNING`). A grant
GitHub refuses for good (`bad_refresh_token`) is dropped with the reason until they connect again.
A grant of another write app than the one now (the admin team made a new one) is `stale`: none,
until they connect again. Modelled with the FluffyJaws grant in
[OAuthGrant.tla](models/OAuthGrant.tla) (`Fluffy`).

**Computer secret.** none → set → changed → deleted (a row in `agent_secrets`,
`src/secretadmin.js`). Not stored anywhere else: the shell has only a placeholder, and the gateway
(`forward` in `src/agent/secrets.js`) reads the row on every request that names it, by the agent's
team and customer as they are then, so a change, a deletion or a moved thread counts from the next
request. Changing it without a value keeps the sealed one.

**Personal token.** none → valid → expired → refreshed, or gone (`user_tokens`, `src/post.js`). A
token Microsoft no longer accepts on any scope ends the connection, so the page asks to connect
again. A failure that may pass leaves it. Its `platform` is the account's (`accountKey` in
`src/slackapps.js`): on Slack the key of the app of the thread's org, `slack` or `slack:<name>`, so
a person has a token per Slack org. One of an app no longer set up stays, unused, until they
disconnect it.

**Slack app membership.** unknown → member or not → asked again a day later (`slack_app_members`,
`src/slackowner.js`). Asked only of an older Slack app, for a younger app's event of a shared channel,
and kept with the time Slack said it. A member files nothing of the channel for the younger org;
Slack saying to ask later (`ratelimited`) keeps nothing and fails the job, which the queue tries
again. An app that left gives the channel back to the younger org from the next check on.

**Opspile OAuth codes and tokens.** issued → used, expired, or ended with their connection
(`src/oauth.js`). A client redeems a code or a refresh token in one batch (`redeem`): the new tokens
are inserted from the row, and the row is deleted. So two redemptions cannot both win, and one that
dies leaves either the row or its tokens. One that D1 turns away as overloaded is a 503 with
`Retry-After` and leaves the row: the client sends the same code or refresh token again. The cron
removes what ran out.

**Connected agent.** approved (waiting) → active ⇄ quiet → disconnected, given up by its client, or
ran out (a row of `oauth_connections`; `src/connectedagents.js`, docs/ARCHITECTURE.md, "Connected
agents"). An approval makes the row in the batch that writes its code or approves its device
sign-in, and those and every token after them belong to it. Waiting, active and quiet are not
stored: they are whether it has a token, and one of the last hour. A disconnect is one batch: it
deletes what that person approved for the client and it has not redeemed, then the row, whose tokens
go with it. A redemption is one batch too, so it is before the disconnect (its tokens go) or after
it (it finds nothing). The cron deletes a row with no token, code or device sign-in left; none is
without one in between. Tokens of the Worker from before the migration come without a connection,
and a trigger puts them in the one of that client and person from before. Should such a request end
after a disconnect, seconds after that deploy, its tokens are listed again. The model is
[AgentConnection.tla](models/AgentConnection.tla).

**Device sign-in of an MCP client.** started → approved or denied → redeemed, or ran out after ten
minutes (a row of `oauth_devices`; `startDevice`, `decideDevice` and `redeemDevice` in
`src/oauth.js`). `approved` is NULL until somebody decides, and `person` is who did, and whom the
tokens are for. One conditional statement decides each step: an answer is an `UPDATE … WHERE
approved IS NULL AND expires_at > now`, so of two people (or two tabs) the first one counts and the
other is told that the code no longer works, unless it was their own answer; a poll takes an approved
row (`WHERE client AND approved = 1 AND expires_at > now`) in the batch that inserts its tokens from
it, so of two polls one gets tokens, and one that dies used nothing up. A denied row stays until it
runs out, so that the machine is told. A poll of an undecided one writes `polled_at` alone, and only
when it did not come too soon (`slow_down`). Who approved it may still take it back ("Connected
agent"): the row goes, and the machine is told that its code is not known. The cron removes what ran
out. The model is [DeviceCode.tla](models/DeviceCode.tla).

**GitHub installation.** seen → allowed → revoked. A row in `github_installations` is the allowance,
and it is checked each time a client connects. Allowing one closes the GitHub App requests of its
account ("GitHub App request"). An agent's open client can keep its token until that
expires, at most an hour.

**Sign-in.** signed in → signed out → popup → back (`ui/app.js`). A redirect on any `/api` fetch is
the signal. The watch holds on to its own window, since another tab can sign in first.

## Background

**Job pipeline.** delayed → retried → dead (`consume` in `src/normalizer.js`). Five retries, then a
record in `dead_jobs`, which `/diag/dead` lists and sends out again. A dead `refile` does not heal by
itself (each of its threads does with its next message, `followMessage`): a sweep would apply
today's rules to every channel. A job D1 turns away as overloaded
(`overloaded`, src/d1batch.js) waits 30 s to 2 min, spread out, and so does the rest of its batch,
untried, but a job on its last delivery is tried anyway (a `refile` that handed its lease over,
"Channel filing", is done, and sheds the rest the same); at most five batches run at once
(`maxConcurrency`, cloudflare.config.ts), so a backlog does not become a burst on D1.

**Cron schedule.** No state: which jobs a trigger runs is a function of its `scheduledTime`
(`due` in src/schedule.js). One trigger, every five minutes; a twenty-minute job runs in one of the
four ticks of each twenty minutes, its slot, so its period is the same as before, its phase
whatever its slot says (0 to 15 minutes after :00, :20 and :40). The ten-minute signal sweep
uses slots 0 and 2. A late trigger runs its own tick's jobs, a doubled one the same jobs again
(as a doubled twenty-minute trigger did before:
each job's own guards, its leases, claims and conditional writes, are what make two runs at once
safe), and the twenty-minute trigger of before, until the deploy that drops it, runs nothing, so
no job runs twice a scheduled time. The turns a job counts from its scheduled time
(`confirmFollowedDrafts`, `resetStaleAnswers`: `floor(now / RUN_MS)`, RUN_MS the twenty-minute
period) stay one a run, each the one after the last: a slot is at most fifteen minutes and some
seconds into its period, never in the next. What a job assumes of "every twenty minutes" (a
lease, a claim, a rate a run) holds as it did, its runs twenty minutes apart; jobs that started
together now start in different ticks, or, the heavy ones of a tick, one after another (each once
the one before is done or HEAVY_WAIT_MS after it started): no job relied on another of the same
run, and every one already ran beside the others in any order. After D1 turned a query of the run
away as overloaded, whichever job's and whoever caught it (`overloadWatch`, src/d1pace.js), the next
heavy one starts once that ten-second window is over, waiting so once, so the last still starts
within its tick.

**Deploy.** pushed → tested → waiting → deploying or skipped → live (CI's `deploy` job,
.github/workflows/ci.yml; docs/models/DeployOrder.tla). Each push to `main` runs its tests, then
its deploy, in one concurrency group (`deploy-prod`), one at a time, in the order the runs' tests
finished, not the order of their commits: an older commit's run may be the last. So every deploy
waits its turn (`queue: max`; without it GitHub keeps one waiting and cancels it for the next,
which could be the newest commit's), and a deploy goes on only while its run's commit is
`main`'s head (`git ls-remote`, once its turn came), else skips every other step: the newer
commit's own run comes after it, with that commit's code and workflow. `main` only moves on, so
no deploy is of a commit older than the one before it, and the newest commit's own run deploys
it. Main's head unknown fails the job; it is not a skip. Assumed: the head's own run deploys,
its tests passing as its commit's did in the merge queue. One that does not (its tests fail, a
`[skip ci]` commit, a push past the queue that fails them) leaves its commit, and the older ones
that skipped for it, undeployed until it is re-run or a newer commit's run deploys.

**Backfill.** requested → done, with the messages or an error that stays (`src/backfill.js`). An error
that may pass leaves it open, for the queue and then `sweepBackfills`, until the thread has been quiet
for a week.

**History import.** requested → page by page → done, or ended by an error that stays
(`history_imports`, `src/history.js`). A page moves the row on only from the cursor and skip it
started from (`WHERE cursor IS ? AND skip = ?`), so a duplicate does nothing and sends no next
page; a newer `run` replaces the row and stops the older one's pages, and a first page begins a row
of its own `run` that no page moved again (`updated_at`, its error cleared). An error that may pass
is kept on the open row and thrown for the queue; one that outlives the retries is left open for
`scripts/import.mjs --resume`, which nothing runs by itself. Besides the script, the Slack auto-join
cron starts the import of each channel the app is in that has none ("Slack auto-join").

**Imported thread.** imported → live (`messages.imported`, `threads.imported`, src/threads.js).
A message is imported while every pile-1 object of it is the import's (`MIN` on upsert), a thread
while all its messages are, so the same in any order; once live, never imported again.

**Derived-data sync.** behind → caught up, per pipeline (`vectorized_through`, `indexed_through`,
`exported_through`). A sweep compares each with the thread; the vectors' finds those behind by the
index `threads_behind`, whose condition is that comparison, so the write that leaves a thread behind
puts it there and the one that catches it up takes it out (one re-filed as an alert or ignored is
there while it has a vector). An edit does not move `any_at`, so a dead job for an edit is not
swept; it is in `dead_jobs`. Imported threads stay behind on vectors and full-text items until asked
for (`scripts/replay.mjs`); they are exported.

**Translation.** none → kept → stale → kept again, or pruned (`translations`, src/translate.js).
A row is a message's translation into one language, with the hash of the body it is of: an edit
makes it stale, and the next request that reads the message translates it again and replaces the
row. A failed call writes nothing (rule 2: the page asks again a minute later), and a null `body`
is an answer ("in that language already"), not a failure. Two pages asking at once both translate
and the later write wins; either is a translation of the same body. The cron deletes rows older
than 90 days, which the next request makes again. In the page, a thread's translation
(`translations` in ui/inbox.js) is per page load: shown as written is not kept. A draft's is the
row `<thread>|draft`, the same way: a new text of the draft makes it stale, and its row says the
language the draft was in. The page asks for it once per version of the draft (`for`, its
`updated_at`; `draftTranslations` in ui/inbox.js): an answer of another version (the draft changed
or went meanwhile), or a failure, is asked again a minute later, and nothing shows until it comes.
[DraftTranslation.tla](models/DraftTranslation.tla) checks that an answer is of the text of the
version it names, and that a page shows only the translation of the draft text it shows.

**Topic map.** none → built → its turn taken (reconciled) or not → the newest reconciled a week
old → built again (`topic_maps`, `src/topicmap.js`). No state in between: the cron, a Rebuild's
job or a Rebuild inside the gap builds one in a single run, a row when it is done, and the newest
five are kept, and the newest reconciled one. A build that fails (too few threads, no index, D1
overloaded) writes nothing and leaves the last map on the page; two at once both write a row, and
the newer is shown.
A map's turn to be reconciled and split (`reconciled_at`, `claimReconcile`, of when it is taken; the
cron's of its run's start) is taken in one statement, only while it has none and no map took one in
the last MIN_RECONCILE_GAP, so of two maps built at once (the cron's and a Rebuild's, two Rebuilds'
jobs) one is reconciled; a reconcile that fails gives it back (`WHERE NOT EXISTS` its
`topic_reconciles` row: a batch that landed keeps it). One whose run died before its batch (CPU,
memory, D1, a deploy) keeps it, shown as unfinished, until the cron's sweep of turns gives it back,
the first once it is TURN_GRACE_MS (thirty minutes) old, twice as long as an invocation lives, the
cron's or a queue job's (src/topicrebuild.js `endStaleRebuilds`, a light job of slot 1, every twenty
minutes, in one statement `WHERE NOT EXISTS` its `topic_reconciles` row, so a batch that landed late
keeps its turn; a map whose reconcile landed and whose split did not is no such turn, and says it is
unsplit). Held, it would refuse every Rebuild's reconcile for a day and have the cron count the week
from it, no drafts coming for a week; given back, the week counts from the reconcile before, and the
cron, which took its try with the run that died, builds again once that try is CRON_RETRY_MS old, as
after any failure: not at once, and not every run. The cron builds when the newest reconciled map is
STALE_DAYS old, so a map that only shows holds off no reconcile, and its last try is CRON_RETRY_MS
(four hours) old: never tried → tried → tried again four hours on (`cron_tries`, src/crontries.js
`claimTry`), taken before the build in one statement (an upsert `WHERE tried_at <=` four hours ago),
so two runs at once build once, and a build that fails or throws, writing no map, waits as a
reconcile that fails does: either is tried six times a day, not every run. The try is no outcome: it
makes nothing fresh or reconciled, and a Rebuild neither reads nor takes it.

**Topic rebuild.** none → asked → started → built → reconciled → split, or ended on the way with
what stopped it (`topic_rebuilds`, src/topicrebuild.js). A Rebuild that may propose topics is asked
in one statement (`INSERT … SELECT … WHERE NOT EXISTS` an open one, of the last ASK_MS, `AND NOT
EXISTS` a map reconciled in the last MIN_RECONCILE_GAP), so two clicks at once ask one, the other a
409, and its queue job (`{ topicmap: id }`) is sent after the insert; a send that fails ends it at
once with its error. The job builds nothing for one that ended or was let go (a delivery after its
end, or a late one). Else it takes the build (`started_at`, one statement `WHERE started_at IS
NULL`), builds the map and records it (`map`, `WHERE done_at IS NULL`: one ended meanwhile only
shows), takes the map's turn (above: another map may have taken one, and then the Rebuild ends with
"another map was reconciled meanwhile"), reconciles it and queues its split, `{ topicsplit: map,
rebuild }`, a job of its own (`runSplit`): the map read back with its threads' vectors from CONTENT
(src/topicsplit.js `storedMap`; buildTopicMap keeps them nowhere), split (`splitMap`, which changes
nothing run again), the split's counts or its error added to the reconcile's report, and the Rebuild
ended. So the build and reconcile, and the split, each have an invocation's CPU, and its memory:
both jobs go on the `TOPICS` queue, one message a batch and one batch at a time (`sendTopicJob`; the
normalize queue carries those queued before it was, and runs them the same way), and a job that
threw is delivered again a minute on, three times at most, after which the cron ends its Rebuild. A
job delivered again after its invocation died (CPU, memory, the isolate) builds no second map: one
whose row has a map goes on from it (reconciled and not split: the split, in that invocation; split:
the end), and else ends with what stopped it ("the job stopped while it built the map", "before map
N was reconciled"), giving back a turn the map took whose batch never landed (`WHERE NOT EXISTS` its
`topic_reconciles` row: a landed batch keeps it, no double count), so it holds off neither the next
Rebuild nor the cron's week. A delivery again comes after the invocation that took the turn ended,
so no batch is still to come. A split's job delivered again after it was done splits nothing. The
cron ends every Rebuild open longer than ASK_MS, longer than a queue job lives ("the job did not
finish"), giving back its map's turn the same way, in one batch before (and every turn TURN_GRACE_MS
old without a reconcile, "Topic map"), so the page shows no Rebuild under way for one whose job is
gone; a split that did not run (its job not queued, its run dead or failed) the page says so. The
cron's own map is reconciled in its run and split by the same job (a cron run is not delivered
again: one that dies between the reconcile and the queue leaves the map unsplit, which the page
says; one that dies between its turn and its batch has its turn given back by the cron's sweep of
turns, TURN_GRACE_MS on, "Topic map" above). Model: [TopicRebuild.tla](models/TopicRebuild.tla) (two
Rebuilds, two consumers of their jobs and of the splits' jobs, one dying, after the reconcile too,
and its job delivered again, the cron, one of its runs dying between its turn and its batch, the
sweep of turns, two reconciles failing, the clock between any two statements, a run living less than
the sweep's grace; `Broken` configurations: the turn's guard read before its write (two maps
reconciled within the gap: `TopicRebuildBroken.cfg`), a failed reconcile keeping its turn
(`TopicRebuildBrokenRelease.cfg`), the cron's week counted from the newest map, which a map only
puts off (`TopicRebuildBrokenStale.cfg`), and no CRON_RETRY_MS, a failing reconcile having the cron
build a map every run (`TopicRebuildBrokenStorm.cfg`), the back-off counted from the maps the cron
built rather than its tries, a failing build having it build every run
(`TopicRebuildBrokenAttempt.cfg`), the try read before it is written, two cron runs at once both
building (`TopicRebuildBrokenTwice.cfg`), a job delivered again that builds again, a second map of
one Rebuild (`TopicRebuildBrokenResume.cfg`), and one that keeps the turn of a reconcile that never
landed (`TopicRebuildBrokenGiveBack.cfg`), no sweep of turns, a dead cron run's turn held
(`TopicRebuildBrokenSweep.cfg`), and a sweep whose grace a run may outlive, a turn given back under
a batch that lands after it (`TopicRebuildBrokenGrace.cfg`); builds that fail,
`TopicRebuildFails.cfg`, and two cron runs at once, `TopicRebuildCrons.cfg`, hold).

**Hunch.** none → open (Clef's answer kept; shown from HUNCH_P on) → confirmed, dismissed or
resolved, and open again (`hunches.status`, `src/hunches.js`; Hunch Engineering in
docs/ARCHITECTURE.md). The cron's run holds a lease (`hunch_runs`: `UPDATE … WHERE leased_until <
now AND finished_at < an hour ago`), given back as the run that holds it only; a run that dies
keeps it until it lapses, a quarter of an hour, by when it is surely dead. A run reads the hunches
outside any transaction, then writes: a new hunch only with an answer Clef gave (a failure keeps
nothing, rule 2, and the next run asks again), a thread added only `WHERE EXISTS` the hunch with
status open or confirmed now (a person's dismissal or resolution, written after the run read it,
wins), `ON CONFLICT DO NOTHING` (a thread people took out, `hunch_threads.dismissed_at`, stays
out). A person decides from the version they read (`updated_at`): another write meanwhile is a 409.
A thread's Clef answer (`hunch_threads.p`) is written `WHERE p IS NULL`; its agents are told before
`told_at` is written (rule 1), so a run that dies in between tells them again, which the agent's
operation id drops. The signals of before it are kept with `signals_at` only once the signals
database answered; an alert hunch has them from when it is made. The alert pass (`alertGroups`)
and its joiners (`joinAlerts`) take the same steps, the same guards. [Hunch.tla](models/Hunch.tla) checks that two runs never make two hunches of one group,
that a dismissed or resolved hunch never grows, and that every hunch kept has an answer Clef gave.

**Signal references.** unread → indexed → behind → indexed again. After a KB write and on the
cron, `indexSignalRefs` (src/signalrefs.js) reads the snapshot version before the Artifacts head,
then the tree and candidate blobs by hash. One conditional UPSERT replaces the references and
commit while the version is still the one read. An unchanged head advances the version too, so
an older read cannot undo a revert. A failed read or invalid declaration updates the check time,
version and problem only: keep the last complete snapshot, retry on a later sweep. A lost race or
failed D1 write also leaves the next sweep to catch up. [SignalRefs.tla](models/SignalRefs.tla)
checks that late checks cannot regress a published snapshot (`Broken` removes the version check)
and that failed reads cannot publish (`BrokenFailure` treats failure as a complete read).

**Signal monitors.** referenced → requested → probed → active → missing → retired. Each sweep
of `reconcileMonitors` takes a five-minute lease in `SIGNALS` (`monitor_run`, migration 0003).
A failed or unread KB snapshot skips the scope. A failed probe changes nothing; a successful
one rechecks the declaration before inserting. Each mutation checks the lease in the statement,
and creation also checks URL ownership and the scope limit. A change in the inbox database after
the recheck is seen at a later sweep, not atomically across databases. A missing monitor retires
only after a day and a second successful check. Returning restores its ID and retained history,
never changing the manager's pause. [SignalMonitor.tla](models/SignalMonitor.tla) checks that
late runs cannot write after takeover, a concurrent manual subscription cannot be promoted and
pauses survive (`Broken`, `BrokenScope` and `BrokenPause` remove the respective guards).

**Signal source.** declared → polled → due after POLL_MS, or failed → due after RETRY_MS.
Every ten minutes the sweep takes at most POLLS_A_RUN due sources; no new state or parallel
polls within a sweep. A source can be switched off and on, or removed with its items (`sources` in
the signals database, `src/signals.js`). A poll holds the source's lease (`leaseSource`: `UPDATE …
WHERE leased_until < now`), writes what it read (`items`, upsert by ref: a repeat is the same set),
then the cursor, the validators and `polled_at`, `WHERE lease = <its own>`, which gives the lease
back; a failure writes `failed_at` and `error` alone, the same way (rule 2: the items and the cursor
stay). A poll that died keeps the lease until it lapses, five minutes, long after its fetch's ten
seconds. Items older than KEEP_DAYS go. [SignalPoll.tla](models/SignalPoll.tla) checks that the
cursor never passes a message that is not an item (the items first, rule 1), that it never moves
back (the lease, and the write as its holder), and, with the lease lapsing under a live poll
(`SignalPollTiming.cfg`), that the holder's guard keeps both.

**Mention model.** none → fit → a day old → fit again (`mention_models`, `src/mentionmodels.js`).
The cron fits one in a single run and writes a row when it is done; the newest three are kept. A
fit that finds no mention whose week is over writes an empty model (`model` is `null`), so the
next runs wait a day too, and the finder says nothing of how people answer while it is the newest.
An isolate keeps the newest it read for an hour, so a new fit reaches the finder within an hour of
it; two cron runs at once both write a row, and the newer is
used.

**Follow model.** none → fit → a day old → fit again (`follow_models`, `src/followmodels.js`).
As the mention model: the cron fits one in a single run and writes a row when it is done; the
newest three are kept (by `built_at`, then `id`). A fit with too little to learn from writes
`null`, so the next runs wait a day too, and the suggestions use the model by hand (`PRIOR`) while
it is the newest. A fit whose meaning lookups fail (Vectorize down) writes nothing: the lookups are
strict there (`signalsOf`'s `strict`, `nearBy` stops at the first batch that failed), so the next
cron run fits again instead of a day of a model that learnt meaning counts for nothing. A D1 read
that fails is no model, never a kept one: that request uses the prior, the next reads again. An
isolate keeps the newest it read for an hour; two cron runs at once both write a row, and the newer
is used. [FollowModel.tla](models/FollowModel.tla) checks that no row is fit from a failed lookup,
that a failed read is never kept, and that pruning never takes the newest row.

**What a follow catches.** Per day: none → counted → reported (`follow_snapshots`, `follow_counts`,
src/followcounts.js). Per report: open → seen, kept or unfollowed; kept → unfollowed; open or kept →
moved (its follow's id moved); open or kept (gone) → back (`follow_reports.status`). The cron counts
once its day has no snapshot reported: every followed target, then the day's row and all its counts
in one batch, `INSERT OR IGNORE`, the counts only beside the run's own day row, so a day has one
run's counts or none, whatever runs at once. A count D1 fails writes nothing (rule 2: a failure is
not zero), and the next cron run, twenty minutes on, counts again. The reports are filed from the
snapshot as stored, never from a run's own counts (two runs that counted apart file what was kept),
each `INSERT OR IGNORE` against a unique index: a move once per team, target and day, a gone target
once per team and target while one is open or kept. `reported_at` is written last, in the same batch
(rule 1), so a run that died after the snapshot files its reports on the next run, and a day
reported is not looked at again. Every run first reports each snapshot not reported yet, oldest
first, whatever day it is of (`reported_at IS NULL`), so reports that failed until the day was over
are filed on a later day, before that day's own; and pruning keeps the snapshots not reported yet. A
day whose reports fail does not hold up the others, today's snapshot or the pruning: it is left for
the next run, which tries it again, and its failure is kept on the snapshot (`failed_at`, `error`)
so that it is logged once a day, not every twenty minutes (the condition of that write, so two runs
at once log it once). The same batch ends the reports whose follow a compile moved to another id as
`moved`, with `moved_to` (read through `tech_moves` and `topic_moves` just before the batch, each
end written only while the report is open or kept and the team follows the new id), then those whose
follow ended elsewhere (`unfollowed`) and the gone ones whose target a team has again by the
snapshot (`back`). A manager ends one from where it stands (`WHERE status = 'open'`, Unfollow from
open or kept), so the cron's end and theirs, at once, leave one; Unfollow ends the follow first, and
a report it could not end is a 409 with the follow ended, which the cron then ends too. The newest
eight snapshots are kept. [FollowCounts.tla](models/FollowCounts.tla) checks that a report ends as
unfollowed only once its follow ended (`FollowCountsBrokenMoves.cfg` reads it by its old id only;
`FollowCountsMoves.cfg` has a rename), that no run passes over a snapshot not reported yet
(`FollowCountsBrokenDay.cfg` looks at its own day only, `FollowCountsBrokenGiveUp.cfg` tries a day
whose reports failed no more), that a move is told once a day, a gone follow has one open or kept
report at a time, every report says what the stored snapshot says, no failure is stored, and a day
marked reported has its move told unless the follow ended.

**Search names.** none → built → an hour old → built again (`snapshots/search-names.json` in the
`CHANNELS` bucket, its `at` in the object's custom metadata, `src/searchnames.js`). The five-minute
cron builds them, in turn with the tick's other heavy jobs ("Cron schedule"), once they are
STALE_MS old or missing, its scans ten seconds apart on a copy of the database at least as new as the
primary when it began; a failed build (D1 overloaded) sends nothing more and writes nothing, the
last ones stay, and the next run, five minutes on, tries again. `GET /api/search/names` reads them from R2, never D1,
and an isolate keeps what it read KEEP_MS, so a new build reaches the page within KEEP_MS and the
browser's MAX_AGE. No request builds them: before the first build it answers none, for
EMPTY_MAX_AGE, and keeps nothing. Its ETag is the build's `at`. The page (`ui/searchnames.js`) keeps
the ones it got, and asks again ten minutes on (a minute while it got none), answering with the
last ones meanwhile. Nothing forgets them early: a new customer,
channel or person is suggested within the hour.

**Trend topics.** none → assigned → stale → assigned again (`trend_threads`, `src/trends.js`).
A topic map writes its own threads' rows when it is built, along with its space
(`topic_maps.vectors`, which only the newest keeps). A row is stale when its `map` is not the
newest or its `embedded` is not the thread's. The cron assigns the newest threads first, a batch
per run. A thread whose vector is gone gets no topic, instead of being asked for again. Until
every thread is assigned again after a build, the page counts only those in the newest map. With
no map that has a space, nothing is assigned, and the cron's topic map sweep builds one.

**Catalog compile.** files → compiled → behind → compiled again (src/catalog.js, src/catalogsync.js).
A team's `products/` is the source; its `tech_stack` rows (`path` set), `tech_moves` and its
products' icons (`tech_icons`, the pictures beside its concepts, by blob hash; src/techicon.js) are
replaced together in one batch, with `knowledge_bases.catalog_commit` the watermark, written in the
same batch. An icon has no state of its own: it is compiled from the same tree as the rest, so a
write of it, a revert or a push from outside lands as any change of the catalog does.
A write compiles from what it pushed; a compile that fails (a catalog file the cron could not read
counts: it is no file deleted) leaves the rows and the watermark as they were, so the cron, which
compiles every team whose head is not the watermark, takes it again. A move (`moved_from`) rewrites
what D1 keeps under the old id (the D1 row of it, the follows, `thread_tech`, extraction rules, the
portal's requests) only while it is new against the team's moves, so compiling twice rewrites
nothing; an old id that is still a file somewhere is only mapped. Both are decided in the batch,
not from what the compile read before it (it reads nothing before it now): each rewrite holds only
while the team's `tech_moves` has no such move yet and no team's `tech_stack` has the old id from a
file, and the rewrites sit after the team's rows and before its moves. A compile of an older commit
(a write whose compile lands after the next write's, or the cron's) may run between another's
start and its batch, and its catalog is D1's for a while: a follow of one of its ids is then moved
by the head's batch, or by its next compile, which the watermark, the older commit's, brings
about. A follow of a technology (`setTeamFollow`, `setPersonFollow`) is written only while its id
is an enabled technology as the insert runs (`INSERT OR IGNORE … SELECT … WHERE`), so a move's
batch between `known` and the insert leaves no follow of an id nobody has. Model:
[CatalogMoves.tla](models/CatalogMoves.tla) (two writes and the cron at once, an older commit's
compile last, a team's and a person's follow meanwhile; `Broken` configurations: the moves decided
from what was read before the batch, the team's moves kept across compiles, a move of an id
another team has, the watermark the head rather than the commit compiled, and the follow inserted
as it was checked).
The team's `areas/` tree (src/areas.js: its rows of `areas` and `topic_moves`) is compiled from the
same tree, in the same batch, under the same watermark, and its moves the same way: each rewrite
(the follows of the old path, `thread_areas`) holds only while the team's `topic_moves` has no such
move yet and no team's `areas` has the old path, and the rewrites sit after the team's rows and
before its moves. A follow of a path is written only while it is a topic to follow as the insert
runs. Model: [TopicMoves.tla](models/TopicMoves.tla) (as CatalogMoves.tla, of paths; its `Broken`
configurations are the same five). The batch ends with a row of `taxonomy_changes` when what the
team's compile asks Clef differs from its row before (src/catalog.js `questionHashes`), after the
watermark: a log the trends mark, which nothing reads to decide, so an older commit's compile
landing last logs what D1 then asks, as it is.

**Topic confirmation.** draft → followed → confirmed, or followed and pending → confirmed by the
cron (src/topicconfirm.js). The follow is a row of D1 (`person_follows_by`, `team_follows_by`),
inserted only while D1 has the path as a draft or a confirmed topic; the status is the file's. After
the insert the follow reads the file and, while it is a draft, writes it confirmed from that blob
(`base`): another write that came first (a second tab, the cron, a dismissal, a rename) makes it a
409, and a file that is no draft any more is not written, so one confirmation is one commit. A 409
or a knowledge base that does not answer leaves the follow and the draft; the cron finds the drafts
in D1 that somebody follows and does the same, as their first follower, until the file says
confirmed: five a run, the runs taking turns (each the next five by id, by its scheduled time), so
drafts whose write keeps failing do not take every run's slots. D1 may be behind the file (a compile of an older commit lands last), never ahead: a
draft in D1 whose file says confirmed or dismissed is read and left. The compile touches no follow
but a move's (TopicMoves.tla). A dismissal is written from the blob its request read, and only over
a draft, so of a follow and a dismissal at once the first to land wins. The Confirm of New and
proposed (the admin team, the team's managers) is a confirmation without a follow: PUT /api/areas
with `from: draft`, written from the blob its request read and only over a draft, so one a follow
confirmed meanwhile is answered as it is (`already`, no commit) and one dismissed meanwhile a 409.
An unfollow deletes the row and nothing else. Model: [TopicConfirm.tla](models/TopicConfirm.tla)
(two tabs, the page's Confirm, the cron, a dismissal, a rename and compiles at once, one write
failing; `Broken` configurations: the confirmation written over whatever the file is (two commits,
or one over a dismissal), the page's Confirm written over whatever it read, a confirmed topic
dismissed, the cron not confirming the followed drafts, a compile dropping a draft's follows, and
every run taking the first drafts by id while one of them fails forever).

**Topic drafts.** a cluster → a candidate → named → checked → written as a draft, or matched; a
draft the cron wrote → stale → marked → removed (src/topicdrafts.js). After a map takes its turn,
one batch reconciles it with the topic files: each path a cluster matched gets its centre and
counts (`topic_centres`), each draft no cluster matched a miss (`missed`, a map counted once of it,
`missed_map`), and each cluster that matched nothing a row of `topic_candidates`, a candidate when
it was a cluster of the map before too (one that is the whole of its area, fewer than CHECK_MIN of
the area's threads left beside it, is the area's and none); run again, the batch changes nothing.
A failed reconcile leaves that map unreconciled: no candidate and no miss, and the next map goes
on; so does a run that died before its batch, once its turn is given back ("Topic map"), and the
next map is compared with the reconciled one before it. The cron runs work on the newest
reconciled map's candidates: a candidate's name and path are
written once (from `new` to `named`), a check is claimed for CLAIM_MS and leaves it `named` when
Clef failed, keeping its claim's time so that the runs take turns (those never tried first, then
the oldest attempt, each by its rank: src/topiccoverage.js RANK, the uncovered threads of its
area the reconcile's batch stored on its row times its customers, fixed for the map, so every run
reads one order and the areas least covered go first), and `no` for the map after CHECK_TRIES
failures; a write is claimed only
while no other write holds a claim and the map has fewer than DRAFTS_PER_MAP written or
being written; a claim whose run died is taken over once it is stale. The write matches again
first: a file of the path in D1, or a centre of another path near it (a draft written meanwhile, not
compiled yet), is a match, and a path being removed waits. Then the centre and the row of
`topic_writes`, then the file, created only where there is none; a 409 or a failure leaves the
candidate `checked` for a later run, keeping its claim's time so that the runs take turns as they
do over the checks, and `no` for the map after WRITE_TRIES. A failure that is no 409 takes the
centre it wrote away, of a path D1 has no file of, unless another run's record of the path is open
(a run that died after its push: its file is there, not compiled yet). A run that died after its
push is finished by the next: the path is in D1, the inbox's, with its record open. A stale draft (the cron's, not changed by anyone,
no cluster for STALE_MAPS maps) is removed in four steps: the mark (`topic_centres.removing`), in
one statement that holds only while nobody follows the path itself (`FOLLOWED_TOPIC`); the file
read, a draft of the inbox's still; the follow guard and the misses checked again; the file deleted
from that blob. The mark is what makes the path unfollowable (FOLLOWABLE_TOPIC), and it is in no row
a compile writes, so a compile between the mark and the deletion does not put the path back; a 409,
a failure or a guard that no longer holds takes it away, and a mark whose run died is taken over.
A removed path's row goes a day after the deletion, once the compile took it out of `areas`, so a
compile that read the file before its deletion and stores later cannot make it followable again.
A dismissed draft is kept: the reconcile matches it by its centre, so its cluster is proposed no
more. The reconcile's batch records each cluster's match (`topic_matches`) and a check's answer is
recorded by path (`topic_checks`) in the batch that stores it: records for the Topics page, which
no step of these reads. A person's Move under or Merge into on the page (src/topicsapi.js
`moveArea`, `mergeArea`) is one conditional write (a merge into another knowledge base's topic
two: "Topic merges"), from the blobs it read, of the kind a review's move is: the cron's removal deleting the same draft, a follow's confirmation or another tab between
its read and its write makes it a 409; after its commit it moves the path's centre and check where
it went (`removing` none: a centre being removed stays the removal's), and the draft, now a
person's, is no stale draft of the cron's any more. Model: [TopicDrafts.tla](models/TopicDrafts.tla) (a reconcile, two cron runs' writes, a follow
and its confirmation, a dismissal, compiles and a removal at once, one step failing; `Broken`
configurations: the removal with the follow guard alone, its mark on the compiled row, each run
naming the cluster itself and writing beside another, the reconcile matching no dismissed file, a
draft written over whatever file is there, and a failed write taking away the centre of a path
whose other write is open); [TopicChecks.tla](models/TopicChecks.tla) (a candidate whose check, or
write, always fails ahead of another, and the rank putting the other first; `Broken`: every run
taking the first by customers again, no cap on the tries, a failed write keeping a centre of no
file, and the order by customers alone, which takes the candidate of the better covered area
first).

**Topic review.** a draft the cron wrote → due → started → taken → ended (done, unanswered or
timeout), or gone (`topic_reviews`, src/topicreviews.js; the session in the team's
knowledge-base agent, src/agent/topicreview.js, pi-durable-extras' `dreams` under the name
`opspile.topic-review`). Each done row of `topic_writes` that wrote a draft is due; the review's
row is written before the agent is asked, in one statement with the check that the write has none
(and `write_id` is unique), so two cron runs at once start one review of it. A draft that is no
draft of the inbox's by then ends at once, `gone`, and is asked nothing. Then the agent is asked
(`submitted_at`); a refusal or no answer keeps the error and leaves the row open, and every cron
run asks an unsubmitted row again, and a taken one where it stands (`unknown`, a session made but
nothing submitted, is asked again: the session is made once and the prompt submitted once, as a
dream's, DreamStart.tla). Settled, it ends with its outcome and closing sentences; open for
MAX_REVIEW_MS it ends as `timeout`; its closing sentences are kept only where they name nobody of
the topic's threads (`reviewNote`). Its session writes the inbox's drafts only: the pin refuses
any tool but those that read and kb_write, and kb_write to anything but kb-team's `areas/`, before
the call runs; kb_write refuses a review that ended or has its commit, a followed path, another
team's path and a customer's name, and claims the review's one write (`writing`, set in one
statement only while the row has no commit and no claim), taken away only where nothing landed:
a write that died after its push keeps it, and the review writes no more rather than twice; and
kbwrite's `review` checks, in the clone it commits from, at
every attempt, that every file it changes or deletes is the blob the agent read (`base`) and a
draft of the inbox's, so a confirmation that lands between the read and the write is a 409 or a
refusal, never written over (a push it lost is done again from a fresh clone, and checked again).
The commit keeps the drafts the inbox's (`generated`), is recorded on the row once
(`agent_commit`), and is no row of `topic_writes`, so it starts no review. A changed question's
answers are reset after the row ended, once D1 has compiled it, in one batch with `reset_at`, so
the backfill asks them again and no write of the review comes after; five rows a run, the runs
taking turns (by their scheduled time), so a row whose question never compiles holds up none.
Model:
[TopicReview.tla](models/TopicReview.tla) (two cron runs, the agent failing to answer or a run
dying, the session's read and two kb_write calls and a confirmation at once; `Broken`
configurations: the one-commit rule read before the write (two commits), the check
and the insert as two statements (two reviews of one write), the sweep not asking an unsubmitted
row again, the draft checked on the agent's read and written unconditionally (the confirmation
between them written over), and no draft check at all (a confirmed topic written)).

**Topic decisions.** a proposal of the Topics page → due → started → taken → done (prepared),
unanswered or timeout (failures, asked again) → applied or dismissed by a person
(`topic_decisions`, src/topicdecisions.js; the session in the team's knowledge-base agent,
src/agent/topicdecision.js, pi-durable-extras' `dreams` under the name `opspile.topic-decision`).
The proposals are the catalog's (`topic_candidates` of kind `product` and `feature`, of the newest
map that proposed any) and the balance engine's (`topic_balance`, `proposed`), each with a subject
that lasts from map to map (`tech:<id>`, the balance key), a basis (what the agent read that a
person may change: the catalog entry's description and the ids under its Product; a balance
proposal's paths and how many parts) and its threads; a row is a proposal's while the kind,
subject and basis are the same and, for the catalog's, the threads at MATCH, so a proposal that
changed has no prepared change and is due again. Due: a team whose agent is asked, no open row of
its subject, none of its own done or decided, and its last failure RETRY_MS ago. Every cron run
sweeps first (an unsubmitted row asked again, a settled session without an answer ended
`unanswered`, a row open MAX_DECISION_MS ended `timeout`), then starts DECISIONS_PER_RUN at most:
the row inserted in one statement with the check that its subject has no open row and no row newer
than the one the run read (and a unique index of the open rows by subject), so two runs at once ask
once and neither asks again what the other just did. The agent's answer is prepare_decision's one
statement: the summary and change stored and the row ended only while it is open, so a late answer
after a timeout is refused, and a failure is never stored as a change. The session writes no
knowledge base: its pin refuses every tool but those that read and its own two. A person applies or
dismisses it on the page (`POST /api/topics/decisions`): refused unless the change they saw (`at`)
is still the proposal's prepared one, then under a claim (`deciding`) taken in one statement only
while nobody decided or holds it and no newer map proposes the catalog's changes; an apply is one
write of the catalog's knowledge base, create-only and from the blobs it read, the claim let go
where nothing landed. Model: [TopicDecision.tla](models/TopicDecision.tla) (two cron runs, the
agent failing or slow, a timeout and a late answer, the proposal changing or dropped by the next
map, two people deciding; `Broken` configurations: the check and the insert as two statements
(two prepared changes of one proposal), the answer written over a timeout (two), a failure taken
for an answer (never asked again), a decision without the freshness checks (a change of a
proposal gone by applied), and no claim (decided twice)).

**Topic splits.** a path too big → split → its parts candidates, waiting (a split of it open),
later (other paths' first), no (dismissed) or once → written as drafts under it, as any candidate
(src/topicsplit.js, then "Topic drafts"). After the reconcile, in a queue job of its own ("Topic
rebuild"), one batch per map writes each split's row (`topic_splits`), the centre of each part
that matched a file, and a row of `topic_candidates` for each other part, its state decided in
the batch: a split is open while a part of another map's may still be written (`new` to `writing`: a run that read that map as the
newest writes it after the next map is built), while a write of a part is recorded
(`topic_writes.split`) in the last day (under way, or a run that died after its push, which the
cron compiles long before), or while a part is a draft; it is dismissed once a person dismissed a
recorded part and confirmed none. Decided from the read before the batch instead, two maps built
at once would both split the path. A split run again changes nothing (`INSERT OR IGNORE` by map
and cluster). Which paths' parts are candidates and which wait (`later`, SPLIT_PARTS) is an order
read before the batch, as before (the areas the map's reconcile counted the most uncovered threads
of first, its report's, then the most threads), and each part's rank is stored with its row, as
a candidate's is. The parts are then named, checked and written by the writer of "Topic drafts" (a
part a check failed on stays `named`, and so keeps the split open, until CHECK_TRIES failures or a
no end it), one write at a time, created only where there is no file: a 409 or a failure deletes the write's own
record, and a record a dead run left stays, so the split stays open. Timing: a claim and its
record are statements a run sends back to back, and no map's reconcile, which deletes the
candidates of the maps before the previous one, lands between them. Model:
[TopicSplit.tla](models/TopicSplit.tla) (two or three maps' splits of a topic, two of them built
at once, two cron runs' writes, a person confirming or dismissing, compiles, one write failing or
one run dying; `Broken` configurations: a written part not keeping the split open, another map's
unwritten part not keeping it open, open decided from the read before the batch, a dismissed split
split again, and a concurrent reconcile deleting a claimed part before its record).

**Topic balance.** none → once (the first map to propose it), waiting (a split or a merge of its
paths open), no (dismissed, or a path changed since the read: for that map only) or proposed →
stale (a newer map balanced) → gone two maps later (src/topicbalance.js `balanceMap`, `topic_balance`). After the split's batch,
in the same job ("Topic rebuild"), the balance of the map reads the map before's proposals and
writes one batch: the rows of the maps before the previous one deleted, the map recorded as
balanced (`topic_balance_runs`, whether it proposes anything or not), the older maps' `proposed`
rows made `stale`, and a row per proposal (`INSERT OR IGNORE` by map and key, so a job delivered
again changes nothing), its state decided in the batch (BALANCE_STATE): `stale` when a newer map
balanced already (its job ran first), `no` when its key is in `topic_balance_dismissed` or a person
dismissed a split of its path (DISMISSED_SPLIT), `waiting` while a split of one of its paths is
open (OPEN_SPLIT, of any map), a draft is under a path it would split, or a merge of one is not
done (`topic_merges`), `once` when the map before did not make it (its key, and a split's every
part at MATCH), else `proposed`, which the prepared decisions' cron picks up (the newest map's). Without the
`stale` marking, a newer map that balanced cleanly and proposed nothing would leave the older
map's rows the newest of the table, and the cron would keep picking them.
Decided from the read before the batch instead, a dismissal or a split landing between them
would be proposed anyway. A dismissal (POST /api/topics/balance/dismiss) is one batch: its key
kept for good and its rows `no`; keeping the key alone would leave a row proposed before it
proposed. A balance that fails writes nothing and is logged; the next map's proposals are then
`once` again (a failure is never a no). The cron writes no file of a proposal. Model:
[TopicBalance.tla](models/TopicBalance.tla) (three maps' balances of one proposal, at once or in
any order, a map that proposes nothing, a job delivered again, a dismissal, a split of its paths
opening and closing; `Broken` configurations: dismissed and open each decided from the read, a
dismissal that leaves the rows, a proposal proposed on first sight, and an older map's proposed
rows left standing after a newer map balanced).

**Topic merges.** none → open → deleted → done, or open or deleted and left half done → done
when the merge is asked again (`topic_merges`, src/topicsapi.js `mergeAcross`). A merge of a topic
into one beside it in another team's knowledge base is two writes, each from the blob it read:
the row first (with what the second write needs of the merged file, whose file is gone after the
first; an upsert that does not touch a row another request's deletion is recorded on), then the
merged file deleted from its knowledge base, then `deleted_at`, then the target written with the
merged path in its `moved_from` (skipped where it lists it already), then one batch that, while
no team's `areas` has the old path and the row is open, moves what is left under it (follows,
`thread_areas`) to the target, lets its centre and check go and sets `done_at`. The order is what
the compile needs: the deletion's compile takes the old path out of `areas`, and the target's
compile's guarded rewrite ("Catalog compile") then moves the follows and Clef's answers, the last
batch moving nothing. In the other order the target's compile finds the old path a topic still
and only maps the move, and the deletion's compile, a team with no move of it, rewrites nothing,
as the merge done by hand once found. The last batch is for a compile of an older commit of the
merged topic's knowledge base that puts the old path back while the target's compile runs, which
then only maps the move too. From `deleted_at` no follow of the old path is taken (src/follows.js
FOLLOWABLE_TOPIC), while the row is open and for a day once it is done, so an older commit's
compile that puts the path back after the merge takes none it would leave behind. A failure
between the writes leaves the old path's threads and follows on their rows, the old path no
topic once the deletion compiled, and the row open: the Topics page lists it ("Half merged"), and
the merge asked again goes on from the row, its file gone (a 202 while the deletion's compile is
behind and the path still in `areas`: the cron compiles it, and the merge asked again then
finishes). Only a read that finds no file of the merged topic goes on from the row: one that
fails is a 503, nothing written and the row as it was. A first write that failed leaves the file
and an open row that blocks nothing; asked again, the merge starts over. Model: [TopicMerge.tla](models/TopicMerge.tla) (the two writes and
their compiles, an older commit's compile of the merged topic's knowledge base, the cron, a
failing compile, a write of the target by someone else, a follow, the request dying and asked
again; `Broken` configurations: the target written first with the compile alone to move them,
the follows left on the old path; the compile alone in the right order with an older commit's
compile between; and a follow of the old path taken after the merge).
A topic moved to another team's knowledge base at the same path (Move to <team> on the Topics
page, where Clef would put it there: "Topic teams"; src/topicsapi.js `transferArea`) is a merge
of the path into itself, on the same row (`into_path` the path, `content` the whole file, which
the second write creates): the row, the file deleted from the blob read (a change since is a 409,
and nothing moves), `deleted_at`, the file created in the other knowledge base only where it has
none (skipped where it has this file already: a request before it died after its create), and
`done_at`. Where the other has another file of the path by then (someone's create between the
delete and this one), the file is written back where it was, created only where there is none,
and the row is done: two files of the path, theirs and this one, which the 409 says, to merge or
delete one. The request does not decide between two files people wrote: left half moved, this
one would be in no knowledge base, and written over theirs, their change would be lost. Deleting first keeps one file of
the path at a time; created first, a deletion refused by a change in between would leave two,
each team's channels asking its own. The path is the same, so nothing is rewritten and there is
no last batch to move what is left: the follows and answers of the path stay on it. No follow of
it is taken while the row is open and its file deleted (the path is no team's topic in between),
and from `done_at` on it is followed as any topic. A request that failed or died between the
writes leaves the row open; the Topics page lists it ("Half moved"), and Move to <team> asked
again goes on from the row. Model: TopicMerge.tla with `Transfer` (one knowledge base has the
file at a time, `OneFile`; done and settled, the path is the other's topic in D1 with its follows,
`Landed`); `TopicMergeBrokenTransfer`, the file created before it is deleted, has both at once.

**Topic teams.** unasked → decided, or tried (no answer) → decided by a later run; decided →
asked again once its question changes or TEAM_DAYS after (`topic_teams`, src/topicteams.js). One
row per path, of the question it was decided on. A call of Clef that failed, or a knowledge base
whose `systemprompt.md` could not be read, keeps only `tried_at` and the error (and the decision
the row had, of its question), so the next run asks again; the cron's runs take those never tried
first, then the one tried longest ago, TEAMS_PER_RUN a run. The cron's draft writer reads the
decision of the candidate's path and question, else decides it first (`teamFor`), and writes to
that team's knowledge base; no answer is a failed write before anything is written (a try more,
the claim's time kept, `no` for its map at WRITE_TRIES: TopicChecks.tla), never a draft in the
majority's knowledge base. A write a run left half way is finished by the next in the same
knowledge base: the decision of the same question is kept, not asked again. The Topics page
shows a decision only of the question a path has now; nothing moves by itself.

**Technology conflicts.** open → kept → open again (src/techconflicts.js). Computed from
`tech_stack` on every read, so settling one by changing the definitions closes it with no state of
its own. Kept is the only stored state: a row in `tech_conflict_keeps` with the fingerprint of the
definitions it was kept with; once one of them changes, the fingerprint no longer matches and it is
open again. A merge deletes the files of the technology that goes before the other lists it in
`moved_from`, so the compile sees a new move (src/catalog.js) and rewrites D1.

**Knowledge search rows.** unread → read → behind → read again, per knowledge base
(`knowledge_bases.search_commit`, `kb_concepts`, src/kbindex.js); per concept, unembedded →
embedded (`kb_concepts.embedded`). The watermark is the commit the rows were last read from in
full, `''` for a knowledge base that had no commit then (a new one starts there: nothing to read),
and NULL for unread, which the cron takes, 30 a run. A full read writes the rows of the changed
blobs, deletes those of files that are gone and records the watermark in the same batches, the
watermark last, so a read cut short leaves it NULL; a blob that cannot be read fails the read. A
write updates the rows of the files it changed after its push and leaves the watermark be; if
that fails it sets the watermark NULL, so the cron reads the whole tree again. A row whose blob
changes loses `embedded`; the cron embeds the rows without it, 100 a run, and marks a row only
`WHERE hash` is still the blob it embedded, so a write in between is embedded again. A deleted
concept's vector is deleted too, and one left behind is harmless: the search keeps only what
`kb_concepts` has.

**Lazy fill-ins.** NULL means "not done yet" (`threads.last_text`, `messages.author_kind`,
`knowledge_bases.entries`). Each has a batch on the cron. NULL must not also mean "nothing there", or
the same rows stay at the head of the batch.

**Teams subscription.** none → active → expired or replaced, then caught up (`src/subscription.js`).
No stored state at all: Graph's list is the record, and `ensureSubscription` reconciles against it,
which makes it safe to run from the cron and the lifecycle endpoint at once.

**Discord poller.** off → first poll → incremental, with a recheck every fifth poll
(`src/poller.js`). The alarm is set before the poll, so a poll that fails cannot stop it. Each guild
fails on its own.

**Slack auto-join.** unjoined → refused, tried again after a week → joined (`slack_joins`,
`src/autojoin.js`). Transient errors are not recorded, and a join removes the row. A public channel
the app is in (joined so or invited) whose history was never imported (no `history_imports` row) is
then looked up, which writes its `channels` row, and its import claimed and sent (`importJoined`,
`startImport`), at most 30 a run: the row of the run's `run` is inserted only where there is none,
so two runs at once or one before the queue delivered the last one's job start one import, and the
job's first page goes on from that row (src/history.js `begin` replaces only an older one). A send
that throws takes its claim back only while nothing happened to it yet, since a send can throw after
the job went out: while nothing but the claim wrote the row (`updated_at = run`; `begin` writes it
again as the first page begins, so a page under way keeps it) and no page moved it (not even part
of the first, `skip`); a claim taken back before its job began is written again by it. A run that
dies between the two leaves an open row for `scripts/import.mjs --resume`. A channel Slack would
not describe gets an ended row (`lookup failed`), deleted a week later so that it is tried again.
docs/models/JoinImport.tla.

**Channel member list.** unknown → complete, stale or failed (`members_at`, `members_error`). What
reads it says nothing when it cannot be sure: a failed listing is not an empty channel. Stale after
a week; for a mention suggestion that matches nobody (`src/post.js` `mentionable`), after 30
seconds, so someone just added is found. Whoever moves `members_at` lists it: one listing at a
time for mentions (`learnMembers`); the cron's and an agent's do not claim, so two may run at once,
and the last one written stands. `members_from` (migration 0129) is when the listing the rows hold
began: neither a failed listing nor a claim moves it. On Teams, the team's notices of who was added
or left (`member_notices`, the latest of each user in each team; `src/membernotices.js`) change the
rows of its listed standard channels as they come in (`channels.membership`: a private or shared
channel's members are its own, so a notice in one is not taken, and none is laid over its listing;
a notice looks its channel up again, so that its kind is known), and a listing lays those posted no earlier than five
minutes before it began over what Graph lists, which may not show them yet. An older notice changes
nothing: the listing is newer, and shows changes that came with no notice too. Whatever order the
notices come in, again or late, the latest stands. A change without one shows from the first listing
begun five minutes after it (Graph assumed to list a change within that). A team none of whose
standard channels was ever listed (`members_from` of none) has no rows for a notice to change, and
nothing else lists it soon (the cron lists only the admin team's channels; a mention or an agent,
perhaps never): a notice that someone was added, posted within the last day, sends a `{ members }`
job (`takeMemberNotice`, `listNoticedTeam`), which lists the notice's channel if the team is still
not listed, and lays the notice, stored before, over what Graph lists. It reads `members_from`, not
`members_at`, so a failed listing or a claim does not count as one; a job delivered again, or one
of several notices at once, finds the team listed, and two at once both list it. Graph's throttling
or a moment's failure throws, so the queue asks again; a refusal does not, and the team's next
notice asks again.
docs/models/ChannelMembers.tla.

**Channel archive.** live → archived → restored, i.e. live (`channels.archived_at`, `src/lookup.js`
`getChannel`). Only a lookup writes it, from what the platform says now (Slack `is_archived`, Teams
`isArchived` of the channel or its team; a Slack channel the app can no longer read at all,
`channel_not_found` or `team_access_not_granted`, as a disconnected Slack Connect channel is, counts
as archived, except in a message's lookup, since a channel that sends messages is there), so a
replay cannot set it back; `archived_at` is when a lookup first saw it, not when it happened. What asks: a notice of an archive or a restore (Slack's
`channel_archive` and `channel_unarchive` messages, Teams' team notices) looks the channel up at
once; a message from after `archived_at` does too, since an archived channel gets none; and
`sweepChannels` (`src/channelsweep.js`) looks up every channel not looked up for a week, 25 a cron
run, writing `checked_at` after each try, answered or not, so one the platform no longer shows
does not stay at the head (a sweep's lookup that finds it again restores it). A Teams team seen archived archives all its channels' rows; one seen
restored does not restore them (a channel can be archived on its own), their own lookups do. The
admin pages and Clef leave archived channels out.

**Channel label.** unlabeled → labeled → stale (`channel_labels`, `src/suggest.js`). Due when the
channel has activity, the ops teams change, or the label is a week old.

**Team wizard group.** suggested → dismissed → suggested again → gone (`team_prefix_dismissals`,
`src/teamwizard.js`). A group is computed on every read from the admin team's channels, so it has no
state of its own: it is gone once a rule files its channels elsewhere, or they are renamed or
archived. Dismissed is the only stored state, a row with the group's channel count then; a group
with more channels than that is suggested again (the row stays, and a later dismissal writes the new
count). Making the group a team deletes the row, so a prefix that comes back later starts afresh.

**Suggested member.** suggested → added, dismissed or gone → suggested again
(`member_suggestion_dismissals`, migration 0095, `src/membersuggest.js`). A suggestion is computed on
every read from the team's threads, channels and topics, so it has no state of its own: it is gone
once the person is on the team or stops working its threads. Dismissed is the only stored state, a
row per team and mail address, written by Dismiss on the team's page (`why` `dismissed`) and by
taking someone off the team (`why` `removed`), so neither comes straight back. Suggest again deletes
the row, and so does adding the person to the team; deleting the team deletes its rows. The admin
team gets no suggestions, nor rows.

**GitHub mirror.** absent → importing → ready → refreshing → ready, or given up after an hour
(`repo_mirrors`, `src/agent/repos.js`). Reads stay on the old mirror until the new one is readable. A
repository taken off `agent_repos` keeps its mirror.

**COGS day.** missing → rolled up → rolled up again while it is today or yesterday
(`cogs_usage`, `src/cogs/rollup.js`). Each source of a day is replaced whole, but only for the
services whose queries answered: a failed query keeps what it counted before, and is not "nothing
used". A day counts as rolled up for the backfill once a source has any row for it, so each source
writes a marker row (`volume/days`, `analytics_engine/queries`) even on a quiet day. Storage is
measured once a day, the first run of the day (`workers/subscription` is the marker); the Access
seats separately, by the first run of the day that read them (any `zero_trust` row is the marker),
so a failed read is tried again on the next run.

**COGS hours.** missing → rolled up → rolled up again while its day is today or yesterday → deleted
after eight days (`cogs_hours`, `src/cogs/rollup.js`). The flow of `meter` and `account` by the
hour, replaced per day and source as the days are; a day counts as rolled up for the backfill (the
last seven) once it has an `account` row (`analytics_engine/queries`, at hour 0, is the marker).

**Agent token meter.** never metered → metered up to the ledger (`cogs:usage` in the agent's
storage, `modelUsage` in `src/cogs/meter.js`). The first reading only sets the start: what the ledger
held before is not counted on one day. Readings are one at a time, so a round is counted once; a
ledger that went back (a new session) counts from nothing.

## The customer portal

The portal is a Worker of its own with its own database (`portal/migrations`, `src/portal/`); the
inbox keeps what it heard of it. Each side's state is its own, and the events between them are the
only thing both see.

**Lobby.** `draft` → `requested` → `open`, or → `declined` → `requested` again (`lobbies.status`
in the portal, `src/portal/store.js`). The first of a mail domain to sign in founds it (the insert
decides who: `ON CONFLICT DO NOTHING`); asking is conditional on `draft` or `declined`, declining on
`requested`, so each happens once. Opening a channel makes it `open` from any state, and it stays
open: more channels change nothing. Nothing is told of a `draft`.

**Lobby member.** absent → invited → joined (`members.joined_at`). Only a member invites, only an
address of the lobby's domain; an invitation nobody used can be taken back, a member who signed in
stays. Someone of the domain who is neither is told whom to ask, and reads nothing.

**Portal request.** absent → `open` → `opened`, or → `declined` → `open` again
(`portal_requests.status` in the inbox, `src/portalrequests.js`). The row follows the lobby: every
`lobby` event is a snapshot with its number in the portal's outbox (`seq`), and the row takes one
only when it is newer (`WHERE excluded.seq > portal_requests.seq`), so a replay of pile 1, or two
events out of order, end where the latest says. The inbox's own decisions are written before the
portal is asked: a decline is conditional on `open` (whoever comes second gets 409), and is taken
back when the portal did not take it (`reopenDeclined`), unless the portal says the lobby is not
waiting any more. Opening is not claimed: the portal makes a channel per call, so a second call
makes a second channel, which the request allows on purpose (a lobby may get more than one), and
the page does not send it again by itself. If filing the new channel fails after the portal made
it, the answer says so and names it: it is in the inbox under the admin team (the rule of last
resort), to be assigned on a team's page.

**Integration access request.** pending → approved | declined → (30 days) pending
(`integration_requests.status` in the portal, `src/portal/integration-requests.js`; the inbox keeps
nothing of it, `src/integrationrequests.js`). A verified caller of a user-token host with no member
row in its tenant's channel is recorded on a `not_enrolled` send (`threads:create`; a read,
`/changes` or a reply records nothing and is only told the row's state, `accessState`), one row
per host, tenant and subject (`UNIQUE`), refreshed at most every 15 minutes (every minute on a
host that approves every organization), and only within the bounds (1,000 pending per host,
100 per tenant, 120 new per host and hour, all in the `INSERT … WHERE NOT EXISTS` itself). A
member row of any state, or an approved row, stops capture: those are an operator's. Approving is
claimed by the row's status in the same batch that inserts the actor and the member and enables
a mapping the flow reserved, each conditional on the claim, so a decision made meanwhile inserts
nothing. A new tenant's mapping is reserved first (`integration_customers.approved_by`, disabled),
then routed in the inbox, then enrolled and enabled (`enabled_at`, set by trigger on the first
enable): a routing failure leaves it reserved, and approving again finishes it; a mapping enabled
once and disabled since, or made by hand and never enabled, is never re-enabled from here. A
decline is conditional on `pending`, and a later send after 30 days makes the row pending again,
with the decision cleared. Decided rows and pending rows not seen for 180 days are pruned by the
cron, a thousand at a time.

**An integration channel's customer name.** none → recorded ⇄ named (`integration_customers`:
`org_name`, the provider's name of the channel's own tenant, written only while it is null, at a
request's reservation or approval or on an admitted member's call of that tenant, and seeded by
portal migration 0010 from the requests; `audience_name`, the admin team's, with who and when,
which wins while set and goes back to `org_name` when cleared). `GET /threads` sends it as
`audienceName` for a shared channel only, never the channel's name or an org ID.

**Auto-approval of an integration channel.** off ⇄ on (`integration_customers.auto_approve`,
who and when in `auto_by`, `auto_at`; what else lands there in `integration_catches`, primary key
`(host, kind, value)`, so an org ID or domain is one channel's per host, and triggers refuse a
catch of a mapped tenant and a mapping of a caught one). On, a verified caller with no member row
on the host whose tenant, extra org ID or, failing both, exact verified mail domain lands in the
enabled channel is enrolled in one batch: the actor only if the channel is still enabled and on
and fewer than 30 were auto-approved in the last hour, the member only if that actor exists, and
their request approved only if that member exists. Anything that stops it (off, disabled, cap, a
uniqueness conflict) leaves the caller unadmitted, and a send of theirs a pending request. Off
stops new ones; members stay. A
provider host's subject is one member per host (trigger `integration_member_host`), resolved by
subject; a domain-caught member (`via` `domain:…`) is bound to its verified address.

**Auto-approval of every organization of a host.** off ⇄ on (`integration_hosts.auto_approve`,
who and when in `auto_by`, `auto_at`, portal migration 0012; a trigger refuses it on for a host
without an identity provider). On, a new or retold access request (`captureAccess` tells the inbox
again on the person's sends, every minute at most, while the host is on; reads tell it nothing,
so an organization that never sends gets no channel) is approved by the
inbox itself (src/admin.js `autoApproveIntegration`, from `accessRequested`), as `auto_by`: the
organization's channel is reserved only WHERE the host is still on and fewer than 10 were reserved
so in the last hour (`integration_customers.auto_reserved`), auto-approving from then on; it is
filed under the team the host is delegated to (else the team of its product) and a customer, a rule each: one the inbox knows only
by the verified mail domain, else a new slug (`-2`, `-3` when one is taken, the channel's name with
it); and only then the person is enrolled and the channel enabled, in one batch claimed by the
request's `pending` AND the host on.
The send that asked waits for the run up to five seconds (src/portal/integration-auth.js `ask`,
`SEND_WAIT_MS`), then finds the person again and goes on only as an admitted member of an enabled
channel; anything else, the wait running out too, answers the pending request, and their next
send retells it.
A run that stops half way leaves the reservation, which the next run (or the admin team) resumes
and finishes; turned off meanwhile, nobody is enrolled and the request waits for the admin team. An
organization with an enabled channel, or a host with no team of its own or of its product, is left to the channel's own
auto-approval and to the admin team. Model: [HostAutoApprove](models/HostAutoApprove.tla) (a read
that announces, `HostAutoApproveBrokenRead`, and a send that goes on without finding the person
again, `HostAutoApproveBrokenRefind`, fail it).

**Competing channel names.** The inbox rules out occupied fresh customer slugs in one read,
then sends the eligible channel names to the portal in order. A single `INSERT … SELECT` chooses
and reserves the first key still free on this host, subject to the same host and hourly checks.
Filing uses the customer paired with the returned name, not the first one proposed. No name left:
the request stays pending. A retry resumes its own reservation. Model:
[PortalNames](models/PortalNames.tla) (two new tenants on one host; filing under the first
proposal instead of the winner breaks `Paired`).

**An integration host's own settings.** (portal migration 0013, src/portal/integration-admin.js
`setHost`, the inbox's Portal page). `default_audience`: shared ⇄ individual, the audience a new
organization's channel is reserved with when the approval says none (`reserveAccess`), which the
host's own auto-approval never does; a mapping reserved before keeps its own. `suspended`: no ⇄ yes,
read by every call (`authorize`, after the host is found and before anything is recorded): a
suspended host's calls are `403 not_enrolled`, as with no scopes, and capture no request, while its
scopes, channels and members stay. An approval or the host's own auto-approval that ran meanwhile
may still enroll someone; their calls are refused until it is resumed. `team`: none ⇄ a team's
slug (portal migration 0014), the inbox team the app is delegated to, set by the admin team only:
its managers take the app's routes of the Portal page (src/portaladmin.js `portalScope`, read
anew from the host on every request, so taking it back holds at their next one), and its new
organizations' channels are filed under it. The inbox moves it with a team merged and clears it
with a team deleted (`moveApps`, after the merge or the deletion, best effort: a slug left names a
team nobody manages). Who and when in `settings_by`, `settings_at`, one plain write each.

**An integration channel suspended.** enabled → suspended → enabled (`integration_customers.enabled`
with `state_by`, `state_at`, portal migration 0013, `setChannelState`). Only a channel enabled once
(`enabled_at`) is resumed, conditionally in the write (`WHERE … enabled_at IS NOT NULL`): one reserved
and never enabled is finished by approving its request, which files it in the inbox first. A
suspended channel admits none of its members, and captures none of their calls (a member row stops
capture); a newcomer of its organization who sends is captured, and waits (an approval refuses a
suspended mapping) until it is resumed.

**An integration member revoked.** active → revoked → active (`integration_members.active`, with
`active_by`, `active_at`, `setMember`). Revoked, their calls are refused and not captured (a member
row of any state stops capture); restoring them admits their next call.

**The integration's record.** absent → kept (400 days) → pruned (`integration_log`, portal migration
0013). Never written by the code: triggers on the hosts, channels, audiences, catches, members and
requests insert a row in the transaction of the change itself, so the record cannot say what did not
happen, nor miss what did, whoever changed it (an operator's SQL too). Who is the row's own stamp
when the same update set it (`auto_by` with `auto_at`, `settings_by` with `settings_at`, …), or
`integration_log_by`, which a batch of the inbox's sets first and clears last where its change has
no such column (a catch taken off a channel, `setAuto`): one row, written and cleared in one
transaction, so no other change reads it. Pruned by the cron, 5,000 at a time.

**Channel audience.** shared ⇄ individual (`channel_audiences` in the portal, portal migration
0008, `src/portal/store.js`). No row is shared, as every channel was before, so the migration
changes no channel; a row says who set it and when (`set_by`, `set_at`), and setting writes it
again whatever it was. It is keyed by the channel's id, which an integration mapping reserves
before its channel exists, so an approval that makes a new organization's channel individual
writes the row in the batch that reserves the mapping, before it is enabled: its first thread is
already its author's alone. Setting it tells the inbox with a `channel` event when the channel
exists, and every event of an individual channel says so (`channel.audience`); one that does not
is of a shared channel. Switching moves no thread and rewrites nothing: who is in a thread decides.

**What the inbox heard of a channel's audience.** none (shared) → individual ⇄ shared
(`channel_audiences` in the inbox, migration 0115, src/individual.js `recordAudience`). Written
from the portal's events by their outbox number (`seq`): a `channel` event says it either way, a
message's only that it is individual; an older number changes nothing, and a shared one is written
only over a row there is, so the channels nobody set have none. The admin team's change writes it
at once too, with the number of the event the portal answered. The thread agents read it every
turn (their target, src/agent/agent.js), so a switch changes the next turn's knowledge base and
what it may read; what an agent filed before stays where it was.

The agent's "their threads" are those one of the end user's accounts wrote in: narrower than the
portal's `thread_members`, which also has the threads Adobe added them to and the inbox never hears
of, so a thread they were added to joins their agent's reach once they write in it.

**An end user's knowledge base.** absent → made (`knowledge_bases`, kind `person`): by the first
turn of a thread of an individual channel with a customer author, keyed by who they are
(`personSlug`). An end user whose address their provider verifies only later starts a second one
(the key moves from the account to the address); nothing merges the two yet. Its owner for the
COGS rollup (`owner_org`, `owner_team`) is the channel's customer and team it was last worked from,
written by the agent's turn when it changed. Its key is the address, so an address given to someone
new after its owner left keys their knowledge base to the former owner's: the reads are kept apart
(accounts are joined by an embedded account's merge key only while it was verified in the last 30
days, `identities.merge_at`, as the portal joins them), the knowledge base is not; there is no
identity more stable than the address to key it by.

**Thread member.** absent → in (`thread_members` in the portal). A customer is in a thread from
their first message in it (a trigger on `messages`, `INSERT OR IGNORE`), and the migration put
everyone who wrote before in theirs, so a channel switched to individual later keeps each person
their threads and those they took part in; Adobe adds one with `addToThread` (`added_by`), which
writes a viewer-only `added` change for an integration member. Nothing takes a member out: a
person revoked from the channel reads nothing anyway. In an individual channel every customer read
asks it (`theirs`): the lists, a thread, its status, typing, files, reactions, replies, whom one
mentions, the badge, the unread counts and the feed with its watermark; in a shared one nothing
does. Staff and the app are never rows, and read everything.

**Embedded account's merge key.** none → an address → another address (`users.verified_email` in
the portal, portal migration 0009; `identities.merge_email` in the inbox, migration 0114). Written
on an admitted call whose provider (or signed assertion) verified the address, when it differs
from the one kept; a call without one keeps it, so a profile that stops saying it is not split
off. The inbox takes it from the account's next message, and a reference that names none keeps
the row's. The portal keeps when it was last presented (`verified_at`, written again at most
daily), and joins two profiles in an individual channel only while both presented it in the last
30 days. It is read for "is this one person" only (an individual channel's `people`, the
inbox's `sameAccounts`), never for admission, a person of D1 or staff.

**Managed channel and member.** Reserved → enabled ⇄ suspended (`integration_customers`).
Reserve the channel ID, pre-file it by that ID in the inbox, then enable the tenant. The first
create materializes its lobby and channel with the root and its events; racing creates reuse
it. A member maps one subject to one customer actor of that channel; revoke by disabling the
member, not by recycling its actor. Every operation checks both mappings, including a retry.
The single-use assertion nonce lasts through expiry; a host passing user tokens gets a fresh
nonce per admitted operation, for the same rate limits. A write's receipt lasts with the history.
A host has one mode (`integration_hosts.identity` or assertion keys, never both), and a user
token's verification and profile are cached at most five minutes and one minute.
A receipt, its message and the inbox outbox event commit or roll back together.

**Empty reservation → verified-domain channel.** The admin team's access request offers the
move after checking both inbox routes and the portal's `eligible` predicate. The portal repeats
that predicate in the first statement of `consolidationBatch` (src/portal/consolidate.js): the
receipt in `integration_log` pins the source, destination and request, with a fresh claim token.
Only that claim may approve the pending request or move its sole active member, bind the address,
issue a fresh cursor and remove the unused reservation, all in one transaction. A first post
that materialized the source channel prevents the claim; if the move won, migration 0004's
`integration_channel` rejects a late insert for the removed mapping and rolls the message back.
The inbox deletes only its unused channel stub, audience and exact manual rules in a separate
batch. A lost answer or a concurrent approval writing the stub late can leave cleanup to repeat:
the portal checks the receipt and the missing source, without enrolling anyone again. Model:
[PortalConsolidation](models/PortalConsolidation.tla), one competing decision and first post;
without the claim check a changed rule is ignored, without the post guard a late send can
recreate the removed channel. Concurrent edits of inbox configuration are outside the model.

**Managed viewer.** Snapshot → following changes → relist on expiry. Public mutations write
`integration_changes` in the same transaction; an inbox resend writes no change. Only advancing
a viewer's read position emits a viewer-only change. Pruning the week-old rows advances the
channel's floor: a cursor below it cannot silently skip changes. A stale collection page must
restart, never continue a different snapshot. See [the host contract](PORTAL-INTEGRATION.md).

**Portal message.** absent → posted → edited (any number of times) → deleted (`messages.rev`,
`edited_at`, `deleted_at` in the portal). `rev` counts the changes and is the version of the
message's file in pile 2 (`normalizePortal`), so a file only moves to a later change whatever
order the events arrive in, also for two changes in one millisecond; a deletion is the last one.
Telling of a thread again (`resend`, for a backfill) sends each message as it is, with the `rev`
it has: nothing moves.

**Portal file.** uploaded → attached → deleted with its message; or uploaded → deleted after a day
(`files.message`, `src/portal/files.js`). A file is uploaded before the message that carries it, by
whoever writes it, and is nobody's until then: only its uploader's message takes it, in the batch
that writes the message, and only once (`WHERE message IS NULL`). One that no message took (the
composer was left, the file removed from it) is an orphan the cron deletes after a day, the row
conditional on it still being one. A deleted message loses its files after its tombstone is
written, so a failure between the two leaves files no thread shows, not a message without the
files it says it has.

**Picture and logo.** none → uploaded → replaced or removed (`users.avatar_key`,
`lobbies.logo_key`). Each upload is a new object under a new key, which the row then names, and
the one before is deleted: an address with the old version (`?v=`) answers with the new picture,
which is what a cached page wants. The inbox learns of a picture with its owner's next message
(`author.picture`), of a logo with the lobby's next event; a picture taken away is their Gravatar
again from their next message on.

**Portal event.** written → delivered → deleted after a week (`events.delivered_at`,
`src/portal/events.js`). An event is written in the same batch as the change it tells of, so
there is no change without its event; a lobby's is written after the change, and is a snapshot,
so a lost one is made up for by the next. Delivery is at least once: two deliveries at once may
send the same events, and one that failed is sent again by the cron (`attempts`, `error`); the
inbox keys each by its `seq`, so both are one object in pile 1. An unbound portal delivers
nothing and keeps everything.

**Writing in a portal thread.** absent → writing → absent (`typing.at` in the portal,
`src/portal/store.js`). The inbox says that someone types a reply every four seconds while they
do (`POST /api/typing`), and each word writes the row's `at` again; a row counts for eight seconds
after it (`TYPING_MS`), so someone who stops is gone without anything saying so, and a lost word
is made up for by the next. Their message deletes the row in the batch that writes it; rows ten
times older than that are deleted with the next one written. Nothing of it is an event: the
inbox's pile 1 never hears who typed.

**Adobe's side of a thread.** asked → kept for ten seconds → asked again (`statuses` in
`src/portal/api.js`, per isolate). What the inbox says of a thread (how many listen, the typical
wait, whether the agent works, whether a draft waits) is the present, read from the inbox's own
tables when asked and stored nowhere; an inbox that does not answer leaves the page without
it, and with what the portal knows itself (who writes, the thread's `stamp`). The **wait model**
behind the estimate is absent → fitted → stale → fitted again, per isolate of the inbox
(`src/portalstatus.js`): fit from the last 180 days by the first status asked, one read however
many ask at once; an hour old it is stale, still answered with, and fitted again behind that
answer. A fit that fails leaves the one there is. No wait at all is no estimate.

**Portal technologies.** the built-in list → the inbox's, an hour old at most (`tech`, `meta.tech_at`
in the portal, `src/portal/tech.js`). An empty or failed answer leaves the list as it is: "the
inbox said nothing" is not "there are none". A lobby's picks are checked against the list when
they are saved, not after, so one the inbox no longer offers stays picked, and shows in the
request by its id.

## In the page

**Socket.** connecting → open → reconnecting → banner (`listen`, `ui/inbox.js`). A socket that comes
back has missed what its room said, so the inbox and the open thread reload. Open → asked → open,
or replaced (`probeSockets`, `ws.probe`): when the inbox is back on screen, or the network or a
frozen tab is, each open socket sends `ping`, which the room's runtime answers with `pong`
(`src/room.js`, without waking it). One that has not answered after `PROBE_MS` is gone without the
browser knowing (a computer that slept): it is dropped and connected again, which reloads as any
socket that comes back. Reads go over HTTP while a socket is asked.

**Background catch-up.** live ↔ collecting changes (`changed`, `reload`). A hidden tab notes what
changed and reloads when it is shown. Back after `AWAY_MS` (tab hidden or window not focused), or
from a frozen tab (`resume`), it reloads whether or not anything was noted (`GAP`), since what the
rooms said meanwhile may never have arrived.

**Talk.** idle → asking (the microphone, the audio context, the client secret) → live → over
(`TalkSession` in `ui/talk.js`; [docs/models/TalkSession.tla](models/TalkSession.tla)). Start makes a
session, Stop ends it at any time, while the browser asks for the microphone too. A session lets
go of what it holds when it is stopped, and checks after each step that acquired something whether
it was stopped meanwhile: then it lets go of that too and goes no further, so no microphone stays on
and no audio context stays open (#1060). A step that fails (the microphone refused, the network, the
socket closing) stops the session it is of, and the panel says so only while that session is the one
on screen: a refusal that comes after Stop, or after another Start, is no one's news, and never
stops the newer session. No transcript or state is kept; a reload starts afresh.

**Sidebar message links.** unknown → asked → a thread, or none; asked → unknown after a failure
(`sideLinked`, `resolveSideLink`, `sideLinks` and `sideLinksAsked` in `ui/inbox.js`). A link in a
sidebar message to a Slack, Teams or Discord message is asked about when a drawing first meets it
(`POST /api/thread/resolve`). `asked` is written before the request goes out, so a drawing while it
is out does not ask again. The answer is kept for the page: a thread (the link offers Opspile or
the platform, and the sidebar is drawn again) or, on a refusal (404, 403), none (the link keeps its
platform's address). A failure (the network, a 5xx) is no answer (rule 2): the link stays as it
was, and a drawing after `SIDE_LINK_RETRY_MS` asks again. The read-as view asks as the person
looked at (`x-opspile-as`), whose threads those are to see. No model: one page, one thread of
JavaScript, and nothing of it is shared with another tab or stored; a reload starts it again.

**Thread list.** fresh → held in place → re-sorted (`state.list`). While `listKey` is the same, the
rows stay where they are. Unread only lets go of the read threads it holds once the inbox has been
away (tab hidden or window not focused) for `AWAY_MS` (`forgetRead`, `away`): never the open thread,
and not after a shorter look elsewhere. The filter cards hold the same rows, in the same order, but
count what is unread now (`unreadNow`, `facetRows`): a read thread the list still holds is not
counted, so a row's count goes down as you read, without its row moving.

**Filters per view.** default → set → kept → back (`keepFilters` and `viewFiltersBack` in
`ui/inbox.js`, sessionStorage `opspile.viewfilters`). Each view (a team's inbox, the personal view,
by `scopeKey`) has filters of its own: picked and excluded values, and Mentions in the personal view.
The filters on screen are kept as the view's whenever the address is written (`toUrl`), and before
another view takes over (`switchView`, Back and Forward); the view opened gets its own back, or the
default's (conversations only) if this tab has not opened it yet. An address with filters
(`f.<card>=`, `not.<card>=`, `mentions=1`, or `filters=none` for none: a link, Back, a bell; README,
"Addresses") sets them for its view instead; one without (Inbox in the header, a thread's link, a
bookmark of a view) brings back the view's own. Unread only is no view's: it goes along. A new tab
starts at the defaults.

**Where the thread is read.** none → asked → noted (`threadPlace`, `state.jump` in `ui/inbox.js`;
the address's `#at=` and `#m=`; [docs/models/ThreadPlace.tla](models/ThreadPlace.tla)). A thread
opened from the list has no place: it opens where it does (the first unread message, or its end),
and that is noted. One opened from an address with a place (a link, a reload, Back or Forward,
`keep`) is *asked* to open there: while the jump is pending, nothing is noted, so the address
keeps what it asked for through both draws of a page load, in either order (the live one leaves
the jump for the open, and a live draw keeps a place another draw made since it began, `late`).
An openThread call begun before the latest one that opened a thread draws nothing (`superseded`:
Back before the thread was fetched), or it would take the jump from the call that should place
it. Once it is drawn, every stop of the scrolling or of the moving between messages *notes* the
place (`notePlace`, 250 ms after the last: Safari refuses more than 100 `replaceState` in 10 s),
and so does the placement itself, which fires no scroll event where the thread was at its top
already: the message at the top, none at the end, and the message in focus kept only while it is
in view. Each note replaces the history entry's address, never adds one. Leaving the thread
(another one, the list, the new conversation, another view, the page) makes a note still to be
made at once, into the entry left (`flushPlace`); Back and Forward drop it instead
(`cancelPlace`): the entry on screen is another by then, so a scroll less than 250 ms before them
is not kept. A note of a scroller the pane no longer shows, or of another thread than the open
one, notes nothing. Another thread, or none, drops the place; a re-threaded member folded into
its group hands its place to the group's key.

**Customer column.** placed → held → let go (`state.column`, `columnPlace`, `pointerOnColumn` and
`forgetColumn` in `ui/inbox.js`; [docs/models/CustomerColumn.tla](models/CustomerColumn.tla)). The
simple personal view's customers go by block (`blockOf`): the ones you starred, whatever they have
unread; then those with unread threads (or something that waits for you); then your regulars by
posting hours, active or not; then the others; then the inactive ones; the excluded ones at the end
(`standingWith`, from the `standing` of the inbox's first page, and of each star's answer, so a
reload or a star moves a customer between them). A line goes between two blocks. Within a block,
your involvement with them (`standing.score`, `scoreOf`), then by name. A customer's place is its
block and its score. While the pointer is on the column (a mouse over `#filters`, or the last touch
in it), a place is held: the highest block it has had since the pointer came, and the highest score
too, so something new, a star or a post of yours moves a customer up at once, and reading it, an
unstar, or the others' scores falling as their messages age, moves nobody down under the pointer. A
held block is a block of the same order, so a starred customer is above every held one
(adobe/helix-opspile-feedback#10: with the place held by pile first and by section only within it, a
starred customer you had read came last, below those you read under the pointer). Once the pointer
leaves, or the inbox has been away for `AWAY_MS` (as the thread list), the column lets go; with the
pointer elsewhere nothing is held, so the customers read from the list do not stay above your
regulars. The open thread's customer is held all the same, and never let go of. Its badge and bold
are what it has now. Another view, the expert view, viewing as someone and a reload start afresh;
excluding a customer puts it at the end at once and drops its place.

**List row.** shown → leaving → kept aside, or shown again (`.leaving` and `__leave` on the row's
node, `leaveRow` in `ui/inbox.js`). While the list is the same (`state.list`), a row on screen whose
thread the list no longer shows folds away before it is removed; until then it is inert, out of
`state.order` and not counted as seen, and it stays in `state.rowNodes` as any hidden row does, so a
thread that shows again takes its node back (`stopLeave`). A new list, a search, a hidden page or
reduced motion removes it at once.

**Thread pane (phones).** the thread → leaving → "Pick a thread.", or the thread again (`inert` on
`#pane`, `paneLeave`, `emptyPane` in `ui/inbox.js`). Under 700px, closing the open thread (‹, Back, another
view) slides the pane away; until its slide ends it shows what it showed, inert, and is emptied
once it is out, or once the slide is cut short (the screen grown past the phone's). Nothing renders into it meanwhile: what renders the thread renders the open one
(`state.open`), and there is none. Opening something before then (`syncReading`) takes the pane
over, and `paneLeave` tells the slide that ended it is not the latest. No slide (reduced motion,
`main.instant`, a wider screen): emptied at once.

**Favicon.** loading → shown, or failed → its stand-in → loading again (`favImg`, `favFailed`,
`keepFavicons` and `wireFavicons` in `ui/inbox.js`). Drawn again, a favicon keeps the image it had
(the same address, one per domain from `GET /api/favicon`), so a click does not fetch or flash it.
One that does not load (an error event, or found complete without an image when its place is
drawn again, as one that failed out of the page) gives way to the stand-in its place has (an
initial, an empty slot, nothing), and every favicon of its address is drawn as that stand-in for
`FAV_RETRY_MS`: a failure may pass (the Worker answers a Google that failed with a 502 for a minute,
src/favicons.js), so it is not final, and the next drawing after that asks again.

**Open thread's fetch.** shown → asked again → shown, or failed (`openThread`, `refetchLater`,
`refetchDone` in `ui/inbox.js`). Opening a thread shows the copy it was fetched ahead into, and
fetches it again behind it; so do its live updates. A fetch that fails in a way asking again may
mend (`transient`: D1 busy, the Worker's 5xx, the network) leaves what the pane shows of that thread
as it is, and asks again after 1, 2, 4… s (30 s at most, plus up to a second at random), for as
long as it stays open; with nothing of it on screen yet the pane says the inbox is busy meanwhile.
A fetch that succeeds ends the retries; another thread opened lets them lapse. A 4xx (gone, not
allowed) still replaces the pane, and a sign-in that expired keeps it under the banner.

**D1 session.** anywhere → at least as new as a bookmark (src/d1session.js, `D1Bookmark` in
`ui/app.js`). With D1's read replication on, each `/api/*` request is one session: a read
(`GET`, `HEAD`) starts from the bookmark the page sent (`x-d1-bookmark`), else at any copy of the
database (`first-unconstrained`); anything else, and a read of what is written where no page keeps a
bookmark (`PRIMARY_READS`: the connected agents), starts at the primary (`first-primary`), so what
it reads before it writes is the latest. Every answer says the session's bookmark, and every room
event carries the primary's at the time it was sent (`notifyRoom`, one `SELECT 1` there, only
with `D1_READ_REPLICAS` set), so the reads an event sets off see what it is about. The browser keeps the newest bookmark it has seen,
in `localStorage`, for every tab: bookmarks are hex fields of fixed width, and of two as long the
greater is the newer, so an older one never replaces it. Anything that is not a bookmark is not
passed to D1. The queue, the crons and the Durable Objects read and write at the primary, as
without replication; so does everything when it is off. Three cron jobs read elsewhere: the partner
pairs' scans, the search's names and the stored overviews run in a session from the primary's
bookmark of when the run began (`scanDatabase`), and what they write is the primary's, as is what
the partner pairs' run decides by.

**Needs a hand.** idle → loading → ok, or error (`hand.status`, `hand.gen`, `hand.failed`,
`hand.keys` in `ui/inbox.js`; src/hand.js; [docs/models/HandList.tla](models/HandList.tla)). The
list is asked for when the pick is on and the data is the personal view's (`syncHand`, at the end
of every render), again by a minute's timer (quiet: the rows stay), and after a dismissal, an undo
or Try again. Every ask takes a new `gen`; an answer or a failure whose `gen` moved on is dropped,
as is one for another scope or pick (`idle`, and the next render asks again). A dismissal or undo
that succeeded bumps `gen` and idles a `loading` list, so an answer read before it cannot put the
row back; the server reads `hand_dismissals` when it answers. A dismissal or undo
takes its identity (viewer, `state.as`, scope: `handWho`) when it starts and changes the list only
where that still holds, so a late answer never edits the list of the person viewed as; the server
write stays and the next load shows it. A POST and a DELETE for one entry
are not out together (`hand.busy`), or a slow undo would bring back a row dismissed since. Rows
are drawn only while the pick is on and `state.data` is the personal view's (`handOn`), which lags
`state.sort` after a switch until `loadInbox` ends. A failure (`failed`, or `error`) is the error
with Try again, never "nothing needs a hand"; only a load that succeeded says that.

**Search.** idle → loading → results or error (`state.search`). `seq` drops the answer to anything but
the latest question.

**Knowledge-base editor.** clean → editing → saving → saved, or conflict, unnamed or problem
(`fileState` in `ui/agent.js`). One save at a time, and a save names the blob it was written from.
Leaving the file (another section of the page, another team or customer, another page) waits for
the save, and asks only when it could not be made, once however many ways out were taken meanwhile
(`Agent.leave`); staying keeps the address on the file.

**Knowledge-base prefetch.** not here → in flight → text, or not here again (`blobs` in
`ui/agent.js`). Kept by blob hash, so a text is never stale for its hash; the listing (`state.files`)
says which hash a path has, and is the watermark: a save relists (unless another save started while
it was read), and so does showing the tab again after `RELIST_MS`. A failed batch leaves its hashes
not here, and opening one reads it by its path. What it reads ahead is a queue (`prefetching`): the
files the tree shows first, then the folded ones, at most `PREFETCH_MAX`; a listing or a folder
opened puts the queue in order again, and the lanes already reading take from the new one.
At most `BLOB_PARALLEL` lanes read a queue, counted as they start and as they end (in the step
that finds the queue empty); a lane stops once `prefetching` is another's (the page shows another
knowledge base, or came back to it: a new queue), and a batch leaves out what `blobs` has, so no
hash is read twice at once (docs/models/KbPrefetch.tla, `test/ui-kbprefetch.test.js`).

**Knowledge-base folders.** new (every folder open, up to `FOLD_OVER` files; else none) → kept
(`folds()` in `ui/agent.js`, sessionStorage per knowledge base). Folding, Collapse or Expand all,
or a file opening in a folded folder (`reveal`, once per path) keeps the open ones, for the tab;
until then a new listing's folders open too. The filter opens every folder it finds a file in and
keeps nothing.

**Review row.** absent, or there → counted (`state.reviewHas`, `reviewCounts` in `ui/admin.js`,
`ui/review.js`). Whether a list of Teams or Customers has its Review row is decided once, at its
first paint, and holds until the page loads again: the admin team's always, an ops team member's in
Customers when `review.duplicates` of `GET /api/admin/orgs` (what `org_pairs` and
`org_merge_requests` keep) is above 0, nobody else's. Its count is the sum of its queues', shown
once none of them is still unread (`total` null until then): the unassigned channels are read with
the list, as is the saved duplicate count; partners and suggested teams are read after it.
Only opening Duplicates (or its card in Manage) reads the candidates. Subsequent rounds run
only while the Duplicates queue stays open, and so do Clef's rounds on the partner pairs
(`loadLinks` with `live`; the first read is the list the cron kept). A queue that fails to load
counts 0. A later round of Clef's (`loadDups`, `loadLinks`) changes the count, and the open queue's
note offers to show what it said; its rows stay where they are until then.

**Stored overviews.** none → stored → due → stored again, or dropped (`profile_snapshots`,
src/profilesnapshots.js, src/profilerefresh.js; docs/ARCHITECTURE.md, "Stored overviews"). A
row is written by the cron (`refreshProfiles`) or by a view that found none it could use (`storedOr`),
always whole: the counted numbers, `at`, the `week` of its window and the digest of its `inputs`.
A view uses it while all three hold: the same week, the same inputs, younger than `MAX_AGE_MS`.
The cron counts again, first what no view can use (never counted, an earlier week), then by how long
each is due: an hour old (`ACTIVE_MS`, fifty minutes, as the runs are twenty apart: a team, or an org
whose threads' `last_at` is later than `at`), a day old (`QUIET_MS`, under `MAX_AGE_MS`; it
goes before the hourly ones from `QUIET_LATE_MS` on, so neither kind waits behind the other for
ever). A run also counts ahead of
time as many as keep every later run at its even share (`enough`), so a bunch comes apart. It starts
none after `LAST_MS` of its tick, nor more than `MOST`; the rest stay due for the next. One that
fails (D1 overloaded) writes nothing and stays due; the run goes on once D1's window is over, and
stops after `OVERLOADS` of those. What it counts from is a copy at least as new as the primary when
the run began, which is its `at`: a change to the inputs since leaves another digest, and the next
view counts it again. A team no longer in `teams`,
or an org merged, loses its row. The admin team's partner pairs are one row too (`kind`
'partners'), written by every `sync` of the list (the cron's, `fresh`, `live`, or a view that found
it older than `PAIRS_MAX_MS`, six hours), and shown under each pair's row as it is now. The cron
looks every twenty minutes and works it out once it is `PAIRS_STALE_MS` old (an hour, by the ticks),
as of when the run began; a run that failed keeps none and one that was `skipped` does not count, so
the next tick tries again (`sweepPartners`).

**Teams and Customers read ahead.** not read → in flight → kept → forgotten (`ahead`, `cached`,
`forget` in `ui/admin.js`). The section a page opens at is asked for first: the team wizard's
groups, the partners' pairs (`loadGroups`, `loadLinks`) and what the agent counts wait until it is
drawn (`afterFirst`, "first" in `ui/admin.js`; `FIRST_MS` at the latest), since D1 answers them
one after the other; a page that opens at the list or the review asks for them at once. What a team's or a customer's overview and Manage section read (their
profile, `/api/admin/team` or `/org`, the member suggestions, the stack drawing) is asked for once
what is picked is shown (`readAhead`), or when the pointer rests on, or the focus is on, a section's
tab, a row of the list or a link to one (`warm`), and kept for `KEEP_MS`. Every change the page
makes (`call` with another method than GET, and the agent's, `onWrite`) forgets all of it, when it
is sent and again when it is done, and an answer asked for before a change is not kept: nothing is
shown from before a change made here. A failed read is not kept. What the agent of the picked one
counts (its channels, tools, servers, extraction rules: `loadMeta` in `ui/agent.js`) is read once
for its sections, and again after `META_MAX_AGE`, when it is picked again, or after a change
(`Agent.stale`). It is kept only when all four reads succeeded, and the knowledge base's listing
(`loadFiles`) only when it did: after a failure, the next section shown reads again. While D1 is
overloaded (a 503 that says `busy`, src/api.js), nothing is read ahead for `BUSY_MS` after it, and
a read turned away so is asked again once only, 3–6 s later, on top of ui/app.js's one try after
`Retry-After`: every further try adds to what overloads it. The knowledge base's sidebar
(`ui/kbchat.js`) asks for its conversation again so too, up to `BUSY_TRIES` times, longer each
time, saying the inbox is busy meanwhile, then stops until the next message or the panel opened.

**Code highlighter.** not loaded → loading → loaded, or failed → loading again (`highlighter` in
`ui/inbox.js`). The first code block rendered starts the import; until it has loaded, code is plain
text, and loaded is part of the key of what is rendered, so the list and the open thread render
again with it. A failed import is not final: a code block a minute later tries again.

**Command fields.** empty → typed → sent, or remembered → filled in (`bashTyped`, `vault` in
`ui/inbox.js`). What is typed into a request's fields stays with the request in the tab, so a card
drawn again keeps it, and goes with Run. Remembered values are read once a page, the first time a
card has a field: a value that no longer decrypts (its key is gone) is not there. While the room
says a request changed and the thread is fetched again, the cards stay as they are: the open
thread keeps its cached requests until the fetch replaces them, so a click shows on its card at
once.

**Drawer (phones).** closed → open → closed (`linesDrawer.key`, the thread whose drawer is open,
`ui/inbox.js`). The tab opens it; ✕, a tap beside the sheet, Escape, taking the draft into the
reply box, sending it, and nothing left in it close it, and another thread's drawer is never
open. What the tab says is worked out from the thread's requests and the draft its line shows
(`lineDraft`: not one on its way), each time either line is drawn. While the thread is fetched
again the drawer stays as it is, open or closed. Only the stylesheet knows whether it is a
drawer at all: on a wider screen `linesDrawer.key` changes nothing that shows, and a screen that
grows past the phone's breakpoint closes it. Open, the sheet is a modal dialog: Tab goes round in
it. Opening and closing are motion only (the stylesheet's transitions): the state is the class
at once, so focus, Escape and the next tap never wait for the sheet. A drawer drawn again while
open (its composer replaced) is `still`, open without rising again, until it closes.

**Earlier commands.** latest only ↔ all that ended (`bashEarlier`, by thread, `ui/inbox.js`). Of
the requests that ended within the hour only the latest shows, until its button shows the rest;
it stays so for the thread in the tab. Those that wait or run always show.

**Notification permission.** unasked → asked → granted or denied (`Notification.permission` and
`opspile.notify.asked`). The browser's own state is the record, and the first visit asks once.
While the tour is offered it waits: it asks once the tour is over, or on the next load.

**The tour.** unoffered → offered → toured (`toured` in `person_settings`, src/settings.js; false
until set). The first load of the inbox with `toured` false offers the tour (ui/tour.js) in a
toast, after the inbox is on screen; Show me around or No thanks sets it true, on the server, so
no device offers it again. A load whose toast is taken (an account just connected) does not
offer it: the next one does. Your menu's Show me around, and `/inbox/@me#tour`, start it whatever
`toured` says. Not offered while viewing as someone else.

**Notification welcome.** unsent → sent, for a tab and for the installed app on this device
(`opspile.notify.welcomed` in `ui/inbox.js`, a list of `tab` and `app`). Once the browser allows
notifications (and one of mentions, your threads or a bell is on), the first load in each sends
"Notifications are on" with a toast asking whether it popped up; the installed app shares the
tab's permission and storage, so it never asks but is welcomed once on its own. The browser
allowing them just now (default → granted) sends it again; so does clearing the key. The menu's
test notification counts as the welcome. Not while viewing as someone else.

**Notification sound.** silent → unlocked → loaded or tone (`audio` and `chime` in `ui/inbox.js`). A
page plays sound only after a click or key press in it, so the first one creates the audio and
fetches `/notify.mp3`; a reload starts silent again. A sound that does not load plays a short tone.
Off unless `opspile.notify.sound` is `on`, per device (the menu's "Play a sound"; whoever never
chose hears none); one tab plays it (the `opspile:chime` lock).
