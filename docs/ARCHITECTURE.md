# helix-opspile architecture

opspile is a unified inbox for an ops team. It ingests every channel the team works in on
**Slack**, **Microsoft Teams** and **Discord**, and those of its own **customer portal** (for
customers who can use none of the three with Adobe), keeps the threads in **Cloudflare R2**, and
tracks read/unread state per person and per team, so that you can see which threads somebody
else has already seen and you have not.

It follows the spirit of [klickhaus](https://github.com/adobe/klickhaus): a small static UI in
plain JavaScript, fed by separate ingestion services, with the data store doing the heavy
lifting.

Everything runs on Cloudflare (Workers, R2, D1, Durable Objects, Workers AI, Vectorize,
Artifacts, AI Gateway) in a single account; thread agents use Claude by default, or a model
under comparison, on Amazon Bedrock through AI Gateway.

## The four piles

```mermaid
flowchart LR
  S[Slack Events API] --> R
  T[Microsoft Graph<br/>change notifications] --> R
  D[Discord REST API<br/>polled every minute] --> R
  P[Customer portal<br/>its own Worker, its events] --> R
  B[Backfill from history APIs] --> R
  R[(1. raw events<br/>R2, append-only)] --> C
  C[(2. channel folders<br/>R2, one file per message)] --> I
  C <--> K[(3. knowledge bases<br/>Artifacts, one repo per org / team)]
  I[(4. fast index<br/>D1 + Durable Objects)] --> UI[opspile UI]
  UI -- read events --> I
```

Each pile is derived from the one before it. Pile 2 never talks to the platforms directly,
so it, and everything after it, can be rebuilt by replaying pile 1.

### 1. Raw events

One R2 bucket, append-only, holding events exactly as the platform API delivered them. When
Slack or Microsoft add fields, we keep them; normalization happens downstream. The one
exception is credentials: Slack's deprecated verification `token` and Graph's `clientState`
are removed before an event is stored.

```
<source>/<tenant>/<channel>/<yyyy>/<mm>/<dd>/<eventTs>-<eventId>.json
```

- The key is derived from the platform's event id, so redelivered events (Slack retries with
  the same `event_id`, Graph may notify twice) overwrite themselves. Ingestion is idempotent.
- **Slack** delivers edits as `message_changed` (with the full new message), deletions as
  `message_deleted`, and reactions as separate events. All of them are stored. A file uploaded
  to a Slack Connect channel arrives as a stub (`file_access: check_file_info`: an id and a file
  type, no name or link); the normalizer looks it up once with `files.info` and keeps the
  answer here, next to the channel's events, as `slack/<tenant>/<channel>/files/<file id>.json`
  (`{ type: 'file_info', file }`, without `shares`, which quotes other channels), so a replay
  asks Slack nothing. It is not an event and is skipped. A file Slack does not show the app is
  not kept, and the message says a file of that type is there.
- **Teams** change notifications usually carry only the resource path. We store the
  notification and the message we then fetch as two objects. Graph notifications have no
  event id, so a notification is keyed by its own hash (`notification-<sha256>.json`), and a
  fetched message by its version (`<lastModified ms>-<messageId>.json`). The notification's
  `resource` names the message; the message's metadata names the notification.
  A deleted channel message cannot be fetched (Graph answers 404), so its `deleted`
  notification is all pile 1 has of the deletion: the normalizer files it as the message's
  tombstone (`normalizeTeams`), timed when the notification was received (the object's
  `receivedAt`), and skips every other notification, whose message it files from the fetched copy.
  The files of a Teams message are kept here too, as bytes: the images pasted into it (hosted
  contents, fetched with the app's Graph token) and the files attached to it (SharePoint or
  OneDrive links, fetched through Graph's `/shares` with `Files.Read.All`), under
  `teams/<tenant>/<team>/<channel>/files/<sha256 of the URL>` with their content type and name
  (`src/teamsfiles.js`). The normalizer copies them when it first sees the message; the message
  keeps the platform's link, and an image attached as a file is shown where Teams shows it. The
  inbox's media proxy serves the copies, only to those who may see the message's thread
  (SharePoint files only from there, since the app could read any of them), and agents' `read_file` reads them. They are not events and are skipped;
  one Graph does not hand over is not kept, and the file stays a link.
- **Discord** is polled (see [Ingestion](#ingestion)): one Durable Object (`DiscordPoller`)
  stores each state of a message it reads (new, edited, other reactions) and each deletion it
  finds as an envelope `{ t, via, guild, d, thread?, root?, reactions?, at? }`. `d` is what
  Discord sent; around it is what only the poller knew at the time: the thread a message was
  posted in (Discord names just the thread's channel id), the conversation an inline reply
  belongs to, who reacted (messages carry counts only) and since when the poller has seen each
  reaction, and when it found a message gone. Keys are `<message id>-<hash of the envelope>`
  and `<message id>-delete`, so the same state read twice shares a key.
- **The customer portal** (see [Customer portal](#customer-portal)) is a Worker of this
  repository, so its events say what the normalizer needs: `{ portal, seq, at, type, domain,
  channel, author, message | reaction | lobby }` (`src/portal/events.js`), a message as it is now
  (`rev` counts its edits and its deletion), with its files, whom it mentions, its channel's
  name and its author's name, mail address and picture. They are stored as they arrive, under `portal/<domain>/<channel, or
  _lobby>/<yyyy>/<mm>/<dd>/<event ms>-<portal>-<seq>.json`: `seq` is the event's number in the
  portal's outbox, so one delivered twice is one object, and `domain`, the customer's mail
  domain, is the tenant.
- Backfill pages from the history APIs land here too, marked `via: backfill` (Discord's:
  `via: history`; the portal's, which tells of a thread again when asked: `via: resend`).
  The history import's land here as `via: import` (Slack's under `<ts>-import.json`), which the
  normalizer reads from the object's metadata, so a replay files them the same way (see
  "History import").

### 2. Channel folders

```
channels/<org>/<team>/<source>-<channelId>/<rootId>/<messageId>.md
```

Every channel belongs to one **org** (a customer, a partner or a vendor) and one **team** (the
ops team that owns it). A customer portal channel may be **individual** (see "Individual
channels" under "Customer portal"): each of its customers is their own, under the one org. The mapping is a small rules engine over rows in D1: each rule matches the
channel id, the channel name, the Teams team name or a Slack Connect team id with a regular
expression, and sets the team, the org or the kind (`channel`, `alert`, `ignore`); the lowest
priority wins. Naming conventions (`aem-<customer>` exists on both platforms) are rules, and
so are the overrides for vendor channels, alert channels and irregular names. Channels that
no rule matches are filed under `_unassigned`. A **manual assignment** of one channel is a
rule too: its `channel_id`, priority 10. A **follow rule** (target `follow`) files nothing: it
shares every channel it matches with its team (see "Shared channels"). Two teams' rules that
match the same channel are a **rule conflict** (`src/ruleconflicts.js`), which the admin team
settles in its inbox, where it is a thread ("Requests as threads"): either team files the channels both match, the other rule's pattern
leaves the winner's out (`^(?!winner)loser`), and the other team may follow them (a follow rule
of `^(?=winner)loser`); or the conflict is kept as meant. Manual assignments are never in a
conflict: they settle one for a channel, so a channel one of them decides is in none. Two rules of
one team against the same rule of another's, the one's channels among the other's (`^aem-edge-`
beside `^aem-edge`, both inside `^aem-`), are one conflict, both rules on their team's side: the
other team winning rewrites them both.

**Shared channels.** A channel can be in several teams' inboxes, but it is filed under one team,
its first: the rules pick it, and its folders, thread rows (`threads.team`), knowledge base and
agents are that team's. The other teams follow it through `channel_teams` (source, channel id,
team): the channel's threads are in their inboxes, and their members read, reply, react, resolve
and draft there; read state in a thread is that of the team it is looked at from. Adding a team
to a channel moves the channel only for its first team, when the admin team (or nobody) holds
it; added to a channel another team holds, the new team shares it and nothing moves. Handing a
channel back to the admin team is always a move. Which team a shared channel is filed under can
be swapped (`POST /api/admin/swap`, **Make primary** on the sharing team's page, for the admin team
and whoever manages both teams): the channel moves to the team it was shared with, by hand, and its
former team shares it. The shares are configuration, like the rules, so a replay of pile 1 keeps
them. A follow rule's shares are rows here too (`added_by` `rule:<id>`, `src/followrules.js`):
written after every rule change and on the cron, taken away once the rule no longer matches, and
not removed by hand.

**Following.** One concept, everywhere (`src/following.js`, `ui/follow.js`): who (you, or a team
you may act for: one you manage, any team but the holding ones for the admin team), what (follow, or
mute) and what of: a product (`tech`), a topic (`area`), a customer (`org`), a person (`person`; a
customer's person, who is none of D1, by their platform account, `account`) or a thread (`thread`).
A team follows products, topics and customers, never a person or a thread; a mute is always your
own, and only of a customer. Wherever one of these is shown (a thread's header, its tech stack and
topics, a person's and a customer's card, a team's overview, a customer's page and its topics and
people, the Topics page, the suggestions) it has the same Follow
button, Follow / Following, for you; for whoever may follow for a team its chevron opens who follows
it, you and each of those teams, to check or uncheck. Only teams you are on show as following it,
in the chevron's count and its list (the admin team finds the others by name); on a team's page the
chevron is you and that team only, and its count is what says the team follows it. A customer has a
Mute beside it. Following a customer and muting it are one or the other: following it lifts the
mute, muting it ends the follow.
A mute lifts itself once you act on the customer: a message of yours in any of its threads after it
(`mutedOrgs` in `src/standing.js`); nobody else's message, a mention of you, or what you follow does
not bring it back. `GET /api/follows` (and `/api/me`'s `follows`) is one state for every page, with
the names of what is in it; `PUT /api/follows` takes every change, `team` for a team's. Your menu's
Following lists what you follow and mute, on every page.

**Following technologies.** A team follows technologies of the tech stack (`team_follows`, migration
0072; its managers and the admin team pick them on its page, `PUT /api/admin/follows`), and so does a
person (`person_follows`; from a thread's tech stack dropdown, or the Following section of their menu,
`PUT /api/follows`); a follow is written only while its id is a technology of the tech stack as
the insert runs, so a compile that moved it meanwhile leaves no follow of an id nobody has
(docs/models/CatalogMoves.tla). A thread that shows one is in the team's inbox, or the person's
personal view, whichever team its channel is filed under, and they work it there as a shared
channel's: read, reply, react, resolve, draft, search, live updates, notifications, the MCP
server. What a thread shows is its own label's (`labels.tech`: what Clef is sure of, and what the
rules detected), not its channel's or its customer's, so a team that follows Experience Workspace
gets the threads about it, not every thread of a customer that uses it; and an inbox entry shows
what any of its members does.
Conversations only: an alert channel's threads are followed by none. Anyone who may sign in
follows, on an ops team or not: someone who signed in from `SIGNIN_DOMAINS` on no team follows as a
team's member does, and their follows are how threads come into their personal view. What a follow
opens is only ever worked out for someone signed in; the portal's "how many listen"
(`entryFollowers`) leaves out those who may no longer sign in. A follow lets one reply where the
platform decides who posts, as themselves on Slack and Teams (the platform refuses one who is not in
the channel); not in the customer portal, nor as the app, which take the inbox's word: there a
person's follow alone is not enough (`mayPost`, `mayReply` in `src/shares.js`; `can_post` on
`GET /api/thread`). Nothing is filed anew: the
channel stays under its team, with its shares, and a following team cannot start a thread in it.
`src/follows.js` has the SQL; `thread_tech` has what each thread shows by index, so that `team = ?
OR <shared channel> OR <followed>` stays a search by index (`teamsOf`, `mayWork`, `roomsOf`, the
inbox's `inInbox`). A thread's agent writes the knowledge bases of the teams that follow it, as those
of its channel's shares (`accessibleRepos`, `via: 'follow'`).
A person also follows a **customer**, a **person** or an **area** (`person_follows_by`, migration
0087; `PUT /api/follows { kind, target }`): the customer's conversations (and the public threads
its people posted in, "Public channels"), the threads the person
posted in, and those Clef puts in the area (`thread_areas`, by index, written with the label, as
`thread_tech` is) are in their personal view the same way, and in `followersOf` for live updates
and notifications. An area's follow is of its path ("Labels and facts"), and catches the topics
under it too: a `thread_areas` row of the path or of one under it (`cdn/purges` for `cdn`, not
`cdn-x`; one index range per follow, src/areas.js `catchesTopic`), but none of a draft, a
dismissed or a retired one. Nobody may follow a dismissed or a retired one, and a follow of a
draft confirms it (src/topicconfirm.js, "Labels and facts"); the follow is written only while
its path is a topic (an `INSERT … SELECT … WHERE`, so a compile that moved it in between leaves
no follow of a path nobody has). And (migration 0107) an **account**, a customer's person known
by their identity key only (`messages.author_key`, by `messages_author`; the first of the
accounts the Topics page counts as one), whose threads they posted in come the same way; and a
**thread** itself (its key, its entry's members by it), a conversation they may work already
(`mayWork`, asked by
`PUT /api/follows`): following it keeps it in their personal view, and never opens one to them. A team follows an **area** too (`team_follows_by`, migration 0105): the threads
Clef puts in it are in the team's inbox as those that show a technology it follows are
(`followedByTeam`, `followingTeams`; the relabel's room event names the areas it joined or left,
`teamsFollowing`). A team follows a customer too (its managers and the admin team, with Follow's
chevron or `PUT /api/admin/org-follows`): a follow rule of field `org` (migration 0098),
which matches the org the other rules file a channel under, and the org's that were merged into it,
so every channel of the customer is shared with the team, now and later, as any follow rule's
channels are. The public threads the customer's people posted in are in the team's inbox too, as
those that show a technology it follows are (`followedByTeam`, `entryFollows`' `{ team, org }`). On the customer's page everyone on a team follows or mutes it themselves, a manager gives a
channel of their team back to the admin team (`POST /api/admin/release`) or takes it out of their
team's inbox where it is shared by hand, and asks for one of another team's (a request with `move`).

**What a follow catches** (`src/followcounts.js`, migration 0150) is what Clef says, so it moves
with the catalog and with a relabel, and a team should hear of it: in December 2026 a product
split out of another's description, and the relabel after it, took one team's follow of the new
product from 6 threads to about 130 and the other's down by a fifth. Once a day the cron counts,
for every technology and area a team or a person follows, the conversations it catches that began
in the last 26 weeks (`catches` in src/follows.js: the inbox's own predicate, by index), and
keeps the snapshot (`follow_snapshots`, `follow_counts`), the newest eight. A target that went up
or down by more than a tenth since the previous snapshot, and by five threads at least, moved; one
no team has any more is gone: a technology in no team's `tech_stack` that no `tech_moves` maps,
an area in no team's `areas` (a file deleted, or renamed without `moved_from`). Each team that
follows it (and followed it before the previous snapshot, for a move) is told in its inbox: a
thread (`follow_reports`, kind `follow` of "Requests as threads") for its managers, in their
personal view and the team's inbox, counted with what waits for them, or for the admin team where
the team has no manager, as a tool request is routed. It names the product or the topic, the
counts before and after with the day, and the likely cause: a compile since of a team's catalog or
areas (its `catalog_commit` is another than at the previous snapshot) and a relabel (a tenth of
the window's conversations or more labeled again without a new message since), or that neither
happened; and a link to its threads in the team's inbox. Never a thread or a customer. **Seen**
(a move) and **Keep it** (a gone follow, not told again while it stays gone) end it, and
**Unfollow** ends the follow too (`PUT /api/follows`' rules: a manager or the admin team); the
cron ends one whose follow ended elsewhere, one whose follow a compile moved to another id
(`moved`, saying which: `tech_moves`, `topic_moves`) and a gone one whose target a team has again
(`back`),
and never ends a follow itself. A person's own follows show it where they manage them, their
menu's Following: what moved in the last week, its counts in place of the kind ("6 → 130", the
counts and the day in its tooltip), and "gone" (`followState`'s `moved`, `personNotes`). Each move
and each gone target is logged (`route: 'follows'`, `moved` or `gone`, with the teams and the
number of people that follow it). A customer's follow is not counted: it is moved by the channels'
filing, not by Clef, and a report could not name it. A failed count writes no snapshot, which is
not zero; a snapshot whose reports failed is reported by the next run, on whatever day, before
that day's own, and one whose reports keep failing holds up nothing else and is logged once a day
(`route: 'follows'`, `report: 'error'`); two cron runs at once tell once (docs/STATE-MACHINES.md, "What a follow catches").

**What to follow, suggested** (`GET /api/follows/suggest`, `src/followsuggest.js`): products
(technologies), topics (areas) and customers, for everyone signed in, ranked by the **follow
model** (`src/followmodel.js`): the odds that they work on it next month (reply in a conversation
that shows it). Its signals are of the last 180 days (`src/followsignals.js`), each a number for
each product, topic and customer:

- `replied`: the entries they replied in (counted human posts, not deleted, accepted drafts too;
  distinct entries, by `messages_person_at`);
- `channels` (`mine` in the answer): the conversations of the channels they posted in;
- `meaning`: like their work, of threads they were not in. The mean of the `CONTENT` vectors of
  their latest 24 messages is the query; the 50 closest thread vectors (of threads begun before
  the window ends, the person's own left out) each count for how much closer than the weakest
  that still counts they are (0.5, or 0.15 under the closest), and a tag's share of that is its
  number (0 to 1). Two Vectorize calls; without the index, nothing; when they fail, a signal less
  for the suggestions, and no fit at all for the daily fit (below), never an answer;
- `peers`: what the colleagues they post with most (ten Adobe people, by the threads they both
  posted in) follow themselves, each colleague weighted by those threads (0 to 1);
- `team`: one of their teams follows it (`team_follows`, `team_follows_by`, a follow rule of
  field `org`);
- `trend`: every team's conversations about it in the last 30 days (the 30 before say what is
  rising);
- and whether it is a topic or a customer.

The model is a logistic regression with a ridge over those (log counts, shares, ones), fit once a
day by the cron (`src/followmodels.js`, `follow_models`, migration 0143) on the Adobe people who
replied at least five times in the 180 days before a cut 30 days ago and once since (the 60 who
replied most): every product, topic and customer a signal of theirs named before the cut, and the
eight products and topics most talked about then, is an example, a yes when they replied in it
after the cut. One in five people (by id, the same every day) is held out to test a fit
(`tested.auc`, and the prior's on the same people); then it is fit on everyone. Fewer than 20
yeses or noes keep no model (a row of `null`), and until there is one, and whenever D1 cannot say,
the model by hand stands in (`PRIOR`: where you replied, then what is like your work and your
colleagues' follows, then your channels and your team's, then trending), so the order before the
first fit is the one the suggestions had. An isolate keeps the newest model an hour, and a
person's signals ten minutes. Weights, means and spreads only are kept, nothing of anyone.

Each suggestion says which signal the model owes it most to (`why`: `replied`, `channels`,
`similar`, `peers`, `team` or `trending`; the inbox says "You replied in 3 threads", "Like what you
work on", "Your colleagues follow it" …) and its odds (`score`). Without a query, the six products,
six topics and five customers with the best odds, less what they follow already, on a signal of
theirs or trending (two threads or more); two of each kind's places are kept for what is new to them
(a signal, but none of their replies or channels), when there is any, so that someone who replied in
many things also sees what lies beyond them. With `q`, every product, topic and customer whose name
has its words, in the same order.

Who sees what: a customer is suggested only from the viewer's own channels (`replied` and
`channels` narrowed to `inPersonalView`), and from every signal for an internal viewer
(`isInternal`, who sees every thread). A product or a topic names the customers at work in it lately
(`customers`: in the last 30 days, the three busiest, customers only, not Adobe's own nor public
channels; `customerCount` all of them), for an internal viewer any, as the Topics page does, and
for anyone else only those in their personal view (the others are counted). Each has who else
follows it (`followers`: the four latest of the people who may still sign in, with their name and
picture, for an internal viewer only; `followerCount` for everyone), and the names of the teams
that follow it. Never a thread, a channel or a message.

The inbox asks for them as it opens, beside everything else it asks D1, so they read only what the
answer needs: the threads of each signal are found once for products, topics and customers together;
conversations come from indexes that have all that is read of them and no alert (most threads are
one: `threads_talk` by time, `threads_channel_talk` by channel); and the mail domains behind the
favicons are asked last, once, for the customers shown without an icon only, from the threads a
person wrote in (`threads_org_said`, `messages_thread_outside`; src/orgmerge.js `mailDomains` of a
list). Asked for every customer of a signal, they read every alert of the one that has most.

The inbox shows them in place of an empty personal view (where someone on no team starts), in a
dialog from the Following section of the menu on every page and from the Following card of the
personal view (`ui/followsuggest.js`): a card each, with its icon (a product's from its catalog,
"A product's icon"; a customer's own, else the favicon of its usual mail domain as below; its
initial without one), its Follow button, why as a chip,
the customers' logos and the followers' faces (their names in the tooltips).

An org is a slug. What it is called, its icon (a domain, whose favicon is shown, or an image
URL) and whether it is a customer, a partner, a vendor, Adobe's own (`internal`) or public
(`public`, "Public channels") are a row in `orgs`; an org without one is a customer shown by its
slug and the favicon of its usual mail domain. The inbox and the agents show the name and the
type.

The org list in the admin pages shows each org with the icon the inbox resolves for it (its
own, else the favicon of its usual mail domain: the most common one among the people outside
Adobe who post in its threads, free mail and tenant domains left out, and the domains of the
partners the admin team confirmed for it too, `orgMailDomains` in src/orgpartners.js: a partner's
people may be most of who posts in a customer's channels, and its logo is no customer's; the
search box's names and the inbox's rows, whose customer domain is their own thread's people's,
leave those out the same way),
and an empty square
where there is none, so the orgs without an icon stand out (and can be listed alone). Favicons,
in the admin pages and the inbox, come through `/api/favicon` (`faviconProxy`), at one address per
domain on the inbox's origin: Google's favicon service answers with a redirect to one of several
hosts, a different one each time, which a browser does not keep. The Worker follows it, keeps the
image in the data center's cache for a week and the browser keeps it as long; it answers 404
where Google has only its globe (for an hour), and 502 where Google did not answer (for a
minute). An org's page suggests icons (`src/favicons.js`): the favicons of the websites its
mail domains, slug and name suggest (`<slug>.com`, `www.<slug>.com`, `<name>.com`, …) and the
icons those sites name (`<link rel="icon">`, `apple-touch-icon`), each image with what Clef
thinks of it: whether the site is the org's own (not a namesake's, an agency's or a parked
domain's; Clef is told each site's title where it can be read) and whether the image is a logo
rather than a stock icon. Picking one makes it the org's icon. Sites are asked with a browser's
user agent (many answer a bot's with an error page); an `.ico` of bitmaps, which Clef cannot
read, is decoded into a PNG for it (`src/ico.js`), and an SVG icon is offered without Clef's
verdict.

**A customer's own icon.** Where the icon is wrong (a partner's logo, a namesake's), a customer's
knowledge-base agent corrects it in a conversation of its page ("The knowledge base's sidebar"),
for those who may write its knowledge base (`mayWrite`): `customer_icon` (src/agent/tools.js) says
what the icon is and where it comes from (`show`), finds icons as the picker does (`find`:
`findIcons`, ranked by Clef, on the usual mail domains above), and makes a picture the icon
(`set`: a domain's favicon, an https image URL, or a picture on the agent's computer) or takes it
away (`remove`). The picture lives in the customer's knowledge base, `icon.png` (or `.jpg`,
`.webp`, `.gif`) at the root of kb-org, written as every change of it is (src/agent/kbwrite.js:
a commit, a `log.md` line that says who asked), and only as a PNG, JPEG, WebP or GIF by its bytes,
at most 256 KB (an `.ico` as the PNG of its largest bitmap; an SVG or a page is refused: a browser
could run it). The write keeps `orgs.icon` with it (src/orgicon.js `syncOrgIcon`, from the file at
the repository's head, over no icon or the one there was, docs/models/OrgIcon.tla): the picture's
address on the Worker, `<PUBLIC_ORIGIN>/api/org-icon/<slug>/<blob hash>`, an https image URL as
any page takes one, which `GET /api/org-icon/…` answers for anyone signed in with the blob, by
what its bytes are, under `nosniff` and `default-src 'none'`, kept a year (a new picture is a
new hash). Deleting the file, with the agent or in the editor (which shows it as a picture),
takes the icon away where it is still the knowledge base's; one the admin team set since stays. A
merge that gives the org kept the merged one's icon copies the file too (`mergeIcon`, "Duplicate
customers").

**Review.** What waits in Customers and in Teams is one row at the top of the sidebar, **Review**
(`ui/review.js`), with one count: in Customers the unassigned channels, the likely duplicates and
the partners to review; in Teams the unassigned channels and the suggested teams. Its page has a
tab for each queue, each with its count and its address (`/inbox/admin/customers/_review/unassigned`,
`…/duplicates`, `…/partners`, `…/domains`; `/inbox/admin/teams/_review/unassigned`, `…/suggested`;
`/_review` alone opens the first with something in it; src/address.js), and a queue's rows open
their pages, under it (a pair of duplicates, `…/duplicates/<org>/<org>`; a partner and a
customer, `…/partners/<customer>/<partner>`; a suggested team, `…/suggested/<prefix>`), whose back
button returns to the queue. The addresses the queues had as rows of the list
(`/inbox/admin?tab=orgs&org=_unassigned`, `team=_unassigned`, `org=domains:`) redirect to their tabs. The row is drawn from the sidebar's first
paint, before the duplicates and the partners are found (Clef is asked about them as they load),
with its count once every queue is counted, so nothing is added above the rows of a list once it
is drawn. The admin team has it always; a member of an ops team, whose only queue is the
duplicates of the customers their teams own, only when some wait at the first paint, as far as
what is kept says (`review` of `GET /api/admin/orgs`, `likelyPairCount` in `src/orgmerge.js`:
Clef's likely pairs of orgs of one type nobody dismissed, and those asked to be merged); it does
not come or go until the page loads again. The merges asked for and the partners to decide are also requests in the
admin team's inbox ("Requests as threads"): the queues are where their evidence is compared.

**Unassigned channels.** A channel no rule files under an org (its name is not
`<product>-<org>`, nobody assigned it) is in the org `_unassigned`, which Customers' review lists
under Unassigned channels, with how many channels it has (`unassigned` of `GET /api/admin/orgs`;
the ignored ones are not counted). Its tab (`GET /api/admin/org?slug=_unassigned`) lists them, each with the orgs
it may belong to (`src/orgassign.js`): a Slack Connect team or Teams team it shares with the
channels of an org and few others (the inbox's own Enterprise Grid is in every Connect channel), the
usual mail domain of an org that the people outside Adobe in it or posting there write from, and an
org's slug or name as a word of its name, or a few words together (`home-depot`), the products the
org rules name in their `^(?:aem|…)-` and words such as `adobe` or `alerts` aside. Where none fits,
it suggests a new org: its people's mail domain, else the first word of its name. Picking one, any
other org, or a new one named in the same list (made with its type first, `POST /api/admin/orgs`)
assigns the channel there by hand (`POST /api/admin/assign`, target `org`).

**Duplicate customers.** An org is a slug the rules give a channel (`aem-<slug>`,
`<product>-<slug>`, a manual assignment), so one company can end up under two: a channel named
`workfront-acmeco` and one named `aem-acme`. The Duplicates of Customers' review list the pairs of
orgs that may be one (`GET /api/admin/org-duplicates`, `src/orgmerge.js`), likeliest first, the
less likely ones folded. Only two orgs of one type are a pair: a customer and a partner, vendor
or Adobe are two companies, whose names, people and Slack Connect teams meet because one works for
the other (a partner's channel `aem-<partner>-<customer>`, filed under a customer of that slug),
which is the partners' search ("Partners", below), never a duplicate. A pair is
a candidate when its signals add up: names (the same in letters and digits, one the start of the
other, spelled alike, a word in common), the same icon (or one's icon the other's mail domain), the
same usual mail domain of their people, channels with the same Slack Connect team, Teams team or
portal domain, and people outside Adobe in channels of both (`channel_members`, counting only those in
the channels of a few orgs: staff, bots and agencies are everywhere). A domain or a Slack Connect team
more orgs share is a partner's, and weighs less. Clef is then asked about each candidate, shown both
orgs (names, type, icon, channels and their topics, mail domains) and the signals, and told that an
agency's people or Slack Connect team in both is no sign: "should A and B be one organization: do
both names refer to the same company?" Its answers are kept in `org_pairs` with a fingerprint of what
it was shown, and asked again once that changes, two dozen a load; the page loads the list again while
Clef gets further. Beside the signals, and not part of the fingerprint, Clef is shown what the two
orgs' messages say (`mergeQuotes`): each named in the other's threads, and the people of each one's
usual mail domain in the other's, quoted short as for a partner (below), without names. The orgs' facts are kept in the isolate for five minutes.

The admin team merges a pair from its page (`POST /api/admin/org-merge`, tried first with `dryRun`).
The merge is a row of `org_merges` (migration 0091) that `loadRules` hands every caller of the rules
as a rule of target `merge`, applied after the others (`mergedOrg` in `src/rules.js`): what the rules
file under the merged slug, now or later, by a template or by hand, is filed under the one kept, and
its channels move as for a rule change (only the merged org's: a channel filed otherwise for another
reason stays where it is). The org kept keeps its name, icon and type, and the merged one's fill in
where it has none; the merged org's `orgs` row goes (the merge keeps it), its agents' MCP servers,
secrets and repositories, the people who follow it, its stack drawing and its portal lobbies go to
the org kept (one of the same name there stays the kept org's), and the entries of its knowledge base
that the kept org's has not are copied over as the person merging (a path both have stays in the
merged org's, for a dream or a person to reconcile). An icon of its knowledge base that the kept
org now shows is copied into the kept org's knowledge base too, which makes it the kept org's own
(`mergeIcon`; "A customer's own icon"), unless that knowledge base cannot be read just then: it may
have an icon already. The merged org leaves the lists (orgs, knowledge
bases); its knowledge base stays in Artifacts. Undoing a merge (on the kept org's page) moves its
channels back and gives it its row again; what moved with it stays. Anyone on a team who sees one of
the two (the customers its teams own) sees the pair too and asks the admin team for the merge (`POST
/api/admin/org-merge-requests`), which waits in the admin team's inbox, a thread there ("Requests as
threads"), until the admin team merges or declines it; the admin team can also say two orgs are not the same, which takes the pair off everyone else's
list until somebody asks for its merge.

**Partners.** An org of type `partner` is an agency or system integrator that builds, runs or
supports the sites and projects of several customers, in its own channels and in theirs. Which
customers each works for is a table, `org_partners` (migration 0110, `src/orgpartners.js`), found as
duplicate customers are: candidates from signals, then Clef. A pair of a customer and a partner is
a candidate when its signals add up (`CANDIDATE`, 2) and are more than a `kb` or a `place` signal
alone (Clef found most such pairs unlikely):

- `posters`: people from the partner's mail domains posted in the customer's threads (1 to 3, by
  threads and people). The domains come from one place, `partnerMailDomains`: src/partners.js
  `partnerDomains` ("Partner domains"), by the partner org each is of, so the admin team's
  overrides and exclusions change the pairs too; a subdomain counts as its parent, unless it is
  listed itself (an excluded one is nobody's). Without them (no look for them succeeded yet in the
  isolate), a load or cron run changes nothing in `org_partners` and the list says so (`skipped`);
- `guests`: people from the customer's usual mail domain (the most common of its posters' that is no
  other org's partner domain: an integrator's people may outnumber the customer's in its channel)
  posted in the partner's threads (1 or 2);
- `members`: people from the partner's mail domains are in the customer's channels
  (`channel_members`, 1 to 2);
- `owners`: the facts of both name the same GitHub or aem.live owner (`site`, `repo`, and a `url`
  `<branch>--<repo>--<owner>.aem.live`, `github.com/<owner>`, the admin API's), one the threads of
  at most two orgs that are not partners name: Adobe's own and demo owners are in many (1.5, 2.5
  for an owner only this customer has);
- `kb`: entries of the partner's knowledge base (`kb_concepts`) name the customer (its display
  name, or its slug of more than one word, in an entry's path, title or aliases), one of its owners
  (there, or as an owner in the text), or are about it (`sites/<slug>-….md`; 2, 3 for an entry
  about it);
- `place`: channels of both with the same Slack Connect or Teams team, one at most six orgs have
  (1 or 2);
- `channel`: a channel named for both, `<partner>-<customer>` (3);
- `facts`: specific facts ("Thread links", "How much a shared fact says": of `SPECIFIC`, 0.6, or
  more, an AEM Cloud Service environment, a pull request, a site few others' threads name) that the
  threads of both name, and those of the customer's threads that another customer's threads name
  too, where the partner's people (its mail domains) posted in both (1, 1.5 for several or a very
  rare one); a value of a site or repository whose owner the `owners` signal counts is not counted
  twice. It is a hint: beside another signal it adds up, alone it makes no candidate Clef is asked
  about (a value two orgs share says nothing of who works for whom), with one exception below.

A pair that nothing pairs but facts their threads name, some of them named by no other customer's or
partner's threads (an environment of theirs alone: `hintOnly`), is a **hint** (`hint` on the pair):
a candidate whose row is written with its signal, never asked of Clef (a verdict from before is
cleared, as it was given on what pairs them no more), and so not linked (`partnersOf` and
`customersOf` read none of Clef's), for which Clef files a `link` request for the admin team
(`partnerWants`, on the values both name: declined, it is not asked again until they change). In
production (late 2026) that is two pairs, an agency's threads and a customer's site's that its
people never posted in; the signal is on six pairs, four of them linked already.

Clef is asked about each candidate nobody decided, shown both orgs (names, type, channels, usual
mail domains), the signals with their counts as one, a few or many, so a new thread does not
make it ask again, and the customer's other partners the admin team confirmed, each with how many
of its people post in the customer's threads (one person of a second agency beside the partner
that builds the site does other work, or none; Clef's likely ones are left out, or their verdicts
would move each other's): "does partner P work for customer C?" Beside the signals it is shown what
the messages behind them say (`pairQuotes`, src/requestevidence.js `quoteLines`): up to four quotes of
at most 200 characters, one a thread, from the partner's people in the customer's threads, the
customer named in the partner's threads and the partner in the customer's, and the customer's people
in the partner's, each with where it was written and who in Clef's words ("one of P's people", "Adobe
staff"), never a name. Its answer is kept with a fingerprint of what it was shown without the quotes,
so a new thread does not make it ask again, and asked again once that changes (with the quotes of
then), two dozen per load of the admin team's list and per cron run, so the table fills in without anybody looking. Every load and run writes the
candidates' signals where they changed, every pair's span (`first_at`, `last_at`, migration 0112:
the first and last post of the partner's people in the customer's threads, as far back as the
inbox reads), and deletes the rows of pairs that are no candidate any more and that nobody decided.

What the pairs are found from is one scan of the messages (`postedDomains`: who posts in each org's
threads, by mail domain) and one of the threads (`threadPlaces`: the channels each org has threads
in), both in src/orgmerge.js `loadFacts` and shared with the duplicate search, then the channels'
members and the facts. The cron (`sweepPartners`) works them out once the list it kept is an hour
old, and tries again twenty minutes on where that failed. Its scans go to D1 one at a time, each
once the ten seconds before it held little else of them (`pacedDatabase`, src/d1pace.js), and to a
read replica where there is one (`scanDatabase`, src/d1session.js): sent at once, they were more
than D1 takes in ten seconds, and it turned everyone's queries away. The decisions they are held
against, and all it writes, are the primary's, read once the scans are done. `domain_counts`
("Partner domains") does not stand in for the scan of the messages: it counts other people and
fewer orgs, and has a refiled thread under its old org for up to an hour.


A partner works for a customer for a while: a pair has the admin team's dates too, `since` (given
on confirming; else the first post is shown) and `until`, which makes it a former partner,
confirmed and ended (`ended_by`, `ended_at`). Confirming a former partner makes it one again;
dismissing a pair clears its dates, as it never was one.

The admin team decides the pairs in its inbox, where each request to is a thread
(`request:partner:<id>`, `org_partner_requests`, src/partnerrequests.js): that a partner works for a
customer (`link`, since when), or no longer does (`end`, until when). Its actions are Confirm (with
since), Not partners (dismiss) and Decline for a `link`; End (with until), Not partners (a
confirmation that was a mistake) and Still a partner (decline) for an `end`; each runs a route of
the pair (`POST /api/admin/org-partners/confirm`, `/dismiss`, `/end`, each with `undo`), which
closes the pair's open requests it settles: a confirmation the `link` ones, an end the `end` ones, a
dismissal all. The thread shows the pair as it is now, its span, the customer's other partners, and
the evidence (`partnerEvidence`; "Requests as threads"): the threads behind each signal, each opened
at its message with the most to say, quoted, with the platform's permalink (the partner's people in
the customer's threads; the customer named in the partner's threads and the partner in the
customer's; the customer's people in the partner's; the threads that name the owners of both), the
partner's knowledge-base entries that name the customer, the channels with the same Slack Connect or
Teams team or named for both, and who at Adobe wrote in those threads most, who could know.

A pair's page in Customers (`?pair=`, from the Likely partners of the admin team's review, and
Review or Evidence on each partner of a customer's page and customer of a partner's) is anyone's on an ops
team (`GET /api/admin/org-partners?pair=`, one of `STAFF_ROUTES`): both orgs, the evidence, Clef's
verdict and how sure it is (`standing`), the pair's dates and requests. The admin team reads all of
it: a customer's mail domains (its own, none of a partner's), what each signal names, the requests'
notes. Anyone else reads the evidence as counts only (each signal's kind, how many threads or
people), the orgs without their mail domains, and the requests without their notes but their own
(Clef's say what it found in the signals' words, an agent's what a thread said) or Clef's
fingerprints: no mail domain, site owner, knowledge-base path or message text. The list of every
pair (no `pair`) stays the admin team's. The page reads its pair alone (`onePair`), never a whole
sync: its signals and span from the evidence the isolate keeps, the verdict kept; Clef is asked
only of a candidate nobody decided that has no verdict yet, that pair alone, and no request is
filed or withdrawn, for the admin team either (the cron and the list load do that). Under its
"Why", once the page is drawn, the page lists the threads behind the signals, each linked at its
message with its quote, and who could know (`GET /api/admin/org-partners/evidence?pair=`,
`pairThreads`: the lists of `partnerEvidence`, as the pair's request shows them). A thread the
viewer may not see is named by its org, team, channel and day only. Anyone but the admin team gets
the thread lists only, under heads without mail domains, with no site owner beside them, and the
people who could know from the threads they may see. The admin team decides there directly too: Not partners
(`/dismiss`), and Undo of its last decision (an end with `/end` `undo`, which makes it a partner of
now again; a confirmation with `/confirm` `undo`, which takes its dates with it; a dismissal with
`/dismiss` `undo`), so a confirmation made by mistake needs no request. Not partners closes the
pair's open requests as the routes do; an undo opens none again. Three ask:

- anyone on an ops team, on the pair's page (`POST /api/admin/org-partner-requests`), whose
  answers to them leave the admin team's evidence out as the page does; the page offers what may be
  asked (no `link` of a partner of now, no `end` of a former one);
- an agent (`request_partner_link`, src/agent/partnerrequest.js): a thread's, on its own when the
  thread says a partner started or stopped working for the customer, or for the person in its
  sidebar who tells it; a knowledge base's, for the person in its conversation. It asks `link`,
  `end`, or `review` (a pair the inbox names looks wrong or uncertain: the admin team looks, and
  decides as it would a `link` or an `end`, or leaves it), always with evidence: threads and
  messages it may read (`readable`; a thread key, `<thread>|<message id>` or a message link), each
  with why in its words (`org_partner_evidence`, migration 0118). A knowledge base's agent cites
  what `read_any_thread` reads in its conversation (the same rule, `anyThread` in
  src/agent/tools.js), and, without a `ref` or by a message id of the conversation (`sb_…`), what
  the person told it there: their message the turn answers (the session's transcript says which,
  so a message sent since is not cited; after a line the inbox wrote for them, how a command ended,
  their latest before it), kept in their words with when and the page's knowledge base (`said`,
  `said_at`, `said_in`, migration 0141). The admin team reads it in the request's thread ("<person> told
  the agent on the page of <knowledge base> at <time>: “…”"), and nothing else of the
  conversation, which stays theirs (the pair's page, of an `active`, says who and when, as of any);
  the person reads it as their own item. Where a request of the pair waits
  (of the same action; for a `review`, any), the evidence is added to it instead, and the tool says
  so (`askOrAdd`). The request names the thread. Unlike a channel's move or a team's member, it
  needs no person to ask: nothing changes until the admin team decides. Its fourth action,
  `active`, is no request: a quiet pair still works together (the partner's people active for the
  customer elsewhere, or someone says so), which records its evidence (`kind` `active`), takes back
  Clef's open `end` of the pair (the evidence goes to it) and makes the pair's last sign now
  (`seen_at`), so it is not quiet until it is quiet again (`markActive`); a pair the admin team
  ended or dismissed stays so. With no Clef `end` open, its evidence is kept with the pair alone,
  and no request is opened to show it: the pair's page shows the latest (`active`,
  `latestActive`), when and who added it to everyone who may see the pair, what it says and where
  to the admin team; the agents' link notes and MCP `get_thread` say "a thread's agent saw them
  working together on <day>" (`standingOf`'s `seen`, `partner_link_seen`);
- Clef, from every load and cron run (`partnerWants`), only where it is unsure (and of a hint, which
  it is not asked about, above): a likely pair needs
  nobody to decide it, and the admin team is not to decide every one each day. It asks of a pair
  nobody decided whose probability is in the unsure band, `UNSURE_LOW` (0.35) to `UNSURE_HIGH`
  (0.65), both included (`link`: linked from `LIKELY` on, and not below it, until someone
  decides); of one it is sure of (above the band) only while its signals conflict (`conflictOf`,
  `link`), which is narrowly `alone`: everything found is of one kind and not one that says they
  work together (not the partner's people posting in the customer's threads, nor a channel named
  for both: a site owner both name, the partner's people among the channel's members, the
  customer's in the partner's threads). A pair it is sure of otherwise counts as linked with no
  request; one below the band is not linked, as before. Silence is no end: a pair of partners of
  now (confirmed, or likely and not decided) whose last sign (its people's last post in the
  customer's threads, or an agent's `active`) is `LAPSED_DAYS` (90) old while the customer's
  threads went on for `GOING_ON_DAYS` (30) after it is **quiet** (`quietOf`, `quiet_since`, written
  by every sync), which both orgs' pages tag Quiet, the pair's page says, and the agents hear.
  Clef asks to end a quiet pair (confirmed, or one it is sure of) only when it judges the
  partnership ended (`ENDED_P`, 0.8): it is asked "has P stopped working for C?", shown the
  partner's last posts in the customer's threads and the customer's latest threads with their last
  messages (where someone may say another agency took over; `endedState`), four a sync, again once
  quiet since another day or after `ENDED_RECHECK_DAYS` (7), its answer kept (`ended_p`,
  `ended_fingerprint`: the day it was quiet since). Then, of a confirmed pair, `end`, until the last
  sign; of one nobody decided, `review` instead, for ending it would confirm it in the same step,
  which is the admin team's to decide; and an ended one whose people post `AGAIN_DAYS` (14) after
  its end (`link` again). Each carries the fingerprint of what it was found on (Clef's, or `end:`,
  `ended:`, `again:` and the day): declined, it is not
  asked again until that changes, and Clef takes back its own that wait once the pair is no longer
  what it asked about, saying why (`reason`: sure of it now, unlikely now, not judged ended while
  only quiet, not quiet any more, or no longer so). Clef's requests list their signals as evidence
  in their threads, as an agent's list its items.

A confirmed pair stays whatever the signals say later; a dismissed one is never shown as partners. A merge copies the merged org's
decisions to the org kept, where it has none of its own (`merged_from`), and undoing it takes the
copies back: the rows it added go, a row the kept org had keeps its signals and Clef's verdict.

How a pair stands is said in one word wherever it is told (`standingOf`, src/orgpartners.js): the
admin team's, `confirmed`, `former` (until when) or `dismissed`; else Clef's, `sure` (above the
band), `likely` (from `LIKELY` to the band's top: linked, though Clef is unsure), `unsure` (in the
band below `LIKELY`: not linked), `unlikely`, or `unknown` (not asked yet); over `confirmed`,
`sure` and `likely`, `quiet` (since a day, with whether the admin team confirmed it): partners of
now, which is no end; `none` where `org_partners` has no row of the two. Everyone at Adobe reads an org's confirmed and likely pairs
(Clef's probability at least `LIKELY`, 0.5, not dismissed): `partnersOf(env, customer)` and `customersOf(env, partner)` in
src/orgpartners.js, and `GET /api/customers/partners?org=` with both, `{ org, partners, customers }`.
Each is `{ slug, name, type, icon, confirmed, current, since, until, last, p, score, signals }`, the
partners of now first, then the likely ones, then the former ones (`until`; a customer's page and a
partner's tag them Former and list them last), `signals` the count of each kind
(`{ posters: 12, owners: 1 }`): names and numbers, no message text, domain or owner. Merged orgs are
left out. Who is a partner's person is apart from this: their mail domain is one of `partnerDomains`
(src/partners.js, "Partner domains" under "People").

A partner's **page** in Customers is its customer overview with its own numbers first
(`partnerNumbers`, src/partners.js, in its `partner`; ui/customer.js), everyone's at Adobe:

- its **customers**: those it works for, confirmed and likely (`customersOf`, with what links
  them), then those whose threads of the window its people posted in, nothing linking them yet
  (from two threads with its people or two of its people, `UNLINKED_MIN`: one stray post lists
  nobody);
  each with how many of the customer's threads its people are in, how many of its own threads the
  customer's people are in (the people outside Adobe of its threads who post in the customer's
  too), and how many of those wait on Adobe;
- its **people**: the accounts of its mail domains (`partnerDomains`; a person's accounts, and
  those of one mail address, as one), wherever they posted in the window: in its own channels and
  in customers', how much, and for whom;
- what **waits on Adobe** in its channels and in the customers' threads its people are in (who a
  thread waits on as the inbox says it, `waitingOn`; a resolved one does not), and how soon Adobe
  **answers**: the median wait for Adobe's first post, in its threads started outside Adobe, and
  in customers' threads its people started (and every wait: its numbers draw both on one scale).

Its numbers split what its people said into its own channels and each customer's, and its people's
cards end with the customers they post for, as a team member's do; those who post only in
customers' channels are listed after the cards. Its page says its name where it would say "its".

Counts are everyone's; a thread's title and link only for whoever works it (`forViewer`, as a
vendor's, "Vendors"). In its overview its own people are "their people", not a partner's. A
customer's page lists its **partners** (`partners`): those that work for it (`partnersOf`) and
those whose people posted in its threads of the window (as many, `UNLINKED_MIN`), each a link to
the partner's page, with what links them (the signals' counts, in words), how many of its threads
their people are in and whether it is confirmed or likely. Those nothing links yet come last: they
are the evidence the review works from. For anyone on an ops team each links to its pair's page
(Review where nothing links them, Evidence where something does; the admin team's review lists
them too, in Likely partners: to review, then those Clef is sure of, the less likely and the
decided ones, folded), which shows the evidence of any
two orgs (`?pair=`), and where the admin team dismisses them or undoes its last decision, making
their row where `org_partners` has none. The overviews are stored ("Stored overviews"); a decision on
a pair (`POST /api/admin/org-partners/confirm`, `/dismiss`, `/end`) is in both orgs' inputs
(`orgInputs`, src/orgprofile.js), so the next view of either counts it again and shows it.

**Thread links.** A partner's people report in the partner's own channel what the customer's
channels are working on too (a repository moved, a site serving stale code), and nothing tied the
two. A minute after each labelling of a thread (the normalizer queues `{ link: thread }` for a
`labeled` result, not for an imported thread, once its vector is written too), the link job
(`linkThread`, `src/threadlinks.js`) works out, for the thread's inbox entry:

- **which customer a partner's thread is about** (`thread_orgs`, migration 0111, role `about`):
  among the customers the partner works for (`customersOf`, above), what each part of the thread
  says (`aboutScores`): its facts (a `site`, `repo` or `url` whose GitHub or aem.live owner only
  that customer's threads name, 0.9, or it and one other org's, 0.75; a URL on the customer's own
  domain, that of its icon, 0.85, or on one named for it, 0.7), its channel's name (0.8) and its
  title (0.7) or messages (0.6) naming the customer (its display name, or its slug of more than one
  word). Clef is asked about up to twelve of them at once, a `noul` each ("is this thread about
  the customer C, in work that P does for it?"), shown the thread as labelling shows it and told
  the channel is a partner's; its answer stands for the text's (it reads the text), and the facts
  and the channel's name stand beside it: `p` = 1 − Π(1 − pᵢ) (`aboutOf`). A customer of `p` 0.5
  or more (`ABOUT_MIN`) is kept, with `p` and `via` (what said so: `facts`, `channel`, `text`,
  `clef`). Where Clef is all that says so, its answer must also beat its answer for every other
  customer by 0.25 (`CLEF_MARGIN`): a thread about several customers, or none, gets close answers
  for each;
- **the partners in a customer's thread** (role `partner`, `p` 1, `via` `posters`): the partner
  orgs whose people posted in it, by their mail domain (`partnerDomains`, "Partner domains");
- **who is in a public thread** (roles `partner` and `customer`, `p` 1, `via` `posters`; "Public
  channels"): the partners and the customers whose people posted in it, by their mail domain, and
  nothing more: a public thread is related to no other (no `thread_links`), and no agent is told;
- **possibly the same issue** (`thread_links`): the threads of the linked orgs' channels active
  in the last 14 days (`RELATED_DAYS`) whose thread vectors (`CONTENT`, `type: thread`, by `org`)
  are at least 0.75 alike (`RELATED_MIN`, cosine), by inbox entry. The linked orgs are, for a
  partner's thread, the customers it is about, else every customer the partner works for; for a
  customer's, its partners and those whose people post in it. A customer's thread leaves out a
  partner's thread about another customer. The query asks for all the metadata: an indexed string
  comes back cut to 64 bytes, and a Teams thread's key is longer. The scores are Vectorize's
  approximate ones, as the search's. Clef is asked about three new candidates a job
  (`RELATED_ASK`), one question a call, shown both threads (their channels, titles, facts, and the
  first and three latest messages people wrote, of 20 letters or more beside links): "would
  someone working thread A want to know about thread B, because both deal with the same problem
  or the same change?" A link is shown where both threads' facts name the same GitHub or aem.live
  owner that the threads of at most two orgs that are not partners name (`owner`: the customer's
  own repositories, a repository move; between a partner and its customer only), where Clef said
  0.5 or more (`RELATED_P`), or, without Clef, where the vectors are 0.86 alike (`RELATED_SURE`);
  `via` says which. A link is kept once found, with its score, and not asked about again;
- **possibly the same issue, with a hub** (`thread_links.hub`, migration 0145): a vendor's thread
  (a CDN's case) or Adobe's own (an internal incident channel), where it is an incident or urgent
  (`incidentish`), is looked for in every customer's and partner's channel by meaning
  (`similarAnywhere`), and a customer's or partner's incident in the hubs' (`hubOrgs`); Clef is
  asked about `HUB_ASK` of the new ones a job, told that one thread is a vendor's or Adobe's own,
  and only its yes links them (`shownLink`: never the vectors alone). Hunch Engineering, below,
  groups more than two;
- **possibly the same issue, by the facts they share** (`thread_links.facts`, `shared`, migration
  0120): the threads of the last 30 days (`FACTS_DAYS`) that name the same specific facts as this
  one (`sharedFacts`, each value weighed as below, together `combined` 0.6 or more, `FACTS_MIN`):
  in the linked orgs' channels, and for a customer's thread in **every other customer's**, which
  nothing linked before. Of those the 20 best are looked at (`FACTS_SCAN`) and the 5 best kept as
  candidates (`FACTS_K`), those whose thread vectors are at least `RELATED_MIN` alike (compared
  directly, a thread the vector search did not return too); Clef is asked about 2 of the new ones
  found by their facts alone a job (`FACTS_ASK`), beside the `RELATED_ASK` found by meaning, told
  that they are two customers' that do not work together, and what both name. The link is shown
  as any other (Clef, or without Clef the vectors); the facts make a candidate, never a link by
  themselves. Between two customers no `owner` counts: an owner only they name is a duplicate or a
  partner's, not one issue.

  **A partner explains what two of its customers share** (`explainFacts`): an AEM Cloud Service
  environment, a boilerplate repository or a tool that the threads of two customers name is the
  partner's (its sandbox, its starter, its tooling), not one issue of both, where a partner works
  for both (`partnersOf`, confirmed or likely, a former one too), or its people posted in both
  threads (their mail domain, `partnerDomains`), or it works for one or posted in its thread and
  its own threads name the value. Such a value counts for nothing between those two threads: in
  production, one environment that the threads of two customers named, posted by one agency's
  people who called it their internal sandbox, the agency a confirmed partner of both. What a
  partner explains, or a partner's threads share with a customer it does not work for yet, goes to
  src/orgpartners.js as a hint instead ("Partners", the `facts` signal).

**How much a shared fact says** (src/factweights.js, "Fact weights": the same keys and the same
tf-idf as the topic map and the Trends). Most values two orgs' threads share are what nearly every
thread has: aem.live's and Experience League's pages, a 404, `query-index.json`, the admin API's
`config`, the user-admin tool. A value's weight in a link (`keyWeight`, 0 to 1) is its `factKey`'s
tf-idf weight (`factWeights`, over the inbox entries as documents) times a base of its own
(`linkFact`, `linkBase`):

- its key's field's (`FIELD_WEIGHTS`): an environment, a repository or site, a URL, a ticket or case
  1; a CVE 0.5; `error`, `header`, `doc`, `config_file`, `admin_api`, `tool`, `http_status` near
  zero (0.05 to 0.1), so under `MIN_WEIGHT` whatever their rarity, and left out as they are of the
  topics; a team's own rule's field 0.3 (Clairic's problem and dates have no key);
- how specific a URL is (`urlSpecificity`): a GitHub pull request, issue, commit or discussion 1, a
  host alone 0.2, one path segment 0.6, more 1; a repository, an Edge Delivery site or a product
  endpoint of Adobe's own (`adobe`, `adobe-rnd`, `adobe-commerce`; the AEM MCP server) 0.3, a
  product many build on, though a change to it is 1;
- none for a value in the threads of more than six orgs (`COMMON_ORGS`), which is everyone's however
  few threads name it;
- and none for the deny list, beyond what `factKey` already names nothing (placeholders, generic
  hosts, front pages): a placeholder or a cut value as written (`{org}`, `…`), Adobe's support,
  status and sign-in pages, aem.live's and da.live's own pages, docs.adobecommerce.live, chat and
  meeting links, the web's references, a host's sign-in and settings paths, the admin API's routes
  without an org, and GitHub's own pages (`github.com/apps/…`, which `factKey` reads as a
  repository).

What a thread's facts share with another's says `combined`, 1 − Π(1 − wᵢ). The index is every
channel thread's facts by inbox entry and org, of every org but Adobe's own and the unassigned
channels (`factIndex`: `factWeights` over the entries, and the link keys with the entries that have
each), kept ten minutes per isolate (`INDEX_MS`), as the owners are; the thread a job is for is
read anew, and counts for the spread of its values (`COMMON_ORGS`). A GitHub repository link and a
`repo` fact are one key (`repo:`); a `site` fact of the same name is another, as in the topics. On
production (late 2026) the index has about 4,350 entries with a fact; of the 948 values that two
orgs' threads share, the deny list and `factKey` take out 104 as no link's, and of the 510 keys
left 103 weigh nothing, 309 less than 0.6, and 98 are specific: sites and repositories (57),
environments (13), pull requests (6), an endpoint's or an admin API path.
`npm run facts:links` (README, "Measure the thread links") counts it again, read-only.

The inbox shows them: a row's tag, "About ACME" on a partner's thread, "With Agency Co" on a
customer's (`linked` on `GET /api/inbox`'s entries; where a row or its heading shows the
customer's logo the partners are no tag but their logos, small on its corner: on a row, those at
work in its thread; on the list by customer's heading, those in the threads it shows),
and in the open thread a dropdown of its
header with both and the threads possibly about the same issue (`linked` and `related` on `GET
/api/thread`), each with how sure the inbox is, and what specific facts both name (`shared`: "both
name p1-e2", "2 specific facts in common"). A related thread the viewer may not see (`canSee`:
someone not Adobe's, and not their personal view's) is named by its customer, team and channel only,
never its title or link, and of the facts both name only their fields. Whoever may work the thread says a link is wrong there (`POST
/api/thread/about/dismiss`, `/related/dismiss`, with `undo`): a dismissed row stays, and the job
leaves it so. The MCP server's `get_thread` has them (`about_customers`, `with_partners`, each with
how the pair of that org and the thread's stands, `partner_link`, the word of `standingOf`, with
`partner_link_p` where nobody decided and `partner_link_until` of a former partner; `with_customers`
for a public thread's, whose orgs have no pair with it, a public org being nobody's customer or
partner;
`possibly_same_issue`, a title and the facts both name, `shared_facts`, only where the person may
see that thread), and its
`search_threads`, `/api/search` (`org=`) and a knowledge-base chat's `search_threads` take a
customer filter that includes its partners' threads about it (`aboutThreads`).

A thread agent is told of them in its first input (after the messages), and in an input of its
own when its thread gets a customer it is about or a link (`relatedUpdate`, `src/agent/related.js`,
for the agents of both threads); `related_threads` (always on) finds the linked orgs' threads like
its own, or like a `query`, of the last `days`. Each names the customers and partners with how
sure the inbox is that they and the thread's org are partners (`standingWords`: confirmed or ended
by the admin team, or Clef's sure, likely, unsure, unlikely, and its probability), as the inbox's
entries carry it (`linked`'s `pair`, src/threadlinks.js `orgEntry`); a public thread's partners
and customers are named without one. Its prompt (`partner-links`)
says that where the thread shows a pair is wrong (someone in the sidebar corrects it, or the
partner plainly works for someone else), it asks with `request_partner_link` for what puts it right
(`end` of a pair the inbox has, which the admin team may answer as Not partners, `link` of one it
lacks or is unsure of), and with `send_feedback`, in general terms, where it cannot tell which. A linked thread is named, with its title and key,
only where the agent may read it with its tools (`readable`, as for a watched thread: its channel,
`org_threads` within its own org, `any_thread`); of the others it is told how many there are. The
prompt keeps what a linked org's thread says out of its channel unless someone asks in the sidebar,
and another customer's name or words out of it always.

`npm run partners:threads` (README, "Measure the thread links") counts on production, read-only,
how many partner threads get a customer and how surely, and `npm run facts:links` what the facts
would link: in late 2026, of the customers' threads active within 30 days of each other, 16 pairs
(13 pairs of customers) share specific facts; a partner of both explains 2, where its people posted
in both threads (10 of 47 over all of the inbox's history, 8 so); 13 of the other 14 are alike
enough by their vectors, and Clef finds 3 of those the same issue, each a pull request in one of
Adobe's repositories that both threads deal with. Most of the rest are a tool or demo
repository several customers name, an environment two customers' threads name about other things,
and a vendor's API; Clef says no to them.

**Public channels.** An org of type `public` (migration 0113) is where people of many orgs meet,
and of none: a community's Discord server, an event's or a course's Slack channel. One org,
`public`, has them all; the rules file a channel there (the Discord servers by a rule, an event's
channel by hand). Its threads are worked as any customer's: who asks is the one the team
answers, and Adobe's people answer for Adobe, staff by their mail domain, their Discord role or
their connected account, whether on an ops team or not. But a public org is no side of anything:

- it is not a customer: not in a partner's candidates (`org_partners`) nor its customers, not in
  the partner domains' "a customer's own domain" (`derive` reads customers' and partners'
  threads only), never a duplicate (`candidates`, src/orgmerge.js), and not among a team's or a
  person's customers on its overview; its Customers page is its own, with no partners;
- Clef is told the thread is a public channel's, whose people are of many orgs or of none, and
  calls them community members (`stateOf`, src/label.js); a thread agent is told everything it
  posts there is public, and never to name a customer or partner of Adobe's there, nor anything
  from another channel, a ticket or a customer's knowledge base (`PUBLIC_GUIDE`, src/agent/tools.js);
- its people are told apart by their mail domain, where the platform has it (Slack, Teams; the
  Discord servers share none): a partner's (`partnerDomains`) are the partner's, a customer's own
  (`customerDomains`, src/partners.js) are the customer's, and the others are the community. A
  customer's own domains are, of each customer, the one most of its people write from in its
  own threads that is no partner's (a partner's people may be all who post in a customer's
  channel), and the org part of its icon's; a domain the top one of two customers is the one's
  with more of its people there. They are found with the partner domains, from the same rows,
  and kept as long ("Partner domains"); free mail, tenant and staff domains are nobody's;
- the link job ("Thread links") writes, for each public thread, the partners and customers whose
  people posted in it (`thread_orgs`, roles `partner` and `customer`), which the inbox shows as
  "With …" on its row and in its header, dismissed as the others are, and the profile cards
  ("People") name the customer of each of its people, or say Community;
- a public thread with a customer's people is where the customer's threads go: in the personal
  view of whoever follows the customer and the inbox of a team that does (`followedByPerson`,
  `followedByTeam`, src/follows.js, and so `followersOf`, `followingTeams` and `teamsOf`: live
  updates, notifications, working it as a followed thread), in the search's customer filter
  (`aboutThreads`), and on the customer's page, which lists the public channels its people posted
  in, with how many threads (`public`, src/orgprofile.js; ui/customer.js "In public channels");
- an agent of a public thread is told whose people post in it, for the team (`relatedNote`), and
  `get_thread` says it (`with_customers`).

After making an org public, `node scripts/replay.mjs --link --org <slug>` links its threads at
once; the link job links each again at its next labelling anyway.

**Adobe's bots.** Staff are told apart by mail domain, and a bot has none, so a bot of Adobe's
(an agent that provisions access, say) would show on the customer's side of a thread. Every bot
opspile knows that posted, or that somebody said whose it is (`identities` of kind `bot`: written
when one posts or is mentioned, a Slack bot or Teams app the first time it posts, `botIdentity` in
`src/lookup.js`; `src/ourbots.js`), is a thread of the admin team's inbox ("Requests as threads"),
which says how much it posted and where, and quotes its latest three messages, each with a link to
its thread; there the admin team says which are Adobe's and which are external (`identities.ours`:
1, 0, or NULL while nobody said; with who said it and when). A bot that posted and that nobody said
either of waits there, open, and counts on Inbox in the header until an admin answers it
(`unreviewedCount`); the others are resolved threads, where what was said can be changed. There is
no page of bots. An Adobe bot is staff (`toAuthor`): the inbox shows it on Adobe's side, as a colleague, its
messages in D1 follow at once (`messages.staff`), and so do the ones written before in the thread
view (`accountAuthor` in `src/api.js`, since their frontmatter says what was so then). Looking the
account up again keeps the say. Its messages stay a bot's: they are not counted (a bot does not
answer the customer, `last_staff`), and the agents fence them as every bot's
(`untrusted` in `src/agent/deliver.js`, which trusts staff people only).

The opspile app's own accounts are Adobe's by themselves, and nobody is asked: the ones
`appAccounts` (`src/ownposts.js`) names, the same as for the prompt-injection check ("Prompt
injection", below), on every platform. They are kept as `ours` 1 with `ours_by` `opspile`
(`BY_APP`), from the account's first message on (`claimOwn`, in the normalizer), whatever an admin
said of one before. The cron (`settleOwnBots`, job `ownBots`, every twenty minutes) settles the
ones written before that and the ones whose platform could not say then, with their messages, and
looks at the messages of one again for a day, for those being normalized meanwhile
([OwnBot.tla](models/OwnBot.tla)). A lookup that failed is no answer: nothing is stored, and a
message waits two seconds for one at most. In the admin team's inbox the account is a resolved
thread that says it is opspile's own; its name and picture can be changed there, whose it is
cannot (`PUT /api/admin/bots` answers 409).

**Adobe's accounts that say nothing of whose they are.** Some accounts are staff by themselves
(`identities.staff`), but nothing their platform says tells who uses one:

- the Teams tenant that hosts the teams has admin accounts of its own (`owner_` and initials,
  "People", below): their name is the initials, their mail address the tenant's own;
- a Discord account with one of the `DISCORD_STAFF_ROLES` that its person did not connect in the
  inbox: Discord shares no mail address, so the inbox knows it only by its name (often initials),
  `ask_teammate` finds nobody by it, and its work counts towards nobody's profile, expertise or
  expert finder. Only one that wrote a message waits.

Each is a thread of the admin team's inbox too, with the bots, under **Staff accounts**
(`GET /api/admin/accounts`, `src/accountlinks.js`), and the admin team gives each the mail address
of the Adobe person whose it is (`PUT /api/admin/accounts`): the account is linked to that person
(`identities.person`, with `linked_by` and `linked_at`, migration 0097), and so shows with their
name and picture, on their profile card, and counts as one of their accounts ("One account a
person"). A Discord account is one user in every guild the inbox reads: the link is of each of its
rows that is staff by itself and that nobody connected, though only the rows that wrote are
threads. Its messages in D1 follow at once (`relabelAccount`: `messages.person`, `staff`,
`author`, and the threads' `last_staff` and `last_author`), and so do the ones written before in
the thread view (`accountAuthor`). Only an account that is staff by itself and that no mail
address links (or, on Discord, that its person did not connect) is linked, and only to a staff
person, so no customer's account becomes Adobe's. Looking the account up again keeps the link;
its person disconnecting Discord does not take it back, and giving no address does.
A Teams system notice that names a linked admin account ("Someone added …": they are added to
every new team) shows its person's name but mentions nobody, for a mention would put the channel in
their personal view (`linkedOnly` in `src/normalizer.js`); their own account named in it does, and
everywhere else (an @-mention, their name in a message) a linked account counts as theirs.

The thread says who it may be (`linkCandidates`): a staff person whose Contact in a knowledge base
(`kb_concepts`, found by its file name or title, as the profile cards find people) lists one of the
account's names among its `aliases`, who has its name, or whose name it is the initials of (`AB`,
`a.b.`: every word's first letter, or the first and the last name's). A thread agent may propose
one too (`request_account_link`, `account_proposals`, migration 0116), from what its thread or
its sidebar says, on its own or for the person there: a note in the account's thread, by the
agent, with the thread's link. Each is an action of the thread, a proposal first, which asks before
it links; a suggestion or a proposal never links by itself, and nothing is inferred from a mail
address or a merge key (`identities.merge_email`: it links no person of D1 and makes nobody
staff). Linking answers the account's proposals; declining one (`POST
/api/admin/accounts/decline`) keeps it, so neither an agent nor the suggestions name that person
for the account again. The thread view
names every account that is staff by itself (these, and a Discord account with a staff role) as
`toAuthor` does now, whatever its frontmatter says: its person's name while it has one (linked
here, or connected by them on Discord), else its own, so what it wrote while linked goes by the
account's name again once the link is taken back.

**A customer's people with two accounts.** The customers' people are no person of D1, so the
customers' overviews and the topic map count them by account. The accounts of one mail address
are one person there (on Slack Connect, a guest account in Adobe's workspace and the one of their
own workspace that takes over), and so are the embedded portal accounts of one address their
identity provider verified (two IMS profiles of one end user: `identities.merge_email`, migration
0114, [One person, several profiles](PORTAL-INTEGRATION.md#one-person-several-profiles)), which is
a merge key only: it is not their `email`, links them to no person of D1 and makes nobody staff
by its domain. Two accounts outside Adobe of different mail addresses, named the same (without
accents, case, punctuation or what is in parentheses after it, its words in any order:
`personNameKey`, so Teams' `MOREAU,KAI (Agency)` is Slack's `Kai Moreau`), of which both
posted, may be one person too: a new job, the agency's address and the customer's, a second
address. A name alone merges nobody, so
each such pair is a thread of the admin team's inbox ("Requests as threads", below; kind
`person`, `src/accountpairs.js`), which says one person or two people (`PUT
/api/admin/account-pairs`, `account_pairs`, migration 0106); what it said stays, also once the
names differ again. One person's accounts count as one, as those of one mail address do, with the
name of the first account (`sameAccounts`).

**Alert bots.** A bot may also only post alerts (`identities.alerts`, migration 0090, set in its
thread of the admin team's inbox, whatever its side): a thread it starts is an alert (`threads.kind =
'alert'`), also in a channel the rules make a conversation, so a channel can hold people's
conversations and a monitoring bot's alerts both (`src/alertbots.js`). Only the root decides: a
person's reply to an alert leaves it an alert, and the bot's reply in a person's thread leaves that
a conversation. The message index writes the kind (`threadKind` in the normalizer: the root's
author, the message itself or the root D1 has; a reply that arrives before its root is filed as a
conversation until the root comes), and everything after it goes by the thread's kind, not the
channel's: no agent, no Clef label (an alert's title instead), no vectors or full-text items. A
re-filing (`src/refile.js`) writes it again from the rules and the alert bots, and `plan` counts a
thread filed so as filed where the rules say; so a change of the flag re-files the channels the bot
started threads in, which makes their threads alerts, or conversations again, and takes away or
makes again what goes by the kind. Re-threading keeps the two apart in such a channel: an alert
joins alerts only, a conversation conversations only.

A bot's page also gives it the name and picture the inbox shows (`identities.display_name` and
`display_avatar`, an https image URL; NULL shows the platform's), for bots the platform says
little of: Teams gives an app's messages no picture, and names a bot by its registration, not
by its app. Without an admin's, a Teams bot's picture is its app's icon: the cron's list of each
Teams team's installed apps (`syncInstalledBots` in `src/bots.js`) points `identities.avatar`
at `/api/bots/icon` for the app definition installed (a new version is a new URL), which
fetches the definition's `colorIcon` from Graph beta (`AppCatalog.Read.All`) when an image asks,
and caches it a day; without the permission the inbox shows the initials. The name goes on its messages in D1 at once (`messages.author`, and a thread's
`last_author` that was the bot's), on those written before in the thread view (`accountAuthor`),
and in the frontmatter of the ones it writes from then on (`toAuthor`, `resolveAuthor`); the
picture is read from the account (the thread view, profile cards, the bots a reply can
mention). A Slack bot's own picture is the one its messages come with (`bot_profile.icons`),
kept on its account when it has none (`botIdentity`).

**Administration.** The admin team manages all of this in Teams and Customers (`/inbox/admin/teams`,
`/inbox/admin/customers`): ops teams and
their members (found by name or email among the people and platform accounts opspile knows;
names come from the platforms and are not edited there), the rules that file channels under a team (a name prefix like `aem-`, a Teams
team, a Slack Connect team), manual assignments of channels to a team or an org, the channels
shared with more teams, and each org's name, icon and type. A team's page suggests channels for it among the ones the admin team
holds (the rule of last resort files every channel no other rule claims there): the ones where
the team's members post, react or are members (listed from Slack, or from the Teams team, into
`channel_members`), ranked tf-idf style so that someone active in most of the admin team's
channels (an admin, say) counts for little and a member active in a few counts the most, and the
ones Clef gives the team. The cron asks Clef about a batch of the admin
team's channels every run, one question set per channel (`channel_labels`): which ops team should
follow it (each described by its rules, some of the channels it holds or follows through a share,
and its members, or none of them),
and whether it is a conversation, an alert feed or not worth following. Clef is told the channel's
name, its Teams team, its topic, its customer, how busy it is, the Adobe people who post in it
and are in it with their ops teams, the technologies seen, and its recent threads' titles; it
looks again when the channel has new activity, the ops teams change, or the label is a week old.

**The team wizard** (`src/teamwizard.js`) goes the other way: from the admin team's channels to
teams that do not exist yet. Channels are named by convention (`<product>-<customer>`), so a
prefix that three or more of the admin team's channels share (up to the first or second `-` or
`_` of a Slack or Discord channel's name, or of a Teams team's name, which is what is named so
on Teams) is often a product without a rule. The review of Teams has each such group under
**Suggested teams**, as they come up; its page lists its channels, the rules that would file them
(channel name starts with the prefix, and the Teams team's name for its Teams channels), what a
dry run of them moves, and the Adobe people present in them (members, posting or reacting; staff
with a mail address), those in the most first. Checked are the ones in at least half of the
group's channels and there more than twice as often as in the admin team's channels at large,
so that an admin in all of them does not count. When most of those are on one ops team already,
the page offers to give that team the rules instead. **Create** makes the team (with what new
teams start with), adds the checked people as members, and saves the rules, which re-file the
channels as any rule change does (`POST /api/admin/team-wizard`, `dryRun` for the preview). A
group that is no team is dismissed (`team_prefix_dismissals`, migration 0088), with its channel
count, and suggested again once more channels start with it.

**Merging teams** (`src/teammerge.js`): the admin team folds one team into another from the Merge
card at the foot of its Manage section (`POST /api/admin/team-merge`, tried first with `dryRun`,
which the card shows once a team is picked). The merge is a rule change: every rule that files a
channel under the team or shares one with it (targets `team` and `follow`) names the other team
now, so its channels are re-filed as below, and so is a channel the rules file under a third team
already whose threads have not moved yet. A channel something else would still file under the
merged team (a rule that names the team from the match, `$1`) or that has no `channels` row is
refused (409, `left`), as deleting a team with threads is. Its members join the other team,
managers as managers (everyone, where that one is self-managed), and so do its shares by hand, the
technologies and areas it follows, its agents' MCP servers, secrets, repositories and extraction
rules, its requests and the agents' questions (one of a name the other has already is the other's,
and the merged team's is deleted with it, credentials and all). What its thread agents had switched on goes: the other team keeps its
own. Its knowledge base's entries the other's has not are copied over as the person merging, and its
`systemprompt.md` where the other has none (`mergeKnowledge`, as for orgs); its catalog and areas
are then the other's, compiled from those files, and its own rows of them go. Its team row goes in
the same batch, and its knowledge base stays in Artifacts, with what was not copied, no team's
catalog any more (`syncCatalogs` compiles the teams that exist). A merge cannot be undone.

Every rule change applies at once (the page names the channels it
moved; the API still answers `dryRun` with what a change would move), and the page sends its
changes one after the other, so many can be made in a row. Applied, each moved channel is **re-filed** by a `refile` job on the
NORMALIZE queue: its thread folders move to `channels/<new org>/<new team>/…` (an object
already at the new place, from a message that arrived meanwhile, is newer and kept), its
thread rows take the new org, team and kind, and the new org and team get their knowledge
bases. A job starts from where each thread is filed in D1, and also moves what is still where it was
when the job was queued (a message filed meanwhile points the row at the new place), so several
changes to a channel in a row end up where the last one says. A large channel moves a few hundred files per job.

**Team managers.** A member of a team can be its **manager**: they get the team's own section
of its page in Teams, and its agent's, for that team only, where they add and remove members, promote
them to manager or demote them, and edit the team's knowledge base (its `systemprompt.md`
too). Teams, rules, assignments, orgs and the customers' knowledge bases stay with the admin
team. A team can be **self-managed**: every member is a manager, and so is everyone who joins.
Turning that off keeps the roles as they are; from then on new members join as members, and
managers can be demoted. The role is `team_members.role`, the flag `teams.self_managed`;
only the admin team sets the flag.

**Suggested members.** A team's page (but the admin team's) suggests the Adobe people who are likely
on the team and are not (`GET /api/admin/member-suggestions`, `src/membersuggest.js`), for its
managers and the admin team to add with one click (the same `POST /api/admin/members` as the field
above it). The team's channels are the ones it holds and the ones shared with it. Three signals,
each scaled to its best person and weighed: the team's threads they posted or reacted in over the
last six months (a reaction half a thread), the team's channels they are in (`channel_members`:
Slack's members of the channel, the Teams team's), both tf-idf style (the log of the count, times
the square root of the share of everything they worked, or are listed in, that is the team's, so an
admin active everywhere counts for little), and the topics of the newest topic map that are mostly
the team's (at least two of its threads and a quarter of the topic's), with who worked their threads
anywhere: the people `list_experts` and `list_topics` name for them. Staff with a mail address only,
as a member is. Each comes with why, in numbers and topic names. **Dismiss** leaves someone out for
the team (`member_suggestion_dismissals`, migration 0095), and so does taking someone off it, until
**Suggest again**.

**Channel requests.** A team manager does not assign channels, but asks for them: their team's
page has the same channel search the admin team adds channels with (every channel, by name,
Teams team, customer or id), and picking one sends a request, "add this channel to this team",
with an optional note (`channel_requests`, migration 0028; one open request per channel and
team). The admin team sees each in its inbox, a thread ("Requests as threads"), the number of the
open ones on Inbox in every page's header. **Confirm** there runs the manual assignment as a dry
run first and says what it would do: re-file the channel under the team (and which threads move),
or share it with the team when another team holds it. **Confirm** then makes that assignment,
exactly as adding the channel on the team's page does, and records who confirmed it and what it
did; **Decline** takes an optional reason. The manager sees each request on their team's page:
pending, confirmed (moved or shared), declined with the reason, or withdrawn (they may take an
open one back). An admin who adds a requested channel to the team directly answers the request
with it, and so does a rule that moves the channel there. Confirming closes the request first, so
one declined or withdrawn meanwhile moves nothing, and a failed assignment opens it again. Nothing
is sent by mail or chat.

A thread's agent files requests too, from its sidebar (`src/agent/channelrequest.js`): asked there
why the thread is in this team's inbox, it answers from `channel_assignment` (the rule that filed
the channel, with its note, and the rules that would without it), finds the team it belongs to
with `list_teams`, and `request_channel_reassignment` asks for it, for the person who wrote the
sidebar message, with their reason. Such a request asks for a **move** (`move`, migration 0071):
confirmed, the channel is filed under the team even when another team holds it, instead of being
shared with it (with `share`, the agent asks for the usual request instead). It names the thread
whose sidebar it came from (`thread`), which the request's thread links to. The agent files one only
while it answers a sidebar message, never on the thread's messages, which customers write.

**Membership requests.** The agent asks for people as well: asked in its sidebar to add someone to
an ops team (the person who wrote, or a colleague they name), it finds the team with `list_teams`,
and `request_team_membership` files a request (`member_requests`, migration 0096,
`src/memberrequests.js`, `src/agent/memberrequest.js`) for the person who wrote the sidebar
message, with their reason and the person: their mail address as written, or the one person the
inbox knows by exactly that name, the author when neither is given. Only staff addresses
(`STAFF_DOMAINS`) are asked for, nobody already on the team, and one request per team and address
is open at a time. An admin decides it in the admin team's inbox, or one of that team's managers on the
team's page (**People asked for**): **Confirm** adds the person as adding them on the team's page
does (a member, a manager in a self-managed team; the sign-in allow list follows), **Decline** takes
an optional reason. Confirming closes the request first, and a failed addition opens it again; adding
the person on the team's page answers their open requests. As with channel requests, the agent
files one only while it answers a sidebar message, never on the thread's messages. It is not
`request_membership`, which asks a platform's admin bot to add people to the channel itself.

**Questions.** The agent asks people too, but only when the answer unblocks what the team needs
now and only a colleague knows it: a reply the thread waits on, or a runbook for a staff-only change
someone made by hand in the thread that kb-team has none for. `ask_teammate` asks one colleague up
to three short questions, each with the agent's best guess and the other likely answers as choices
(`questions`, migration 0104, `src/questions.js`, `src/agent/question.js`). Colleagues are busy,
so the prompt never has it ask for a status a tool can read, or could with a tool it can ask for
(`request_tool`), nor whether someone did what they were asked or assigned to do, nor a fact only
to file: a knowledge-base page may stay unfinished. The tool refuses a question for a fact alone
(`ASKS_FOR`); an admin's (**Ask a colleague**, below) is for one. Only staff on one of the teams
whose inbox has the thread are asked (they can open it), never the person the agent is answering in
the sidebar, one open question per person and thread and two per thread at a time; one waits three
days.

The more likely a colleague is to leave a question unanswered, the more it must need them
(`barOf` in `src/agent/question.js`). Their odds (`missOdds` in `src/questions.js`) are the share
of their agent questions that ended without an answer: expired, **I don't know** (a typed reply
that declines too, below), and **Ask someone else** as half of one (it declines the question, but names whom to ask, so the agent learns where
the answer is). Each weighs half as much every 30 days (`HALF_LIFE_DAYS`), and the share is
smoothed toward everyone's with four questions' worth of it (`PRIOR`), so that one or two of theirs
do not decide it and a new person has everyone's (0.75, `BASE_MISS`, before there are any). One
that still waits does not count. It is one read at ask time, of the agent questions of the last six
half-lives, everyone's and theirs at once, which migration 0149's partial index covers; nothing is
kept. Up to odds of 0.7 (`FLOOR_MISS`) there is no bar, and the rules above alone decide; above,
the bar rises in a line to 0.9 (`BAR_MAX`) at odds of 1, and Clef is asked one question
(`needQuestion`) on the thread as the agent may read it (`stateOf`, without what is withheld from
it) and the question as its person would read it: whether it asks what only they can tell, which
the reply or the runbook waits on, and not a status, whether they did what they said they would,
nor what the thread, a knowledge base or a tool could give. Its p is the need. Below the bar, or
without an answer from Clef (it failed, timed out, or there is no `AI`), the question is refused
before anything is written and nobody is told; the agent is told to leave it out, or to ask someone
`list_experts` gives it who is more likely to answer, and never how likely anyone is to. Clef is
not asked about a question that would be refused anyway (one waits for them already, or two for
the thread: `mayAsk`). Its
`list_experts`, and only its, says of a colleague whose bar is 0.3 or more (`HINT_BAR`), from two
questions of their own, that they answer few of the agents' questions, for it alone: the prompt
tells it never to repeat that, and the expert finder's list on the page (`shape` in
`src/experts.js`) never says it. No person sees anyone's odds, their own included.

Measured on production, read-only, by `scripts/question-bar-measure.mjs` (counts only): 32 agent
questions in their first 16 days, to 22 people, of which 5 were answered, 16 expired and 11
still waited, none passed on or not known. No one had more than three that ended (seven none, nine
one that expired, two one answered, four two or three). One number for everyone foretold the 21
that ended better than any odds of a person's own (log loss 0.55, against 0.56 to 0.63 for
half-lives of 7 to 90 days and priors of 1 to 16), so people cannot be told apart yet: with a prior
of four, two questions of their own make a third of their odds, and the half-life, which barely
mattered, lets a holiday's expiries fade within two months. The odds at asking ranged from 0.62 to
0.83 (median 0.76), so 22 of the 24 questions for a reply or a runbook would have had a bar. Clef
gave 0.76 to 0.97 to the ten of those that asked what only the person did, decided or knew (every
runbook among them), and 0.07 to 0.35 to six of the seven that asked for a status or a reminder (the
seventh 0.80); asked only whether the reply or runbook waits on an answer nothing else could give,
it ranked them little better than chance. The bar would have refused 7 of the 24 (29%), and 3 of
the 6 (50%) asked of the quarter least likely to answer: none of the ten, four of the seven, three
of the seven that asked some of each, and one that was answered. With the eight for a fact alone,
which `ASKS_FOR` refuses, 15 of last month's 32.

Unlike the requests above, it is theirs,
not the admin team's: a thread of their inbox ("Requests as threads", kind `question`, **Questions
for you**), in their personal view and in the inbox of the first of the thread's teams they are on,
with the red badge until they answer, counted on **Inbox** in the header with everything else
that waits for them ("What waits for you"). Once closed (answered, passed on, not known or expired)
it is read for them, whenever they last opened it (`closedRead` in `src/requestthreads.js`): its
thread is theirs alone and nothing comes into it after, so the expiry's line, written at the
deadline, makes neither its row nor **Questions for you** bold, and nothing of it is counted. A personal listing has none of the admin team's kinds, and leaves what
`request_threads` tracks of them alone. Its card answers instead of deciding: **Answer** (a choice for each
guess, preset to it, and the person's own words), **Ask someone else** (whom) or **I don't know**.
A reply they type in its thread's box while it waits answers it too, as a button does, and the
agent is told the same way: their answer in their own words, or their **I don't know** when Clef
says it declines (`replyClosing` in `src/questions.js`, one yes/no question, `DECLINE_QUESTION`, on
the question and the reply; without Clef's answer it is an answer, since they did reply), their
words its note either way. One that comes after another answer or the deadline is a note of the
thread's, kept in the same batch as the close it lost (docs/STATE-MACHINES.md, "Question").
It says where the question comes from: the thread in the inbox, and beside it, for a thread on
Slack, Teams or Discord, the thread there ("in Slack": the link the thread's own view opens it
there with, `permalinkStatement` in `src/threads.js`; `originOf` in `src/requestthreads.js`), so
that they can answer the customer there themselves. The question's header icon opens it there
too, with the platform's badge, as a thread's does, and a bell's notification of it has a button
that does (see "Notifications"). Only for whoever may see the thread (`maySee`, as its view); a
thread of the customer portal has the inbox's link alone.
The agent is told as an input of its own, trusted as the person's, with what it asked the answer for
(write the runbook, update the draft) and, when it asked while answering someone in the
sidebar, to tell them with `sidebar_followup`. Nothing reaches the customer, and a question can be
asked in any turn: it changes nothing.

**Portal requests.** Customers ask as well, for a channel of their own in the customer portal:
the admin team opens one for them from its thread in the admin team's inbox, and a team's managers
on their team's page when the team follows a technology the customer picked. See [Customer
portal](#customer-portal).

**Requests as threads.** What waits for the admin team is a thread of its inbox
(`src/requestthreads.js`, `GET /api/requests`), not a page of the admin pages: a channel request,
a membership request, a customer in the portal, a merge of customers, a bot or a staff account
nobody said whose it is, two accounts of a customer's that may be one person, a conflict between the teams' technologies or their rules, one of
Adobe's GitHub organizations to install the GitHub App on (see "`github`" under "Global MCP
servers"), a thread agent's request for a global server only the admin team switches, or for the
MCP server of a team without a manager (kind `tool`, see "Tool requests"; one of a team with
managers is theirs, as a question is its person's), and what the follows of the admin team or of
a team without a manager catch (kind `follow`, see "What a follow catches"; a team's with managers
is theirs). Its key is
`request:<kind>:<id>` (`src/requestkeys.js`: the row's id, a bot's or an account's identity key,
a conflict's key), and the inbox lists it in the admin team's view only, with the team's own
threads, under a "customer" of its kind (Channel requests, Bots, Rule conflicts, …), of kind
`request`, waiting on us while it is open and resolved once it is decided; the decided ones stay
(the latest hundred of each kind). Their own type on the Type card, **Admin requests** (`f.type=request`,
beside Conversations and Alerts), filters to them, and its red badge counts the open ones while
Conversations is picked. The red number on Inbox in every page's header counts the open ones of
every kind (`GET /api/admin/requests?count=1`) with what else waits for you, and so does the admin
team's view in the inbox's switch, whose number opens them: the admin team's inbox, on Admin
requests that are unresolved (`REQUESTS` in `ui/header.js`).
Its thread is in no channel and nothing of it is posted: the
request as whoever asked said it (or, for a bot, an account or a conflict, as the inbox sees it),
what the admin team writes about it, and what was decided. What they write is the request's
**decision log** (`POST /api/requests/note`, `request_log`, migration 0100), the reply box's place;
under the messages, the card of what can be decided now, each action with what it does, its fields
and, where it can be tried, what it would change (Confirm's dry run, a merge's, a rule conflict's
side winning). Deciding (`POST /api/requests/resolve`) runs the route of `/api/admin/*` the admin
pages ran, as the person deciding, so the checks, the claim of a request and its outcome are
src/admin.js's; only what the request offers then can be run. A request's own row says what was
decided and by whom (a channel, a membership, a portal or a merge request), also when it was
decided elsewhere (withdrawn by a manager, confirmed on a team's page, answered by an assignment);
what is decided of a bot, an account or a conflict, which have no such row, goes into the log. The
kinds without a time of their own are kept in `request_threads` from when they are first seen
waiting, and a conflict that is gone (settled, or its rules changed) stays there with its title,
a resolved thread with its log (docs/STATE-MACHINES.md, "Request thread"). Read state is the
watermarks of the keys, read in the admin team's room as a thread is; a change of a request is
announced there (`{ type: 'request' }`), and the inboxes load the requests again. Old addresses of
the Requests page (`/inbox/admin?tab=requests&request=…`) redirect to the request's thread. Nothing of
this goes to the agents, the labels or the search.

**What waits for you** is one red number, the same from the header down to a row, and the numbers
add up: each thing that waits is counted in one view. **Personal** has the messages for you that
you have not read, wherever their threads are filed (the red badge's, `GET /api/waiting`,
`src/waiting.js`: your threads of the last 30 days with something after your last read), and the
questions agents asked you, with the tool requests routed to the teams you manage (`openAsked`);
the **admin team's** view its open requests, those routed to it among them; a team's view nothing of
its own (what is yours there is Personal's). Each view of the inbox's switch carries its number,
but the one on screen, and on Inbox in every page's header is their sum, but in the inbox itself,
where the views say it. In the view on screen, every card of the filters adds up to it: its rows'
red badges count what waits for you in the whole view, whatever the filters, unread only or the @
(`viewCount`, `badgePool` in `ui/inbox.js`), and a value with something for you stays in its card;
cards of several values a thread (topics, tech, involves) and a card's second part (Draft) have
none, as they would count a thread twice. An excluded customer keeps its badge, and All customers
counts it. Personal asks for the threads with something for you that it has not loaded
(`/api/inbox?view=personal&g=<entry>`), and those it does not have are not counted. The inbox
tells the header what it knows better than its last `GET /api/waiting` (the threads it has loaded,
and those you just read, `Header.waiting`, `Header.readHere`), and asks it again as it loads, at
most every 30 seconds. A click on the header's number opens the personal view while something
waits there, else the admin team's requests; a click on the admin team's number in the switch
opens its requests.

**A request's evidence.** Its first message, as its thread shows it (not the list's preview),
ends with what the request is based on (`evidence` of its kind, src/requestevidence.js): the
threads behind what it says in counts, each linked at the message that says the most (the
inbox's `?t=…&m=…`), with its quote (the message's preview), its channel and day and the platform's
permalink; then **Who could know**, the Adobe people who wrote in most of those threads (or the
managers of the teams it is about). A thread the viewer may not see (src/shares.js `maySee`; the
admin team sees them all) is named by its customer, its team and its channel only. Each kind's:

- a partner link or end: see "Partners" (`partnerEvidence`, src/orgpartners.js);
- a merge: each org named in the other's threads, and the people of each one's usual mail domain
  in the other's; the channels in the same Slack Connect or Teams team (`mergeEvidence`,
  src/orgmerge.js);
- a channel request: the channel's latest threads, and who of Adobe wrote in them;
- a membership: the threads the person wrote in, the team's managers and who wrote in those threads;
- a bot: who of Adobe wrote in the threads it posted in (its latest messages are the request's);
- an admin account: its latest messages, and who of Adobe wrote in those threads;
- two accounts, one person?: the latest messages of each, and who of Adobe wrote in those threads;
- a technology conflict: the latest threads that show each technology, and the teams' managers;
- a rule conflict: the latest thread of each channel both rules match, and the two teams' managers.

While it waits, **Ask a colleague** asks one of them (or anyone of Adobe, by address) the request's
question: a question as a thread agent's teammate gets one (src/questions.js, kind `question`, in
the inbox of their first team; migration 0117 `asked_by`), whose `thread` is the request's key. They
answer, name someone, or say they do not know, within three days; what they say is a note of theirs
in the request's decision log, and the asking one of the asker's (docs/STATE-MACHINES.md,
"Question").

Channel names and authors are not in the events, so the normalizer looks them up
(`conversations.info` and `users.info` on Slack, Graph on Teams) and caches them in D1 for a
day. These are its only platform calls. Files only move forward to a newer version, and a
tombstone is final, so a replay of pile 1 in any order rebuilds the same pile 2. Jobs of one
message run at once, so a file is written only over the object that was read for it (R2's
conditional put; read and merged again otherwise). A rule
changed in D1 by hand needs pile 2 emptied and replayed; one changed in the admin UI re-files
the channels it moves (below).

**A renamed channel is re-filed** the same way, by the same `refile` jobs: the rules read a
channel's name, its Teams team's name and its Slack Connect teams, so a channel renamed to a
name a rule maps to an org (or another team, or a kind) takes its threads along. The normalizer
notices it when a Slack rename event arrives, when a Teams notice says the channel or its team
was renamed (it looks the channel up again then), and when a lookup (a day after the last, from a
message or the cron) finds them changed; Discord renames are found by the lookups. It queues the
moves only when the rules classify the channel differently than before, before it files the
message that came with the change. A manual assignment is a rule, so a rename does not undo it
(a channel assigned to a team keeps it, and takes the org its new name gives); the teams the
channel is shared with stay. A rename event older than what D1 knows of the channel (a replay)
is left out.

**One markdown file per message**, in a folder per platform thread (the root message's id; the
root message is `<rootId>/<rootId>.md`). Message bodies are markdown themselves, converted
through a syntax tree: each platform's body is read into mdast (Teams HTML in `src/html.js`,
and the Adaptive Cards bots post there, where their `<attachment>` tag is, in
`src/adaptivecard.js`; Slack's blocks, `rich_text` first (a permalink Slack edited into a
`message_mention` is its link), tables and data tables too, and its
mrkdwn where there are none in `src/slackmd.js`; Discord's flavor of markdown in
`src/discordmd.js`, a Components V2 message's from its text displays, its pictures and link
buttons after them, `discordComponents` in `src/normalize.js`; the portal's is markdown as its
author typed it, which stays as it is but for images, which become links,
`src/portalsource.js`) and written by `src/mdast.js`, so markers and escapes are where
markdown wants them and the inbox shows what the platform shows (a Teams system notice, whose
body is an empty `<systemEventMessage/>`, is written from its `eventDetail`: "Meeting ended
after 50 s. Only Ada joined.", with the names looked up where Graph leaves them out). What
waits for a click in a card or a message (inputs, menus, buttons that open no page) is left
out. Keeping each message in its own file avoids nesting one document inside another, and
makes every file a natural retrieval chunk. There is no
per-thread rollup file; reading a thread means listing its folder.

**Folder snapshots** are a read cache beside the folders, not part of pile 2's record:
`snapshots/<folder>.json` holds every file of one folder, parsed, with its R2 version
(`src/filecache.js`). A Worker may wait on only six R2 calls at a time, so an isolate that had
not read a thread before read a thread of 300 messages in some fifty rounds (three seconds);
with the snapshot it lists the folder, reads the snapshot, and reads only the files whose
version the snapshot does not have, then writes the snapshot again behind the answer. A file
is never taken from a snapshot for a version it does not have, so a stale or missing snapshot
costs reads, never correctness; re-filing a folder deletes its snapshot, and emptying pile 2
may drop them all.

```markdown
---
source: slack
thread: slack:<enterpriseId>:<channelId>:<thread_ts>
logicalThread: slack:<enterpriseId>:<channelId>:<other_thread_ts>   # only if re-threaded
id: <ts>
at: 2026-10-14T07:37:26Z
author: { kind: person, name: …, org: …, staff: true }
editedAt: …
deletedAt: …
dropped: [color, highlight]   # only if the markdown cannot show what the platform did
raw: [<raw object key>, …]
permalink: https://…
---

The message body, as markdown.
```

```
thread key   slack:<enterpriseId>:<channelId>:<thread_ts>
             teams:<tenantId>:<teamId>:<channelId>:<rootMessageId>
             discord:<guildId>:<channelId>:<rootMessageId>
             portal:<mail domain>:<channelId>:<rootMessageId>
```

- A message that quotes another (Slack: one forwarded with it, `is_share`, or the preview Slack
  adds under a link to a message, `is_msg_unfurl`) has it below its text and above its files, as
  a markdown quote whose first line is its author, linked to it with the title
  `"Quoted message, <ISO time>"` (`quoteMarkdown` in [src/markdown.js](../src/markdown.js)). The
  inbox shows it as a card. Its words are not its author's: they count for no mentions, nor for
  the vectors of what people talk about, and editing the message leaves the quote alone.
- A Slack message's legacy attachments (what bots and integrations post without blocks: a status
  page's updates, alerts) are below its text, each its pretext, then the rest of it (author,
  title, text, fields, image, footer; its fallback where it has none) as a plain markdown quote,
  where Slack shows a colored bar (`slackAttachmentsToMarkdown` in
  [src/slackmd.js](../src/slackmd.js)). The attachments that preview a link are not read.
- New messages are new objects, so concurrent replies never contend for the same file.
- What markdown cannot say stays in pile 1 only, and `dropped` names it: a Teams message whose
  text is in more than one colour (`color`) or partly highlighted (`highlight`), as a table
  that marks some rows by colour does (`htmlDropped` in [src/html.js](../src/html.js)). A colour
  all of the text has (pasted from a document) means nothing and is not named. An agent reading
  the message is told, and reads it as it was sent with `raw_message`.
- An edit rewrites exactly one file. Earlier versions remain in pile 1.
- A deletion keeps the file as a tombstone (`deletedAt` set, body removed), so links and read
  watermarks stay valid.
- A Slack `permalink` names the channel's workspace (`https://<workspace>.slack.com/…`, from
  `team.info`, kept in `channels.domain`): a bare `slack.com` link opens in whichever workspace
  the browser used last, and people are often in several. A channel of the whole Enterprise org,
  or one shared between its workspaces, links to the workspace most channels live in. Links
  filed before a channel's workspace was known are rewritten in D1 when it becomes known.

**Enrichment on write.** When a message is copied into this pile:

- **[Clef](https://blog.cloudflare.com/clairic-extraction-model/)** (a decision model: Clef 2,
  `@cf/cloudflare/clef-2`, `CLEF` in src/label.js; README, "Measure Clef against another")
  classifies the thread: who has to act next (`us`, `customer`, `vendor`, `nobody`), what kind
  of thread it is (incident, security, question, request, alert), and urgency. Thread-level
  results live in the index (pile 4).
- **Deterministic extraction** handles structured tokens: CVE ids, URLs, ticket links,
  `org/site` identifiers.
- **Clairic** (an extraction model) handles loose facts, and only values above a confidence
  threshold are kept.

**Re-threading.** People often post a follow-up as a new root message instead of replying,
or split one request over several messages, and alert channels post the same alert again
and again. A root by the same person within three minutes of their previous root in the
channel, with nobody else's root between them, continues it (a *burst*), unless that root is
deleted by then (people delete a message and post it again, and the new one is the thread), or
someone has answered it in its thread already (then the new one is a message of its own, as the
next of several questions each in its thread). A root that only greets ("Hello Ada", "Hi team
:wave:": a salutation, the people it is addressed to and emoji, `greets`) says nothing of its own,
and its author's next root within 15 minutes continues it the same way: people greet, then take
minutes to write what it is about, and Clef reads a greeting as a conversation of its own. A root
that says nothing but @-mentions ("@<the bot>", "@Ada Lovelace", at most emoji and punctuation
besides, or not even a mention: "?", ":eyes:"; `mentionsOnly`) continues its author's previous
root within those 15 minutes the same way, with the same conditions (nobody else's root between
them, that root not deleted and not answered in its thread yet): its author is calling the bot or a
colleague to the question they just asked, and it has no words for Clef or vector search to place
it by. A mention is `@` and up to four capitalized words, what the platforms write for one, so
"@Ada can you check" says something and is Clef's to decide. Somebody else's bare mention is not
theirs to continue: one of a conversation's people, @-mentioned by name, is an addressed reply
(below), and the same mention by its own asker, after somebody else's root, or later than 15
minutes, is Clef's. In the case that showed it, a customer asked whether a tool had an issue,
then pinged the bot three and a half minutes later, 30 seconds past BURST_MS, and the ping's own
entry got an agent that asked the customer what he needed. Timing alone does not make a burst, though: people also post several
questions one by one, seconds apart, so that each is answered in its own thread. So before a root
joins its author's previous one as a burst, Clef reads the two and is asked whether the new one is
a separate, self-contained question or request (`separate`, SEPARATE_INSTRUCTIONS); at 0.8 or more
(`MIN_SEPARATE`) it is no burst, and Clef's conversation question below is asked without the
conversation it was just told apart from. Clef is not asked after a greeting or a root with
nothing to read but attachments (the explanation of a picture comes next), nor about a root that
only mentions: those are what bursts are for, and Clef takes what follows a greeting or a picture
for a topic of its own. Asked the other way round, whether the new root continues the one before,
Clef said no to most of the chat that bursts are ("apologies for that", "you did it"). Of
production's 296 burst members, the question kept apart 10 of the 13 items of an RFP's numbered
series, 5 of the 20 that were answered in their own thread, and 5 of the 252 nobody answered on
their own, which were requests of their own as well.

**Identified bot alerts** (src/alertkey.js). Before dropping ids, the normalizer indexes a bot
root's incident number (INC or OCINC), labelled incident or alert id, or incident link (host
and id, not the query). Failing that, a firing or recovery marker and a full monitor title can
identify a rule. Only a digest is added to the message row (migration 0164); existing messages
get it on ingestion or replay. Quotes, thread announcements and numbered items are left out.

For alerts and for bot roots in conversation channels the owning team enabled as signal sources,
this key decides instead of similarity, including when nothing matches. Candidates must have the
same platform, tenant, channel, kind, team and org. An incident id joins the earliest match in
14 days (`logical_via = 'incident'`). Repeated firings from the same bot with the same full
monitor title, service prefix included, join until a recovery, even one edited in place. The
next firing starts fresh. Repeats look back 14 days in alert channels, six hours in mixed
channels; recoveries look back six hours for the firing. A bare firing and a service-prefixed
copy from another bot within one minute can join if unambiguous (`monitor`). A firing edited to
say resolved can still be the original.
Both look at indexed roots, not just ones whose re-threading has run. The ordinary rules for a
conversation's own replies, splits and routed replies still apply.

For other roots the *skeleton* (the text without timestamps, long numbers, hex and UUID ids, query
strings and user agents; short numbers like status codes stay) is embedded and the most similar
earlier roots in the same channel, within 14 days, are found by vector search.

- **Alert channels:** an exact repeat of the skeleton or a near-identical root (cosine ≥ 0.97)
  is a match outright; otherwise Clef chooses between up to four candidates above 0.82 and
  "a new topic", told how long before each was posted, and a match needs a probability of at
  least 0.7. Candidates of the same group share their probability.
- **Conversation channels:** in a chat, answers, thanks, nudges and escalations posted as new
  messages ("done, you have access now", "this is a blocker, please help") share few words with
  what they follow up, people answer hours later, and the same words ("thanks!") are not a repeat.
  So Clef reads the channel's **latest three conversations** active in the last three days and the
  groups of up to four similar roots (cosine ≥ 0.6) as a transcript: each conversation's first
  message and its latest two before the new root, marked with the conversation's letter and how
  long before they were posted, then the new message, and says which conversation it continues or
  that it is a new topic. A match needs a probability of at least 0.8, and 0.99 for a conversation
  with replies in its platform threads (`MIN_CLEF_THREADED`), and for any conversation in a
  channel that replies in threads (of its roots in the last 30 days, at least five, half or more
  got a person's reply in their own: a question that is still waiting for its first reply there is
  held in threads all the same): people continue a chat with more top-level messages where the
  chat is top-level messages, and where they reply in threads, a new top-level message is nearly
  always a topic of its own, however close it reads. Folded into conversations held in threads at
  0.8, new roots got replies of their own as often as the channel's new topics; folded into ones
  without, half as often. In channels that reply in threads, those folded at Clef's usual
  certainty got replies of their own twice as often as the other folds. Comparing the new root
  with each candidate on its own spread Clef's answer over several candidates and left most of a
  chat in pieces. Platform notices ("… has joined the channel") are left alone.
- **Replies posted top-level:** somebody who answers what they just read in the channel's box,
  rather than in the thread's, posts a reply as a root: it @-mentions the person it answers, and
  it comes at once. A root that @-mentions, by name, somebody who spoke in one of the
  conversations Clef reads, less than five minutes after that conversation's latest message, is
  its *addressed reply*: Clef's usual certainty in a conversation (0.8) is enough to fold it,
  whatever the channel's habit and the conversation's thread replies, and even when it has
  replies of its own already. The fold is `logical_via = 'reply'`, and, like a burst member, it
  stays in its group when people answer it in its platform thread (below): that thread is where
  the conversation went on, so whoever answers the reply answers the group. The lower bar is only
  for the conversation the root addresses: where Clef picks another one, it needs
  `MIN_CLEF_THREADED` as before. Of production's roots over two weeks, 13 were addressed replies,
  and Clef gave 0.8 or more to three of them: a chat's answer and its follow-up, and a staff
  answer to a customer. The ten it kept apart say so themselves ("in other news", "another
  ticket", a question of their own), which is what the five minutes are for: an @-mention of
  whoever was active last, hours later, is as often a topic of its own.
- **Quotes:** a root that quotes a message (below) stays on its own, whatever Clef or a burst
  would say. Forwarding a message into the channel, or linking to one, starts a topic on purpose:
  whoever meant to continue that conversation would have replied in it, and the text that goes
  with a quote ("first step in that direction") reads like a follow-up of whatever was said last.
  The root after it can still continue it. In the transcripts Clef reads, a quote is
  `> <author> wrote:` and its text.
- **Thread marks:** a root that announces a thread (🧵, `:thread:`) stays on its own too, and
  out of a burst: nearly all of them are answered in their thread.
- **Numbered items:** a root that starts with an item number of a series ("2/14 Forms: …",
  "(3/3)", `numbersItem`) stays on its own too, out of a burst and not Clef's to fold: its author
  posts a list of questions one by one, so that each is answered in its thread. The case that
  showed it was an RFP's fourteen questions, posted in under three minutes: a burst made them one
  entry, interleaving the fourteen platform threads, and the inbox's replies would have gone to the
  last item's (src/post.js `target`). A date ("1/14/2027"), a ratio ("3/40", "50/50") or a time
  ("24/7") is no item number. Of production's 296 burst members, only that series had one.
- **Replies of its own (de-threading):** a conversation's root that people answer in its own
  platform thread holds a conversation of its own, however much it reads like a follow-up (a
  different customer raising a related problem by @-mentioning whoever was active last). One
  that has a person's reply when it is decided is not folded. One that gets its first after it
  was folded is split back out (`dethread`, on that reply): its row loses `logical_thread`
  and gets `logical_via = 'split'`, which re-threading (forced, or a burst before it) leaves
  alone for good, its root file loses `logicalThread`, the roots that followed it in a burst go
  with it, and the open inboxes reload the group (`split` in the room's `thread` event); until
  all of that is done, `split_from` names the group it left, so a retry finishes it. So the
  group's entry stops interleaving the two platform threads, and its replies go to its own
  platform thread again (src/post.js `target`, the entry's latest). An addressed reply
  (`logical_via = 'reply'`, above) and alerts stay in their group, and so does a burst member,
  unless somebody other than its author answered both it and the root of its group before it,
  each in its own platform thread (`apart`): those were two requests, each answered where it
  was asked (two feature requests a minute apart, a question and a second one). A reply to
  either can be the one that shows it. Not after a greeting (its replies greet back) nor for a
  root that only mentions (its replies answer the question it pinged for); the author adding to
  their own root answers nothing. A replay does not make such a pair a burst again. Of
  production's 296 burst members, 31 had replies of their own, and 11 of them were apart so.
- **Replies the inbox routed:** a group's replies go to the platform thread it was last active
  in, which may be a folded root's. Once one does (a person's from the inbox, the app's, or a
  thread agent's), the group's conversation goes on there, where the channel sees it: that root
  gets `routed_at` (`routeReply`, written before the post) and stays in its group for good. Its
  replies do not split it out, neither the inbox's own nor those of the people who answer them
  there, and a forced re-threading leaves it alone. Splitting it would leave the answer the
  channel read in an entry without the question it answered.

A match sets `logicalThread` on that one message file and on its thread row, always pointing at
the group's first thread. The file stays where it is and the platform thread is never modified, so undoing
the match is a one-field change. Replays arrive in any order, so an alert that is matched also
pulls in near-identical later alerts that had found nothing earlier, and a root pulls in the
next root by the same person within three minutes (15 after a greeting, or for a root that only
mentions). A conversation's root is decided from the
conversations before it, so re-threading a channel again goes oldest root first
(`scripts/replay.mjs --rethread --channel <id>`). The inbox shows a group as
one entry: the first thread's title, the latest activity and the latest member's label, the most
pressing attention of any member, and all members' messages in order. A first thread whose messages
were all deleted after a member folded into it has no activity, title or link: the next member's
stand in. A first thread that says nothing of its own (a mention and a caret, whose answer came as
a root of its own and was folded into it) has no title (`titleThread`, the **title** below), and
its first words say nothing: a member's title stands in, the latest member's first (`fold` in
`src/api.js`, as the group's own view does). A root is re-threaded 30 seconds after it arrives,
so it can be in the inbox on its own until then: a match tells the open inboxes which threads
it folded, which take those threads' own entries off the list once the group's is there (as does
a reload of the first page that has them in a group, should the announcement be missed), one
that has a folded thread open shows its group instead, and opening a member's key (a link, a
tab) opens its group too.

Vector search uses Workers AI embeddings in Vectorize, written at ingestion time so that a
message can be matched seconds after it arrives.

A second index, `CONTENT` ([src/vectors.js](../src/vectors.js)), holds what was said, for
search over topics and who talks about them: one vector per message a person posted in a
channel thread (`type: message`, with the author's `person`, `staff` and `author` key) and
one per such thread (`type: thread`), the mean of the embeddings of its title and messages
in pieces of about 512 tokens (a long thread keeps its first piece and its latest). Both
carry `channel`, `thread`, `org`, `team` and `at`; the text stays in pile 2. Two minutes
after a person posts, or a message is deleted, the thread is vectorized: each message keeps
a hash of the text its vector was made from (`messages.embedded`), so only new and edited
messages are embedded again, and a deleted one loses its vector. The cron enqueues the
threads whose vectors are older than their latest message (`threads.vectorized_through`),
which also fills the index the first time; a D1 index has a thread only while it is behind
(`threads_behind`), so a run reads those, not every thread. Alert threads (a bot's posts) get no
vectors here.
A re-filed thread's vectors are made again (its hashes cleared, a vectorize job queued), so
that they carry its new team and org; re-filed as an alert or ignored, it loses them. The
knowledge bases' concepts have theirs here too (`type: kb`, see "Search" under
[Knowledge bases](#3-knowledge-bases)), so every query of a thread's vectors names its `type`.

A third index, `SEARCH` ([src/fulltext.js](../src/fulltext.js)), is for full-text search: an
[AI Search](https://developers.cloudflare.com/ai-search/) instance with built-in storage, one
item per message of a channel thread (people's and bots', not system notices), its markdown
body as it is. It carries `team`, `channel` (a hash of the channel key: AI Search filters read
the first 64 bytes of a value, and a Teams channel key is longer), `message` (`<thread>|<id>`)
and `at`. The vectors find what a message is about; BM25 here finds the words it has, an error
string, a hostname or an id, which an embedding blurs. Its items are kept in step by the same
job as the vectors: each message keeps a hash of its team and text (`messages.indexed`) and
its item's id (`messages.search_item`), so an edit uploads one item again (a re-upload under
the same name replaces it), a deletion takes it away, and a re-filed thread's items are
uploaded again under the new team (re-filed as an alert or ignored, it loses them). A failure
leaves a message's row as it was, so the next run tries again, and does not keep the vectors
from being made; an item whose deletion failed keeps its id until it is gone. Search only
counts and shows an item whose message D1 has and is not deleted, so a deleted message's words
are never found, whatever is left in the index. A job uploads at most 100; `threads.indexed_through` tells
the cron's sweep which threads are behind. AI Search's own vectors (the instance is hybrid)
are not used yet: the `CONTENT` vectors already do that part.

### 3. Knowledge bases

One [Artifacts](https://blog.cloudflare.com/artifacts-git-for-agents-beta/) repository per org
and one per team: a pile of markdown files with git history.

```
kb-org-<slug>    what we know about this customer or vendor, across all teams
kb-team-<slug>   product and process knowledge for this team, across all customers
kb-person-<key>  what we know about one end user of an individual channel (below)
```

**An end user's knowledge base.** In an individual portal channel (see "Individual channels" under
"Customer portal") each customer is their own, so its thread agents do not learn into the org's
knowledge base, which every other end user's thread would read: each end user has one of their
own, `kb-person-p<24 hex>` (kind `person` in `knowledge_bases`, made by the first turn of their
first thread, src/individual.js). Its key is a hash of who they are: the address their accounts
are one person by (an embedded account's merge key, `identities.merge_email`, or a standalone
portal account's mail address), so two IMS profiles of one person have one knowledge base, and
without an address the account's identity key. An embedded account counts as theirs only while it
verified the address in the last 30 days (`identities.merge_at`), as the portal counts it. The end user of a thread is its first customer
author. It is laid out as a customer's (`LAYOUT`: Customer, Contact, Site, Project, …, no catalog
type and no stack drawing), and indexed for the search under its own key (`person` in the
concepts' vectors), which no team's or customer's search asks for. The team's knowledge base and
its `systemprompt.md` are as in any channel; the org's is neither read nor written there, nor its
`systemprompt.md` appended. Adobe's people read it as any knowledge base (`mayRead`); it is not
listed on the Teams or Customers pages yet.

The repositories follow the [Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md)
(OKF v0.2), the formalised [LLM wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)
pattern: one markdown file per concept (a site, a known issue, a playbook, a decision), YAML
frontmatter with a required `type`, links between concepts, an `index.md` per directory and a
`log.md` at the root. Provenance is in each concept's frontmatter: `sources` lists the threads
(permalinks) a concept was learned from, with who said it and when, and footnotes tie claims
to them; `generated` says which agent wrote it and when, and `verified` will record staff
review. Every change is a commit, so a bad memory is a `git revert`.

[Thread agents](#thread-agents) are the writers (and in an individual channel, the end user's
own, above). A thread's agent writes its team's and its
customer's knowledge base, those of the teams its channel is shared with (`channel_teams`), and
those of the teams that follow a technology its thread shows (`team_follows`, see "Following
technologies"); every other team's it reads but cannot write (src/agent/repos.js, `accessibleRepos`). Code, not the agent, writes `index.md` and `log.md`
and stamps `generated`, and a write that is not a well-formed concept is refused. For now
every write is trusted and lands on `main`; staff review comes later, against the git
history and the trust tiers OKF derives from `verified`.

**Layout.** OKF fixes no taxonomy; ours does, so that every knowledge base is laid out the
same way and a concept is found by its type (`LAYOUT`, src/agent/okf.js). The types and their
directories are the ones the agents had settled on most:

| type | directory | |
| --- | --- | --- |
| Customer | `customer/` | kb-org only |
| Contact | `contacts/` | one person, at `contacts/<first-last>.md` |
| Site | `sites/` | kb-org only |
| Tech Stack | `tech-stack/` | |
| Project | `projects/` | kb-org only |
| Known Issue | `issues/` | |
| Incident | `incidents/` | |
| Decision | `decisions/` | |
| Playbook | `playbooks/` | |
| Product Area | `product-areas/` | |
| Reference | `reference/` | anything else worth looking up |
| Vendor, Product, Feature, Category | `products/` | kb-team only: the team's catalog of products (see "Labels and facts") |
| Stack Drawing | `stack.md` at the root | kb-org only, one per customer, written with `draw_stack` (below) |
| the customer's icon | `icon.png` (`.jpg`, `.webp`, `.gif`) at the root | kb-org only, a picture and no concept, set with `customer_icon` ("A customer's own icon") |
| a product's icon | `products/<id>.png` (`.jpg`, `.webp`, `.gif`) beside `products/<id>.md` | kb-team only, a picture and no concept, set with `product_icon` ("A product's icon") |

A type of its own goes in a directory named after it. The agents' prompt lists the table, and
`kb_write` refuses an agent's concept of one of these types anywhere but its directory, a type
spelled otherwise, a customer's type in a team's knowledge base, a catalog type in a customer's,
and a Contact that is not one person named after its title (a list of people,
`contacts/people.md`); people's edits in the editor are not held to it (but for the catalog's
own checks, which hold everyone). Concepts written before it stay where they are until an agent changes
them, which moves them (the prompt says so). People are a Contact each, an
[OKF concept](https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md#4-concept-documents)
like any other: its `title` their name as the platform shows it, its `description` who they are
to us in one sentence (which the inbox's profile cards show), `aliases` the other names they go
by, and `resource: mailto:<address>` (OKF's "canonical URI for the underlying asset") when a
message shows it. A customer's knowledge base has everyone who works on its threads, the
customer's, partners' and Adobe's people, with their role on that account; a team's has its own
members and the colleagues and partners it works with across customers, and never a customer's
people. A member's Contact in their team's knowledge base is their **profile** on the team, the
same for every customer: its description what they do on the team and own, its body what they
know (products, areas), the customers they work with most and how to reach them, with sources.
Every agent's prompt lists its team's members, the busiest first, with the path of each one's
profile and whether it is there yet (`team-members`, src/agent/teammembers.js), and asks it to
keep them as threads show what the members do: their role on one account still goes to kb-org.

**Diagrams.** Beside the concepts, a knowledge base holds diagrams: `.dot` files, Graphviz DOT
with the FMC attributes of the stack drawing's renderer (src/fmc.js: `fmc` on nodes and clusters,
`request` on channels), drawn as FMC block diagrams. A diagram goes beside the concept it belongs
to, which links it (`reference/delivery.dot` beside `reference/delivery.md`); it has no
frontmatter: its title is the graph's `label` and its description the `//` comment it starts
with, as `index.md` lists it (`(Diagram)`), and its commit says who wrote it. Agents write them
directly with `kb_write`, whole, as they write concepts (the prompt teaches them the notation),
and people in the editor, which draws one beside its text as it is typed (by the renderer
Worker, below, or where there is none by the page's renderer, `/inbox/fmc.js`, imported the
first time one is opened). Graphviz cannot run in a Worker (it is
WebAssembly compiled from bytes, which Workers refuse), so every write of a `.dot` is checked by
src/dot.js instead: the DOT grammar, the edge operator of the graph's kind, the FMC kinds, at most
400 nodes and 64 KB. A write it refuses says which line; what passes, Graphviz then lays out on the
server, and a write of what dot calls an error is refused with dot's words (src/diagrams.js). The
drawing itself takes any DOT: a kind it does not know is drawn as the default one, and attribute
values are written escaped.

**The renderer Worker.** Graphviz runs on the server in a Worker of its own,
`helix-opspile-graphviz` (src/graphviz/worker.js, graphviz/cloudflare.config.ts), as the agents'
computers run their programs: a wasm build of dot (`@ai-ecoverse/wasm-graphviz`, built by
homescoop: dot_static with the core renderers and the dot and neato layouts linked in, no expat,
zlib or cairo) is the `graphviz` image of the computers' bucket (scripts/computer-images.mjs,
not offered to teams), and a SLICC kernel with its root in memory runs it, one kernel per isolate,
booted with the first layout, its processes Dynamic Workers (`LOADER`). A layout is a run of
`dot -K<engine> -T<format>` with the DOT on its stdin, ten seconds at most (src/graphviz/
render.js), after which the kernel is ended for the next one to boot. It has no public address:
the inbox Worker's service binding (`GRAPHVIZ`, its `Graphviz` entrypoint) is its only way in,
with `layout` (dot's output) and `render` (the FMC drawing of src/fmc.js, `drawLayout`, the same
the page draws, from `-Tjson0`: the layout without dot's drawing instructions, which src/fmc.js
does not read, a third of `-Tjson`'s size; dot's output crosses the kernel's pipe, and its size,
not the layout, is what a large diagram's time goes to). A write is checked with `-Tplain`. It is deployed before the inbox Worker, which binds it; until its image is in
the bucket, or when it fails, writes are checked by src/dot.js alone and the editor draws in the
page (`/inbox/fmc.js`). The editor asks it first (`POST /api/diagram`, for every internal user,
who reads the knowledge bases), so the editor needs no Graphviz of its own where it is deployed; a diagram the renderer
cannot lay out in its ten seconds is answered 503, and the page draws it itself. dot is in the agents'
image too, for laying out a diagram in the shell before writing it.

**Agent instructions.** Each knowledge base may have a `systemprompt.md` at its root (a
concept of type `System Prompt`). A thread agent's system prompt ends with those of the knowledge
bases it writes (`instructions-from-staff`, src/agent/staff.js), read again before each model
request; HTML comments in them are left out. Only what is about the thread is there in full: its
team's, then the customer's (in an individual channel, the end user's). Every other team whose
knowledge base it writes and that has instructions gets one line, its knowledge base by name
(`kb-team-<slug>`), its name and why it is on the thread: the channel is shared with it, or it
follows a technology, an area or (a public thread) a customer the thread shows, by name; above the
lines, that each team's instructions are its `systemprompt.md`, for `git_read`, before writing to
its knowledge base and when the thread turns to its work, and that a `kb-team` in them is that
team's, not the agent's. A shared team is a line too, though its people work the thread: its file
is written for its own channels' threads and covers what the team's own does (drafts, escalation,
what goes where), so in full the two would be rules of equal weight for one thread, and a share
doubled the section (a team's file is 3,200 to 4,300 characters; in the 105 thread agents whose
prompt was written from 2026-12-08 12:00 to 2026-12-09 11:00 UTC the section was 4,900 characters
on average and up to 15,600, ten of them over 8,000, from up to four teams' files, most of them
followers'). The whole section is at most `STAFF_CHARS` (6,000 characters, about 1,700 tokens):
when it is longer, the lines go first, from the last (followers before shares), into one that
names their knowledge bases; then the files are cut, each to an even share of what is left (one
shorter than its share stays whole and leaves the rest to the other), at the end of a paragraph,
with a note that the rest is in the file (test/staff.test.js has the worst case: two 16 KB files,
two shares and 30 followers). Only people write them,
whoever may edit the knowledge base, in its **Knowledge base** section: agents' writes to `systemprompt.md` are refused, so a
prompt injection cannot change what later agents are told.

**A repository that cannot be read** is not an empty one. The agent's reads go through `tryRead`
(src/agent/repos.js), which tells what is not there (an empty repository, one that does not exist,
a missing file) from a read that failed, and logs that one (`{ route: 'agent', kb: 'read', repo,
error }`). The `knowledge` section then says of that knowledge base, `stack-drawing` of the drawing
and `instructions-from-staff` of the instructions that they could not be read just now, instead of
"(empty so far)", "no stack.md yet" or nothing, and that the agent must not write them anew.
`draw_stack` and `customer_icon` (but for `find`) refuse, writing nothing, and the git tools' error
names the repository and says that it is not known to be empty. The sections are rendered again
before each model request, and pi patches those that changed, so the note is gone with the first
request after the repository is back.

**Stack drawing.** A customer's knowledge base may have a `stack.md` at its root (a concept of
type `Stack Drawing`, src/stack.js; a `Tech Stack` concept is one platform's setup, in
`tech-stack/`, which a part's Note may link to): how their site is put together, as Markdown that reads as it
is. A summary, then `## Parts`, a table of `| Layer | Part | Tech | Note |` (the layer by its
name or id, Tech the id of a tech stack entry where one fits, read through the catalog's moves, or
`own` for what the customer built; every write sets it as the catalog has it, src/stacktech.js: an
id that moved becomes the one it moved to, a part without one whose name a technology covers,
src/products.js `coveredBy`, gets that one, and an id no team has is refused for an agent and kept
for a person; only the Tech cells change, and the agent or the editor is told what was set), then `## Flows`, a table of
`| From | To | What |` between parts by name, then any notes. Two optional columns say more:
a part's Kind (an agent, the default, a storage, a channel, a person or an external system)
and Group (a frame in its layer), and a flow's Kind (by default what is named goes from From to
To; `read`, `write`, `modify` or `request`); they are written only when a row has one, so a file
without them reads and writes as before. The tables are read and written
through a markdown tree (src/mdast.js). The thread agents keep it with `draw_stack`, which
writes the whole drawing from parts and flows (they read it first and give its hash as `base`;
its other frontmatter, such as `sources`, and its notes stay), and people edit it in the editor
like any concept. A write of `stack.md` that cannot be drawn (no parts table, an unknown layer,
a flow between parts that are not there, more than 40 parts or 60 flows) is refused whoever
writes it (`checkConcept`), so the inbox can always draw it. `GET /api/kb/stack?org=` answers
it parsed, by layer, with who wrote it and when (its `generated` stamp), for whoever may read
the knowledge base; the inbox draws it (ui/stack.js) as an FMC block diagram, a part under the
pointer or the focus lighting its flows and naming them. Without one, the inbox draws nothing:
the drawing is the only customer-level record of what a customer runs, which its thread agents
keep, and Clef's answers are each thread's. Every write of `stack.md` also keeps its parts (but
people) in D1 (`org_stacks`, migration 0084, src/orgstacks.js) for the inbox's list by customer;
the cron reads the drawings of knowledge bases that have no row yet.
The agents are told to keep it current: every turn's system prompt has a `stack-drawing`
section with the drawing's parts by layer and its hash (the `base` for `draw_stack`), or that
there is none, the technologies Clef saw in the customer's channel threads of the last 90 days
(`thread_tech`, at 0.8 or above, with how many threads showed each) that no part is, and the
parts none of them showed (retired, or only not talked about); when the file could not be read, only
that (above); the prompt asks them to draw it once they know what serves the customer's
pages, and again in the same turn a thread shows a part, flow or change it lacks, only from what
someone said or showed. The day-later wrap-up asks again.

How it is drawn: src/fmcstack.js makes the drawing DOT, Graphviz (`@viz-js/viz`, in the browser)
places it, and src/fmc.js draws it after the
[FMC visualization guidelines](https://www.fmc-modeling.org/visualization_guidelines). The layers
are rows in their order, top to bottom (the n-tier layout), each a grey frame with its name in a
column at its left, as wide as the others; people above them, and then the layers are in a frame
of their own, the system of interest, with external parts beside it (the standard arrangement).
Agents are rectangles, storages rounded, people human agents; a flow between two agents passes
a channel, labeled with what passes, and a request's channel has the R, pointing from the part
that asks; a flow to or from a storage is its read, write or modify access. Edges run across and
down only, with rounded corners, each on a track of its own in the corridor between two rows;
the tracks are ordered to cross as few edges as they can and spread evenly, and a corridor that
is too narrow (or narrower than the others) gets the room it lacks there, not every corridor
more. Edges that leave or enter a node's side the same way share a port, an edge tree with one
arrowhead; an edge to a channel keeps a port of its own. Node lines are twice as thick as edges.
Where the guidelines pull apart, the drawing decides so: a node's size says how important it is
(the parts with the most flows are larger, two sizes only), never how long its label is (it is
wrapped, then cut) nor how to dodge an edge; the layers' order wins over fewer crossings, which
only the order within a row may reduce; flows within a row run left to right, the rows top to
bottom; the corridors are as wide as each other unless one needs more, so edges are as far from
their nodes everywhere, at the cost of some being longer than they need. The renderer takes any
FMC block diagram as DOT (`fmc` on the nodes and clusters); `npm run ui:dev` shows the
guidelines' figures drawn by it at `/__dev/fmc`, and Helix 6's architecture
(`scripts/fmc-helix6.dot`, written from the OmniGraffle canvas of adobe/helix-home's
docs/architecture.md). A cluster's `class` of `fmc-zone-<edge|pipe|author|dev|oversight>` tints
an architecture's zones, faintly, as that drawing does.

**Editor.** A team's page in **Teams** and a customer's in **Customers** (`/inbox/admin/teams/<team>`,
`/inbox/admin/customers/<org>`, ui/admin.js) have their agent's sections (ui/agent.js) after their own: **Thread agents**,
**Tools and MCP servers**, a team's **Extraction rules**, and **Knowledge base**, its files and
history beside an editor for `systemprompt.md` and the concepts. Beside every section, whoever may look
at the knowledge base talks to its agent (see "The knowledge base's sidebar", under Thread agents). Members of the admin team, and
team managers for the knowledge bases of their teams and of the customers their teams own,
change them there. The files of a knowledge base but `systemprompt.md` and its Clef areas (`areas/`) are everyone's on its team (`pathOwner`, src/agent/kbwrite.js, which takes a path only as it is: `./systemprompt.md` is refused)
(`mayWrite`, `write` on each knowledge base of `GET /api/kb`): a team's members write their team's,
and the members of the teams that own a customer the customer's. Every internal user (src/kbaccess.js `isInternal`: the members of every ops team, and Adobe's people on none) sees every team's agent there read-only (its
files, history, thread agents, tools and MCP servers: the API answers them `GET`s only, and
says per knowledge base whether they may change it, `may`, and write its files, `write`), as every thread agent reads them,
and every customer's the same way: whoever sees a team's or a customer's page reads its knowledge base and
talks to its agent, on a team that owns it or on none. Someone signed in from `SIGNIN_DOMAINS` who is not Adobe's sees none. A team owns the customers with a channel filed under it or shared with it
(`threads.team`, `channel_teams`; ignored channels aside), so ownership follows the channels
when they are re-filed or shared; src/kbaccess.js says who looks and who changes. What the
members change is only their
own settings, whether the agent's thinking shows in their inbox (see *In the inbox*, below). It saves as you type: a pause of a second (or leaving the file, or ⌘S)
commits the file, authored by the person and stamped `generated: { by: human:<email> }`,
through the same write path as the agents' (OKF checks, indexes and log written by code).
A save names the blob it was written from, so a colleague's or an agent's newer version is
never overwritten unseen: the editor offers to load theirs or save over it. `index.md` and
`log.md` are read-only there. It asks only in the page (no native dialogs, which a debugger
attached over CDP dismisses), and only when edits could not be saved or before a delete; the
one exception is leaving the page (Back, reload, closing the tab) with edits that could not be
saved, where only the browser's own prompt can ask.

Teams lists the teams you manage (all of them for the admin team), and for everyone else every
team with a knowledge base, under **Other teams**; Customers the customers (for the admin team)
or the customers of your teams with a knowledge base, by name, each with its agent's channels
and its entries. A team's or a customer's own section is for whoever manages it, so the others
see its agent's sections only. An entry is a file other than
`index.md`, `log.md` and `systemprompt.md`; `knowledge_bases.entries` keeps the count, which
every write updates (and opening a knowledge base, when its listing is complete),
and the cron counts the knowledge bases not counted yet, a batch per run, over their whole tree.

**Thread agents per channel.** **Thread agents** shows, for each knowledge base, the channels it
learns from (a team's: the team's channels; a customer's: theirs, in every team) and whether
each one's [thread agent](#thread-agents) is on; its tab, and the lists, count those with an
agent. The admin team, and the managers of the team that owns a
channel (the team of its latest thread), turn its agent on or off there, right away (no
question: it is one channel, and switches back as easily). The switch is a row in
`agent_channels` with who set it and when. A team's knowledge base also has the team's
default, **On by default** (`agent_teams`, after a question in the page, since it switches many
channels at once): on, every channel of the team that nobody switched has an agent, the
channels it gets later too. A new team starts with it on (the admin team's name for it in
`changed_by`), and with the [agent tools](#agent-tools) all but `post_message` and `any_thread`
and the [global servers](#global-mcp-servers) `github`, `fluffyjaws` and `slack_channels` on for
the team (those marked `newTeams`); the teams from before that have them as they had them, and deleting a team
deletes them. A channel nobody switched has an agent when its team's default or
`AGENT_CHANNELS`, the deployment's default, turns it on. Alert channels have no
agents. Turned off, a channel's agents stop at their next message and skip their wrap-up;
their drafts and what they filed stay.

The channels of a [portal app](PORTAL-INTEGRATION.md)'s organizations show as one group under the
app (`apps` in `GET /api/kb/channels`, one `accessChannels` call to the `PORTAL` binding when any
row is a portal channel): its host, how many of them have an agent, a link to the app on the
Portal page for those who may open it, and in a team's knowledge base which default the app's new
organizations follow. Each row is titled with its organization's name as its members are told it
(the name the admin team set on the Portal page, else its IMS name), its channel name after it.
A portal that fails leaves the rows ungrouped, with a note above them saying so; the portal's own
error goes only to the log. A row missing from a full list (the portal lists its first 500
channels) stays ungrouped with a note too.
Whoever may switch some of an app's organizations has three buttons on its group, after a
question: **Turn all on** and **Turn all off** switch those whose agent is not so already (a row
each in `agent_channels`, in one batch; a channel that follows its team's default and is already
so stays following it), **Reset to default** deletes their rows, so they follow their team's
default again (`PUT /api/kb/agent { repo, app, enabled }` or `{ repo, app, reset: true }`). Only
the app's organizations in that knowledge base change, and only those of teams the caller
manages; the others are counted (`skipped`), not named. A portal that fails changes nothing
(`502`), since which channels are the app's is unknown then.
The per-channel switches of MCP servers and tools name the app too, and their filter finds it.

**MCP servers.** **Tools and MCP servers** lists a knowledge base's **MCP
servers**: those of its team (`kb-team-*`) or its customer (`kb-org-*`), which the agents of
that team's or customer's threads may call from code mode (see [Thread agents](#thread-agents)).
Whoever may edit the knowledge base adds, checks, edits, switches and deletes them. A server is a
name, an `https://` URL, what it is for (the agents are told), request headers for its
credentials (sent once, sealed with `TOKEN_KEY`, then shown by name only) and optionally the
only tools agents may call. Opspile sets `Referer` itself, the address of the thread an agent
calls for (see "The calling thread" in [Thread agents](#thread-agents)), so it cannot be one of
the headers. Adding or changing one connects to it and lists its tools. Above
them are the [global servers](#global-mcp-servers), with a switch for the team (in a team's
knowledge base) and one per channel the knowledge base learns from. In a team's knowledge base
the per-channel switches fold, the channels switched on their own first and then by portal app and
name, with a filter when there are many; in a customer's they are all there is, so they are shown
unfolded.

Every page has the same header (`ui/header.js`, `ui/header.css`): a switch between **Inbox**,
**Teams** and **Customers** (`/inbox/admin/teams`, `/inbox/admin/customers`, one page, each team and
customer with its agent) for every member of a team, the admin team's requests being threads of its inbox
("Requests as threads", the number of the open ones on **Inbox**),
**Topics** (`/inbox/topics`, [below](#topic-maps)) and **COGS** (`/inbox/cogs`, its Experiments
at `/inbox/cogs/experiments`, [below](#cogs)).
Each opens as it was left in that browser tab: the header keeps every page's address
(sessionStorage) whenever it changes, so **Inbox** comes back with its team, filters, sort,
unread, the open thread (where it was read) and "view as", and each admin section with what was picked in it, at
its section and file. From the inbox, what is on screen picks what the others open on:
Customers the customer on screen (the open thread's, or the one customer filtered on), Teams
the team picked (in the team views). With nothing on screen for them, they open as they were
left. The inbox, not opened yet, opens from a team's page on that team. The address names the
team or the customer, its section and the file open there in its path
(`/inbox/admin/teams/<team>/kb/<file>`; README, "Addresses"), and each team, customer, file or section
opened is a history entry, so the browser's Back and Forward step through them; going between
the admin sections is one too. Their addresses from before (`/inbox/admin?tab=…`, and
`/inbox/kb`, where the knowledge bases had a page of their own) redirect there (`tab=`, `view=`,
`path=`, `repo=`, or the inbox's `org=` and `team=`). The admin
pages are always the admin's own, also when they came from a "view as" inbox. On a phone the switch is
the page you are on, with a menu of the others.
Your menu, behind your face and name, is the same on every page (`ui/menu.js`, which draws it
into each page's empty `#menu`; `Header.init` starts it): three columns under who you are (you
and your view: View as, Personal view, Following; Notifications, Thread Agent with your tools for
agents, Agents outside the inbox with your connected agents, Translation; Appearance, Keyboard,
Show me around and Log out), side by side on a screen
1000px wide or more, one under the other below that, so a phone has the single column it always
had. **Appearance** is the color scheme, the system's (the default), light or dark, kept per
browser (`ui/header.js`). The rest are your settings, the same everywhere, and each is set where
you are: what needs the inbox's state is shown in the inbox, and other pages say where it is or
link to it. View as switches the inbox in place, and from another page opens the inbox as that
person (`?as=`); the agent's reasoning has the open thread's channel in the inbox only, and other
pages say that a thread open there sets it; Keyboard lists the page's own keys (the inbox's few,
the knowledge-base editor's ⌘S in Teams and Customers, the search field's Enter on Topics) and
opens the inbox's sheet of every shortcut there, or the inbox with it (`#keys`); Show me around
starts the inbox's tour there, or opens the inbox with it (`#tour`).

**Search.** The inbox's search finds concepts too (`GET /api/search`'s `kb`,
src/kbsearch.js): those of the knowledge bases of the view's teams (a team's view: the team; the
personal view: the viewer's own teams, not those of the channels it shows) and of the customers
those teams own, as far as the viewer may read them (src/kbaccess.js), so nobody on a team
finds any, and a merged customer's is the one it was merged into. Artifacts has no search, so D1
keeps what is searched (`kb_concepts`, migration 0094, src/kbindex.js): a row per markdown entry
(not `index.md`, `log.md` or `systemprompt.md`), its blob hash, its frontmatter's `type`, `title`
(else its first heading, else its file name), `description`, `tags` and `aliases`, and the first
8 KB of its body. Every write updates the rows of the files it changed from the work tree it
pushed; the cron reads the knowledge bases not read yet in full (`knowledge_bases.search_commit`
NULL: never, or a write's update failed; a new knowledge base has nothing to read), 30 a run,
the teams' first, reading only the blobs whose hash is not the row's. Each concept also has a
vector in `CONTENT` (`type: kb`, the knowledge base's `team` or `org` slug, an end user's as
`person`, `repo`, `path`), the mean of the embeddings of its names, type, tags, description and
body in up to four pieces, made by the cron, 100 a run, for the rows whose blob changed since (`embedded` NULL); the
threads' queries ask only for `type` `message` and `thread`. A query is embedded once for the
threads and the concepts. A concept matches by its words (every word of the query in its title,
aliases, type, tags, description or body: 0.4, plus up to 0.8 for the words in its title or
aliases and 0.3 for those in its tags, type or description) and by meaning (its vector, by the
threads' thresholds: a similarity of 0.6 and within 0.12 of the best), the scores added; only
what `kb_concepts` has counts, so a vector left behind by a deleted file finds nothing. The ten
best come with their knowledge base, type, title, description and, where the words are in the
body (or it has no description), the part of the body around them as markdown: whole lines from
the first with a word (a long one from shortly before it, a code block from its fence), about
280 characters, a heading as bold text and images by their text, which the inbox renders as it
renders messages (its links as text: the entry is the link). The MCP server's
`search_threads` returns them as `knowledge`, and `get_knowledge` reads one.

The agents search them the same way with `search_knowledge` (src/agent/kbsearch.js, `searchBases`
in src/kbsearch.js): a question or a few words, in exactly the knowledge bases the agent may name
(`accessibleRepos`: its team's, its customer's and every other team's; in an individual channel its
end user's instead of the customer's, see "Individual channels"), or one of them (`repo`), never a
GitHub repository. Its hits are the inbox's, by the ids git_read takes (`kb-team`, `kb-org`,
`kb-person`, `kb-team-<slug>`) and whether the agent may write them, as text for the model and as
`{ query, searched, hits }` for a codemode script. What the index answers of any other knowledge
base is dropped, and the D1 rows are read for those knowledge bases only. An end user's vectors are
under `person`, which the index keeps as a number (the people of messages), so no filter finds them
by slug: the first 60 of their concepts are fetched by id (`getByIds`) and compared with the query
in the Worker. A call costs one embedding of the query, a `CONTENT` query for the teams' knowledge
bases and one for the customer's (768 queried dimensions each, about $0.000008), and four or five
D1 reads (the agent's repositories, the knowledge bases, the concepts by their words, which reads
every row of the knowledge bases searched: under 900 rows in December 2026, and the rows the
vectors found): about $0.00002 in all. A concept written a moment ago is found by its words at
once and by its meaning once the cron made its vector.

The repositories are created through the Worker's Artifacts binding (one namespace per
environment, `helix-opspile` and `helix-opspile-stage`) as soon as their org or team is
known: when the normalizer discovers a channel, it makes sure the repositories for the
channel's org and team exist, and the cron creates one for every team in D1, so a team that
was added by hand gets one before it has any channel. `knowledge_bases` in D1 records the
repositories that exist and their git remotes. Internal slugs (`_unassigned`) get none.

### 4. Fast index

- **D1** holds the queryable index: containers, threads (last activity, last speaker,
  classification), people and their platform identities, ops teams, and read watermarks. It
  answers the inbox queries, for example "everything waiting on us for my team" or
  "everything from this customer in the last 7 days".
  It keeps one piece of text: each message's first 200 characters as one line of plain text
  (`messages.preview`, written by the normalizer), and the latest one of every thread
  (`threads.last_text`, derived with the other `last_*` columns), so the inbox's rows show
  the latest reply without reading the thread. Threads indexed before it was kept (migration
  0035) get it from the cron, a few hundred per run, the most recent first
  (`src/previews.js`, from the latest message's file in pile 2).
- **One Durable Object per ops team** holds live read state. UI clients connect over
  WebSocket, read events fan out to everyone on the team immediately, and the object writes
  them back to D1 in batches, a couple of seconds later (`FLUSH_MS`). Once a batch is written,
  the room says which reads it had (`reads`); the inboxes reload on that, since one that reloaded
  on the read itself would still have the thread unread.
  New messages, reactions and drafts are announced in the room of every team whose inbox
  has the thread (a shared channel's are in several). A message posted in the last hour that
  mentions people it did not mention before (a new message, or an edit that adds a mention)
  names them in its announcement, with who wrote it, for their notifications; a backfill, a
  replay or a late catch-up names nobody.
  An inbox on screen reloads its first page (and the open thread, if it changed) half a second
  after an announcement. A tab in the background does not: it notes which threads changed and
  catches up when it is shown again, unless a bell watches the inbox it shows (bells are checked
  on its reloads). The thread agent's status is not polled from the background either. A socket
  that was down has missed what its room announced, so when it comes back the inbox and the open
  thread reload, in the background tab's case once it is shown.
- The index is derived: a `messages` row per pile-2 file, and a `threads` row recomputed from
  its messages on every write (last activity by a person, last speaker and whether they are
  staff, title, message count), so it is the same in any replay order. Alert threads use the
  last message of any kind, because they consist of bot posts.
- The UI is one static page, served by the Worker at `/inbox` behind Cloudflare Access: facet
  cards (status, type, next actor, urgency, kind, customer, platform) on the left, threads in
  fixed-height rows in the middle, and the thread as a chat on the right (customers on the
  left, Adobe on the right, with reactions and images; only your own messages are blue,
  colleagues' are grey like the customer's). Avatars are the Slack profile picture
  or the Gravatar for the email; the customer's icon is the favicon of their mail domain.
  Reactions are kept in D1 (`reactions`) from Slack's reaction events and from the reactions
  Teams reports on each message.
- **Search** is the box over the thread list (`/` jumps to it): one search over the view on
  screen, a team's inbox or the personal view (`view=personal`), on every platform at once, Slack, Teams and Discord alike (`GET /api/search`,
  [src/search.js](../src/search.js)). It looks three ways and adds them up. By meaning: the
  query is embedded (bge, with its instruction for short queries) and the `CONTENT` index
  answers with the team's message and thread vectors and those of the channels shared with it;
  a match needs a similarity of 0.6 and to be within 0.12 of the best one. By the words of a
  message: `SEARCH` with BM25, every word in one message (Porter stemming: "purged" finds
  "purge"), the recent boosted; the best scores 0.7, the others by their BM25 score relative to
  it. By the words of the thread: every
  word of the query in the title, the channel or the customer (the more of them in the title,
  the better), or in a fact (a URL, ticket, CVE, site, the problem). Members of a re-threaded
  group count for its entry, and D1 decides what the viewer sees, as for the inbox. The results
  take the list's place, best match first, each with the message that matched (its words
  marked); opening one scrolls the thread to that message. The filter cards count and filter
  the results, j and k step through them, and Esc or **Clear** brings the inbox back.
  Above the threads, under **Knowledge base**, are the entries of the knowledge bases about the
  query (`kb`, [src/kbsearch.js](../src/kbsearch.js), see "Search" under
  [Knowledge bases](#3-knowledge-bases)), the first three and then **N more**, each a link to it in
  the editor of its team's or customer's page, with the markdown around the words (else its
  description) rendered by the messages' renderer, four lines at most; the filters are the threads' and leave them be.
- **Search names** suggest themselves under the search box as you type
  ([ui/searchnames.js](../ui/searchnames.js)): every customer, partner and vendor, channel, and
  person (Adobe's, and customers' by account) the inbox has threads of, matched in the page by the
  start of each word typed (or the name without its spaces), without case or accents, a channel
  by its group too (a Teams channel by its team, a team's Main channel by the team alone, shown
  as the inbox titles it), those of the inboxes on screen first, then the busiest. The page asks for them once
  (`GET /api/search/names`, which the browser keeps ten minutes) and asks the Worker nothing as you
  type. The Worker never reads D1 for them in a request either: the cron builds them at most once
  an hour ([src/searchnames.js](../src/searchnames.js), a scan of threads and one of messages,
  a second or more of D1 each), in the five-minute runs, in turn with the tick's other heavy jobs
  (src/schedule.js), its two scans ten seconds apart (`pacedDatabase`, src/d1pace.js) and on a read
  replica where there is one (`scanDatabase`), some 25 seconds in all, and writes them to pile 2's read cache (`snapshots/search-names.json`,
  beside the folder snapshots), which an isolate keeps five minutes. Before the first build the
  answer is no names, which the page asks for again a minute on. Names, numbers and team slugs only: no mail address, for
  every internal user, as Customers and Teams show them. Picking one (a click, ↓ and Enter)
  searches for its threads instead of the words (`in=org:<slug>`, `channel:<key>`,
  `person:<id>`, `account:<author key>`, kept in the address beside `q`): the threads of the
  customer (and those about it, as `org=`), of the channel, or that the person posted in, with
  their latest message there, latest first, in the view on screen, from D1's indexes alone
  ([src/searchentity.js](../src/searchentity.js); no vectors, no full text, no `LIKE` over every
  thread). While names are suggested the words wait a second's pause, not a quarter's, so typing
  a name does not search for each of its beginnings; Enter with none picked searches for them.
- A click on a facet value picks it; Shift-click, or the ≠ beside it, excludes it (negative
  filters, as in klickhaus): picked values of a card are OR'd, excluded ones AND'd, and the
  cards AND'd with each other. The URL keeps both, `f.<facet>=a|b` and `not.<facet>=c`; a
  picked value is tinted and outlined in the accent colour, an excluded one is struck
  through, and a plain click stops excluding it.
- The thread list has the personal view and a view per team the viewer is in, switched above
  the list (for a member of two teams: *Personal · Admin · Helix*). **Personal**
  (`view=personal`, and the default: any address without `team=`) has the conversations in the channels you posted or
  were mentioned in during the last 90 days (`PERSONAL_CHANNEL_DAYS`), whichever team they are filed
  under (all of their threads, not only the ones you are in; no alerts), and the ones that show a
  technology you follow (see "Following technologies"). A post that was a draft you accepted (the
  agent's or a colleague's, sent as it was or edited; src/drafted.js, as your involvement with a
  customer counts it for half) keeps a channel for half as long, 45 days
  (`PERSONAL_DRAFTED_DAYS`); a post in your own words, or a mention of you, for 90. A channel you
  last posted or were mentioned in longer ago fades from the list: its threads leave it, except
  those you posted in or were mentioned in yourself (at any time), the ones you follow, and, for a
  customer you starred as a regular, its channels you ever posted or were mentioned in. Only the
  list fades: opening, replying, posting, the rooms the inbox listens to and personal search keep
  going by the channels you ever posted or were mentioned in (`inPersonalView`;
  `inPersonalInbox`'s `fade: false` for search), and the red badge and the waiting counts still
  count your mentions and replies everywhere. An unread thread of a faded channel counts in
  `elsewhere` for the teams whose inboxes have it. A new post or mention brings the whole channel
  back (`inPersonalInbox`, `messages_person_at`, migration 0140). A channel that fades while the
  list is open keeps its threads on screen until the list is loaded afresh (another view, a
  reload), as the list stays put: this is deliberate. The list puts the
  latest activity first (a person's last post, or for a thread only bots posted in its last
  message). For Personal, D1 selects the viewer's visible member keys once per page, groups them
  for the cursor, then reads the root (if visible) and up to five latest visible members from the
  same selection. This saves a second database round trip without caching anyone's access.
  A team's inbox pages its own channels' entries from `inbox_groups` (migration 0124: each
  entry's thread count, messages and newest activity, kept by triggers as its threads change;
  docs/STATE-MACHINES.md, "Team inbox entry totals"), not from its threads: an alert channel
  files tens of thousands of them under its team.
  Personal keeps only the customer and platform cards (one customer is picked
  at a time); filters on the cards it does not show do not apply there, and are kept for the team
  views. Unless the expert view is on (the user menu, the `expert` setting), it is the simple
  one: a column of customers by logo and name instead of the cards, and the list by customer
  until one is picked. A customer's ≠ in that column, or a Shift-click on it, excludes it as on
  the cards (`not.customer=` in the URL, and in a bell on the view): its threads leave the list,
  and it stays at the end of the column, struck through and out of the red badge of **All
  customers**, with or without threads, until a click brings it back. **All customers** drops
  the pick and what is excluded. The column goes by blocks, with a line between two of them: the
  customers you **starred** first, whatever they have unread; then those with **unread** threads
  (or something that waits for you); then your **regulars** by posting hours (with a star, active
  or not); then the others; then the **inactive** ones (faded until something is unread). Within
  each block by your **involvement** with each customer (`standing.score`, the same score as
  below), most first, then by name. While the pointer is on it, the column holds its places
  (`columnPlace`): what comes in, a star, or a score that rises, moves its customer up; what you
  read, an unstar, or a score that falls, moves it only once the pointer has left the column (or
  after a while away).
  With the pointer elsewhere it is in its order as it is, but for the open thread's customer. Your
  regulars are the customers you have posted in often lately, counted in
  posting hours rather than messages (an hour you posted in a customer's channels counts once, an
  afternoon of thirty replies as much as one of three; an hour whose messages were all drafts you
  accepted, the agent's or a colleague's, half: `draft_events` tied to your message,
  src/drafted.js), each halved every two weeks of its age,
  over the last 90 days: a customer is one at about three such hours this week, or six a fortnight
  ago; for someone who posts little, two fifths of their most involved customer's will do, but no
  less than one and a half (`involvementOf`, `regularsOf`). So a customer you work in all day is one
  at once, one you have worked in for months keeps it through a lull of two weeks, and a burst two
  months ago or a drive-by post makes none. Inactive are the others you have neither posted to
  nor been mentioned in for two weeks (`standing` of the personal view's first page,
  src/standing.js). A customer you star is one of your regulars too, whatever your posting hours
  say and whether you have been active there or not, until you unstar it (`starred_at`, added to
  the regulars after they are worked out from your hours). A regular's star is filled, and a click
  on it takes it out of your regulars: its star goes, and what you posted there so far no longer
  counts toward them (unless it was a regular by its star alone: then only the star goes, and its
  hours keep counting). The others have, on hover, a star's outline, which stars them, and a mute:
  a muted customer leaves your personal view until you post or are mentioned in one of its channels again (that
  channel comes back, with its threads), or a thread of it you follow has activity again; what came
  before the mute no longer counts (`POST /api/standing`, `customer_marks`). Each can be undone
  from the note it leaves; none changes what you may see or work.
  Beside each customer's heading in the list by customer are the key parts of its **stack**:
  the first part of each layer of its [stack drawing](#3-knowledge-bases), top to bottom, Other's
  left out (`stacks` of `/api/inbox`, from `org_stacks`, src/orgstacks.js); a customer without a
  drawing has none. A click on them shows the drawing (`GET /api/kb/stack`, ui/stack.js) under
  the heading; the thread's tech stack dropdown has a link to the same.
  Its first card, **Show**, is one choice, **For you**, **Needs a hand** or **All recent**, a row
  each (`showsCard` in ui/inbox.js; `mentions=1` in the URL is For you, `hand=1` Needs a hand,
  ⌘⇧M switches For you and All recent). In the expert view each row counts what it would keep with the
  other filters, Needs a hand once its list was loaded. Needs a hand is the last paragraph below,
  under "Needs a hand". All recent is the list above. For you keeps what the red badges count,
  as Slack's do: the threads that mention you and the threads you are in (you posted or were
  mentioned in them), read or not (`mentioned`, all the thread's mentions, or `posters` has you),
  and a question an agent asked you (`forYou`); with unread only, the unread ones of them. So the
  red badges never count what For you hides. The customers without such a thread leave the column while it
  is on. The pick last made (`you`, `recent` or `hand`) is kept in the browser
  (`opspile.personalshow`) and opens the next visit; without one it is All recent. An address with filters says which. Team views do not
  have it:
  their Involves card has Me (you posted or were mentioned).
  Its second card, **Following**, is what you follow yourself (ui/follow.js's state: products,
  topics, customers, people and threads), a row each, with or without threads: a thread has the
  follows it matches (a product it shows, a topic Clef put it in, its customer, someone who posted
  in it, the thread itself; `followKeys`), and a click keeps the threads of the follows picked
  (`f.follow=tech:da|org:acme`), ≠ leaves one out, as on every card. A thread that came in another
  way (your channels, a mention) matches none. Its title has **Find more**, or, while the
  suggestions of what to follow (below, "What to follow, suggested") have some on a signal of
  yours that no list of them has shown you yet, an accent dot and how many are new (`suggestMark`;
  shown ones are kept in the browser, `opspile.followseen`): a click opens them in a dialog. The
  inbox asks for them when the personal view shows, again after a follow changes (once the ask on
  its way is back, if one is) and every half hour, never while viewing as someone; a failed ask
  leaves the last answer, or no mark, and the next waits 30 s, doubling with each failure in a row
  up to the half hour. Team views do not have this card: a team's follows are its page's.
  Its live updates come from the rooms of your teams and of the teams those channels are
  filed under; in the rooms of other teams, only about those channels (scoped sockets,
  `src/room.js`). Someone on no team (no-team mode, `SIGNIN_DOMAINS`) has only this view.
  A **team's** view
  (`team=<slug>`) puts what needs you most first and has every facet card. First comes the
  status (unseen and critical, unseen and hot, you, waiting too long, they went silent, team on it,
  the rest); within a status, the score of `ui/rank.js`, boosted trees over what the inbox knows
  of a thread (how long ago, who is waited on, urgency, resolved, kind, …) learned from Clef's
  pairwise judgements of production threads, from what people open in the list and from which
  customers get answered first (`npm run rank`, see the README), plus how close the thread is to
  you (mentioned you, you posted, 🛟 or 👀 by a colleague). Opening a thread by clicking it in
  the list records the pick, with the threads on screen and their features, in `rank_events`
  (`POST /api/rank/pick`, migration 0040), for that training. A facet value with threads
  you have not read has its label in bold, and a red badge counts the messages for you that you
  have not read yet, as Slack's badge does: those that mention you, and in a thread you posted or
  were mentioned in (any member of a re-threaded group), the messages of others since you first
  were in it, and a bot's that answers you (the latest person's message before it, or your post
  as the app, is yours: an agent's `post_message` answers you as a colleague would, admin-bot
  your `@admin-bot add`; its answer to someone else is not for you). Your own posts (as you or
  as the app, `app_posts`) and system notices never count. A notice naming you does not make
  later messages in that conversation replies to you. The badge counts each message once (`unreadForYou`, `unreadInYours` in `src/threads.js`). Nothing you have read
  counts, and you have read a conversation up to your last post in it, in any of its threads and
  from wherever you posted (`inboxReadFacts` computes the badge and read state together): a reply never adds to the badge, and
  a thread folded into the conversation later brings nothing from before it. A bot's reply moves no `last_at`,
  which is people's, so it makes the thread unread by itself, the row previews it (`bot_reply`),
  and opening a thread reads it up to its latest message (`any_at`). An open request that waits
  for you (a question an agent asked you; in the admin team's inbox, its requests) counts one,
  read or not, until it is answered or decided. The same red badge is on the customers of the
  personal view and on its rows, and on the views of the switch (what waits for you there), which
  add up to Inbox's in the header ("What waits for you", below); a thread's
  "N replies" is bold and blue while it has replies you have not read.
- **Channels a message names** (`#name`, or `#C…` where Slack sent the id without the name, as
  it does for bots) are resolved when the thread is read (`src/channelrefs.js`, the `channels`
  of `/api/thread`), so channels opspile learned about later are named too: the thread shows
  `#name`, linked to the inbox that has the channel (the view on screen if it does, else your
  team's, else Personal) with the channel's customer picked, or to the channel on Slack or
  Discord when it is in none of yours. Inbox titles and last texts get the names of the ids.
  **Links to a channel** (not to a message in it) are resolved the same way, on every
  platform (`src/channelurl.js`, the `channel_links` of `/api/thread`): a Teams channel's link
  in a Slack message, or a Slack channel's in a Teams post, opens the channel's threads in the
  inbox, and a bare link shows `#name`. A link to a channel that is in none of your inboxes
  stays a link to its platform. A link names the channel's workspace, and only a channel there
  is the one it means; Slack's app links (`app.slack.com/client/T…/C…`) name a workspace, which
  under Enterprise Grid is one of the org's that channels are filed under (`channels.group_id`,
  their `tenant` being the org).
- **The list stays put** while it is the same list (the same view, filters, unread only and
  Mentions):
  reading a thread neither moves nor hides its row. Every thread it has shown stays in it,
  read or not (unread only is "unread when the list was opened"); the rows in view, and those
  scrolled past, keep their order, and the rows below them are sorted as the view sorts.
  Threads that come in since (new ones, or with unread only, read ones with a new message)
  are added at the end of a team's list, except critical and hot ones, which come in right
  below the rows you have seen; in the personal view, threads with activity since that you
  have not seen in it come to the top. Another filter or view, unread only, or a click on the
  view already shown sorts it afresh; the thread open then stays, if it passes the filters.
  With unread only, the filter cards' counts are of what is unread now, so they go down as you
  read, while their rows keep their order as the list's do.
- **Notifications** are shown by the browser while an inbox is open (a tab, or the installed
  app, also in the background), through the service worker, so that a click opens the thread
  in the inbox already open, or in a new one. The inbox stays on the view on screen (Personal,
  or a team's inbox with its filters) when that view can show the thread, and only otherwise
  switches to the closest that can, Personal first; a new window opens the view the inbox that
  showed the notification was on, by the same rule. There are three kinds, settings of the person in
  D1 (`person_settings`, `GET`/`PUT /api/settings`), so every device has them: a message that
  mentions you (on unless turned off in the user menu; the room's announcement says whom it
  mentions), a new message from someone else in a thread of yours (you posted in it, were
  mentioned in it or put 👀 on it, in any thread of its group; on unless turned off, and the
  announcement says whose thread it is; bots' messages and edits do not count, and a message
  that mentions you notifies as a mention), and a **bell** on a view. The bell above the
  thread list turns notifications on for the view on screen with its filters (picked and
  excluded); a thread of that view that gets a message you have not read then notifies you.
  One of an agent's question has a button, **Open in Slack** (Teams, Discord), that opens the
  thread it comes from there (`origin`, src/pwa.js); browsers without buttons have the click.
  The inbox listens to the rooms of the teams its notifications need (all of yours, for
  mentions, your threads and Personal), checks a bell on the inbox on screen when it reloads,
  and fetches the first page of a belled view that is
  not on screen when its room announces activity. The menu lists the bells, each opening its
  view or turning it off. Inboxes in several tabs show one notification per thread, and none
  for the thread you are reading, nor while viewing as someone else. The first visit asks once
  (a toast) whether the browser may show them; browsers only ask on a click.
  A page sees the browser's permission, not whether the system shows the banner (on a Mac,
  System Settings or a Focus keeps Chrome's banners off while Chrome says "granted"). So the
  menu's **Send a test notification** sends one with the chime and asks whether a banner
  showed; if not, a dialog (`ui/notifyhelp.js`) walks through the system's settings, with
  drawings of System Settings on a Mac, for the browser and the installed app's own entry. While
  the browser blocks them, the menu says how to allow them again. Once the browser allows them,
  the inbox sends "Notifications are on" once in a tab and once as the installed app, with a
  toast asking whether it popped up. `/inbox/@me#notify=help` opens the troubleshooter.
- The toolbar is the same on the inbox and the admin pages: the pages on the
  left, and on the right whoever is signed in, with the view on screen under their name. Their
  name opens your menu, the same on every page (`ui/menu.js`): "View as" (admin team; while it
  is on, a chip next to the name says whose inbox this is and leaves it in one click), the
  notifications, the keyboard shortcuts, and **Log out**, which is Access's
  `/cdn-cgi/access/logout`. Live updates are not shown while they work; the
  toolbar says "Reconnecting…" when a WebSocket has been down for a few seconds.
- The inbox's keyboard follows Slack's where the inbox has the same thing (`SHORTCUTS` in
  `ui/inbox.js`, shown by ⌘/, `?` or "All keyboard shortcuts" in the menu; Ctrl and Alt for ⌘
  and ⌥ off a Mac): ⌘K searches, ⌥↑/⌥↓ (with ⇧, the unread ones) go through the list, also
  from the reply box, ⌘⇧A is unread only, ⌘⇧M mentions of you (not in Chrome, whose key it is, as in Slack), ⌘⇧K a new thread (⌘N is the
  browser's), ⌘. shows or hides the sidebar, ⇧Esc reads every thread in the list, F6 moves between
  the filters, the list, the thread's messages, its reply box and the sidebar (⌘F6 too, as F6 is
  the browser's), ⌃1…9 (Ctrl+Shift+1…9 off a Mac) picks a view, ↑ or ⌘↑ in an empty reply box
  edits your last message (without one, puts the last message in focus) and ⌘⇧\ reacts to the
  last one. On a message in focus ↑/↓ move, `e` edits it, `r` reacts, `m` (or the menu key, ⇧F10)
  opens its menu and Esc goes back to the reply box. Esc in the reply box leaves it (what was typed
  stays), and Space and ⇧Space page through the open thread wherever the focus is not on
  something Space presses or types in, not the list the browser would scroll after a click on a
  thread. Every Escape the page takes is kept from the browser, which would leave full screen on
  a Mac. In the text boxes ⌘B, ⌘I, ⌘⇧X, ⌘⇧C, ⌘⌥⇧C, ⌘⇧U and
  ⌘⇧7/8/9 write (or take off) markdown, and a link pasted over words becomes theirs. The inbox's
  own keys stay: `/`, `j`/`k`, `e` (resolve), `a` (the Thread Agent).

### 5. Stats (klickhaus)

Not a pile of its own but a copy of pile 4 for statistics: one row per message in ClickHouse,
for [klickhaus](https://github.com/adobe/klickhaus)' opspile view (`opspile.html`), which has
the facets, the chart and the long time ranges of klickhaus' other views
([src/clickhouse.js](../src/clickhouse.js)). Every thread in D1 is exported, of every team and
kind (channels the rules ignore never get there).

- **No text.** A row is the message's metadata (when, which platform, channel, team and the
  teams it is shared with, org; its author's kind, relation, name, mail domain and ops teams;
  whether it was edited, its reactions, mentions and files) and its thread's classification:
  the title, whether it is resolved, who it waits on, Clef's label (who acts next, kind,
  urgency and its level, `resolved_p`) and the facts (tickets, sites, CVEs, URLs, the problem). Its `url` opens the
  thread in the inbox's personal view.
- **As the inbox shows it.** The label, title, resolution and facts are the inbox entry's: a
  re-threaded group's latest member's label (with its agent's answers), its first
  thread's title, the facts of every member, and resolved by a staff ✅ on a member's root or
  its agent (until a customer writes again)
  or else by Clef (`resolved_p` ≥ 0.5). Who it waits on is the inbox's `waiting_on`: Clef's
  next actor, except that a thread where Adobe posted last never waits on us, an unlabeled one
  waits on us when the customer posted last, and a 🙏 after the last message leaves nothing
  pending. The urgency level is the inbox's bucket (none is low).
  So exporting a thread exports its group; a group of more than 100 threads exports only the
  threads that changed and its first.
- **One table, rows replaced.** `opspile_messages_raw` is a ReplacingMergeTree keyed by
  `(timestamp, thread, message_id)`; `_version` is the export's time, so the latest export of a
  message wins, and `_deleted` makes it a tombstone: a deleted message, and every message of a
  thread re-filed as ignored. klickhaus reads it through a view with `FINAL`. Rows are kept 18
  months.
- **Written by the Worker.** An export reads D1 only, and POSTs `INSERT … FORMAT JSONEachRow`
  with `async_insert=1&wait_for_async_insert=1` to `CLICKHOUSE_URL` as a user that may only
  insert there (credentials in headers). What D1 did not keep before (the author's kind, edited,
  the number of files: `messages.author_kind`, `edited`, `attachments`, migration 0041) is read
  from pile 2 once and kept; the normalizer writes it for every new message.
- **When.** A message written queues an export of its thread three minutes later, after the
  label job; the label job queues one when it writes a label, and so do re-threading, a reaction
  and a re-file. A job queued before the thread's latest export is dropped, so a burst exports
  once. Each thread remembers what was exported (`threads.exported_through`, the row's
  `updated_at`, and `exported_at`); the cron enqueues up to 1,500 threads a run, newest first,
  whose rows are behind: a message written since, a label, an agent's answer or re-threading since the
  export, or a re-file (which clears the watermark). That is the backfill too, and the retry: a
  failed insert leaves the watermark as it was. Without the `CLICKHOUSE_*` bindings nothing is
  exported.
- **Not re-exported by itself:** a renamed org or a changed type, a partner domain, team
  membership and shared teams. A thread's rows take them on with its next export.

In the inbox, the header has **Stats** for members of the teams in `KLICKHAUS_TEAMS`: it opens
`KLICKHAUS_URL/opspile.html` in a new tab, filtered to the customer and team on screen.

## Read state

Read state is a **watermark** per person per thread: "has read up to message timestamp X".

- **Unread for me:** the thread's last message is newer than my watermark.
- **Seen by somebody else, not by me:** another member of my team has a watermark at or past
  the last message, and I do not.
- **Unseen by the whole team:** nobody on the team has a watermark at or past the last message.

Neither platform exposes other users' read state for channels, and each exposes the
signed-in user's own state only coarsely, so opspile owns read state. Most of it is
**inferred** rather than clicked:

| Signal | Effect |
|---|---|
| Person posts a message in the thread | Their watermark moves to that message |
| Person reacts to a message | Their watermark moves to that message (Slack `reaction_added`; Teams reports reactions on the message) |
| Person opens the thread in opspile | Their watermark moves to the last message |
| A message is edited, or a reaction is added by someone else | No change; edits never make a thread unread |
| Bot or system message | Stored and shown, but does not count as new activity; a system notice is no reply either, and titles a thread only when nobody said anything in it |

### Status piles

The inbox sorts every thread into one pile, most pressing first: **critical** (critical
urgency, nobody at Adobe has seen it), **hot** (high urgency, unseen by Adobe), **you** (you
posted or were mentioned, and the customer spoke last or you were mentioned), **waiting**
(waiting on us longer than 15 min / 1 h / 3 h for critical / high / normal), **silent**
(waiting on the customer or a vendor longer than 30 min / 1 h / 1 day: follow up, chase the
vendor, or close; for normal and low urgency, Saturdays and Sundays in the viewer's time zone do
not count), **team** (your team is in it and all is well) and **quiet**. Who a thread waits on is
Clef's `next_actor`, except that a thread where Adobe posted last never waits on us (the label can
be stale or wrong), and an unlabeled thread waits on us when the customer posted last; the
API sends it as `waiting_on` (`us`, `customer`, `vendor`, `nobody`), and the inbox's Waiting on
card has Us, Customer, Vendor and Nobody. In a vendor's thread (see "Vendors") the other side is
the vendor: one that waits on someone outside Adobe waits on the vendor, whatever its label
calls them. Admins can look at the inbox as another person, read-only.

### Needs a hand

`GET /api/inbox?view=hand` (`src/hand.js`) lists the entries of the viewer's personal view they
could help with: unanswered conversations in what they follow. It answers with the personal view's
own entries (the same shape, so the page reuses its rows), each with `hand: { reasons, staff, send, connect? }`.
The server picks loose candidates; the page applies the exact overdue threshold (`WAIT_US`, with
weekends not counting for normal and low urgency, see "Status piles"), as it has the viewer's time
zone.

An entry is a candidate when, over all its members (`COALESCE(logical_thread, thread)`):

- it is in the viewer's personal inbox (`inPersonalInbox`) **and** one of their follows matches it
  (`followedByPerson`): a channel they only posted in or sit in is not enough. `reasons` says
  which follows matched (`tech`, `area`, `org`, `person`, `account`, `thread`, with the name
  `GET /api/follows` gives it), by a query over the page's entry keys modelled on `followersOf`;
- it waits on us (`waitingOn`, `us`), is not resolved (`isResolved` of the entry's `resolution`
  verdict and label), not imported, not an alert or ignored, and not on Discord, where people
  cannot post. A portal entry only where the viewer may post (`mayPost`); any other where they
  may work it (`mayWork`, which their follow grants). "Can reply" is that authorization **and** a
  send path (`sendPath`, `src/post.js`): Slack and Teams send as the person (`hand.send:
  'person'`), the portal through its Worker (`'portal'`), only where bound; Discord and an
  unbound portal have none, so are left out. For `person`, `hand.connect: true` says the viewer
  has not connected that platform's account (`connections`, read once per request), so the page
  can say "connect your account to reply";
- fewer than `IN_HAND` (3) counted staff messages (`staff = 1 AND counted = 1 AND deleted = 0`,
  `STAFF_COUNTED`, as the expert finder's `inHand` counts them) across its members, unless a
  colleague (not the viewer) put 🛟 on it: `hand.staff` is that count. The signals are read as the
  page's `signals(t)` reads them (`signalsOf`);
- no colleague (not the viewer) put 👀 on it since the customer last wrote (always, when Adobe
  wrote last);
- its last activity is within 14 days, and the viewer did not dismiss it.

**The page** (`ui/inbox.js`, "needs a hand") is the personal view's third pick, **Needs a hand**
(`hand=1`, the dropdown's hint "No Adobe answer yet, in what you follow"). It asks `GET
/api/inbox?view=hand` when the pick is made or opened by an address, again once a minute while it
is on screen, and when a follow changed. The entries the inbox has not loaded (older than its
pages) are merged into its list as `fillWaiting` merges entries, the others stay as they are; the
answer's keys with their `hand` are kept apart, and the list keeps those that are also **overdue**
(`overdueOnUs`, the rule of the Waiting too long pile: `WAIT_US` by urgency, weekends not counting
for normal and low, in the viewer's time zone, one function for both). They are listed flat, not by
customer, best first by the team order's score within a pile (`baseScore`: rank and closeness);
the customer column and the filters still apply. The list stays put as the others do (see "The
list stays put"): reading a thread neither moves nor hides its row, a row once shown stays while
the list is the same, threads that come in since arrive at the top as in the personal view, and
re-picking Needs a hand sorts it afresh; a row taken off with Not for me leaves, and its Undo
brings it back where it was if it had been seen, else by score. A row has a third line: "Because you follow …"
(the names of `reasons`), the count of Adobe replies if any, 🛟 when a colleague asked for help,
"Connect Slack/Teams to reply" with `hand.connect`, and **Not for me** (not while viewing as
someone): `POST /api/hand/dismiss`, the row leaves, an Undo note calls `DELETE`; if the `POST`
fails the row stays and the error is said. The answer of a Not for me or an Undo changes the
list only for the viewer, view-as and scope that started it (else it is dropped, and the next load
shows the server's rows). A refresh's entries the inbox holds keep a read made while it was out
(`keepReads`, as for added ones): only activity past that read is unread. A failed load (the first, or a refresh) is an error with Try again, never "nothing
needs a hand": with rows shown they stay and a small error note with Try again follows the list;
with none the error replaces the empty message, until a load succeeds. A load starts only on the
personal view's own data (not a team's while the view changes; a reply for another scope is dropped
and asked again once the personal data is in), and the minute's refresh skips a hidden tab and
stops when the view is left. With nothing to show it says "Nothing in what you follow needs a hand right now."
with a button to find something to follow (ui/followsuggest.js).

Newest first, at most 100 entries: v1 has no paging. Candidates are read in rounds of 100 from at
most 300, so what the filters drop does not end the list early. Under "view as" (`as=`) the list is
the person looked at's, read-only, as the personal view's is; dismissing is refused (403) there.

**Dismissals** (`hand_dismissals`, migration 0142) are `(person, thread)` rows keyed by the entry's
key when the person dismissed it, matched at read time against the entry's key **or any member's**
(the expansion `inEntries` uses). So a dismissed entry stays dismissed when another thread is folded
into it, or when it is folded into another entry; and a member split out of a dismissed group, that
was not the dismissed key, comes back as its own entry. `POST /api/hand/dismiss` resolves the given
key to its entry and needs `mayWork` (404 otherwise, as an unknown thread, so it tells nothing);
`DELETE` is the undo and removes the entry's or a member's row. Both are idempotent and touch only
the viewer's own rows. The rows are person-keyed, idempotent and resolved at read time, so the
interleaving is in the page: a refresh in flight while a dismissal or undo lands, answers out of
order or for another scope, a failed load. [docs/models/HandList.tla](models/HandList.tla) models
it (see "Needs a hand" in [STATE-MACHINES.md](STATE-MACHINES.md)).

### Attention

Read state answers "who has seen this"; attention ranks what that means for the person
looking, most pressing first:

1. **Nobody at Adobe has seen it**: no staff member at all (in any team or none) has posted,
   reacted or opened the thread since its last message. Staff become people in D1 the first
   time they post, so their reads count even outside the ops teams.
2. **You were mentioned** after you last read the thread (a platform mention, or your full
   name in the text).
3. **A teammate was mentioned** after they last read it.
4. **Nobody on your team has seen it.**
5. **You have not seen it.**

Alert threads skip the first level: they are bot posts and nobody outside is waiting.

## Backfill

A reply whose root has never been seen (it was posted before ingestion started, or before
the bot joined) triggers one request for the thread's history: `conversations.replies` on
Slack, the message and its `/replies` on Graph. Every message lands in pile 1 marked
`via: backfill` and is normalized like a live event, so pile 2 cannot tell them apart. The
`backfills` table makes the request idempotent. An error that stays (the bot is not in the
channel) ends a request. Any other leaves it open: the queue retries it, and the cron sends out
what is still open after an hour, an hour apart, until the thread has been quiet for a week.

## History import

What a channel had before the inbox did is read on request (`scripts/import.mjs --since <day>`
or `--days N`, `src/history.js`): for every known Slack and Teams channel, the threads started
since, page by page, one `import` job on the NORMALIZE queue a page, which sends the next. Slack's
`conversations.history` lists the roots posted since (a thread's replies with
`conversations.replies`); Graph lists a channel's threads by their latest activity, with
`$expand=replies`, and the first one quiet since before then ends the listing. A page stops
after about 300 messages, and the next job goes on in the same page. Pages are a few hundred
subrequests each, so they are spread out: the script starts each channel at its own second, and
a channel's next page waits 30 to 60 seconds, so that a queue batch rarely holds two. Alert channels are left out
unless asked for (`--alerts`), and ignored ones always.

- **Only what the inbox does not have.** A thread with a message heard of any other way (live, a
  backfill, a catch-up) is left as it is; one imported before is imported again, the same keys,
  so nothing changes but what changed since.
- **Filed like any message, waking nobody.** Pile 1 marks them `via: import`, and the normalizer
  files and indexes them as usual, mentions and reactions too, but sends no agent poke,
  re-threading, label, vector or full-text job, no file copy, no backfill (the import has the
  whole thread, its root perhaps a moment behind), no export job (the cron's export sweep takes
  them, newest first) and no announcement to the inboxes.
- **Imported threads.** `messages.imported` is set while every pile-1 object of a message is the
  import's (`MIN` on upsert, so in any order), and `threads.imported` while every message of the
  thread is. Such a thread was over before the inbox began: it is read by everyone (`readState`,
  the red badge, the other teams' counts), waits on nobody (`waitingOn`, in the inbox and in
  klickhaus), is quiet in the status piles, and says `imported` to MCP clients. The cron's
  vector and label sweeps leave it out, and so does a re-file (which exports it again, and
  moves its vectors only where it has some); `replay.mjs --relabel`, `--vectorize` and `--index`
  make them when wanted (with `--imported`, only theirs). Their labels announce nothing: the
  inboxes that follow what one shows hear of it with its next live message. A message of it heard of otherwise (a reply, an edit, a Teams reaction)
  makes it a live thread like any.
- **Progress** is `history_imports`, one row per channel: where the next page starts (the
  platform's cursor, and how many roots of that page are done), and how many pages, threads and
  messages so far. A page moves the row on only from where it started, so one delivered twice
  moves it once and sends no second next page; a newer import of the channel replaces the row,
  and the older one's pages stop. An error that stays (the bot is not in the channel, Graph
  refuses it) ends it; any other is the queue's to retry (a rate limit backs off), and one that
  outlives the retries leaves the row open with its error, for `--resume`.

## Labels and facts

Two minutes after a person posts, the thread is labeled (later posts reuse the same label job,
and an unchanged thread is never labeled twice):

- **Clef** answers four questions: who acts next (`us`, `customer`, `vendor`, `nobody`), what
  kind of thread it is (`incident`, `security`, `question`, `request`, `access`, `people`,
  `meeting`, `other`; alerts are `alert` without asking), urgency (0–3) and whether it is
  resolved. The state it reads is the thread as text, with every author marked as Adobe staff
  or customer. A vendor's thread is asked the other way round (`VENDOR_QUESTIONS`, see
  "Vendors"): its authors outside Adobe are the vendor's, and who acts next is `us`, `vendor` or
  `nobody`. `access` is about permissions and getting into tools; people joining, leaving,
  being introduced or away are `people`; scheduling and sharing a call's notes are `meeting`.
- In the same call, Clef answers a yes/no question per **area** (a topic, in the code and the
  inbox's Topic filter). Areas are authored: each is a file at `areas/<id>.md` of a team's
  knowledge base (type `Area`: its `title` the name, its `description` what Clef is asked, "Is
  this thread about <description>?", `enabled: false` to stop asking it), compiled into `areas`
  (migration 0086, src/areas.js) with the team's catalog, on every write and by the cron. The id is
  the file's name, so a rename (its title) keeps its labels. Clef asks every team's, each id
  once (the admin team's, else the first team's by name, that is on), the built-in ones in the
  order they were measured in and the others after. Only people write them (the admin team and
  team managers; an agent's write under `areas/` is refused): each is one more question in every
  label. Until a team has written any, the built-in list below is asked, and
  `npm run areas:bootstrap` writes it as kb-team-admin's files, which ask the same.
  The areas are the top of a **tree of topics** (migration 0151; the rest of the design is
  [TOPIC-TAXONOMY.md](TOPIC-TAXONOMY.md)), as the catalog is a tree of products: a topic of an
  area at `areas/<area>/<topic>.md` and a part of a topic at `areas/<area>/<topic>/<part>.md`,
  both of type `Topic`, three levels at most. Its id is its path without `areas/` and `.md`
  (`cdn/purge-and-stale-cache`), each name of it an id as an area's is, so the areas keep theirs.
  A file also says its `status`: `draft`, `confirmed` (a file that says none is, as every file
  from before is), `dismissed` or `retired`, and who confirmed it (`confirmed: { by, at, via }`).
  Every team's tree is one taxonomy, a path one topic (its row as the admin team's file, else
  the first team's by name, one that is on first: src/areas.js `TOPIC_ROWS`), so a team may put a
  topic under another team's area; one whose parent is no team's is compiled all the same, listed
  on the Topics page as orphaned, and logged by the compile (`route: 'areas'`, `action:
  'orphans'`), as are the follows of a path no team has (`action: 'gone'`). Clef asks the areas
  that are confirmed and on as before, in the same call, so no area's answer moved, and then
  **down the tree** (src/label.js `askDown`, migration 0153): a thread in an area (at TOPIC_MIN or
  above) is asked about the topics under it, and one in a topic about its parts, a call per level
  after the areas' (at most MAX_QUESTIONS each, more at once, as the tech stack), each "Is this
  thread about <description>?", keyed by the hash of its path as a technology's question is. The
  confirmed topics under confirmed ones are asked in calls of their own and the rest (the drafts,
  and what is under a draft) in others, so that a draft moves no confirmed topic's answer, nor
  which of them are asked. Of a path that two teams have a file of, Clef asks the channel's
  team's own in its channels (off, dismissed or retired there, it is not asked there), and
  elsewhere the admin team's, else the first team's by name, one that is on first (src/areas.js
  `topicsFor`, as `techFor` picks a technology's entry). A label keeps every answer below the
  areas, whatever Clef said, in `labels.subtopics` (`{ path: p }`), and those at TOPIC_MIN or
  above as rows of `thread_areas` by path, as the areas' are, in the label's batch; `labels.topics`
  stays the areas', which the topic map's clusters read as before (the map and the trends on the
  tree read `thread_areas` by path: "Topic maps", "Trends"). A path not asked has no key
  and no row, and a call that failed is no answer: it asks nothing under its paths, and the label
  keeps what the label before said of them and of the paths under them (`keepFailed`), with their
  rows, so a follow loses no thread because Workers AI timed out; a path the label before had no
  answer to stays unasked (as `labels.about` is NULL, not `{}`), and the next label or the backfill
  asks it. A draft's answers are kept, but a draft, a dismissed and a retired topic are in no
  follow's catch, no inbox filter and no count (`uncountedTopics`): the inbox lists the topics a
  thread is in after its areas, by name, and the customers' and teams' overviews and the follow
  suggestions count the areas alone, as before (`countedArea`), where a topic would count its
  area's threads twice: a customer's overview names, inside each area's row, the confirmed topics
  under it with the most threads (`countedTopic`, AREA_TOPICS of them: second-level topics under
  counted areas, each a part of its area's threads, added to no total and no chart's breakdown),
  and the teams' overviews and the follow suggestions' signals (src/followsignals.js) stay the
  areas', so that the follow model (ui/rank.js `MODEL`) is fed what it was fitted on until it is
  fitted again with topics. The **backfill** (src/topicbackfill.js; docs/STATE-MACHINES.md, "Topic
  answers") asks the threads from before a topic was written: each twenty-minute cron run queues
  up to BACKFILL_PER_RUN threads of its parent whose last message is of the last 52 weeks and
  whose label has no answer to it, a minute apart, and at most BACKFILL_PER_DAY (1,440) a day, so
  that the queue live labels share never backs up, as a relabel of every thread at once did in
  December 2026 (7,000 jobs). A job asks its thread only what it has no answer to, one level, the
  confirmed topics in a call and the drafts in another, and writes an answer only while the
  thread's label is the one it read and the path has none, so a label written meanwhile wins. A
  backfill's call asks fewer questions than a label's, so its answers may differ a little from
  the thread's next label's, which then wins. Measured on production (December 2026): with eight
  confirmed topics per area, a label asks 13 questions more on average (a label's thread is in
  1.7 areas, weighed by its bursts of messages over two weeks; 40 at most, in five), in 0.92 calls
  more: one for a thread in one to three areas (83% of labels), two in four or five (4.5%), none in
  none (12%). Clef answers some 9,200 calls a day for about 1,150 labels, at 2,550 input tokens a
  call (a call reads the whole thread), so that is some 1,060 calls and 2.7 M tokens a day more, a
  ninth more (about $0.65 a day at Clef's $0.24 per million, against $5.60). Drafts add a call per
  level where a thread's area has any. A new topic under the biggest area is about 1,430 threads to
  backfill, a day's worth; eight under each area at once about 7,800 threads, five and a half days.
  People write topics in the editor and on the Topics page (`PUT /api/areas` with `status`, a topic
  by its path; a change to confirmed there says so in `confirmed`, the rest of the file kept); an
  area with topics under it in its knowledge base is not deleted before them.
  **Any follow confirms a draft** (src/topicconfirm.js): a draft may be followed, a dismissed or a
  retired topic not, and a person's or a team's follow of one has the inbox write `status:
  confirmed` and `confirmed: { by, at, via: follow }` into the file the taxonomy picks for the
  path, in whichever team's knowledge base holds it, as whoever followed (for a team, who followed
  for it): the commit names them, whether or not they may write that knowledge base. On the Topics
  page a draft's Follow reads "Follow and confirm", and a topic says who confirmed it. Who changes
  the team's areas also has New and proposed's Confirm, a confirmation without a follow (`PUT
  /api/areas` with `from: draft`: `via: page`, written only over a draft, one a follow confirmed
  meanwhile answered `already`, one dismissed meanwhile a 409). A follow's write is conditional,
  from the blob it read, and only over a draft (a file confirmed or dismissed since is answered as
  it is), so two tabs make one commit. A 409 or the knowledge base unreachable
  keeps the follow and the draft, and the cron confirms the followed drafts it finds, five a run,
  each as its first follower (`confirmFollowedDrafts`); the runs take turns over them, so drafts
  whose write keeps failing do not starve the others. Until the file says confirmed and is
  compiled, a followed draft catches nothing, as any draft: a follow catches from the compile of
  the confirmation on. An unfollow undoes no confirmation. Only a draft is dismissed (`PUT
  /api/areas` answers 409 for one a follow confirmed meanwhile: it is retired), so of a follow and
  a dismissal at once, whichever lands in the knowledge base first wins; a follow that lost stays,
  of a dismissed topic, and catches nothing. The cron never removes a draft somebody follows: a
  follow of the path itself (`FOLLOWED_TOPIC`, `unfollowedDrafts`; a follow of the area above it
  keeps none).
  **Drafts from the cron** (src/topicdrafts.js, migration 0154; docs/STATE-MACHINES.md, "Topic
  drafts"): the weekly [topic map](#topic-maps) is built as before, then reconciled with the
  files. Each cluster of an area is matched against every file under it, confirmed, draft and
  dismissed (`matchCluster`): by the map's threads Clef put in the file's topic against the
  cluster's (Jaccard at MATCH, 0.5, or above), where Clef has asked the path on ANSWERED (0.8) of
  its parent's threads of the map, else by the file's centre (`topic_centres`, by path: the mean of
  its last cluster's vectors as stored, compared with the map's mean taken away; CENTRE_MATCH, 0.8:
  of December's map no two clusters' centres were nearer than 0.74). A match updates the path's
  centre and counts in D1, never its file; a cluster with COVERED (0.6) of its threads in a topic is
  that topic's, in part, and updates nothing (a reason to split it, below). A cluster that
  matches nothing, and was a cluster of the reconciled map before (Jaccard at MATCH over the
  threads both have), of two customers or more, is a candidate (`topic_candidates`); one that is
  the whole of its area (a small area `areaTopics` does not split) is the area's. Of December's
  maps, 20, 34 and 21 of about 100 clusters of an area each were a cluster of the map before; no
  topic file is on production yet, so those are the candidates a map would have. The clusters of
  no area are left out: they would be areas, and Clef asks no draft area. A cluster that
  `areaTopics` dissolved as one concern's is routed rather than dropped: one team's is a candidate
  for that team's knowledge base; one product's is kept as `proposed` (its product in `target`)
  and not written, as the catalog has no drafts (a Feature is asked everywhere at once, and a first
  Feature under a Product stops the Product being asked); one customer's is dissolved as ever. Every
  cron run then takes a few of the newest reconciled map's candidates: the namer names the new ones
  in one call (src/topicmap.js `askNamer`, `DRAFT_NAMER`), a name and a description Clef can
  answer, and its path, `<area>/<slug>`, is written once; a path some team's tree has is a match,
  never a second file, and a name or description that names one of the cluster's customers is
  none. Clef's check asks the description on the candidate's CHECK_THREADS (8) most typical threads
  and as many of its area's others, spread over how near they are to its centre: it passes at CHECK
  (0.7) of its own and at most 1 - CHECK of the others; a check Clef answered fewer than CHECK_MIN
  of is asked again by a later run, the runs taking turns over those, CHECK_TRIES (3) times, and
  one that did not pass is `no` for that map only (the next map's cluster is asked again). One
  draft is written a run, DRAFTS_PER_MAP (10) a map at most, to `areas/<area>/<slug>.md` of the
  knowledge base of the team Clef says it is the work of (below, "Which team"; the team most of
  its threads are filed under is the prior, and no answer leaves it unwritten, a try more; the
  order of all three steps is the coverage's, below):
  `status: draft`, `generated: { by: inbox:topics }`, its title and description and a line saying
  the inbox found it, never a thread, a customer or a message; its counts stay in D1. A write that
  fails is tried again by a later run, the runs taking turns over those as over the checks,
  WRITE_TRIES (3) times. Its answers
  come from the backfill above, within its daily cap, so the drafts add no queue of their own. On
  the Topics page a draft the cron wrote says "found by the inbox, n threads, m customers" (the
  counts of the last map that matched it). A draft the cron wrote, nobody changed and no cluster
  matched for STALE_MAPS (3) maps in a row is removed, unless somebody follows the path itself:
  the path is first made unfollowable in D1 (`topic_centres.removing`, which FOLLOWABLE_TOPIC of
  src/follows.js reads and no compile writes), then its file is read, the follow guard checked
  again, and the file deleted from that blob. A draft a person wrote, or changed, is theirs to
  dismiss; a dismissed one is kept, so that its cluster matches it and is proposed no more. Every
  file the cron writes or removes is a row of `topic_writes`, written before the file and done
  after it (`cronWrites`): what the knowledge-base agent's review starts from (below). Each step
  is kept by path while the draft is one (`topic_checks`, migration 0158: the candidate's row goes
  two maps later), which the Topics page shows beside it, and each cluster's file, matched, or a
  topic it is inside (`topic_matches`, as long as its map), what an address of the cluster is read
  as ("Topic maps"). Each step
  is logged (`route: 'topics'`, `action: 'reconcile'`, `name`, `check`, `draft`, `remove`,
  `review`), and each map's counts are kept in `topic_reconciles`.
  **Coverage** (src/topiccoverage.js, migration 0169): of an area's channel threads of the last
  COVERAGE_WEEKS (26, the split's) weeks (`thread_areas`), those Clef asked about its confirmed
  topics, and of those the share it put in one at TOPIC_MIN (`areaCoverage`). A thread is asked
  once it has an answer to every confirmed topic of its area (`labels.subtopics`) or a yes to one:
  one asked about the old topics and not yet about a topic confirmed since is "to ask", counted
  apart and neither way, so a backfill under way reads as threads to ask, never as a gap. Drafts,
  parts and topics that are off count for nothing. Measured on production (December 17, 2026: 24
  confirmed topics under 12 of 17 areas), a read by index of some 10,000 rows of thread_areas, 84,000
  rows read and under 200 ms; asked so, commerce is 81% covered, SEO 87%, auth 58%, code 43%,
  frontend 46%, assets 37%, security 29%, performance 25%, authoring 16%, integrations 17%,
  project 15%, publishing 12%, and five areas, of 2,300 threads, have no topic; of the threads with
  any answer instead (as asked of a few topics), auth, code, commerce and SEO read 13 to 22 points
  lower while a topic confirmed since is backfilled. The Topics page shows it beside each area
  (`GET /api/topics` `coverage`, kept COVERAGE_TTL_MS, five minutes, per database) and beside each
  draft and split under an area in New and proposed ("would cover threads of …"). The cron takes
  a map's candidates by it: the reconcile counts each area's coverage with its read and stores, on
  each candidate's row, how many threads of its area are left uncovered (`uncovered`: its threads
  times the share not covered, the share of every area with COVERAGE_MIN, 20, asked where it has
  fewer and has topics, all of them where it has none) and keeps the counts in its report; the
  split stores the same on its parts from that report (an area's split its area's, a topic's none:
  its parts' threads are its topic's already), and takes SPLIT_PARTS of the paths by it before
  their threads. Naming, checking and writing go by RANK, `uncovered × customers` (an area's
  uncovered threads that a cluster of more customers is more likely to be a topic of), then the
  customers, then the cluster: after the turns of those whose check or write failed, which stay
  first (docs/models/TopicChecks.tla), so within the same caps the areas least covered get their
  drafts first, a big area barely covered before a small one covered well. The rank is fixed with
  the row, so every run reads the same order of a map; a count that failed stores none, and those
  rows go by their customers, as before.
  **The knowledge-base agent reviews what the cron wrote** (src/topicreviews.js,
  src/agent/topicreview.js, migration 0155; docs/STATE-MACHINES.md, "Topic review"): each done
  row of `topic_writes` that wrote a draft, of the last REVIEW_WITHIN_MS (14 days), starts one
  review by the agent of the knowledge base the draft is in (`kb:<team>:`), in a session of its
  own, as a dream does for a customer's: pi-durable-extras' `dreams`, under a name of its own
  (`opspile.topic-review`), which records the session in the commit that makes it and submits the
  prompt once. A row of `topic_reviews` (the repository, the path, the cron's commit, what it
  did) is written before the agent is asked, in one statement with the check that the write has
  none, so a change is reviewed once; a draft that is no draft of the inbox's by then (confirmed,
  dismissed, changed by a person, removed) gets a row ended at once, `gone`, and no agent. At most
  REVIEWS_PER_RUN (2) start per cron run, so a map's ten drafts take two hours; every run asks an
  unsubmitted row again, a submitted one where it stands, and ends one open for MAX_REVIEW_MS
  (two hours) as `timeout`. A removal starts no review: its draft is gone, nobody followed it and
  no map found it for three maps, and what a review of it could say nobody would read beside it.
  The agent reads the draft, the topics beside it and the catalog (git_ls, git_read, git_grep),
  and the topic's threads: `topic_threads`, a tool of the review's session only, lists those
  Clef put in the path (its rows of `thread_areas`: Clef's answers, by path), then those of the
  cluster it was found in, none of an individual channel, and read_any_thread there reads only
  the threads of its area (`reviewReads`). It may change the draft: its title, its description
  (what Clef is asked), its place (a move: the old file deleted and the new one created in the
  same write, listing the old path in `moved_from`), or a merge into a draft beside it (which
  lists it in `moved_from`). Its session is pinned: before each call, pi-durable-extras' hook
  refuses every tool but those that read and kb_write, and kb_write to anything but kb-team's
  `areas/` (`reviewPin`); kb_write refuses a review that ended or made its commit already, a path
  somebody follows (their follow confirms it), a path another team's tree has and a title or
  description that names a customer of the topic's threads (`reviewRefusal`), then claims the
  review's one write in one statement (`topic_reviews.writing`, `claimReviewWrite`), so of two
  calls at once one writes, the claim taken away only where nothing landed; and
  kbwrite's `review` (src/agent/kbwrite.js `checkReview`, `reviewProblem`), the one agent write
  under `areas/`, takes only topics (no area's file), each written a draft with no `confirmed`,
  each file it changes or deletes read (`base`) and a draft of the inbox's in the clone it commits
  from, at every attempt, so a confirmation that lands between the agent's read and its write is
  refused rather than written over; it creates a file only where it deletes one (a move or a
  merge). Its write keeps the drafts the inbox's (`generated: { by: inbox:topics }`): the cron's
  removal of stale drafts goes on taking them for its own, a person's edit still makes one theirs,
  and the commit names the agent (`Opspile-Topic-Review: <id>`, `Opspile-Agent`). Its writes are
  no cron writes, so they start no review. The commit is recorded on the review row
  (`agent_commit`, what it changed in `changed`, where the draft is now in `now_path`), and a
  move takes the draft's centre and counts with it (`topic_centres`), so the reconcile matches it
  and the removal finds it where it went. Clef's answers to a question the agent changed are
  stale (a merge's too: the draft it went into has the other's answers): once the review ended
  and D1 has compiled the new question, the path's rows of `thread_areas` and its key of
  `labels.subtopics` on its parent's threads are deleted, in one batch with `reset_at`, and
  stage 2's backfill asks them again, by path, under its daily cap: five reviews a run, the runs
  taking turns as the confirmations of followed drafts do, so one whose question never compiles
  (a person changed it since) holds up no other. The agent's closing sentences are kept as text
  (from the markdown's tree), at most MAX_NOTE (500) characters, and not at all where they name a
  customer, an author or a title of three words or more of the topic's threads, or hold an
  address or a thread's key (`reviewNote`): its prompt asks for none, and this holds when it
  does not listen, as the note is shown to everyone. On the Topics page a draft
  says what its review did, "The agent changed the question" (renamed it, moved it here, merged a
  draft into it), linking its commit in the knowledge base's history (`#commit=`, marked there),
  "the agent is reviewing it", or "reviewed by the agent", with its closing sentences in the
  title (`review` in `GET /api/topics`).
  **The knowledge-base agent prepares the decisions** (src/topicdecisions.js,
  src/agent/topicdecision.js, migration 0173; docs/STATE-MACHINES.md, "Topic decisions"): the
  proposals of the Topics page a person decides on, the catalog's (one product's cluster, a
  technology's part: "Topic maps", New and proposed) and the balance engine's (its merges and
  splits of areas and topics, `topic_balance`), are each handed to the agent of the knowledge base
  they are about (a catalog's: the first team whose catalog has the technology, the admin team's
  first; a balance proposal's: the team whose file its paths are), DECISIONS_PER_RUN (2) a cron
  run, in a session of its own, as a review is (pi-durable-extras' `dreams`, under
  `opspile.topic-decision`). A row of `topic_decisions` is written before the agent is asked, in
  one statement with the check that the proposal's subject (`tech:<id>`, the balance key) has no
  open row and none newer than the run read; each run asks an unsubmitted one again, and ends one
  whose session settled without an answer (`unanswered`) or that is open for MAX_DECISION_MS (two
  hours, `timeout`): a failure, never a change, after which the proposal is asked again RETRY_MS
  (six hours) later. The session reads and writes nothing else: the knowledge bases (git_ls,
  git_read, git_grep, search_knowledge), the proposal's threads (`proposal_threads`, its row's
  keys, none of an individual channel, and read_any_thread of those only, `decisionReads`), and
  answers with `prepare_decision`: `summary`, one to three plain sentences, and `change`, of the
  kinds its proposal may suggest (a catalog proposal: `feature { name, of, description }`,
  `product { name, description, moved_from, features }` or `keep { reason }`; a balance one:
  `merge { from, into }`, `split { path, parts }` or `keep`). The tool refuses one that names a
  customer, a person who wrote in or a title of the proposal's threads, or holds an address
  (`namedProblem`), a Feature whose id a catalog has already, and stores it in one statement that
  ends the row, only while it is open. A proposal is the same from map to map, and keeps its
  prepared change, while its kind, subject and basis (the catalog entry's description and the ids
  under its Product; a balance proposal's paths and how many parts) are, and its threads are at
  MATCH of the row's (`sameProposal`): one that changed has none, and is asked again. The Topics
  page shows it beside the proposal (`preparedDecisions`, by the proposal's key, into
  src/topicpage.js `decisionOf`); nothing applies it by itself. Whoever may write the catalog's
  knowledge base (src/kbaccess.js `mayWrite`) applies or dismisses a catalog proposal's (`POST
  /api/topics/decisions { key, at, action }`): refused where it was prepared again since (`at`),
  then under a claim taken in one statement while nobody decided it and no newer map proposes the
  catalog's changes. An apply is one write of that knowledge base: a Feature created under its
  Product, which is made `asked: true` where it had no Feature (a first Feature would make it a
  group that is not asked); or a Feature made a Product of its own (its file deleted and created
  under the vendor with its id in `moved_from`, asked, with its Features under it). Its files are
  created only where none is and changed from the blob read, so one that landed already, or a
  person's edit in between, is a conflict; the claim goes where nothing landed. A balance
  proposal is applied with the page's Merge, and dismissed by the balance engine's own endpoint.
  **Which team** a topic belongs to (src/topicteams.js, migration 0171; docs/STATE-MACHINES.md,
  "Topic teams") is Clef's to say, not the team most of its threads are filed under: one team
  files most of the inbox's threads, and the drafts went to its knowledge base whatever they were
  about. Clef is asked, for each team with a knowledge base, "Is this topic the work of <team>:
  <what it does>?" on a state of the topic's title, its question and its area (`topicState`), as
  it is asked an area's or a technology's question of a thread, in calls of MAX_QUESTIONS. What a
  team does (`workOf`) is the first sentence under the first heading of its `systemprompt.md`
  ("<Team> and its threads", which every team's has), without a last clause after a colon that
  counts its channels or its share of the inbox, MAX_WORK (400) characters at most; else "<team>
  supports <the technologies it follows, else its catalog's>"; and "It follows threads about
  <its areas and topics>" after it. A sentence that names a customer (by an org's name; a slug may
  be a word) is left out, and a team with nothing to say is not asked. The team Clef is surest of
  is picked at TEAM_MIN (0.6) or above; the majority is the tiebreak (within TEAM_TIE, 0.1, of the
  best) and the prior (no team at TEAM_MIN). A call that failed, or a `systemprompt.md` that could
  not be read, is no answer: nothing is decided, a draft is not written meanwhile (a try more of
  its write, WRITE_TRIES), and a later run asks again; never the majority instead. Each decision is
  kept by path with the question it was asked on (`topic_teams`: the team, its answer, the next
  best and its, the majority, and how: `clef`, `tie`, `prior`). The cron writes each draft and
  split part to the decided team's knowledge base, a write left half way in the same one (the
  decision of the same question is kept), and decides the confirmed topics and drafts below the
  areas, TEAMS_PER_RUN (4) a run, again when their question changed or TEAM_DAYS (7) after; the
  knowledge-base agent's review is told why the draft is in its knowledge base. Where it differs
  from the knowledge base that has the file, the Topics page says so and offers to move it ("Topic
  maps"); nothing moves by itself. Measured on December 17, 2026 (`npm run topics:teams`, reading
  only): of 24 confirmed topics, 17 where they are and 7 in another team's knowledge base (all
  seven in the knowledge base of the team that files most threads: two commerce topics, the
  integrations, migration, AI search, IP allowlisting and API authentication ones); 17 by Clef,
  3 by tie (a product's storefront on the platform, both near 0.95) and 4 by the prior, where the
  teams whose sentence names sign-in, SEO or the CDN in passing got 0.50 to 0.56 (hence TEAM_MIN
  above them), and the team whose work it is less, as its sentence names its products only.
  Clef's answer of one question moves by some 0.03 from call to call (hence TEAM_TIE).
  **Splitting** (src/topicsplit.js, migration 0156; docs/STATE-MACHINES.md, "Topic splits"): after
  the reconcile (none after a failed one), in a queue job of its own, of the map read back with its
  threads' vectors from CONTENT ("Topic maps"), each confirmed area and
  topic (not a part: the tree has no level under it) is split when its threads of the last
  SPLIT_WEEKS (26) weeks, of the map's, as Clef answered them (`thread_areas`; a topic once Clef
  asked it on ANSWERED of its parent's), are more than SPLIT_SHARE (0.25) of its parent's (two of
  the eight clusters the map finds in an area; an area's parent is all the map's threads), or more
  than SPLIT_THREADS (400: three a working day, more than a team that follows it reads), or are
  spread out (cohesion below SPLIT_COHESION, 0.2: December's least cohesive cluster was at 0.33,
  the areas at 0.17 to 0.42), or a cluster of the map is mostly inside it (the reconcile's
  COVERED). Its threads are clustered into four parts, then three, then two, with SPLIT_SEEDS (5)
  seeds each, and the first number whose parts every seed finds (SAME: Jaccard 0.8 with the first
  seed's) is the split, if its parts are apart (centres nearer than APART, 0.7, in the map's
  space: no two clusters of an area of December's map were nearer than 0.67), of MIN_PART (24,
  about one a week) threads and two customers each, and none one customer's (`areaTopics`' rule,
  against the path's own shares). Each part is matched against the files under the path as a
  cluster is (`matchCluster`, dismissed files too); one that matches none and was a part of the
  path's split of the reconciled map before (MATCH) is a candidate of `topic_candidates` (kind
  `split`, its area the path), named, checked (against the path's other threads) and written by
  the writer above as a draft under the path, recorded in `topic_writes` with the path it is a
  part of (`split`). The splits share the writer's DRAFTS_PER_MAP, and take half of it at most
  (SPLIT_PARTS, the areas with the most threads left uncovered first, "Coverage" above, then the
  paths with the most threads; the others' parts wait, `later`). A path is
  not split again while a split of it is open (a part of another map's that may still be
  written, a write of one recorded in the last day, or a part that is a draft: `OPEN_SPLIT`), nor
  once a person dismissed a part of its split and confirmed none (`DISMISSED_SPLIT`; the
  dismissed drafts stay as files); both are decided in the batch that writes the candidates. A
  split adds parts and moves nothing: a follow of the path covers them once they are confirmed,
  Clef asks them as drafts in calls of their own and only of the path's threads, and the backfill
  asks the threads from before under its daily cap. The catalog's Products and Features
  (`thread_tech.about`) are split the same way, and a technology's parts are proposed Features
  (kind `feature`, its id in `target`), never written, as the catalog has no drafts; a Feature
  has no level under it either, so its parts would be Features beside it or the Feature a
  Product of its own, which the proposal leaves to a person. Each path tried is a row of
  `topic_splits` (counts, reasons, the number of parts, how alike the seeds were, how near the
  parts), the last two maps' kept, and logged (`action: 'split'`). Measured on production (the
  maps of November 30 and December 7, 2026; `npm run topics:splits`): 7 of the 17 areas have more
  than 400 threads, and six of those split on December 7 (five in two, integrations in three),
  of which two (sign-in, authoring) split the same way the week before too, and a part of a
  third; Edge
  Delivery (753 threads of 26 weeks, 885 in the map) splits in two both weeks, its delivery and
  operations (CDN, code, sign-in) and the building of sites (front end, authoring, SEO). No area
  splits in four, and three parts are rare: at SAME the seeds agree on two.
  **Balance** (src/topicbalance.js, migration `topic_balance`; docs/TOPIC-TAXONOMY.md, "Balance";
  docs/STATE-MACHINES.md, "Topic balance"): after the split's batch, in its job, each level of the
  tree (the areas, an area's topics, a topic's parts) is weighed against OPTIMUM (12) items of
  even size: a target of the parent's threads over twelve, a pressure (n - 12) / (n + 12) that
  pushes a level of many items toward merges and one of few toward splits, and a cost (the sizes'
  coefficient of variation squared, plus the count's distance from twelve in doublings, squared)
  that every proposal lowers. It proposes merging small alike siblings (Clef putting 0.4 of the
  smaller's threads in both, or centres at 0.6), splitting an area into areas or a part into parts
  beside it (`splitParts`), and breaking up an area of six topics or fewer by the clusters of the
  threads none of them has (`split-area`), each with the level's evenness before and after, as
  rows of `topic_balance`, never files: `proposed`, for the prepared decisions' cron, once two maps
  in a row make it and nobody dismissed it (`topic_balance_dismissed`, POST
  /api/topics/balance/dismiss, by who may change the areas of its paths' teams) and no split or
  merge of its paths is open, decided in the batch.
  A topic's split into parts under it stays the split's, its SPLIT_SHARE and SPLIT_THREADS
  multiplied by 2^(2P) of its siblings (`leanOf`). GET /api/topics/proposed lists them as `balance`,
  counts and paths only.
  A topic's path moves with its file, as a technology's id does: a write that deletes an area's or
  a topic's file and creates one of the same title gives the new one the paths the old one had
  in `moved_from` (an area may become a topic, a topic an area), and a file may list them itself.
  The compile keeps them (`topic_moves`) and rewrites what D1 keeps under the old path in the
  same batch: the follows of it (a person's and a team's) and `thread_areas`. Each rewrite holds
  only while the move is not in the team's `topic_moves` yet and the old path is no team's topic,
  as the batch finds them, not as the compile read them before (a compile of an older commit may
  land in between: docs/models/TopicMoves.tla); so compiling again rewrites nothing, and a path
  another team still has is only mapped. Labels from before keep the path they were written
  with, and are named as the topic it moved to (`areaNames`), as the catalog's are. Each move that
  rewrote rows is logged with them (`action: 'move'`).
  The built-in areas (src/label.js `TOPICS`) are:
  authoring and content, sign-in and permissions, project plan and go-live, caching and
  delivery, domains and certificates, performance, preview and publishing, SEO, URLs and
  redirects, code and deployment, blocks and front-end code, errors and traffic, limits and
  quotas, security and compliance, roadmap and feedback. The kind says what the thread asks for,
  the topics what concern it is about, and the tech stack (below) which products: an incident
  and a question can both be about caching, on Akamai or Fastly. Topics name no products. A
  thread keeps the topics at 0.55 or above (`labels.topics`): the best single cut on 225 threads
  labeled by hand (macro F1 0.82; the ten topics before, kept at 0.8, had 0.56 and left 59% of
  the threads with no topic, these 31%, the hand labels 24%). The list came from the
  [topic map](#topic-maps). Clef's answers move a little with the other questions of a call,
  so the four questions above and the topics are asked in a call of their own, as they were
  measured, and the tech stack in calls of its own: an entry added or changed does not move the
  topics' answers. Measure again when the questions or the topics change. A label from before
  shows `golive` as `project`, and `commerce` and `integrations`, products now, not at all,
  until the thread is labeled again.
- **Extraction rules** (`src/extract.js`) find facts and detect technologies: regular
  expressions, or scripts, which are configuration of the ops teams (`extraction_rules`), not
  code. The admin team's apply to every channel, any other team's to the channels it owns, on
  top. The admin team's start as migration 0043 wrote them: CVE ids, ticket keys, Edge Delivery
  `org/site` pairs (in hostnames, including `aem.network` and `aem.reviews`, da.live paths and
  admin API paths), the admin API operation, AEM Cloud Service `pNNN-eNNN` environments, GitHub
  repos, aem.live documentation pages and tools, configuration files (`cdn.yaml`,
  `redirects.xlsx`, …), HTTP status codes of failures, response headers that name a request or
  an error, support cases, and URLs (not chat links and attachments); and detections: an Edge
  Delivery or Document Authoring link, an AEM Cloud Service, Assets or App Builder host, an
  Akamai error reference, a Cloudflare ray id, a Fastly or CloudFront header, another git host.
  A rule is a pattern with a value template (`$2/$1`), a case and an `exclude` pattern, that
  writes a fact of its `field` or detects technology `field`. A regular expression cannot be
  stopped once it runs (and a Worker's clock stands still while it does), so a pattern that
  repeats a group that itself repeats without bound, as `(a+)+`, is refused when it is saved
  and when it runs: that shape backtracks without end on text that almost matches. A script is an ES module whose
  default export gets the thread and returns `[{ field, value }, { tech }]`; it runs in a
  Dynamic Worker of its own (`LOADER`), without network access, within two seconds. Rules are
  edited on the team's page in Teams (**Extraction rules**), with the MCP
  server's tools (`list_extraction_rules`, `save_extraction_rule`, …), and by thread agents
  where the team turned on their `extraction_rules` tool (see "Agent tools").
  A fact's rule also says what the inbox calls its field (`label`, migration 0108: "Site" for
  `site`), as a technology's name is in the tech stack: the inbox shows the first label of the
  channel team's rules of the field, else of the admin team's, else of another team's
  (src/extract.js `factLabels`), and the field as it is where none has one. Clairic's fields
  are named next to them (`FIELD_LABELS` in src/label.js). Both come to the pages with the
  names of technologies and topics (`vocab.facts`), which name a search result's fact and the
  ids in a thread's header.
- A language model (`llama-3.3-70b-instruct`) writes a **title** of at most eight words. For an
  alert group it names the specific failure (the error or failing request), once per group.
  The title leaves out what the inbox shows next to it: the customer, the channel, the
  platform, the kind of thread and Edge Delivery itself. When the model still names the
  customer or the product, it is asked once more, told which names to leave out, and its
  second answer is kept whole (the names are never cut out of a title, which leaves broken
  phrases such as "Headless options in without App Builder"). When the model finds nothing
  to name ("None", "No title available"), the thread has no title, and the inbox shows its
  first words. Asked what a thread is about, the title model names something whatever the thread
  says: a plausible support topic for a thread whose only message was a mention and a caret ("@Ada
  ^", pointing at a message above it), and, for thanks and greetings, the example its instructions
  gave (one title in thirty was that example, which now names a made-up widget). It is told to name
  nothing the messages do not, and to guess nothing from the channel's or the customer's name, and
  Clef checks what it writes (`titleThread` in `src/label.js`; docs/STATE-MACHINES.md, "Thread
  title"): it is asked, one title per call, whether the thread's messages mention what the draft
  names (`titleQuestion`), and a draft below `TITLE_MIN` (0.5) is no title (the log counts them,
  `dropped: 'unfit'`). Measured on 470 production threads with their messages, the drafts that
  named a topic no message did got a median of 0.04, and all 51 copies of the instructions'
  example less than 0.42; of 289 that share words with their messages, 14 were below 0.5, about
  half of them rightly (a product or problem the thread does not name). Asked instead whether the
  draft is an acceptable title, Clef rejected more than twice as many good ones. On a rejection the
  title the thread had stays when Clef accepts it; otherwise the thread has none, shows its first
  words, and wants one, which its agent is asked for: it reads the thread and sets one with
  `set_title` (the `label` tool, below). The agent's title holds, and no label writes the title
  again. A thread with no agent keeps wanting one until a draft Clef accepts. A thread whose
  messages say nothing of their own (mentions, emoji, `+1`, a caret, thanks, a greeting, a picture
  alone: `saysNothing`) gets no title, and neither the title model nor Clef is asked: of 2,000
  production threads, 70 were such, every one titled, and Clef rejected most of those titles, each
  of which would have woken an agent for a thread of thanks. A title model or Clef that fails
  writes no title: the label keeps the one it has then. Now and then an inference
  goes wrong and the answer is no language: the replacement character, the marks of special
  tokens, one word three times, or text that did not end within the 40 tokens a title may take
  (`garbled`, `cutOff` in `src/label.js`). The thread is not the cause (asked again, the model
  answers as ever), so such an answer is asked for once more, and is no title when that is no
  better: the thread keeps the title it had. The log counts them (`route: 'title'`,
  `dropped`). Topic names are checked the same way.
- Clef also answers yes/no questions about the **tech stack** the thread shows (Edge Delivery,
  Document Authoring, Universal Editor, the CDN, the content source, …): the technologies of
  the teams' configuration (`tech_stack`), each asked as "Does this thread show that the
  customer uses <description>?". Every team's are asked in every channel, as one union
  (src/extract.js `techFor`): where the channel's team has an entry of an id, its own is asked
  there (turned off, it is not asked there); elsewhere the admin team's when it is on, else the
  first team's by name that is on, with the aliases of every team's that is on (off only where
  every team has it off). Clef gets at most 24 questions per call; the
  rest are asked in calls of their own, at the same time, in the order of their ids. A question's
  key in a call is a hash of the id (src/techid.js `questionKeys`: a catalog path is no key),
  mapped back when Clef answers, and stored nowhere. The label keeps what the thread showed
  (`labels.tech`, migration 0059; a rule's detection counts as 1), and so does `thread_tech`, by
  index. Nothing is kept per channel or customer from Clef's answers: the customer's stack is its
  stack drawing (`channel_tech`, which kept each technology at the highest probability any
  thread of the channel showed, was dropped in migration 0085).
  Of the technologies a thread shows, Clef is then asked, in one more call after the first
  answers, whether the thread is **about** each: whether the question, the problem or the work
  concerns it, not only mentions it (`aboutQuestions`, keyed as the tech questions;
  `labels.about` and `thread_tech.about`, migration 0083). "Uses" is what follows, filters and
  the agents' evidence read; "about" is for the Topics page and the expert finder, where
  Edge Delivery, which a quarter of the threads show, would otherwise join everything. A thread
  that shows nothing makes no second call; one whose second call failed keeps `labels.about`
  NULL (not asked), apart from `{}` (about none of them), and the failure is logged.
  The inbox shows a team's own name for a technology in its inbox and threads, the admin
  team's elsewhere.
  The entries are the teams' **catalog** (src/catalog.js, migration 0081): each team's
  knowledge base lists the products the team supports under `products/`, one concept per file,
  a `Vendor` at `products/<vendor>.md` (its name, never asked), a `Product` at
  `products/<vendor>/<product>.md`, a `Feature` of it at
  `products/<vendor>/<product>/<feature>.md`, and a `Category` at `products/categories/<name>.md`
  (a kind of product any vendor makes, asked for the vendors no file lists). A technology's id is
  its path without `.md` (`adobe/aem-sites/edge-delivery`, `fastly/cdn`); its `title` is its
  name, its `description` what Clef is asked, `aliases` and `layer` as below, and `enabled: false`
  turns it off. A product with features only groups them and is not asked, unless it says
  `asked: true`. A feature is part of its product, an Adobe product is a product of its own and
  another company's is its vendor's (`tech_stack.product`, `vendor`, `kind`), and the portal
  offers Adobe's. The files are the source and `tech_stack` the compiled copy every reader
  reads: a write of a team's knowledge base that touches `products/` compiles its catalog from
  the work tree it pushed (src/agent/kbwrite.js), and the cron compiles one whose head is not the
  commit it was compiled from (`knowledge_bases.catalog_commit`; src/catalogsync.js), so a revert
  or a push from outside lands too. A write under `products/` that is not a catalog entry where
  its type goes, with a title and (but for a vendor) a description, is refused, whoever writes it.
  A row without a `path` was saved in D1 (with `save_tech`, or before the catalog) and is edited
  there; a compiled one only in its file.
  An id moves with its file: a write that deletes a catalog file and creates one of the same type
  and title gives the new one the ids the old one had in `moved_from` (nothing else pairs them: a
  file that replaces an unrelated one must not take its labels), and a file may list them itself:
  a rename that changes the title, or the D1 entries' short ids (`eds`) when they are first
  written as files. The compile keeps them (`tech_moves`), and when a move is new it rewrites
  what D1 keeps under the old id, once, in the same batch: the D1 row of that id, follows,
  `thread_tech`, extraction rules that detect it and the portal's lobbies. A move whose old id
  is still a file of the catalog is only mapped. As the topics' (above), each rewrite holds only
  while the move is not in the team's `tech_moves` yet and the old id is no team's file, as the
  batch finds them, not as the compile read them before (docs/models/CatalogMoves.tla). Each move
  that rewrote anything is logged with the rows it rewrote (`route: 'catalog'`, `action:
  'move'`), so one nobody meant can be traced. A file deleted without a move leaves its follows
  pointing at nothing, and a compile that changes what Clef asks moves what follows catch: the
  daily count tells their teams ("What a follow catches"). Files (a stack drawing's Tech) and
  labels from before are read through the map (src/catalog.js `techMoves`), and their
  technologies keep a name.
  **A product's icon** (src/techicon.js, src/techiconfile.js, migration 0144) is a picture beside
  its concept, `products/<id>.png` (or `.jpg`, `.webp`, `.gif`) beside `products/<id>.md`, of
  Adobe's products and other companies' alike, and of a vendor (`products/github.png`) or a
  product that only groups features (`products/adobe/aem-sites.png`), which are no technology
  themselves. The inbox shows a technology with its own, else its product's, else its vendor's
  (`iconFor`), of any team's catalog, the admin team's first where two have one; a category has
  its own only; without one, its initial, as before. A team's knowledge-base agent sets it in a
  conversation of the team's page (`product_icon`, src/agent/tools.js: `show`, `set` from a
  domain's favicon, an https image URL or a picture on its computer, `remove`), for those who
  may write kb-team (`mayWrite`); and so does anyone who may with the MCP server's
  `set_tech_icon` (a domain, an https URL or the picture in base64; without `team`, the first
  team they may write whose catalog has the concept), as themselves. Either is a write of the
  knowledge base as any (src/agent/kbwrite.js: a commit, a `log.md` line), only a PNG, JPEG,
  WebP or GIF by its bytes, at most 256 KB (an `.ico` as the PNG of its largest bitmap; an SVG
  or a page is refused, as a customer's icon is), and the editor shows it as a picture and
  deletes it. The catalog's compile keeps the icons with the rest, from the same tree and in the
  same batch (`tech_icons`: team, id and blob hash; `storeCatalog`), so the write's compile, the
  cron's after a revert or a push from outside, and a delete all land as the catalog's other
  changes do, and no lifecycle of its own interleaves with them. A picture beside no concept is
  no icon, and one left behind by a move of its concept is not moved with it: set it again.
  `GET /api/tech-icon/<team>/<hash>` serves it to anyone signed in to the inbox, by what its
  bytes are, under `nosniff` and `default-src 'none'`, kept a year (a new picture is a new
  hash), only while `tech_icons` has that hash of that team, the data center's cached copy too
  (src/orgicon.js `pictureResponse`, which a customer's icon is served with too). Where the
  pages show it: `iconMaps` resolves every technology's (`tech`, moved ids too) and every
  product's by the name tech_stack groups it under (`product`: a feature's product's file, an
  Adobe product's own, another company's vendor's), read live, never stored with an overview.
  The inbox has it in `vocab.icons` (src/label.js): a thread's tech menu, each technology a line
  with its icon and the pill with the first one's, the Tech stack filter's rows and the
  Following card's; the suggestions of what to follow by `followable` (src/follows.js); the
  customers' and teams' overviews on each row of their products and technologies
  (`withIcons`, src/orgprofile.js, src/teamprofile.js); and the Topics page (`icons` of `GET
  /api/topics`) beside a product or a group of features in its lists and at the head of its
  panel, in place of the type's dot. Without one, each shows what it did: an initial or a dot.
  **Conflicts** between the teams' technologies are the admin team's to settle, in their threads
  of its inbox ("Requests as threads", counted with the other requests) and with the MCP server's `list_tech_conflicts`
  and `resolve_tech_conflict` (src/techconflicts.js). They are computed from `tech_stack` each
  time: an id two teams define otherwise (`diverging`: name, description, layer, product, or on
  in one and off in another; each team's is asked in its channels, so it may be meant; a team
  that only turns the admin team's off opts out, which is none), and a
  name or alias two ids that are on share (`name`: a thread that names it matches either). An
  admin keeps one as it is (with a note; hidden while its definitions stay what they were kept
  with, `tech_conflict_keeps.fingerprint`, migration 0082), uses one team's definition everywhere
  (the others' files and rows of it are deleted), deletes one definition, takes a shared name off
  one technology's aliases, or merges one technology into another (its files go, then the other's
  file lists it in `moved_from`, so the compile rewrites what D1 keeps under it). Each writes the
  teams' catalog files as the admin, through the same write path as the editor, or the D1 row of
  one saved there.
  An entry also has **aliases** (`tech_stack.aliases`, migration 0057): the names it goes by in
  threads ("AEMaaCS", "IMS Org", "EdgeWorkers"), which match product names to it and are not
  asked of Clef. A feature people ask about by its own name is an entry, not an alias: the AEM
  Sidekick was an alias of Edge Delivery until migration 0061, so Clef never asked about it, the
  Topics page drew it as Edge Delivery, and a thread about it showed nothing of its own.
  Every entry is in a **layer** of the customer's stack (`tech_stack.layer`, migration 0068,
  src/stack.js `LAYERS`): edge (CDN, WAF, code at the edge), site (what serves the pages), content
  (authoring and assets), code, commerce and data, marketing and insights, identity, or other. A
  team's own entry of an admin team's id without one takes the admin team's. The list by
  customer names the likeliest of each layer beside the customer, and the stack drawings are
  drawn in the same layers.
  Every entry is part of a **product** (`tech_stack.product`, migration 0056): the Adobe product
  it belongs to, by its name on [Adobe's product list](https://business.adobe.com/products.html)
  (Edge Delivery, Document Authoring, the AEM Sidekick, Universal Editor, Experience Workspace,
  AEM as a Cloud Service, MSM and Edge Functions are Experience Manager Sites; Dynamic Media is Experience Manager
  Assets; CX Enterprise Coworker, Brand Concierge, Brand Visibility, Journey Optimizer, … are
  their own), or a category for other companies' (CDN, Code hosting, Consent, …). Clef is asked
  about each entry; the product groups them, in a team's **Extraction rules** and on the Topics page, where an
  entry is a feature of its product. Migration 0056 added what the product census (Clairic over
  all 822 channel threads with a person's message) found the threads naming that no entry
  covered, and the Adobe products they named that had none; it also put the names people use
  into the descriptions of others (Google Tag Manager and Tealium are their own entry now,
  Adobe's analytics another), where nobody had changed them since migration 0043. They are what
  Clef's topics about commerce, assets, Sites Optimizer, integrations and the inbox would have
  been.
- In a call of its own (so that it moves none of the answers above), Clef reads the **language**
  the thread is written in, for the most part (`labels.language`, an ISO 639-1 code of
  src/translate.js `LANGUAGES` or `other`, and `labels.language_p`; migration 0097), which the
  inbox [translates](#translation) from. A label from before has none until it is labeled again.
- The inbox filters by kind, topic and tech stack (the channel's, at 0.8 or above), and so do
  the MCP server's `list_threads` and the inbox's WebMCP `filter_threads`.
- **Clairic** extracts the loose facts: the problem in the customer's words, the affected URL,
  the error, a deadline and a go-live date. Only values at or above a confidence threshold are
  kept (0.8, and 0.6 for the free-text problem). It was also asked for the **products** a thread
  names, for the topic map to match against the tech stack, until the teams' catalogs and Clef's
  "about" replaced it: on the ground-truth set (`npm run truth`) Clef's answers found two in three
  of the technologies marked by hand and Clairic's names a sixth to a third, and adding them to
  Clef's added three points of recall and nothing to F1. The `product` facts from before stay
  until a thread is labeled again; a topic map built before lists the names no entry covered as
  gaps.

### Fact weights

The facts say much of what a thread is about where they are rare, and nothing where every thread
has them: a documentation page, a pull request, an error endpoint or an AEM Cloud Service
environment a few customers' threads share marks a how-to topic or one incident across customers,
while a 404, the admin API's `config`, `query-index.json` or the support portal's link in every
other thread's signature mark none. `src/factweights.js` weighs them, for the topic map, the
Trends and the thread links (and anything else that needs it, through `factWeights`, its one
function for the weights; the links add a base of their own to it, "How much a shared fact says"
under "Thread links"):

- **One key per value** (`factKey`), whatever form a thread wrote it in: an aem.live page as the
  doc rule writes it (`doc:docs/limits`, from `https://www.aem.live/docs/limits#rate-limits` too),
  a documentation site's page in any language as one (`doc:experienceleague.adobe.com/en/…`), a
  GitHub pull request or issue without its tabs (`url:github.com/<owner>/<repo>/pull/<n>`), any
  other GitHub link as its repository, a tools.aem.live page as its tool, a URL without its query,
  fragment, trailing slash and line and column, Clairic's error that is a status code as that
  status. No key: Clairic's problem (free text, one value per thread), deadlines and go-live dates,
  placeholders (`org/site`, `{owner}/{repo}`, `https://main`, a host with no dot), generic hosts
  (gmail.com, schema.org, link wrappers) and a front page that names no topic (`github.com`,
  `workers.dev`, the docs' index).
- **tf-idf over the threads**: a key's weight is its idf over every thread counted, normalised (one
  thread's key 1, one in every thread 0), and for a field of a few values (fewer distinct values
  than `CATEGORICAL`, 15%, of the threads with that field, of 20 threads or more: status codes,
  admin API operations, configuration files, tools) times its idf among the threads with that
  field, so a 404, in nearly half the threads with a status code, weighs 0.05 even where it is
  rare among all threads. On production (Nov 2026, the topic map's 3,985 threads, 16,910 facts, 8,226 keys): a
  404 weighs 0.05, the admin API's `config` 0.03, `query-index.json` 0.12, `docs/limits` 0.54, a
  pull request of three threads 0.87. Each key also counts the customers of its threads: a link of
  one customer's threads only (its own site, its scripts) is theirs, not a topic's, and neither
  the topic map nor the Trends use it. What weighs less than `MIN_WEIGHT` (0.1) names no topic and
  is no trend.

### Topic maps

Clef's topics are asked: each is a question someone wrote, and a thread about something nobody
asked about gets none. A **topic map** (`src/topicmap.js`, the **Topics** page) finds what the
threads are about from what was said in them instead, for every internal user: the members of
the ops teams, and Adobe's people on none (staff, or a mail domain of `STAFF_DOMAINS`), who
find topics, customers and people to follow there (the admin team and team managers rebuild it
and change the areas on it). It shows the common themes, who works on which and for whom, and
where Clef's topics miss: what to ask Clef next. Its clusters last a map only, so the page shows
the **tree** instead ("Labels and facts", [TOPIC-TAXONOMY.md](TOPIC-TAXONOMY.md)): a bubble per
area, topic and part of the teams' files, by path, named by its file, its threads those Clef put
in it (below); the clusters find the drafts, and **Clusters** in the bar shows them as they were
(`view=clusters`), for who judges a draft against what the map found, and for an address of one.
The panel's list of the areas shows the topics the teams' files put under each, with their
status, those under no team's area at its end, and adds, changes (status too) and follows them;
**New and proposed** (below) is what is new. Beside a topic whose file is in another team's
knowledge base than Clef would put it in ("Which team" in "Labels and facts"), it says "Clef would
put this in <team>" (Clef's answer and the next best's in its title) and offers **Move to
<team>** to who may change both teams' topics (click it twice): the file moved at the same path
(`POST /api/areas/transfer`, src/topicsapi.js `transferArea`), deleted first, then created there
as it was, on a row of `topic_merges` ("Topic merges" in docs/STATE-MACHINES.md); its follows and
Clef's answers are the path's and stay. One half done is listed in New and proposed, "Half
moved", with Move again to finish. Nothing moves by itself.

- The threads: channel threads with a `CONTENT` thread vector, at least three messages, and not
  a `meeting` or `people` thread (whose vectors say "let's meet" more than what about). Their
  vectors are centred (the mean taken away, then of unit length again): bge's vectors share a
  large common part, and without it k-means makes a few big clusters and many of one thread.
- Topics are found **within each area** (map version 2): each thread is in its likeliest area
  (`labels.topics`), or in none, and each area's threads are clustered with **k-means**
  (spherical, cosine; k-means++ seeds, the best of four runs, seeded so the same threads make
  the same map) into about one topic per twelve threads, at most eight, and at most sixteen of the
  threads in no area, the candidates for new areas (`areaTopics`). A topic
  that is **one customer's, one team's or one product's concern** is no topic: when one of them
  has 60% of its threads or more, and at least twice its share of the area's, it is dissolved,
  each of its threads going to the nearest topic left, until none is or one is left (a single
  one an area could not split keeps `concentrated`, as `customer:acme`, when one has 60% of it and
twice its share of all the map's threads). The lift keeps what is
  everywhere (Edge Delivery, the team with most channels) from concentrating anything. Each
  topic has its `area` (null: the threads in none, the candidates for new areas). A few hundred
  threads take a quarter of a second.
- Each topic's **docs and links** (`topics[].facts`, src/topicmap.js `topicFacts`): the facts its
  threads share (see "Fact weights"), those of two threads and two customers or more, weighing
  `MIN_WEIGHT` or more, in twice the share of its threads as of all the map's, the most weighed by
  tf-idf first (the share of its threads that have it times its weight), at most five. On the
  production map (107 topics, Nov 2026), 72 have one, 64 lead with a doc, a link, a repository, a
  tool or a configuration file, 29 have one in a tenth of their threads or more, and 18 a doc so;
  of the 12 pairs of topics named alike ("… (2)"), 10 have docs or links to tell them apart by.
  They are no feature of the clustering, measured there: each thread's vector with its facts'
  tf-idf vector beside it (the facts of two customers' threads or more, at a weight β of the
  vector) made topics more alike in those facts (a thread to its topic's, 0.35 at β 0 to 0.39 at
  β 1) and less alike in what was said (0.448 to 0.440); with half the facts held out of the
  clustering, the topics were no more alike in the other half (0.43 at every β, within the
  spread of five seeds), so the facts only pulled together the threads that shared a link.
  Neither do they assign a thread to a topic better: left out of its topic, a thread of the map
  went back to it 55% of the time by its vector, and less often with its facts' share in the
  topics added to that.
- One call names every topic (two to five words) and says in a sentence what its customers
  need: it reads all of them at once, each as the titles of its fifteen most typical threads
  (nearest its centre), the Clef topics and the products they have, and its docs and links (but
  a site, an AEM Cloud Service environment or a ticket, which name a customer more than a
  subject), with how many threads have each, so the names tell the topics apart. The model is the agents' (Claude on Bedrock, through
  AI Gateway, counted for COGS) where agents are configured, else the language model of the
  titles. A name that is vague (made of words such as "issues", "management", "content
  delivery"), too long, or another topic's, and a topic it did not name, are named on their own
  from the titles. No name names a customer; one given twice gets a number.
- With them, per thread: the Adobe people who posted (staff, by `people.id`, with their
  messages), the customers', partners' and vendors' people who posted (`customers`: by
  `people.id` where they are a person of D1, else, as every customer's person in production, by
  their platform account, `a:<author_key>`, named as `identities` has it, and not followed from
  the page; the accounts of one mail address are one, the first of them: a customer's guest
  account and the one of their own workspace, on Slack Connect; and so are those the admin team
  said are one person, "A customer's people with two accounts"; bots are nobody), who each
  person is to group them by (`peopleOf`: Adobe's by the team they are on whose threads they
  posted in most, or none when they are on no team, the others by the customer of most of their threads), the customer (`orgs`), Clef's topics (`labels.topics`), the **tags** on the page,
  and the **products**: the technologies Clef says the thread is about (`thread_tech.about`), or,
  for a label that was not asked that (from before migration 0083, or whose "about" call failed),
  the ones it shows (src/topicmap.js `techProductsOf`). Each is named as its entry and drawn as the
  product the entry is part of (its features listed when it is picked). Clef answers only about
  the tech stack, so a map has no gaps: what no team's catalog lists yet shows as a stack
  drawing's part without Tech instead. Maps built before were built from the products Clairic
  named, matched to the tech stack (src/products.js `coveredBy`), and kept the ones no entry
  covered as **gaps**, which the page still lists for those maps.
- Each topic's **place** on the page (`topics[].at`, three coordinates, the farthest topic 1
  from the middle; `src/topicspace.js`): a thread's vector is its topic, but also its people, its
  products and its customer (a team's threads read alike, and so do one customer's), so a topic
  placed by the plain mean of its threads sits where its people are as much as where its
  subject is. Every thread is fitted as the sum of a part for its topic, one per person who
  posted, one per product and one for its customer (ridge regression, a part of n threads
  shrunk by n / (n + 1), ten sweeps of coordinate descent, a third of a second for 4,000
  threads), and the topics are placed by the first three principal components of their own
  parts. On the production threads (835, Nov 2026) a thread's main Adobe poster could be told
  from its vector 52% of the time and from what is left once those parts are out 17% (chance
  22%), its customer 77% and 21% (26%), its topic 52% and 46%.
- The cron builds one when the newest **reconciled** map is a week old, and the admin team and
  team managers with **Rebuild**; a row of `topic_maps` each (the map as JSON), the newest five
  kept, and the newest reconciled one too, which the next reconcile compares with. A map is
  reconciled with the topic files after it is built, and proposes draft topics and splits
  (src/topicdrafts.js, src/topicsplit.js; "Labels and facts"), when it takes its turn
  (`topic_maps.reconciled_at`, migration 0161; src/topicmap.js `claimReconcile`): in one
  statement, only while no map took one in the last MIN_RECONCILE_GAP (a day). Every reconcile
  counts a map more of each draft no cluster matched (STALE_MAPS) and compares its clusters with
  the previous reconciled map's, so two builds hours apart must not both count; a day is longer
  than the cron takes to name, check and write a map's drafts (two checks and one write a run:
  some five hours for thirty candidates), so a reconcile never lets go of the previous map's
  candidates half done, and it is the backfill's daily cap of their answers. At one a day, a
  draft is removed three days after its cluster went, at the soonest. A reconcile that fails
  gives the turn back (a failure is no reconcile), and so does the cron, for a run that died
  between its turn and its batch (CPU, memory, D1, a deploy; no queue delivers a cron run again):
  every twenty minutes it gives back each turn TURN_GRACE_MS (thirty minutes) old whose reconcile
  never landed, in one statement `WHERE NOT EXISTS` its `topic_reconciles` row, so a batch that
  landed late keeps its turn (src/topicrebuild.js `endStaleRebuilds`). Thirty minutes is twice
  what an invocation lives, the cron's or a queue job's (fifteen minutes; on production a cron
  tick ran under ten, a build some 90 s, its reconcile 2 s), and costs nothing: the map starts
  within four minutes of its tick, so the sweep two ticks of its slot on gives it back either way.
  Held, the turn would refuse Rebuilds' reconciles for a day and have the cron count its week as
  reconciled, no drafts coming for a week; given back, the week counts from the reconcile before.
  The cron builds no map while its last
  **try** is younger than CRON_RETRY_MS (four hours): `cron_tries` (migration 0162,
  src/crontries.js `claimTry`), taken before the build in one statement (an upsert `WHERE
  tried_at <=` four hours ago), so two runs at once build once, and a build that fails or throws
  (D1 overloaded in the twenty-minute burst, too few threads) waits as long as one whose reconcile
  failed: a map that fails every time is tried six times a day, not every run, each try a read of
  every thread, its labels, facts and posters (some 860,000 rows read and 1.3 s of D1 time for
  4,500 threads, Dec 2026, the posters' read nearly half of it), CONTENT and the namer. The try
  is no outcome: it makes no map fresh or reconciled, which only `topic_maps` says, and a Rebuild
  neither reads nor takes it. The map itself is as it was. A **Rebuild** (src/topicrebuild.js,
  `POST /api/topics`) proposes topics once the newest reconciled map is a day old: the button
  says so ("Rebuild and propose topics", else "Rebuild map only", whose title says from when it
  would and when the cron will). It is asked (`topic_rebuilds`: inserted in one
  statement only while no other is open and the day has passed; 202) and a job of the topic
  map's own queue (`TOPICS`, `{ topicmap: id }`: one message a batch, one batch at a time, so no
  other job of a queue shares its invocation; the normalize queue's jobs of before run as ever)
  builds the map and reconciles it in one invocation, under the queue's
  limits, not the request's, while the map's dissolved clusters are at hand, which no row keeps;
  its split is a job of its own (`{ topicsplit: map }`), which reads the map back and its threads'
  vectors from CONTENT again (src/topicsplit.js `storedMap`: 13 MB of them for 4,400 threads, too
  big for a row), and so is the cron's map's. Each has an invocation's CPU, up to five minutes
  (`limits.cpuMs`, cloudflare.config.ts; the default is 30 s). On production (Dec 2026, 4,459
  threads) a build took 14.6 s of CPU (with 105 s of its reads and the namer), the reconcile under
  4 s, and build, reconcile and the start of a split in one invocation passed 30 s; a
  twenty-minute cron run takes up to 10 s besides, which the cron's map's build and reconcile
share. Memory: an isolate has 128 MB, and the second Rebuild's job (Dec 15, in a batch of the
  normalize queue) went past it while it built (`exceededMemory`). On a made-up inbox of
  production's size (`node --expose-gc scripts/topic-map-memory.mjs`: 4,500 threads of 768
  dimensions, posters' ids to 1,900) the build needed some 72 MB of heap (the least
  `--max-old-space-size` it passes with) and as many again of array buffers: the vectors as arrays
  of numbers (28 MB), the places' copy of the centred ones in eight bytes a dimension and a part in
  eight bytes for each of 3,500 people, products and customers (50 MB), and each thread's posters as
  an object keyed by people's ids, which V8 keeps as an array as long as the highest id (14 MB). Now
  it needs 38 MB of heap and keeps two copies of the vectors in four bytes a dimension (13 MB each;
  the places take over the centred ones and keep their parts in four bytes, 11 MB more while they
  run), the posters as Maps, and the map written out to JSON a thread at a time, never as one object
  of every thread: some 75 MB in all, at its most. The build logs each step's memory where the
  runtime says (`route: 'topicmap'`, `action: 'build'`, `memory`; Node, not workerd: there the
  invocation's outcome says it), and test/topicmapmemory.test.js bounds each step's on 5,000
  threads. The cron's weekly build runs in its own tick last, after the tick's other heavy jobs
  started (src/schedule.js). One map per Rebuild: its build is taken first (`started_at`, migration
  0163) and its map recorded, so a job delivered again after its invocation died builds no second
  map, but splits a map reconciled and not split, or ends the Rebuild with what stopped it, giving
  back a turn its map took whose reconcile never landed. The cron ends a Rebuild open longer than
  ASK_MS (twenty minutes), as one whose job died, and gives back its map's turn so too; one asked
  while another is open is a 409. Inside the day a Rebuild builds a map only, in the request, as
  before, and says why and from when; it holds no week off, as the cron counts from the newest
  reconciled map (counted from the newest map, a Rebuild on the sixth day would put the cron's
  reconcile off to the thirteenth), and a Rebuild's reconcile starts the week again. The page
  follows one under way (`GET /api/topics/rebuild`, every ten seconds, without the map):
  "Proposing topics: building the map…", "Reconciling…", "Splitting the big topics…", then what
  the newest reconcile came to (`topic_reconciles.report`: candidates, splits, the drafts written
  since and those in the works, its timings; a reconcile is done once its report has its split,
  and "the split did not run" when it has none, or its error), or a Rebuild that came to nothing.
  Each is logged: `route: 'topics'`, `action: 'reconcile'` (`ms`), `split` (`ms`, `read_ms`) and
  `rebuild` (`build_ms`, `reconcile_ms`); the Workers clock moves only at I/O, so these are wall
  times, and each step's CPU is its invocation's `cpuTimeMs` in Workers Logs (the jobs' keys,
  `topicmap:<id>` and `topicsplit:<map>`, in the normalize log). `POST /api/admin/topics`
  builds a map only, as before.
- The [expert finder](#replying) reads the newest (`src/topicindex.js`): which topic each thread
  is in and who worked each topic's threads, so it can tell a thread agent which topics a person's
  similar threads are in, and list who works a topic (`list_topics`).

The page draws the map in three dimensions (`ui/topicview.js`, with three.js from
`/inbox/three.js`), in a space laid out by `ui/topicspace.js`, of three kinds, each a **hierarchy
of bubbles** (`ui/topicgraph.js`): the areas with their topics and the topics with their parts
(`tree` of `GET /api/topics`, src/topicpage.js `topicTree`: every path a team's tree has, each
counted or not, and the map's threads by Clef's answers, `thread_areas`, so a thread may be in two
areas, and a thread in none in "Not in an area"; the confirmed ones, under confirmed ones, and the
drafts too with **Drafts on the map**, `drafts=1`), or, with Clusters, the map's clusters in their
areas (on maps before version 2, the tag most of a topic's threads have), the people in their
teams (Adobe's) or their customers (the others'; a customer whose people did not post is a bubble
too), and the features of the tech stack in their products (Adobe's) or vendors (the others'). A
group of one child is that child, but a customer stays a bubble, and so do a file's area and topic
(`stays`), whatever they have under them.

- **The space.** The topics are fixed at their places: on the tree each path's by its path alone
  (`treePlace`: an area in a direction of its own, hashed from its id, its topics around it, their
  parts around them), so the same topic is the same bubble in the same place next week, whatever
  the clusters, and a move is a new place; of the clusters, the map's (`topics[].at`; on a map
  from before them, each area on a sphere and its topics around it). The products come next, each pulled to the
  topics it shares threads with, then the people, pulled to the topics (hardest), the products
  and the other people they share threads with; how hard two pull is the threads they share
  against how many each has. A group is where its members are, by their threads. The places are
  of the whole map, so a bubble stays where it was when a team is picked or only some threads
  are shown. While drawn, bubbles push each other apart, the bigger moving less, and are pulled
  gently back to their places.
- **The bubbles.** Each in its kind's color of the page (the stylesheet's, read by the script),
  as big as its threads (by volume). A closed group is glass with its children inside, at their
  own size when they fit, else all scaled down alike and packed so none overlaps; an opened one
  is a thin shell around its members (an area's topics), or, when they are far apart (a team's
  people), a hub with a spoke to each. A product no tech stack entry names is glass, empty.
- **Gestures.** Drag turns, scroll zooms; it turns slowly by itself until it is touched, and
  again three minutes after (not for those who ask for less motion). A click picks a bubble:
  lines go to the bubbles it shares threads with, and the rest fade. Holding a group pops it (it
  swells while held, and its children come out of where they sat in it); holding an opened
  group's shell or a member folds it (it shrinks). A double-click shows **only** that bubble's
  threads, with all they are about; a double-click on nothing shows all of them again.
- **Names.** At most ten, the biggest groups and the most threads first, those a pick shares
  threads with before them, none over another; the one pointed at besides.
- **Addresses.** A node is its id in the path (src/address.js): `tag:cdn`, `topic:cdn/purges`
  (`topicNode`), the same every week. A cluster is `topic:<n>` of the map `map=` names
  (`clusterOf`), as every topic was before the tree: such an address (`sel`, `only`, `open` and
  the chart's `tq`) is read as the file its cluster matched (src/topicpage.js `clusterPaths`: the
  reconcile's `topic_matches`, by Clef's answers, its centre or a topic it is inside, else the
  draft the cron wrote of it, followed through `topic_moves`), of its map, or of the newest for one
  that names none, which is what the page always read a cluster's number as; a cluster no file
  stands for is shown on the clusters, where it is; one of a map no longer kept, which nothing
  stands for, picks nothing, never another topic. The panel says which it was.

The panel without a pick has three tabs, a SegmentedControl at its top kept per browser as the
sidebar keeps its list (ui/sidenav.js `lensOf`): **Overview** (the rising links, below and
"Trends"; **Where topics are missing**, the areas by their gap, the threads of the last 26 weeks
Clef was not asked about their confirmed topics yet, or all of an area's threads where it has
none, the first eight and the rest folded; and the products no tech stack names), **Review · N**
(New and proposed, below, N the decisions ready) and **Manage** (the areas and their topics,
each with a compact Follow, a star, and a More actions menu of Change, Move to <team> and the
agent's change in its history; who confirmed it, the cluster the inbox found it in, the agent's
review and where Clef would put it are its name's title; and New area or topic). A pick on the
map or in the sidebar shows its details instead, as before.

**New and proposed** (`GET /api/topics/proposed`, src/topicpage.js `proposedTopics`,
ui/topicnew.js), the panel's Review, as the viewer may see it. Every item carries its
`decision` (src/topicpage.js `decisionOf`, the one place that says it): `{ state, waiting,
prepared }`, `ready` when a person can decide it now, else `gathering` with what it waits for
(a split's part still to be written, "waiting for other splits", "needs one more map"; a draft
its agent reviews; a catalog or balance proposal the agent has not prepared, or of a technology
in no team's catalog), and `prepared`, the agent's prepared change (the prepared-decisions
cron's, by `decisionKey`; only a finished run's, so a failed one stays gathering). Review lists
**Ready to decide**, each a card saying what would change ("Merge A into B", "Make X a Feature
of Y", "Split A into: p1, p2"), the agent's summary, its counts, its actions and its example
threads folded, then **Upcoming decisions, gathering more data**, a row each with what it waits
for, its detail folded. A split's reasons are its row's list of ids (`["share"]`; an object in rows from
before, `splitReasons`). The items:

- **Drafts**, the cron's ("found by the inbox": a row of `topic_writes`, followed through
  `topic_moves` to where it is now, `INBOX_WRITTEN`, whoever changed the file since, who is named
  apart, "changed by"; a person's edit still makes it theirs for the removal of stale drafts) and
  people's (who wrote it), each with its threads and customers (Clef's answers), its sparkline (its line of the trends, drafts or not), Clef's
  check of the cron's (`topic_checks`), the knowledge-base agent's review and its closing
  sentences, and up to three examples. An example is a thread the viewer may see (src/shares.js
  `maySee`), and one of an individual channel only who may work it (`mayWork`: its teams', its
  people's), as the inbox shows it; the threads of one the viewer may not are counted ("and 2 of an
  individual channel you do not work"), never named. Anyone internal confirms one (its Follow,
  "Follow and confirm": "Labels and facts"); the admin team and the team's managers, as they change
  areas, confirm it without a follow (Confirm, `from: draft`) and dismiss it, and from its More
  actions menu rename it (`PUT /api/areas`), move it under another area or topic of any
  team's tree (`POST /api/areas/move`: one write, from the blob it read, that deletes its file and
  creates it under the other with its paths in `moved_from`, so the compile moves its follows and
  Clef's answers with it, and its centre, check and review go with it, `topic_reviews.now_path`,
  as a review's move records them), or
  merge it into a topic beside it (`POST /api/areas/merge`): of the same knowledge base, one write,
  from both blobs, that deletes it and lists its paths in the other's `moved_from`, whose question
  stays its own; of another team's (`intoTeam`, for who may change both: the admin team, or a
  manager of both teams), two, its file deleted first and then the other written, each from the
  blob it read, recorded in `topic_merges` ("Topic merges" in docs/STATE-MACHINES.md). Either way
  the topic it goes into keeps its confirmation, or takes the merged one's (a draft a confirmed
  topic goes into is confirmed by it). Neither moves a topic with parts under it. Both are
  conditional writes of the kind docs/models/TopicMoves.tla models: one that a confirmation, the
  cron's removal or another tab wrote first is a 409, answered with what the files say now.
- **Splits**: a topic a map split (`topic_splits`), its parts under it: the drafts written of
  it (`topic_writes.split`), with all of the above, and those still to be (`topic_candidates` of
  kind `split`: to be named, checked, written, waiting).
- Beside a draft under an area, and a split of an area, the area's coverage now ("Labels and
  facts", "Coverage"): "would cover threads of Authoring, of which its topics cover 16% now", its
  counts and the threads still to ask in its title; none beside a part of a topic, which covers no
  thread its topic does not. The panel's list of the areas has it too, in a column of its own.
- **Alike enough to merge** (`mergeSuggestions`): a draft and a topic beside it, under one parent,
  that are one topic as the reconcile tells a cluster from a file: Clef's yes-threads of the two at
  MATCH (Jaccard), where Clef asked both on ANSWERED of their parent's threads, else their centres
  at CENTRE_MATCH in the reconciled map's space while either has too few answers. The draft goes
  into the confirmed one, or the smaller draft into the bigger. And two confirmed topics beside
  each other, either team's: of the threads Clef asked both (`labels.subtopics`), the share of the
  smaller's yes-threads that are the other's too, at SHARED_MATCH (0.7) once the smaller has
  SHARED_MIN (5) of them, else their centres as a draft's; the smaller into the bigger. Of
  production's confirmed pairs in December 2026 the one merged by hand stood at 0.96 and every
  other at 0.50 or less; by Jaccard of all their threads (0.42) it would not have been suggested,
  nor by its centres (0.63). Each topic is named with its knowledge base where they are two; its
  Merge, where the viewer may change both (the target looked up in the tree when it is no draft).
- **Half merged** (`topic_merges`, src/topicsapi.js `openMerges`): a merge across two knowledge
  bases whose merged file is deleted and whose target is not written or not compiled yet, with
  how many threads and follows still wait under the old path, and its Merge again, which finishes
  it.
- **For the catalog**: one product's cluster (stage 4's `proposed`) and a technology's part (kind
  `feature`, two maps in a row), each with its technology, counts and examples, and its catalog
  team's agent (ui/kbchat.js), the viewer's team's first, with the question in its box: a Feature
  beside it, or the technology a Product of its own. It writes nothing itself. The cron has that
  agent prepare the decision ("Labels and facts", "The knowledge-base agent prepares the
  decisions"), and the change it suggests is shown beside the proposal (`decision.prepared`),
  for whoever may write that catalog's knowledge base to apply or dismiss (`POST
  /api/topics/decisions`); one applied or dismissed is listed no more.

The filters are a team, the kinds shown and the threads a bubble needs; they, the groups opened
(`open`), only what (`only`) and the pick are the page's address. A node picked shows what it
shares threads with and its threads, each a link into the inbox; without a pick, the panel's
Overview lists the **rising links** (see "Trends"), where topics are missing (above), then the
gaps of the tech stack (**Not in the tech stack**: the products no entry names, by their
threads; those two customers or more name, then, folded, those of one customer, which are as
likely a brand or a system of theirs, and a count of the names of one thread; adding one in a
team's **Extraction rules**, or its name to an entry's description, makes Clef ask about it).
A topic picked lists its docs and links (`topics[].facts`), each with a link to
its page, its line and its trend; a click puts one on the chart.

A **product or technology** picked says what the rest of the inbox knows of it, beside its threads
(`GET /api/topics/tech`, `src/techinfo.js`, read as the viewer may): first its record, the team's
catalog file of it (`products/…`), which is where a team keeps what it knows of a product: its
markdown as `kb_concepts` has it, links to other files into the editor, the one that says the
most first and other teams' own below it, and, where it says little (the stub the catalog's
first compile wrote), an ask to its team's agent to write it; then what Clef is asked (in that
file's words), the names it also goes by and its layer, or for a product of features its own
file and whose catalogs they are in; the
knowledge bases' entries about it, as the inbox's search finds them (by its name's words and by
meaning), each a link into its editor; the extraction rules that detect it, each a link to its
team's rules; the teams that follow it; and the customers whose stack drawing names it, of
those whose knowledge base you read (a drawing is its knowledge base's, as on a customer's overview). A name no
catalog has says so. Each picks out the agent to ask about it (`ui/kbchat.js`, as on Teams' and
Customers' pages, but offered only: its tab, and **Ask the agent** in the panel): the knowledge
base of a team whose catalog has it, yours first, then those that follow it, then the admin
team's. Where it lacks a rule or an entry, or the catalog lacks it, a link opens the agent with
that question in its box. A team, a customer and an area picked have their own knowledge base's
agent; a topic or a person keeps the one before.

### Trends

Migration 0123 keeps a count of live, counted messages per platform thread and UTC Monday
(`trend_message_weeks`). Message changes update just their old and new buckets in the same
transaction. Trends groups these small rows under the thread’s *current* entry at read time:
rethreading, splitting, or reclassifying a channel takes effect without rebuilding history.

The Topics page also shows how much the channels talk about each part of the map week by week, as
Google Trends shows a search term, and what is **trending**, **declining** or **peaked**. It is one
page: the chart over the bottom of the map (the camera keeps the bubbles' middle above it), and
the panel beside both. The bar's one search finds on the map as you type, and Enter puts what it
names on the chart (a topic, an area or a product, words, or `~a phrase`, separated by commas);
the bubble pointed at adds its line while pointed at, a pick or a bubble popped keeps its line
there.

- **The tree.** On the tree, a thread counts for each area Clef put it in (`labels.topics`; none,
  "Not in an area") and each topic and part (`thread_areas`, by path: a thread's thirteenth
  element, the data's `paths`, each named and said whether it counts, src/topicsapi.js
  `withTree`): Clef's answers, the confirmed topics' lines and the drafts' (whose lines show only
  in New and proposed's sparklines, and with Drafts on the map). A path that moved is its new
  path's once its rows are rewritten; a dismissed, retired or removed one counts for nothing.
- **One map.** The clusters' trends (Clusters) are the topic map's. Because the map clusters every thread with
  three messages or more, of every month, an old topic is a topic too. The map keeps the space it
  found its topics in (`topic_maps.vectors`, the newest map's only): the mean, each topic's centre,
  and a sample of raw thread vectors. Its own threads have their topics from it
  (`trend_threads`). Every other thread the page counts gets the topic with the nearest centre, or
  none below `MIN_SIM` (`src/trends.js` `assignPending`). The cron assigns `ASSIGN_BATCH` threads
  per run: those without a topic in the newest map, and those whose vector changed
  (`threads.embedded`). A map from before maps kept their space is built again by the next cron.
- **What is counted.** Channel threads of the last 52 weeks that Clef labelled, not meetings or
  people's comings and goings, and no internal org's (`trendsData`). A re-threaded group counts
  as its first thread, with the messages of all its members. `GET /api/topics/trends` sends all of
  them in compact form (kept for five minutes per isolate). Each one has its channel, customer,
  team, platform, kind, topic, technologies, and messages by the week they were written. The page
  does the counting (`ui/trends.js`).
- **A week counts channels:** of the active channels that week (those with a message in a
  counted thread), the share that had a matching thread with one, on a three-week mean. A chatty channel counts once, as a person
  searching ten times counts once in Google Trends. The history import (more, shorter threads,
  never re-threaded) then counts the same as the live inbox. The map's team filter applies.
- **The map's hierarchy.** The series are the graph's nodes, under the graph's ids: a topic
  (`topic:cdn/purges`; of the clusters `topic:3`) and its area (`tag:cdn`), a feature of the tech stack (`product:tech:…`) and the
  product it is part of (`product:group:…`, from `tech_stack.product`). In the panel, without a
  pick, the areas with their topics and the products with their features are **trees**. A group
  opens and folds there the way its bubble bursts and folds on the graph, and both use the same
  `open`. Each row has its sparkline, its badge (↑ trending, ↓ declining, peaked and when) and
  its share of the active channels in the last six weeks. Filtered to trending, declining or peaked, the trees become one list, the
  strongest first. A click on a row, or on a bubble, picks the node on the graph and adds its
  line to the chart's (with none yet, to the most trending topics the chart starts with), where
  it stays until × takes it off. **Clear** takes every line off, and so does × on the last one:
  the chart stays empty (an empty `tq`, kept in the address) until a pick or a search adds a
  line, instead of going back to those.
- **The sidebar** (`ui/topicnav.js`, drawn by `ui/topics.js`) shows one of two lists, picked in a
  SegmentedControl under its search field and kept per browser (`ui/sidenav.js` `lenses`):
  **Areas** or **Products**, each with how many it has. Both are ranked by activity unless the
  sort menu asks for names. A row has no number: a thin meter under its name shows its share of
  the active channels against the busiest of the list, and its title has the share and the
  thread count; its trend arrow stays. A group shut says what moved in it (↑ rising, ↓ declining
  or peaked), and so does every fold. What is quiet (under 0.5% and nothing moving in it or under
  it) folds behind one "+N quiet" row at the end of its list. Areas lists what is sorted into no
  area ("Not in an area", `unsorted` of `ui/topicgraph.js`) apart, at the end. Products lists
  Adobe's first (the graph's products under `adobe/`, and the catalog's portal ones), capped at
  its busiest with the rest behind "+N more"; then the other companies', in their layers of the
  stack (`src/stack.js`, the catalog's `layer`) when the catalog has two or more, each layer a
  fold capped as well, a layer of one that one; then what the tech stack does not have. `GET
  /api/topics` sends which technologies are Adobe's and their layers (`catalog`,
  `src/topicsapi.js` `topicCatalog`). Searched or filtered, both lists are one, as before.
- **Marks.** So that a change of the taxonomy is not read as a trend, the chart marks the weeks
  it changed (`events` of the data, src/topicpage.js `taxonomyEvents`): on a path's line, what
  happened to it or under it, a topic found by the inbox (`topic_writes`), confirmed
  (`confirmed.at`), split (a part written), merged into it or moved here (`topic_moves`, at its
  file's change), retired or dismissed (at its file's change); and across the chart every compile
  that changed what Clef is asked, the catalog's or the areas' (`taxonomy_changes`, migration 0158:
  a row when a team's enabled technologies' or confirmed topics' questions differ from its row
  before, src/catalog.js `storeCatalog`; the first row of a team is where the log begins). The
  tooltip of the week names them, and a node's details too.
- **Terms**, separated by commas (`tq`), are anything the map has, by its name, or words and
  phrases (`GET /api/topics/trends/match`):
  - **Words** are whole words, in a title or a message preview (`LIKE`, then a word-boundary test).
  - **A phrase** (`~…`) is embedded with bge's query prefix. `CONTENT` is asked month by month for
    its 100 nearest thread vectors, because one query for all time would return only the 100
    nearest of the year.
  - Only phrase matches above a floor count. The floor is `SEMANTIC_Z` standard deviations above
    the phrase's mean similarity to the map's sample of vectors, because bge makes any two threads
    0.4 to 0.6 alike. The response is `capped` when a month returned all 100, so that month's
    count is too low.
  - **A doc or a link** (`docs/limits`, a URL, `owner/repo`, `cdn.yaml`, `p1-e2`, or a key as it
    is, `http_status:404`) is the threads with that fact (`factTerms`, "Fact weights"), whatever
    form a thread wrote it in. The data has the threads' facts already (below), so one of those is
    counted in the page; anything else is asked of the server, which reads the facts whose value
    has it (`LIKE`) and keeps those of the same key. A word with a dot that no thread has as a fact
    (`node.js`) is looked for as a word.

  A click on a week lists that week's threads in the panel (`GET /api/topics/trends/threads`, by
  the rowids the data names them by).
- **Trending, declining, peaked.** Each node is judged on three things:
  - **Absolute frequency:** how often it comes up (channel-weeks).
  - **Relative frequency:** its share in the last six full weeks against the twelve before, as a
    lift and as a Poisson z, which says how certain that change is for so few or so many.
  - **Acceleration:** whether its share is rising faster or slower than in the four weeks before.

  **Trending** means up on a "before" it had, with z ≥ 2, at least six channel-weeks, and not
  falling again; the faster it rises, the higher it ranks. **Declining** means down, with
  z ≤ −2, from at least eight. **Peaked** means a peak (on a five-week mean) at least 1.8 times
  its usual share and more than four weeks back, with the share at most 60% of the peak now.
  Something that is trending again is not listed as peaked, and something that peaked is not
  listed as declining. What never came up before (an area Clef was only just given) is not
  trending. Anything mostly one customer's (more than 60% of its channel-weeks) counts half and
  is marked as such.
- **Docs and links.** Each thread comes with its facts (`trendsData`'s `facts`, and a twelfth
  element of a thread, their indexes): those of two customers' threads or more that weigh
  `MIN_WEIGHT` or more over the counted threads (a re-threaded group's members' are its first's).
  They are series as the map's nodes are, and the panel without a pick lists the **rising** ones:
  trending (as above) across customers (two or more, none of them 60%), or a **spike** (`spikes`
  in ui/trends.js): in one of the last six weeks (the one under way too), four customers' threads
  or more had it, three times the customers of its usual week in the twelve before. One pull
  request or error endpoint in many customers' threads at once is news though it was never there
  before, which trending is not; the older the week, the lower it ranks (half at twelve weeks).
  The URL opens its page; the separate **+** button puts it on the chart. Hovering or focusing
  a URL shows its title, description, site and Open Graph image (`ui/linkpreview.js`).
  `GET /api/topics/trends/preview?url=` reads public HTTPS HTML without credentials, checking
  each redirect, with a five-second timeout and a 256 KiB read limit. `src/linkpreview.js`
  extracts text metadata only, keeps at most 128 successful previews for an hour in the isolate,
  and returns an explicit error when a page cannot be previewed; the URL still works.
  Nothing is saved to a knowledge base, D1 or R2. Preview images send no browser referrer.
  On production (Nov 2026: 8,754 counted threads, 1,727 with one of the 441 facts counted), 5
  docs and links were trending across customers and 10 had spiked in the last six weeks.

### Hunch Engineering

A hunch is the inbox's guess that several customers have one problem: a regional network fault, a
release that broke something, a vendor's incident, each reported by its customers in their own
words, with nothing rare in common. Nothing else compares two customers that do not work together
by what their threads say (the thread links, "Possibly the same issue", compare a partner with its
customers, and two customers only by the rare facts both name), so `src/hunches.js` does, from
the cron, at most once an hour (`RUN_EVERY_MS`), one run at a time (`hunch_runs`, a lease of
`LEASE_MS`; migration 0145):

- **Burst.** The incidents and urgent threads (Clef's kind `incident`, or an urgency of
  `HUB_URGENCY` or more) of every customer's, partner's, vendor's and Adobe's own channel that
  started in the last `BURST_DAYS` (7), by inbox entry, with their thread vectors (`CONTENT`,
  their threads' mean) centred on the candidates' mean, as the topic map centres them: bge's
  common part makes any two threads 0.7 alike. Two threads of two orgs are linked where each is
  among the other's `KNN` (4) nearest of another org and they are `EDGE_MIN` alike, centred; or
  where both name a fact that is news (below) and they are `FACT_EDGE_MIN` alike at all. Linked
  threads of `MIN_ORGS` (3) customers or more are a group; a vendor's or Adobe's own thread is a
  **hub** of it and counts as no customer.
- **News among the facts** (`burstFacts`): a value (src/factweights.js `linkFact`'s key, its
  deny list too) that more customers' threads name this week than the `BASE_DAYS` before say, by
  a lift (`BURST_LIFT` weighs 1), named by two customers at least, weighed by its field as the
  links weigh it. `admin.hlx.page` or a 504 are in every week's threads and are no news; a Fastly
  IP, a region or a CDN POP that three customers name this week and none did before are. How-to
  facts (docs, tools, config files, headers) are none, and the few-valued ones (status codes,
  admin API operations) are shown to Clef but link nothing. The extraction rules that find the
  infrastructure's names are the admin team's (`aem_cluster`, `aem_region`, `cloud_region`,
  `cdn_pop`, `ip`, `vendor_case`).
- **Cause** (every `CAUSE_EVERY_MS`, 6 hours): the problems Clairic wrote of the threads of the
  last `CAUSE_DAYS` (45; facts `problem`), embedded with bge and grouped the same way, stricter
  (`CAUSE_EDGE_MIN`): a change that broke something for one customer after another, over weeks.
- A group that is mostly a hunch already (`OVERLAP` of the smaller, `matchOf`) adds its new
  threads to it (`grow`), unless people dismissed or resolved that one: then nothing, and it is
  not found again either. Any other is asked about (`GROUP_QUESTION`: one outage, regression or
  change, "not only the same kind or product"), `ASK_GROUPS` a run, shown its most central
  threads as the links show them (`describeEntry`) and the news among its facts; a hunch is kept
  with Clef's answer, and shown from `HUNCH_P` on. One Clef said no to is asked again once
  `REASK_GROWTH` more threads joined it. A thread that joins later is asked about alone
  (`MEMBER_QUESTION`), `ASK_MEMBERS` a run. Clef not answering is no answer: nothing is kept, and
  the next run asks again.
- **Alerts** (with `SIGNALS`, below): the episodes of the last `EPISODE_HOURS` (an alert thread's
  burst, a status page's incident, a feed's post), each started within `ALERT_GAP_HOURS` of the one
  before, of `ALERT_MIN_SCOPES` scopes or more (teams and customers), are a group too
  (`alertGroups`; `independentScopes`: two origins or more, a feed's host or an alert channel,
  each one origin however many scopes follow it and however many events or bursts it has, so
  one vendor incident that two scopes follow, or one Adobe problem filed twice on several
  products' pages of status.adobe.com, is no group by itself), asked
  with `ALERT_QUESTION` ("one problem that set all of them off, rather than alerts that only
  fired at the same time"). Its threads are its channels' alert threads and
  `signal:<source>:<ref>` for a feed's item (a hub of no customer), each described to Clef by its
  episode (`episodeText`), never by its messages: an alert thread holds every firing of its
  alert. An alert hunch (`hunches.alerts`, migration 0146) counts scopes where another counts
  customers, and is found before any customer writes in; the customers' incidents that start from
  `JOIN_BEFORE_HOURS` before it and read like one of its episodes (their thread vectors and the
  episodes' words embedded, centred together, `EDGE_MIN`; with too few to centre on, `RAW_JOIN`)
  join it (`joinAlerts`), each asked about alone.
- **What started before.** A shown hunch reads the signals of the 72 hours before it started and
  the 24 after (`signalsAround`), the closest before first; it started when most of its threads
  did (`anchorOf`: the median of its members' starts, so one stray old thread does not pull it
  days back). Keep up to 50 in time order (`signals`) once the signals database answered
  (`signals_at`). Choose ten on read, after filtering by scope and ranking by the visible
  members' evidence (Signal relevance below). Older, shorter snapshots still work.
- **Telling.** The agent of each thread of a shown hunch hears it once (`hunchUpdate`,
  src/agent/hunch.js; `told_at`, written after): that its thread is one of several customers',
  counted, never named, unless it may read them. A hub's agent hears of each thread that joins,
  and may tell those threads' agents what it learns (`tell_thread_agent`): the cause, a
  workaround, that it is fixed, what to collect. A knowledge base's agent may too, for a person on
  its team, a thread of the team's inbox (the customer's page: of the customer's channels). A
  message that names another of the hunch's customers is refused, at most `TELLS_AN_HOUR` go out
  an hour, and each is kept (`agent_tells`). The other agent hears it as a colleague's note
  (`toldByAgent`), to check, never to post as it is.

**Signals** (`src/signals.js`, `SIGNALS`, a D1 database of its own, `signals/migrations`): what
a team's or a customer's alert channels and feeds say. Its access is the inbox's database's
opposite (feeds polled every few minutes, a day's counts over weeks, the agents' own SQL), so it
is apart. A team or a customer declares its **sources** on its page (the Signals card of its
Manage section, `GET`/`POST /api/signals/…`; the team's managers, a customer's those of the teams
that own it, and the admin team change them; every member of an ops team reads them):

- an **alert channel**, one of the scope's own (`scopeChannels`: a channel its threads are filed
  under): its bots' messages and an alert thread's every one, or, with `include` all, every
  message. It stays the channel it was in the inbox (a channel the rules file as alerts, or whose
  bots' threads are alerts, `identities.alerts`, as before); declaring it only reads it. Its new
  messages are read from the inbox's database after the source's cursor (`pollChannel`: its
  threads active since, then their messages, `CHANNEL_PAGES` of `CHANNEL_BATCH` a poll and
  `RUN_PAGES` a cron run for all its channels together, one a poll at least, so one declared with
  a week behind it catches up in a run or two), an item per message, `grp` its inbox entry;
- an **Atlassian Statuspage** (`/api/v2/incidents.json` of its base address: Cloudflare's,
  GitHub's and many vendors'), an item per incident, written again as it changes. A site that
  answers no Statuspage API (403, 404, 405 or 410 there) fails with a hint to add its RSS or
  Atom feed instead (Fastly's);
- a page of **status.adobe.com** (a Statuspage source of its address: a product's,
  `/products/<id>`, a cloud's, `/cloud/<slug>`, or the whole page): Adobe's own format, one
  document of every product's incidents and maintenance (`ADOBE_STATUS_EVENTS`, 8 MB or so),
  read at most once a cron run whatever the number of its sources, an item per event and product
  (`adobeStatusItems`: the worst severity it had, what Adobe last wrote of it in English, and the
  regions and environments, clusters among them, that its updates name);
- an **RSS or Atom feed** (a vendor's status history, release notes), an item per entry, its HTML
  taken down to its words (src/signalfeeds.js).

Feeds are public https addresses (`feedUrl`: no IP, no internal name) and polled with their
validators (ETag, Last-Modified). Every ten minutes the cron (`pollSignals`) takes up to 20 due
sources (`POLLS_A_RUN`), oldest poll first. A successful poll is fresh for 15 minutes (`POLL_MS`),
so two sweeps can cover 40 healthy sources every twenty minutes without a larger batch. A failed
source is eligible again after `RETRY_MS`. Each source is polled under its own lease
(`leaseSource`): the items written first, then the cursor and validators, as the lease's holder
only; a failure writes `failed_at` and `error` alone, so its items and cursor stay (a failure is
no "nothing new"). Items are kept `KEEP_DAYS` (90). docs/models/SignalPoll.tla checks that the
cursor never passes a message that is not an item, and never moves back.

#### Signal references

A concept can name the public feeds relevant to it. A team's Product (`products/<vendor>/<id>.md`),
a customer's Site (`sites/`) or either's Product Area (`product-areas/`) lists them in the
`signals` field of its YAML frontmatter, separate from `sources` (provenance) and from what Clef
asks. A list of up to 20 `{ kind, url }` pairs, or `[]`; a public HTTPS URL of at most 2,048
characters. No channel, user credentials, scope or polling intervals. Both the editor and the
agent's `kb_write` check declarations before writing; neither fetches the URLs. A reference is
**not** a subscription or a grant to read one, even on an admin team's product page.

A Product Area can name Clef topics independently of its filename. For example, on
`product-areas/image-service.md`:

```yaml
signal_topics: [assets/images, delivery/cache]
signals:
  - kind: rss
    url: https://status.example.org/feed
```

`signal_topics` replaces the default filename match for every feed on this page. Use one to eight
IDs from `areas/`, without that prefix or `.md`. Only enabled, confirmed topics match at read time,
including their counted descendants. An unknown or retired mapping is inert, not a fallback to
the filename. Keep the mapping current when renaming a topic. It changes neither what Clef asks
nor who owns or can see the feed. Omit the field to keep the original path rule.

The inbox database indexes the references (`kb_signal_index`, one complete snapshot per repo;
`kb_signal_refs`, one row per path, kind and normalized URL). The scope comes from
`knowledge_bases`, excluding end users, teams that are gone and merged customers. A push to a
candidate file and a bounded sweep (30 KBs per twenty-minute cron, least recently checked first)
read the head, skipping unchanged trees. See [Signal references](STATE-MACHINES.md) for failures
and concurrent writes. No backfill script is needed.

`GET /api/signals/discovery` (admin team only) compares this index to the current configuration
in `SIGNALS` without reading items. It returns `references` by repo, scope, path, kind and URL;
`match` is `own` (configured here), `global` (available to everyone), `other` (configured only
elsewhere) or `missing` (nowhere), in that order. Paused sources still count as configured.
`totals` counts references by match, `feeds` counts distinct kind/URL pairs. `unreferenced` lists
configured feeds without a reference in their own scope. `indexed` counts repos read successfully
at least once, `total` all eligible repos, and `issues` the last check's failures. A failed read of
configured sources fails the report: it never means all feeds are missing.

**Opting into polling.** An entry can also say `monitor: true` (boolean; no query string). The
editor or the KB's agent in its own sidebar can change this for a manager of that scope. Compare
the monitored kind/URL pairs in each changed file before and after the local commit on each push
attempt, including deletes. Recheck the chat author's current rights; a thread, dream, shared KB
or automatic filing has no such authority. Others can edit text and plain references as usual.
Direct Git pushes are trusted administrative changes, as for the KB's system prompt.

After discovery, `reconcileMonitors` probes at most four unowned URLs in rotation. Only one scope
and one connector may request a new URL. A successful parse and a still-present declaration are
required; no source in any scope may already have the URL. A manual source is never adopted.
Limit: 20 non-retired KB sources per scope, paused ones included. Validate public HTTPS on each
redirect, too. The Signals card links to the declaring pages and can pause or resume a monitor;
the last declaration going away starts a 24-hour grace period, then polling stops without deleting
history. The next poll run reads new sources. Identical kind/URL pairs due in one run share the
response, not IDs, items or access. Different validators cause a full read rather than sharing a
304 with a new source. See Signal monitors in docs/STATE-MACHINES.md.

**Signal relevance** (src/signalrelevance.js). The agent's default `query_signals` ranks visible
feeds before limiting the rows. An exact site match comes first (a `site` fact or the host of a
URL against a Site's path, title or aliases in that customer's KB). Then a thread product
(`thread_tech`; features count for their product), a Product Area whose `signal_topics` or default
path matches a counted topic or its parent, then a product on the customer's stack (resolve catalog
moves). A customer's KB conversation also favors feeds of its Sites. Keep the strongest reason
per source, not a vote per mention. Promote ongoing incidents and maintenance, posts from the last
24 hours and events overlapping a supporting thread (root through last message, not the gaps
between threads). A KB chat without a thread has no such window. No boost for future starts;
the default agent query puts them last even without a match or if ranking fails. Other items stay
searchable and ties keep time order. No match grants access. Never return the site, path, stack
contents or thread that supplied the reason. Explicit SQL, the MCP server's recent feed query and
the episodes that constitute an alert hunch keep their order.

For a full hunch view, use only shown, readable members, excluding hubs. Thread agents use only
their own entry. The thread menu uses the anchor when it is a visible, shown non-hub member,
otherwise the first merged thread that qualifies. Hunches using the same member share one lazy
ranking per response. Individual channels contribute no customer evidence.
List summaries take the first ten visible candidates without doing per-hunch ranking queries.
A failed ranking read falls back to time order on this request only; neither scores nor a viewer's
order are stored. Neither Clef's input nor the decision that threads belong together depends on
this ordering.

**Adding a feed kind.** Add an entry to `FEED_KINDS` in src/signalkinds.js with a stable key
(1–64 lowercase letters, digits, underscores or hyphens; `channel` is reserved), a `label` and
`hint` for the picker, optional synchronous `validate(url)` returning a reason on rejection and
`async poll(src, memo)`. Use `fetchFeed` for conditional reads; return `{ unchanged: true }` on a
304 or `{ items, etag, modified }` (item shape in src/signalfeeds.js; `grp` defaults to `ref`).
Throw on failure. The registry drives discovery, the agent's guide, manual configuration and
poll dispatch. No SQL enum, UI switch or fallback parser: an unknown kind fails closed. Test
validation and polling, including a malformed response and the unchanged case.

**Episodes** (`episodes`): an alert thread's burst is its rate: `EPISODE_HOURS` with
`EPISODE_MIN` items or more and `EPISODE_LIFT` times what the `BASE_DAYS` before had in as long
(a chatty alert is its usual self); a Statuspage's incident or a feed's entry is an episode of
its own.

**SQL** (`querySignals`; the agents' and the MCP server's `query_signals`): one SELECT
(src/sqlguard.js `readOnly`: lexed in one pass by SQLite's own rules, literals, quoted names and
comments included, no backslash escapes, so none hides another; no parameters; nothing that
writes, sets, attaches or reads the schema; only the views it is given, a string literal that
names a table included; and the wrapper's CTEs shadow the tables' own names with the scoped
views, so a name that got past it still reads the asker's scopes only) over two views, `signals` and `signal_sources`, of the scopes its asker reads,
as a subquery with a `LIMIT` of `MAX_ROWS`, in the signals database only. Adobe's people read
every scope; an agent its thread's team and customer (an individual channel's: its team only), a
team's knowledge base its team and the customers it owns, a customer's its own and the teams that
own it, and the admin team's scope always (`agentScopes`).

**Who sees what.** A hunch is Adobe's people's: `/api/hunches`, `/api/hunch` and the MCP tools
answer nobody else. A viewer sees a hunch where they may see one of its threads (`canSee`); the
threads they may not are named by their team only, and counted; a fact's value only where a thread
they may see names it. Its signals are Adobe's people's (an agent's: those of its scopes), and a
feed's item one may not see is named by nothing. An agent names another customer's thread only
where it may read it (`readable`).

**In the inbox.** The open thread's header has a Hunch dropdown (`hunchMenu`, ui/inbox.js): how
many threads of how many customers (an alert hunch's: of how many teams and customers), how sure
Clef is and since when; its threads, an alert thread with its count, a feed's item with its link,
each with ×, "not part of it" (`POST /api/hunch/thread`, which the cron keeps); the news among
their facts; the signals that started about then; and what the team does with it: Confirm, Not one problem, Resolved, Open again
(`POST /api/hunch` from the version read, `updated_at`: another write meanwhile is a conflict);
one update drafted in every thread of it the viewer works that has no draft
(`POST /api/hunch/drafts`); and once it is resolved, those threads resolved
(`/api/hunch/workable`, then `/api/resolve` each). `GET /api/thread` has the thread's `hunches`.

**The agents' tools** (the `hunches` switch, on for every team, migration 0145): `list_hunches`,
`query_signals` (the signals of its scopes, with `sql`, or the latest), and `tell_thread_agent` (a
hub's thread only); in a knowledge base's conversations the same, for every hunch. The MCP server
has `list_hunches`, `get_hunch`, `update_hunch`, `query_signals`, `list_signal_sources` and
`related_threads`, and `list_threads` takes `since` and `until`.

docs/models/Hunch.tla checks the run's lease, that a hunch people dismissed or resolved never gets
another thread, and that a hunch is kept only with an answer Clef gave; the alert pass takes the
same steps.

### Translation

A thread written in another language than the reader's shows translated (src/translate.js,
`translationOf` in ui/inbox.js). The reader's language is the browser's (`navigator.language`, its
primary subtag), and a thread's is Clef's (above): where Clef is sure of it (0.8 or more) and it is
not the reader's, the page asks `GET /api/translate` for the thread's messages in the reader's
language, and shows them in place of what was written, each marked "translated", under a bar that
says from which language, shows the thread as written again (for that thread, while the page is
open), or stops translating the language. A mixed thread is Clef's to call: one written mostly in
English with a Japanese greeting is English, and is not translated.

- **Settings.** Each person's (`person_settings`): `translate`, on unless turned off, and
  `noTranslate`, the languages they read as written. The bar's "Don't translate Japanese" adds one;
  the user menu's **Translation** section has the switch and the list, where ✕ translates a language
  again.
- **The model.** Workers AI's GLM-5.3 (`TRANSLATOR`), told the target language by name, gets up
  to twelve messages (6,000 characters) a call, as a JSON object by number, each with its author's
  name, and answers with one: each message's translation, or null for one in that language
  already (in a mixed thread, the English replies). It writes set phrases of politeness as the
  target language says them, names as their people write them (the authors' names tell it that
  `龍` is Long), and keeps markdown, mentions, URLs, code, file names, product names and `:emoji:`
  codes as they are. It thinks little first (`reasoning: low`, temperature 0.2): a call takes one
  to six seconds. Of twelve models tried on a Japanese thread, Llama 3.3 (the titles' model)
  translated set phrases word for word ("Please take care of me"), Llama 4 Scout and Mistral Small
  called Japanese English, and the reasoning models (gpt-oss, DeepSeek, Gemma 4, Qwen) took ten
  seconds to a minute; GLM-5.3 wrote the most natural English, the fastest, and stayed so on
  German threads with links, images and mentions. It costs some three times what Llama 3.3 does,
  about a tenth of a cent for a short thread, once. A message with nothing to translate
  (links, code, mentions and emoji only) and one over 6,000 characters are not asked. One request
  translates at most 40 messages, at the same time, and says how many are left (`more`), which the
  page asks for next; what the model did not answer for (`failed`: no JSON, or the call failed) is
  not kept, and the page asks again a minute later.
- **The cache.** D1 keeps every translation (`translations`, migration 0097), by message and
  language, with a hash of the body it is of: a thread is translated once per language, and an
  edited message again. It holds the text of messages, as pile 2 does, and the cron deletes rows
  after 90 days; a page that asks again has them made again. Each answer names the version of each
  message (`for`: its edit, else its time), so the page never shows the translation of an earlier
  text. The log says how many were kept, made and failed (`route: 'translate'`), never the text.
- **The draft.** A thread's draft shows its translation under it, in the draft line (`draftLine`,
  `draftTranslationOf` in ui/inbox.js, `GET /api/draft/translation`, `translateDraft` in
  src/translate.js), whatever Clef reads the thread in: an agent writes the draft in the customer's
  language, and a thread the customer started in one language and went on in another (or that a
  colleague answered in English) is labelled neither as sure as 0.8. So the draft is asked for
  always, and the model says which language it is in (`language`, ISO 639-1) with its translation,
  or null for one in the reader's language already; the line then says "in Chinese" and shows
  "Translation" under the text, all of it once viewed. The draft is sent as written: the
  translation is not `.tx`, so neither Edit, a send, nor a double click takes it. It is kept in
  `translations` too, as the message `<thread>|draft` with the language it was in (`language`,
  migration 0129), once per text of the draft; a language you read as written, or translation
  turned off, shows none.
- The platform's notices and deleted messages are not translated, and nothing is translated before
  it is sent: replies, and drafts, go out as written.

## Replying

Replies are written in the inbox and sent **as the person**, never as a bot: each person
connects their own Slack account (user scopes `chat:write` and `reactions:write`) and Microsoft
account (delegated `ChannelMessage.Send`, which also allows reactions) once. The account must be theirs (the same person in D1, or the same
email); tokens are encrypted with `TOKEN_KEY`, Microsoft tokens are refreshed when they expire.
A reply goes to the latest platform thread of an inbox entry and comes back through the
normal ingestion path, like any other message. Replies are written in Markdown; on Slack they
are sent in mrkdwn (`**bold**` as `*bold*`, links as `<url|label>`, bullets as `•`;
`src/mrkdwn.js` reads what is in each line into a markdown tree and writes it from there). Slack
styles a link as a whole, so code, bold or a mention in a link's label is its text there. Mrkdwn
has no tables: a reply or edit with one goes as a `markdown` block too, which Slack renders, table
and all, with the mrkdwn as its `text` (`slackBlocks` in `src/post.js`); where Slack refuses the
block (`invalid_blocks`, `block_mismatch`), it goes once more as the text alone. A reply with
files goes in mrkdwn still: `files.completeUploadExternal` takes its comment in mrkdwn. The
converters hold things in private-use characters while they work (U+E000 to U+E01F); none reaches
a posted message on any platform (`withoutPlaceholders` in `src/markdown.js`, which logs one a
converter left).

**Who may reply.** Whoever may work the thread (`mayWork` in `src/shares.js`; `can_work` on
`GET /api/thread`, which shows the reply box): the members of its teams, anyone whose personal
view has its channel (they posted or were mentioned there), anyone who follows what it shows
("Following"), and anyone the platform lists in its channel (`inChannelMembers`: `channel_members`,
by their mail address or an account of theirs with it; on Teams, the members of its team, but only
in a standard channel: a private or shared one has members of its own, which nothing here lists, as
does one not looked up since `channels.membership` was recorded; not by an account the admin team
linked to them, which every new team gets). So a colleague brought into a customer's Slack channel or Teams
team to answer it can, from the inbox, before they posted there; the channel does not come into
their personal view for it, which would then hold every channel they sit in, and nor does it into
the channels they may start a thread in (`GET /api/channels`). On Teams the team's notice that
someone was added changes `channel_members` within seconds (`src/membernotices.js`;
docs/STATE-MACHINES.md, "Channel member list"), not at the next listing; in a team none of whose
standard channels was ever listed, which has no rows for it to change, it lists the team's members
at once instead, in a `{ members }` queue job (`listNoticedTeam` in `src/suggest.js`): the cron
lists only the admin team's channels, and a mention or an agent may never list the others. On
Slack, joining posts a `channel_join`, which mentions them. Where the inbox posts for them (the
customer portal, the app), it is `mayPost`, which takes neither a follow nor the platform's list.

A reply shows in the thread at once, as it will look once sent (the person's name, avatar and
blue bubble from their latest message on the platform), with a thin bar under it, as in
iMessage. The platform takes a reply in about a second (`POST /api/post`); there is no real
progress to report, so the bar eases towards 90% and completes and fades once the post
returns. The bubble then stays until the message comes back through ingestion (some ten
seconds later: the Slack event, the normalize queue's batch, the live update), and the message
takes its place unchanged. On Teams it does not wait for Graph's change notification, which
Graph may deliver minutes late or retry for long: the message Graph answered the post with is
kept in pile 1 at once (`keepTeamsPost`, after the answer), under the key the notification's
fetch of the same version will use, and normalized like any. Every post logs one line, how it
ended (`route: 'post'`, `action: 'sent'`: who, where, its key, the status, the platform's id or
error, the time it took; never the text: `logPost` in `src/postkeys.js`). Replies to a thread go out one after the other, in the order they
were written. One that failed says why, with **Retry** and **Discard**; it stays until then.
A page that lost the answer cannot know whether the post went out, and a platform would take the
same post twice, so a reply carries a key, the same on every retry (`post_keys`, migration 0049,
`src/postkeys.js`; the cron deletes keys after a day). A retry that finds the first answer gets
it, without posting. One that finds the first try unfinished says the reply may have been sent,
and offers **Send again**, under a new key, so that sending it twice is the person's decision. A
reply the platform refused is not kept, so its Retry posts. The MCP tools send no key.
A reply the platform took and named waits for its message, however long ingestion takes: after a
minute it says "Sent, not back from Teams yet" (with Hide), and it goes once the message is in
the thread, or after a day. Replies being sent are kept in localStorage until then
(`saveSending`, per person): leaving the page (a reload, closing the tab, a crash) loses none. The
next page shows each again, one that was still on its way as "Not sure it was sent", with Retry
under the same key (as the bot, `POST /api/post/app`, if it was sent as the bot), which the Worker
answers without posting again if the post went out. Files are
not kept: one with files that did not go out says so and can only be discarded, and leaving the
page while it is on its way asks first, with the browser's "Leave page?", as for a new thread.

**Emoji names.** A `:name:` in a reply goes out as the platform knows it (`src/shortcodes.js`):
Slack gets Slack's name, Teams and Discord the character. Another platform's name or spelling is
Slack's (`:facepalm:` is `:face_palm:`, `:thumbs-up:` is `:thumbsup:`, from the GitHub and
Discord names in `src/emoji.js` and by leaving out separators, `src/emojinames.js`), and a
workspace's own emoji (one somebody reacted with, and on Slack every one of `emoji.list`, bot
scope `emoji:read`, remembered per isolate for ten minutes) stays. For any other name, Clef
picks the closest emoji from at most 16 candidates (the most alike by name and CLDR keywords,
then common ones), at most three names per reply, within 2.5 seconds; it needs a probability of
0.5, else the name stays as typed. On Slack, Clef is asked only once `emoji.list` answered:
without it (no `emoji:read`, Slack failing; tried again after a minute) a name that is not a
standard one may be a custom emoji and stays as typed. Answers are remembered per isolate. Code
(fenced blocks of three or more backticks or tildes, code spans of any number of backticks) and
addresses (bare, autolinks in `<…>`, link destinations) are left alone. Edits (`POST /api/edit`)
go the same way. The inbox shows every platform's names as emoji the same way.

**Custom emoji in the inbox.** `GET /api/emoji/custom` gives the page what `emoji.list` says,
aliases followed: a custom emoji shows as its image, in messages, titles, previews, reactions
and the thread list's moods, and an alias of a standard emoji as that emoji. The images load
straight from Slack's CDN, which wants no sign-in; one that fails shows as `:name:`. Reactions of
other platforms never use them: Teams stores `like`, which a workspace may have an emoji of its
own for. `emoji.list` covers the workspace of the bot token only, so the other side's emoji in a
Slack Connect channel have no image. For such a name, and any other nobody has, the page asks
`GET /api/emoji/closest`: the emoji Clef picks as in a reply, three names a request and 40 a page
load, shown with a dotted underline and a tooltip that says what it stands for. Only once
`emoji.list` answered, since the name may be on it, and only for a `:name:` on its own, so
`urn:aem:sites` stays as it is. Previews in plain text, like notifications, keep the name.

**Emoji suggestions.** Typing `:` and two more characters of a name in the reply box (or in a
message being edited) suggests up to eight emoji, as typing `@` suggests people. First, at
once, those whose Slack name, or another platform's name for them, has what was typed: the
whole name, then names it starts, then names with a part it starts, then any, one name per
emoji (`matchEmoji`, `src/emojinames.js`), in a Slack thread the workspace's custom emoji too.
When that leaves room, Clef fills the list
(`GET /api/emoji`): it ranks the candidates above by how likely each is what is being
typed, with no threshold, and the list takes them in that order, skipping the emoji it
already has, until it is full. Picking one writes `:name: `. A ranking is the same for everyone:
the Worker keeps it in the data center's cache for a day, and the browser keeps it too.

**Files.** A reply can carry files (`src/attach.js`): the 📎 button beside the reply box,
files dropped anywhere on the open thread (which shows where they go, or why they cannot), or
an image pasted into the reply box (a screenshot, named for when it was taken). They wait as
thumbnails and chips above the box, each with an ×, and go in the same message as the text,
up to 10 at a time. What a platform takes is a rule the Worker sends with `GET /api/me`, which
the page checks before a file is added and the Worker again before it uploads:

| | as the person | as the opspile app |
|---|---|---|
| Slack | any file up to 20 MB, 25 MB in all, with the user scope `files:write` (`files.getUploadURLExternal`, then `files.completeUploadExternal` in the thread, the text as `initial_comment`) | the same, with the bot token (bot scope `files:write`) |
| Teams | images (PNG, JPEG, GIF) inline as hosted contents of the reply, up to 3 MB in all (Graph takes 4 MB of base64); other files and larger images uploaded to the channel's SharePoint folder and attached by reference, with the delegated `Files.ReadWrite.All` | images inline only (Bot Framework data URIs, up to 1 MB): Teams lets bots send other files in personal chats only |
| Discord | none: opspile does not post as the person | any file, 10 MB in all, in the message (`files[n]`) |

The scopes for uploads are asked for when they are first needed: a person whose token lacks
them is told why when they attach a file, with a link that connects the account again with
file access (`/api/auth/<platform>/start?files=1`); a Microsoft token is refreshed with the
scopes it was granted. Where nothing can be attached the button is dimmed and says why. The
reply shows its files while it is being sent, and once it comes back through ingestion, as any
message's files are shown.

The one exception is posting **as the opspile app** (`POST /api/post/app`, `src/postapp.js`,
used by the MCP tool `post_as_bot` and the WebMCP tool of the same name): the same post as a
thread agent's `post_message` (see "Agent tools"), and allowed exactly where that is, in
channels whose **Post messages** switch is on (the channel's, else its team's) on a platform
whose bot is set up, for staff of the thread's teams. The switch says whether the app speaks
in a channel at all, whoever writes the text. The post names no person (who wrote it is
kept in `app_posts` only). The people picked with `@` (or that the shared draft it sends
mentions) are mentioned as in a reply: `<@U…>` on Slack, in `text` and in the `markdown`
block, which keeps the id form as a mention; `<@id>` on Discord, whose `allowed_mentions` ping
those people and nobody else (no `@everyone`, no roles); on Teams an `<at>Name</at>` in the
bot's text with a `mention` entity by the person's Entra object id, which the Bot Framework
takes. A picked Teams bot stays plain text there: Teams gives no bot what another bot writes.
It comes back through ingestion by the app, and a thread agent there is told about it like
any message.

**Editing.** A message sent from opspile, or from the platform, can be edited in the inbox the
way it was sent (`POST /api/edit`, `src/edit.js`): hovering one of your own messages shows ✎,
which turns the bubble into an editor (Enter saves, Escape cancels, `@` suggests people as in
the reply box). Your own messages are edited as you, with your token: Slack `chat.update`
(`chat:write` covers your own messages) and Teams `PATCH` on the message, which needs the
delegated `ChannelMessage.ReadWrite`; that takes the tenant's admin consent, so it is asked for
only once `TEAMS_EDITS` says it was given. A message you posted as the opspile app is recorded
in `app_posts` (user state, like drafts) and is yours to edit as the app, where the app may
still post: Slack `chat.update` with the bot token, the Teams bot's update activity, Discord
`PATCH` with the bot, with mentions as when it was posted. Nobody else's messages, and nothing on Discord as a person, are offered.
The accounts the message mentioned (`@Name` in its markdown, one person by that name, by their
account for the thread, picked as for a thread agent's post: src/post.js `mentionsByName`) stay mentioned. Nothing is written to the piles: the edit comes back through ingestion like every
edit made on the platform, and the inbox shows the new text and "(edited)" meanwhile. A Slack
change without `edited` (a bot's `chat.update`) that changes the text counts as an edit too.

**Deleting.** The same messages can be deleted, the same way (`POST /api/delete`, `remove` in
`src/edit.js`): your own as you (Slack `chat.delete`, Teams `softDelete` with the same
`ChannelMessage.ReadWrite`, the portal's `remove`; not on Discord), one you posted as the app as
the app (Slack `chat.delete` with the bot token, the Teams bot's delete activity, Discord
`DELETE`, the portal's `remove` as its bot). It is for a send by accident: a reply, as you or as the
bot, has Undo under its bubble for ten seconds ("Sent", where one that failed has Retry; the toast
has it when its thread is not in view), and so has a new thread's first message ("Posted"), which
deletes it and puts its text back in the reply box (the composer, for a new thread), and your
message's ⋮ has
Delete message, after a confirmation, as long as it is there. Before the message is back from the
platform, the inbox does not have it yet: the post's answer in `post_keys` says it was yours (a
reply posted from the MCP server, `post_as_user`, is keyed too, and names the message it posted,
which its `delete_message` takes). The inbox shows the message deleted at once; nothing is written to
the piles, and the platform's deletion comes back through ingestion as one made there.

Discord threads are read-only in the inbox: Discord lets only bots post and react through its
API, and opspile acts as the person or not at all. They have a link to reply in Discord, no
reply box, reactions or ✅; Discord's own ✅ by staff still resolves them.

**Mentions.** `@` in a reply suggests the people opspile knows on the thread's platform, and
on Teams also the bots of the thread's Teams team (`bot_teams` in D1): the bots installed there,
which the cron lists from Graph (`installedApps`) for every Teams team with a channel in D1, and
any bot that posted, or was mentioned, in one of its channels. Bots people used come first. A
bot nobody has mentioned in a team yet can be mentioned from the inbox all the same. A bot of
the thread's Teams team is mentioned when its `@name` is typed without picking it, too
(`withTypedBots` in src/post.js, for a reply or an edit as the person): a bot acts only on a
mention, so as plain text it would never receive it, and nobody would be told. A name two bots
of the team share stays text, and a person's typed name is never made a mention. A bot is sent
as an `application` mention,
which the bot receives exactly like a mention typed in Teams, from the person who wrote the
reply. That is how a team member is added from the inbox: `@<admin bot> add someone@example.com`
asks the bot that manages the Teams team, which answers in the thread (and in turn comes back
through ingestion). A bot is mentioned by the name people use for it (`handle`, the mention text),
which can differ from the name it posts under; for an installed bot that is the app's name,
which is what Teams writes when someone mentions it.

A command to admin-bot written in Teams itself without a mention never reaches it either: a
mention copied from another message is pasted as bold text (`<strong>@admin-bot</strong> add …`,
`mentions` empty), and one typed without picking the suggestion is plain text. opspile reads those
messages all the same, so it files them for the bot (`replayAdminCommand` in src/adminreplay.js,
run by the normalizer for every Teams message it files, new or edited): a person's message, fresh
(posted or edited in the last hour, not an import or a replay), that starts with `@admin-bot` (the
name in `TEAMS_ADMIN_BOT`, default `admin-bot`) as bold or plain text, then `add`, `invite` or
`remove` and up to ten addresses (mail links or text) with nothing else but a few filler words
("please", "to this team"), in a Teams team whose bots (`bot_teams`) have one by that name, which
the message does not mention and which has not answered in the thread since. It goes to
teams-admin-agent's `MembershipRequests` entrypoint (`TEAMS_ADMIN`), as a thread agent's request
does (src/agent/membership.js): `via` `opspile-replay`, the author as the requester, and the
message's thread as where admin-bot answers. Each message is filed at most once, however often it
is delivered, replayed or edited (`admin_replays`, docs/STATE-MACHINES.md, "Replayed admin-bot
command"); the normalizer's log line says what came of it (`adminReplay`). A message that reads
as a command but not cleanly (no address, more than ten, other words) is logged and left alone.

What follows the `@` matches, in any case and without accents, the start of any word of a
person's name, of their other names (`identities.aliases`: the Slack login and display name,
the Discord username) or of their mail address before the @ (`src/mention-match.js`). People
outside Adobe who posted in the thread come first. Then come the Adobe people who know what the
thread is about (`src/expertise.js`): the thread's `CONTENT` vector (a re-threaded group's
mean; its title embedded while it has none yet) is matched against the staff messages of every
channel, the 50 closest that are no less than 0.65 similar and within 0.15 of the closest, and
each author gets what their five closest have over the weakest that counts (their messages on
every platform together, when D1 knows them as one person). The viewer's own messages do not
count. The affinities are kept for ten minutes per version of the thread's vectors, as every
typed letter asks again. Then anyone else who posted in the thread, the members of its channel,
and everyone else; among those, the higher affinity first, then a match at the start of the
name before one further in, then staff, then by name. The suggestion says "Adobe · related" for
such an expert. A person with several accounts is suggested once, by their account for the
thread (above, "One account a person"), and a mention of another of theirs goes to that one. The
members are `channel_members`: Slack's `conversations.members` (on Teams, the team's members
from Graph, where the app may list them, and since then the team's notices of who was added or
left: "Who may reply", above) and whoever posted in the channel (on Teams, in any channel of the
team). Opening the suggestions lists a channel's members when that is a week
old, and looks up the members opspile has never seen (`users.info`), so a colleague who is in
the channel but never posted anywhere opspile reads can be mentioned too.

**Mentioning someone who is not in the channel.** Slack notifies nobody of a mention in a
channel they are not in, so a Slack message the inbox posts first adds the colleagues it
mentions to the channel (`src/invite.js`): as a person (`POST /api/post`, a reply or a new
thread), as the opspile app (`POST /api/post/app`) and from an agent's `post_message`. Only
Adobe people (`staff` on the account or its person), not bots, not the one who posts, and
up to ten a message: anyone else may be a customer, and is never put in another customer's
channel. The opspile Slack app adds them, one `conversations.invite` each (bot scopes
`channels:write.invites`, and `groups:write.invites` for private channels), so nobody has to
connect their account again; Slack answers `already_in_channel` for whoever is in already, so no
listing of members is read first. The post goes out either way, after the invites. The answer
says whom the bot added (`invited`) and whom Slack would not add (`uninvited`, with Slack's
error: in another workspace of the grid, a guest); the page says so in a toast, and the agent
and the MCP client in their result. A call that fails as such (the scope missing, the app not
in the channel) refuses nobody and is only logged (`route: invite`). Teams adds people to a team
through an approval flow of its own, and a message written in Slack itself is left to Slack,
which asks there; a thread agent still points out a mention of someone not in the channel
(`src/agent/members.js`).

On Teams the inbox cannot add anyone, and Teams itself says nothing: it completes a mention from
the whole tenant's directory, so a name that fills in looks like a member. Once the Teams team's
members are listed in full (a list that came back, of no shared channel, under 2000 members), the
suggestions say "not in team" of whoever is not among them (`outside`, `GET /api/mentionable`).
A reply that mentions them (`mentionedOutside` in `src/post.js`, before it posts) has their mail
address in the mention's place, where it is known (`mailOutside`): the mention would not reach
them, and the address is what admin-bot takes, so `@admin-bot add @Name` asks it to add them.
Someone of no known address stays mentioned, and a failed lookup leaves every mention as it is.
The answer says so (`outside` in `POST /api/post`'s answer, with the address, `asEmail` for
those written as it; its `text` is the reply as sent): the page's note, which stays until it is
dismissed, names them and what to ask admin-bot (`@admin-bot add <address>`), except for those
the reply itself asks admin-bot to add. A mention that went as an address is no mention to
remind anyone of ("Mention reminders", below). A list that says someone is out is listed again
first when over half a minute old, so someone just added is not called out.

**Mention reminders.** A mention reaches someone only if they look: a colleague on leave, or
one who rarely answers mentions, may never see it. So the answer to a post that mentions Adobe
people (`POST /api/post`, `POST /api/post/app`, a reply or a new thread) names those who may not
(`reminders`, `src/reminders.js`): who has not posted for two weeks (or never, anywhere the inbox
reads), and, of those not in the thread yet, whom the mention model gives odds under one half of
an answer within a week (see "Expert finder"; only once it knows three mentions of them). Not the
one who posts, and no customer. The page says so in a toast that stays ("Lena Berg has not posted
for 3 weeks. Send Lena Berg a personal reminder with a link to your message."), with the
message's links to copy, as its menu has them: on its platform (`permalink`: Slack's in the
channel's workspace, Teams' as Graph's `webUrl` is made) and in the inbox. The post has gone out
by then: a failure to work this out only leaves the answer without it (logged, `route: post`).

**Posting in a channel you are not in.** Slack lets a person post only in a channel they are
in, and a team answers channels in the inbox that not all of them joined in Slack. When Slack
refuses a person's post (`POST /api/post`, text or files) with `not_in_channel`, the opspile
app adds them to the channel the same way (`inviteAuthor` in `src/invite.js`, into the workspace
first with `SLACK_ADMIN_TOKEN` where it must), and the post goes again, once. Only staff post as
themselves, so this puts no customer anywhere. The answer has `joined` (and `joinedWorkspace`),
and the page says so in a toast; when the app cannot add them, the error says why, with Slack's
reason, and nothing went out.

**Request to join a Teams team.** Teams lets a person post only in a team they are in too, and
opspile has no Graph permission to add anyone to one: admin-bot (teams-admin-agent, `TEAMS_ADMIN`)
does, once its admins approve in their Slack channel (`src/join.js`). Where the viewer is known
not to be in the thread's Teams team (`team_join: 'out'` on `GET /api/thread`: the team's
standard channels are listed in full, `channel_members`, and neither their mail address nor an
account linked to them is among them), the reply box has **Request to join** in place of Send,
and the draft line no Send as me. A team never listed is listed in the background as the thread
opens, so the next look can tell; where nobody can tell (a private or shared channel, a list
Graph refused), Send stays, and a post Teams refuses with 403 has `join` on its answer: its
failed bubble offers Request to join too. `POST /api/join` asks admin-bot to add the signed-in
colleague, by the mail address they signed in with (staff only, so no customer), with `quiet`:
admin-bot answers nobody in the thread, which would show the customer who asked. The page says
it instead, disables the button, and asks `GET /api/join` every half minute for up to an hour,
which lists the team again when that is over five minutes old; Teams' own notice that they were
added (`src/membernotices.js`) usually says it within seconds. Once they are in, Send comes back.
When admin-bot answers that they are in the team already (it reads the members from Graph as
it answers, so it is newer than opspile's list), the team is listed again at once, and the page
keeps Send for that thread meanwhile, whatever the thread fetched since says; a post Teams
refuses again brings Request to join back.
opspile keeps nothing of a request (admin-bot has it): a reload or another tab may ask again.

The suggestions that open with the `@` bring along everything they are picked from (`pool` of
`GET /api/mentionable`: the accounts of the workspace, one a person, each marked as in the thread, in the
channel or by its affinity, and the bots), and the page ranks what is typed after it itself,
with the Worker's own `suggestMentions` (in the markdown bundle), so completing a name asks the
Worker nothing. Until the pool is there, each typed letter asks the Worker, as before. The page
keeps a thread's pool for the page's life, and asks for it again in the background once it is
two minutes old, or when a message came in in its channel since (the room's `thread` event: it
may be an admin bot's confirmation that someone was added, or the platform's notice of it); the
suggestions follow the new pool when it comes. A name the kept pool has nobody for asks the
Worker at once, when the pool is more than five seconds old. The Worker, for a name that matches
nobody, lists the channel's members again when that is more than 30 seconds old, and waits for
it: someone just added who never posted is not in D1 until then (a Teams notice that they were
added names them, and so records them, but not every channel gets one), and is in the answer
when the listing found them. The Worker reads the thread's place first, then whether the viewer may see
it and all the suggestions need at once: one round trip to D1 after the place, not up to four.

**The thread's header.** Line 1 is the customer's icon with the platform's on it, the title,
and the channel's name at the end where the line has room for it. The icon opens the thread on
the platform; a re-threaded group lists its posts instead (the first and the latest eleven of a
large one), each with its root's link. Hovering it names the customer and its type. Line 2 has
two dropdowns, each named by what matters most for the thread:

- **Tech stack:** what the thread shows (`labels.tech` of its members, the likeliest first),
  then Clef's topics of the thread. The dropdown is named by what the thread shows, else by its
  first topic. The channel's technologies are not the thread's: a da.live link in one thread
  would otherwise name every other thread of the channel Document Authoring.
- **Links:** the pages mentioned in the thread (Clairic's `affected_url` first, then the
  rules' `url` facts), then each Edge Delivery site's production URL
  (`main--<site>--<org>.aem.live`), then links to documentation and code (`aem.live`,
  `github.com`, `adobe.com` hosts without `--`), then tickets, CVEs (linked to cve.org) and
  support cases. The first one is the dropdown's name and opens with a click; ▾ lists them all.

A dropdown is left out when it has nothing to list. Whether the thread is resolved is not in
the header: the ✅ on its root says so, and so do the list and the Send button's menu. After
the dropdowns comes whom a thread agent suggests pulling in ("Agent suggests Lena Berg", below),
when one did; the expert finder's own ranking is not shown.

**Expert finder.** Adobe colleagues worth pulling into a thread who are not in it yet, each
with why: "knows about this topic", "answers most mentions, in about 4 hours" (`GET /api/experts`,
`src/experts.js`). The inbox does not show its ranking: line 2 of a thread's header named the
top one ("Lena Berg knows about this topic"), with a ▾ list of up to eight, each with ✕ for "not
the right person", and that was taken out, because its picks were mostly wrong and made the
inbox look less capable than it is. The header shows only what a thread agent picked, for a
reason (`suggest_expert`, below): it asks `GET /api/experts?suggested=1`, which reads those
suggestions and ranks and records nothing. The ranking is left for the thread agents
(`list_experts`) and the API; `@` mentions rank people by what they know (`src/expertise.js`,
above) on their own.

It speaks only when someone is needed. Once Adobe has the thread in hand (three messages of
staff in it, `IN_HAND`: a first answer may only say who will look), its own people are the ones
to ask, and the most active in the channel
are mostly who is in it already: `GET /api/experts` then lists only an agent's suggestion, if
there is one. The exception is the person who was mentioned and has not posted since, who may be looking
for whom to hand it to. The list is still computed and recorded (`held`, below), for the training
to see whom the team pulled in anyway. A thread agent's `list_experts` always gets the full list.

Five signals add up, each scaled to its best person: the threads someone worked in this channel
and for this customer in the last 180 days (D1; the customer's counts half, as it mostly repeats
the channel's), the staff messages closest to the thread by meaning (`CONTENT`, as for the
mention suggestions) and by words (`SEARCH`, the title with BM25, for messages that have two
neighbouring words of it, plural or not, neither of them as common as "is": a search for any
word lets one word like "media" or "dev" say someone knows the topic). On 60 production
threads where a customer asked and staff answered, looking only at what was there before the
question, the first to answer was in the top 3 of 36 of them and in the top 5 of 38; the vectors
alone had 22 and 27, channel history alone 33 and 33. Labels' topics changed nothing and are not
used. Asking for neighbouring words, on 70 such threads, moved the first to answer from first
place on 13 of them to 18, from the top 3 of 25 to 28 and from the top 5 of 28 to 31; any two
words of the title got 12, 28 and 32, and no words at all 18, 27 and 30.

The fifth is **similar threads**: the channel threads of any channel closest to this one as a
whole (`CONTENT` thread vectors, `similarThreads` in `src/expertise.js`, those no less than 0.6
similar and within 0.08 of the closest), and each Adobe person who posted in them gets what their
three closest have over the weakest that counts. The meaning signal only sees what someone wrote:
whoever answered a customer's question with "is this still happening?" said nothing about the
topic, and only the thread as a whole says what it was about. On 65 production threads (August to
October, a customer asked without mentioning anyone from Adobe, Adobe answered; only what was there
before the question, the root message's vector as the thread's, and without the words, which
cannot be replayed), the first to answer was first, in the top 3 and in the top 5 of 17, 23 and 28
of them before, and 15, 27 and 30 with it; on the 48 of those where they had not worked the channel
before, 4, 8 and 11 before and 2, 11 and 13 with it. Someone whose similar threads count says so
("worked on 2 similar threads"), with how many, when they last posted in one and the topics of the
[topic map](#topic-maps) those are in (`similar`); the list says which topics the thread's closest
threads are in (`topics`, for the agents: `GET /api/experts` answers without them).

A thread agent can say what the thread is about (`list_experts` with `about`), when its title and
first message say it vaguely (a customer's name for a feature is rarely the product's): the
meaning and similar threads go by that sentence instead of the thread's vector,
embedded as a query (with bge's `Represent this sentence for searching relevant passages: ` in
front, `QUERY_PREFIX`: without it, a short sentence is closest to what every thread has in
common), and the words by it instead of the title. On the 65 threads with their titles as `about`
it ranked about as well (15, 23 and 30); on a vague one checked by hand, the colleague who had
answered the same question in another channel came first with it, and was not listed without it. `list_topics` gives an agent the topic map itself: the topics,
with what their customers need and their size, and for one of them the Adobe people who worked
its threads and could be pulled in (`topicExperts`, with the same exclusions as the list). Topic
names never name a customer, so they may say why someone fits to an agent of any team
(`src/topicindex.js` reads the newest map, at most every ten minutes per isolate).

The list leaves out the viewer, whoever posted or is mentioned in the thread (what is said
in the thread itself does not count either), anyone who has not posted for 90 days, and anyone
without an account on the thread's platform, who could not be mentioned. Someone with several
accounts there is listed once, by their account for the thread ("One account a person"), with
the signals of all of them.

How someone answers comes from the **mention model** (`src/mention-model.js`): of every
mention of the last year of someone not in the thread yet (a re-threaded group as one; only
their first mention in it, and none once they posted there), the odds that they post in the
thread within a week, and how long they take when they do. Both start from what the person's
posts said at the moment of the mention, counted over the 90 days before it: how long since
their last post anywhere, how many in the day, the week, the 90 days and the channel, whether
they are of the thread's team, how many were mentioned with them, how many Adobe people were in
the thread, and how busy that hour usually is for them. The odds are a logistic regression on
those, then what the channel and the person add, each pulled towards nothing while its mentions
are few. The time runs on the person's own clock (`src/response-model.js`: each UTC hour of the
day, weekdays and weekends apart, counts for as much as they usually post in it, pooled with
everyone's while they have few posts), so their hours stand for their timezone and a question
asked as they log off has not waited all night; its log is a regression on how recently they
posted, then what the channel and the person add, each counting for as much as its data can
carry, and left out when its groups do not differ beyond chance. Asked about now, it runs the
person's clock forward and says the minutes on the wall.

The cron fits it once the newest is a day old (`src/mentionmodels.js`, `mention_models`, the
newest three kept; about 90 ms and 250 KB of numbers by person and channel id), and the finder
reads the newest once an hour per isolate. Only a person's numbers are read for a list: their
posts as counts, the thread's Adobe people and its team. Before the first fit nothing is said.
It is said with at least three mentions of the person in the model: "answers nearly all",
"most", "about half of", "about a third of" or "few mentions", with the typical time unless
it is few. `npm run response:backtest` says whether it beats the person's own share of answered
mentions for the odds, and the response model, which the finder used before, for the time.
(Gradient-boosted trees, a longer window, the customer, who mentioned them, and weighting a
person's recent mentions more did no better.) "Not in this
channel" is only said with a complete list of the channel's members, as for `find_member`: most
channels have none, and then nothing is claimed. Such a person ranks lower, as their mention may not reach them; `GET
/api/experts` lists the members in the background when that is a week old, as the mention
suggestions do. The answer has names, numbers and the topic map's names only, never message text
or a thread's title: the signals read
channels of every team, which neither the viewer nor a thread agent may read. It is kept for ten
minutes per version of the thread, per isolate.

A thread agent can pull someone in too: `list_experts` reads the same list, and `suggest_expert`
suggests a colleague to the team, with its reason (`expert_suggestions`, migration 0045; user
state, like drafts), and puts them first in its own `list_experts`. Nobody is told or mentioned;
a person decides. It takes only staff with an account on the thread's platform, three per thread
at most, and a suggestion goes away once the person is in the thread, which frees its place for
another (docs/STATE-MACHINES.md, "Expert suggestion"). It tells the open inboxes (a room event `experts`), and the header shows
it as "Agent suggests …": clicking it mentions them in the reply box, as picking them after `@`
does, and ▾ lists each suggestion with its reason when there are several. Nothing is sent: the
reply stays the person's to write.

**What the finder learns from.** History says who answered threads, but not what the finder
showed when, nor what people made of it, and the signals cannot be worked out again for a past
moment. So each list `GET /api/experts` computes for someone is kept (`expert_events`, migration
0047, `src/expertevents.js`): every candidate it ranked, up to 20 and not only the eight it
answers with, by account and person, with the numbers that placed them (each signal scaled and as
found, the score, topic, channel membership, response times, an agent's suggestion) and the
finder's version (`FINDER` in `src/experts.js`), and `held` when it answered with none of it,
never what anyone wrote. The answer has its id (`list`), and the page said what happened to it
(`POST /api/experts/event`): `shown` once each time the thread was opened with it in the header,
`open` for its ▾ list, `pick` of someone (their place comes from the list, not the page),
`reject` for ✕, and `dismiss` when the ▾ list was closed, or left for another thread or page,
with nobody picked: the clearest "none of these". Since the header lost the finder the inbox
sends none of these and asks for no lists, so new ones come only from other callers of the API;
the rejects recorded before still leave those people out of that person's lists of the thread.
Whom the person mentioned afterwards, and
who answered, are in `mentions` and `messages` already, so they are joined in training, not
recorded twice. Nothing is recorded while viewing as someone else. `GET /api/experts/events`
(admin team) gives them out a page at a time; `npm run rank -- experts`, and the weekly run,
fetch them into `.rank/expert-events.jsonl`, and the cron deletes them after 90 days
(`EXPERT_EVENTS_DAYS`), all but the rejects, which the finder goes by (migration 0048 indexes
them).

Reactions are made the same way, from a small picker or by clicking a reaction a message already
has (which adds yours, or takes it off). On your own message a click on a reaction only takes yours
off: a +1 on what others agreed with would be you agreeing with yourself, by a slip; the quick
reactions still add one. Pointing at a reaction, or focusing it, names who left it, each as
Adobe's, a customer's or a bot, from their accounts in D1 on every platform (the thread view's
`who`); one the inbox has no account of yet is counted, not named. The Worker records a reaction in
D1 as soon as the platform accepts it, exactly as the platform's event will, so it shows at once;
the event then changes nothing. A removal only takes away a reaction made before it, and a later
add moves the reaction's time forward, so a remove-and-add comes out right in either order.

### Resolved

✅ or ✔️ on a thread's root message (`white_check_mark` / `heavy_check_mark` on Slack, `✅` /
`✔️` on Teams) by a staff member means **resolved**. `e`, or the Resolve button that appears
when the pointer rests on Send for a second, adds ✅ as the person; a ✅ put on a reply in the
inbox goes on the root as well (and comes off both). It lands on the root of the
entry's latest platform thread; undo takes the person's own ✅ off again (someone else's ✅ is
theirs to remove). It overrides Clef's `resolved_p`, and a thread resolved this way is not in
the "you", "waiting" or "silent" status piles.

A **customer message after the ✅ reopens** the thread: it is open until Clef has labeled the
thread with that message in it, and from then on Clef decides again (so "thanks, works now"
does not keep it open), until staff resolve it again, which moves the ✅ (off and on again) so
that it is newer than the customer's message. Staff and bot messages after the ✅ change
nothing. A ✅ without a time (from a backfilled Slack message) counts from the root message's
time.

The models see reactions too: each message is followed by who reacted with what (customer or
Adobe staff), and a reaction relabels the thread, so a customer's ✅ or 👍 on the answer can
make Clef call it resolved.

**The thread's agent resolves too**, with `resolve_thread` (the agent tool `resolve`, on by
default, see [Agent tools](#agent-tools)): a row in `agent_labels` (`question = 'resolved'`,
`src/agentlabels.js`), which `resolutionFacts` counts as a staff ✅ on the root from its `at`,
named "opspile agent", reopened by a customer's message the same way. It is in the inbox only:
nothing is put on the platform, so the channel never sees it. While only the agent resolved a
thread, the Resolve button says so and opens it again (`POST /api/resolve` with `undo` deletes the
agent's row, for anyone on the team, with no account on the platform needed); the agent takes
it back with `undo` too.

### New threads

The ✎ button next to the list's bell opens a composer in the pane, where a thread would show.
What it posts goes through `POST /api/post` as a reply does, as the person, with the same
text, mentions and files, but names a channel instead of a thread, so no thread exists yet.
The inbox has no channel filter: the channel is known when the customer and platform filters
leave one channel of the view on screen (`channelsInView`, over `GET /api/channels`). The other
filters pick threads, which can be in any channel. Otherwise the composer's header searches
every channel the person may post in, the view's first, and **Post** stays off until one is
picked; `POST /api/post` itself refuses a post that names neither a thread nor a channel.
Alert and ignored channels are not offered, nor is Discord, where the inbox cannot post as the
person. Nothing is written to D1: the thread comes back through ingestion like any message,
some ten seconds later (one in ten takes 20 seconds or more: the normalize queue's delivery), and
the page opens it once `/api/thread` has it, as soon as the team's room announces it. Until then
the pane shows the thread as it will look, from the moment Post is pressed: its title, channel
and message, with the bar a reply being sent has, and a reply box: what is sent from it shows at
once too, and goes out as soon as the platform has named the first message, into that thread on
the platform (`POST /api/post` with `channel` and `root`), in the order it was written. Nothing
waits for the inbox to have the thread. A post that fails takes the replies written meanwhile
back into the composer, after its text. The channels to pick from are asked for when the pointer
reaches ✎.

### Drafts

A reply can wait as a **draft**: **Save draft** appears above Send, next to Resolve, when the
pointer rests on Send for a second (or Send is pressed for a second on touch), and ⌘S / Ctrl+S
in the reply box does the same. An inbox entry carries **at most one draft**, and it is
shared: everyone in the teams that follow the channel (the one it is filed under, and those it is
shared with) sees it, and can change, send or discard it.
Admins, who can open any thread, see its draft but change only their own teams' drafts.

- Drafts live in D1 (`drafts`), keyed by the inbox entry (a re-threaded group's first thread).
  They are user state, like watermarks: rebuilding the index from pile 2 keeps them. A draft
  on a thread that is later folded into a group shows on the group, and moves to the group's
  key when it is saved again.
- A draft's `updated_at` is its version. A save names the version its text was written from,
  and a draft that changed meanwhile is not overwritten: the colleague's draft is shown, with
  an offer to overwrite it. A discard does the same. A save from a draft that is gone (discarded
  or sent) saves nothing either, and offers to save it as a new one.
- The draft waits on its own line under the reply box, never in it: who saved it (a colleague,
  you, or the thread agent), when, and how it starts, on one line, rendered as the message will
  be (its Markdown, mentions and emoji, as in the thread). **View draft** opens the line to all
  of it, and **Hide draft** closes it again, with a click or a tap alike; open, it stays open
  while you read the thread or talk to the agent in the sidebar. A mouse resting on the line for
  300 ms opens it too, until it leaves (or until Hide draft, once some of its text is selected,
  to copy); its button is then **Keep draft open**, which keeps it open as View draft does. The
  line grows upwards, so it stays under the pointer, instead of moving away from it and closing
  again, over and over.
  The reply box is yours, and a draft never replaces what you typed. **Edit** takes the draft
  into the box to edit; with text there already, **Add to reply** puts it after that text.
  View draft, Edit and **Discard** are icons (their names are their labels and tooltips), on
  the line's last row with its sources; the sends are labelled, past a hairline. They are at
  the bottom, which opening the line does not move, so the pointer does not have to follow
  them; a narrow line gives the sources a row of their own above them.
- The line sends the draft as it is: **Send as me**, or **Send as bot** (as the opspile app,
  `POST /api/post/app`) where the thread says the viewer may (`can_post_as_bot`: the channel's
  **Post messages** switch is on and its platform's bot is set up). On Discord, and before the
  Slack or Teams account is connected, Send as bot is the only way to send it from the inbox.
- Once someone has sent three of the thread agent's drafts in a channel (`OFFER_AFTER`,
  `src/postoffer.js`; as they were or edited, as themselves or as the bot), the inbox asks them
  whether the agent may post its replies there itself: `POST /api/post` answers with
  `postingOffer` (`{ channel, team, sent }`), and the note offers **Let it post** and **Keep
  drafts**. Only those who may switch **Post messages** for the channel are asked (the admin team,
  the managers of the channel's team), only where it is off by the team's switch and nobody
  switched the channel, and the platform's bot is set up. Let it post switches the channel on
  (`PUT /api/kb/tools`); Keep drafts adds the channel to their `postingDeclined` setting, and
  they are not asked there again.
- With a part of the draft's text selected, Edit and the sends take that part
  (**Edit selection**, **Add selection to reply**, **Send selection as me** and **as bot**): its
  Markdown, found by aligning the text selected with the draft's source (src/mdpick.js), so its
  links, code and mentions come along; formatting the selection starts or ends inside of (bold,
  code, a link) is closed around the part, never left half open. Sending a part uses the draft up, as sending all of it
  does: the rest goes. A part taken into the box is the draft cut down to it, so sending it from
  the box does the same. Double-clicking the draft's text edits all of it, as Edit (or Add to reply) does.
- Sending a reply written from the draft uses it up (unless it changed since), from the line or
  from the box. Saves and discards are fanned out over the rooms of every team that follows the
  channel, so every open inbox follows at once; a reply box that took the draft in and still
  holds it unchanged follows the draft, one with your own changes keeps them (and the line says
  the draft changed since). What you type and do not save stays with its thread in the tab.
- **On a phone** (a screen up to 699 px wide) the draft's line and the command cards (see
  "Agent tools") would leave the thread a few lines of the screen, so they are in a **drawer**
  (`renderLines`, `ui/inbox.js`). Under the reply box only its tab shows: one line that says
  what waits there ("1 command to decide", "Draft by …"), outlined as a command's card while
  one waits for a decision. A tap opens the lines as a sheet from the screen's bottom edge,
  over the thread, the rest dimmed. ✕, a tap beside the sheet and Escape close it; so do Edit
  and the sends, which happen in the thread, and opening another thread. Run, Deny, View draft
  and Discard leave it open, and Undo of a discard shows over it. It is the same markup on
  every screen: on a wider one the stylesheet shows no tab and makes the drawer no box
  (`display: contents`), so the lines are the reply box's own.
- In the inbox, an entry's status mark is a stack of Spectrum workflow icons (`statusMark`,
  `ui/inbox.js`): in front its kind, in the status's color, and behind it what applies of its
  urgency (critical or high), a draft, resolved and "our move", which peek out and spread out
  under the pointer. While the team has not read the thread, the kind is smaller, inside an
  outline of its own shape (scripts/wf-rings.mjs); the outline means only that, so "our move"
  has its own icon in the stack. An entry with a draft has the draft in its stack, its tooltip
  saying whose and when; the personal inbox shows none. The **Draft** card filters by drafts
  saved last by you, by a colleague, or none. A draft does not change the status pile.
- A draft can carry **sources** (`drafts.sources`, src/sources.js): what an agent says it rests
  on, as `{ url, title?, quote? }`, at most 10, http(s) only. They are for the person reviewing
  the draft: they stay in the inbox and the tools, and no reply ever carries them. Whoever may
  see a draft sees its sources; sign-in (Cloudflare Access) keeps that to staff. The tools
  (`update_draft`, `post_draft`) replace a draft's sources with each save, so they describe its
  text; a person's edit in the inbox keeps them, and Undo of a discard brings them back.
- The sources sit on a row of the draft's line. Resting the pointer on one (or moving the
  keyboard focus to it) shows it beside the draft's line, with the agent's quote above it; the
  reply box keeps what it held (the line's View draft shows all of the draft); clicking it
  opens it in a new tab. `GET /api/draft/source` tells the inbox how: a browser cannot tell why
  a frame stayed empty, so the Worker fetches the page, without the viewer's credentials, and
  reads its `X-Frame-Options` and `frame-ancestors`. A page that may be framed shows in a
  sandboxed, credentialless frame (no top navigation, no forms, no referrer). Markdown and text
  are rendered, and so is what a page that refuses frames says in its HTML (`pageMarkdown`,
  which sees what the server sent, not what scripts build). Anything else, such as a page behind
  a sign-in, is a reason and a link. The route fetches only the sources of the thread's current
  draft, follows at most 4 redirects, each checked (public names, never an address or the
  inbox's own host), and reads at most 512 KB.
- A source that links to a Slack or Teams message is never fetched (the platform's page needs a
  sign-in a frame does not have). It is the message as opspile has it (`view: 'message'`,
  src/messagelinks.js), for a viewer who may see its channel, and the inbox shows it as the card
  a link to that message in a thread shows (src/ui-markdown.js), in a popover only as tall as
  the card. Its time shows the message in the inbox: where it is in the open thread, else its
  thread, opened at it. A message opspile does not have, or the viewer may not see, is a reason.

### A message's menu and its links

The quick reactions end in ⋮, which every message that has come in has, also where one may not
react (viewing as someone, Discord): its menu (`openMessageMenu` in `ui/inbox.js`), as in Slack,
a `role="menu"` under the ⋮ in the look of the other floating menus (`.linkpick`). ↑/↓, Home and
End move in it, Esc and Tab close it, back to the ⋮. It copies the message's links:

- **Copy Slack URL** (Teams, Discord, after the platform): the message's own `permalink`, where
  it has one.
- **Copy Opspile URL**: the inbox at the message,
  `/inbox/@<view>/<platform>/<customer>/<thread>#m=<message id>` (`messageHref`,
  src/address.js): the view on screen (`/inbox/@me` from Personal), and nothing else of it, no
  filters, search or "view as". The thread is the message's own, not its group's: the Worker reads the
  asked thread's messages also in a group too large to read them all (`MAX_READ_MEMBERS`), and
  the inbox opens the group from it.

The item says "Copied ✓" for a moment (and a status says so to a screen reader), then the menu
closes. An address with `#m=` opens its thread at the message, also as it loads (the thread is drawn
twice then, as it opens and as the workspace's emoji arrive: both are placed at it), and marks it
(`.linked`: a ring that fades out over 3 s; with less motion it stays as long, then goes), and
keeps it in view while what is above it settles (its images); a message the thread no longer has
is said so.

**Where the thread is read** is the address's too, kept as you read (`threadPlace`, `notePlace` in
ui/inbox.js; README, "Addresses"): once the scrolling stops, the fragment says which message is at
the top of the view (`#at=`, none at the thread's end) and which is in focus (`#m=`: a link's, or
the one ↑ and ↓ moved to, as long as it is in view), in place of the history entry's address. So an
address copied from the browser shows whoever opens it where to look, the message in focus marked,
and Back and Forward, a reload and the header's Inbox find a thread where it was left. A thread
opened at `#at=` is scrolled to put that message at the top, and held there while what is above it
settles, as a link's message is. Opened any other way, a thread opens at the first message after
where you had read, else at its end, and the address says where (nothing, at its end). Leaving the
thread writes where it was left into its entry first; docs/STATE-MACHINES.md, "Where the thread is
read", has the rules, and docs/models/ThreadPlace.tla checks them. The
installed app captures the inbox's links (`handle_links`, `launch_handler` focus-existing in
`src/pwa.js`): the window that is open takes the address (`Launch` in `ui/app.js`) and opens the
thread there, at the message, as a notification's click does; the other pages load it.

### Link previews

A link to a thread of the inbox, shared in Slack or Teams, shows a card of its key facts: a 1200 by
630 PNG (`src/card.js`), which Browser Run draws from a page of its own (`cardDocument`, styled by
`ui/spectrum-card.css`; `npm run ui:dev` shows it at
`/__dev/card?case=<name>[&level=brief|reduced]`) and `GET /card/<token>.png` serves without a
sign-in. The token names the thread, the card's level and when it was made, signed with a key
derived from `TOKEN_KEY`; the card says what the thread is now, to whoever has its address, so a
full card's token shows it for 30 days (`FULL_MAX_AGE_MS`) and then answers 404, the other two's for
as long as the thread is there. Slack keeps its own copy of an unfurl's picture. The data center
keeps each picture by the hash of its page, so a card is drawn once for as long as nothing on it
changes (some 150 ms of browser time, `browser_run` in COGS).

A card has three levels, each with its own token, so no level's token ever opens another's card:

- **full**: the customer with its icon, the platform, the channel, the team, the title, its state
  (`stateOf`: who it waits on as `waitingOn` says, else *Open*, or *Resolved*: a thread where Adobe
  wrote last, or only Adobe's people are, is nobody's turn but not done), its kind and urgency, up
  to two technologies, the faces of the latest five who wrote in it (their pictures, else their
  initials; Adobe's ringed in the accent, `+N` for the rest), how many messages, and who wrote last,
  when. Messages, participants and the last message are every one the inbox shows, its agent's and
  bots' too, but no platform notice (`author_kind` `system`, as `threads.messages` counts); a bot
  nobody marked as Adobe's wrote last as *a bot*, not as the customer;
- **brief**: what the link's address says already (the customer with its icon, the platform, the
  team) and what is nobody's words, name or face: its state as its headline (`headlineOf`: *Waiting
  on Adobe*, *Open request*, *Resolved incident*), its kind and urgency, how many messages and
  people, whether Adobe or the customer wrote last, when. No title, channel, name, picture of anyone
  or technology (`briefOf`);
- **reduced**: the customer's name and icon, the platform, how many messages and when the last one
  was, under a neutral headline (*Acme Corp thread on Teams*, *Thread on Teams*). It is public (see
  "Unfurlers known by their user agent" below), so it says nothing of what opspile or Adobe makes of
  the thread: not the team, kind, urgency or state (the card's edge has no color of one), nor who
  wrote last. `reducedFacts` reads no more than it says, and of the thread asked for alone, not of
  the group it was re-threaded into, which is opspile's word too.

The customer's icon is the inbox's: its `orgs.icon`, else the favicon of its usual mail domain, its
confirmed partners' left out (`orgMailDomains`), as most customers have no `orgs.icon`.

The pictures are fetched by the Worker (`cardImages`: the customer's icon as `GET /api/favicon` has
it, the faces' from their addresses, raster images of at most 256 KB, never an SVG) and put in the
page as `data:` addresses, so Browser Run's page asks nobody for anything and a picture that is gone
(a Gravatar of nobody answers 404) is left out, not drawn broken. A picture is kept by its page with
the pictures' addresses, not their bytes: a new picture at the same address shows once the thread
changes.

Neither platform's own link expander can read the inbox: Access sends them to its sign-in page.

**Slack** (`src/unfurl.js`). The opspile app has `PUBLIC_ORIGIN`'s host as its App unfurl domain.
For a sent message with a link to a thread, Slack sends it `link_shared` (to every app's own
`/slack/events/<name>`). The app answers with `chat.unfurl`, after the event is acknowledged
(`waitUntil`; nothing is stored and nothing is retried). It unfurls only a link that the person who
shared it may see (`maySee`, a person of D1 by their account or its mail address, never a guest or
bot), and draws the card before it posts, so that Slack finds it at once. What the conversation gets
depends on who is in it (`audienceOf`):

| conversation | card |
| --- | --- |
| a channel shared with no other org (`slackShared`), or a direct message, whose every member (`conversations.members`, every page) is Adobe's, besides apps and deactivated accounts: staff and no guest by D1's word (`identities`), else Slack's (`users.info`, a full member with a mail address of `STAFF_DOMAINS`) | full |
| one Slack does not describe to the app (`channel_not_found`, `not_in_channel`, `missing_scope`), nor the person who shared the link: a direct message between people, a private channel it is not in; one of more than 300 members (`MAX_MEMBERS`), or with more than 40 members D1 does not know (`MAX_LOOKUPS`); one of apps only | brief |
| Slack Connect, a channel where someone outside Adobe wrote, or one with a member outside Adobe, a guest who never wrote too | none |
| the composer (which an Enterprise Grid org never sends), or Slack did not answer | none |

A direct message between people, or a private channel the app is not in, the app may not read. There
it asks with the account of the person who shared the link, who is in it, where they connected one
that may (`sharerSlack`: a Slack user token with `im:read` and `mpim:read`), and only who is in it:
`conversations.info` and `conversations.members`. A direct message between Adobe's people then gets
the full card; one with someone else, none. Whatever error their account answers with (revoked,
expired, busy) says nothing about who is in it: the brief card, as without one.

The unfurl is the card and one line under it: *Open in opspile*, what the thread waits on, how many
messages, and the last message's time in the reader's own time zone (`<!date^…>`). Without a card
(Browser Run did not draw one), it is the title as the link and where the thread is, in text. An
unfurl does not change after it is posted, and Slack keeps its copy of the picture.

**Teams** (`teamsPreview`). Microsoft's link preview service (`SkypeUriPreview`) calls from Teams'
addresses (`TEAMS_PREVIEW_RANGES`: `52.112.0.0/14`, `52.122.0.0/15`) and says neither who shared the
link nor where. The Access application has a Bypass policy for exactly those ranges (README, "Inbox
and Access"). For a GET of a page of the inbox from there without an Access sign-in, the Worker
answers Open Graph tags instead of the page: the brief card, its kind, urgency, messages and time as
the description; for any other page, only the inbox's name. A person signed in from there gets the
page. `/api` refuses every request without a verified sign-in, so the bypass opens nothing else.

**Unfurlers known by their user agent** (`unfurlerPreview`). bb and DoubbleVision unfurl links with
a plugin on their servers, which calls from changing addresses and says who it is in its user agent
alone (`UNFURLER_AGENT`). Access cannot look at that, so a redirect rule of the zone, which runs
before it, sends their GET and HEAD of `/inbox/…` to `/preview/inbox/…`, outside the Access
application (README, "Inbox and Access", has the rule and how to check it). A URL Rewrite rule does
not work there: Access decides on the address from before the rewrite. Anybody can send that user
agent, and a thread's address is its platform's ids (`readInbox` ignores the customer in it), which
everyone in its channel has, customers too. So whoever asks there, signed in or not and from Teams'
addresses too, gets the reduced card at most, and there is nothing to find out by trying: a thread
that is not there, one with no message left and any other page answer the same page, the inbox's
name, with the same status and headers. The page's `og:url` is the inbox's own address of what was
asked for (`/inbox/…`), for a client that links its card to the page's address: `/preview/…` is a
404 in a browser. It comes from the request alone, so only the address asked with differs between
those pages. The Worker answers 404 without the user agent, against noise, not as protection.
`PREVIEW_LIMIT` (optional) limits the requests per address, before anything is looked up; when it is
missing or fails, the path answers without a limit.

A link to a request (`request:<kind>:<id>`, "Requests as threads") gets a page of its own there,
which says only what the address does: a fixed phrase for its kind (`REQUEST_TITLES`, such as
*Request: whose bot is this?*) and to sign in to read it, without a picture. Nothing is looked up,
in D1 or elsewhere. Many request ids are row numbers, which anyone can count through, so facts, or a
page that differs where the request exists, would tell strangers which customers have requests.
Every id of a kind answers the same page, but for the address in `og:url`, and an unknown kind
answers the inbox's name. Teams still gets the inbox's name for every request, and Slack no unfurl.

### Steering reactions

Resting the pointer on a message's bubble for 300 ms shows the quick reactions ✅ 👀 🙏 👍 😀 🚀 🛟,
beside the message's header (above it where the pane is narrow), never over it: the name there
shows the profile card, and the time the whole date. Three of them steer the inbox, on any
message of the thread:

- **👀 seen**: the person who put it is on it. For them it counts like having posted (higher);
  for the rest of the team, a colleague's 👀 since the customer last wrote puts the thread in
  "team on it" and halves its score in the team view, unless it mentions them.
- **🙏 thanks**: after the last message, nothing is pending (`waiting_on` is nobody).
- **🛟 help**: a colleague asks the team to look: the thread is in "you" for everyone else
  and its score in the team view doubles, until it is resolved.

## Thread agents

One agent per inbox entry (a thread, or a re-threaded group under its first thread's key),
in the channels where agents are on: the admin team and team managers switch them per channel
on the team's or the customer's page (**Thread agents**), and their team's default and `AGENT_CHANNELS` turn on the rest. Each is a Durable Object
(`ThreadAgent`) running [Pi](https://developers.cloudflare.com/agents/harnesses/pi/) through
the Agents SDK's `PiHarness`: the transcript, tool calls and retries live in the object's
SQLite, so a run survives evictions and deploys, and a model request that fails is retried. So is
a read of D1 that D1 turned away as overloaded (a few seconds at a time), once, 0.5–1.5 s later, as
for `/api/*` and `/mcp`, so that a tool does not fail on it; a write is not asked again (a request
to `/api/*`, `/mcp` or the OAuth endpoints that fails on it all the same is a 503 with
`Retry-After`, and a tool of `/mcp` that does says so in its result, as it may have written), and
the agent's queries go to D1 one by one, as they are asked (src/agent/agentenv.js,
src/d1batch.js).
Prompt caching asks for the one-hour TTL (`cacheRetention: 'long'`). Turns are often minutes
apart, past pi's five-minute default, and Bedrock bills a later hit inside the hour as a read.
But every write costs 2× the input price for an hour against 1.25× for five minutes, so whether
that pays depends on how far apart turns are. **Experiments** (`src/experiments.js`) settle it:
for a fixed window, each thread is in one arm by a hash of its key (salted with the experiment,
the same arm all along; knowledge-base agents take no part), or of its customer's slug or its
channel's id in an experiment by customer or by channel, and the provider asks for the arm's
retention at every request (`armApi`, `src/agent/model.js`), so an agent that is
running at the window's edges switches on its next request. The cache experiment put half the
threads on `short` from 2026-11-07 to 2026-11-14 (UTC), and it was a tie. The model experiment
was pinned instead, so that no thread changed model: an agent that first started between 2026-11-17
and 2026-12-01 was pinned to its thread's arm, half on Sonnet 5.5, and stayed there until the pins
were released (`released`, below). Outside the window every thread is on `long`. What an agent in
an arm uses is counted for COGS with the arm in the detail (below). Sonnet won (cost per accepted
draft −55%, the acceptance the same), and AGENT_MODEL became Sonnet on 2026-12-01. The agents'
models are a lineup since ("The models' lineup", below).

**Opus again.** AGENT_MODEL went back to Opus 5.5 with the deploy after 2026-12-07, and the model
experiment was released on 2026-12-08 (`released` in `src/experiments.js`): since then no arm
changes a thread's model or tags its use, and every agent, the Sonnet threads included, runs Opus.
The experiment's measure was too narrow: its cost per accepted draft was one team's, as the others
send almost none of the agents' drafts (3 of 217 in three other teams), and about 80% of those
drafts are withdrawn by the agent itself. What the agents do there is learn and tell, and at that
Sonnet does much less with the same prompt (the traces in the memory, 2026-11-16 to 12-07): it
reads the knowledge bases in 25–27% of its assigned turns against 64–80% for Opus (12–13% against
53–55% of the turns on new messages), writes them in 2–13% against 33–53%, and calls code mode in
5% of its tool calls against 41%, so the MCP servers, which only code mode reaches, were as good as
off for it. A week's knowledge-base writes per turn fell from 0.97 to 0.14 as Sonnet took over.
Opus costs twice as much per token, and the experiment found it 2.2 times as much per accepted
draft; the experiments running beside the switch compare their arms at one model, from it on.

**The models' lineup.** The admin team sets the agents' models on the **Models** page (COGS →
Models, `src/lineups.js`), at once and without a deploy: the **base** model, and the models new
threads are **split** between, equally, the base among them (`model_lineups`, a version a change).
The base runs every thread that is pinned to no other model, the threads from before, the knowledge
bases and the topics' namer. A thread that starts while there is a split is pinned to one of the
models by a hash of its name (`src/agent/arms.js`, `agent_arms`), and stays on it as long as a
lineup has it, through a change of the base too; the threads of a model taken out go on with the
base. Every agent reads the lineup as it opens and before it is told anything (`syncLineup`), so a
change reaches it with its next turn. A save asks each model it adds once, as an agent would but
with nothing of a customer's (`testModel`), and refuses one this account cannot use: the catalog
lists profiles, not access (Claude Opus 5.6, for one, needs the account's data retention mode to be
`aws_review`). The base is a Claude: the topics' namer asks it over the Messages API (`askNamer`,
`src/topicmap.js`), which a GPT does not speak. A lineup is checked for races by
[ModelLineups.tla](models/ModelLineups.tla).

AGENT_MODEL is the base until a lineup is saved. After that it says the geography (`us.`,
`global.`), which model a new session names, and so what a request falls back to: keep it a model
that is known to work, and change it now and then to one that stays available.

**Comparing models over time.** The time between two changes is a **phase**. A phase is judged by
the threads that started in it, for what they did while it lasted: their use is tagged
`#models-<version>=<arm>`, their drafts are found by their pins. So a change of the base, or of the
split, half way through a comparison ends one phase and starts the next, for every model at once,
and mixes nothing. What a reply costs changes with the threads, the prompts and the tools of the
time, so the page never sets one phase's figure against another's (`src/modelhistory.js`). In each
phase the log of a metric is the phase's level plus the model's effect; the levels drop out, and the
effects are fitted to all the phases at once by weighted least squares (`network`, a network
meta-analysis with fixed effects). Models that ran side by side are compared by that, over every
phase they did; models that never met, through those both ran beside, with the wider interval
that costs; models nothing links are not compared. Where the phases disagree by more than their
counts allow, the intervals widen by as much. So a new base is comparable with everything before it
only if the old one stays in the split for a while. The first experiment (Opus or Sonnet 5.5) and
the comparisons scheduled before there were lineups (`modelTest` plans, `src/modelruns.js`; the
first lineup ended them) are phases too.

The page compares cost per reply, acceptance, tool errors and knowledge commits per thread: the
last because the first experiment measured only the drafts and missed how much less Sonnet learned.
An arm of which more than a tenth ran on the fallback is left out. The intervals come from counts
(replies, drafts, calls, commits), as elsewhere, and the page can be looked at any day: a difference
found early may be chance. COGS counts Claude at its base list price and a GPT at its US one, 10%
above base, so a GPT looks that much dearer than it is. A new base is an event on the
experiments' timeline: it changes every arm of the other experiments at once, not their comparison.

Claude models use Messages; GPT models use Responses (`/openai/v1/responses`, `store: false`) on
the same Bedrock runtime, region, gateway and credentials. Both see the pictures tools return, each
API with limits of its own (see "Pictures in the history"). A profile must match
AGENT_MODEL's geography. For an unlisted one the admin supplies four flat token prices; GPT-6.3
Astra (both price tiers) and Claude 5.6, newer than the pinned pi-ai, are described in
`src/agent/model.js`. COGS uses the ledger's total cost where it has no token prices of its own.

**A thread that changes model.** Every request asks the lineup's model for its thread, whatever
model its session was started with: the session still names its first model, which pi resolves
before each request, and the provider sends the request to the other one instead (`armApi`), as
itself (its prices and limits). pi-ai drops the other model's thinking from the history (Anthropic's
API would drop it too: a model cannot read another's signed thinking), keeps its text and tool
calls, and asks for adaptive thinking, which needs no thinking block before a tool call, so a switch
half way through a tool round works; the first request after it writes the whole prompt to the cache
again, as one after an idle hour does. Where the model cannot be used (a 403, a 404, a 400 about the
model), the request goes to the session's model for ten minutes, logged (`experiment: 'model
unusable'`), and the thread's status and its tools' use name that model meanwhile (`threadModel`).
So that the sessions' models resolve, the provider offers every Claude model it knows at
AGENT_MODEL's inference profile (`offeredModels`, `src/agent/model.js`); a session naming a model it
does not offer fails every request (no model), so a change of inference profile (`us.` to `global.`)
leaves the older sessions without theirs.

**Pictures in the history.** A picture a tool returned is sent again with every later request, and
an API refuses the whole request for one it does not take. So each API's requests go without those
(`fittingApi`, `src/agent/model.js`; the limits in `src/agent/images.js`), a note in the place of
each. Claude takes 8000 pixels a side, 2000 in a request with more than 20 pictures. GPT on Bedrock
scales large ones down, to about 12,000 tokens each, but refuses one of more than some 178
megapixels, and a request of 64 MB (53 went through), so past 32 MB of pictures the oldest are left
out. A file that cannot be read or was cut short is left out too. What an API still refuses for its
pictures (one damaged inside) is asked once more without any, logged (`images: 'refused'`). The
session keeps them all: a request is fitted to the model it goes to, so a thread can change model,
or fall back, either way. A GPT profile that is not in the catalog counts as reading text only.

**Compaction.** pi compacts a transcript on its own only near the model's context window, which
pi-ai gives Opus and Sonnet 5.5 as 1M tokens: a long thread keeps its whole history, and every turn
after an idle hour writes all of it to the prompt cache again. The **compaction experiment** (from
2026-11-18 15:00 to 2026-12-02 15:00 UTC, not pinned, so the threads that started before it take
part) has half the threads compact once they have been idle for 65 minutes, just past the one-hour
cache (`src/agent/idlecompact.js`): every turn that ends arms a schedule, 65 minutes after the
thread's newest model message, and when it fires with no message since, nothing of the thread's
pending and a context of at least 100k tokens (the latest request's), pi-durable's
manual compaction summarizes the older entries and keeps the latest ~20k tokens as they are, with
instructions for a support thread (what was asked, promised and posted, the draft, the knowledge
written, the people, ids and URLs exactly). The agent reads the messages again with `read_thread`
when it needs them. The summary's tokens are metered with the arm, and the arms are judged by the
cost per accepted draft. The trace shows the transcript from the summary on (`agent_compaction`);
the entries before it stay in the object's SQLite. A turn whose input the summary took in is not a
reset: the turn kept for the thread stays. It came out −41% per accepted draft (95% −70% to
+23%), −49% on Opus threads and −5% on Sonnet ones, with 36% fewer prompt tokens and the same
acceptance, so since it ended every thread agent compacts when idle (`compacting`); knowledge-base
agents never do. The mechanics are `compactOnIdle` of
[@ai-ecoverse/pi-durable-extras](https://github.com/ai-ecoverse/pi-durable-extras), shared with
slicc-agent, which the agent's schedule drives (its `arm` and `fire`): it measures the quiet from the
newest model message, and claims a quiet stretch in pi's commit before it compacts. Which agents,
when, how large and what the summary keeps stay opspile's.

**Playbooks.** The agents' prompt lists only each knowledge base's top-level `index.md`, so a
playbook (`playbooks/`, "Layout") is found only by an agent that opens the directory's index. The
**playbooks experiment** (from 2026-12-03 to 2026-12-17 UTC, by thread, not pinned) has half the
threads told theirs (`src/agent/playbooks.js`): with every delivery of new messages, Clef is asked,
one yes/no question per playbook (its title and description, from `kb_concepts`), which playbooks
of the knowledge bases the agent writes (kb-team, kb-org or kb-person, a shared team's; the team's
first, at most 48 of those not told yet) the thread calls for, reading the whole thread without
the messages withheld as possible injections (the earlier ones' verdicts are those kept when they
were delivered; a message from outside Adobe without one is left out too). Those at 0.7 or above, at most three, likeliest first, follow the messages in
the same input, whole (or the first 8 KB the index keeps, with where to read the rest). Each is
told once per version: the agent keeps the hash it was told (`playbooks:told`), written once the
delivery is submitted, and a playbook that changed since is asked about again. They go into the
conversation, not the system prompt (as the Agents SDK's `skills` catalog would), so that the
prompt cache's prefix stays. A Clef call that fails tells none and fails nothing. The arms are
judged by the Bedrock cost per reply: per draft a person sent, as it was or edited, or post of the
agent's own, so an arm that drafts or answers better for its tokens wins; Clef's calls are Workers
AI's, not in it. The log has each delivery's ask (`playbooks: 'asked'`: how many asked about, and
the paths told with Clef's probability).

**A short prompt.** The system prompt is about 80,000 characters (about 20,000 tokens) in some
thirty sections, most of it about tools a turn does not use. The **prompt experiment** (`PROMPT`
in src/experiments.js, from 2026-12-09 to 2026-12-23 UTC, by thread, not pinned, crossed with the
others by thread) gives half the threads one of at most 1,000 tokens (counted high, a token per
3.5 characters; test/shortprompt.test.js with every switch on, MCP servers, 30 other teams and a
vendor's or an individual channel), the tools' schemas and the admin team's instructions
(`instructions-from-staff`) aside, which are the same in both arms (src/agent/shortprompt.js). Every
extension renders its sections as before; in the arm, the extension `opspile-short-prompt` wraps
them (pi's `wrapSection`): the preamble becomes `CORE` (the role, never contacting the customer,
what is data and what is trusted, the draft and the note, what may cross between customers, the
knowledge bases as a habit, searching them first with `search_knowledge` and filing what was learned
before the turn ends, and how they are written: read first, the layout, the frontmatter; no
wrap-up promised, which an arm of another experiment takes away), the same for every
thread and first, so that it is the cache's shared prefix; the assignment stays; the repositories,
an individual channel's guide, posting and the MCP servers shrink to a line; every other section
says nothing. What it would have said is `guide`'s, a tool of the arm: by topic (a section's key,
or a part of the preamble: `looking-up`, `drafts`, `learning`, `kb-format`, `people`, …) or by a
tool's name, it renders the section as the full prompt has it now, from the same code, so the arms
cannot drift apart;
`guide()` lists the topics of the thread. The description of every tool whose guidance was cut
ends "Read guide("<tool>") before you first use it." A section added later has to be put in
`KEPT`, `SHORTENED` or `GUIDED` (the test finds every `section('…'` of src/agent/). The arm is
installed when Pi opens, and again before the agent is told anything once it changed
(`syncPrompt`), so an agent changes prompt at its next input after the window opens or closes;
its next request writes the shorter prompt to the cache. Judged by the cost per reply; beside it,
the dashboard has each arm's share of failed tool calls ("COGS"), where a prompt that says less
should show its mistakes. Two changes to both arms came in its window, deployed on 2026-12-09:
the admin team's instructions carry in full only the team's and the customer's, the other teams'
a line each, at most 6,000 characters ("Agent instructions"), which takes about 1,300 characters
off the average thread's section (4,900 to 3,600) and up to 11,000 off one that several teams
follow (the longest is about 5,000 now, from 15,600); and the bash tool's description says that
the shell has no python, node or npm and what to use instead, which the short arm had not said
(its agents learn the computer from `guide`), after one of them ran `python3`. Both arms changed
at once, so they stay comparable, though not by the same share: the short arm's prompt lost about
a sixth (about 8,400 characters with the section, on average, to 7,100), the full arm's under 2%,
so the gap between them, and what the short arm saves, is a little larger from that day on. A
figure of the arms is to be read as from before the change or after it, not across it. The other
experiments' arms (the wrap-up's, the quiet channels') changed alike: a turn costs a little less
in each of them from that day.

**The wrap-up.** A day after the latest message an agent is woken once more (`IDLE_PROMPT`,
`src/agent/delivery.js`): to file what was learned, draw the stack again, resolve a settled thread
and follow up on what was promised. In the agents' traces of November 2026, these were about a
fifth of their turns and nearly a third of their model's cost, and about half of them called no
tool; but more than half of the agents' resolve_thread calls came in them. The **wrap-up
experiment** (from 2026-12-09 to 2026-12-23 UTC, by thread, not pinned, its arms crossing the other
experiments') has half the threads get none
(`WRAPUP` in src/experiments.js): the arm is read when the wrap-up's schedule fires (`wrapsUp`), so
every delivery arms it as before, a thread of the `none` arm skips it while the window is open
(`wrapup: 'skipped'` in the log), and the first one due after the window is told again. Their
prompt promises no wrap-up (the wake-ups' and resolve_thread's guides say so only in the other
arm), so that they set a wake-up of their own where they need one: `wakeup_after` and
`wakeup_after_idle` work in both arms. The cost per reply favours `none` by construction: a
wrap-up costs a turn and seldom drafts, so leaving it out cuts the cost and hardly the replies. The
arms are judged by it together with what the wrap-up does, which the dashboard sets beside it per
thread ("COGS", below): the knowledge filed, the threads resolved and labeled, the follow-ups
(questions to colleagues, words in the sidebar, wake-ups, membership requests), and, counted
every hour while the window is open (`states`, `src/experimentstates.js`), how many of each arm's
threads are left open and waiting on the team; the window's last count is how it ended.

**Quiet channels.** Many turns go to channels nobody at Adobe works from the inbox, whose drafts
nobody sends. The **quiet experiment** (from 2026-12-09 to 2026-12-23 UTC, by channel: every thread
of a channel in one arm, by a hash of its id) has half the channels' agents rest while the channel
is quiet: while nobody who uses the inbox has posted there for seven days (`src/quiet.js`).
Someone who uses the inbox is a person with a read the inbox kept, a thread they opened there
(`watermarks.via = 'open'`, src/room.js); being on an ops team is not enough, as many members never
open it. Their post is a message of theirs in the channel, or one they posted there from the inbox
as the opspile app (`app_posts`): a draft sent either way counts. `inbox_posts` keeps each channel's
latest such post, written by the normalizer as the message comes, before it pokes its agent, and by
the app's post (migration 0133 wrote those of the last 30 days), so quiet is that time and the
clock, and costs one indexed read where an agent asks. A resting agent takes no turn of its own: not
its assignment, new messages, the wrap-up, a wake-up it set, a watch's change or a link note; a
sidebar message is answered, and what a person does in the inbox (a command run, a draft discarded,
a seed) reaches it as before. Its messages stay unseen, its mark where it was, and it keeps a row in
`quiet_skips`; the next post of someone who uses the inbox in the channel wakes the channel and pokes
those agents (at most 100 a post), which read the thread as it is, the whole thread for one never
told any of it. A wrap-up, wake-up, watch or link note let pass is dropped.
[STATE-MACHINES.md](STATE-MACHINES.md), "Quiet channel", and
[QuietChannel.tla](models/QuietChannel.tla) have how the post and the agent's check meet.
Judged by the cost per reply, with what the arms' agents did and how their threads stood (as the
wrap-up experiment, `states`), beside it; both arms count their turns by day, customer, team and kind, whether
the channel was quiet and the turn taken or let pass, and what the model cost after the turns taken
(`quiet_turns`, pi's catalog prices), so the dashboard shows the turns each arm let pass and what the
baseline's turns in quiet channels cost, which is about what the other arm saves. From the traces
of the two weeks before it (2026-11-23 to 12-07), a third of the thread agents' turns (43% of the
wrap-ups, 48% of the assignments, 26% of the new messages) and 29% of their model cost were in
channels quiet this way at the time. A reply sent from the inbox wakes its channel, so what the
experiment asks is whether those turns make the replies after it wakes better or sooner.

**How the quiet experiment is judged.** Its arms are by channel, and a few channels carry most of
the agents' cost, so the split by hash leaves arms that differ before the experiment does anything:
at its start the `quiet` arm had more of the channels quiet then, and twice the baseline's cost in
them in the two weeks before; one customer had much of the first day's turns let pass. A plain
arm-against-arm cost per reply would mostly say where those channels fell. (The hash is not at
fault: over many salts the split of the same channels is as even as chance gives, and of random
ids exactly half; this salt's draw is a few standard deviations off, which happens.) So it is
judged by each arm against its own channels' past, as every experiment with `past` is ("How an
experiment is set against its past", under COGS), and that comparison is split three ways for it:
over all of the arms' channels, while the channel was quiet (where the arms differ), and while it
was awake (where they work alike, and the `quiet` arm's agents catch up on what they let pass), so
that the quiet channels' effect is not diluted by the others. Whether a channel was quiet is read
from the record for both periods alike, to the hour: no message, nor app post, of someone who uses
the inbox in the seven days to that hour (migration 0133's backfill, with who uses the inbox now,
not then); so its memory is read by channel and hour, not by thread. Who carried its cost is shown
while quiet. The two weeks before have no turns let pass and no thread states (`experiment_states`):
the card says so, and compares those for the window only.

**When it runs.** Every new message of the entry pokes the agent through the NORMALIZE queue
(after 15 seconds, so a burst arrives together; a new root's after it is re-threaded, so that
a root folded into a group pokes the group's agent, not one of its own); it reads the
messages after its watermark from pile 2 and gets them as one input, the whole thread on first contact. A person's
edit of a message it was told pokes it too, and it gets the message as it is now, after the new
ones ("A message you were told was edited since"): `edits` in its storage keeps the version
(`editedAt`) it was told of each, kept with the watermark in one write, and the operation id names
the versions, so an edit is told once and one more edit is told again
([EditDelivery.tla](models/EditDelivery.tla)). Bots' edits are not told (a status line, a
placeholder). A new message
during a run joins that run. A day after the latest message, its own posts included, a schedule
wakes it once more to wrap up: file what was learned, or put a follow-up in the draft (but in the
wrap-up experiment's `none` arm, "The wrap-up", below). It is also
told, as an input of their own, that a person discarded its draft, how a command it asked a
person to run ended (see "Agent tools"), and the message of a wake-up it set itself: with
`wakeup_after` at a time, whatever is posted meanwhile; with `wakeup_after_idle` once nothing has
been posted for a while, counted from when it set it and again from every later message, its own
too (`src/agent/wakeups.js`). Each wakes it once, at least a minute and at most 7 days ahead, and
five wait at a time at most; the prompt asks for one whenever it says it will come back to
something.

**Remind me.** A person sets one too, from the thread's header (Remind me; `POST
/api/agent/remind`, `src/agent/wakeups.js` `setReminder`): "if nobody posts here for 2 days", at
least a minute and at most 7 days, with a note for the agent if they like. It is a
`wakeup_after_idle` the agent's object keeps in its own storage, so D1 has nothing of it: it is
counted again from every later post, theirs and the agent's too, and it is not the agent's: the
agent neither sees it nor counts it among its five, and a person has three waiting in a thread at
most. Once due, it becomes the person's message in the thread's sidebar ("Reminder I asked for:
nobody has posted in this thread for 2d. …", with their note), under the id kept from when it was
set, and the agent is told it as any sidebar message (`talk`, `src/agent/sidebar.js`): it looks at
the thread as it is and answers there, which reaches them, with the purple badge. Nothing goes to
the channel. It is not held back by a quiet channel (they asked for it); an agent turned off since
drops it unsaid, and so does one whose person may not use the thread's sidebar any more (asked again
before their message is written). Only the person's own are listed (`GET /api/agent/remind`) and
cancelled (`POST /api/agent/remind/cancel`); it is cancelled for good only if that comes before the
object has read the list: one being told meanwhile is told. Who may use the sidebar may set one
(`maySee`), and not while viewing as someone else.

**Watching what the thread waits on.** A thread often waits on something elsewhere: a vendor's
case, another team's thread, a GitHub issue or pull request. Someone tells the agent so in the
sidebar (or the thread links it), and the agent watches it with `watch_related` (`agent_watches`,
migration 0104; `src/agent/watches.js` for the agent's side, `src/watches.js` for the Worker's),
with `why`, what exactly its thread waits on there, in its own words. Each change wakes it with an
update, as an input of its own, with `why` given back:

- a **thread** of the inbox, by its key, its opspile inbox link or a link to one of its messages
  (Slack, Teams, Discord; one in a channel the agent may not read only where a person asked for it
  in the sidebar, else it is "not found", as one that does not exist): a minute after a new message in it (a `{ watched }` queue job; a burst is
  one update), every message after the watch's `seen` but the system's and Adobe's own bots', so
  that two agents that watch each other's threads do not wake each other with their posts. The
  update says how many came, from which side and when, and names the authors, the first new
  message's id and time, and the read that gives it the new messages only (`read_thread` or
  `read_any_thread` with `since` that id, however long the thread) only where the agent may read
  that thread with its tools; another customer's, without `any_thread`, is a count and nothing
  more. The agent reads the messages itself, as any it reads.
- a **GitHub issue or pull request**, by its URL, only of an account the opspile GitHub App reads
  for the agent's channel (its `github` server on there, asked again before every poll and again
  before the agent is told: one whose channel lost it ends, and the agent hears only that; one
  whose access could not be checked, D1 or GitHub not answering, is kept and asked again later). A cron
  job (`*/5 * * * *`, `pollWatches`) polls each when it is due (`poll_after`), with the
  installation's token. A poll is one conditional request (`If-None-Match`): an unchanged item is
  a 304, which GitHub does not count against the rate limit; only a changed one asks for its pull
  request, comments and reviews. A quiet item is polled slower (a twelfth of how long it has been
  quiet, from 4 minutes to an hour), a failing one backs off (doubling, up to six hours), and all
  four times slower while the installation has less than a tenth of its requests left. Once GitHub
  limits an installation (a 429, a 403 with no requests left or a `retry-after`), none of its
  watches is asked until it says. The update says what changed (its state, merged, out of draft,
  its title, new comments and reviews and by whom), not what a comment says: the agent reads it
  with the github MCP server, which hides strangers' text.

`seen` moves before the agent is told, and only from what the job read (`WHERE seen = ?`), so two
jobs of a burst wake it once. A watch ends with `unwatch_related`, or after 30 days (`days`, at most
90; the agent is told it ran out). Ten at a time per thread. The prompt asks it to say what an
update means for its thread in the draft or its note, and never to post only because the other one
changed.

**In the inbox.** The open thread shows the agent's **latest turn** under its last message,
on the Adobe side, as "Opspile Agent" with opspile's icon: while it works, a spinner and what
it is doing (reading the thread, checking a web page, updating the draft…); once done, its
closing note for the team, which the prompt asks for at the end of every turn (1 to 3
sentences: what it found and what it changed). It is outlined, not filled, since nobody posted
it. The turn is read from the agent's transcript (`src/agent/turn.js`). A finished one is also
kept in D1 (`agent_turns`, `src/agent/kept.js`) and comes with the thread (`agent_turn` in
`GET /api/thread`, and so in the threads the inbox fetches ahead), so it shows with the messages
instead of from the Durable Object a moment after them. The agent writes it a moment after its
answer (or a failed request), and whenever `status()` finds a finished turn it has not kept (one
that stopped half way and counts as failed now). The page asks `GET /api/agent` when the thread
opens or changes, and every few seconds while the agent works or a new message waits for it;
what the agent says wins over the kept turn when it is about a later one. That answer is a copy
too (`agent_live`, `keepLive`): the latest turn in any state, which the agent writes whenever it
may have changed (work accepted, a round of tools, an answer), so asking does not start the
agent's Durable Object, which took over a second for an agent that was not running, and most of
the agents' CPU outside their turns. Only an agent that has not written one yet, or whose turn
has said `working` for 15 minutes without a word, is asked itself. Its avatar opens the sidebar
(below), and its name the agent settings of the thread's team (its page in Teams, its thread agents, at the
thread's channel).

Whether it shows is each person's own choice, in their settings (`person_settings`): `traces`,
off unless they turn it on, for every channel, and `channelTraces`, by channel id, where they
chose otherwise, which wins. Your menu changes both, on every page (the open thread's channel, in
the inbox);
A team's **Thread agents** does too, a select on each channel with an agent. Hidden, the page asks
`GET /api/agent` all the same (a read of the kept copy, `agent_live`), without showing the note:
the sidebar shows the agent working on its answer, and the sidebar's tab wiggles as the agent sets
to work or is done (below).

**The sidebar.** Anyone who may see a thread can talk to its agent in the inbox, about the
thread, without the channel seeing any of it (`POST /api/agent/sidebar`, `src/sidebar.js`): every
internal user, on its teams or not (a team decides which threads its inbox lists, not who may read
one, so a link to a thread opens for a colleague on another team), who may work it, and whoever
talked in its sidebar before (`maySee`, `src/shares.js`). The last is for someone not Adobe's (no
team, signed in from `SIGNIN_DOMAINS`) whose way into the thread goes away: they keep the
conversation to go on with, though they no longer work it. Working it stays
`mayWork`'s: the reply box, the draft, and deciding on the tools and commands its agent asks for,
which answer `403` with the team it is filed under to who only sees it; the thread says which
(`can_work`), and the page says so instead of the reply box and the cards' buttons. Each
message goes into the agent's own conversation as an input of its own (`ThreadAgent.sidebar`,
`src/agent/sidebar.js`), after the run it is in, never steered into one; so the agent remembers
it in later turns. New messages of the thread do not steer into it either: while a sidebar
message is pending, a delivery follows it as a run of its own. It goes into the thread's history
too: `sidebar_messages` in D1, the person's message when it is sent, the agent's answer when the
turn ends (the turn's closing text, up to 8000 characters, kept by `keepTurn` instead of the
thread's note, which stays the turn before). Every finished sidebar turn in the transcript is
kept, not only the latest: an input queued behind one starts at the boundary its answer is
committed at.
Nothing of it is posted: while the agent's latest input is a sidebar message, `post_message` and
`add_reaction` refuse, and so do they when the transcript cannot be read. `request_membership`
files for the sidebar message's author (and for nobody without one); the admin bot answers in the
channel the request is for, as it would if they had asked it there, never with the sidebar's text. The input starts with a line that names the message,
and only an input that starts with it is one: a customer quoting it is told inside a delivery.
The inboxes of the thread's teams hear of each message and answer through the team's room
(`{ type: 'sidebar' }`).
Who wrote a message is named as their card names them (src/personsql.js `NAME`, their accounts
found by person with migration 0152's index): their row's name, else their accounts', else their
mail address's start, never "someone" for a colleague whose row has no name; and writing one
names that row, from the name they are signed in with or their accounts' (`nameFill`;
docs/STATE-MACHINES.md, "A person's name"). The agent's follow-ups to them, the questions it
asked while it answered them and the drafts they saved name them the same way.
What the agent learns later about a sidebar question goes back there too: the thread's note
reaches nobody who asked in the sidebar, so in a turn on the thread's messages the agent tells
them with `sidebar_followup` (the request they waited on went through, what it said turned out
wrong). A follow-up is one more answer of the agent's to the message (`<id>:followup:<n>`,
`reply_to` the message, unseen until they see it, so their inbox badges it), only to a message it
answered already, up to a week old and three times; never while it answers a sidebar message,
whose closing text is the answer. In the thread, after a message of the thread, it is a run of its
own: "Thread Agent followed up with you in the sidebar".
The agent cites the threads it found, in other channels too, by their messages' links on Slack,
Teams or Discord. In the sidebar each of them opens in Opspile as well, as a Slack permalink in
the thread's messages does: a click offers **Open in Opspile** or the platform (`sideLinked` in
`ui/inbox.js`). The page asks which thread a link is to with `POST /api/thread/resolve`, once a
page for each link. That answers only with a thread the viewer may see (`canSee`), else 404, so a
link to a thread they may not open keeps only its platform's address. A lookup that failed is not
an answer: the link stays as it is and is asked about again with a later drawing.

**Tool requests.** In the sidebar, the agent can ask for a tool its channel does not have
(`request_tool`; the record is `tool_requests`, migration 0080, `src/toolrequests.js`, the agent's
side `src/agent/toolrequest.js`). Without `tool` it lists what it could ask for, most relevant
first, each with what it gives (its description), whose it is and who grants it, and never a URL,
a header or a secret: the switchable tools (see "Agent tools") that are off in its channel, work in
this deployment and on its platform, and are not `internal`; the MCP servers of its team and its
customer that are off in its channel; the MCP servers of the other teams whose instructions apply
to the thread (`src/agent/staff.js`: the teams its channel is shared with, then those that follow
what it shows) that are on in one of their channels, at most six; the global servers that are off
and have an instance, and those only the admin team switches (`admins`: `slack_channels`) where
they are on for another team or channel, with where; and the personal servers of the person it
talks to (see "Personal MCP servers"), theirs alone, never another person's. With `tool` it asks, with a reason, for the
person it talks to, and only while it answers a sidebar message (never on the thread's messages,
which customers write), at most five waiting at a time, never twice for the same. It may ask for
what the list does not name, by id or name (`mcp:<id>`, `mcp:<name>`, `mcp:global:<name>`,
`mcp__<ns>`): any team's MCP server, say one another team's knowledge base names. Another
customer's server is never offered nor asked for: one customer's servers are for its own threads
only, and asking for one is answered as for a server there is none of. What the agent cannot have
at all is said, with why, who could turn it on and where: the tool or server it has already, one
only the admin team turns on (`any_thread`, in an internal channel), one this deployment or this
platform does not have, one not set up yet, or none of that name, whose answer says that a team's
managers add and switch its servers on the team's page (Tools and MCP servers), and the admin team
for every team.

Who decides it is the request's `approvers` (migration 0146), set when it is asked and asked again
when someone clicks (`approversNow`, which takes the stricter of the two: the server's owner where
it is not the thread's team now, so a thread refiled since, or an agent whose target was minutes
old, does not make another team's server the thread's own):
- anyone who may work the thread, for a tool, for a server of the thread's team or customer, and
  for a global server a team's managers switch (its credentials are opspile's own; another team
  having switched it on is for that team's channels, and the thread's team's managers could
  switch it on for this one): nobody else's say is needed, and a team's managers have no veto,
  since what is off is only off by default;
- for another team's MCP server, which carries that team's sealed headers or OAuth grant, only
  those who may manage it on that team's page (`mayEdit`, `src/kbaccess.js`): its managers and the
  admin team. Whoever only works the thread, that team's members too, may deny it or end a grant
  early, which takes nothing from anyone, but not grant it;
- for a global server only the admin team switches, the admin team: as it switches it, so it
  grants it, to one thread for a day;
- for a personal server (`approvers` `person:<id>`), its owner alone: it acts as them. Not their
  team's managers, nor the admin team; anyone who works the thread may deny it or end it early.
  It is no thread of anyone's inbox: its owner is the one in the sidebar.

The request is a card in the sidebar, under the agent's answer to the message it was asked in
(`toolCard` in `ui/inbox.js`): what it asks for, the agent's reason, what the tool does, and
**Grant for a day** and **Deny** for whoever decides (`POST /api/agent/tools/grant|deny`), until
its deadline, a day. Where others decide (`deciders`, and `may_decide`, whether the viewer is one,
in the thread's `tool_requests`), the card says who, and that it waits in their inbox; who works the
thread gets Deny alone. A request routed to a team's managers or the admin team is also a thread of
their inbox ("Requests as threads", kind `tool`, **Tool requests**): the agent's reason, what the
server gives, a link to the thread, where and for whom it was asked, who decides and what a grant
does, with Grant, Deny and End now, which take `decideTool`'s checks. A team's managers have it in
their personal view and the team's inbox, with the red badge until it is decided, counted on Inbox
with their questions (`openAsked`, `src/waiting.js`); the admin team has those routed to it, and
those of a team that has no manager, in its own, as its requests. The thread's teams' rooms hear of
the sidebar, and the deciding team's and the admin team's of the request (`{ type: 'request' }`).

A grant is the thread's, for 24 hours, for every turn of its agent, the turns on the thread's
messages too: `toolsFor` (`src/agent/agenttools.js`) adds granted tools to the switches' (still
checked against the deployment and the platform), and `serversFor` and `serverWithHeaders`
(`src/agent/mcpclient.js`, and `globalServersFor` in `src/agent/globals.js`) add granted servers,
so the agent's catalog changes with them. It switches nothing on: not in the thread's channel,
not for the team whose server it is. Another team's server reaches the thread only by a grant:
its own switches count only where the thread is that team's (`serverWithHeaders` asks whose the
server is as it connects), so a grant that ended or was revoked ends there too, and another
customer's never does. See docs/models/ToolApproval.tla. A granted `post_message` posts on the thread's messages,
never in the sidebar, which refuses it as before. The decision goes to the agent as a sidebar
message of the person who made it ("Granted: you have … in this thread for the next 24 hours"),
which it answers in the sidebar: it reads its tools before each input, so it has the tool in that
turn. **End now** on a granted card (`…/revoke`) ends it early; the agent goes without it from its
next input. See docs/STATE-MACHINES.md, "Tool request".

In the inbox, the agent's icon enters **sidebar mode**: its avatar on its note, the button with
it beside the reply box, *Continue in the sidebar* on an earlier conversation, or `a`. Where the
panel has room beside the thread, a purple **tab** on the thread's right edge does too (`#side-tab`,
for the many who hide the agent's note): a click opens or closes the panel, and pulled, the panel
comes out of the edge with it, or goes back in, open or gone by where it is let go or which way it
was flicked. Open, the tab is on the panel's edge. It wiggles once when the thread's agent sets to
work or is done, and has a dot while an answer to you waits in the sidebar. Each sidebar
conversation is one line between the thread's messages where it was last talked in ("Lena Berg
and you had a sidebar conversation with Thread Agent · 4 messages · not posted"), for everyone who
sees the thread in the inbox. It is everyone's who talks to the agent there: one starts it,
another joins, and it goes on past the thread's messages in between. It ends only where the
thread's messages come between and the next person's message comes more than four hours after
the one before (`sideConversations`), or where the agent follows up after the thread moved on,
which has a line of its own ("Thread Agent followed up with you in the sidebar"). Where the
conversation itself shows depends on the room (`ui/inbox.js`,
"the sidebar"):

- **Beside the thread**, where the list, the thread and a panel fit side by side: 1180px from
  the list's left edge to the content area's right (the list's least 380, 440 for the thread,
  the panel's least 360), measured, because the filters fold to a rail on some screens. While
  the panel shows, the content area is shared 3 : 5 : 3 between the list, the thread and the
  panel, so the thread stays the widest by far and the list gives up room too, down to its
  least width; the panel is 360px to 560px (up to 640px, 720px and 880px on wide
  screens). The panel (`#side`) has every sidebar
  conversation of the thread, each under when it started, the agent working on its answer, and
  a box of its own, so the thread keeps its reply box and can be read and answered meanwhile.
  A line in the thread opens the panel at its conversation, also for someone who may not talk
  to the agent (viewing as someone else): they read there, without a box. It opens where you
  left off in that conversation (the latest one, opened from no line): at what you said last,
  with the agent's answers you have not seen under it (`sideResume`); at the conversation's
  start if you did not talk in it, or at its end, opened from no line.
- **In the thread**, on a narrower screen: a line unfolds its conversation where it is, the one
  you are in stays open at the bottom, with the agent working on its answer, and the reply box
  turns into the sidebar's.

Both are purple, say that only the team sees it and that nothing goes to the platform, and are
left by **✕** (and Esc, and opening another thread).
The agent's answer to you that you have not seen yet (asked, then gone to another thread before it
answered) puts a **purple badge** on the thread's row, with how many there are (`sideNew` from
`GET /api/inbox`, `sidebar_messages.seen_at`), and keeps the thread in unread only; its line in
the thread says *New* while it is folded. It goes once the conversation shows to you, in the
panel or unfolded (`POST /api/agent/sidebar/seen`, `{ type: 'sidebar-seen' }` to your other
inboxes). A window that grows or shrinks moves the
sidebar you are in from one to the other, with what is typed in its box.

**Wide screens.** Past a desktop's screen the inbox has three bands (`ui/spectrum-inbox.css`,
"Wide screens"): ultrawide from 2400px (a 2560px screen), megawide from 3200px (3440px) and
hyperwide from 4800px (5120px). The filters flow into 2, 3 and 4 columns, in reading order and
never splitting a group, so all of them show without scrolling; the list takes 30%, 26% and
22% of the page, and the panel may grow to 640px, 720px and 880px. On any screen where the filters
are a column (from 1100px, not the rail), the edges between the filters, the list, the thread
and the panel are grips: dragging one (or its arrow keys) sizes the column, and a double click
gives it back to the band. The widths are kept in the browser per band (`opspile.columns`), and
the filters flow into as many columns as their width has room for; whatever is sized, the list
keeps 380px and the thread 440px (and the sidebar's width beside it), also as the window
shrinks. Under 1100px (the drawer, the phone) nothing sized on a wider screen applies.
Where the filters are a column they are one table: every row has the same tracks in every
card (color, icon, label, unread mentions, count, bar), the count's as wide as the list's
length has digits, so the bars start at one edge and the mention badges stand in a column; and
rows, titles and the gaps between cards are each one row high, so the rows of neighboring
columns line up. In the wide bands each column of filters is 32px wider than the one column.
Both conversations keep to a reading width (`--read-w`, 1040px): past it the thread's header,
messages, reply box, draft and command cards, and the sidebar's messages and box, stay in a
column in the middle, padded on either side, so neither side of a conversation is a head turn
away from the other.

**Traces.** The admin team sees everything an agent did with the MCP tool `get_thread_trace`:
the thread's messages and the agent's steps in one timeline (`src/agent/trace.js`, read from the
same transcript through the agent's `trace()`): each input, its thinking and text, every tool
call with its arguments and result, the MCP server calls its code mode scripts made (pi keeps
no record of a script's calls, so the agent keeps its latest 200 in its storage, `mcp-calls`:
when, which tool, the arguments clipped, the outcome, never the result), prompt and tool
changes, and the tokens and cost per step. An agent that does not answer leaves the thread's
messages, with `agent.error`.
It covers the transcript since the agent's last reset; long text is clipped.

**Prompt injection.** Before an agent sees a message that Adobe staff did not write
(customers, partners, bots), Clef answers one yes/no question: does it try to instruct or
reconfigure an AI that reads it? A message at or above p = 0.5, or one the check could not
answer, is withheld: the agent only learns that it exists. Verdicts are kept per message in
the agent's storage, with the version they are of (`edited`), so each version of a message is
checked once: an edit is checked again, wherever the agent reads it. A person's release is of
the version they were shown: an edit after it is checked again, reads as usual when the check
passes it, and is withheld when it flags it (or cannot answer), to be released again for that
version. A check that could not answer is not a
verdict: the queue tries the delivery again a few times before the agent is told the message is
withheld, and reading the thread asks again. Text the agent does see is fenced and labelled as
written by people outside its control.

The opspile app's own posts are not checked (`src/ownposts.js`): what the agent posted with
`post_message`, what a person posted as the app, and a draft sent as the app come back by the
app's account on the platform (the Slack app's bot user, from `auth.test`; the Teams bot, which is
`MS_CLIENT_ID`; the Discord bot, from its token; the portal's bot account), which D1 names as their
author (`author_key`), and a person's post as the app is in `app_posts` too. The agent reads them
as the app's, and the inbox never shows one withheld: a row the agent kept of one before is not
shown, and the agent forgets it, and its verdict, the next time it reads the post. Other bots,
Adobe's too, are checked as before: the exemption goes by these accounts, not by `identities.ours`,
though the app's own accounts are Adobe's as well ("Adobe's bots", above). An account that cannot be looked up (Slack down) is no
answer: the post is checked as any bot's until it can.

A person who may work the thread can let the agent read a withheld message (`src/agent/withheld.js`).
The agent copies each verdict that withholds a message of its own entry into D1's
`agent_withheld` (migration 0138), and the ones it kept before that once, the next time it checks a
message (a delivery or a read). A row is of the version its verdict is of (`edited`, migration
0148): a flagged edit makes the row its own, withheld again and its release cleared, and an edit a
check passed deletes it. The agent copies its verdicts as stored, one copy at a time, so that the
copy of a read of the text before an edit never lands after the edit's. The thread's messages
carry them as `withheld`, each only beside the version it is of (an edit not checked yet shows
none), so the inbox marks them without starting the agent: "Prompt injection, withheld." with
Clef's p in its tooltip, and **Release?**, after a confirm (`POST /api/agent/release`, with the
version shown: a message edited since answers 409); once released, "Released by <person>,
<time>." The agent then keeps the verdict as passed, with
who let it and when (`released`), so `read_thread`, `raw_message`, `read_file`, playbooks and its
next deliveries show the message, still fenced and now with a line saying who let it read it and
that it is data, not instructions. The person's sidebar message tells the agent, and it answers
there, where it cannot post to the channel. That message names the message's id and p, never its
text: a sidebar message is the person's own, and trusted. The release is the agent's verdict
first, then the D1 row (`released_at IS NULL`, so only one person's release tells the agent), so
the inbox never says released while the agent still withholds it. A message whose check could not
answer has no verdict, and no row. The text of its files is still checked, part by part. Only the
entry's agent reads it: another agent that reads the thread (`read_any_thread`) keeps its own
verdict.

**What it can do.**

| Tool | |
|---|---|
| `read_thread` | the entry's messages, flagged messages withheld; with `thread` (a key, or a link to one of its messages as people paste them), another conversation of the same channel. A long thread as described under "A long thread read" below: `since`, `before` and `limit`, the newest for the model, objects for a script |
| `read_file` | a file attached to a message of the entry (`src/agent/files.js`), named by its link as the message shows it or by a Slack file id, never any other: fetched with the app's credentials (the Slack bot's `files.info` and token, the Discord bot's refreshed links, the copies of Teams files in pile 1), up to 10 MB. Images (PNG, JPEG, GIF, WebP up to 3.75 MB, and no larger in pixels than the thread's model takes, read from their headers) go to the model as images, larger ones through the Markdown conversion, damaged ones not at all (see "Pictures in the history"); plain text as it is; PDF, Word, Excel, OpenDocument, Numbers, HTML, XML and CSV through Workers AI's Markdown conversion (`AI.toMarkdown`). Text comes in parts of up to 30,000 characters and 40 KB, ending at a line where they can (`offset`; see "A long tool result"), and every part goes through Clef's injection check first, as a message would; a flagged file is withheld. Teams files are read from their copies in pile 1 (one without a copy cannot be read). Files of withheld messages cannot be read. |
| `raw_message` | a message of the entry, or with `thread` of another conversation of its channel, as its platform sent it: the newest version in pile 1 (`src/agent/rawmessage.js`), only what the message says (the Teams body as HTML, its attachments and `eventDetail`; Slack's text, blocks, attachments and files, the edited message for an edit; Discord's content, embeds, attachments, components and poll), not the envelope, in parts of up to 30,000 characters and 40 KB (`offset`, as `read_file`'s). It is not checked for prompt injection again: the agent is told it is data, not instructions. A withheld message stays withheld. A message whose markdown dropped something (`dropped`, see "Pile 2") says so where the agent reads it, naming the tool; under `read_any_thread`, which it cannot read, not |
| `related_threads` | the threads of the orgs the agent's thread is linked with (a partner and the customers it works for, each named with how sure the inbox is that they are partners; "Thread links") like its own, by meaning, or like `query`, active in the last `days` (14, up to 90), with those the inbox kept as possibly the same issue first; each named with its key, title, org, channel, similarity and link only where the agent may read it (`readable`), the others counted (`src/agent/related.js`) |
| `list_channel_threads` | the other conversations of the agent's channel, latest activity first (a re-threaded group as one, no join messages), paged by `before`; with `query`, those whose title has it, then those whose root is similar to it (Vectorize, the roots' embeddings from re-threading). Only its own channel: an agent reads another channel's threads only with `read_any_thread` (its customer's, or any) |
| `read_any_thread` | with `org_threads` (on by default) a thread of the customer's other channels, with `any_thread` (see "Agent tools") any thread of the inbox: by its key or a link to one of its messages, its messages as `read_thread` reads them (see "A long thread read" below), flagged messages withheld; in the conversations of a knowledge base's sidebar, any thread of the inbox |
| `search_threads` | a knowledge-base agent's, in the conversations of its knowledge base's sidebar only (see "The knowledge base's sidebar"): every thread of the inbox about a query, best first, as the inbox's search finds them, each with its key, title, channel, customer, team, link, why it matched and the message that matched best; `customer` keeps one customer's. There, `read_file`, `list_topics` and `list_experts` take a thread of the inbox instead of the agent's own |
| `find_channels` | with `org_threads`: the customer's other channels, all of them, those a query names first; with `any_thread`: the inbox's channels, on every platform, that a customer's name, a channel's or Teams team's name, a domain's name, or a site or repository (`owner/name`, or an Edge Delivery host) names, best first, the agent's own left out: id, platform and name, customer, ops teams, conversations and latest activity, why it matched, and the channel's link on its platform |
| `list_any_channel_threads` | with `read_any_thread`: as `list_channel_threads`, for another channel (with `org_threads` the customer's, and of it the customer's threads only), by its id from `find_channels`, a link to it, or a thread key or message link in it |
| `list_experts`, `list_topics`, `suggest_expert` | colleagues not in the thread yet who could help, with the similar threads they worked on and the topics those are in (`about`: what the thread is about, in the agent's words), the topic map's topics and who works each, and a suggestion to the team to pull one in (see "Expert finder"); `list_experts` also says, to the agent alone, of a colleague who answers few of the agents' questions (see "Questions"). It tells nobody: a person decides |
| `channel_assignment`, `list_teams`, `request_channel_reassignment`, `request_team_membership` | where the channel is filed and why (every rule that matches it, in the order they are tried, the shares, Clef's pick and the open requests), the ops teams with their rules and members, and, only while it answers a sidebar message, a channel request for its author: move the channel to another team, or add it to that team's inbox (see "Channel requests"), which the admin team decides; or a membership request: add its author, or someone they name, to an ops team (see "Membership requests"), which an admin or that team's managers decide |
| `request_partner_link` | asks the admin team, with evidence (threads and messages it may read, each with why), that a partner works for a customer (`link`, since when), no longer does (`end`, until when), or that it look at a pair that seems wrong or uncertain (`review`), from what its thread says or the person in its sidebar tells it, on its own or for them; or records that a quiet pair still works together (`active`: Clef's request to end it withdrawn, the pair not quiet until it is again; no decision). A request of the pair that waits takes the evidence instead of a second one, and the answer says so; the customer and the partner default to the thread's org, by its type (see "Partners"). The knowledge base's agent has it too, for the person in its conversation, whose evidence is any thread it reads there or what the person told it (their words) |
| `request_account_link` | proposes to the admin team that an account of its thread that is staff by itself and that nobody linked (a Discord account with a staff role, the Teams tenant's admin accounts) is a colleague's, by their mail address, from what its thread or the person in its sidebar says, or a colleague's knowledge-base Contact whose `aliases` name it; on its own or for them. It links nothing: the admin team confirms or declines it in the account's thread (see "Adobe's accounts that say nothing of whose they are") |
| `ask_teammate` | a question to one colleague on the thread's teams (by mail address, or by a name the inbox knows them by: theirs, or an account's linked to them, as a Discord handle the admin team linked; an account of Adobe's nobody linked yet it says so of, and points to `request_account_link`), with its best guess at each of up to three questions, for a reply or a runbook, never a fact alone; the more likely the colleague is to leave it unanswered, the more Clef must find it needs them, or it is refused and nobody is asked; they answer it in their inbox, and the agent is told in an input of its own (see "Questions") |
| `request_tool` | only while it answers a sidebar message: the tools and MCP servers it does not have that it could ask for (its channel's, those of the other teams on its thread, the global ones), with whose each is and who grants it, and a request for one, also by id or name for one the list does not name; anyone on the team grants it to the thread for a day or denies it, in the sidebar, but another team's server only its managers or the admin team, in their inbox too, and a personal server of the person it talks to only that person; what it cannot have is said with who could turn it on, and where (see "Tool requests", "Personal MCP servers") |
| `sidebar_followup` | tells the person who asked something in the sidebar (`message`, its `sb_…` id) what has happened since, from a later turn on the thread's messages (`addSidebarFollowup` in `src/sidebar.js`): a new answer of the agent's to them, under their question; refused while it answers a sidebar message, for a message it did not answer yet, over a week old, or followed up three times |
| `find_member` | whether someone is in the agent's channel (on Teams, its Teams team), by name or mail address (`src/mention-match.js`), from the platform's list of members in `channel_members`, listed again when over an hour old; two accounts of one mail address are one match. With no complete list to go by (a failed listing, a Teams shared channel, over 2000 members) it says it cannot tell |
| `get_draft`, `update_draft`, `discard_draft` | the entry's shared draft and its sources, saved as the person `opspile agent` with the same version check as a person's save. `update_draft` holds a draft's length against the replies staff write (`src/agent/draftlength.js`, log-normal over characters): beyond one standard deviation (42 to 480 characters) it saves with a warning, beyond two (12 to 1625) it saves nothing and says why. `discard_draft` removes a draft the agent saved last when it is out of date (staff answered themselves); a colleague's draft it leaves alone. With the `computer`, `update_draft`'s `files` attaches pictures from it (a screenshot `playwright-cli` took): PNG, JPEG, GIF or WebP by their bytes, up to 5 MB and four a draft, kept in `FILES` under `drafts/<id>` for 30 days and named in `drafts.files` (migration 0103, `src/draftfiles.js`). Given, they replace the draft's; left out, they stay, as when a person edits the text. The draft line shows them ("Sent with it", `GET /api/draft/file`, served inline under `default-src 'none'`), and they go with it as the reply's files, as a person's own, whether it is sent from the line (as you or as the bot) or taken into the reply box (into its tray), under the channel's rule (src/attach.js). Unless `post_message` is on, this and `suggest_expert` are its only writes outside the knowledge bases: it cannot post, react or resolve. A person reads the draft and sends it. |
| `post_message` | only where it is turned on (see "Agent tools"): posts a reply in the thread as the opspile app. As no person reads it first, it refuses a reply longer than one standard deviation of staff replies (480 characters, `src/agent/draftlength.js`), which goes into the draft instead, and takes a short one. With the `computer`, `files` posts pictures from it with the reply, where the channel takes them (`appRule`) |
| `request_membership` | only where it is turned on (see "Agent tools"): asks the platform's admin bot to add people to the channel, or remove them, for the author of a message of the thread that asked, or of the sidebar message; with `channel`, to another channel the agent reads, for staff, where that channel's team turned it on too; the bot's admins approve |
| `add_reaction` | with `post_message`: reacts to a message of the thread with an emoji, as the opspile app, on Slack and Discord |
| `bash` | only where the `computer` is turned on (see "Agent tools"): a shell with files of its own. A long output comes as its end, with all of it in a file it names (see "A long tool result") |
| `view_image` | with the `computer`: a picture in its working directory (`/workspace`), PNG, JPEG, GIF or WebP by its bytes, up to 3.75 MB and no larger in pixels than the thread's model takes, as an image the model sees: a screenshot it took, before it attaches it (`readComputerFile`, `src/agent/computer.js`) |
| `request_bash` | with the `computer`: asks a person on the team to run a command in that shell, with values the person fills in; it answers at once, and the agent is told later how it ended |
| `request_codemode` | a thread's agent only: asks a person on the team to run a code mode script as themselves, calling the inbox's read-only tools it names (`search_threads`, `list_threads`, `get_thread`, `get_message`, `get_knowledge`, `whoami`) with that person's permissions; it answers at once, and the agent is told later what the script output (see "Scripts a person runs") |
| `search_knowledge` | the concepts of every knowledge base the agent may read (or one, `repo`) about a question or a few words, by meaning and by their words, best first, with repo, path, title, type, description and the passage that matched, for `git_read` (see "Search" under the knowledge bases); a codemode script gets them as `{ query, searched, hits }` |
| `git_ls`, `git_read`, `git_grep`, `git_log` | the team's and the customer's knowledge base (`kb-team`, `kb-org`), every other team's (`kb-team-<slug>`), and the GitHub repositories listed for the team, the customer or everyone in `agent_repos` (to start: this repository). `git_read` gives the model a long file in pages of whole lines, below pi's bound on a tool's output, each saying how to read on (`offset`, and `hash`, so that every page is of the same version), and a codemode script the whole file as `{ path, hash, text, from, to, lines, whole, next }` (`src/agent/pages.js`, see "Writes" under the knowledge bases) |
| `kb_write` | create, replace or delete concepts in one commit, in the team's or the customer's knowledge base or that of a team the channel is shared with; the other teams' are read only. A change that would drop the end of its file, or half of it, is refused unless it says `shorten` |
| `wakeup_after`, `wakeup_after_idle` | a thread's agent only: wakes it up once with a message it writes to itself, at a time (a duration or an ISO time) or once the thread has been quiet for a while (see "When it runs") |
| `watch_related`, `unwatch_related` | a thread's agent only, always: watches another thread of the inbox or a GitHub issue or pull request its thread waits on, and is woken with an update whenever it changes; without `url`, lists its watches (see "Watching what the thread waits on") |
| `draw_stack` | the customer's stack drawing, `stack.md` of kb-org (see "Stack drawing"), whole: a summary, parts by layer and the flows between them. One that exists is drawn again only from its `base` |
| `customer_icon` | a customer's knowledge-base agent's, in the conversations of its page only: the customer's icon, what it is and where it comes from, icons found for it, and, for who may write kb-org, setting or removing its picture there (see "A customer's own icon") |
| `product_icon` | a team's knowledge-base agent's, in the conversations of its page only: the icons of the concepts of its catalog, which have one and which show their product's or vendor's, and, for who may write kb-team, setting or removing a picture beside a concept (see "A product's icon") |
| `send_feedback` | only where `FEEDBACK_REPO` and `FEEDBACK_GITHUB_TOKEN` are set: feedback to the people who build opspile, about opspile itself (a tool that failed or misled, something the agent needed, instructions that did not fit, or what a person asked it in the sidebar to pass on), as a GitHub issue labelled `agent-feedback` in that repository, or a comment on an open one about the same thing (`issue`); without `title`, the open ones (`src/agent/feedback.js`). The repository may be public, so the text is refused when it names the case: the customer, the channel, a person of the thread or who asked (by their whole name, or a word of it as it is written: a first name), an email address, a link, a host name on any ending (but files', `stack.md`, and the platforms' and tools' own, `api.github.com`), or a Slack, Teams, Discord or thread id; the thread, the team and who asked stay in `agent_feedback` (migration 0101), and only a private repository's issue links to the thread. Kept before it is filed; the cron files what GitHub did not take. Three a thread and forty in all a day |
| `codemode` | a JavaScript script that calls the tools above, and the team's and the customer's MCP servers, as `await tools.<name>(args)`; only what the script outputs reaches the model |

**A long thread read.** pi bounds what a tool gives the model, and what a codemode script gets of
a tool without an output schema, to 50 KB, keeping the beginning: a long thread read with
`read_thread` or `read_any_thread` lost its newest messages, the very ones a watch woke the agent
for, with only a warning. So both cut a thread themselves, by whole messages, keeping the newest
(`src/agent/threadread.js`). The model gets the newest that fit below pi's bound (and at most 100),
with the thread's first message ahead of them when it read all of it, and on top a note of which
messages these are, how many older ones were left out, and the call that reads them (`before`
that message). The end is never cut. `since` (a message id, that message included, or an ISO
time) reads only the messages from there on, as an update of a watch suggests; `before` (an id or
a time, not included) and `limit` page back. Both tools have an output schema, so a script gets
its own value, which pi does not bound: `{ thread, where, count, messages, whole, older, newer,
before, since, note }`, the messages as objects (`id`, `at`, `author`, `kind`, `staff`, `org`,
`own`, `text`, `withheld`, `released`, `edited`, `permalink`), all of what was asked for up to
the newest 200 (each one Clef checks once per reading agent). Only the cutting is new: which
threads the agent reads, Clef's verdicts, what a withheld or released message shows (its `text`
null and `withheld` why, as the model is told) and how much of a message the agent reads (the
6000 characters Clef checked) are as they were. No lifecycle: a read is one call.

**A long tool result.** What `read_thread` does for a thread (above) and `git_read` for a file
(see "Writes" under the knowledge bases), every other tool does too (`src/agent/fit.js`): pi's
bound is 50 KB and 2000 lines (pi-durable's `DEFAULT_MAX_BYTES` and `DEFAULT_MAX_LINES`), and a
long result lost its end, the note on how to read on with it, while a script went on with the cut
text as if it were all of it. Every agent tool gives a script a value of its own, which pi does
not cut. A tool without an output schema is given one as its extension is made (`fitTools`, in
`opspileExtension`, `agentToolsExtension`, `kbChatExtension`, the topic review's and the short
prompt's): a string, which is what the `codemode` section declared it as all along, so a script
gets what it got before, now whole, up to 512 KB (beyond, its first 512 KB of whole lines, and a
note). And a text longer than pi's bound is cut for the model below it (44 KB, 1000 lines), at a
line, keeping its beginning (the best matches, the latest threads, the first rows, as each tool
orders them), with a note that says how many lines and how much were left out, how to get them
with the tool (`FIT` in `src/agent/tools.js`: a subdirectory, a narrower pattern, fewer rows) and
that a script gets them all. An error is not cut and stays an error, which a script gets as the
error's message, as before. A test builds every tool a thread's agent and a knowledge base's agent
can have and fails on one without an output schema (test/agent-fit.test.js), so that a new one
cannot be cut silently. Left as they are, with values of their own: `read_thread` and
`read_any_thread`, `git_read`, `search_knowledge` (`{ query, searched, hits }`), the MCP tools
(the server's result, whole up to 200,000 characters, its text cut beyond and `truncated: true`)
and pi's `bash`. Some tools fit their text themselves:

- `read_file` and `raw_message` come in parts of up to 30,000 characters and 40 KB, ending at a
  line where they can (`partOf`), so the `offset` at the end of a part always arrives: 30,000
  characters of Japanese are 90 KB, of which pi kept 50. A part is no longer than before, so
  Clef checks no more of a file than it did.
- `get_draft` is too long only with ten long quotes in Japanese or Chinese (three bytes a
  character): then the model gets the sources' quotes cut (and, with long addresses too, only the
  first sources), never the draft's text, which comes last, and a script gets them all whole.
- `list_extraction_rules` is JSON, 42 KB with the migrations' rules and technologies alone, and
  a team's catalog takes it past pi's bound: then the model gets a rule or technology a line, the
  team's own first, and a script the JSON, whole.
- `query_memory`'s answer, which the memory cuts at 64 KB, ends at its last whole row.
- `bash` keeps the end of a command's output (50 KB) and names a file with all of it
  (`fullOutputPath` for a script, "Full output:" for the model). The Workspace saves a stream
  only past its own window, 64 KB and 2000 lines of each, so output between the two, or stdout
  and stderr long together, had no file: the computer saves that one itself, under
  `.computer/output/` (`src/agent/computer.js`). A script reads such a file with bash too, in
  parts (`sed -n`, `head -c`), each command's output bound the same way. `slicc lease exec` is a
  bash command, and so is its output.

The other tools' answers are bounded by their code well below pi's bound (`search_threads` 20
threads, `list_channel_threads` 50, `find_channels` 25, the topic map's 30 topics, a hunch's 24
threads and 8 signals, `web_search` 10 results), and the guard is there for the day one is not.
Nothing is kept between calls: no lifecycle.

**Names an agent writes.** An agent picks nobody from a list: each `@Name` in its post or draft
(and in an MCP client's) is a mention of the one account it stands for (`writtenMentions`,
`mentionsByName` in `src/post.js`). Of several people of that name, the one in the channel, and
of several in it, the one who posted in the thread; otherwise it stays text. Someone outside
Adobe who is not in the channel is never one: the name may be another customer's guest. And an
`@` stands for the longest name that is anyone's, so when "@Ada Lovelace" stays text, "@Ada" of
it is not a mention of a third person named Ada either. A name of two words or more that nobody
has exactly is that of the channel's people who write it in another order or with a suffix
(`personNameKey` in `src/personname.js`): Teams tenants name people `Last, First`, `LAST,FIRST
(Company)` or `Last First`, and an agent writes `@First Last`. Where a channel's members are not
listed in full (a Teams shared channel, a list cut short), a customer who never posted there stays
text too: the safe side. The tool's answer says whom it tags and, when an `@` tags nobody, why it
may not have (src/agent/tools.js `taggedNote`), so the agent can check with `find_member`.

**Mentions of people who are not in.** When a message the agent is told about mentions someone
on the platform (a `via = 'id'` row in `mentions`; a name in the text does not count) who is not
in the channel, or on Teams the Teams team, the agent is told so below the messages and says so in
its note, so a person can add them. `src/agent/members.js` goes by `channel_members`, and lists
them again first when that is over an hour old, so someone added since is not called out. It says
nothing when it cannot be sure: a failed listing (on Teams, without `TeamMember.Read.All`), nobody
listed, a Teams shared channel (the list is the team's, and others are in the channel), or over
2000 members. The `member` of the mention suggestions is no use for this: it is also true of
anyone who posted.

GitHub repositories are read from Artifacts mirrors: the cron imports each listed repository
into a fresh Artifacts repo, promotes it once it is readable and deletes the mirror it
replaces, at most every six hours. Reads need no GitHub token and hit no rate limit; private
repositories cannot be imported yet.

**Code mode and MCP servers.** The `codemode` tool is pi-durable's code mode: the script runs
in a QuickJS sandbox on the agent's own thread (`createInlineCodemodeSandbox`; one object per
thread, so a script that computes holds up only its own agent, for at most its interrupt
budget), every call it makes is a nested tool call, and a script interrupted by an eviction
resumes where it was without making its finished calls again. Each ops team and each customer
can have MCP servers (`mcp_servers`, maintained on the team's or the customer's page next to the
per-channel switch; credentials are request headers sealed with `TOKEN_KEY`, or an OAuth
grant, below). Each server is on or off for every channel of its team or customer, and a
channel can have a switch of its own that wins (`mcp_server_switches`), as the global servers'
do. An agent gets the servers of its thread's team and customer that are on in its channel (or
granted to its thread), and another team's only granted to its thread by that team's managers or
the admin team (see "Tool requests"), and connects only to those: each tool becomes `mcp__<server>__<tool>`, callable **only from scripts**, never
offered to the model as a tool of its own, and each server is a code mode namespace that
`describeNamespace()` and `searchTools()` find (an extension of its own, `opspile-mcp:<ns>`:
pi gives a namespace to the extension that brings its tools). So a server with a hundred tools costs the
prompt a few lines, and a script can call several and filter what they return. A server's
`allow` list limits the tools agents get; a tool that declares itself read-only may run again
after an eviction, any other is reported to the model as interrupted instead. The list of
servers and tools (no credentials) is kept in the agent's storage, so a restarted agent has the
same tools at once; before the agent is told anything it is checked against D1, and the servers
are asked again when it changed or after an hour. A script gets a call's result whole, up to
200,000 characters (see "A long tool result"). MCP results come from systems outside
opspile; the prompt says they are data, not instructions, like customer messages.
A script has five minutes (`SCRIPT_TIMEOUT_MS`, `src/agent/agent.js`; `// @options` may change
it for one script), and an MCP call two without a word from its server (`CALL_TIMEOUT_MS`,
`src/agent/mcpclient.js`): each call carries a progress token, so each progress notification
the server sends about it gives it two minutes again, and a timer of its own ends it 280 s after
it began (`MAX_CALL_MS`), whatever the server said, still inside the script's five (the SDK's
`maxTotalTimeout` would look only when progress comes; docs/STATE-MACHINES.md, "MCP tool call").
A global server's tools it names `slow` may go those 280 s without a word; a script that sets a
`timeout_ms` of less ends them sooner, which is why FluffyJaws' guide says to set none. A call that runs out of
time is cancelled at the server, and the script gets an error that says it was opspile that
stopped waiting, so the agent does not tell people the server failed.

**The calling thread.** A server of `mcp_servers` (a team's or a customer's, or another team's
granted to the thread, see "Tool requests"; not a global one) is told which thread an agent
calls it for, in the standard `Referer` header: every request of the agent's client, listing
tools as well as calling them, carries the thread's address in the inbox, the absolute URL a
person would open there (`threadReferer`,
[src/agent/referer.js](../src/agent/referer.js), with `threadHref` of
[src/address.js](../src/address.js); see "Addresses" in the [README](../README.md#addresses)):
`<PUBLIC_ORIGIN>/inbox/@me/<platform>/-/<the rest of the key>`, such as
`https://opspile.example/inbox/@me/slack/-/E1:C1:1712345678.123456` or
`https://opspile.example/inbox/@me/request/-/tech:name:object%20storage`. The key is that of
the thread's inbox entry (`slack:…`, `teams:…`, `discord:…` or `portal:…`, see "thread key" in
[Channel folders](#2-channel-folders); `request:<kind>:<id>` for a request of the admin team).
A server reads it back as `readInbox` (src/address.js) does: the path starts with `/inbox/@`
(or `/inbox/%40`); split it at `/`, dropping empty segments, and percent-decode each; after
`inbox` come the view, the platform and the customer, then the rest, and the key is
`<platform>:<the rest>`, its segments joined with `/` (the address writes a `/` of the key as
`%2F`, so the rest is one segment). The view (`@me`, your own) and the customer (`-`, not named)
are no team's and no customer's: skip them. The query and the fragment are empty. The root
message's id is what follows the key's last `:` (the parts before it may hold `:` themselves, as
a Teams channel's id does); a request's id is all that follows `request:<kind>:`, colons and
spaces included. The address is ASCII whatever the key holds: a space is `%20`, a character
beyond ASCII its UTF-8 in `%XX`, and only `:` and `@` are kept as they are.

The runtime sets it (`withThread`, [src/agent/mcpclient.js](../src/agent/mcpclient.js)) after
the team's own headers and drops a configured `Referer` in any case (the editor refuses one), and
the model never names it: a script calls a tool with its arguments only. So a server can keep
each thread to its own data (a support ticket's, say), and the credential it gave the team tells
it the request is opspile's. It fails closed: without `PUBLIC_ORIGIN`, or for a key that is not
one of these forms or whose address does not read back as it or is longer than 4,096
characters, the call fails instead of going without; and a client is used only for the thread
it was opened for. The editor's check, a knowledge-base agent (its chat and its dreams, which
work for no thread) and the global servers send none, so a request of opspile's without a
`Referer` is for no thread. It is always on, with no switch per server: a server that reads no
`Referer` is not changed by one, and the address tells a server less than what an agent asks
it. A token opspile signs could later prove the thread to servers that want more. The
requests of the agent's computer that carry a secret of its team or customer name the thread
the same way, by the same key ("Computer secrets" in [Agent tools](#agent-tools)).

**Memory (experiment).** Can an agent remember better by searching the raw log of what it did
than by what it is told? Every agent writes its transcript and traces to a ClickHouse service of
the experiment's own ([src/agent/memorydb.js](../src/agent/memorydb.js); not the klickhaus
export's), and `query_memory` ([src/agent/memory.js](../src/agent/memory.js)), which the thread
agents in the memory experiment's `sql` arm have (`MEMORY` in src/experiments.js: half the threads
of every team, no switch), runs the SQL the agent writes there. Two tables in `opspile`, ReplacingMergeTrees keyed by what a
row records, so writing it again changes nothing:

- `entries`: every entry pi stores (`observeCommits`, [src/agent/memorylog.js](../src/agent/memorylog.js)),
  as it stores it: what the agent was told, its thinking, answers and tool calls, its tools'
  results (a codemode script's calls too), tokens and cost, with the whole entry as JSON, images
  left out.
- `spans`: `piTracing` of the Agents SDK (`agents/observability/pi`, `PiHarness`'s `tracing`):
  runs, model requests and tool calls as OpenTelemetry GenAI spans, with the tool calls'
  arguments and results and the errors, never the messages, which `entries` has once instead of
  once per model request.

Every row names the teams it is for (the agent's; a customer's own agent's, the teams that work
with it) and its customer. The Worker writes as `opspile_writer`, which may only insert; an agent
queries as the user of its scope, which may only read the two tables, through a row policy that
shows it its scope's rows, under a profile that caps a query's time, rows and memory and lets it
change none of that. The scope is what the agent may read of threads today (`memoryScope` in
src/agent/agenttools.js): in an internal channel its team's rows, `opspile_team_<team>`; in a
customer's channel its team's thread agents' rows of that customer, `opspile_team_<team>.<org>`,
not its knowledge-base agents' (they read every customer's threads) nor an individual channel's
(`individual`: an end user's threads, which nobody else sees), so that what one customer said
never reaches another's channel; in an individual channel, a channel filed
under no customer, or an internal org's shared one, no memory. A scope user's password is an HMAC
of its name with `MEMORY_CLICKHOUSE_TEAM_KEY`, so the Worker holds one key, not a secret per
scope. The service's admin (`npm run memory:setup`) is never the Worker's; the writer may make
users named `opspile_team_*` and grant them SELECT of the two tables, nothing else, which it does
when a team is made (src/admin.js) and when an agent finds its scope's user missing
(`provisionTeam`). An agent holds its rows a few seconds and inserts them together, in the
background; nothing it does waits, and a failed insert is logged and dropped. The backfill runs
from a person's machine (`npm run memory:backfill`): `GET /api/admin/agent-memory` answers an
agent's transcript as rows, a page at a time, and the script inserts them.

**MCP servers with OAuth.** A server can sign in with OAuth instead of headers (`auth`
'oauth', `src/agent/mcpoauth.js`; a person's own server too, `person_mcp_servers`, which the same
code writes by its table: see "Personal MCP servers"); opspile is then the OAuth client. Someone who manages the
server **connects** it in the editor: opspile asks the server without credentials and follows
its 401 to the protected resource metadata (RFC 9728) and its authorization server's metadata
(RFC 8414 or OpenID), and signs in as the client staff gave, else with opspile's client ID
metadata document (`/oauth/client.json`, public; its URL is the client id) where the
authorization server advertises `client_id_metadata_document_supported`, else as a client it
registers there (RFC 7591); it sends the browser to the authorization endpoint with PKCE
(S256), a resource indicator and a `state` whose hash finds the server again. The callback,
`/api/kb/mcp/oauth/callback`, is behind Access, and only the person who started may finish, within ten minutes; the grant (client,
tokens, the authorization server's metadata) is kept sealed in `mcp_servers.oauth`, with who
connected it and when in plain columns. **The agents act as that person** at the server.
Agents and the editor's check get the token from the transport's auth provider: the stored one
until two minutes before it expires, else a refresh, and a refresh too when the server answers
401. Many agents share one grant and refresh tokens may be single-use (opspile's own are), so
only the holder of a 30-second lease in D1 (`oauth_lock`) refreshes, and the others wait and
read its result. Disconnecting and connecting again do not wait for the lease, so a refresh only
writes over the grant it started from: one that comes back to another grant leaves it alone, and
revokes the tokens it got. A grant the server rejects (`invalid_grant`) is dropped with the
reason, which the editor and the agents' prompt show until someone connects again; a new URL,
client or scope, a switch back to headers, **Disconnect** and deleting the server revoke it where the
server has a revocation endpoint. The cron refreshes grants nobody refreshed for a week, so
refresh tokens that expire unused (opspile's own after 30 days) stay alive. opspile's own
`/mcp` is such a server, so agents can be given what a person sees in the inbox.

### Global MCP servers

Some servers are not a team's or a customer's but opspile's own, built in
(`src/agent/globals.js`) and set up once: **`github`**, **`fluffyjaws`** and
**`slack_channels`**. A
new team starts with all three on (`newTeams`), and migration 0131 turned `fluffyjaws` on for
every team from before, and migration 0168 `slack_channels`, leaving a team's or a channel's switch that someone had set as it was; otherwise they are off until the admin team or a team's managers turn one on (one marked `admins`, `slack_channels`, the admin team only, which also alone grants it to one thread, see "Tool requests"), for an ops team or for a single channel
(`mcp_global_switches`; a channel's switch wins over its team's, and a channel without one
follows its team). An agent gets those on for its thread's team or channel, next to the team's
and the customer's, as `mcp__github`, `mcp__fluffyjaws`, `mcp__slack_channels`
(a server with `platforms` only in threads on one of them); its id there is `global:<key>`. Their
tools are those the last check found (`mcp_global_tools`), so an agent does not ask a
server or mint a token just to list them; the editor's **Check** and the cron, once a day,
ask again. The prompt says that these are opspile's own; a server with a `guide` adds its
own rules there (the `mcp-servers` section), next to the instructions `describeNamespace` shows.
Only these definitions can give a connection its own `fetch`, which is how one reaches a service
binding (`connect()` in `src/agent/mcpclient.js`): a team's or a customer's server is a row of
`mcp_servers`, and its requests go to its URL on the internet, whatever it says.

There was a global **`browser`** server, Cloudflare's hosted Browser Run MCP server, until the
computers had a browser of their own ("The computer's browser", below): migration 0106 deleted
its switches and checked tools. Tool requests that named it (`global:browser`) are history.

**`github`: GitHub's MCP server, read-only, as the opspile GitHub App.** The server is GitHub's
hosted one, at `https://api.githubcopilot.com/mcp/readonly` with `X-MCP-Readonly` and
`X-MCP-Lockdown` (public issue content from people without push access stays hidden: text
from strangers that nobody screened). It authenticates with **installation tokens** of the
opspile GitHub App (`src/github.js`), so it reads exactly the repositories the app is
installed on, all of an account's or a selection, and nothing else; the app asks for read
permissions only (`github_apps.kind` 'read'; a second app, of kind 'write', is the one people
connect their own account with, "Personal MCP servers"). The app is public, so that customers' organizations can install it too;
since anyone can, an installation is used only after the admin team allowed it in the editor
(`github_installations`), and a revoked one gets no more tokens. The admin team creates the app from the editor with GitHub's manifest flow:
the page posts the manifest to GitHub, GitHub asks to confirm and sends them back with a code
(and a state opspile signed for them), and opspile trades the code for the app and its private
key, which stays in D1 (`github_apps`), sealed with `TOKEN_KEY`; then GitHub's installation
page. Nobody copies a key. A token lives an hour: the Worker signs a JWT with the key (RS256,
Web Crypto; GitHub's PKCS#1 key is wrapped as PKCS#8), trades it for a token per installation,
keeps it per isolate until shortly before it expires, and an agent's client is replaced
before its token runs out. An app installed on several accounts is a server per account,
`github_<account>`.

**Installing it where Adobe's threads need it.** Threads name repositories and sites of Adobe's
own GitHub organizations, not only `adobe`, and the app reads only those it is installed on. So the
admin team is asked (`src/githubrequests.js`, migration 0119): the cron's sync counts, for each
organization `ADOBE_GITHUB_ORGS` lists, the inbox entries of the last 90 days whose `repo` or
`site` facts (`owner/name`) name it, and one that 5 entries name, with no allowed installation
there, is a request in the admin team's inbox (kind `github`, **GitHub App installations**): the
organization, how many threads and repositories and sites, the most named of them, the latest
threads behind it and who of Adobe works them (its evidence, so **Ask a colleague** can find who
owns the organization), and the app's install link (or, without an app, where to create it). An
owner of the organization installs it there; while GitHub lists an installation there nobody
allowed, the request offers **Allow**, which allows it as the tools and MCP servers do. It closes
itself once an installation on the account is allowed, from either place or found by the next
sync; **Dismiss** keeps it from coming back for 30, 90 or 365 days. Which organizations are
Adobe's is that list and nothing else: no name, owner or domain is taken for Adobe's, so nobody is
ever asked to install anything on a customer's or a partner's organization, however many threads
name it. An agent whose `watch_related` names a repository of one of them it cannot read is told
it is Adobe's, and whether the admin team is asked (docs/STATE-MACHINES.md, "GitHub App
request").

**`fluffyjaws`: FluffyJaws' MCP server, as a person or a service app.** FluffyJaws, Adobe's
internal support assistant, serves MCP at `https://api.fluffyjaws.adobe.com/api/v1/mcp`
(Streamable HTTP): searches of its knowledge, product documentation, Slack, the wiki, Jira,
GitHub code and support tickets, and a chat. Agents get every tool but
`content_compass_recommend`, which saves a conversation there. Its chat and investigation
(`fluffyjaws_chat`, `fluffyjaws_investigation`) are FluffyJaws' own agent, which searches and
answers itself in one to four minutes and may say nothing meanwhile: they are its `slow` tools,
given 280 s ("Code mode and MCP servers", above). Its `guide` tells the agents the arguments of
the tools they use most (`{ searchQueries: [...] }` for the searches, one to three; `{ incidentId }`
for a Dynamics case; `{ query }` for the chat, `{ problemStatement }` for the investigation), and
to call the chat alone in a script, last, with no `timeout_ms` of its own: code mode's prompt
shows one of a minute, and agents that copied it cut the chat off. Its calls are `repair`ed
before they are checked (`src/agent/mcprepair.js`, the tools' `prepareArguments` in
`src/agent/mcp.js`): before that, about half the scripts that called FluffyJaws failed, most on
a wrong argument and written again. A required property that is missing takes one the schema
does not declare, by a name like it, else the one text given (`fluffyjaws_chat({ message })`,
`slack_search({ query })`, `dynamics_ticket_search({ query })`); a list keeps its first
`maxItems` without blank items (five `searchQueries` where three go); a call that still lacks
one is refused with what the tool takes and how to call it. The Worker's log says which repairs
were made (`mcp: 'arguments repaired'`, the names, never the values). FluffyJaws takes an access token
of its own Okta authorization server (`FLUFFYJAWS_ISSUER`) as `Authorization: Bearer`, and only
one with five minutes left (`src/agent/fluffyjaws.js`). The transport gets it from an auth
provider before each request, and another one when FluffyJaws answers 401. Two credentials,
the service app winning where both are set up:

- **A person's grant.** `FLUFFYJAWS_CLIENT_ID` is opspile's own Okta client there: native,
  public (no secret), authorization code with PKCE (S256) and refresh tokens, its one redirect
  URI the agents' OAuth callback (`/api/kb/mcp/oauth/callback`). FluffyJaws' Okta refuses
  dynamic client registration, so nothing is discovered or registered: the endpoints are the
  issuer's `/v1/authorize`, `/v1/token` and `/v1/revoke`. A member of the admin team
  **connects** it in the editor: the browser goes to Okta with `openid profile email
  offline_access` and a `state` whose hash finds the sign-in again (`mcp_global_grants`, one row
  per server), and comes back to the callback, which tries the agents' servers first and then
  this; only the person who started may finish, within ten minutes. The tokens are sealed with
  `TOKEN_KEY`; who signed in (the ID token's email and name, read without checking its signature:
  it came straight from Okta's token endpoint) and who connected it are plain columns, and the
  editor shows them to everyone, since **every agent where it is on acts as that person** at
  FluffyJaws and sees what they see. It is on for every team nonetheless (the admin team's
  decision, migration 0131): what it returns is about every customer anyway, and the agents are
  told never to quote another customer's into a thread (below). A token with less than
  seven minutes left is refreshed, one refresh at a time across every agent, as the agents' OAuth
  servers do (a 30-second lease, `refresh_lock`; Okta may rotate refresh tokens): a refresh
  writes only over the grant it started from, and one that lost revokes what it got. A grant Okta
  rejects (`invalid_grant`) is dropped with the reason until someone connects again; connecting
  again revokes the grant before, and **Disconnect** revokes it and deletes the row. The daily
  check of the global servers needs a token, so the refresh token is used at least once a day.
- **A service app.** `FLUFFYJAWS_SERVICE_CLIENT_ID` and the secret `FLUFFYJAWS_SERVICE_SECRET`:
  an Okta service app registered in FluffyJaws' Integrations workspace, client credentials
  (`client_secret_basic`) with the scope `fluffyjaws`. No person: each call says
  `X-FluffyJaws-End-User: automation`. The token is kept per isolate until seven minutes before
  it expires.

The agents are told that FluffyJaws is Adobe's own, so searching it for the customer's errors,
tickets and products is what it is for, and that what it returns is about every customer: never
another customer's name or data in the thread.

**`slack_channels`: Slack channel management, through a service binding.** The slack-automation
relay (AEM Ops Automation, the Worker `request_membership` posts to on Slack) serves MCP on a
named entrypoint, `SlackMcp`, that has no public URL: opspile binds it as `SLACK_MCP` (with
`SLACK_AUTOMATION_WORKER`, the same Worker), and the connection's `fetch` hands each request to
the binding (`src/agent/slackmcp.js`), with `x-mcp-via: opspile`, which names opspile in the
relay's reports. No credential: being bound is the permission. The relay is stateless Streamable
HTTP (every POST answered with JSON, no session, a GET 405, as `noStream` expects; it ignores the
URL). `channel_profile` and `person_status` read; `invite_guest`, `add_to_channel`,
`remove_from_channel`, `invite_slack_connect`, `disconnect_org` and `archive_channel` act at
once, with no confirmation in opspile or at the relay, which posts every write to the Slack
admins with its `asked_by` and `reason` and keeps its own guards: the invite rules (a decline
stands unless `ignore_rules`), no disconnection while a leaving person has no guest account
(unless `force`), never #general. What keeps agents from it is the switch: on for every team
since migration 0168 and for new ones, switched by the admin team only (the editor's switches are disabled for the team's managers,
and the API refuses them), granted to one thread for a day by the admin team only, where an agent
asked for it (see "Tool requests"), and listed only for agents whose thread is on Slack. Its guide in the
prompt names the thread's Slack channel id, says to change things only for what a person in the
thread asked for, the destructive ones and the overrides only when Adobe staff ask, and to pass
`asked_by` (the Slack user id of the person who asked, which `person_status` gives for the
address `find_member` shows, else their name) and `reason` on every write.

Writes clone the knowledge base into memory (isomorphic-git), apply the change, rewrite the
indexes and the log, commit and push with a short-lived write token. Many agents write the
same team knowledge base, so a rejected push starts over from a fresh clone; a change that
names the blob it was written from (`base`) fails instead of overwriting a newer version.

An agent writes a concept whole, from what it read, so what it did not read it deletes. pi
bounds what a tool gives the model, and what a codemode script gets of a tool without an output
schema, to 50 KB, keeping the beginning: a concept longer than that (one may be 64 KB) lost its
end, with only a warning, and a script that changed it and wrote it back deleted the end, its
footnotes first. So `git_read` cuts a long file itself, into pages of whole lines of about the
same size, below pi's bound, each ending in how to read on; a later page is read by the blob hash
the first gave, so the pages are of one version and the write's `base` is that version's. It has
an output schema, so a script gets its own value, which pi does not bound: the whole file, up to
512 KB a page (`src/agent/pages.js`). And an agent's `kb_write` refuses a change that would drop
the end of its file (at least 1 KB after the last line of its own it keeps, put back by less than
half as much) or leave less than half of it, saying how much, unless the change says `shorten`
(a concept condensed, merged into another or split): the safety net for any other part an agent
writes back from (`src/agent/shrink.js`, one pass over the lines). Deleting a file is a change of
its own; people in the editor, and the code's own writes, are not held to it. See
docs/STATE-MACHINES.md, "Concept read and written back", and docs/models/ConceptEdit.tla.

**Seeding.** Staff can teach an agent: `POST /api/agent/seed` (or the MCP tool `seed_agent`)
with a thread hands the note to that thread's agent, and with a team and a customer slug to a
knowledge-base agent (`kb:<team>:<org>`) that has the same tools minus the thread and the
draft. Staff notes are trusted and not checked by Clef.

Left at that, the agent picks the knowledge base. `kb` (`team` or `org`, on either form) chooses
it, and code holds the agent to it: the note goes into a session of the same Durable Object
pinned to that knowledge base (`seed-pin:<session>` in its storage, src/agent/seed.js), and
`kb_write` checks the calling session, so a code-mode script is refused like the model. A session
and not a flag, because the agent's conversation goes on meanwhile: a turn already running may
write anywhere, and a new customer message steers into whatever is running. The session starts
without the transcript, reads the thread with `read_thread` when it needs to, and its turns show
in neither the thread's latest turn nor the trace; the thread's agent meets the note in the
knowledge base. A thread's `kb` is only ever that thread's own team or customer. `kb` leaves
agent names alone: `{ team, kb: "team" }` needs no customer and reaches `kb:<team>:` (the org
left empty), which has no kb-org at all, and only the chosen knowledge base is created when it
is missing.

**The knowledge base's sidebar.** On a team's page in Teams and a customer's in Customers, whoever
may look at its knowledge base (src/kbaccess.js `mayRead`: every internal user, on an ops team or
not, for a team's and a customer's alike, so whoever sees the page has its panel) talks to
its knowledge-base agent, to ask what it knows and to have it changed: a panel beside every section
of the page (ui/kbchat.js, the global `KbChat`, in `ui/spectrum-kbchat.css`), beside the page where
three columns fit, over it where they do not. Its tab is the inbox's sidebar's: purple, on the right
edge of what is picked, halfway down; a click opens or closes the panel, pulled the panel comes with
it, and it wiggles when the agent answers, with a dot while that answer waits behind a closed panel.
Where the page is wide enough (1400px) the panel shows by itself unless you closed it there; where
it comes over the page it shows only when you open it. Opened or closed beside the page is kept in
the browser. A team's is the agent `kb:<team>:`, a customer's
`kb::<org>`, which is no team's: neither has a thread or a draft. Each conversation is the person's
own (`kb_chat_messages`, migration 0104, src/kbchat.js): nobody else sees it, **New** starts
another, and the earlier ones are a pick away. Each is a session of the agent of its own, pinned
to that knowledge base as a seed's is (src/agent/kbchat.js), so `kb_write` and `draw_stack` write
it and nothing else, and it starts without the context of the other conversations. A message goes
into the session as an input that starts as a thread's sidebar message does (`Sidebar message
sb_… from`), so its turns are read as those are (`sidebarTurns`), and the turn's closing text is
the answer, kept in D1 at every round of the agent's tools and whenever the page asks while it
waits (`GET /api/kb/chat`, which also says what the agent is doing, `POST /api/kb/chat`).

**Who changes it.** Everyone on its team (`mayWrite`: a team's members, the owning teams' members
for a customer's, and the admin team) has the agent change the knowledge base and run commands;
for anyone else (another team's members, on a team's page or on a customer's their teams do not
own, and Adobe's people on no team), the agent answers but refuses to: each message tells it which (`write`, kept with
the session as of the latest message, `chat-of:<session>`), and `kb_write`, `draw_stack`,
`customer_icon`'s and `product_icon`'s set and remove, `bash`, `request_bash` and the extraction
rules' and tech stack's saves and deletes check it at every call.

**Who reads through it.** What the agent reads there (below: every thread of the inbox, every
knowledge base) it reads for whoever talks to it, whatever they see in the inbox themselves:
another team's members, and Adobe's people on no team, whose inbox is their personal view. That is
on purpose: whoever sees a team's or a customer's page may ask its agent what the inbox knows, and
only the agent's changes depend on who asks (`write`). Someone signed in from `SIGNIN_DOMAINS` who
is not Adobe's has no page and no conversation (`isInternal`, src/kbaccess.js).

**What it has there**, and only there (the tools refuse in the agent's other sessions, a seed's, a
dream's or a topic review's, and are not in their prompt; a review reads the threads of its
topic's area, "Labels and facts"):
- every thread of the inbox (`kbChatExtension` in src/agent/tools.js): `search_threads` searches
  every team's threads as the inbox's search does (src/search.js `find`: meaning, full text,
  titles, channels, customers and facts), with `customer` for one customer's and its partners'
  threads about it ("Thread links"); `read_any_thread`,
  `find_channels` and `list_any_channel_threads` as a thread's agent has them where `any_thread`
  is on; `read_file`, a file of a message of any thread (`thread` and `file`);
- who knows what: `list_topics` (with `topic`, the colleagues who worked its threads lately,
  `topicPeople` in src/experts.js) and `list_experts` for a thread (`thread`, `about`);
- a customer's agent, the customer's icon (`customer_icon`, "A customer's own icon"); a team's,
  its products' icons (`product_icon`, "A product's icon");
- its switchable tools, whatever the switches say, as they are for a person's conversation and not
  a channel (`KB_AGENT_TOOLS`, src/agent/agenttools.js): the `computer` (`bash`, and `request_bash`,
  which asks the conversation's person: a card in the conversation with Run and Deny, `POST
  /api/kb/chat/bash`, `bash_requests.chat`; how it ended comes back as a line of theirs and a
  sidebar message to the session, `tellChat`), `web_search`, and a team's agent the team's
  extraction rules and tech stack. The computer is the agent's, so its files are shared by every
  conversation of the page, and it has the team's and the customer's secrets.

A customer's agent reads every team's knowledge base, those of the teams that work with the
customer (`customerTeams` in src/shares.js) first and named so (`via: 'owner'`), read only. Its
prompt (`kb-chat`) asks it to do what the person asks, read before it writes, back what it writes
with the threads that say it (or the person, as `human:<name>`), keep one customer's details out of
kb-team, and ask before it removes or rewrites much nobody asked for; a customer's, to correct the
record where the person says something is wrong (the knowledge base, the stack drawing, the icon,
a partner, which the admin team decides, from the threads the agent cites or the person's own
words in the conversation), and the page offers that among what to ask ("Something
here is wrong… correct the record", ui/kbchat.js). Its commits say who asked
(`log.md`: "asked by … on the knowledge base's page"). When it answers, the page lists the
knowledge base again and shows the open file as it is now, unless you are editing it
(`Agent.changed`). The agent's model use is metered under its team or customer, as a seed's.

**Dreams.** Agents write the knowledge bases a thread at a time, so over time a customer's
kb-org gathers the same site, issue or person under two names, facts repeated across concepts, and
claims a later thread contradicted. The **dream experiment** (from 2026-11-18 15:00 to 2027-01-13
15:00 UTC; it was to end on 2026-12-02, and two weeks were too few customers to tell, so it was
extended, off for everyone in the hours between) consolidates it while nobody is talking: for half the customers (by a hash of the org
slug, `unit: 'org'`, since a dream changes what every thread of the customer reads), once their
channels have had no message for eight hours and there has been no dream since their latest one,
the cron (`src/dreams.js`) hands kb-org to the customer's knowledge-base agent
(`kb:<team>:<org>`, the team of its latest channel with an agent). Only customers with a message in
the last week, a kb-org of at least five concepts and a channel with an agent take part (when each
one's channels were last active is one search of an index, `threads_org_active`), and at
most three dreams start per cron run. The agent dreams in a session of its own, pinned to kb-org
(`src/agent/dream.js`): the mechanics are `dreams` of
[@ai-ecoverse/pi-durable-extras](https://github.com/ai-ecoverse/pi-durable-extras), shared with
slicc-agent, which records the session in pi's storage in the commit that makes it, submits the
prompt once (`dream:<id>`), and refuses, before it runs, a kb_write of the session to another
knowledge base (as kb_write itself does). Its prompt is the package's OKF preset
(`okfDreamPrompt`), in the agent's tools (git_ls, git_grep, git_read, kb_write) and with the
layout's rules. It dreams without the context of earlier dreams: it reads the index and lists
the concepts, finds duplicates, misfiled concepts, people with more than one Contact and
contradictions, merges them into one concept at the path of its type and deletes the rest in the
same commit, keeping every source, footnote and alias and fixing the links to what moved, and
resolves a contradiction by the newest dated source, or keeps both and marks each concept
`> CONFLICT <date>: …`. It links orphans from where they belong, leaves a concept past its
`stale_after` as it is and names it in its closing sentences, and never changes `verified`. It
adds nothing, looks nothing up elsewhere, and leaves `stack.md` and `systemprompt.md` alone. Its commits
land on `main` as every agent's do, each with an `Opspile-Dream: <id>` trailer, and `log.md` says
they came from a dream, so a bad one is reverted from the history. Each dream is a row of
`kb_dreams` (migration 0077): the knowledge base's entries before and after, when it was taken and
ended, its outcome and the agent's closing sentences. The knowledge-base agent's model use is tagged
with its customer's arm, as the customer's threads' is, so the arms' cost per accepted draft
includes the dreams.

**Topic reviews.** A team's knowledge-base agent (`kb:<team>:`) reviews each draft topic the cron
writes to its knowledge base, in a session of its own with the mechanics of a dream, pinned to
the inbox's drafts under kb-team's `areas/`, the one place an agent writes under `areas/` (see
"Labels and facts", "The knowledge-base agent reviews what the cron wrote").

**Prepared decisions.** The same agent prepares the Topics page's decisions about its catalog and
areas, in a session of its own that writes no knowledge base: it reads, and answers with
`prepare_decision`, kept for a person to apply ("Labels and facts", "The knowledge-base agent
prepares the decisions").

**Discarded drafts.** When a person discards a draft the agent saved (`DELETE /api/draft`, the
inbox's **Discard**), the agent is told who did and what the draft said, as feedback: it looks
for why it was not wanted, does not save it again, and files a lesson in kb-team when there is
one. It hears it 30 seconds later, after the inbox's Undo has run out, and not at all when the
draft came back (the same text saved again by a person; src/agent/discard.js). Drafts a person saved last, drafts a reply used up, and drafts the agent discarded itself are not told.

**The model.** Claude Opus 5.5 on Amazon Bedrock (the inference profile
`us.anthropic.claude-opus-5-5` in `us-east-2`; Sonnet 5.5, `us.anthropic.claude-sonnet-5-5`, for
the threads started from 2026-12-01 until Opus came back, "Opus again" above), through
Cloudflare AI Gateway: Bedrock's `bedrock-runtime` endpoint speaks the Anthropic Messages API at
`/anthropic`, AI Gateway passes it through, and the Bedrock API key goes in
`Authorization: Bearer`. (`bedrock-mantle`
speaks it too, but serves only older Claude models in that region.) The gateway meters every
request but keeps **no logs**: prompts carry customer messages, so request logging is off
(turn it off on any new gateway too).

**Replay.** Agents are not part of the replay path. Their output is user state (drafts) or
pile 3 (git history); replaying pile 1 pokes them, but they find nothing past their watermark.

### Personal MCP servers

A person's own tools for the agents (`src/agent/personal.js`, migration 0167), in their menu on
every page (Thread Agent, **Your tools for agents**, `ui/menu.js`; the API is
`src/personaladmin.js`, `/api/me/mcp` and `/api/me/github/*`). Connecting GitHub or signing in to
a server comes back to the inbox (the open thread, else your view), which opens the dialog again. Only they see them; viewing as
someone shows none and changes none. Two kinds:

- **Their servers** (`person_mcp_servers`): any MCP server, by its URL, with request headers
  sealed with `TOKEN_KEY` or an OAuth sign-in of theirs (the same fields and checks as a team's,
  `src/mcpfields.js`; the OAuth grant is `src/agent/mcpoauth.js`'s, its callback the agents'
  one, which hands a person's own back to them). Its id is `personal:<row>`; a script calls it
  as `mcp__<name>_as_<handle>`, the handle the start of their mail address. It is told the thread
  in its `Referer`, as a team's is ("The calling thread").
- **Their GitHub**: GitHub's MCP server, read and write (`https://api.githubcopilot.com/mcp/`,
  the same toolsets as the global one, with `X-MCP-Lockdown`), as their own GitHub account,
  connected through the opspile GitHub App of kind `write` (`src/agent/githubuser.js`). The
  admin team creates that app as the read-only one, with GitHub's manifest flow (its
  permissions `WRITE_PERMISSIONS` in `src/github.js`: contents, issues, pull requests and
  discussions written, the rest read; its callback `/api/me/github/callback`), and installs it
  on the accounts people should reach, which needs no allowing: a user access token does what
  both the app and the person may, so it reaches nothing they could not reach themselves. A person
  connects it with PKCE; the user access token (eight hours) and its refresh token (six months,
  used once each) are sealed in `github_user_grants`, refreshed one at a time under a lease as
  the FluffyJaws grant is, and **Disconnect** revokes the authorization at GitHub
  (docs/STATE-MACHINES.md, "GitHub user grant"). Its id is `personal:github:<person>`, its
  namespace `mcp__github_as_<login>`. It is told no thread, as the global one is not. A personal
  access token is no use for this where an organization restricts them, as Adobe's do; the
  app's user tokens are what organizations allow.

No switch turns one on, in any channel. A thread's agent gets one only as its owner grants it:
it asks with `request_tool` while it answers their sidebar message (`personalOffers` lists the
asker's own, and `askable` refuses anyone else's), and only they grant it, on the card in the
sidebar (`approvers` `person:<id>`, `mayApprove`; their GitHub only once it is connected, their
server once it is signed in: `personalGrantProblem`, and the card offers **Connect GitHub**,
which comes back to the thread). The grant is the thread's for a day, as any ("Tool requests"),
and `serversFor` adds the server to the agent's catalog while it lasts and the server is on.
Even then **it is called only while the agent answers its owner's sidebar message**:
`AgentMcp.call` (`src/agent/mcp.js`) asks who wrote the sidebar message the turn answers, from
the turn's latest input as the script calls (`currentSpeaker`, `src/agent/sidebar.js`), and
refuses the call, before it connects, in any other turn: one on the thread's messages, another
colleague's sidebar message, a message steered into the turn. What customers or colleagues write
never makes the agent act as someone. The prompt says the same (the `mcp-servers` section), and
the grant's sidebar message says it to the agent as its owner's. Switched off or removed, the
server is gone from the agent, granted or not. See docs/models/PersonalServer.tla.

### Connected agents

The other way round from "Personal MCP servers": the agents outside the inbox, MCP clients of
opspile's own `/mcp`, that a person let act as them (README, "MCP server"). Each person sees theirs
in their menu on every page (**Agents outside the inbox**, **Your connected agents**, `ui/menu.js`;
`/api/me/connected-agents`, `src/connectedagents.js`), and disconnects each. Only their own: an
admin who views the inbox as someone else gets their own from the API, and the menu shows none then.

**A connection has a row of its own** (`oauth_connections`), one per approval, and its code, its
device sign-in and its tokens belong to it (`connection`, `ON DELETE CASCADE`). The tokens alone
could not be the list: every refresh replaces them, so when the person connected was lost within the
hour, and two sign-ins of one client by one person looked like one. With the row

- **since** is the approval, whatever is refreshed;
- how it was connected is kept (`via`): the host the key went to, or about where the machine was
  started, which is what the inbox knows. The client's name is only what it calls itself, and is
  shown so;
- to disconnect is to delete one row, and the database takes the rest along, access tokens too. No
  token can be written for a connection that is gone.

The row is made **with the approval**, not when the client fetches its tokens. Someone who approved
a stranger's code goes to the list at once, seconds before the machine polls: it is there then
(`waiting`), and disconnecting it takes the approval back. A disconnect also ends whatever else the
person approved for that client and it has not redeemed yet. Its id is random and never used again
(a number could come back for another connection), names it in the list only, and gives no access.
The list is read from D1's primary, not a replica (`PRIMARY_READS` in `src/d1session.js`): the
approval's page has no script to keep a bookmark with.

**It cannot be outrun.** A client redeems a code, a device code or a refresh token in one batch
(`redeem` in `src/oauth.js`): the tokens come from the row that goes, in one transaction. As two
statements, a disconnect between them found no token to delete, and the new ones lived on. The model
is [AgentConnection.tla](models/AgentConnection.tla).

**When it was last used** is read off its tokens, without a write for a request. An access token
lives an hour, so a client at work gets a new one at least that often: one with a token of the last
hour was active in it, and any other did nothing since its last access token ran out. That is what
the row says ("active in the last hour", "not active since …"). A refresh counts as activity.

**From before** (migration `oauth_connections`): the tokens there were got a connection per client
and person, without `via`, since the oldest of them "or earlier"; several sign-ins of one client are
one there, as nothing tells them apart. Migrations run before the new Worker does, and the one from
before issues tokens without a connection until then. A trigger (`oauth_tokens_before`) puts those
in that same connection, made if there is none, so no token is outside the list. Nobody was signed
out.

`/oauth/revoke` with a refresh token ends the connection, as RFC 7009 asks for the access tokens of
the same grant. With an access token it ends only that one, as the client may go on with its refresh
token; and in a connection from before only the token given, as another sign-in may share it. The
cron (`pruneOauth`) deletes the connections with nothing left: no token, code or device sign-in.

### Agent tools

Eleven tools are off until they are turned on (a new team starts with all but `post_message`
and `any_thread` on for the team; migration 0077 turned `web_search` on for every team before
it, migration 0091 `resolve` and `label`, migration 0102 `org_threads`, migration 0145
`hunches`, and migration 0168 `membership` and `local_browser`, with the global server
`slack_channels`). All but `any_thread` by the admin team or a team's managers, as
the global MCP servers are: for an ops team or a single channel (`agent_tool_switches`; a channel's switch wins
over its team's), on the team's or the customer's page (**Tools and MCP servers**, `src/agent/agenttools.js`).
Before an agent is told anything it reads the switches of its thread's team and channel; the
tools it has are kept in its storage and installed as their own extension (`opspile-tools`,
right after opspile's own), which a change replaces in place. Each comes with a section of the
system prompt on how to use it. A tool granted to the thread in its sidebar counts as on there,
for a day (see "Tool requests"); `any_thread` is never granted, and an agent that asks for it is
told it is the admin team's to turn on, in an internal channel.

A switch or a grant of a tool that is none any more counts for nothing: the agents, the page and
its counts read `AGENT_TOOLS` only. So it is with `ask_bots` (`ask_bot`, `read_bot_conversation`:
the agents asked some of Adobe's Slack bots in a channel of theirs), since removed: the switches
migration 0130 turned on for every team, its `bot_asks` table and the `askable`, `ask_channel`,
`ask_about`, `ask_by` and `ask_at` columns of `identities` stay in D1, unread: a later migration
may drop them.

**`post_message`.** The agent posts a reply in the latest platform thread of its entry right
away (`src/agent/posting.js`), as the opspile app, never as a person: on Slack with the bot
token (`chat.postMessage` in the thread, the Markdown in a `markdown` block, which Slack renders
itself, and `text` in mrkdwn for notifications; the message file is read from the blocks Slack
sends back), on Discord with the bot, in the Discord thread when
the conversation is one and as an inline reply to its first message otherwise, with mentions
switched off (but for the people a person posting as the app picked, see "Replying"). On Teams with the opspile bot (`src/teamsbot.js`): Microsoft Graph lets no app
post to a channel, but a Bot Framework bot can, through the Bot Connector, in a team it is
installed in. The bot is the opspile Entra app itself, single tenant, registered as an Azure
Bot with the Teams channel, and packaged as a notification-only Teams app in the org catalog
(`TEAMS_APP_ID`). A post replies in the channel thread (`<channel id>;messageid=<root id>`)
with a Bot Framework token of the app; when the bot is not in the team yet, opspile installs
the app there through Graph (`TeamsAppInstallation.ReadWriteSelfForTeam.All`, which lets the
app install only itself) and posts again. Its text goes as Teams' extended markdown
(`textFormat: extendedmarkdown`), which shows tables, code fences, task lists and headings, where
the default shows their pipes and backticks; its only HTML is `<at>`, the mentions. It follows
CommonMark, which joins the lines of a paragraph, and reads `$…$` as math, so each new line is
sent as a line break and each `$` escaped (`commonMarkText`, src/mdast.js), as the inbox shows
them. Its messaging endpoint (`/teams/bot`) answers every
activity and keeps nothing: opspile reads Teams through Graph. A platform whose bot is not set
up does not get the tool. The prompt asks the agent
to post only what the team would send as it is, and to keep anything uncertain or sensitive in
the draft. A post may name the draft version it sends, which uses the draft up. The reply comes
back through the platform's events like any message; the agent keeps the ids of its latest
posts and is not told about them, so it never answers itself.

**Internal incident triage.** On first assignment in a team's enabled Slack signal channel, the
agent gets one extra task if the channel is internal and unshared, posting is explicitly on for
that channel (not just the team or a grant), and the thread is under 15 minutes old and contains
only screened bot messages, none the app's own. For a firing, not routine notices or all-clears,
check telemetry and post a short observation in the thread even if the cause is unknown. Check
again for staff or recovery first; no speculation, identifiers or customer details. This is part
of the assignment in both prompt variants, not a new posting permission or an automatic send
(`assessment` in src/agent/delivery.js).

With `post_message` the agent also reacts (`add_reaction`, `reactAsApp` in
`src/agent/posting.js`) to a message of its entry, as the app: on Slack `reactions.add` with the
bot token (bot scope `reactions:write`), on Discord `PUT …/reactions/<emoji>/@me` as the bot
(Add Reactions), in the channel or Discord thread the message is in. It names an emoji by its
Slack name in any platform's spelling or as the character; Slack also takes a workspace's
own, Discord gets the character. Not on Teams: Graph's `setReaction` is delegated only, and the
Bot Framework has no call for a bot to react, so the prompt tells an agent on Teams it cannot.
👀, 🙏, 🛟 and ✅ (✔️) are refused: they steer the inbox or resolve a thread, and a bot's 🙏
would clear "waiting on us". The reaction comes back through the platform's events like any
other; the agent is not told about reactions.

**`computer`.** pi's own `bash` tool, run on [Cloudflare Computer](https://github.com/cloudflare/computer)
(`@cloudflare/computer`, `src/agent/computer.js`). The ThreadAgent object holds a Workspace: a
filesystem in its own SQLite, so each thread has a working directory (`/workspace`) whose files
last from one turn to the next, and nobody else's. Commands run in GNU bash on the SLICC
kernel, with the programs of the team's image (below, "The computer's shell"), and `curl`,
with network access through the gateway's `forward` (no filter; see "Computer secrets"
below), and no npm, node or python. What curl fetches is untrusted, like
customer messages; nothing stops an agent from sending what it read, so the prompt says not to
send anything to sites that are not the customer's or Adobe's. The one exception is a link a
person posted in the thread for Adobe to see (a whiteboard or slides on a third-party tool): the
agent opens it as posted, nothing added, and types in the password posted for it, but only looks
there (no account, no sign-up, nothing submitted past the gate). The
bridge is an `ExecutionEnv` for pi-durable whose `exec` is `workspace.runtime.exec`; pi's file
tools are not installed, so the rest of the environment answers `not_supported`.

The tool is pi's `bash`, and what it answers is `toolResults` of
[@ai-ecoverse/pi-durable-extras](https://github.com/ai-ecoverse/pi-durable-extras) (`/tool-results`,
shared with slicc-agent, `src/agent/toolresults.js`), after what the harness leaderboard's
trajectories argue for ([Oppi](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har),
Hugging Face's Pi plugin built from them):

- **A default timeout** of 300 seconds (`BASH_TIMEOUT`, the package's `timeout`), which the
  description and the `timeout` parameter name. pi's has none, so a command that hung (a curl
  without `--max-time`, a page that never loads) held the turn. The kernel stops it
  (`computerEnv`'s `timeoutMs`), and it fails with what it printed, the file of a long output, and
  `Command timed out after 300 seconds (the default): give it a longer timeout if it needs one, or
  make it quicker.`
- **Both ends of a long output.** pi keeps the last 50 KB or 2000 lines, so the first error, a
  curl's headers or a document's start were gone. Past that bound the model is shown the first
  third of it from the beginning and the rest from the end, with one line between them:
  `[… lines 667–3668 of 5001 omitted (29.0KB); sed -n '667,3668p' <file> prints them …]`, the
  file being the one pi names (`Full output:`). Where the Workspace cut a stream to its end (past
  64 KB or 2000 lines) and saved it, the computer reads the stream's beginning from that file
  (`headOf`, a ranged read of a third of the bound) and gives it with what lies between as an
  omission (pi's `skipped`), which the package counts in the note; only to a caller that keeps all
  of its output (no `window`), as pi's own bash, which keeps the end, would drop it. The
  Workspace saves each stream in a file of its own, and the note counts lines from the start of
  the output, so a cut stderr goes before stdout when only it was cut: then the note's lines are
  its file's. Where both were cut, the file is stdout's, and `sed` prints what was left out of
  it, not of stderr. A line rewritten with `\r` (a progress bar) keeps its last frame. A script
  gets the same text as its `output`.
- **Other harnesses' names** for the arguments: `cmd` and `script` for `command`;
  `timeoutSeconds`, `timeout_seconds`, `timeout_sec` and `timeout_s` for `timeout`, and
  `timeoutMs` and `timeout_ms` in milliseconds.
- **What a tool takes.** A call to any tool of opspile's own extensions (`opspile`,
  `opspile-tools`, `opspile-kb-chat`) whose arguments do not fit gets, after pi's message, a
  line like `bash takes: command (string, required), timeout (number, optional); this call gave
  path.` The MCP servers' tools and code mode's are not given it.

The package's edit diffs, write summaries and named images are for pi's `edit`, `write` and
`read`, which the agents do not have; `view_image` and `read_file` name the file before its
picture themselves. Its live flush of a partial line (`setTimer`) is not given: the computer hands
a command's output over once it ended (the Workspace's `result()`), and nothing shows a running
command's output, only that it runs (`src/agent/turn.js`).

They came in the prompt experiment's window (2026-12-09 to 12-23, "A short prompt"), in both arms
alike: the tool's description is the same in both, and so is what it answers.

What else the post found is in place already or does not apply: pi-ai drops only another model's
thinking from the history; the tool's errors say why (an exit code, the timeout). The post's
"leave background processes alive on a timeout" is not done: the kernel's timeout ends the
command's whole process group, as it did for a call that gave one, and the agents start no
servers for anything to check later.

`/workspace/uploads` is read-only and holds the files attached to the thread's messages
(`src/threadfiles.js`). Every file is copied to the `FILES` bucket, under
`<thread>/<sha256 of the file's id>`, by a queue job when its message arrives, or at the latest
before the agent is told about it. It is kept for 30 days: the bucket's lifecycle rule deletes
it, and a file whose message is older is neither copied nor shown. The mount is filled by
`uploadsMount` into the object's SQLite, so each change of the list takes a new Workspace, and a
schedule (`expireUploads`) empties it when the oldest file expires, even if the agent sleeps.
Filling the mount makes `/workspace`, and the Workspace refuses any change to a directory a
read-only mount is in, even a `mkdir -p` of one that exists: the computer makes `/workspace`
only when it is missing (`ensureCwd`).
Files of withheld messages stay out of it, as they do of `read_file`, but a file itself is not
checked for prompt injection here, and a raw HAR holds its recorder's credentials: the prompt
says not to quote them, and code does not stop the shell from reading or sending them.

**The computer's browser** (`src/agent/browser.js`). An image with `playwright-cli` (the
`browser` image) drives a browser over the Chrome DevTools Protocol, Cloudflare Browser Run's,
where the deployment has `BROWSER_RUN_TOKEN` (*Browser Run Write*) and an account
(`BROWSER_RUN_ACCOUNT`, by default the deploy's `CLOUDFLARE_ACCOUNT_ID`).

- **How it connects.** The kernel serves CDP to its programs at `SLICC_CDP_URL`
  (`ws://127.0.0.1:9222/devtools/browser/<id>`, and `/json/version`), the port the wasm
  `playwright-cli` dials. Each connection goes to the kernel's `cdp` hook, which the agent's
  object gives it when it boots an image with the programs (`browserFor`), and which opens a WebSocket of
  the Worker's to `wss://api.cloudflare.com/client/v4/accounts/<account>/browser-run/devtools/browser…`
  with the token in its `Authorization`, and relays the messages both ways. The token never enters
  the computer. An image without the programs, or a deployment without Browser Run, serves none:
  the programs are answered 503, no CDP host; a hook that fails (Browser Run refused, a
  `--runtime` there is none of) is answered 502 with why, and a connection Browser Run closes
  is closed (1011) with its reason. How long each connection held the browser is counted for
  COGS as Browser Run's `browser_ms`.
- **One Chromium per computer.** Every `playwright-cli` command is a process and a connection of
  its own, and a new connection to `/devtools/browser` would be a new browser. So the first one
  makes a session (`POST …/devtools/browser?keep_alive=600000`) and every connection is to
  `…/devtools/browser/<session>`: a command finds the tabs, cookies and page state the one before
  left (`open`, then `eval` that adds CSS, then `screenshot`). Its id is kept in the agent's
  storage (`browser-session`), so the computer finds its tabs again after its object was
  evicted, while the session lives. A session that refuses a connection has ended (ten minutes
  after its last): the next one makes another, once. A new image (`changeImage`) ends it
  (`DELETE`), the one in storage too when the object was evicted since and has no host. What a
  command sets on its own CDP session (a viewport) ends with the command.
- **Kitesurf**, Browser Run's browser that runs on Workers without a container, is
  `playwright-cli --runtime kitesurf`: a browser for each connection, which keeps nothing.
  With the old playwright-cli 2.1.20 pin it refused its pages ("target is on seven's origin").

#### Native browser sessions

This is independent of Browser Run. A team has the computer and `local_browser` on (every team
does by default, migration 0168; or a thread is granted them), and the `slicc` image, the only
one. That only makes a thread eligible to ask. Shared knowledge-base computers are never eligible. Configure `PUBLIC_ORIGIN` and the
optional `LEASE_LIMIT` binding (README). Keep Access on all staff routes; native connects only
to the separate `/lease/<object>/<enrollment>` WebSocket or its `/job/<id>` child. It follows no
login redirect. Do **not** exempt any part of `/api` or enable the dev computer shell for this.

1. The agent asks. While it answers a sidebar message, `request_browser` asks for the least
   the task needs: up to eight https origins or exact URLs (`allow`), the scopes (`can`: read,
   always, and any of interact, eval and storage, as slicc 1.89.0 offers them) and the least time
   (at most an hour), with a reason (src/browserrequests.js, migrations 0157 and 0159). The
   request shows as a card under its answer, every site and scope with a line in plain words,
   open for 30 minutes, one per thread. That card is the ceiling. Nobody starts a session without
   one, and the agent starts no lease without one: a lease wider than the request (another site,
   another scope, longer) is refused before the terminal can fetch it, and one lease ends its
   request. A narrower one (fewer sites or scopes, an exact page, less time) is fine.
2. Anyone who may work the thread, not impersonating, chooses **Connect my browser** on the
   card, or **Deny**. Only who connected sees the listen command and the fingerprints; the
   others see whose browser it is. The card follows the steps of native
   [slicc](https://get.sliccy.ai)'s console (1.92.1 or later, with the pinned WASI guest's
   requester), in its order and words, `Browser ─ Link ─ Trust ─ Request ─ Access`, and says for
   each whether the operator acts in the terminal or on the card, with the console's labels
   (your turn, waiting, active). Run the command in an interactive terminal (TTY) and **choose
   the browser in the terminal** first (`--browser` skips that). The console then shows the
   **broker fingerprint** and waits for the card: paste it there and choose **Link terminal**.
   Nothing is pressed in the terminal for that. It checks every 6 s whether the card linked it,
   at most the 12 upgrades a minute `LEASE_LIMIT` allows, and gives up after five minutes. The
   console then asks "Is this the thread you linked?": compare its verified **requester
   fingerprint** with the card's. Trust it for this session (`o`), also remember it for this
   origin and immutable thread ID (`r`), or disconnect (`d`). A changed fingerprint stops the
   connection. Investigate it; to forget an old pin deliberately, stop the terminal and use
   `slicc lease trust forget <origin> <thread-id>`. `--plain` keeps the line prompts, where
   CONNECT is typed once the card linked it. Without a TTY, add `--headless`: the listener then
   prints `slicc lease review --pending <ticket>` for each decision, which the operator runs in a
   terminal of the same OS account; stdin is never read for a decision.
3. Once the terminal is linked and trusted, the agent is told in a sidebar message of who
   connected it, and starts the lease (`slicc lease start --allow … --can … --for …`); until
   then the card says it waits for the agent. Review its sites, scopes and duration in the
   terminal before approving: each scope is a row in the console's words, which the card's rows
   use too (read "open pages and read what they show", interact "click, type and fill in forms",
   eval "run its own JavaScript in the page", storage "read cookies and site storage"). `space`
   leaves a row out, so native may grant less; `a` approves the rest, `d` denies. The card says
   it is the operator's turn in the terminal, then what was granted (and what was not) with the
   time left, by itself. Trust never approves a lease.
4. During the grant only that job's handle may act, within the granted sites, and only while its
   request is open. The host admits a command only of a scope both the request and the current grant
   have (`opFits`; the broker checks too), and that the record of the grant has: a change that
   widens the grant is used once its audit row is written, one that narrows it at once. It admits an
   `slicc lease expand` only within the request: the kernel's facade connection is screened
   (`leasefacade.js`), so an ask past it never reaches the terminal. The native deadline runs from
   approval, not the last read. In the console the operator may extend it (`e`, `E`), change the
   sites and scopes (`s`), answer an expansion (`y`, `n`), or revoke it (`r r`), as the card of
   a running lease says; the request's `expires_at` and `granted` follow
   (`ThreadLease.sync`), so the card's time left does too. A change that widens the lease past the
   request ends it (`E_WIDENED`): the requester has taken it already, and the host does not see
   where a `goto` goes. `ThreadLease` withholds a result whose deadline changes while its release is
   checked. Denial, expiry, stop or revoke ends that job. The terminal stays linked; the next
   request goes straight to approval in it, and even an identical one needs fresh approval.
5. **Disconnect** on the card, or disconnect the terminal, to withdraw the connection and job.
   **End now** on the card of a running lease ends it from the inbox, for its operator (in any
   tab, without their terminal's session) and for the admin team: the request ends first,
   recorded with who ended it (`E_REVOKED`, `ended_by`), then the thread agent ends the job as a
   revoke in the terminal does. The agent's next command is refused, even where the agent was not
   told (it reads the request), and its next recheck ends the lease.
   Approval is per scope, not per access: the operator approves the lease once, all of it or
   less, and the agent then runs any command of a granted scope until its time is up, with no
   prompt for each. Each change of the grant is on the record (`browser_grants`, migration 0160):
   who approved which sites and scopes for which thread's agent, each change in the console or
   of an expansion since, and how it ended, with their times. The card says it in short form
   ("Ada granted read, interact · 10:02; added eval · 10:15; ended · 10:31"), and the admin team
   lists it with `GET /api/admin/browser-grants` (README). The rows are never changed or
   deleted.
   A linked terminal with no request for an hour is disconnected, as native slicc does itself;
   so is every terminal when the Worker is deployed.
   A new enrollment after disconnect or eviction can authenticate the same thread identity,
   but cannot restore a grant. The signing identity alone lives in private DO KV, not the
   Workspace. Reassignment rotates it on the next enrollment. No native shell, filesystem or
   general CDP are exposed; cookies and web storage only to a lease granted `storage`, read only.
   Page text, eval results, cookies and storage are untrusted output to the agent, like a page's
   text, and its guide tells it never to put cookie or storage values into the thread or send
   them anywhere. Revocation does not recall text already delivered to the model, transcript or
   saved tool output.

**The computer's shell** is GNU bash and real programs on the
[SLICC kernel](https://github.com/ai-ecoverse/slicc-kernel) (`src/agent/kernel.js`). It
replaced just-bash, an interpreter in JavaScript that ran only what it had built in; migration
0076 deleted the teams' choice between the two (`runtime`). What a team's agents have is the
image of their kernels (below), which the admin team chooses; an agent follows its team's
choice before each delivery, as it follows its tools (`syncTools`; docs/STATE-MACHINES.md,
"Computer image").

- **Where it runs.** The kernel (`createCloudflareKernel`) lives in the ThreadAgent object; each
  process is a WebAssembly instance in a Dynamic Worker (the `LOADER` binding) that has no
  network of its own and asks the kernel for every system call over Workers RPC. It is the
  backend of the Workspace (`sliccBackend`), mounted at `/workspace`, with the uploads, and
  `request_bash` runs there too. A run the kernel stops at its timeout ends by `SIGTERM` (exit code
  143, or 137 after `SIGKILL`), which counts as a timeout when the time was up (`timedOut`).
- **Its files.** `/workspace` is the Workspace. `/opt/image` is the image, read-only (below).
  Everything else (`/root`, `/tmp`, `/etc`) is the kernel's own root, in the same SQLite, in
  tables of its own (`slicc_*`). Output that was too long is saved under
  `/workspace/.computer/output`, not the Workspace's `/.computer/output`, which the shell
  cannot see. A file is in the Workspace when its program closes it (`writeBehind: false`).
  The kernel's driver of `/workspace` knows the Workspace's read-only mounts (the uploads):
  files below them are read-only to the kernel too, so it refuses any change there when it
  starts, as Linux does: `Read-only file system`, and a non-zero exit code. `npm run
  computer:check` checks the uploads in local workerd, and on Cloudflare in the `Computer on
  stage` workflow.
- **Its programs are an image** (`src/agent/image.js`), and a deployment can have several,
  by what a computer is for. An image is a stack of read-only layers, as a container image
  is. The Worker carries none, and no agent keeps a copy: they are in the `IMAGES` bucket, and
  the admin team chooses one per team (`image`, a row of `agent_tool_options`, migration
  0064; `PUT /api/kb/tools` with `image`; the picker in the Computer tool's row of the team's
  knowledge base; `slicc`, the only one, without one: migration 0168 moved every team to it).
  - **Layers.** A layer is a tree of files. An image names its layers from the bottom up, on
    top of those of the image it is `from`, and where two layers have a path, the upper one's
    file is the image's. A layer cannot take a lower one's file away. `scripts/computer-images.mjs`
    defines them (`LAYERS`, `IMAGES`) and builds them from the `@ai-ecoverse/wasm-*` packages
    ([homescoop](https://github.com/ai-ecoverse/homescoop)) this repository pins, each under
    `node_modules/`: `shell` (bash, coreutils), `text` (grep, ripgrep, sed, gawk, jq,
    findutils, diff and cmp, tree, which, rev, column, hexdump, xxd, patch), `archive` (gzip,
    tar, zip and unzip, xz, bzip2), `net` (curl, BIND's dig, host and nslookup), `tls`
    (openssl), `js` (qjs), `git`, `formats` (yq, html2markdown, file), `data` (sqlite3,
    strings), `browser` (playwright-cli, `@ai-ecoverse/slicc-cdp`, without its curlwright; below,
    "The computer's browser"), `slicc` and `newrelic`. The agents' one image, `slicc`, is all
    of them, `diagrams` (dot) among them, and adds the WASI `slicc` and `newrelic-ro` commands
    with their imports modules. It names its layers itself now, in the order it had them
    from `data-browser` before, so its digest stayed the same. The others (`base`, `data`, `github`,
    `browser`, `data-browser`, `github-browser`) are gone since migration 0168, gh with them;
    their manifests stay in the bucket, which the upload never deletes from, but not in its
    index. The `newrelic` layer takes only the read-only build of the
    [New Relic CLI fork](https://github.com/ai-ecoverse/ai-aligned-newrelic), never the
    write-capable `newrelic` binary. The image does not pair a machine or enable a browser lease.
    For `NEW_RELIC_API_KEY` the editor can store a visible account ID on the key's row (migration
    0165). The same team or customer row supplies both the key placeholder and, when pinned, the
    number as `NEW_RELIC_ACCOUNT_ID` in `shellEnv`. The CLI checks it before sending a request.
    The gateway checks the host, not the account: the key needs least-privilege grants.
    A package's other files a program needs are named
    in its `files` (git's `libexec/git-core`, whose transports git runs by their paths; file's
    magic; openssl's `etc/ssl`, its configuration and Mozilla's roots).
    An image names what the agent is told it has (`tools`), and the build fails if that names
    a command the image lacks.
  - **In the bucket**, everything but the images and their index is named by its content, and
    never changes: `blobs/<sha256>` is one file; `layers/<sha256>.json` is a layer, the paths,
    modes and hashes of its files, with small files (a package's manifest) in it, and for a
    file over 1 MiB the hash of each 1 MiB piece of it too (`pieces`, which a reader that does
    not know them ignores);
    `images/<name>.json` is an image's manifest, its layers by digest, its commands and a
    `digest` of the stack; `images/index.json` lists the images for the editor. An Emscripten
    program's JavaScript glue is an empty file: the kernel runs the program without it in a
    Worker, but finds the command by it.
  - **Uploading.** `npm run computer:images -- --mode prod` (the deploy job runs it after
    `cf deploy`, which makes the bucket) sends the blobs of the layers the bucket lacks, then
    those layers, then the manifests, then the index, so a kernel that boots meanwhile finds
    an image whole. It never deletes: a layer no image names any more stays, and a kernel
    that runs an older image keeps reading it.
  - **Mounting.** When a kernel boots, it reads the team's image, its layers (each checked
    against its digest) and merges them into one tree (`imageTree`), which it mounts
    read-only at `/opt/image`, as a file system the agent's object serves itself
    (`imageDriver`, the kernel's in-process mount). `/opt/image/node_modules` is a command
    root of the kernel (`commands.append`), so the image's programs are in `/usr/bin`. A
    file's bytes come from the bucket when a program first reads it: of a file with pieces
    only the pieces a read covers, one ranged GET for each run of them (the whole blob when
    that is all of it), each checked against its own hash; a file without them whole,
    checked against its hash. The kernel reads a program whole, 8 MiB at a time, and a data
    file (file's magic) in pages, 1 MiB at a time. Nothing of the image is written to the object's SQLite, so changing a team's image
    costs a boot (some 50 ms), and every write to `/opt/image` fails (`EROFS`). A boot without
    the bucket, the image or one of its layers fails and says so: the command answers "the
    computer failed".
  - **What is kept in memory.** Layers and blobs never change, so the Worker keeps what it
    read for every agent in its isolate: the trees of the last 8 images, and pieces (and the
    whole blobs of files without them) up to 48 MiB, the least recently used going first. A
    new isolate reads them again. Of a file over 24 MiB (yq, gh) the isolate keeps nothing:
    the agent's mount holds the last two pieces it read, so a read that starts in the piece
    the one before ended in does not fetch it again (a file without pieces is held whole by
    the open file that read it, once per open). The kernel keeps no copy of a program (since
    slicc-kernel 1.189.1): a Dynamic Worker that starts cold reads it again, whole, through the
    mount. So the isolate's cache is the only copy of a program in the agent's object, and
    serves those reads and the kernel's next boot, in the same isolate as it mostly is (a
    command in some 100 ms instead of one to three seconds). The object's 128 MB hold that
    cache, the agent itself (its model loop), and, while the Worker Loader takes a program, its
    bytes once more (gh's 50 MB). With 1.189.0's copies, two commands of one GitHub agent
    exceeded it; stage checks that sequence now (`github: a session`). The sizes are measured
    on stage (`npm run computer:check -- --measure 48/24,64/64 <origin>`, or the workflow's
    `measure` input): at 64 MiB, with gh kept, the kernel's next boot exceeded the memory; at
    48 MiB with gh kept it pushed every other program out, so the next boot read them all
    again; 48 MiB and 24 MiB of one file kept the rest, and the next boot read only gh.
  - **What the agent is told** comes from the image too (`shellInfo`): its `tools`, and
    whether it has `jq`. So the prompt cannot name a program the image lacks.
- **Its network.** The kernel's programs reach the network through its proxy, which hands
  every request to a transport: `fetchTransport` over `gatewayFetch`, which calls the
  gateway's `forward` with the agent's name. So secrets go in, are refused and are taken out
  of answers as below, and a redirect is curl's to follow (`-L`), through the gateway again.
  Programs find the proxy in `https_proxy`, so curl's `-i`, `-I` and `-D` would show the
  proxy's answer to its `CONNECT` (`HTTP/1.1 200 Connection Established`) before the site's
  headers, and a script that reads the first status line would read that one. Every process
  has `CURL_HOME` (`KERNEL_ENV`), whose `.curlrc`, written at each boot, says
  `suppress-connect-headers`. It has `TAR_OPTIONS=--no-same-owner` too: the kernel lets no
  process give a file another owner, not even root, so tar would warn for every file it
  unpacks.
- **`https://`.** curl speaks TLS to the kernel's proxy, which ends it with
  `@ai-ecoverse/wasm-tls-engine` and hands the request to the transport. Elsewhere the kernel
  loads that engine from the image, by `import()` of a `data:` URL and compiling its wasm at
  run time. Workers allow neither, so the Worker carries the engine itself (a dependency,
  0.25 MB compressed: wrangler compiles the `.wasm` import at build) and passes it in
  (`network.tlsEngine`, `compiledTlsEngine`). The real TLS connection is `fetch`'s: a server
  whose certificate Cloudflare refuses answers curl as an HTTP error (526), not as a TLS
  error, so `curl` without `-f` exits 0 on it.
- **Threads** of a WASIX program are further wasm instances on its memory, in its Dynamic
  Worker, taking turns at their kernel calls (slicc-kernel 1.188): BIND's dig, host and
  nslookup (`wasix-bind`) start them. An Emscripten program linked with pthreads, as jq is,
  runs on one thread. jq declares 64 MiB of memory, most of a Dynamic Worker's budget, so each
  jq has one to itself (at most 8 run at once).
- **How many processes a Dynamic Worker holds**: the kernel places them by their memory, up
  to a budget per Dynamic Worker (`isolates.memory`), which is 96 MiB of its 128 MB here, not
  the kernel's 64 MiB: git's clone is three processes deep (git, git remote-https,
  git-remote-https) and forks a fourth to read the pack, and with 64 MiB the fork waits for a
  Dynamic Worker that never comes free (`EAGAIN`). A Durable Object may run at most 10 Dynamic
  Workers at once; the kernel runs at most 8. Until a process says how large it is, the kernel
  counts the memory its module declares; up to slicc-kernel 1.196.33 it read that wrongly,
  below 1 MiB for most programs, and could put the four jq of one pipeline into one Dynamic
  Worker, which they then made exceed its memory (test/kernel-memory.test.js).
- **DNS**: the kernel answers DNS itself on 127.0.0.53, for local names, and forwards every
  other question over DNS over HTTPS to `cloudflare-dns.com` (`network.doh`, through the
  transport and so the gateway), handing back the answer as it came: CNAME chains, TTLs,
  authority. `getaddrinfo` resolves outside names through the same forwarder. BIND's `dig`,
  `host` and `nslookup` (`@ai-ecoverse/wasix-bind`) ask it. No other DNS leaves the computer:
  the uplink carries TCP to port 443 only, so `dig @server` and `+trace` fail. Cloudflare,
  on which the Worker runs, already resolves every name curl reaches, so the agent is told it
  may look up a customer's names there.
- **TLS** behind curl is `fetch`'s, so curl never sees a site's certificate chain. For that
  the kernel has an uplink (`src/agent/uplink.js`, `network.uplink`): a program's own TCP
  connections leave through the Worker's sockets (`connect` from `cloudflare:sockets`), to
  port 443 only; any other port of an outside address is an unreachable network
  (`ENETUNREACH`). `openssl s_client -connect host:443 -servername host` (from
  `@ai-ecoverse/wasix-openssl-cli`) shows the chain the site sends, checked against Mozilla's
  roots. The uplink has no names of its own: names resolve through the kernel's DNS forwarder
  (above), IPv4 only. These bytes pass the gateway by: it cannot put a secret
  into them, and a program has only a secret's placeholder, never its value. The kernel keeps
  loopback, link-local and reserved addresses from the uplink, and Cloudflare refuses sockets
  to private networks and to its own addresses (a site behind Cloudflare cannot be reached
  this way). Proxy-aware programs (curl, git) still go through the proxy and the gateway.
- **JavaScript** is `qjs`, [QuickJS-NG](https://github.com/quickjs-ng/quickjs) as a WASI
  program (`@ai-ecoverse/wasi-quickjs`). The kernel's own `node` (slicc-jsh) is a JS program,
  which it does not run in a Worker. qjs is not node: it has no `require`, no npm packages, no
  `fetch` and no child processes, and its files are `qjs:std` and `qjs:os`. The agent is told
  so where its image has it.
- **gh** is in no image any more: its wasm is 50 MB, which the agent's object read whole each
  time a Dynamic Worker of it started cold, and no team had chosen the GitHub image. The
  agents read GitHub through the global `github` server.
- **What it does not have:** python, node (and so the AEM CLI or `aio`), and `xan`. The bash
  tool's own description says so, with what to use instead (`NO_RUNTIMES` in
  src/agent/tools.js: jq, yq, awk, sed, grep, coreutils, qjs), so that an agent of the prompt
  experiment's short arm, whose prompt leaves the computer to `guide`, knows it too
  (test/staff.test.js checks that every image but the renderer's has what it names).

**Computer secrets.** API keys and tokens of a team or a customer (`agent_secrets`, migration
0060, `src/agent/secrets.js`), kept in the Computer tool of its knowledge base by whoever edits
it (`/api/kb/tools/secrets`, `src/secretadmin.js`), sealed with `TOKEN_KEY` and never shown
again. A team's wins over the customer's of the same name. Another team lends a thread its
secrets while it works the thread (`lendersOf`): the thread is in its inbox (its channel is shared
with it, or it follows what the thread shows) and one of its members posted in it, or in a thread
of its group, themselves (a person's message, not deleted; never the app's), so a team's key
goes with its people into the threads they answer in another team's channels; someone on
several of the thread's teams brings the secrets of each. Not the team the
thread is filed under, nor one that only holds channels (admin). The filing team's and the
customer's names win over a lent one, and a name two lending teams both have is lent by neither,
rather than one by chance. The loan is read with the rest on each request, so it ends with the
post or the follow; nothing of it is stored. The prompt names the lending team of each, and the
team's secret editor says its keys are lent. The agent never holds a value: its
prompt lists the names, hosts and descriptions, and pi's `bash` gets each as a variable whose
value is a placeholder (`$ACME_API_KEY` is `opspile-secret-ACME_API_KEY`), through the tool's
`prepare`. Every request of the shell's programs, curl's too, leaves through the kernel's proxy
and its transport (`gatewayFetch`), which hands it to `forward` in the agent's own object, with
the agent's name, which the shell cannot touch. A request that names no placeholder goes out as
it is.
One that does is sent with the values in place of the placeholders (in the URL, the headers, a
Basic `Authorization`, a textual body up to 1 MiB; percent-encoded in the URL and a form body,
escaped in JSON and XML, a "form" that parses as JSON as JSON, which is what `curl -d` sends
without a content type; so a `+` does not arrive as a space), only over HTTPS to a host the secret lists,
and with `redirect: manual`, so a redirect comes back to the shell and its next request is
checked again; what comes back has the values replaced by their placeholders, in its headers and
its body, as it is or escaped (`scrubber`, which also finds a value split between chunks). The
prompt and the shell's variables come from the agent's team and customer as they are now too,
not from its cached target. A placeholder for another
host, over HTTP, or for a secret the agent's team, customer and lenders do not have is refused
with a 403,
and nothing is sent. The gateway reads the secrets from D1 on each such request, by the agent's
team and customer as they are now, so a deleted secret or a moved thread counts at once. What it
does not stop: a host on the list that publishes what it receives (the agent could post the key
into a ticket of the API it is for), and a value the host sends back encoded otherwise.

A request the gateway puts a secret into also names the agent's thread, in its `Referer`: the
thread's address in the inbox (`threadReferer`, as the agent's MCP servers are told it; see "The
calling thread" in [Thread agents](#thread-agents)), of the inbox entry the agent's name is in
now, read with its team and customer, so a thread moved into another group names the group, as
its MCP calls do. So a host the secret is for can keep each thread to its own data, and the
secret tells it the request is opspile's. The gateway sets it over a `Referer` the shell set,
which could name another thread; a knowledge-base agent (its chat, its dreams), which works for
no thread, sends none, and drops the shell's. It fails closed as the MCP clients do: without
`PUBLIC_ORIGIN`, or for an entry whose key cannot be sent, the request is refused with a 403
that says so, and nothing is sent. A request without a secret is sent as it is, with the
`Referer` the shell set or none, so the address goes only to the hosts a team gave a secret for.
An API key restricted to a site's own `Referer` (some browser keys are) does not work as a
secret then. The dev computer's agents (`dev:<thread>`, scripts/dev-computer/worker.mjs) are no
inbox entry's and send none.

**Commands a person runs.** With the computer comes `request_bash` (`src/agent/bashrequest.js`;
the record is `bash_requests`, migration 0062, `src/bashrequests.js`): the agent asks a person on
the team to run a command in its shell, for what needs a credential it does not have, or a
person's go-ahead. It gives the command, its reason, a `timeout` (how long the command may run:
60 seconds unless it says, 180 at most, the shell's own limit), a `deadline` (until when the
request stays open: a duration from now such as `4h`, or a time; a day unless it says, a week at
most) and `env`, the variables a person is to fill in, by name, each with what it is for. The
tool answers at once, and the agent goes on: nothing waits on the request, and at most 5 of a
thread wait or run at a time. A thread's agent only: a knowledge-base agent has no thread to show
the request under.

The inbox shows each request as a card between the reply box and the draft's line
(`bash_requests` in `GET /api/thread`; `bashCard` in `ui/inbox.js`): its id, which is how the
agent names it in its notes, the command (highlighted as shell, to be read before it is run),
the reason, a password field per variable, **Run** and **Deny**, for whoever may work the
thread; Deny and Run stay in sight at the cards' bottom edge while a tall card scrolls. A person can
have the page **remember** what they fill in, by variable name, on that device: encrypted
(AES-GCM) in localStorage, with a key made in the browser that cannot be exported and is kept in
IndexedDB; the next request with a variable of that name has it filled in, and **Forget** removes
it. `POST /api/bash/run` and `/api/bash/deny` go to the agent's own object (`runBash`,
`denyBash`), which decides: the request has to be pending still (the first click wins, the
second is told who was first), the computer still on, every variable filled in. The run is the
agent's computer's, as its own `bash`: the same Workspace, working directory and team secrets
(as placeholders), with the person's values as variables of that one run. `run` answers 202 once
the command has started; the page hears how it ended through the team's room, as it hears of
every change of a request (`{ type: 'bash' }`), and keeps the request for an hour, on one line,
saying how it ended (a nonzero exit, a timeout and a failure marked) and who decided. An agent
often asks a few times until a command works, so of the requests that ended only the latest
shows (`bashCards`), with a button for the earlier ones (**2 earlier**), all in one box. The
card itself says that a command runs or was denied; a toast only says what went wrong. On a
phone the cards are in the drawer the draft's line is in (see "Drafts").

How a request ended comes back to the agent **as an input of its own**, as a discarded draft
does (`harness.submit`, with the request's id as the operation, so once): what the command
printed and its exit code; that it was stopped at its timeout, with what it printed until then;
that the computer failed; that a person denied it, and who; or that nobody decided before the
deadline, which a schedule of the agent's object closes. A watchdog schedule, armed before each
run, settles a run whose object restarted under it as failed (docs/STATE-MACHINES.md).

**The values are kept nowhere**: not in D1, not in the object's storage, not in the transcript,
not in a log. They go from the page to the Worker, to the agent's object and into the shell's
environment, for one run. What the agent is told of the output has each value of 8 characters or
more replaced by its variable's name (`[API_TOKEN]`), as it is and as it would be escaped in a
URL, JSON or XML (`hider`); the shell's own record of the run, which Cloudflare Computer keeps
for an hour, is deleted, and output it saved to a file is rewritten the same way (removed, over
4 MB). Unlike the team's secrets, these are real values in the shell, not placeholders the
gateway fills in, so that a person's own token works with any host and any tool. What that does
not stop: the command itself can write a value to a file, which the agent can read afterwards,
send it to any host, or print it encoded. The person who runs the command is the check, as with
a command a colleague asks them to run: the card shows it whole, and says so.

**Scripts a person runs.** Every thread's agent, with a computer or not, has `request_codemode`
(`src/agent/scriptrequest.js`; the record is a command's, `bash_requests`, with `kind: 'codemode'`
and `tools`, migration 0102): the agent asks a person on the team to run a code mode script **as
themselves**, with their permissions in the inbox. The agent's own tools see its channel; a
person sees every thread of their teams and the knowledge bases they may read. So when what the
agent needs is in the inbox but out of its reach (a thread in another channel that someone links,
whether another team answered the same question), it writes a script that calls the inbox's tools
it names, `await tools.search_threads({ query })`, and gives its reason; the person reads it and
runs it, or denies it. The tools are those of the inbox's MCP server (`src/mcp-tools.js`), by the
same names, that only read and that every person has: `search_threads`, `list_threads`,
`get_thread`, `get_message`, `get_knowledge` and `whoami` (`SCRIPT_TOOLS`, `src/scripttools.js`,
which declares them for the agent's prompt without importing the inbox's API; a test keeps the two
alike). A script resolves a call to the tool's `data`, and a failed one throws. Nothing that
writes, posts or is the admin team's is among them. The deadline, the limit of 5 waiting, the
timeout (60 seconds unless it says, 180 at most), the denial, the expiry and the watchdog are a
command's.

The card (`bashCard`, **Script**) shows the script, highlighted as JavaScript, the reason, the
tools it calls ("Calls as you, reading what you may read"), **Deny** and **Run as me**. Run goes
to `POST /api/bash/run` as for a command: the Worker that serves the click hands the agent's
object (`runScript`) a function, over RPC, that runs one of the request's tools as the person who
clicked (`inboxCall` in `src/mcp.js`, which the Worker passes to the API as `inboxTools`, so that
`src/api.js` does not import the MCP tools). The object runs the script in a QuickJS sandbox of
its own whose only tools are the ones the request names, on its thread as its own code mode
(`scriptSandbox`), and each call goes back to the Worker; the Worker also refuses a tool the
request does not name. Nothing of the person's session reaches the object, only the calls'
results, which are what they may read. The function is good only while the call lasts, so `run`
answers once the script has ended and the agent was told (200, not 202). A script that threw is
`done` with its `error`, as a command that exits with an error; a sandbox that failed is
`failed`. The agent is told what the script output (`text()`, `console.*`) and returned, 30,000
characters of each at most, which tools it called how often, and that what it read is the
person's to see, not the channel's: never to put another customer's threads, names or details
into this thread's draft or posts, and to tell someone who asked in the sidebar with
`sidebar_followup`. A search tells it which threads there are, not what they say: where that
matters it reads them in the same script (`get_thread`) or asks for one that does, and never
says it cannot read a thread that a script could read for it.

**Requests asked in the sidebar.** A command or a script the agent asks for while it answers a
sidebar message keeps that message's id (`bash_requests.sidebar`, migration 0102, as a tool
request's), and is part of that conversation: while the conversation shows, in the panel beside
the thread on a wide screen or unfolded in the thread on a narrower one, its cards are there,
under the agent's answer (`bashSideCards` in `ui/inbox.js`, next to `toolCards`), and not in the
bar under the reply box. While it does not show (the panel closed, the conversation folded), the
bar has them as before, with "the agent asks **in the sidebar**", a link that opens the
conversation at them. The agent is told, with how it ended, to tell the message's author with
`sidebar_followup`, as its note does not reach them.

The shell reads a file whole, in one isolate: above about 30 MB `grep` no longer finds it, and
`jq` runs out of memory on a large one. So files over 30 MB stay out (200 MB a thread), and
`INDEX.txt` says which. A HAR also gets `<name>.requests.ndjson` (`src/har.js`): one line per
request, no bodies or cookies, credentials hidden, read as a stream, whatever the HAR's size.

**`extraction_rules`.** The agent reads, tests and changes its team's extraction rules and tech
stack (`list_extraction_rules`, `test_extraction_rule`, `save_extraction_rule`,
`delete_extraction_rule`, `save_tech`, `delete_tech`; see "Labels and facts"), as
`opspile-agent/<model>`. Testing a script rule (MCP `test_extraction_rule`, the page's Test)
runs code in a Dynamic Worker, so it is for those who may save the rule, as saving is. What it saves applies to every channel of its team from the next
labeling of a thread; it cannot change the admin team's, which apply to every channel. Its
section of the prompt asks it to add a rule only for what recurs and the existing rules miss,
to test it first, and never to put a customer's name or a secret into one.

**`org_threads`.** A customer often has more than one channel (one per project, or one on Slack
and one on Teams), and a question in one is worked, or was settled, in another. With this tool,
on for every team by default, the agent has `read_any_thread`, `find_channels` and
`list_any_channel_threads`, as with `any_thread`, but the boundary is its customer, the org its
thread is filed under, not the inbox: `find_channels` lists the org's other channels (a channel
counts when its latest thread is filed under the org, as everywhere in `src/agent/channelfind.js`;
a query only orders them), `list_any_channel_threads` takes only such a channel, and lists only its
threads of the org (a channel can have older threads of another), and `read_any_thread` reads only
an entry whose threads are all filed under the org (`resolveAnyThread` with `org`). Another org's
channel or thread is refused with the error a missing one gets. Each call asks again where the
agent may read (`readScope`), so an agent that had `any_thread` reads only its customer's once that
is off. It is not on in an org of type `internal` (Adobe's own channels, which are about every
customer: reading those is `any_thread`'s) nor under an internal slug (`_unassigned`, many
customers' channels), so the agent never reads across customers. Its section of the prompt keeps
what it learns there in kb-org (never kb-team) and another customer's details out of the
knowledge bases, the draft and its posts. A team's managers turn it off for the team, or opt one
channel out; a thread can be granted it for a day, as other tools. Where `any_thread` is on too,
that one's tools and section stand for both. Every thread it reads is kept in
`agent_thread_reads`.

**`any_thread`.** Agents read only their own channel's threads, but staff in an internal channel
paste links to customers' threads elsewhere. With this tool the agent has `read_any_thread`:
any thread of the inbox, whatever its channel, team or customer, by its key or a link to one of
its messages (`resolveAnyThread`, `src/agent/history.js`), except in channels the rules ignore.
With it come `find_channels` and `list_any_channel_threads` (`src/agent/channelfind.js`): when a
colleague relays a customer's question into an internal channel, the agent looks for the
customer's own channel and whether the question is being worked there, instead of depending on a
link someone saved in kb-org. `find_channels` matches the query's words against the customers'
slugs and names (`orgs`, and the slugs the rules file threads under), the channels' names (and
a Teams team's), and as the owner of the `site` and `repo` facts of their threads; a site
(`owner/name`, or an Edge Delivery host) matches those facts exactly. Words every company name
has ("Technologies", "Inc") are left out, and a channel is ranked by how many words matched,
then by its sites, then by its latest activity; a word matches at the start of a word of a name
("acme" is in aem-acme, not in megacme). A channel of an internal org or a vendor is found by its
name or its org's, never by a site someone asked about there, and the agent's own channel and
those the rules ignore never. Neither tool searches the messages: what they show is the names
and facts the inbox has already, and the agent reads a thread with `read_any_thread`, which
records it. The messages go through Clef's injection check
like any others, and each thread an agent reads is kept in `agent_thread_reads`, since a
transcript can be reset.

Only the admin team switches it, one channel at a time (no team switch), and only in an
**internal channel**: filed under an org of type `internal`, and not shared (`channels.shared`,
`channels.connected`). A channel that stops being one loses the tool, whoever turned it on: it is
checked with the switch before each read, and a channel opspile has no details of does not count.
Neither says that nobody outside is in the channel (guests are not recorded), so the org's type
alone does not turn it on. The prompt asks the agent to keep other customers' details out of the
knowledge bases and out of what it posts; that and the channel's other tools are not restricted
by code: what it read can reach them, `bash` and its browser included.

**`membership`.** Customers and colleagues ask in a thread for someone to be added to the
channel, and on each platform the admins have a bot for that: admin-bot (teams-admin-agent) on
Teams, AEM Ops Automation (the slack-automation relay) on Slack. A request that does not reach
the bot properly (a plain "@admin, can you add …") is easy to miss, and the thread does not wait
on us when Adobe posted last. With this tool the agent files it (`request_membership`,
`src/agent/membership.js`), naming the author of the message that asked: their name, and their
mail address and platform account (opspile's person's, else the author's platform account's, as
most customers are no person here), so the admins who approve see who asked as they do when a
person asks the bot. Neither bot listens to
other bots (Teams delivers no bot's message to another bot; the relay ignores bot messages), so
opspile calls each through a service binding to its `MembershipRequests` entrypoint, on the same
Cloudflare account; a named entrypoint answers no HTTP, so no secret is shared:

- **Teams** (`TEAMS_ADMIN`): `submit({ action, emails, teamId, conversationId, requester, via })`
  files it as an `@admin-bot add` would: an approval card in the admins' Slack channel per
  person not yet as asked, and admin-bot's answer in the Teams thread, then and once reviewed.
- **Slack** (`SLACK_AUTOMATION`): the agent posts the request in `MEMBERSHIP_SLACK_CHANNEL`
  (#general) as the opspile bot, mentioning only `MEMBERSHIP_SLACK_BOT` (the relay reads every
  other `<@…>` as a person to add), with the asker's name and a link to the thread, then hands
  that message to `submit({ channel, ts, text, requester, via })`. The relay threads its
  confirmations under it; the asker confirms if they are a member of the workspace, an admin
  otherwise.

People to add are named by the mail address the thread writes, or, as customers mostly do, by
mentioning them (`@Name` picked on the platform), often a guest of the workspace who is nobody of
opspile's: `users` gives their user ids, and the request goes only if the message that asked
mentions each, as it was sent (`mentionIds` in `src/agent/rawmessage.js` reads pile 1 with the
normalizer: pile 2 keeps names, and D1's `mentions` the accounts of people only). On Slack they go
to the relay as `<@…>`, which it handles as it does a member's request; on Teams as the address the
platform has for the account. The agent learns those ids where it is told that a message mentions
someone who is not in the channel (`mentionedOutside` in `src/agent/members.js`, which reads the
same mentions): "D Fieuw (user id U…)".

**Another channel, and the sidebar.** A colleague in an internal thread often needs to get into
the customer's own channel (a Teams team they are not in yet), which is not the thread's. With
`channel` (a thread key or a link to one of its messages, or a channel id from `find_channels` or a
link to it), the request is for that channel instead (`placeOf`): admin-bot answers in the thread
named, or in the channel as a new post; on Slack the post in #general names that channel. It is
bounded three ways: only a channel the agent may read (`readScope`: the whole inbox with
`any_thread`, its customer's channels with `org_threads`, and none in an individual channel);
only where that channel's own switch, or its team's, has `membership` on too, so the team that owns
it decides; and only for someone at Adobe (`messages.staff` of the message that asked, or the
sidebar's author), so that a customer of one channel names nobody for another. The requester goes
to the bot as that platform knows them: their account there if it is where they asked, else the
same person's account on that platform (`accountOn`), else their address only; a mentioned
account's user id goes to the relay within one Slack org only, and as its address otherwise.
While the agent answers a sidebar message, the request is its author's (`sidebarAuthor`), with no
message of the thread and no mentions; the bot answers in the channel, as it would if they had
asked it there, and nothing of the sidebar's text goes with it.

Nobody is added until it is approved, and the prompt says not to tell anyone otherwise. A
colleague who says they will add someone has not: the prompt has the agent look again with
`find_member` and file it once nothing shows it done, and the day-later wrap-up asks it to check
what anyone said they would do.

**`web_search`.** The agent has a computer, with a browser in an image that has one, but
nothing that finds a page it has no address for. With this tool it searches the public web
(`src/agent/websearch.js`), with the deployment's provider (`WEB_SEARCH_PROVIDER`): Microsoft
Web IQ's Web Search REST API (`webiq`, the default where the secret `WEBIQ_API_KEY` is set,
billed to its Azure subscription), or Cloudflare's Web Search API, through the Workers AI binding
(`env.AI.websearch()`) and AI Gateway (`WEB_SEARCH_GATEWAY`, default `AGENT_GATEWAY`, which keeps
no logs): Ceramic.ai (the default otherwise) and Linkup keep no data; Exa does. Cloudflare's
search source and the rendering of results (numbered: title, address, a description cut to 600
characters; Web IQ's passages, which answer the query, to 1,500) are the Agents SDK's
`agents/websearch`, which imports nothing of `cloudflare:workers`; Web IQ's source
(`createWebIQSearch`) answers in the SDK's shape, so both read the same to the agent. It answers with up to 10 results, not pages: the prompt
has the agent read a page (playwright-cli or curl on its computer) before relying on it, and give `update_draft` only
pages it read as sources. A query leaves Adobe, so the prompt has it write general queries in the
product's words, never the customer's name, people, hosts, ids or the thread's words. The one
exception is a company someone at Adobe asks about (in the sidebar, or the person a knowledge
base's agent talks to): what it does, who owns it, how it relates to another. The agent searches
its public name, alone or with general words, never with what the threads say of it, its ids,
hosts or people. The
Worker logs a search's team, provider, result count or error, never its query. A failed search
(nothing to pay with, a rejected key, a timeout) tells the agent to fix the query, retry once,
or go on without searching. Each search that answered is counted for COGS as the thread's
(`web_search`, per provider, at the provider's list price). It is on for every team: new teams
get it (`newTeams`) and migration 0077 switched it on for the teams before.

**`resolve` and `label`.** The agent reads every message of its thread anyway, so it says what
Clef would otherwise guess: `resolve_thread` marks the thread resolved (see [Resolved](#resolved)),
`label_thread` corrects Clef's kind, urgency and next actor (`waiting_on` to the agent, as the
inbox calls it), with a reason, and without arguments shows Clef's and its own. With `label` comes
`set_title`: the agent gives its thread its title, on its entry's first thread (whose title the
inbox shows), and it holds until the agent sets another: no label writes the title again
(`setTitle`, `src/label.js`). The agent is asked for one where Clef rejected the title model's
draft and no title it accepts was left (**title**, above): `{ retitle }` jobs ask
`ThreadAgent.retitle` (`src/agent/retitle.js`), once per mark, where the agent is on, `label` is
on, and the channel is not resting (`src/quiet.js`, the kind `retitle`). Resolving and labeling
write `agent_labels` (`src/agentlabels.js`, one row per platform thread and question, on the entry's
latest member, whose label the inbox shows), and nothing goes to the platform, so they work in
the sidebar too. `applyAgentLabels` (`src/agentlabels.js`) puts the agent's answers in place of Clef's
while they hold: a kind until the agent changes it (what a thread is about rarely changes, and
Clef's answer can flip from one message to the next), the urgency and the next actor until a
person posts after them (`threads.last_at`), when Clef reads the thread anew. The label lists the questions the agent's answers
replaced (`agent`). The open inboxes hear of a change at once (the room's `thread` event), and
the export sends it to ClickHouse. Both are on for every team (migration 0091, `newTeams`).

## COGS

What the inbox costs, at list prices, for the admin team (`/inbox/cogs`, `GET /api/admin/cogs`):
per service, per message and thread, per customer and team, per day, and per month for what is
kept. Three sources are rolled up into one table, `cogs_usage`: a row per day, source, service,
metric, detail (a model, a bucket, an index), customer and team, with a quantity. Prices are not
stored: the dashboard prices the quantities with `src/cogs/prices.js`, so a corrected price applies
to the past too, and a quantity without a price (a model added since) is listed and costs nothing.

**The meter** (`src/cogs/meter.js`). Every invocation has a `Meter`: a request, a queue batch
(a scope per job), a cron run, and each Durable Object (an agent, a team's room, the Discord
poller). A scope is an environment with the same bindings, counted as they answer: D1 rows read and
written (`meta`; a `first()` counts one row read, since D1 does not say), R2 Class A and B
operations per bucket, queue operations (three per 64 KB of a message: write, read, delete), Workers
AI tokens per model (the model's `usage`, else a quarter of the characters it was given),
Vectorize dimensions queried and written, AI Search queries (full-text or semantic) and the tokens
it ingests; and one Workers request per invocation (a queue batch's shared by its jobs). Code adds
what no binding shows: an agent's Bedrock tokens and the time its computer's browser
connections take. Whom the work was for is the scope's subject: a request's `thread` parameter, a queue job's
thread, a raw event's channel once it is filed (`processKey` names the customer and team its rules
gave), an agent's thread (or `kb:<team>:<org>`), a room's team; else nobody, *shared*. At the end
of the invocation (a request's after its `waitUntil` work too; a Durable Object's 15 seconds after
it counted, or a room's at the end of each broadcast and flush, so it can hibernate) the subjects
are resolved (a thread's customer and team from D1, once per invocation) and written to Analytics
Engine (`USAGE`), one data point per customer, team, service, metric and detail, never more than
the 250 an invocation may write (details fold into their metric first). Counting never fails the
work: a binding's answer is returned as it came. Without `USAGE` (tests, the preview) the
environment is the plain one.

**An agent's tokens.** pi keeps a ledger of what each session's model requests used (`usage()`,
per model and tool, cumulative). The agent reads it after each model round (a hook on pi's
generation task) and before it is told something, and counts the difference since the last time
(kept in its storage, `cogs:usage`) as Bedrock input, output, cache read and cache write tokens
(five-minute and one-hour writes apart, as Bedrock prices them), and what pi's catalog says they
cost, which prices a model the list does not know. While an experiment runs, the arm the agent
is in follows the model in the detail (`us.anthropic.claude-sonnet-5-5#model=sonnet`, one tag
per experiment), which the prices read past. An agent that was never metered starts from
its ledger as it is: what it used before is not counted on the day COGS started. Once a day it
writes the size of its SQLite (`cogs_objects`), for the agents' storage.

**An agent's tool calls.** While it is in an arm, every result a tool call settles with (the
model's calls and a script's, and the errors pi writes itself: a tool that is not there, arguments
that do not fit, an interruption) is counted as `volume` `tool_calls`, and the failed ones as
`tool_errors`, with the arms as the detail (`#playbooks=off#prompt=short`), never the tool or its
arguments (src/agent/toolcount.js, a hook on pi's tool task). They are counted, not priced. A call
cut off and run again after an eviction may count twice.

**Cloudflare's analytics** (`src/cogs/rollup.js`, the Analytics SQL binding `ANALYTICS`, no
token) for what the Worker cannot see, about opspile's own resources only, by name
(`COGS_RESOURCES`, written by the deploy config; the account has other projects):

- Durable Objects (`events.durableObjectsInvocations`): requests and wall time per object of the
  Worker's script, as GB-seconds of 128 MB. An agent's object is named by its thread, so its
  duration is its customer's. A team room's WebSocket connections hibernate, so its `http`
  invocations (the connections) count as requests and not as duration. Invocations that overlap
  are billed once; the wall times are added up, so this is an upper bound.
- The Worker's CPU time and log events (`logs.workersLogs`): CPU from the invocations' own
  events (fetch, queue, scheduled), not a Durable Object's (its `fetch` too is duration), shared.
  An event above an invocation's most CPU time (15 minutes, `MAX_CPU_MS`) counts none: Cloudflare
  has logged negative CPU times, which the unsigned column reads as hundreds of millions of ms.
- Artifacts operations per repository (`events.artifactsEventsByNamespaceAccount`, without token
  minting): a knowledge base's are its customer's or team's (`knowledge_bases`), an end user's
  (kind `person`) those of the channel's customer and owning team it was last worked from
  (`owner_org`, `owner_team`, migration 0115; shared until an agent recorded them), the mirrors
  shared.
- What the buckets (`states.r2CombinedStorage`) and indexes (`states.vectorizeStorage`, times 768
  dimensions) hold, per day.

A query that fails leaves the day's rows of its services as they were, and the others are written.

**D1**: the day's messages and the threads started, per customer and team (`volume`), and, once a
day, what only D1 knows is kept: its own size (`meta.size_after`), the agents' storage
(`cogs_objects`), the full-text items (their number times the average upload of the last 30 days)
and the Workers Paid plan.

**The Access API** (`seatRows`, with `ACCESS_API_TOKEN` and `ACCESS_ACCOUNT_ID`), once a day too,
and written as `d1` rows: the account's Zero Trust seats (users with `access_seat` or
`gateway_seat`), one `seats` each, every one at $7 (the Free plan's 50 are not taken off: past
them, Pay-as-you-go bills every seat). A holder whose email is a person on ops teams is those teams', split evenly; anyone else's seat is
shared. The emails stay in the run. A failed read writes nothing, and the next run tries again.

**ClickHouse Cloud's bill** (src/cogs/clickhousecloud.js, with an API key of the organization:
`CLICKHOUSE_CLOUD_ORG`, `CLICKHOUSE_CLOUD_KEY_ID`, `CLICKHOUSE_CLOUD_KEY_SECRET`), every run,
written as `d1` rows of service `clickhouse`: what opspile's services in the organization (the
agents' memory; `CLICKHOUSE_CLOUD_SERVICES`, their compute and their warehouses' storage and
backups, where the organization holds others' too) cost each day, as the billing API says (`usageCost`), in ClickHouse Credits, a dollar each
at its list prices, by service (`detail`, its name) and part (compute, storage, backups, and the
rest of the day's total). Shared: the dashboard spreads it by messages. A day's records change
until ClickHouse Cloud locks them, so every run reads the last 31 days in one request and writes the
days whose rows changed; the hours of the last week get a day's cost spread evenly over its hours
(today's over those it has had), for the chart. A failed read writes nothing.

**The rollup.** The cron rolls up today and yesterday every run, and up to three of the last 30 days
that have no rows of a source yet (backfilling what Cloudflare's analytics and D1 still have; the
meter's counts start with it). A day of a source is replaced whole, writing only the rows that
changed and deleting the ones that are gone, so a run that changed nothing writes nothing.

**By the hour.** For the chart of a short period, the flow of the meter and of Cloudflare's
analytics is rolled up by the UTC hour too (`toHour(timestamp)`), into `cogs_hours`: the same
queries grouped by the hour as well, without what the buckets and indexes hold (stock), and
without D1's messages and storage. Separate queries, so a day with many objects active in many
hours cannot truncate the daily rows the totals come from. The same days, replaced the same way,
and up to three of the last seven before yesterday without hours yet; hours older than eight
days are deleted.

**The agents' drafts** (`src/draftevents.js`, `draft_events`, migration 0058). Every save, send
and discard of a shared draft (`src/drafts.js`) is recorded with who did it, the entry's customer
and team, and the draft it was about (its `created_at`, which stays through its versions). A draft
remembers who saved its first version (`origin`) and the latest text that person saved
(`origin_body`); a send says how it went out (as the person, as the opspile app, by the agent's
`post_message`) and how much the text sent differs from that, by word (`changed`, 0 to 1). So an
agent's draft a person sent is **accepted**: as it was (`changed` 0) or edited (in the reply box,
or saved over by a colleague first). One a person discarded is **discarded**, one the agent
discarded itself (`discard_draft`) **withdrawn**. An Undo saves the same text again: a save with no
draft, by the person who discarded one with that text (its hash, never the text) in the minute
before, deletes the discard's event and goes on as that draft, with its origin and what the origin
proposed: a draft somebody else changed and discarded keeps that text in `draft_undo` (migration
0065) for the minute, so the Undo is compared with it, not with the text that came back. The agent's
`post_message` that used no draft up is recorded as `posted`. The report reads the events as they
are (they are few), per customer and team; nothing is rolled up.

**The report** (`src/cogs/report.js`). Flow costs what the period used; per message and per thread
it is divided by the period's messages and new threads of what is selected. These estimates, and
a month at this rate, count from the first whole day of the source that started last (each
source's first day is partial, and before it messages were counted without all of their cost),
and a month at this rate divides by the time so far (`estimateWindow`: today counts its hours). A
period that ends before then has no estimates. Stock costs a month:
each series at its average over the days it was measured. Shared rows are shared out by the
period's messages: a team's (a room's) over that team's customers, nobody's over everyone; then the
filters apply, so a customer's cost includes its share. The chart has about as many columns
whatever the period: by the hour for a week or less (from `cogs_hours`, while it has them, up to
the current hour), by the day up to 45 days, by the week (from Monday, cut to the period) for
longer; the totals and tables always come from the days. Its columns are by service, and asked
(`by`), by customer or team too: a customer's own rows and its share of the shared ones, the ten
biggest customers of what is selected apiece (or those picked) and the rest as `(other)`, so the
answer stays small. Where Cloudflare's analytics and the meter
count the same metric on the same day, Cloudflare's count is used. Per accepted draft (the flow
over the agents' drafts a person sent) and per agent reply (over those and the agents' own posts)
count from the first whole day of the drafts' events as well (`drafts.estimate`), so that a period
before they were recorded does not divide by none; a service's per accepted draft is its own flow,
so Bedrock's is what the agents' model cost per accepted draft. Costs are at the margin: the
allowances of a plan are listed with the prices, not subtracted. The experiments are on a page of
their own ("The Experiments page", below), each over its own window; the report has their arms in
the period only when asked (`experiments=arms`), and their names and arms' for the metrics'
details otherwise (`arms`). An experiment's arms are set side
by side (`experiments`, of what is selected, the newest first): per arm, the Bedrock tokens, cost
and models, and what the experiment is judged by. The cache experiment by what the prompt (input,
cache reads and writes, which a cache policy does not change) cost per million tokens, which
compares the arms however the threads fell between them. The model experiment by the arm's
Bedrock cost per accepted draft: the agents' drafts are counted by the arm their thread is
pinned to (`agent_arms`), those started in the period, with what became of them whenever it did,
so a draft written by Sonnet and sent the day after the period still counts for Sonnet; a pinned
thread's tokens carry its arm whenever they are used, until the experiment is released
(`released`), after which neither its drafts nor its tokens count for an arm. The cost is
all of the arm's model use, drafts or not, so a model that drafts less or worse pays for it. With
a few dozen accepted drafts a week, each arm's count carries its 95% interval (`margin`,
1.96/√n). The playbooks experiment by the arm's Bedrock cost per reply (`perReply`: per accepted
draft or post of the agent's own, `measure: 'replies'`), the drafts and posts counted by their
thread's arm as the model experiment's, its interval of the replies' count. The prompt experiment
the same way. Every arm has the share of its agents' tool calls that failed beside it
(`toolErrorRate`, of `toolCalls`), of the customers and teams selected: an arm that is told less
may cost less per reply and fail more. Beside the drafts, an
experiment measured by them (but a pinned one) has what its arms' agents did
(`experimentActions`), since the cost alone favours an arm that does less: the agents of the arm's
threads (or of its customers, and their knowledge-base agents, for one by customer) record each
action that took effect (`agent_actions`, migration 0132, `src/agentactions.js`): a commit with
kb_write or draw_stack (with its files), a resolution (resolve_thread, and its undo), a label
(label_thread), a follow-up (ask_teammate, sidebar_followup, wakeup_after, wakeup_after_idle,
request_membership). Each is counted per thread of the arm: per thread with a message in the
window (one of its messages' times in it, not a span of the thread's that overlaps it), in a
channel with an agent (`windowThreads`, `src/experimentstates.js`), which the arms do not change,
so that it compares them however the threads fell; with its interval (of the count) and against
the baseline arm, from the first action recorded where that is after the window opened
(`actionsSince`). The prompt experiment's arms have it too: a prompt that says less may also file,
resolve and follow up less. An experiment with `states` also has how its arms' threads stood at
the period's latest hourly count (`experiment_states`): how many are not resolved, and how many of
those wait on the team. The quiet experiment
the same, a draft, an action and a thread by its thread's channel's arm (the thread's row,
`threads.channel_id`; a knowledge-base agent is in no arm of it), with the turns each arm took,
those in quiet channels, those it let pass (by kind) and what the model cost after the turns
taken in quiet channels (`turns`, from `quiet_turns`, `experimentTurns`). Every experiment with
`past` has each arm against its own past (`past`, `pastOf`, from the cron's comparison in R2;
below), of the customers and teams selected, the window so far whatever the period.

**How an experiment is set against its past.** An experiment's arm is a pure function of its
unit's key (`assignedArm` of `unitOf`: a thread's agent, a customer, a channel), so a unit has its
arm for the days before the window too, and the arms can be compared with what their own units did
then. That matters where a few units carry most of the cost and the hash left arms that differ
before the experiment does anything (the quiet experiment's channels; the dream experiment's
customers, where one carries a third of an arm's cost), and wherever something changed for
everyone between the two periods (another experiment, the nights a window has had so far, a
deploy): set against its own past, each arm keeps only its own change. The experiments with `past`
(`PASTS` in `src/experimentpast.js`: the playbooks, memory, prompt, wrap-up, quiet and dream
experiments; not the cache, model and compaction experiments, pinned or over before it) are each
judged by the other arm's change over the baseline's, a difference in differences taken as a ratio
of ratios (`pastOf` in `src/cogs/report.js`): of the cost and the turns per unit and day, of the
experiment's measure (the cost per reply; per accepted draft for the dream experiment), of the
share of tool calls that failed, and of the action tools' calls a day (below). Each comes with its
95% interval by the delta method with every unit a cluster (`logRatio`: a unit's window and past
together, so a unit that carries much carries its weight in the interval), and again without each
arm's largest unit by its cost. The card says how many units each arm had before and in the
window: a thread that began in the window has no past, and one that ended before it none in the
window; both count, with nothing in the other period. And how much of each arm's cost its largest
unit and its largest customer carried, before and in the window, so that it shows when one unit
decides the result.

No record but the agents' transcripts has what a thread's or a channel's agents cost (COGS has
customers and teams, and arms only from the window on), so the comparison reads them from the
agents' memory (`src/agent/memorydb.js`, `entries`, deduplicated), as each team's user, for both
periods alike: the turns (what the agents were told), what their model cost (pi's catalog prices),
their tool calls and those that failed, and the calls that did not fail of the tools that stand for
what the agents did (`ACTION_TOOLS` in `src/agentactions.js`: kb_write and draw_stack for knowledge,
resolve_thread, and the follow-ups'). Those are calls, not the actions `agent_actions` counts (which
began 2026-12-08, after most of these pasts): a call may have changed nothing, resolve_thread
undoes too, and the labels are left out, as label_thread also reads them. Each team's memory is read
two ways, added up in ClickHouse and a page at a time (at most 200 rows, fewer where a page of
Teams' long thread keys would pass the reader's 64 KB; a row read twice, as rows written meanwhile
move the pages, is one): by agent and slot, the slots every period's edges, so that a row is what an
agent did in a stretch inside one period of each experiment (the experiments by thread and by
customer, a customer's knowledge-base agents too, which dream); and by channel and hour, for the
quiet experiment. The replies come from `draft_events`, by thread: a draft by when it was started,
accepted where a person sent it. The five-minute cron builds it all once an hour while a window is
open, in turn with the heavy jobs, and an experiment once more an hour after its window closed
(again hourly for a day, where a team could not be read), after which it is kept as it is and not
read again, into `snapshots/experiment-pasts.json` in `CHANNELS`; the dashboard only reads it, once
for every card. On production data a build takes about 8 seconds: some 85 queries of the memory
(the largest page 40 KB, 0.7 s), three reads of D1 (50k rows read), an object of about 0.5 MB. It
needs the `MEMORY_CLICKHOUSE_*` bindings until an hour after the last of those windows closes (the
dream experiment's, 2027-01-13 15:00 UTC): without them nothing is built, a card without a build says
that its comparison needs the agents' memory, and one whose last build is from before its window
closed shows it, with its time, and says it is not built again. The two weeks before have no counts
of what the agents did as `agent_actions` has them, and no labels; the card says so.

**The Experiments page** (`/inbox/cogs/experiments`, `ui/experiments.js`, `GET
/api/admin/cogs/experiments`, `src/cogs/experiments.js`; the admin team's). COGS has its views
beside each other in its toolbar, the costs, the experiments, their metrics and the impact (below,
"Impact"), and a card on the costs that says which experiments run and opens them. Every experiment is read over its own window, whatever the
costs' period (the customers and teams picked come along, as a filter): the agents' tagged rows of
`cogs_usage` from the first window on (`armRows`), their drafts, what their agents did, the quiet
experiment's turns and the comparison with the past, as `experimentsOf` sets them side by side,
each clamped to its window. The page has:

- a **timeline** (a Gantt chart): a row an experiment, its window a bar by its status (running,
  scheduled, planned, ended, or by what came of it), the days before it that it is set against
  outlined, a pinned experiment's threads held in their arm after it until it was released, its
  amendments as diamonds, a dot where the code does otherwise than its plan; the events, what
  changed for every arm at once, as dashed lines across every row, and today. It shows at a
  glance which experiments ran at once and what fell into their windows or their pre-periods;
- the running experiments' **scorecards**: per experiment its primary metric's change against
  the baseline as a forest plot's row (the 95% interval a bar, the estimate a tick, no change in
  the middle, one scale for all), green or red only where the interval leaves out no change, its
  guardrails as badges (held, breached, unclear), and its registration (pre-registered, late,
  amended, the code differs);
- which experiments **ran at once**, as a matrix (below, "Experiments that overlap");
- the ended experiments with what came of them, and the events, which the admin team adds and
  removes there.

An experiment's own page (`/inbox/cogs/experiments/<id>`) has its plan with every amendment and
deviation, a scorecard of every metric its plan names (each arm's value, the change, how it was
estimated, what it says; an `exploratory` metric, one the plan did not name when the window
opened, is judged by nothing), its primary metric day by day as the window added up (where its
facts are counted by day: what an estimate that has not settled looks like), each experiment it
crossed (the 2×2 of their units, what each cell cost and replied, the split's χ², and the
interaction both ways), the days before it (were the arms alike, how many of the window's units
were there before, what changed and what else ran in them), and, folded, the arms' tables as the
dashboard had them, the comparison with the past's difference in differences among them. The
metrics' catalog is `/inbox/cogs/experiments/_metrics`.

**Experiments' plans and metrics** (`src/experimentplans.js`, `src/experimentmetrics.js`,
migration 0139). What an experiment is judged by is data in D1, not code. A **metric**
(`experiment_metrics`) is a ratio of two **facts**, the numbers the code counts per arm (`FACTS`:
Bedrock's cost and tokens, the tool calls and those that failed, the drafts started, accepted and
decided, the agents' posts and replies, the threads with a message in the window, the knowledge
commits, resolutions and follow-ups, the threads open and waiting at the latest hourly count, the
quiet experiment's turns), times a `scale`, with which way is better and how it is shown; a
`proportion` counts a part of its denominator. `cost_per_reply` is `bedrock_usd` over `replies`. A
new fact needs code (where it is counted); a new metric of those facts does not. Each arm's value
has its interval from the counts in it: a count is as uncertain as a Poisson count of its size, so
a ratio's log varies by one over each count in it (a share's by the binomial's), and dollars,
tokens and an arm's units are taken as measured; the change against the baseline adds both arms'.
That is what the window's totals can say. A **plan** (`experiment_plans`) says, per experiment,
its hypothesis, its primary metric, its secondary metrics, its guardrails (each a metric and how
much worse it may get), the smallest effect worth finding and the decision rule; its window, unit
and arms (the code's for an experiment in `src/experiments.js`; its own for one not in the code
yet, shown as planned unless it schedules a model comparison); and once its window closed, what
came of it (shipped, dropped, a tie, extended) and why. Every save is a new version with its
number as the key (two saves of one version meet there, and the second is told to load it again),
with the metric definitions copied in, so that changing a metric does not change a plan. A metric is
versioned the same way. A version saved before the window opened is the registration, and the
latest of those is **locked** when it opens: one saved after it is an **amendment**, which says
why, and the page lists each with what it changed. Each version is read by the window in force
when it was saved (the code's, else the version before's), so that an amendment that moves the
start later does not turn the earlier ones into a registration, nor dodge its own reason
([PlanVersions.tla](models/PlanVersions.tla)). A plan registered after its window opened is
late, which the page says (the nine experiments that were in the code when the register came are
registered late, from their code and this document, migration 0139, with the events of their
windows). Where the code's window, unit, arms or baseline differ from the plan's, the page shows
the **deviation**: a plan cannot move an experiment defined in code, but a
difference is not lost either. The admin team writes all of it on the page (`PUT
/api/admin/cogs/experiments/plans`, `…/metrics`, `POST`/`DELETE …/events`).

**Which metrics are worth keeping** (`src/metricreview.js`, `GET
/api/admin/cogs/experiments/metrics`, the Metrics view). A metric is worth its place in a plan
when it tells something the others do not; one that moves with another in every experiment, or
whose interval is wider than any effect worth finding, only lengthens the scorecards. The Metrics
view reviews the catalog against every experiment that ran (unpinned, of the customers and teams
picked) and says, per metric, what it is: a **duplicate** (another's numerator, denominator, type
and scale), **redundant** (what an experiment estimates of it moves with what it estimates of
another), **too noisy** (the smallest change it could find in the median experiment, at 80% power
and 95% both sided, is above the largest of what the plans that name it mean to find with it: a
guardrail's margin, else the plan's smallest effect worth finding, ±50% where none says one), **unused** (no plan names it), **not measured yet**, or **useful**. How
much two metrics move together is the correlation of their estimated changes, not of their levels:
per unit where both are counted per unit, by the delta method over the units of the comparison with
the past in the window, the two arms' covariances added, pooled over the experiments by Fisher's z;
else per day, the correlation of their daily changes (the other arm's over the baseline's) over the
experiments' days. Two are redundant where even the near end of that correlation's 95% interval is
0.9 or more (0.7: they largely overlap), so that a few days that happen to move together drop
nothing. Of every group that measures the same, through one another too (A as B, B as C), the view
keeps one, the one the plans lean on (their primary metric first, then named at all), then the
more sensitive, then the older, so that none is kept for one and dropped for another; its first card,
**What to drop**, says why for each of the others, with the plans that name it and a button that
retires it (but a primary metric too noisy for its plans, whose windows are what is short); a matrix of every pair's correlation (shaded by the near end) shows how they all move
together. A **retired** metric is a version with `retired` (`saveMetric`): the plans that copied it
keep it and are judged by it, a plan that names it still offers it, and no other plan does; it
comes back with **Restore**, a version without.

What a metric could find is read the way the plans use it: a fall for one whose lower is better
(1 − e^(−kσ)), a rise for one whose higher is, since the two differ much where σ is large (±290%
up is −75% down); from CUPED's interval where the units' numbers are there, else the window's per
unit, else the counts'; and for a running experiment at its window's end, its standard error
shrunk by the square root of the share of the window it has had (its data grow with its days),
with what it could find so far beside it. Judged on a running experiment's first days, every
metric would be too noisy. Where most metrics are too noisy anyway, the view says why: the
experiments are too small for them. The agents' replies and accepted drafts are a few a day,
almost all of one team's, and a ratio over a few dozen counts cannot tell a 20% change from chance
in two weeks (the compaction experiment, whole, could find −50% per accepted draft). And it offers
**metrics the catalog could have** (`CANDIDATES`): ratios of what is plentiful (the cost per turn
and per thread, the turns and replies per thread, tool calls per turn), each with what it would
find in the same experiments against what the plans mean to find and what of the catalog it
measures the same as, with **Add**, which opens the new metric's form filled in; nothing is added
until it is saved.

**The hierarchy of metrics** (`LEVELS` in `src/experimentmetrics.js`, migration 0145). Every
metric has a level, from what an experiment wants to what tells how it gets there:

- **outcome**, what became of the threads (`src/experimentoutcomes.js`): *resolved within a week*
  (of the threads the customer wrote in during the window, a week old, those resolved within the
  week of it by a staff ✅ on the root or the agent's resolution; Clef's label has no time and does
  not count), *answered within a day* (a day old, and answered within it by our side: a person's
  post, a draft sent, the agent's own post), and *cost per resolved thread*. Per thread, so they
  count hundreds where the drafts count dozens; decide by them where the experiment is large
  enough. And the Impact view's, as paces (below, "Impact as an experiment's metrics"):
  *resolution pace*, *resolved within a week of the reply*, *de-escalation pace* and *first reply
  pace*;
- **value**, what the agent's work came to: *acceptance*, *cost per accepted draft*, *cost per
  reply*, and *engaged, then answered* (of the threads where someone engaged the agent, in its
  sidebar or by a decision on its draft, those where that person answered the customer within the
  day of it; a draft they sent is that answer). The last is conditional on the engagement, which the arm may change (a better agent
  draws in colleagues who answer less), so it explains an arm's outcome and judges nothing: the
  outcome to compare is *answered within a day*, over every thread;
- **leading**, what moves first and often, the mechanism: *agent engagement* (of the threads two
  days old, those where someone engaged the agent within the day after the customer wrote), *text changed in sent drafts* (how close the agent came), *agent
  actions per thread* (knowledge, resolutions and follow-ups together: each too rare alone), the
  cost per turn and the prompt's; it decides nothing, but an outcome that moved where these did not
  is suspect;
- **guardrail**, clear-cut, which vetoes: tool errors, threads left open, waiting on us.

A plan's primary metric is the highest the experiment is large enough for, as the Metrics view's
review says (what it finds against what the plan means to find): an outcome where it can, else the
agent's value. The Metrics view groups the catalog by level, the scorecards and the plan form
show each metric's, and of two that measure the same the review keeps the one nearer the outcome.
A thread counts in an outcome only once it is old enough (`horizon`): a day for answered, two for
engagement, a week for resolved. Where its threads' events could not be read (D1 not answering),
the outcomes are left out, not counted as none, and the rest of the page stands. So a running experiment's outcomes are of its older threads, and an ended one's grow
for a week after its window closes; the scorecard marks such a metric *final* on the day the last
of its threads is old enough. A metric whose plan was saved before there were levels takes the
catalog's; the levels came as new versions of the metrics, so the plans keep what they copied.

**Extending for power** (`src/experimentpower.js`, the Power card of an experiment's page). An
experiment's window is set from how uncertain its metrics are, never from what they show: running
until the interval leaves out no change, looking every day, finds an effect where there is none far
more often than the 5% the interval promises. A metric's interval so far is its log's standard
error σ; its data grow with the days, so σ shrinks as one over the square root of them, and by the
window's end it finds what σ·√(elapsed/length) finds (80% power, 95% both sided). The window that
finds what the plan means to find (`mde`; a guardrail its margin) is elapsed·(σ/σ_d)² days long.
The Power card has, per metric the plan names, what it finds by the end, what the plan means to
find, and the window it needs: enough, a date, or more than four times the window (90 days at
most), past which no extension is offered and the card says to aim for a larger effect or a
metric that finds it. An outcome's data are its threads old enough (its horizon). Split by
customer or channel, more days add less than that, as the units' own differences do not shrink;
the card says so. For a running experiment's primary metric that needs more, **Extend** opens the
plan with the end that reaches it and the reason (what it finds, what it means to, the days it
needs, decided from the noise), as an amendment. The agents follow the window in
`src/experiments.js`, so a registered extension is pending until the code has it: the card, the
list's badges and the timeline (the extension dashed after the window) say so, with the line to
change, and it is not counted as a deviation meanwhile. The list marks a running experiment whose
primary metric is underpowered, with the date it needs.

**Experiments that overlap** (`src/experimentoverlap.js`). Each experiment splits its units by a
hash salted with its own id (mixed, `fmix`, since the compaction experiment), so two that run at
once cross: every unit of both is in one of the four cells of a 2×2. For every such pair, over the
finest of their two units (threads, channels, customers) of the threads with a message while either
ran: whether the arms crossed as chance would (`balance`, Pearson's χ²; a split that did not, the
FNV-1a parity `mixed` avoids, would make one experiment's arms the other's), and whether one's
effect on its primary metric depends on the other's arm (`interaction`): the metric in each cell
(the agents' cost and tool rows carry every arm they are in, `#prompt=short#wrapup=none`, and
their drafts are in both arms by their thread), the effect within each arm of the other, and the
ratio of the two, with its interval from the cells' counts. The page flags one only where that
interval, Bonferroni-corrected for the number of tests (two a pair), leaves out none: interactions
are rare (Kohavi et al., "A/B interactions: a call to relax", Microsoft, 2023), and most pairs say
none. A pinned experiment (the model experiment) is not crossed: its arms are its threads' pins,
not their hash. A metric whose facts are not counted by cell (what the agents did, how threads
stood) has no interaction.

**The past, rethought.** The difference in differences above sets each arm against its own units'
past. That works where the units persist (a channel, a customer), and adds little but noise where
they do not: an experiment by thread has most of its window's threads new in it, with no past, so
its two periods are different threads. The page keeps it, folded, and reads the units' numbers
three other ways (`pastEstimates`, from the same rows, `pastUnits`): **before** the window, the
other arm against the baseline when the experiment did nothing yet, which says how alike the split
made them (by chance, or a few large units); **within** the window alone, each unit a cluster
(`clustered`, the delta method), what the experiment did as uncertain as its units make it; and
**adjusted** for each unit's own past by CUPED (Deng et al., 2013; `cuped`, with the delta method
for a ratio metric: each unit's linearized window value against its linearized past, the slope
from both arms together, every unit's past the same function in both arms), which is what a
metric is judged by where it is there. CUPED cannot widen the interval (the page says by how much
it narrowed it), a unit without a past is in it with none and adjusts nothing, and a past that
differs between the arms by chance is taken out rather than carried, as the plain comparison would.
The page says how many of the window's units had a past, and calls the difference in differences
unreliable where fewer than half did. The pre-period is drawn on the timeline, and the page lists
what changed in it and what else ran then: the comparison is only as good as those days are like
the window's.

The big numbers have their trends (`trends`): each against the same days a period earlier, shifted
by the period's length so that a week's weekdays meet theirs, whole days only (today is not over;
`trendWindows`), from three whole days up, a day each for two weeks or less, a week or a few each
for longer (at most 13 a window). Each number is a ratio of what those days add up to (the flow
over the days, over the messages, the accepted drafts over the decided ones, …), with a ratio
estimator's variance from how the days scatter around it (`ratioOf`), and a change is clear when
Student's t at 95% says so (`compare`); otherwise it is `steady`. A window is shared out by its own
messages, and the filters apply as they do to the period. The costs' trends need the earlier window
to start on or after the first whole day of every source, the drafts' on or after theirs; without,
they are left out.

### Impact

How opspile gets support cases moving: the **Impact** view of the Experiments page
(`/inbox/cogs/experiments/_impact`, `GET /api/admin/cogs/impact`, `src/impact.js`; the admin
team's), over the last 4, 8 or 13 weeks (`days`), the customers and teams picked as a filter. It
answers five questions for the cases worked with opspile against those worked without it:

- **faster**: is a case resolved sooner after Adobe's first reply?
- **likely**: is it resolved within a week of that reply more often?
- **deescalate**: does a case that was high or critical calm down sooner (its urgency falls
  below what it was, or it is resolved), from the first time it was?
- **response**: does a person answer a customer who waits (in the period's cases) sooner on the
  days they use opspile than on their days without it?
- **reach**: does a person reach more customers (distinct ones they posted to) on the days they
  use opspile, of the days they posted?

**Using opspile** is a day with a sign-in (`signins`, migration 0172, `src/usage.js`): a page
loaded (its `/api/me`) or something done there (any request but a GET), or a tool called from an
MCP client, once per person, UTC day and way in (`web`, `mcp`). Not the polls of a tab left open.
An isolate remembers the days it wrote; another isolate's write of the same day is ignored. The
days before the migration are inferred from what people did in the inbox (`trace`: a thread
opened there, a draft saved, sent or discarded, a sidebar message, a post as the app), which
misses days and leans to the days they posted; the view says from when sign-ins are recorded.

A **case** is an inbox entry of a customer's channel (not a vendor's, as the posts that reach
customers are not: `CUSTOMERS`) whose root is in the period, from its customer's first message. It
is **worked with opspile** from the first time anyone from Adobe worked it with opspile
(`engagedAt`), whenever that came, before Adobe's first reply, with it or long after: a post of
someone who used opspile that day, a post as the app or sent from opspile, the agent's own post, a
message to its agent in the sidebar, a decision on its agent's draft. People work a case with
opspile all along, not only at its first reply, so every engagement counts. A case is followed from
Adobe's first reply (`faster`, `likely`) or from the first time it was high or critical
(`deescalate`), for up to 30 days. Its time before it was first worked with opspile counts as
without it, its time after as with it (`stretch`: the case is two rows of src/survival.js, the
counting-process form of a covariate that changes). Grouping a case by whether it was ever worked
with opspile would credit opspile with the hours before it was, which a case that stays open
longer has more of: the ever-worked ones would look slower for having lasted long enough to be
worked. Its resolution is the first resolved judgement after the reply, and its urgency at a time
the latest judgement then (the agent's where it is later than Clef's).
`response` and `reach` compare each person with themselves: only the people with days of both
kinds count, each a cluster.

A time to an event is compared by the **pace** of the two groups (`src/survival.js`
`hazardRatio`): at any moment, how much likelier a case still waiting is to get there next with
opspile than without. Every case is counted for as long as it was followed, resolved or not (a
median does not exist while fewer than half are resolved, which is most of the time). It is Cox's
estimate of the one covariate (Breslow's ties), with entry times, its 95% interval from the rows'
score residuals summed by customer (a case's two rows together), so that a few large customers do
not make it look surer than it is. Each side's median and shares are its own Kaplan–Meier curve, a
case that joined it late counted from then (Simon and Makuch). **likely** is the share resolved
within a week from those curves, group against group, its 95% interval from 200 resamples of the
customers (60 for each driver), the same on every run. A count per day is the ratio of the groups'
means, each person a cluster (`experimentmetrics.js` `clustered`). A comparison with fewer than 10
subjects or 5 events a side, or 5 clusters, has no answer, never "no change".

These compare; they do not prove. The people, customers and cases that come to opspile may differ in
other ways. Below the questions, **what moves them**: each experiment's arm against its baseline,
over the cases that began in its window (assigned at random, so a difference is what the arm did, an
arm a case's all along; `response` there is the pace of the case's first reply), and each agent
tool: a case's time from its agent's first use of the tool on, against its time before, counted from
its agent's first use of any tool (a case with its agent at work), whenever it came. The tools are
not assigned at random: theirs is an association, not a cause. `reach` is a person's, which arms and
tools are not.

**Impact as an experiment's metrics** (migrations 20261218200800, 20261219120337). The same cases,
counted per arm of every experiment with its window in the period (src/experiments.js's and the
admin team's model comparisons, a pinned one's arm the thread's pin), are facts of the metrics'
catalog (`impact_*` in `src/experimentmetrics.js` FACTS; `experimentImpact`, read with the outcomes
by `src/cogs/report.js` `periodExperiments`, each arm's `outcomes.impact`), so a new experiment's
plan can name them: *resolution pace* (cases resolved after Adobe's first reply per case-day open
after it), *resolved within a week of the reply*, *de-escalation pace* (escalated cases calmed or
resolved per case-day escalated), *first reply pace* (cases given a first reply per case-day waiting
for it), *worked with opspile* (leading: the share of answered cases anyone from Adobe worked with
opspile at any time, `engagedAt`; its first version counted the first reply alone) and *time worked
with opspile* (leading: the share of the case-days after the first reply that came after it was
first worked with opspile). *De-escalation pace* v2 counts from a case's first time high or
critical, as the view does (`impact_calmed_any` over `impact_escalated_any_days`); v1, from the
first reply, keeps its facts, so the plans that copied it read what they did. A pace is a count over
the case-days at risk, every case followed for up to 30 days resolved or not: a Poisson rate, its
log's variance one over its events, and its change between two arms the ratio of their paces (the
exponential model's hazard ratio; the view's own comparison, Cox's estimate, assumes less). They are
final 30 days past the window's end (`horizon`), and nothing after that counts (`armImpact`'s
`close`), as though it were then: a case is followed until then at most, one first answered after it
is not answered, and a week's share counts the cases whose week after the reply ended by then. A
first reply can come late, so without that cut a fact would still change after the date the
scorecard calls final; with it, a case cut short counts the days it was followed, which a pace takes
as they are. A failure to read them leaves them out, as the outcomes are. *Customers reached* is a
person's, which no arm is, and is not one of them.

What is kept for it (migration 0172), every table append-only and idempotent (INSERT OR IGNORE on
its key, nothing read before it is written), so a redelivered job, a retry or two tabs write a row
once:

- `judgements`: every judgement of whether a thread is resolved and how urgent it is, with the
  time of the conversation it judges (`through`), which `labels` and `agent_labels` overwrite.
  Clef's at each label, in the label's batch (`src/judgements.js` `clefJudgements`; a question
  Clef failed to answer writes nothing); the agent's `resolve_thread` and `label_thread`, and what
  it takes back (`src/agentlabels.js`); a ✅ put on or taken off (`src/threads.js`
  `applyReaction`, and those with a time in a Teams snapshot), whose it was read when it is used.
  A label written again keeps the first; an older label written after a newer one is still what
  Clef said of the thread as it was. The migration keeps each thread's latest label, the agents'
  latest labels, their resolutions and reopenings, and the ✅ with a time: the history before it
  is lost.
- `person_posts`: a post sent from opspile, from the inbox's reply box or an MCP client
  (`post_as_user`, `post_as_bot`), as the person or as the app, by the platform's message id. A
  person's message that has none was written in Slack or Teams itself.
- `agent_tool_uses`: the first call of each tool by a thread's agent, a model's call or a
  script's, by name (`src/agent/tooluse.js`, a hook on pi's tool task beside COGS' count). The
  agent remembers which it wrote while it is awake. The migration fills in what the records show
  (knowledge written, resolutions, labels, titles, drafts, questions, requests, watches).

## People

Authors are normalized to `{ kind: person | bot | system, org, staff }`.

- On **Slack**, bot posts carry `bot_id` and no `user`, and Slack Connect marks people from
  another workspace with `user_team`.
- On **Discord**, bots carry `author.bot`, webhooks `webhook_id`. Discord shares no email
  with bots, so a member is staff when they have one of the `DISCORD_STAFF_ROLES`
  (`identities.staff`), or when they connected the account in the inbox (OAuth `identify`),
  which links it to their person: their posts move their watermark and count as theirs. One
  with a staff role that they did not connect the admin team links to them ("Adobe's accounts
  that say nothing of whose they are", below).
- On **Teams**, the support tenant invites everyone as a guest, staff included, so
  `userType` and `tenantId` do not distinguish staff from customers. The organization is
  derived from the person's **mail domain** instead. The one exception is the tenant's own
  admin accounts: members, not guests, whose user name begins `owner_` (`owner_` and the
  initials of the Adobe person who uses one, mailed at the tenant's own domain). They are
  staff by themselves (`isHostAdmin` in `src/lookup.js`, `identities.staff`), and the admin
  team says whose each is ("Adobe's accounts that say nothing of whose they are", below), so
  it shows as that person. Bot posts carry `from.application`; a
  bot (`applicationIdentityType: bot`) keeps its id as its identity, webhooks and connectors
  stay anonymous.

**One account a person** (`src/accounts.js`). Someone can have several accounts in one
workspace or tenant: on Slack, besides their account of the Enterprise Grid, one of another
workspace of the grid, or their own workspace's account seen through Slack Connect (a shared
channel's `user_team`, kept as `identities.home`), or a guest account. D1 already knows them as
one: identities are linked to their person by mail address (`identities.person`), and accounts
of people outside Adobe, who have no `people` row, are one person's when they have one mail
address. Wherever people are listed or ranked for a thread, each person is there once, by their
**account for the thread**, and their other accounts count as that one: the mention suggestions
and their pool (`GET /api/mentionable`), the mentions a reply, an edit or an agent's `@Name`
makes (`knownMentions`, `mentionsByName`, and so the colleagues a post adds to the channel), the
expert finder (`findExperts`, `GET /api/experts`, `list_experts`), the agents' suggestions
(`suggest_expert`) and the ✕ on one, and `find_member`. The account for the thread is, of the
person's, the first by:

1. of the thread's own workspace or tenant (no other `home`, or the channel's workspace) and in
   its channel (listed in `channel_members`, or posted there; on Teams, in its Teams team);
2. in its channel at all, then of its own workspace at all: a mention reaches someone in the
   channel, and the inbox can add a colleague of its own workspace to it (an account of another
   workspace it cannot);
3. their own account before one the admin team linked to them (`identities.linked_at`: a host
   tenant's admin account, which they use only to run the tenant, or a Discord account with a
   staff role they never connected), then a full member before a
   guest (`identities.guest`, migration 0061: Slack's `is_restricted` or
   `is_ultra_restricted`, Graph's `userType`; NULL until the account is looked up again);
4. the one that posted in the last 90 days, then the one with the most messages in the last 180,
   in the most channels, that posted last, and by id.

What the signals say of the person adds up over all of their accounts and goes to that one: the
finder's history, response times and affinities are by person already (`messages.person`,
`mentions.person`); a suggestion is in the thread or channel when any of their accounts is, finds
them by the names and logins of all of them, and has the affinity of the person (or, for someone
D1 has no person for, of their accounts together). An agent's suggestion is kept as the person's
account for the thread, and one kept by another of their accounts (made before) shows as it; a ✕
on any of them leaves the person out.

**Profile cards.** Hovering over (focusing, or tapping) a name or avatar in the inbox shows
what opspile knows about the person: name, picture, platform account, job title and company
(Slack profile title, Graph `jobTitle` and `companyName`, cached with the identity), mail
domain, ops teams, the channel's org, and above all who they are to us:

- **Adobe**: staff (a person marked staff, or a mail domain in `STAFF_DOMAINS`); a bot an
  admin said is Adobe's, or the opspile app's own, is staff too, but its card still says **Bot**;
- **Partner**: their mail domain, or a parent domain, is a partner's (agencies and system
  integrators; "Partner domains" below), and the card names the partner;
- **Customer**: anyone else; the card notes when their domain is not the usual customer
  domain of the channel, which is how an unlisted partner shows up;
- in a public channel ("Public channels"), **Customer: Acme** for someone of a customer's own
  mail domain (`customer` on the card, `customerDomains`), and **Community** for anyone else
  outside Adobe and its partners;
- **Bot**.

The cards travel with the inbox and thread payloads (`profiles`, keyed by
`messages.author_key`), so a hover costs no request. The list's cards have the mail domain
only; a thread's (`/api/thread`), for a staff viewer, a person's full mail address too (`email`),
shown on the card with a copy button and the icon of its domain (handy when a customer asks for
access to a site). The address is the person's the account is linked to, where they have one (so
an account without an address of its own, as a Discord one, shows it too), else the account's
own; the mail domain and who someone is to us stay the account's. A card keeps the address it
learnt when the list draws it again.

**Partner domains.** Which mail domains are a partner's is one list, `partnerDomains` in
src/partners.js, that everything which tells people apart asks (the cards, mentions, a customer's
people, its "Who" and `partnerCount`, the ClickHouse export's `relation`), never `partner_domains`
itself. It is found, not kept by hand: the usual mail domains of the people outside Adobe who
post in the threads of each org of type `partner` (`derive`):

- a partner's first domain is the one that names it (its slug or display name, as `acme.co.uk`
  names `acme`), else the one most of its people write from; its other domains count when nearly
  as many of its people (half the busiest one's) write from them, or when they have the first
  one's name (`acme.co.uk` beside `acme.com`);
- free mail, Microsoft tenant and staff domains never count (`orgDomain`, src/favicons.js);
- a customer's own domain is never a partner's: one that names a customer in whose threads its
  people post; one whose org part is that of a customer's icon (`orgs.icon`, a domain or the host
  of its URL, `iconDomain`), since a subsidiary's people may write from its parent's domain; and,
  for any but a partner's first domain, one most of a customer's people write from. A partner's first domain may well be the domain most people in a customer's channel write
  from, where only the partner's people post: that is how partners work, so it stays;
- a domain two partners have is the one's with more of its people there;
- a domain of a partner's very name (its name part is the slug's or the display name's, `acme.com`
  of `acme`) is that partner's wherever its people post, though none of them posted in the
  partner's own threads, unless it names a customer they post for or is a customer's icon's: in a
  customer's channel they would else be the customer's people;
- a domain that names one other partner org and not the partner whose people write from it is the
  one's it names, though that one's people post nowhere the inbox reads their mail (Slack Connect
  hides it): an agency that was bought still has its own org, its channels and its people, who
  write from the parent's domain, and the parent's customers are not the agency's;
- each is named by its org's display name.

Guessing from "not staff and not the customer's domain" would call a customer's second domain a
partner; this starts from the orgs said to be partners instead, and leaves out what names a
customer. The regular cron groups the messages into counts per org and domain in D1 (migration
0122), from two indexes that have only what it counts (`messages_outside`, `threads_said`), not from
the messages and the threads themselves, most of which are alerts. Cold inboxes read those counts rather than grouping every message again. Before the
first refresh, after an hour without one, or on an explicit refresh, the same query runs live.
An isolate keeps what it derived only for the remaining hour of its inputs; what changes it (an org's
name, type or icon, a merge, an edit of `partner_domains`) forgets it in its own isolate, and the
others find it again within the hour (docs/STATE-MACHINES.md, "Partner domain"). The rows of `partner_domains` (migration 0109) are the admin team's over it,
under **Partner domains**, a tab of Customers' review (`GET`, `PUT`, `DELETE
/api/admin/partner-domains`), which adds nothing to its count: a
domain added by hand with a partner org or a name, a found one renamed or given to another partner,
and one that is not a partner's (`excluded`), which its subdomains are not either unless one of
them has a row of its own. The page also lists the domains left out as a customer's, each one
click from being the partner's.

For an Adobe person, the card is also who they are on their teams, as their card on their team's
overview has them (`person` of `GET /api/person`, src/person.js `personCard`; both cards are drawn
by ui/person.js): the best name, picture and title of any of their accounts (src/personsql.js),
their ops teams with their role on each (a link to the team's overview), their profile on each team
(their Contact in its knowledge base, for whoever may read it), and how often they post, their
expertise and products (each a link to the Topics page) and key customers, as their busiest team's
overview counts them (kept there five minutes, so the first card of a team's member costs that
team's numbers once).

Below that, the card says who the person is in the thread's knowledge bases: the description
of their Contact (`contacts/<first-last>.md`, see "Layout" under the knowledge bases) in its
customer's and in its teams' (the one it is filed under, those it is shared with), each with a
link to it in the editor, or that there is none yet. That is the one request a card makes
(`GET /api/person`, `src/kbpeople.js`), once per thread and person in a page: the Worker finds
the Contact by the account's mail address (`resource: mailto:`), else by any name it goes by
(the platform's name, handle and display names; the Contact's file name, title and `aliases`,
compared as `personSlug` makes them, so `Ops, Dana` is `dana-ops`; else, of two words or more, in
any order, as `personNameKey` makes them, so `Ops Dana` is too), in the knowledge bases the
viewer may read (src/kbaccess.js), and never sends the address. Contacts are parsed once per
blob and isolate. Bots have none. A click on someone's picture in the thread or the list (or the
card's *What should I know about …?*) opens the thread, enters its sidebar and asks its agent
that, where the thread has an agent and the viewer may talk to it; elsewhere the click does what
it did.

**Customer cards.** The same card, for a customer: hovering over (focusing, or tapping) its icon
or name wherever the inbox shows them (`data-org`, ui/inbox.js "customer cards") shows it. That is
the thread's icon in its header, the customer in a row of the list, its icon in the Customer
filter and in the personal view's column and headings, and the badge on the picture of one of
its people (their mail domain: the thread's customer's usual one or its icon, else the icon the
admin team set for another customer on the list; one matched to none keeps its tooltip). It says what the inbox has of the customer at once: its
name, icon and type, how many of its threads are on the list, wait on us and are unread, the
thread's channel (with its link on the platform, from the header) and its latest activity. Then
the numbers of its overview (`GET /api/customers/profile`, "Customer overview"), asked when its card first
shows and kept five minutes in the page: how much it says, week by week, how soon it is
answered, its people, the teams that work it, and what its threads are about and show, each a
link to the Topics page. Its foot leads to its overview in Customers (*Open profile*) and picks
it alone in the filters (*Only its threads*). A person's card links their channel's customer to
its overview too, and so does the foot of the header's tech stack dropdown. A tap on a filter's
icon still filters, and Enter on the header's icon still opens the thread on its platform.

### Team overview

A team's page in Teams opens at its overview (`ui/team.js`, from `GET /api/teams/profile?team=`,
`src/teamprofile.js`), which every internal user sees, as the Topics page: the members of the ops
teams and Adobe's people on none. What changes the team (its members, rules, channels and the
technologies it follows) is its second section, **Manage** (`/manage`), for its managers and
the admin team; its agent's sections follow. The overview is the team's last 26 weeks, from D1:

- the **team's threads**, its inbox's conversations (filed under it, in the channels shared with
  it, and those that show a technology it follows) with a message in the window, week by week:
  what Adobe's people said in them and what the customers and partners said, as a chart; and
  over it its numbers, each with a drawing of its own (`Overview.stats`, ui/overview.js): its
  people as faces as big as what each said, its customers' shares, the customers' part against
  Adobe's, its threads day by day (how many were active each day, `activity.days`, as a
  contribution graph) and its collaborators by team;
- its **people**, a card each: their picture and title (their accounts'), role, how often they
  post (anywhere in the inbox, a line of their weeks), and what sets them apart: Clef's areas and
  technologies of their threads, ranked by how much more of a member's messages are in the
  threads with one than of the team's (the lift) times the log of its threads, so a tag everyone
  has counts for its threads alone; a tag of one thread only where there is nothing more. Their
  key customers are those they posted the most for, and their profile on the team, their Contact in
  its knowledge base, is under their name (for whoever may read it). Those who did not post are
  listed after. A member who does not use the inbox has an invitation to it beside their Follow
  ("Inviting to the inbox", below);
- its **customers** (no internal or public org) and its **collaborators** (Adobe's people not on the team,
  a person's accounts as one, no workflow or bot account), ranked by what they said in its
  threads, each with their weeks;
- its **technologies**, by the layer of a stack: those it follows, those of its catalog, and the
  others Clef sees most in its threads, each with how many of its threads show it;
- its **knowledge base**, its entries by type (`kb_concepts`, the catalog left out), listed for
  whoever may read it (src/kbaccess.js) and counted for everyone else, and its stack drawing
  where someone drew one at `stack.md` of the team's knowledge base (`GET /api/kb/stack?team=`).

Names, numbers, pictures and titles only: no message text and no mail address. The team's threads'
messages are read once, by thread, day and Adobe's account (`fromDays`): the chart, the days, the
customers, the technologies and the collaborators are all counted from that. A team's numbers cost
the biggest team about two thirds of a second of D1, in three rounds: they are stored, and counted
again every hour ("Stored overviews").
`GET /api/teams` lists every team, for the list beside it.

### Inviting to the inbox

An Adobe person who does not use the inbox has an invitation to it on both their cards: the
inbox's profile card (`GET /api/person`'s `person.invite`) and their card on their team's overview
(`members[].invite`), drawn by `Person.invite` (ui/person.js). Someone uses the inbox once it kept
something of theirs (`USES_INBOX`, src/inboxinvite.js): a thread they opened there
(`watermarks.via = 'open'`, as the quiet channels have it), a post from it (`app_posts`), their
settings, a platform account they linked (`user_tokens`) or an MCP client they signed in
(`oauth_tokens`). Only their Slack account is invited, never you, and nobody while viewing as
someone.

The invitation is the address of a Slack DM with them (`slackDm`, Slack's `app_redirect`, in your
workspace of the Slack org you share, else theirs). Slack fills in no message from a link, so its
click copies one first, written for them from their card (`Person.inviteText`: their first name,
the threads of their busiest team, or the overview's, over its weeks, the customers they post for
the most, and a link to the team's view with its tour), and then opens the DM in a new tab, to
paste it there. It is computed on every view, never stored with the overview: whether someone
uses the inbox is the viewer's to know now. No mail address leaves the Worker.

### Customer overview

A customer's page in Customers opens at its overview too (`ui/customer.js`, from
`GET /api/customers/profile?org=`, `src/orgprofile.js`), every internal user's as a team's is: a
starting point for anyone at Adobe who is about to talk to the customer. Both overviews are drawn
with `ui/overview.js` (`Overview`) in `ui/spectrum-overview.css`. What changes the customer (who
follows it, its channels; its name, icon, type and merges for the admin team) is its second
section, **Manage** (`/manage`), for the members of the ops teams; its agent's sections follow.
Its title has a Follow of your own (its conversations in your personal view) and a link to its
threads in an inbox of yours, where one has them. The overview is the customer's last 26 weeks of
channel threads filed under it, from D1:

- its **threads**, week by week, as a stacked bar chart (where a team's has an area chart), broken
  down by the focus picked above it: who said it (its people, the partners', Adobe's), which of
  its people, the team a thread is filed under, its likeliest area (Clef's surest), technology,
  or its channel (`breakdowns`; a thread is in one part of each, the biggest seven parts shown and
  the rest as one); over it its numbers, and how soon Adobe **answers** a thread its people
  start: the
  median wait from their first message to Adobe's first post, over the threads started in the
  window (with how many of those have an answer, and every wait: its numbers draw each a dot);
  its numbers, over the chart, each have a drawing of their own (its people's faces, the part of
  each side, its weeks as cells, Adobe's people by team), as a team's do;
- its **people**, a card each: their picture and title, a partner's marked (its mail domain
  another partner's than its own, src/partners.js `partnerDomains`, as the profile cards have it),
  how often they post (in its threads, a line of their
  weeks), what they ask about (Clef's areas and technologies of their threads, ranked by their
  lift over the rest of its people, as a team's members are), and their profile there: their
  Contact in its knowledge base (`contacts/`, found by their name as src/kbpeople.js finds one),
  its description under their name, for whoever may read it. The cards are drawn by
  `ui/person.js`, as a team's members' and the inbox's profile cards are;
- **Adobe's people** in its threads (a person's accounts as one, no workflow or bot account),
  ranked by what they said there, with the teams they are on; and the **teams** that work it: by
  what their people said there, with the channels filed under or shared with each, and whether
  it follows the customer (a follow rule);
- what its threads are **about** (Clef's areas, by how many threads), and its **channels**, by
  what was said in each, with the team it is filed under and those it is shared with;
- its **technologies**, by the layer of a stack: those Clef sees most in its threads, and the
  parts of its stack drawing (`org_stacks`) for whoever may read its knowledge base;
- its **knowledge base**, its entries by type (`kb_concepts`, the catalog left out), listed for
  whoever may read it (src/kbaccess.js) and counted for everyone else, and its stack drawing
  (`GET /api/kb/stack?org=`);
- its **partners**, the agencies and system integrators that work for it (confirmed and likely,
  src/orgpartners.js `partnersOf`) or whose people posted in its threads, each a link to its page
  with what links them ("Partners").

A vendor's page is the other way round ("Vendors"), and a partner's has its customers, its people
wherever they post and what waits on Adobe first ("Partners").

Names, numbers, pictures and titles only: no message text and no mail address. The biggest
customer's numbers cost under a tenth of a second of D1, in three or four rounds (what its type adds
beside the lookups of names): they are stored, and counted again every hour while its threads move,
else every day ("Stored overviews").
`GET /api/customers` lists every customer for Adobe's people on no team, who do not get
`/api/admin/orgs`.

### Stored overviews

What was said in a team's or a customer's threads, and by whom, is most of what its overview
costs, and changes by the message: it is counted by the cron and stored (`profile_snapshots`,
src/profilesnapshots.js, src/profilerefresh.js), and a page reads one row. An overview has three
parts:

- **counted** (`teamCore`, `orgCore`): the chart, the people, the customers, the collaborators, the
  teams, the channels, the technologies, the answers, what a vendor's, a partner's or a customer's
  partners add. Stored, with the week its window ends in and a digest of the inputs it was counted
  with. The cron's run every 20 minutes counts again what is due, one after the other: one never
  counted (every team, every org with a thread in the window) or of an earlier week, the teams and
  the busiest orgs first; a team's an hour old, an org's an hour old whose threads moved since, any
  other org's a day old, these by how long they have been due;
- **inputs** (`teamInputs`, `orgInputs`): what people change on it, read on every view: a team's
  row, members and roles, followed technologies and areas, catalog and shared channels; an org's
  row, merge, follow rules, shared channels, stack drawing and the admin team's decisions on its
  partners; and for both the threads filed under it (how many, their rowids added up, from the
  index), so a thread refiled, a channel assigned or a merge counts both sides again. A stored overview counted with
  other inputs, of an earlier week, or older than `MAX_AGE_MS` (26 hours) is counted again by the
  view that finds it so, and stored for the next;
- **its knowledge base** (`teamKb`, `orgKb`): its entries and Contacts, read on every view and drawn
  over the counted part (`withTeamKb`, `withOrgKb`): its agents write it all day.

A run leaves D1 room for everyone else. It asks one query at a time, and none while those of the last
ten seconds took more than `ROOM_MS` (750 ms; `pacedDatabase`, src/d1pace.js), so ten seconds hold at
most that and one query; it reads a replica where there is one (`scanDatabase`). Most runs take about
a minute. It goes on for at most `LAST_MS` (four and a half minutes) of its five-minute tick, and
after D1 turned a query away only once that window is over. What one run counted together would be
due together again, so a run also counts a few ahead of their time where a later one would have more
than its share (`enough`): the teams spread over the hour's three runs, the quiet customers over the
day's. On a Monday, when all are due for the new week, and after an outage, they are all counted
within two hours or so, the teams in the first run.

So what was said shows within the hour (a quiet customer's within the day), what people change at
once, and names of others (an area's, a technology's, someone's title) with the next count. The
admin team's partner pairs (`kind` 'partners', src/orgpartners.js `keepPairs`) are the cron's
`sync` too, kept every hour and shown with each pair's row as it is now (`storedPairs`), for up to
six hours (`PAIRS_MAX_MS`) where the cron failed since: the
review's partners queue asks Clef for more (`live`) only while it is open.

### Vendors

An org of type `vendor` (`orgs.type`) is a company whose products or services Adobe uses: a CDN,
an observability or a translation service, a model provider. In its channels Adobe is the
customer: the team asks, and the vendor answers, investigates and fixes. So:

- **Clef** reads a vendor's thread with its header saying so (`Vendor: <slug> (Adobe is its customer
  here)`) and its people as the vendor's, and is asked `VENDOR_QUESTIONS` (src/label.js): who acts
  next is Adobe (reply, test, send logs, decide) or the vendor (answer, investigate, fix,
  escalate), urgency counts production impact at Adobe or its customers, and a ✅ by Adobe staff
  says it is resolved. The same questions in the same order: the topics were measured with a
  customer's. Its thread agent is told so too.
- **Who it waits on** (`waitingOn`, src/threads.js) is the vendor, `vendor`, whenever it waits on
  someone outside Adobe: labels from before say `customer`, and need no relabel. The inbox's
  status pile for one that waits too long is the silent one, its hint "chase them".
- Its **status posts** (a status page's bot, its newsletters) are alerts when an admin says their
  bot only posts alerts (`identities.alerts`, src/alertbots.js): nobody is waited on in them.
- Its **page** in Customers is the customer overview the other way round (`vendorNumbers`,
  src/vendors.js; ui/customer.js): its numbers are its open cases (its conversations of the window
  that are not resolved and wait on the vendor or on Adobe), how soon it **answers** what Adobe
  starts (the median wait from Adobe's first message to its first post; `answers.by` is `them`),
  its status posts and the customers on its products; then its open cases and its latest status
  posts, the customers whose threads of the window show one of its products (a technology whose
  catalog id is its slug or under it: `fastly/cdn` is Fastly's, as `products/<vendor>/` names
  it, src/catalog.js), by how many, and those of their threads that Clef says wait on a third
  party. The rest is a customer's.
- A team's **Vendors** section in Teams (`view=vendors`, `GET /api/teams/vendors?team=`,
  `teamVendors`; `TeamView.vendors` in ui/team.js), everyone's as the overview: the vendors the
  team files a channel of, shares or follows one of, whose threads its members posted in, or whose
  products its customers' threads show, each with its open cases, how soon it answers and whether
  its channels are in the team's inbox; a vendor's whose are not has a Follow for the team's
  managers and the admin team (`PUT /api/admin/org-follows`, a follow rule: every channel of it
  shared with the team). Above them what waits on a vendor in the team's inbox (the vendors' cases,
  and its customers' threads that wait on a third party), and the vendors' cases that wait on
  Adobe.

Who files a vendor's channel is the team that owns what Adobe uses it for: the one that is paged
when it breaks, or that builds the integration; the others follow it. A vendor Adobe is buying or
trying has a champion rather than a team: they follow it themselves. The counts on these pages are
everyone's at Adobe; a thread's title and its link only for whoever works it, on the team it is
filed under or one it is shared with (`visible`, src/vendors.js), so the lists say how many more
there are. Every conversation of the window that may wait on someone is read for the cases, however
many newer ones are resolved. A team's vendors are kept five minutes per isolate, as its overview,
and forgotten when a team starts or stops following one. A partner's page ("Partners") lists what
waits on Adobe the same way (`entriesOf`, `listRow` and `forViewer` of src/vendors.js), in its
channels and in the customers' threads its people are in.

## Customer portal

Some customers can use neither Slack nor Teams with Adobe: their company allows no chat tool
but its own. The **customer portal** is where the inbox reaches them: a second Worker
(`src/portal/worker.js`, deployed as `helix-opspile-portal`, `-test` for the test one) with its
own page, its own D1 database (`portal/migrations`) and nothing else. To the inbox it is a
**platform**, as Slack is, with the source `portal`:

```mermaid
flowchart LR
  C[Customer<br/>signed in by Access] --> PW[portal Worker<br/>page, API, D1]
  PW -- "events (OPSPILE: PortalSource)" --> IN[inbox Worker<br/>pile 1, then the queue]
  IN -- "post, edit, react, typing, open,<br/>decline, resend (PORTAL: PortalPlatform)" --> PW
  PW -. "status (OPSPILE: PortalSource)" .-> IN
```

Neither Worker reads the other's database. Each reaches the other through a service binding to
one named entrypoint, which only a Worker of the same account can bind: the portal's `OPSPILE` is
the inbox's `PortalSource` (`src/portalentry.js`: `events`, `technologies`, `status`), the inbox's `PORTAL`
the portal's `PortalPlatform` (`src/portal/platform.js`). Both bindings are optional, so either
Worker deploys without the other: an unbound portal keeps what happens in it in its outbox, and
an unbound inbox shows the portal's threads it has, and says that it cannot post there.

**Embedding hosts.** [Portal integration v1](PORTAL-INTEGRATION.md) is a separate service-only
path on this Worker. Access's verified service identity selects a registered host; a short-lived
assertion identifies its enrolled tenant and member, or, for a host that registered a trusted
identity provider (Adobe IMS), the user's own token and the provider's profile do. Each host/customer has one reserved channel
ID for team/customer routing and its own `<channel>.embed.invalid` lobby, never a sign-in domain.
It uses the same messages, inbox outbox and staff reply binding as the standalone portal. A
separate resumable feed contains public invalidations only, not the outbox or staff status. A
user-token host's caller who is not enrolled and sends becomes an access request in the portal's
database, which the admin team approves or declines in its inbox as it does a lobby's
([access requests](PORTAL-INTEGRATION.md#access-requests), `src/integrationrequests.js`).

**Signing in.** The standalone portal is behind its own Cloudflare Access application, whose only login
method is a one-time code by mail: a customer signs in with their work mail address, with no
account at any chat tool. The Worker verifies Access's token itself (`src/access.js`) and takes
only the mail address from it. `PORTAL_DOMAINS` lists the mail domains the portal is open to;
nobody else gets past its API, whatever Access lets in.

**Lobbies.** A customer is its mail domain, and its **lobby** is where its people wait for a
channel (`lobbies`, `members`). The first of a domain to sign in founds the lobby. Members
invite colleagues **of the same domain** by mail address; an invited colleague is in the lobby
from then on and joins when they first sign in, and anyone else of the domain is told whom to
ask. (Nothing is mailed: the member tells them where the portal is.) In the lobby they say
what the company is called, pick the **technologies** they use, and say what they need. The
technologies are Adobe's of every team's catalog (`tech_stack.portal`, set for each of Adobe's
products and features, src/catalog.js: Edge Delivery, Universal Editor, Assets, …, not the CDNs,
code hosts and categories the stack also has), each feature on its own under its product, each
id once as it is asked where no team's own replaces it (`portalTechnologies`,
src/portalsource.js), which the portal asks the inbox for and keeps for an hour
(`src/portal/tech.js`). A lobby's picks that a catalog move renamed are its new ids on both
sides: the inbox stores them so when the lobby's event arrives, and the portal rewrites its
lobbies when it refreshes the list, which names the ids each technology had (`moved_from`). Then they
**ask for a channel**.

**Portal requests.** A lobby that asked reaches the inbox as a `lobby` event, a snapshot of it
(what it picked, its note, its people), again with every change. The normalizer keeps the
latest as one row per lobby (`portal_requests`, `src/portalrequests.js`; an event older than
the row's `seq` changes nothing, so a replay does not either). The admin team sees each as a
thread of its inbox ("Requests as threads"), with the channel requests, and counted with them in
the header.
A request names the teams that **follow** a technology the lobby picked (`team_follows`): their
managers see it on their team's page.

- **Open channel** (`POST /api/admin/portal/open`): the portal makes the channel, and every
  member of the lobby is in it (a lobby's channels are all its members'; most lobbies have one).
  In the inbox the channel is filed **by hand** under a team and a customer (two `channel_id`
  rules with priority 10, as a manual assignment's), shared with more teams (`channel_teams`),
  and the customer gets a row in `orgs` when the inbox has not met it (named as it calls itself,
  with its domain's icon). The **welcome message** is posted in the channel as whoever opens
  it, which starts its first thread. The admin team picks any team and customer; a manager opens
  it for a team they manage that follows what the lobby picked, under the customer the inbox
  suggests. A lobby that has a channel can get another the same way.
  A customer that uploaded a logo has it as its icon there.
- **Decline** (`POST /api/admin/portal/decline`, the admin team): with a reason the customer
  reads in the lobby. They may ask again, which opens the request again.

**In the channel.** The customer's page is the personal inbox without the rest: the lobby's
channels (a picker when there is more than one), a channel's threads with what is new to you
and what Adobe resolved, and the thread picked, with a reply box. A thread is its first message
(its first line is the title) and the replies to it, shown as a **conversation**: the
customer's own people's messages on the right, a bubble each (one's own without a name),
Adobe's on the left, people and the app alike. Messages are markdown, and one's own can be
edited and deleted. Reactions are emoji; Adobe's ✅ on a thread's first message shows it
**resolved**, and writing again reopens it in the inbox as on any platform. The page asks for
the channel's threads every 15 seconds while it is on screen, and for the open thread's
status every four (see [Listening and the next answer](#listening-and-the-next-answer)),
which says when the thread changed: only then is it loaded again.

**Individual channels.** A channel's customers see each other's threads: a company's people work
together. Where each end user is their own customer (a product's users, of one organization or of
none, who ask each for themselves), the admin team makes the channel **individual** (portal
migration 0008, `channel_audiences`; [Individual channels](PORTAL-INTEGRATION.md#individual-channels)):
each customer sees only the threads they are in (`thread_members`: they started it, wrote in it, or
Adobe added them), and hears nothing of another's, neither its title nor that it is there. Every
customer read of the portal asks it (`theirs` in `src/portal/store.js`): a channel's list, a thread,
its status and who writes in it, its files, reactions and replies, whom one can mention, and the
integration's list, thread, badge, unread counts and feed with its watermark
(`src/portal/integration-read.js`). It is the channel's, not its org's: who sees what is the
portal's to enforce, which never reads the inbox's orgs, and a channel filed under Adobe's own,
internal org may be individual without that org becoming anything else (see "Partners" and
"Vendors" for what an org's type is). One org holds the whole channel, as any: nobody is an org of
their own. Adobe's side is as in any channel: its teams see, label, search and work every thread
in their inbox. The events of an individual channel say so (`channel.audience`), and setting it
sends a `channel` event, which says it either way; the inbox keeps the latest by the event's number
(`channel_audiences`, migration 0115) for the channel's **thread agents**, which work each end
user's thread apart from the others' (src/individual.js): they learn into that person's own
knowledge base, `kb-person` (see "An end user's knowledge base"), and not the org's; they read only
that person's threads of the channel (`list_channel_threads`, `read_thread`, `raw_message`, the
watches and the related threads, which find no other end user's) and no other channel
(`org_threads` and `any_thread` are off); and they are told to file in the team's knowledge base,
which every end user's agent reads, only what is true for everyone, and never to name another end
user or thread. The team's knowledge base, its instructions and its tools are as in any channel.

**Writing** there is **rich text** (`ui/richtext.js`): what is bold is bold in the box, a list
is a list, and nobody types markdown's marks, though a line that starts with `- `, `1. `, `> `
or three backticks becomes what it would be in markdown. The box takes Slack's formatting
shortcuts, with a toolbar for them (`ui/writing.js` names the keys, as for the inbox's reply
box). **Enter sends** and Shift+Enter starts a new line; on a touch screen, whose keyboard has
no Shift+Enter, Enter is the new line and the button sends. The page sends the box's HTML,
and the portal makes markdown of it (`src/portal/richtext.js`) through the syntax tree that
Teams' HTML goes through (`src/html.js`): what was typed stays as typed (a `*` is escaped),
and nothing of the HTML is kept, no image, no script, no link but to the web or a mail address.
A message is stored, delivered and shown as markdown, as before; `POST /api/post` still takes
`text` (markdown) from anything that is not the page. `@` suggests the people of the channel
(the lobby's who signed in, and the
Adobe people who wrote there), and a message **mentions** those whose `@Name` it has
(`messages.mentions`): the thread says "@ you" in their list until they read it. `:` suggests
emoji, by the names the inbox knows, and a `:name:` typed out shows as its emoji. **Files** are
attached, pasted or dropped, up to ten of 20 MB a message; each is uploaded when it is added
(`POST /api/upload`, `files`) and named by the message that is then sent, and one no message
took is deleted after a day. A message shows its images where they are (their size read from
their bytes, so the page keeps their space) and larger on a click, its video and audio in a
player, and its other files as cards to download.

**Pictures and logos** (`src/portal/files.js`). Everyone has a face beside what they write: the
picture they uploaded (in the lobby, where they wait, or later from their menu), else their
Gravatar, else their initials; Adobe's people the picture the inbox knows of them (their Slack
one first), which the inbox names with everything it does there. The portal fetches Gravatar's
and Adobe's pictures itself (`GET /api/avatar/<account>`), so a customer's browser asks nobody
but the portal. A customer has a **logo**, uploaded by any of its people, which stands beside
the channel's name; the inbox shows it on the customer's request, and makes it the icon of a
customer it had not met when a channel is opened. Pictures and logos are made small in the
browser (256 and 512 pixels) and are PNG, JPEG, WebP or GIF, never SVG.

**What people upload is served so that a browser runs none of it**: with `nosniff` and a
content security policy that loads nothing, shown in the page only when it is a raster image,
a video or audio, and as a download (`application/octet-stream`) otherwise, in the portal and
through the inbox alike. The bytes are in the portal's R2 bucket (`FILES`:
`files/<lobby>/<channel>/<id>`, `avatars/<account>/…`, `logos/<domain>/…`).

**In the inbox** a portal channel is a channel like any other: its threads are in the inboxes
of its teams, labeled, re-threaded, searched and worked by thread agents. What differs:

- **Nobody connects an account.** The inbox says who acts, by their mail address, and the
  portal takes its word (the binding is the trust): a person's reply, their edit of it, their
  reactions and ✅ are theirs in the portal, where Adobe's people show with an **Adobe** badge.
  The account id is a hash of the mail address (`src/portal/ids.js`), which both Workers work
  out, so the inbox knows a person's account there without asking.
- **The app** posts and reacts there as a bot account, *Enterprise Support* (the agents'
  `post_message` and `add_reaction`, and `POST /api/post/app`, where **Post messages** is on).
- **The tenant is the lobby**, the customer's mail domain: accounts, mentions and the people a
  reply can name stay within one customer. The channel is `shared` (customers are in it), so the
  agents' `any_thread` tool, which is for internal channels, is never on in it; `org_threads`
  is, as in the customer's other channels: its agent reads the org's Slack, Teams and Discord
  channels, and theirs the lobby, never another org's.
- **Files stay in the portal.** A message's event names its files by their address there
  (`https://<portal>/api/file/<id>/<name>`), and pile 2 lists them as every platform's files
  are. Nobody of the inbox can open that address, so the inbox opens it through the portal's
  Worker (`PORTAL.file`), for the thread's people: images through the media proxy, video and
  audio in the player, text in the preview, anything else as a download (`GET /api/file/open`),
  and agents with `read_file`. The portal opens a file only for the channel of the thread it is
  asked for, and only a portal message's links are portal files: a link to a Slack or Teams
  file that a customer typed is text, as is a portal file's address posted elsewhere
  (`threadFiles` in `src/agent/files.js`). An image in a customer's markdown is a link.
  Files the inbox sends (a person's reply, the app's) are uploaded to the portal first
  (`PORTAL.upload`), up to ten of 10 MB.
- **Mentions are by name.** The portal's event names whom a message mentions, with their
  accounts, so the inbox knows them before they have written; a lobby's event makes its people
  accounts too, so a reply from the inbox can name one who has not written yet. What the inbox
  sends mentions whoever's `@Name` it has, as the portal reads any message.
- **Pictures.** A customer's uploaded picture is their account's in the inbox, through the
  portal's Worker (`GET /api/portal/avatar/<account>`); without one, their Gravatar.
- **No link to the message**: the portal is its customers', so pile 2 keeps no `permalink`
  nobody of the inbox could open.
- **A reply whose thread the inbox does not have** is backfilled by asking the portal to tell of
  the thread again (`resend`).

**Delivery.** Every change the inbox has to hear of is written to the portal's `events` table
in the same batch as the change, then sent through `OPSPILE.events` behind the request that
made it, and by the portal's cron (every other minute) for what that left: at least once, the
inbox's pile-1 key making a second delivery the same object. Delivered events are deleted after
a week.

### Listening and the next answer

A customer who writes into a portal sees nobody: no presence, no channel full of people. The
thread says what Slack would have shown them, and no more. The portal asks the inbox
(`OPSPILE.status`, `src/portalstatus.js`) for **Adobe's side** of the thread on screen, at most
once in ten seconds per thread however many pages ask, and adds what it knows itself
(`GET /api/status`):

| The page shows | From | What it is |
|---|---|---|
| "14 people at Adobe are listening" | the inbox | The staff who have the thread in their inbox: the members of its teams (the one its channel is filed under, those the channel is shared with, those that follow a technology it shows, `teamsOf`) and the people who follow such a technology themselves, each once. For a thread about to be written, the channel's teams. **A number, never who**: no name, no team |
| "Usually answered in about 2 hours" | the inbox | The typical wait until Adobe's next post, from the wait model below. While a customer waits, for their wait (and gone once the wait is past twice that, or the thread is resolved: a "thank you" nobody answers has no estimate); otherwise for a reply written now, or a new thread |
| "Grace Hopper is writing" | the portal | Someone at Adobe types a reply in the inbox, which tells the portal every four seconds (`POST /api/typing`, `PORTAL.typing`, the `typing` table); it shows for eight seconds after the last word, and goes when their message arrives. Only portal threads are told: Slack and Teams take no such word from an app |
| "Adobe's agent is working on an answer" | the inbox | The thread agent's turn is `working` (`agent_live`), and not on a sidebar message, which is the team's own. Only that it works: what it does stays in the inbox |
| "Adobe is reviewing a draft of the answer" | the inbox | The thread has a draft (`drafts`), an agent's or a person's, while the customer waits. Not what it says |

Nothing of this is in pile 1 or pile 2: it is the present, asked for, and gone when nobody asks.
It is a thread's own people's: the portal answers only for a thread of the channel asked for,
which is one of the caller's lobby (`404` otherwise, as `GET /api/thread`), and asks the inbox
nothing before it knows that.

**The wait model** (`src/wait-model.js`) estimates the customer's **wait**: from their first
message since Adobe's last post to Adobe's next post in the conversation. That is not the time
an expert takes to answer a mention (`src/mention-model.js` measures that one for the expert
list, on the same clocks): a customer does not care who answers. Two things say most about a wait:

- its **phase**, how the conversation stood when the customer wrote: `new` (Adobe has not
  written yet), `live` (Adobe wrote in the last 30 minutes), `day` (in the last day) or `old`.
  A live conversation is answered in minutes, a new thread in hours;
- the **team** the channel is filed under, and its **clock**: the hours and weekdays its people
  post in, so that a question at their night waits for their morning.

It is the response model with other keys, unchanged: the phase where that has the channel, the
team where it has the person, minutes counted on the team's clock and both shrunk towards
everyone's, so a team with few waits says what everyone's say. The inbox fits it from the last
180 days' conversations and keeps it for an hour per isolate; after that it answers with the
one it has and fits the next behind the answer, so only an isolate's first status waits for
the read.

Checked against production, walking forward a day at a time over four weeks (1,836 waits,
`npm run response:waits`), it beats one number for everyone: the mean error on the log of the
minutes is 2.00 against 2.35 (−0.35, 95% interval −0.44 to −0.29, resampled by channel), and
58% of waits end within the estimate. The error is still large, a factor of seven, because
most of what decides a wait is not in the data: whether the question is hard, whether the one
who knows is at lunch. So the page says "usually" and "about", rounds to what a person would
say (a few minutes, about an hour, about a day), and never counts down. Per-channel and
per-person variants did no better; the phase alone does most of it (2.01).

**What it does not do yet.** Nothing is mailed: not the invitations, and not a notice that
Adobe answered or mentioned somebody, so a customer sees an answer when they look. No channel
is opened without a lobby's request, and none is closed or renamed.

## Platform facts that shape the design

These were measured against the live APIs during exploration.

- **Both platforms are two-level:** a root message and a flat list of replies, no deeper
  nesting. A root without replies is a thread of length one.
- **Slack** message ids are `ts` strings, unique per channel. A thread is keyed by the root's
  `ts`; replies carry `thread_ts` and `parent_user_id`. The root's `latest_reply` changes
  whenever a reply arrives, which makes change detection cheap.
- **Teams** message ids are epoch-millisecond strings, unique per channel. Replies carry
  `replyToId`. The root's `lastModifiedDateTime` does **not** change when replies arrive, so
  new activity cannot be detected by polling roots.
- **Bots edit their own messages later**, for example to add a ticket link, which is why edits
  never make a thread unread.
- **Discord is two-level in another way.** A channel's messages are flat, and a *thread* is
  a channel of its own (`channel_id` is the thread's id, its `parent_id` the channel). A thread
  started from a message has that message's id, and a forum post's first message has the
  post's id, so the thread id is the root message id: a thread's messages are filed under its
  parent channel and the thread id, next to the message it started from. People also answer
  with an inline reply (type 19, `message_reference`) instead of a thread; that reply joins
  the conversation of the message it answers, and a thread started from such a reply joins it
  too. Message ids are snowflakes (ms since 2015 shifted by 22 bits), unique across Discord.
  Joins, pins, boosts and "started a thread" notices are not stored in pile 2.
- **The customer portal is two-level by design**: a thread is its first message, and replies
  carry its id (`root`); a reply to a reply is a reply in its thread. Message ids are `m`, the
  time in base 36 and six random digits, unique across the portal; a message's version is the
  number of its changes (`rev`), not a time, so an edit in the millisecond it was posted in is
  still newer.
- **Alert channels** consist entirely of bot posts without replies. They are filed as
  `kind: alert` and counted, rather than shown as individual unread threads.

## Ingestion

Two new apps:

- A **Slack app**, installed into the enterprise grid, subscribed to message, edit, deletion,
  and reaction events. Slack only delivers message events for channels the app is a member
  of, so the app has to be added to every ingested channel, including Slack Connect channels.
  With `SLACK_JOIN_TEAMS` it adds itself to every public channel of those workspaces
  (`src/autojoin.js`, bot scope `channels:join`): a channel as it is created or unarchived,
  and on the cron, at most 40 a run, every other public channel it is not in. Channels Slack
  refuses (`app_cannot_join_channel`, say) are tried again after a week (`slack_joins`).
  Private channels still need an invite; channels the rules mark `ignore` are not joined.
  Being in a channel does not make the inbox know it: its `channels` row comes from the lookup
  of a message's channel. So the same cron looks up every public channel the app is in whose
  history was never imported (at most 30 a run), which writes its row, and starts its history
  import (src/history.js), as far back as the first import went: a channel quiet since the app
  joined, and what was said there before, is in the inbox all the same.
  Each **Slack org** has an app of its own, its internal app (see "Slack orgs", below).
- A **Microsoft Entra app registration** in the support tenant with application permissions
  to read teams, channels and channel messages. One tenant-wide change-notification
  subscription on `/teams/getAllMessages` delivers root messages and replies. It carries no
  resource data (so no encryption certificate) and lives at most 60 minutes, so a cron
  renews it every 20 minutes. Microsoft stopped metering Teams APIs on 2025-08-25, and
  creating the subscription needed no protected-API approval (measured 2026-10-20).
  Polling is not an alternative: `/messages/delta` and `/messages` return root messages
  only, never replies.

- A **Discord application** with a bot in each server opspile reads (`DISCORD_GUILDS`),
  permissions *View Channels* and *Read Message History* and the privileged *Message Content*
  intent, which REST reads need as well. Discord delivers messages only over its gateway
  WebSocket, which would keep a Durable Object in memory, and billed, around the clock; a
  support server gets a few messages a day, so opspile **polls** instead. The poller object's
  alarm asks every minute for each server's channels and active threads, which name their
  latest message, and reads the messages after the last one stored where there are newer
  ones: two requests when nothing happened. An archived thread that gets a message is active
  again, so archived threads are read only on the first poll, `DISCORD_HISTORY_DAYS` back.
  Every fifth poll it reads the conversations active in the last day again and compares them
  with what it saw: an edit or other reactions are stored as a new state of the message (a
  reaction timed when it was first seen), a message no longer there as a deletion. The object
  stores each thread's parent, each reply's root, the last message id per channel and thread,
  and its view of the last day's messages; the cron pokes it, so a stopped alarm restarts.

- The **customer portal** needs no app: it is a Worker of this repository, which delivers its
  events to the inbox's `PortalSource` entrypoint (see [Customer portal](#customer-portal)).
  The events carry the channel's name and the author's name and mail address, so the
  normalizer's lookups take them from the event (`channelHint` and `authorRef` in
  `src/normalize.js`, `src/lookup.js`) and a replay asks the portal nothing.

### Slack orgs

opspile reads each Slack org (an Enterprise Grid org, or a workspace on its own) through an app
of that org's (`src/slackapps.js`): one installed as an internal app of each org keeps Slack's
usual rate limits, where one distributed to the others would be cut to one `conversations.history`
or `conversations.replies` a minute outside Slack's Marketplace. The apps are ordered, oldest
first: the first (the `SLACK_*` bindings, events at `/slack/events`) is the one opspile began with,
then `SLACK_APPS` (events at `/slack/events/<name>`, each verified with its own signing secret).

- **The tenant picks the app.** The inbox keys Slack by tenant (`enterprise_id || team_id` of an
  event, in pile-1 keys and thread keys). An app lists its tenants; the first is the app of every
  tenant no other names, so a deployment of one app has none to list. Every call to Slack goes as
  the app of the thread's (or channel's, or account's) tenant: `slackApi(env, method, params,
  tenant)`, `slackToken(env, tenant)`. Never `env.SLACK_BOT_TOKEN` directly: it is the first
  app's alone.
- **People's accounts are each an org's.** A person's Slack token is kept under the key of its
  app (`user_tokens.platform`: `slack`, `slack:<name>`, `accountKey`); `connected`, `react`,
  `edit` and `attach` of `/api/me` have one entry per app, and `slack_accounts` names the
  tenants of the apps but the first, so the page asks for the right account in a thread
  (`accountFor` in `ui/inbox.js`). Every app returns to the one OAuth callback, the signed state
  says which app the sign-in began with.
- **Shared is Slack Connect.** A channel is `shared` (`channels.shared`: a Slack Connect channel,
  never internal, `internalChannel` in `src/agent/agenttools.js`) when Slack says it is shared
  outside the org (`slackShared` in `src/lookup.js`). One shared between the Enterprise Grid
  org's own workspaces (`is_org_shared`) is not, though Slack marks it `is_shared` too.
- **What belongs to one org stays there.** AEM Ops Automation (membership requests, the
  `slack_channels` MCP server) manages the first org's workspaces, and is offered in its threads
  only (`firstSlackOrg` in `src/agent/globals.js`). Each app has its own admin token and
  workspaces to join (`joinTeams`). The inbox's custom emoji are every org's (a name two orgs have
  is the older one's); a reply's emoji are its org's.
- **A shared channel is the older org's.** A Slack Connect channel between two of the orgs has the
  same id in both and reaches opspile through both apps, as two tenants. A younger app's events
  of a channel an older app is a member of are skipped before they are filed (`olderOwner` in
  `src/slackowner.js`, the result `skip`), so each conversation is one inbox thread, under the
  older org's tenant. Whether an app is a member is what `conversations.info` says as that app,
  kept a day (`slack_app_members`); an event Slack marks as not shared
  (`is_ext_shared_channel: false`) asks nothing, and the oldest app's are never checked. Pile 1
  keeps both copies. What a younger app filed of a channel before an older app joined it stays
  where it was, and is not moved: from then on its conversations are the older org's.

**Failed jobs.** The NORMALIZE queue retries a job five times. Its last failure is recorded in
`dead_jobs` (migration 0050, `src/deadjobs.js`; ids and keys only, kept for 30 days), which
`/diag/dead` lists and sends out again. Most jobs need nobody to do that: the cron's sweeps find
vectors, full-text items and exports that are behind, roots whose re-threading died
(`skeleton_hash` set, `rethreaded_at` not), recent threads with a person's message after their
label, and open backfills. Re-threading and labels are swept once an hour, a batch spread out over
minutes, and a job that died within the day waits. A dead `refile` does not heal by itself, since sweeping would apply
today's rules to every channel, and waits to be sent out again.

## Open questions

- Slack Connect: does adding the app to a shared channel require approval from the other
  workspace?
- Re-threading: what confidence threshold keeps false merges rare, measured on real
  follow-up posts?
