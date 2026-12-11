# Topic taxonomy

A design, partly built: topics as files of the knowledge bases, the way the products are
(docs/ARCHITECTURE.md, "Labels and facts", the teams' **catalog**), with ids that last, so
that what people follow, link and chart stays put while the clustering keeps finding what is
new. It is built in stages (the end of this page); each stage's pull request moves what it
builds into docs/ARCHITECTURE.md and docs/STATE-MACHINES.md, with its TLA+ model where its steps
interleave, and this page keeps what is still to come. The first, the tree, is built: the files
under `areas/`, their ids by path, `status`, the compile and its moves, and follows by path are
described in docs/ARCHITECTURE.md ("Labels and facts") and docs/STATE-MACHINES.md ("Catalog
compile", docs/models/TopicMoves.tla). So is the third, following confirms: a follow of a draft
writes it confirmed, and the cron confirms the followed drafts whose write failed
(docs/STATE-MACHINES.md, "Topic confirmation", docs/models/TopicConfirm.tla).

## Why

The Topics page's topics are k-means clusters, found again every week (src/topicmap.js). They
both find what the threads are about and decide which threads are in which topic, so neither
lasts:

- **Ids.** A topic's id is its index in the newest map. Of the topics of one map, 4 to 16 have
  the same id a week later (7%), so `tq=topic:33` points at another topic within a week.
- **Membership.** A topic's threads, against the most alike topic of the next map (Jaccard):
  a median of 0.34 to 0.35 a week later, and 0.59 between two builds two hours apart from
  almost the same threads. Of the pairs of threads that were in one topic, 44% still are a week
  later. Much of that is the clustering, not the threads.
- **Names.** The namer names every map again: 14 to 18 of about 115 keep their name.
- **Products inside topics.** Cloud Manager was part of AEM Cloud Service's description until it
  became a catalog entry of its own; a topic named for it formed before Clef could say so (6
  threads of the map showed it, 132 after a relabel). Nothing proposed splitting it out.
- **Follows move.** A follow of a technology or an area catches what Clef says; a relabel after a
  catalog change moved 126 threads into one team's Cloud Manager follow and about a fifth out of
  AEM Cloud Service's, and nobody was told.

## The idea

**A file decides which threads are in a topic, and the clustering only proposes files.** Clef
asks each topic's question, as it asks each area's and each technology's today; the vectors and
k-means find what no file asks yet. A topic is identified by its path, which a rename, a merge
or a split does not break (`moved_from`, as the catalog's).

## The tree

Built (docs/ARCHITECTURE.md, "Labels and facts"): `areas/<area>.md` of type `Area`, its topics
at `areas/<area>/<topic>.md` and their parts at `areas/<area>/<topic>/<part>.md` of type `Topic`,
the id the path (`cdn/purge-and-stale-cache`), `status`, `moved_from` and `confirmed: { by, at,
via }` in the front matter, every team's tree one taxonomy. Still to come:

- **No names or text of threads in a file.** Every internal user reads every team's knowledge
  base, and not every thread: a file says what the topic is, never which customer or which
  thread. Counts live in D1, and examples are shown on the page, of the threads the viewer may
  see ("Who sees what" in AGENTS.md). The cron's drafts and the agent's reviews are held to it.
- **The channel's team's own.** Where two teams have a file of one path, Clef asks the channel's
  team's own in its channels, and the admin team's, else the first team's by name, elsewhere (as
  `techFor` does for technologies). Until Clef asks the topics (stage 2), a path is the admin
  team's file, else the first team's by name, one that is on first, everywhere.

## Status

```
                 follow (anyone)            a person
   draft ────────────────────────► confirmed ────────► retired
     │  ▲                              ▲
     │  └── the cron (a new cluster)   └── a person (Confirm, as a follow)
     │
     ├── a person (Dismiss) ──► dismissed   (kept: the cron proposes it no more)
     └── the cron (no cluster for STALE_MAPS maps, nobody follows it) ──► removed
```

The statuses are in the files, and a draft, a dismissed and a retired topic are in no follow's
catch and no inbox filter (built). A dismissed and a retired one may not be followed, and a follow
of a draft confirms it (built: below); what each does to Clef, the cron and the followers is to
come:

- **draft:** found by the cron, or written by a person who is not sure yet. Asked by Clef (below),
  shown on the Topics page, in no inbox filter and no follow.
- **confirmed:** **any follow confirms**, a person's or a team's (built: the Follow of a draft
  on the Topics page is "Follow and confirm"). An unfollow does not undo it: a topic that came and
  went with each follower would move the labels with it. The "New and proposed" section's Confirm
  (below) is to be a follow too.
- **retired:** a person's; asked no more, its labels kept, its followers told.
- **dismissed:** a person's; kept as a file so that the cron's next map, which finds the same
  cluster again, matches it and writes nothing.

A follow is of the path. A followed draft that the inbox could not write as confirmed (a 409, the
knowledge base unreachable) stays followed and is confirmed by the next cron run (built). The cron
never removes a draft somebody follows: its removal (stage 4) holds to `FOLLOWED_TOPIC` of
src/topicconfirm.js, a follow of the path itself, in the statement that decides it. The file and
the follow are in two stores, so its model has to cover a follow that lands between that statement
and the file's deletion: one whose confirmation is written first fails the deletion's conditional
write, but one whose write failed does not, so the statement has to take the path out of what may
be followed (its D1 row) before the file goes, and a compile in between puts it back.

## Which threads are in a topic

Clef, for drafts and confirmed topics alike; the vectors only find candidates.

- **Down the tree.** A thread is asked about the topics of the areas it is in, and about the
  parts of the topics it is in, a call per level: the areas as today, then their topics, then
  their parts. A thread in two areas with eight topics each is one call of 16 questions more.
- **Drafts do not touch the confirmed topics' answers.** Clef's answers move a little with the
  other questions of a call ("Labels and facts"), so the drafts are asked in calls of their own,
  after the confirmed ones, as the tech stack is asked apart from the topics. A draft is never in
  an inbox filter, a follow or the inbox's counts, only on the Topics page; and the cron proposes
  no draft whose threads are a confirmed topic's (below).
- **Kept by index** as `thread_areas` is, one row per thread and path with its probability. A
  thread that was not asked about a path has no row, and a failed call writes nothing, so the
  next label or the backfill asks again ("A failure is not an answer").
- **Backfill.** A new topic (a draft, or a confirmed one written by hand) has no answers on the
  threads from before it. A job asks the threads of its parent of the last 52 weeks only the
  questions they have no answer to, all of a thread's in one call, BACKFILL_PER_DAY threads a day
  at most and spaced out, so the queue that live labels share never backs up (as a full relabel
  did, December 2026). A backfill's call asks fewer questions than a label's, so its answers may
  differ a little from what the thread's next label says, which then wins.

## Finding topics

The cron's map is built as now, then **reconciled** with the files:

1. Each cluster is matched against every file of its area (confirmed, draft and dismissed): by
   the threads Clef put in the file's topic and the cluster's (Jaccard at MATCH or above), and,
   for a file with too few answers yet, by its centre (`topic_centres`, by path, in D1). A match
   is that topic: its centre and counts are updated, its file is not.
2. A cluster that matches nothing, and was a cluster of the map before too (two maps in a row:
   of the 119 clusters of December's map, about 20), is a candidate. Its name, and a description
   Clef can answer, come from the namer.
3. Clef is asked the candidate's question on its most typical threads and as many of its area's
   others. One that Clef does not tell apart (below CHECK on its own, or above it on the others)
   is no draft; a failed check is asked again next week, not refused.
4. The draft is written to the knowledge base of the team most of its threads are filed under
   (distributed), under its area, as the inbox (`generated: { by: inbox:topics }`). A path that
   another team's tree has is a match, never a second file.

A cluster that is one concern's (src/topicmap.js `areaTopics`) is routed instead of dissolved:

- **one product's:** a draft Feature under that product in `products/` of the team whose catalog
  has it, asked only where the product shows, as a draft topic is asked only in its area;
- **one team's:** a draft in that team's knowledge base;
- **one customer's:** dissolved, as today (it is the customer's knowledge base's to say).

## Splitting

A confirmed topic with more than SPLIT_SHARE of its parent's threads, or more than SPLIT_THREADS
in 26 weeks, or whose threads are far apart (low cohesion), has its threads clustered into two to
four parts, with several seeds. When the parts are the same with every seed, apart from each
other, of two customers or more each and none one customer's, each is a draft under the topic's
path. A split adds parts and moves nothing: a follow of the topic covers its parts, as a follow of
an area covers its topics. The same runs over the catalog: a technology with as many threads gets
draft Features (Edge Delivery, about 950 threads, first).

## The knowledge-base agent reviews what the cron wrote

Every file the cron writes (a draft, a split's parts, a draft removed, a routed Feature) starts a
**review** by the agent of the knowledge base it is in (`kb:<team>:`), in a session of its own, as
a dream does for a customer's (src/dreams.js):

- A row of `topic_reviews` (repository, path, the commit, what the cron did) is written before
  the agent is asked, so a change is reviewed once; an unsubmitted row is asked again by the
  next cron run, a submitted one where it stands, and one open for MAX_REVIEW_MS ends as timeout.
- The agent reads the draft, the topic's threads it may read, the tree around it and the
  catalog, and may change the draft: its title, its description (what Clef is asked), its place
  in the tree, or a merge into a draft beside it. Its session may write drafts only, of that
  knowledge base only (a pin, as a dream's): never a confirmed topic, never a status. Today no
  agent writes under `areas/`; a review is the one exception.
- What it changed is a commit of its own and a line on the Topics page beside the draft ("The
  agent changed the question", with a link to the commit). Its writes are no cron writes, so they
  start no review.
- At most REVIEWS_PER_RUN reviews start per cron run, so a map that writes twenty drafts spreads
  them out.

## Renames, merges and follows

- **Moves** are built (`topic_moves`, which rewrites the follows and `thread_areas` of an old
  path once; a merge's file lists both old paths, so its followers are both topics'). Still to
  come: a move rewrites the centres (`topic_centres`) and the addresses (`tq=topic:…`) too.
- **Deleting.** A file of a followed topic is not deleted until its followers are moved or told.
  Today an area with topics under it in its knowledge base is not deleted on the Topics page, and
  a deleted topic leaves its follows pointing at nothing, which the compile logs (`action:
  'gone'`).
- **What a follow catches.** After a compile or a relabel, each followed path and technology gets
  what it gained and lost, counted, and a team whose follow moved by more than a tenth is told in
  its inbox.

## The Topics page

- **New and proposed**, a section of its own: the drafts, the splits proposed, the Features
  proposed and the drafts alike enough to merge, each with its threads, customers, sparkline,
  Clef's check, the agent's review and examples the viewer may see; Confirm (a follow), Rename,
  Move under, Merge into, Dismiss. Anyone internal confirms; the admin team and the team's
  managers do the rest, as they change areas today.
- **The map and the trends** read the tree: a bubble per topic by path, the same place a week
  later, `tq=topic:cdn/purge-and-stale-cache` the same line. The trends count Clef's answers, and
  a week's chart shows what was born, split, merged or retired.

## State machines and models

Each comes with its stage, its model and a `Broken` configuration that fails:

- **TopicLifecycle.tla:** the cron's reconcile and a stale draft's removal, with
  TopicConfirm.tla's follows, confirmations and dismissal (built), all on one file with
  conditional writes (the blob each started from). Promises: a followed topic is never removed; a
  dismissed one is never proposed again; no path is two topics. `Broken`: the removal not checking
  follows.
- **TopicReview.tla:** as DreamStart: one review per change, asked again until it is in, and a
  review that writes nothing but drafts.
- **TopicBackfill.tla:** answers asked per thread and path, a failed call keeping nothing, a
  label and a backfill at once never leaving a path asked without its answer.

## Stages

1. **The tree** (built). Nested `areas/`, `Topic` and `status`, ids by path, federation, follows
   by path (of kind `area`, the follows of today, whose targets are the tree's top level; a
   follow of a path catches the topics under it), `topic_moves`, the compile's report of
   orphaned topics and of follows whose target is gone.
2. **Clef down the tree.** The confirmed topics' calls and the drafts' calls, the answers by
   index (rows of `thread_areas` by path, which the follows already catch), the channel's team's
   own file of a path, the backfill.
3. **Following confirms** (built). The confirmation write, the cron's retry of followed drafts.
4. **Drafts from the cron.** Reconcile, the check, distributed writes, routing, stale removal.
5. **Reviews.** `topic_reviews`, the agent's session and its pin.
6. **Splitting**, of topics and of the catalog.
7. **The page**, and the map and trends on the tree.
