---- MODULE KbPrefetch ----
(* The knowledge-base editor's prefetch: a queue of blob hashes that lanes read in batches, put in
   order again while they read, and left when the page shows another knowledge base. ui/agent.js
   `prefetchFiles`, `fetchBlobs`, `blobText`; docs/STATE-MACHINES.md, "Knowledge-base prefetch";
   docs/models/README.md runs it.

   The page is one thread: what runs between two awaits is one step. A batch is one hash here (the
   order of the queue and its batches do not matter to the promises), and the queue a set.
     Call(r)   prefetchFiles(r) (a listing, a folder opened, Expand all): the queue anew, the hashes
               of the listing not in `blobs`; a new `prefetching` if it held another knowledge
               base, else the queue replaced in it; then lanes started up to BLOB_PARALLEL, each
               counted in `lanes` as it starts
     Loop(l)   a lane's `while`: the queue not empty, `state.repo` its knowledge base and
               `prefetching` its own, it takes a batch, leaves out what `blobs` has, and calls
               fetchBlobs (which puts each hash in `blobs` as in flight) up to its await; else it
               ends, and is counted out in the same step (`finally`)
     Answer(l) the batch read: each hash's text kept      Fail(l) not: each hash out of `blobs`
     Hover(h)  pointing at a file: blobText reads it now, if `blobs` has it not (HoverDone: read)
     Switch(r) the page shows another knowledge base (`state.repo`); its listing calls Call later
   The checker starts a lane's first Loop as a step of its own, after its Call: the code runs it
   at once, so the model has every order the code has, and more.

   Promises: never more than BLOB_PARALLEL lanes of one queue; never two reads of one hash at
   once; a batch only of the queue the page holds now, of the knowledge base it shows; and once
   no lane and no hover is at work after a Call of the knowledge base shown, each of its hashes
   is kept, or failed since that Call (and is read again by the next, or by opening it).

   Code (compared with this model; `npm run models -- --stamp KbPrefetch` after comparing again):
     ui/agent.js fetchBlobs cf36930e
     ui/agent.js blobText 7733d5fc
     ui/agent.js prefetchFiles ff17b0ca
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Files,      \* knowledge base -> the hashes of its listing
          Parallel,   \* BLOB_PARALLEL
          MaxCalls, MaxSwitches, MaxFail, MaxHover,
          FixLanes,   \* a Call starts lanes up to Parallel, counting those at work (`p.lanes`)
          FixOwner,   \* a lane goes on only while `prefetching` is its own
          FixDedup,   \* a batch leaves out what `blobs` has (read by a hover, or another queue's)
          FixExit     \* a lane is counted out in the step that finds the queue empty

\* The bounds of the configurations: two knowledge bases, one of two files.
TwoBases == [r \in {"A", "B"} |-> IF r = "A" THEN {"h1", "h2"} ELSE {"h3"}]

Repos == DOMAIN Files
Hashes == UNION {Files[r] : r \in Repos}
Lanes == 1..(Parallel * MaxCalls)
Gens == 0..MaxCalls
Idle == [pc |-> "idle", g |-> 0, h |-> "none"]

VARIABLES repo, gen, owner, queue, lanes, lane, blob, inflight, hovering, stale,
          since, failedSince, calls, switches, fails, hovers, nextLane
vars == <<repo, gen, owner, queue, lanes, lane, blob, inflight, hovering, stale,
          since, failedSince, calls, switches, fails, hovers, nextLane>>

Init == /\ repo = "A" /\ gen = 0
        /\ owner = [g \in Gens |-> "none"] /\ queue = [g \in Gens |-> {}]
        /\ lanes = [g \in Gens |-> 0] /\ lane = [l \in Lanes |-> Idle]
        /\ blob = [h \in Hashes |-> "none"] /\ inflight = [h \in Hashes |-> 0]
        /\ hovering = {} /\ stale = FALSE /\ since = FALSE /\ failedSince = {}
        /\ calls = 0 /\ switches = 0 /\ fails = 0 /\ hovers = 0 /\ nextLane = 1

Call == /\ calls < MaxCalls
        /\ LET q == {h \in Files[repo] : blob[h] = "none"}
               fresh == gen = 0 \/ owner[gen] # repo
               g == IF fresh THEN gen + 1 ELSE gen
               at == IF fresh THEN 0 ELSE lanes[gen]
               n == IF ~FixLanes THEN Parallel ELSE IF at >= Parallel THEN 0 ELSE Parallel - at
               new == nextLane..(nextLane + n - 1)
           IN /\ gen' = g
              /\ owner' = [owner EXCEPT ![g] = repo]
              /\ queue' = [queue EXCEPT ![g] = q]
              /\ lanes' = [lanes EXCEPT ![g] = at + n]
              /\ lane' = [l \in Lanes |-> IF l \in new THEN [pc |-> "loop", g |-> g, h |-> "none"]
                                          ELSE lane[l]]
              /\ nextLane' = nextLane + n
        /\ calls' = calls + 1 /\ since' = TRUE /\ failedSince' = {}
        /\ UNCHANGED <<repo, blob, inflight, hovering, stale, switches, fails, hovers>>

Goes(l) == LET g == lane[l].g IN
           queue[g] # {} /\ repo = owner[g] /\ (~FixOwner \/ gen = g)

Loop(l) == /\ lane[l].pc = "loop"
           /\ LET g == lane[l].g IN
              IF Goes(l)
                THEN \E h \in queue[g] :
                       /\ queue' = [queue EXCEPT ![g] = @ \ {h}]
                       /\ IF FixDedup /\ blob[h] # "none"
                            THEN UNCHANGED <<lane, blob, inflight, stale>>   \* an empty batch
                            ELSE /\ lane' = [lane EXCEPT ![l].pc = "fetch", ![l].h = h]
                                 /\ blob' = [blob EXCEPT ![h] = "flight"]
                                 /\ inflight' = [inflight EXCEPT ![h] = @ + 1]
                                 /\ stale' = (stale \/ gen # g \/ repo # owner[g])
                       /\ UNCHANGED lanes
                ELSE /\ lane' = [lane EXCEPT ![l].pc = IF FixExit THEN "done" ELSE "exit"]
                     /\ lanes' = IF FixExit THEN [lanes EXCEPT ![g] = @ - 1] ELSE lanes
                     /\ UNCHANGED <<queue, blob, inflight, stale>>
           /\ UNCHANGED <<repo, gen, owner, hovering, since, failedSince, calls, switches, fails,
                          hovers, nextLane>>

\* Without FixExit: something awaited between the empty queue and the `finally`.
Exit(l) == /\ lane[l].pc = "exit"
           /\ lane' = [lane EXCEPT ![l].pc = "done"]
           /\ lanes' = [lanes EXCEPT ![lane[l].g] = @ - 1]
           /\ UNCHANGED <<repo, gen, owner, queue, blob, inflight, hovering, stale, since,
                          failedSince, calls, switches, fails, hovers, nextLane>>

Answer(l) == /\ lane[l].pc = "fetch"
             /\ LET h == lane[l].h IN
                /\ blob' = [blob EXCEPT ![h] = "text"]
                /\ inflight' = [inflight EXCEPT ![h] = @ - 1]
             /\ lane' = [lane EXCEPT ![l].pc = "loop", ![l].h = "none"]
             /\ UNCHANGED <<repo, gen, owner, queue, lanes, hovering, stale, since, failedSince,
                            calls, switches, fails, hovers, nextLane>>

Fail(l) == /\ lane[l].pc = "fetch" /\ fails < MaxFail
           /\ LET h == lane[l].h IN
              /\ blob' = [blob EXCEPT ![h] = "none"]
              /\ inflight' = [inflight EXCEPT ![h] = @ - 1]
              /\ failedSince' = failedSince \cup {h}
           /\ lane' = [lane EXCEPT ![l].pc = "loop", ![l].h = "none"]
           /\ fails' = fails + 1
           /\ UNCHANGED <<repo, gen, owner, queue, lanes, hovering, stale, since, calls,
                          switches, hovers, nextLane>>

Hover(h) == /\ hovers < MaxHover /\ h \in Files[repo] /\ blob[h] = "none"
            /\ blob' = [blob EXCEPT ![h] = "flight"]
            /\ inflight' = [inflight EXCEPT ![h] = @ + 1]
            /\ hovering' = hovering \cup {h} /\ hovers' = hovers + 1
            /\ UNCHANGED <<repo, gen, owner, queue, lanes, lane, stale, since, failedSince,
                           calls, switches, fails, nextLane>>

HoverDone(h) == /\ h \in hovering
                /\ blob' = [blob EXCEPT ![h] = "text"]
                /\ inflight' = [inflight EXCEPT ![h] = @ - 1]
                /\ hovering' = hovering \ {h}
                /\ UNCHANGED <<repo, gen, owner, queue, lanes, lane, stale, since, failedSince,
                               calls, switches, fails, hovers, nextLane>>

Switch(r) == /\ switches < MaxSwitches /\ r # repo
             /\ repo' = r /\ switches' = switches + 1 /\ since' = FALSE
             /\ UNCHANGED <<gen, owner, queue, lanes, lane, blob, inflight, hovering, stale,
                            failedSince, calls, fails, hovers, nextLane>>

Next == \/ Call
        \/ \E l \in Lanes : Loop(l) \/ Exit(l) \/ Answer(l) \/ Fail(l)
        \/ \E h \in Hashes : Hover(h) \/ HoverDone(h)
        \/ \E r \in Repos : Switch(r)

Spec == Init /\ [][Next]_vars

TypeOK == /\ repo \in Repos /\ gen \in Gens
          /\ blob \in [Hashes -> {"none", "flight", "text"}]
          /\ lane \in [Lanes -> [pc : {"idle", "loop", "fetch", "exit", "done"},
                                 g : Gens, h : Hashes \cup {"none"}]]

AtWork(g) == {l \in Lanes : lane[l].g = g /\ lane[l].pc \in {"loop", "fetch", "exit"}}

\* BLOB_PARALLEL lanes of a queue at most, however often it was put in order again.
LanesBound == \A g \in Gens : Cardinality(AtWork(g)) <= Parallel

\* A hash is read once at a time: a hover's, or another queue's in flight, is not read again.
OneRead == \A h \in Hashes : inflight[h] <= 1

\* A batch only of the queue the page holds, of the knowledge base it shows.
Current == ~stale

Quiet == /\ \A l \in Lanes : lane[l].pc \in {"idle", "done"}
         /\ hovering = {}

\* No hash is left behind: once all is quiet after a Call of the one shown, each is read.
Complete == (Quiet /\ since) => \A h \in Files[repo] : blob[h] = "text" \/ h \in failedSince
====
