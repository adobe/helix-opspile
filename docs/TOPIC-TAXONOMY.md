# Topic taxonomy

A design, partly built: topics as files of the knowledge bases, the way the products are
(docs/ARCHITECTURE.md, "Labels and facts", the teams' **catalog**), with ids that last, so
that what people follow, link and chart stays put while the clustering keeps finding what is
new. It is built in stages (the end of this page); each stage's pull request moves what it
builds into docs/ARCHITECTURE.md and docs/STATE-MACHINES.md, with its TLA+ model where its steps
interleave, and this page keeps what is still to come. The first four are built: the tree (the
files under `areas/`, their ids by path, `status`, the compile and its moves, and follows by
path), Clef down the tree (which threads are in a topic, and the backfill), following confirms
(a follow of a draft writes it confirmed, and the cron confirms the followed drafts whose write
failed) and drafts from the cron (the reconcile of each map with the files, Clef's check, the
drafts written and routed, and the stale ones removed), and so is the sixth, splitting (big
topics' parts written as drafts under them, and the catalog's proposed), described in
docs/ARCHITECTURE.md ("Labels and facts") and docs/STATE-MACHINES.md ("Catalog compile",
docs/models/TopicMoves.tla; "Topic answers", docs/models/TopicBackfill.tla; "Topic confirmation",
docs/models/TopicConfirm.tla; "Topic drafts", docs/models/TopicDrafts.tla; "Topic splits",
docs/models/TopicSplit.tla).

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
via }` in the front matter, every team's tree one taxonomy; where two teams have a file of one
path, Clef asks the channel's team's own in its channels, and the admin team's, else the first
team's by name, elsewhere, while what a path counts as (its status, its name) is the admin team's
file, else the first team's by name, one that is on first, everywhere. Still to come:

- **No names or text of threads in a file.** Every internal user reads every team's knowledge
  base, and not every thread: a file says what the topic is, never which customer or which
  thread. Counts live in D1, and examples are shown on the page, of the threads the viewer may
  see ("Who sees what" in AGENTS.md). The cron's drafts are held to it (built: a title, a
  description and a line, the counts in `topic_centres`); the agent's reviews are to be.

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
catch and no inbox filter; a dismissed and a retired one may not be followed, and a follow of a
draft confirms it (below); Clef asks a draft in calls of its own and asks no dismissed or retired
one (built); the cron writes drafts and removes its own stale ones, and its reconcile matches a
dismissed draft so that it proposes its cluster no more (built). What is still to come:

- **draft:** found by the cron (built), or written by a person who is not sure yet. Asked by Clef
  (built), shown on the Topics page, in no inbox filter and no follow. The cron removes only its
  own drafts that nobody changed: a person's draft is theirs to dismiss.
- **confirmed:** **any follow confirms**, a person's or a team's (built: the Follow of a draft
  on the Topics page is "Follow and confirm"). An unfollow does not undo it: a topic that came and
  went with each follower would move the labels with it. The "New and proposed" section's Confirm
  (below) is to be a follow too.
- **retired:** a person's; asked no more, its labels kept, its followers told.
- **dismissed:** a person's; kept as a file so that the cron's next map, which finds the same
  cluster again, matches it and writes nothing (built, by the centre the cron kept of it: a
  dismissed draft a person wrote has none, and is matched only by its old answers).

A follow is of the path. A followed draft that the inbox could not write as confirmed (a 409, the
knowledge base unreachable) stays followed and is confirmed by the next cron run (built). The cron
never removes a draft somebody follows (built): the statement that decides the removal holds to
`FOLLOWED_TOPIC` and takes the path out of what may be followed before the file goes, in a row of
its own (`topic_centres.removing`) rather than the path's compiled row, which a compile in between
would put back (docs/models/TopicDrafts.tla, `BrokenRow`).

## Which threads are in a topic

Built (docs/ARCHITECTURE.md, "Labels and facts"): Clef down the tree, the confirmed topics' calls
apart from the drafts', the answers by index (`labels.subtopics`, rows of `thread_areas` by path,
which the follows catch), the channel's team's own file of a path, and the backfill. The vectors
only find candidates, and the cron proposes no draft whose threads are a topic's already (built:
the reconcile's match, and COVERED for a cluster inside a broad topic).

## Finding topics

Built (docs/ARCHITECTURE.md, "Labels and facts"; src/topicdrafts.js): the reconcile, the
candidates, Clef's check, the distributed writes, the routing of one team's cluster, and the
limits. Still to come:

- **One product's cluster** is kept as a proposal (`topic_candidates`, `proposed`, its product in
  `target`) and not written: the catalog has no `status`, a Feature is asked in every channel at
  once, and a first Feature under a Product makes the Product a group that is not asked
  (src/catalog.js `compileCatalog`). Writing one needs the catalog's drafts first: `status: draft`
  on a Feature, asked in calls of its own and only of threads that show its Product (as a draft
  topic is asked only of its area's), and a Product with only draft Features still asked. Then the
  writer takes these as it takes a team's.
- **The threads in no area** make clusters no file is under, and Clef asks no draft area: a draft
  area needs Clef to ask drafts at the top of the tree, in a call of their own.

## Splitting

Built (docs/ARCHITECTURE.md, "Labels and facts"; src/topicsplit.js): the areas and topics that
are too big or too spread out split into drafts under them, and the catalog's technologies into
proposed Features (`topic_candidates`, kind `feature`). Still to come:

- **Draft Features.** A technology's parts are proposals until the catalog has drafts (above,
  "One product's cluster"); then the writer takes them as it takes a topic's. A Feature, as Edge
  Delivery is, has no level under it: its parts are Features beside it, or it becomes a Product
  of its own (`moved_from`), which a person decides on the page.
- **Splits at the third level.** A part has no level under it, so a part that grows is split no
  more: the tree would need a fourth level, or the part to move up beside its topic.

## The knowledge-base agent reviews what the cron wrote

Every file the cron writes (a draft, a split's parts, a draft removed, a routed Feature) starts a
**review** by the agent of the knowledge base it is in (`kb:<team>:`), in a session of its own, as
a dream does for a customer's (src/dreams.js). What the cron wrote or removed is recorded already
(stage 4): a row of `topic_writes` each (team, path, `draft` or `remove`, the map, the commit),
written before the file and done after it (`done_at`), read with src/topicdrafts.js `cronWrites`.
A review edits the draft as `generated.by` its agent, which leaves it no draft of the inbox's: the
cron then removes it no more, so the review has to keep `inbox:topics` or the removal has to read
`topic_writes` instead.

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

- **TopicDrafts.tla** (built, stage 4): the reconcile, two cron runs' writes, a follow and its
  confirmation, a dismissal, compiles and the removal. A followed topic is never removed, a
  dismissed one never proposed again, and one file stands for a cluster.
- **TopicSplit.tla** (built, stage 6): the maps' splits of a topic, two cron runs' writes of
  their parts, a person confirming or dismissing one, compiles. One split's parts at a time, and
  none after a person dismissed its split.
- **TopicReview.tla:** as DreamStart: one review per change, asked again until it is in, and a
  review that writes nothing but drafts.
- **TopicBackfill.tla** (built, stage 2): answers asked per thread and path, a failed call
  keeping nothing, a label and a backfill at once never leaving a path asked without its answer.

## Stages

1. **The tree** (built). Nested `areas/`, `Topic` and `status`, ids by path, federation, follows
   by path (of kind `area`, the follows of today, whose targets are the tree's top level; a
   follow of a path catches the topics under it), `topic_moves`, the compile's report of
   orphaned topics and of follows whose target is gone.
2. **Clef down the tree** (built). The confirmed topics' calls and the drafts' calls, the answers
   by index (`labels.subtopics`, rows of `thread_areas` by path, which the follows already catch),
   the channel's team's own file of a path, the backfill.
3. **Following confirms** (built). The confirmation write, the cron's retry of followed drafts.
4. **Drafts from the cron** (built). Reconcile, the check, distributed writes, routing (one
   product's cluster proposed, not written: above), stale removal.
5. **Reviews.** `topic_reviews`, the agent's session and its pin, started from the rows of
   `topic_writes` (src/topicdrafts.js `cronWrites`: each file the cron wrote or removed, done).
6. **Splitting** (built), of topics (their parts drafts under them) and of the catalog (its parts
   proposed Features, until the catalog has drafts).
7. **The page**, and the map and trends on the tree.
