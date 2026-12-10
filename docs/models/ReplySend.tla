---- MODULE ReplySend ----
(* A reply sent from the inbox under its key, which the platform takes at most once: the page
   (ui/inbox.js, "Sending, as in iMessage" and "replies kept until they arrive"), POST /api/post
   and /api/post/app (`sendKeyed` in src/postkeys.js around `post` in src/post.js or `postApp` in
   src/postapp.js), and `post_keys`.
   docs/STATE-MACHINES.md, "Reply send"; docs/models/README.md runs it.

   One reply, by one person, under up to MaxKeys keys, in up to MaxReq requests, shown by two
   pages: page 1 writes it; page 2 is a reload of page 1 or a second tab, which restores it from
   localStorage (`restoreSending`) and follows page 1's changes (the `storage` listener).

   A request is these steps, each one D1 statement or one call:
     Claim      INSERT INTO post_keys … ON CONFLICT DO NOTHING RETURNING     (`claimPost`)
     Select     SELECT answer FROM post_keys: the answer again, or 409 unknown (`claimPost`)
     Post       the D1 reads before the platform, then the platform's call     (`post`, `postApp`;
                `mentionedOutside`, on Teams, which catches its own failures, never fails it)
                Microsoft's 429 is asked again within it (src/graphretry.js): it took nothing,
                so it stays one call; still throttled, it is a refusal, and Retry waits for its
                Retry-After. A post is never asked again after a 503: that says nothing
     Tail       the D1 statements after the platform took it (`recordAppPost`;
                recordAppPost's note of the post for the quiet experiment never fails it)
     Settle     UPDATE answer, DELETE when refused, nothing when unknown       (`settlePost`)
     Answer     the page reads the answer: `sendOutcome`, `deliver`, `sendAsApp`
   and on the page: Compose (`send`, `sendAsApp`), Retry (`retrySend`: the same key unless
   `sendDecides`), Resend and SendAgain (`sendAsApp` again: the key it holds in `appKeys`, or a
   new one), Leave (a reload or a closed tab: its request goes on, its answer is lost), Open
   (`restoredReply`), Save (any render's `saveSending`, over what another tab saved), Sync
   (`followSending`, the `storage` listener), and Day and Prune (`prunePostKeys`).

   Failures, MaxFaults in all: D1 turning a statement away as overloaded (the request answers
   503 `busy`, src/api.js), a platform's answer that says nothing (Slack's 5xx page or
   `internal_error`, Graph's 5xx: it may or may not have posted), a Worker that dies or an
   answer lost on the way (the page gets no status), a settle whose write fails (it is caught).

   Timing: a request takes seconds and a key lasts a day, so no request runs while a day
   passes, and only rows claimed a day ago are pruned (Timing). The page's day (SEND_KEY_MS,
   23 h from when the reply was written) ends before the Worker's (24 h from the claim, which is
   later), so a page that has seen a day never retries under an old key.

   Promises:
     OncePerKey         the platform takes a reply at most once per key
     NoUnaskedDouble    it takes it twice only after the person chose to send it again
                        under a new key (Send again, or Retry after a day)
     SentIsSent         "sent" is shown only for a reply the platform took
     RefusedIsRefused   "Not sent" is shown only for a request the platform did not take
     SentStays          a page that showed it sent goes on showing it so
     ClaimMeansMaybe    a key stays claimed after its requests only where it may have gone
                        out: a refused reply goes again under its key

   Left out: Discard, Hide and Undo (`takeBack`, under the bubble of a reply the platform took
   and named, `undoLine`: it deletes that message, a step after the request that no key or
   claim takes part in; a sent reply being taken back, `undoing`, which `restoreSending` and
   `followSending` carry, is MessageDelete.tla's) only take a reply away; files (`filesLost`),
   a new thread's composer, the reply settling when its message arrives, and edits. A reply as
   the bot sent again with the same text a day later, from a page open all along, goes under
   the key that page still holds, which the Worker has forgotten: that counts as the person's
   choice.

   Code (compared with this model; `npm run models -- --stamp ReplySend` after comparing again):
     src/postkeys.js claimPost 53acbb39
     src/postkeys.js settlePost 0167d5b0
     src/postkeys.js prunePostKeys e7d3f439
     src/postkeys.js sendKeyed 7df0e139
     src/post.js post 911a839f
     src/post.js slackWithBlocks a966954d
     src/attach.js slackUpload 9a020132
     src/attach.js slackUnsure d2447414
     src/postapp.js postApp 04bdfa1c
     src/postapp.js recordAppPost febc92aa
     src/agent/posting.js postAsApp defbe992
     ui/inbox.js sendOutcome 85c53e23
     ui/inbox.js sendDecides 4b6283be
     ui/inbox.js deliver 2f146473
     ui/inbox.js retrySend ac6bcc4e
     ui/inbox.js sendAsApp 572b56bc
     ui/inbox.js restoredReply 1d76925c
     ui/inbox.js saveSending 4d38ad46
     ui/inbox.js restoreSending a542f400
     ui/inbox.js followSending ad724f29
*)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxReq,           \* requests, in all
          MaxKeys,          \* keys the reply goes under, in all
          MaxFaults,        \* failures, in all
          App,              \* page 1 sends as the bot (`sendAsApp`), not as the person (`send`)
          AtomicClaim,      \* the claim is one INSERT … ON CONFLICT DO NOTHING
          KeepOnUnknown,    \* `settlePost` keeps the claim when the answer says nobody knows
          ReleaseOnRefusal, \* `settlePost` deletes the claim when the platform refused
          FixSlackUnsure,   \* a Slack answer that says nothing (5xx page, internal_error) is `unknown`
          FixBusyUnsure,    \* the page takes a 503 `busy` for "nobody knows", not "Not sent"
          FixAppKey,        \* `sendAsApp` keeps its key when the post did not go, not only when unsure
          FixSentStays,     \* a tab where the reply went out takes no other tab's "not sent"
          Timing            \* no request runs across a day; only rows a day old are pruned

Pages == 1..2
Reqs == 1..MaxReq
Keys == 1..MaxKeys
Shown == {"sending", "sent", "failed", "unknown"}
Holding == {"insert", "post", "tail", "settle"}   \* a request past its claim, before its answer
Running == {"claim", "check", "select"} \cup Holding \cup {"answer"}

VARIABLES row,      \* post_keys: "none", "claimed", "answered", by key
          posted,   \* how often the platform took the reply, by key
          maybe,    \* by key: a request of it may have posted, or ended without settling
          rq,       \* the requests
          nreq, nkey, faults,
          decided,  \* how often the person chose to send it under a new key
          pg,       \* the pages: what each shows of the reply
          store,    \* localStorage's record of the reply (`opspile.sending.<person>`)
          day,      \* a day has passed since the reply was written
          aged,     \* keys whose row was claimed a day ago
          pruned,   \* keys whose row the cron deleted
          saw       \* the pages that showed the reply sent
vars == <<row, posted, maybe, rq, nreq, nkey, faults, decided, pg, store, day, aged, pruned, saw>>

NoReq == [pc |-> "none", key |-> 0, page |-> 0, res |-> "", took |-> FALSE]
Rec(st, k, asked, q, by) == [st |-> st, key |-> k, asked |-> asked, req |-> q, by |-> by]
\* What page `p` shows, as `saveSending` writes it (`keptReply`).
Mine(p, pa) == Rec(pa.st, pa.key, pa.asked, pa.req, p)
\* `held`: `appKeys` has its key (page 1 as the bot). `bub`: the page has it in `state.sending`,
\* which `sendAsApp` drops once it did not go (its bubble goes: a toast says so). `sa`: its
\* request is `sendAsApp`'s, not `deliver`'s.
Page(st, k, asked, q, held, bub) ==
  [st |-> st, key |-> k, asked |-> asked, req |-> q, held |-> held, bub |-> bub, sa |-> FALSE]

Init == /\ row = [k \in Keys |-> "none"] /\ posted = [k \in Keys |-> 0]
        /\ maybe = [k \in Keys |-> FALSE]
        /\ rq = [q \in Reqs |-> NoReq] /\ nreq = 0 /\ nkey = 0 /\ faults = 0 /\ decided = 0
        /\ pg = [p \in Pages |-> Page(IF p = 1 THEN "none" ELSE "closed", 0, FALSE, 0, FALSE, TRUE)]
        /\ store = Rec("none", 0, FALSE, 0, 0)
        /\ day = FALSE /\ aged = {} /\ pruned = {} /\ saw = {}

Fault == faults < MaxFaults /\ faults' = faults + 1

\* ---------------------------------------------------------------- the page

\* Page `p` posts the reply under key `k` (`deliver`, `sendAsApp`) and saves it (`saveSending`).
Start(p, k, held, sa) ==
  /\ nreq < MaxReq
  /\ nreq' = nreq + 1
  /\ rq' = [rq EXCEPT ![nreq + 1] = [pc |-> "claim", key |-> k, page |-> p, res |-> "", took |-> FALSE]]
  /\ pg' = [pg EXCEPT ![p] = [Page("sending", k, FALSE, nreq + 1, held, TRUE) EXCEPT !.sa = sa]]
  /\ store' = Rec("sending", k, FALSE, nreq + 1, p)

\* `send` (or `sendAsApp`): a new reply, under a new key (`crypto.randomUUID()`).
Compose == /\ pg[1].st = "none"
           /\ nkey' = 1
           /\ Start(1, 1, App, App)
           /\ UNCHANGED <<row, posted, maybe, faults, decided, day, aged, pruned>>

\* A key for the reply that none of its requests had.
Fresh == nkey < MaxKeys /\ nkey' = nkey + 1

\* `retrySend`: Retry, or Send again once only the person can decide (`sendDecides`: the Worker
\* said nobody knows, or a day passed), which takes a new key; as the bot too, for a reply
\* restored or followed from another tab. It leaves `appKeys` alone.
Retry(p) ==
  /\ pg[p].st \in {"failed", "unknown"}
  /\ pg[p].bub
  /\ IF pg[p].asked \/ day
       THEN Fresh /\ decided' = decided + 1 /\ Start(p, nkey + 1, pg[p].held, FALSE)
       ELSE UNCHANGED <<nkey, decided>> /\ Start(p, pg[p].key, pg[p].held, FALSE)
  /\ UNCHANGED <<row, posted, maybe, faults, day, aged, pruned>>

\* `sendAsApp` with the same text again: under the key `appKeys` holds, or a new one. Nobody
\* decided anything: it is how a retry of a reply as the bot goes. After a day it is a new reply.
Resend ==
  /\ App /\ pg[1].st \in {"failed", "unknown"}
  /\ IF pg[1].held
       THEN UNCHANGED nkey /\ Start(1, pg[1].key, TRUE, TRUE)
       ELSE Fresh /\ Start(1, nkey + 1, TRUE, TRUE)
  \* After a day it is a new reply; with its bubble saying nobody knows, the person's choice.
  /\ decided' = IF day \/ (pg[1].bub /\ pg[1].st = "unknown") THEN decided + 1 ELSE decided
  /\ UNCHANGED <<row, posted, maybe, faults, day, aged, pruned>>

\* The toast's Send again (`sendIt(true)`), when nobody knows: a new key, the person's choice.
SendAgain ==
  /\ App /\ pg[1].st = "unknown"
  /\ Fresh /\ decided' = decided + 1
  /\ Start(1, nkey + 1, TRUE, TRUE)
  /\ UNCHANGED <<row, posted, maybe, faults, day, aged, pruned>>

\* What the page shows for an answer (`sendOutcome`, `deliver`: `asked` from `data.unknown`).
Outcome(res) ==
  CASE res \in {"ok", "again"} -> "sent"
    [] res = "refused" -> "failed"
    [] res = "busy" -> IF FixBusyUnsure THEN "unknown" ELSE "failed"
    [] OTHER -> "unknown"                   \* "unknown", "409", "lost"
Asked(res) == res \in {"unknown", "409"}

\* Page `p` reads the answer of its request `q`. `sendAsApp` drops the reply from the page and the
\* store when it did not go (its bubble goes), and drops its key unless nobody knows (`appKeys`).
Answer(q) ==
  /\ rq[q].pc = "answer"
  /\ rq' = [rq EXCEPT ![q].pc = "done"]
  /\ LET p == rq[q].page
         st == Outcome(rq[q].res)
         sa == pg[p].sa
     IN IF pg[p].st = "sending" /\ pg[p].req = q
          THEN /\ pg' = [pg EXCEPT ![p] = Page(st, rq[q].key, Asked(rq[q].res), q,
                                               IF ~sa THEN pg[p].held
                                               ELSE IF FixAppKey THEN st # "sent"
                                               ELSE st = "unknown",
                                               ~sa \/ st = "sent")]
               /\ store' = IF sa /\ st # "sent" THEN Rec("none", 0, FALSE, 0, p)
                           ELSE Rec(st, rq[q].key, Asked(rq[q].res), q, p)
          ELSE UNCHANGED <<pg, store>>      \* the page was left: nobody reads it
  /\ UNCHANGED <<row, posted, maybe, nreq, nkey, faults, decided, day, aged, pruned>>

\* A reload, or a closed tab: what it sent goes on without it.
Leave == /\ pg[1].st \in Shown
         /\ pg' = [pg EXCEPT ![1].st = "left"]
         /\ UNCHANGED <<row, posted, maybe, rq, nreq, nkey, faults, decided, store, day, aged, pruned>>

\* The next page, or a second tab, shows what the store has (`restoredReply`): one that was on
\* its way is unknown, under its key, not asked.
\* `restoreSending` then saves it so.
Open == /\ pg[2].st = "closed" /\ store.st \in Shown
        /\ LET pa == IF store.st = "sending"
                        THEN Page("unknown", store.key, FALSE, store.req, FALSE, TRUE)
                        ELSE Page(store.st, store.key, store.asked, store.req, FALSE, TRUE)
           IN pg' = [pg EXCEPT ![2] = pa] /\ store' = Mine(2, pa)
        /\ UNCHANGED <<row, posted, maybe, rq, nreq, nkey, faults, decided, day, aged, pruned>>

\* Any render of the thread saves what the page shows (`showSending`, `openThread`), over what
\* another tab saved: the store is the last tab's to write.
Save(p) == /\ pg[p].st \in Shown
           /\ store # Mine(p, pg[p])
           /\ pg[p].bub
           /\ store' = Mine(p, pg[p])
           /\ UNCHANGED <<row, posted, maybe, rq, nreq, nkey, faults, decided, pg, day, aged, pruned>>

\* The `storage` listener: a reply gone there goes; one that moved on there takes its state,
\* unless either is sending, or the status is the same.
Sync(p) ==
  /\ pg[p].st \in {"sent", "failed", "unknown"} /\ pg[p].bub
  /\ store.by # p                                   \* a tab hears of others' writes only
  /\ store.st # "sending"
  /\ store.st # pg[p].st
  /\ FixSentStays => (pg[p].st = "sent" => store.st = "none")
  /\ pg' = [pg EXCEPT ![p] = IF store.st = "none" THEN Page("gone", 0, FALSE, 0, FALSE, FALSE)
                             ELSE Page(store.st, store.key, store.asked, store.req, pg[p].held, TRUE)]
  /\ UNCHANGED <<row, posted, maybe, rq, nreq, nkey, faults, decided, store, day, aged, pruned>>

\* ---------------------------------------------------------------- the Worker

K(q) == rq[q].key
Go(q, pc, res) == rq' = [rq EXCEPT ![q].pc = pc, ![q].res = res]
Same == UNCHANGED <<nreq, nkey, decided, pg, store, day, aged, pruned>>

\* `claimPost`: INSERT … ON CONFLICT DO NOTHING RETURNING key; D1 may turn it away (it did not run).
Claim(q) ==
  /\ rq[q].pc = "claim"
  /\ \/ Fault /\ Go(q, "answer", "busy") /\ UNCHANGED <<row, maybe>>
     \/ /\ AtomicClaim /\ UNCHANGED faults
        /\ IF row[K(q)] = "none"
             THEN row' = [row EXCEPT ![K(q)] = "claimed"] /\ Go(q, "post", "")
             ELSE UNCHANGED row /\ Go(q, "select", "")
        /\ UNCHANGED maybe
     \* Without it: a SELECT, then an INSERT.
     \/ /\ ~AtomicClaim /\ UNCHANGED <<faults, row, maybe>>
        /\ Go(q, IF row[K(q)] = "none" THEN "insert" ELSE "select", "")
  /\ UNCHANGED posted /\ Same

Insert(q) == /\ rq[q].pc = "insert"
             /\ row' = [row EXCEPT ![K(q)] = "claimed"] /\ Go(q, "post", "")
             /\ UNCHANGED <<posted, maybe, faults>> /\ Same

\* `claimPost` found the key: the first answer again, or 409 nobody knows (row claimed, or gone).
Select(q) ==
  /\ rq[q].pc = "select"
  /\ \/ Fault /\ Go(q, "answer", "busy")
     \/ UNCHANGED faults /\ Go(q, "answer", IF row[K(q)] = "answered" THEN "again" ELSE "409")
  /\ UNCHANGED <<row, posted, maybe>> /\ Same

Took(q) == /\ posted' = [posted EXCEPT ![K(q)] = @ + 1]
           /\ rq' = [rq EXCEPT ![q].took = TRUE, ![q].pc = "tail"]

\* `post` or `postApp`, up to and with the platform's call.
Post(q) ==
  /\ rq[q].pc = "post"
  /\ \/ /\ UNCHANGED <<faults, maybe>>
        /\ \/ Took(q)                                         \* the platform took it
           \/ Go(q, "settle", "refused") /\ UNCHANGED posted   \* it refused
     \* D1 turned away a read before the platform's call (`target`, `routeReply`, …): 503 busy.
     \/ Fault /\ Go(q, "answer", "busy") /\ UNCHANGED posted
        /\ maybe' = [maybe EXCEPT ![K(q)] = TRUE]
     \* An answer that says nothing: it may or may not have posted.
     \/ /\ Fault /\ maybe' = [maybe EXCEPT ![K(q)] = TRUE]
        /\ \E took \in BOOLEAN :
             /\ posted' = [posted EXCEPT ![K(q)] = IF took THEN @ + 1 ELSE @]
             /\ rq' = [rq EXCEPT ![q].took = took, ![q].pc = "settle",
                                 ![q].res = IF FixSlackUnsure THEN "unknown" ELSE "refused"]
  /\ UNCHANGED row /\ Same

\* After the platform took it: `recordAppPost`'s writes.
Tail(q) ==
  /\ rq[q].pc = "tail"
  /\ \/ Fault /\ Go(q, "answer", "busy") /\ maybe' = [maybe EXCEPT ![K(q)] = TRUE]
     \/ UNCHANGED <<faults, maybe>> /\ Go(q, "settle", "ok")
  /\ UNCHANGED <<row, posted>> /\ Same

\* `settlePost`: the answer kept, the claim deleted when refused, kept when nobody knows. Its
\* write may fail, quietly.
Settle(q) ==
  /\ rq[q].pc = "settle"
  /\ \/ /\ Fault /\ UNCHANGED row
        /\ maybe' = [maybe EXCEPT ![K(q)] = TRUE]
     \/ /\ UNCHANGED <<faults, maybe>>
        /\ row' = [row EXCEPT ![K(q)] =
             CASE rq[q].res = "ok" -> "answered"
               [] rq[q].res = "refused" -> IF ReleaseOnRefusal THEN "none" ELSE @
               [] OTHER -> IF KeepOnUnknown THEN @ ELSE "none"]
  /\ rq' = [rq EXCEPT ![q].pc = "answer"]
  /\ UNCHANGED posted /\ Same

\* The Worker dies half way, or the answer is lost on the way: the page gets no status.
Lost(q) ==
  /\ rq[q].pc \in Holding \cup {"answer"}
  /\ Fault
  /\ maybe' = IF rq[q].pc \in Holding THEN [maybe EXCEPT ![K(q)] = TRUE] ELSE maybe
  /\ Go(q, "answer", "lost")
  /\ UNCHANGED <<row, posted>> /\ Same

\* ---------------------------------------------------------------- a day

InFlight == \E q \in Reqs : rq[q].pc \in Running

Day == /\ ~day /\ nkey > 0
       /\ Timing => ~InFlight
       /\ day' = TRUE
       /\ aged' = {k \in Keys : row[k] # "none"}
       /\ UNCHANGED <<row, posted, maybe, rq, nreq, nkey, faults, decided, pg, store, pruned>>

\* `prunePostKeys`: rows older than a day. Without Timing, any row no request holds.
Prune(k) ==
  /\ row[k] # "none"
  /\ IF Timing THEN k \in aged ELSE ~\E q \in Reqs : rq[q].key = k /\ rq[q].pc \in Holding
  /\ row' = [row EXCEPT ![k] = "none"]
  /\ pruned' = pruned \cup {k}
  /\ UNCHANGED <<posted, maybe, rq, nreq, nkey, faults, decided, pg, store, day, aged>>

Next == \/ Compose \/ Resend \/ SendAgain \/ Leave \/ Open \/ Day
        \/ \E p \in Pages : Retry(p) \/ Sync(p) \/ Save(p)
        \/ \E q \in Reqs : Claim(q) \/ Insert(q) \/ Select(q) \/ Post(q) \/ Tail(q)
                           \/ Settle(q) \/ Lost(q) \/ Answer(q)
        \/ \E k \in Keys : Prune(k)

\* `saw` follows what the pages show; no action changes it otherwise.
Step == Next /\ saw' = saw \cup {p \in Pages : pg'[p].st = "sent"}

Spec == Init /\ [][Step]_vars

TypeOK == /\ row \in [Keys -> {"none", "claimed", "answered"}]
          /\ posted \in [Keys -> 0..MaxReq]
          /\ nreq \in 0..MaxReq /\ nkey \in 0..MaxKeys /\ faults \in 0..MaxFaults
          /\ \A p \in Pages : pg[p].st \in Shown \cup {"none", "closed", "left", "gone"}
          /\ \A q \in Reqs : rq[q].pc \in Running \cup {"none", "done"}

Total == posted[1] + (IF MaxKeys >= 2 THEN posted[2] ELSE 0)
                   + (IF MaxKeys >= 3 THEN posted[3] ELSE 0)

\* A key the cron deleted is a new one to the Worker: the page's day ends first, so only a key
\* `appKeys` still holds (`sendAsApp`, the same text again a day later) can meet it.
OncePerKey == \A k \in Keys : posted[k] <= 1 \/ k \in pruned

NoUnaskedDouble == Total <= 1 + decided

SentIsSent == \A p \in Pages : pg[p].st = "sent" => posted[pg[p].key] >= 1

RefusedIsRefused == \A p \in Pages : pg[p].st = "failed" => ~rq[pg[p].req].took

\* A page that showed the reply sent goes on showing it so (or lets it go).
SentStays == \A p \in saw : pg[p].st \notin {"failed", "unknown", "sending"}

ClaimMeansMaybe ==
  \A k \in Keys : (row[k] = "claimed"
                   /\ ~\E q \in Reqs : rq[q].key = k /\ rq[q].pc \in Holding) => maybe[k]
====
