# Topic taxonomy

A design, built: topics as files of the knowledge bases, the way the products are
(docs/ARCHITECTURE.md, "Labels and facts", the teams' **catalog**), with ids that last, so
that what people follow, link and chart stays put while the clustering keeps finding what is
new. It is built in stages (the end of this page); each stage's pull request moves what it
builds into docs/ARCHITECTURE.md and docs/STATE-MACHINES.md, with its TLA+ model where its steps
interleave, and this page keeps what is still to come. All seven are built: the tree (the
files under `areas/`, their ids by path, `status`, the compile and its moves, and follows by
path), Clef down the tree (which threads are in a topic, and the backfill), following confirms
(a follow of a draft writes it confirmed, and the cron confirms the followed drafts whose write
failed), drafts from the cron (the reconcile of each map with the files, Clef's check, the
drafts written and routed, and the stale ones removed), the knowledge-base agent's review of
each draft the cron wrote (a session of its own, pinned to the inbox's drafts) and splitting (big
topics' parts written as drafts under them, and the catalog's proposed), and the Topics page on
the tree (New and proposed, and the map and the trends by path, with the taxonomy's marks),
described in docs/ARCHITECTURE.md ("Labels and facts", "Topic maps", "Trends") and
docs/STATE-MACHINES.md ("Catalog compile",
docs/models/TopicMoves.tla; "Topic answers", docs/models/TopicBackfill.tla; "Topic
confirmation", docs/models/TopicConfirm.tla; "Topic drafts", docs/models/TopicDrafts.tla;
"Topic review", docs/models/TopicReview.tla; "Topic splits", docs/models/TopicSplit.tla). The
balance engine's proposals (below, "Balance") came after them ("Topic balance",
docs/models/TopicBalance.tla).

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
  description and a line, the counts in `topic_centres`), and so are the agent's reviews (built:
  its prompt says so, and its kb_write refuses a title or description that names a customer of
  the topic's threads). A person's file is not checked yet.

## Status

```
                 follow (anyone)            a person
   draft ────────────────────────► confirmed ────────► retired
     │  ▲                              ▲
     │  └── the cron (a new cluster)   └── a person (Confirm, without a follow)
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
  own drafts that nobody changed: a person's draft is theirs to dismiss (built; the agent's
  review keeps a draft the cron's, `generated: { by: inbox:topics }`, so it is removed as one).
- **confirmed:** **any follow confirms**, a person's or a team's (built: the Follow of a draft
  on the Topics page is "Follow and confirm"). An unfollow does not undo it: a topic that came and
  went with each follower would move the labels with it. Who changes the team's areas (the admin
  team, its managers) also has a Confirm in "New and proposed" (below), which confirms without a
  follow (built: `via: page`, only over a draft).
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
limits; and the order, by coverage (src/topiccoverage.js): how much of each area its confirmed
topics cover, shown on the Topics page, and the candidates of the areas with the most threads
left uncovered named, checked and written first, splits too, within the same caps; and which
team's knowledge base a draft goes to, Clef's to say of the topic's title and question against
what each team says it does (src/topicteams.js, "Which team"), the team most of its threads are
filed under only the tiebreak and the prior. Still to come:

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
  more: the tree would need a fourth level, or the part to move up beside its topic. The balance
  (below) proposes splitting it into parts beside it, for a person to decide.

## Balance

Built (src/topicbalance.js, migration `topic_balance`; docs/STATE-MACHINES.md, "Topic balance";
docs/models/TopicBalance.tla): proposals that move each level of the tree toward OPTIMUM (12)
items of even size, after each map's split, in its job. A level is a parent and its confirmed
items: the areas, an area's topics, a topic's parts. Each is counted by Clef's answers of the
map's threads of the last SPLIT_WEEKS weeks, as the split counts them.

```
target    t = N / 12                    N the parent's threads (the areas: all those in one)
pressure  P = (n - 12) / (n + 12)       n the items of the level: 0 at 12, ±1/3 at 24 or 6
split     σ = log2(s / t) - LEAN · P    an item of s threads
merge     μ = log2(t / s) + LEAN · P    siblings of s threads together
cost      C = cv² + log2(max(n, 1) / 12)²
```

An item is split at σ ≥ SPLIT_AT (1), or when it is spread out (cohesion below SPLIT_COHESION)
at σ ≥ 0; two to MAX_MERGE (4) siblings are merged at μ ≥ MERGE_AT (1) when they are alike: Clef
puts ALIKE_SHARED (0.4) of the smaller's threads in the other too (once it has ALIKE_MIN, 5), or
their centres are ALIKE_NEAR (0.6, cosine in the map's space) or nearer. Every proposal must also
lower the level's cost C, and carries the level's evenness before and after it (`{ n, cv, gini,
cost }`). Why so:

- **Doublings.** Sizes are compared as log2, as the count is: an item twice the target is as far
  off as one at half of it, and the cost weighs the sizes' spread (cv²) and the count's distance
  from twelve (in doublings, squared) alike. A split whose parts make the sizes more uneven than it
  brings the count nearer twelve lowers no cost, and is none.
- **The pressure.** P is symmetric (24 items push toward merges as hard as 6 toward splits) and
  bounded (one item or fifty is pushed hard, not without end). LEAN (2) is how many doublings of
  size the count is worth at most: at 24 items a split needs an item 3.2 times the target, at
  twelve twice, at six 1.26 times; a merge at twelve needs the siblings together at half the
  target, at 24 at 0.8 of it, at 36 at the target. The more items, the harder it pushes toward
  merges; the fewer, toward splits.
- **Alike.** Below mergeSuggestions' SHARED_MATCH (0.7: duplicates, merged whatever their size)
  and near the 0.5 every other pair of confirmed topics was below in December 2026; below APART
  (0.7) and CENTRE_MATCH (0.8): topics the map keeps apart, but near enough to live as one when
  both are small.
- **Twelve.** About as many items as a reader takes in at a glance, the size the Topics page's
  sidebar and a follower's list stay readable at; production's 17 areas (December 2026) are near
  it, so the top of the tree is pushed only a little (P = 0.17).

What it proposes (`topic_balance`, `balance` in GET /api/topics/proposed), for review only:

- **`merge`**: small, alike siblings into the biggest of them, at every level.
- **`split`**: an area into areas beside it, or a part into parts beside it, its parts
  src/topicsplit.js `splitParts`' (the split's own of an area). An area's would be draft areas,
  which do not exist (Clef asks no draft at the top of the tree); a part has no level under it.
- **`split-area`**: an area with FEW_TOPICS (6) confirmed topics or fewer, broken up by its
  sub-topic clusters: the threads none of its topics has, split into parts that would be topics.
- **A topic** is split into parts under it by today's split, as before, its SPLIT_SHARE and
  SPLIT_THREADS multiplied by 2^(LEAN · P) of its siblings (`leanOf`: 0.43 among three topics, 1
  among twelve, 1.59 among 24): the more topics beside it, the bigger it must be to split.

A proposal is `proposed` once two maps in a row make it (its key; a split's every part at MATCH
with one of the map before's), nobody dismissed it and no split or merge of its paths is open; the
prepared decisions' cron then has its agent prepare it, and the page shows it `ready`. Only the
newest balanced map's proposals stand (`topic_balance_runs`): a map that proposes nothing makes
the older ones `stale`. A person
dismisses it for good (POST /api/topics/balance/dismiss), who may change the areas of every team
with a file of its paths (a merge of two teams' topics, both). The constants are reasoned from the
split's and the merges' measurements, not fitted: a dry run on a made-up tree is
`node scripts/topic-balance-dryrun.mjs`. Still to come:

- **Writing them.** An area's merge or split needs draft areas (Clef asking drafts at the top of
  the tree); a topic's merge is the page's Merge into, which the prepared change could start.
- **Measured constants.** Run on production's maps, as `npm run topics:splits` measured the split.

## The knowledge-base agent reviews what the cron wrote

Built (docs/ARCHITECTURE.md, "Labels and facts"; src/topicreviews.js, src/agent/topicreview.js):
each draft the cron writes is reviewed once by its knowledge base's agent, in a session pinned to
the inbox's drafts under kb-team's `areas/`, its change a commit of its own on the review's row
and beside the draft on the Topics page. Still to come:

- **A split's parts** (stage 6) are reviewed as drafts are, when they are rows of `topic_writes`
  of another action than `remove`: the review starts from every one but a removal.
- **A routed Feature** (one product's cluster) is no file yet ("Finding topics"): once the catalog
  has drafts, its review needs the pin to take draft Features under `products/` too, and kbwrite's
  `review` the same checks there.
- **A review of a person's draft**, asked for on the Topics page, would need its own stamp: the
  pin takes only the inbox's drafts, so that the review keeps them the cron's.

The agent also prepares what a person decides (built: src/topicdecisions.js,
src/agent/topicdecision.js; docs/STATE-MACHINES.md, "Topic decisions"): each catalog proposal and
each of the balance engine's, in a session that reads only, its suggested change kept beside the
proposal for a person to apply (a catalog's Feature, or a Feature made a Product) or dismiss.

## Renames, merges and follows

- **Moves** are built (`topic_moves`, which rewrites the follows and `thread_areas` of an old
  path once; a merge's file lists both old paths, so its followers are both topics'), and a move
  or a merge on the Topics page (Move under, Merge into) and a review's take the centre
  (`topic_centres`) and Clef's check with them. A merge into another knowledge base's topic is
  built too: two writes, the merged file deleted first, so that the target's compile moves the
  follows and Clef's answers (docs/STATE-MACHINES.md, "Topic merges"; docs/models/TopicMerge.tla),
  and New and proposed suggests merging two confirmed topics as well as a draft (by the share of
  the smaller's threads Clef puts in both). So is a move to another team's knowledge base at the
  same path, where Clef would put a topic there (Move to <team>, the same two writes in the same
  order, on the same row: docs/models/TopicMerge.tla `Transfer`). Still to come: a move written in the editor, or
  pushed from outside, leaves the centre at the old path (the compile could move it with the
  rest); and an address of an old path (`tq=topic:cdn/old`) is not read through `topic_moves`
  as an old cluster's number is, so it shows nothing.
- **Deleting.** A file of a followed topic is not deleted until its followers are moved or told.
  Today an area with topics under it in its knowledge base is not deleted on the Topics page, and
  a deleted topic leaves its follows pointing at nothing, which the compile logs (`action:
  'gone'`) and the daily count of what follows catch reports to the teams that follow it
  (docs/ARCHITECTURE.md, "What a follow catches").
- **What a follow catches** is built: each followed technology and area is counted daily, and a
  team whose follow moved by more than a tenth, or whose target is gone, is told in its inbox
  (docs/ARCHITECTURE.md). A path of the tree is counted as an area is, by the same predicate the
  inbox uses, so a follow of a topic covering its parts counts them too.

## The Topics page

Built (docs/ARCHITECTURE.md, "Topic maps", "Trends"; src/topicpage.js, ui/topicnew.js): New and
proposed, the panel's Review tab, each item a decision ready or still gathering data
(`decisionOf`) (the drafts, the splits with their parts, the topics alike enough to merge and the
catalog's proposals, with their counts, sparklines, Clef's check, the agent's review and examples
the viewer may see, and Confirm, Rename, Move under, Merge into and Dismiss), the map and the trends
by path (the clusters a toggle away), the addresses of the clusters from before read as the files
they matched, and the chart's marks of the taxonomy's changes. Still to come:

- **Topics in the counts.** A customer's overview names an area's confirmed topics inside its row,
  and nothing else counts them: the teams' overviews and the follow suggestions stay on the areas,
  because the follow model (ui/rank.js `MODEL`) was fitted on the areas' signals. Topics join
  them when the model is fitted again on signals with topics, in a change that says so, and a
  topic is then suggested as an area is.
- **The map's threads** are every internal user's, as the inbox's are (src/shares.js `maySee`),
  and its panel lists them by title, as before the tree, those of an individual channel too; New
  and proposed quotes one of those only to who may work it. The panel should hold to that rule.

## State machines and models

Each comes with its stage, its model and a `Broken` configuration that fails:

- **TopicDrafts.tla** (built, stage 4): the reconcile, two cron runs' writes, a follow and its
  confirmation, a dismissal, compiles and the removal. A followed topic is never removed, a
  dismissed one never proposed again, and one file stands for a cluster.
- **TopicSplit.tla** (built, stage 6): the maps' splits of a topic, two cron runs' writes of
  their parts, a person confirming or dismissing one, compiles. One split's parts at a time, and
  none after a person dismissed its split.
- **TopicReview.tla** (built, stage 5): as DreamStart: one review per change, asked again until
  it is in, and a session that writes nothing but drafts, a confirmation between its read and its
  write refused.
- **TopicMerge.tla** (built, after stage 7): a merge into another knowledge base's topic, its two
  writes and their compiles, an older commit's compile, a follow and the merge asked again.
  Nothing is left under the old path once the merge is done, and its threads keep their rows
  until the target lists it.
- **TopicBalance.tla** (built, after stage 7): the balance's proposals map after map, two maps'
  jobs at once, a job delivered again, a dismissal, a split of its paths opening. None proposed
  once dismissed or while a split of its paths is open, none before two maps made it, and none
  of an older map once a newer one balanced.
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
5. **Reviews** (built). `topic_reviews`, the agent's session and its pin, started from the rows
   of `topic_writes` that wrote a draft, the stale answers of a changed question reset.
6. **Splitting** (built), of topics (their parts drafts under them) and of the catalog (its parts
   proposed Features, until the catalog has drafts).
7. **The page** (built), and the map and trends on the tree: New and proposed, the bubbles and
   the lines by path, the old addresses, the taxonomy's marks.
