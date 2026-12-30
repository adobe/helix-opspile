# helix-opspile

An inbox for opsophiles: one place for an ops team to work through every Slack, Microsoft
Teams and Discord channel it is responsible for, with per-person and per-team read state, and
a [customer portal](#customer-portal) for the customers who can use none of the three.

Status: **all four piles live.** Signed Slack events are stored in R2 and queued for
normalization; Teams: a cron keeps one tenant-wide Graph subscription alive, and its
notifications and the messages they name are stored the same way; Discord: a Durable Object
polls the servers it reads every minute and stores their new messages, and every few minutes
the last day's edits, deletions and reactions; the customer portal, a second Worker, delivers
what happens in it as events (pile 1). A queue consumer
turns every raw object into one markdown file per message (pile 2), filed by the channel rules
in D1, and labels, re-threads and titles the threads with Workers AI. The inbox (pile 4) shows
them per team with read state, status piles, filters, replies, reactions, ✅ to resolve and
shared drafts, all as the person signed in; the admin pages manage teams, members, rules,
customers and which bots are Adobe's, and each team's and customer's agent: its thread agents, tools, MCP
servers, instructions and knowledge base (pile 3). Thread agents draft
replies and fill the knowledge bases in the channels where they are switched on. Agents outside
the browser work the inbox through `/mcp`, and agents in the browser through WebMCP. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design and the open issues for what
comes next.

## Ingest Worker

One Cloudflare Worker, deployed as `helix-opspile-prod` and `helix-opspile-stage`. Production
answers on its custom domain (`WORKER_DOMAINS`, the `PUBLIC_ORIGIN`); its `workers.dev` address
stays on as a retired origin (`RETIRED_ORIGINS`): pages there redirect, and machine endpoints
still answer.

| Route | Purpose |
| --- | --- |
| `POST /slack/events`, `POST /slack/events/<name>` | Slack Events API request URL: of the first Slack app, and of the app of another Slack org named `<name>` in `SLACK_APPS` ([Slack orgs](#slack-orgs)), each verified with its own signing secret. Rejects requests without a valid signature (401). Answers `url_verification`; stores every event callback in pile 1 (without Slack's verification `token`) before acknowledging it, and answers 500 if that fails so Slack retries. A `link_shared` event (a message with a link to a thread of the inbox) is answered with `chat.unfurl` after that: the thread's card and a line under it, when whoever shared it may see it; the full card in a conversation whose every member is Adobe's, the brief one where Slack does not say who is in it (or it is too large to know), nothing in one with anyone outside Adobe, a guest who never wrote too (`src/unfurl.js`, see "Link previews" in docs/ARCHITECTURE.md). |
| `GET /card/<token>.png` | A thread's link preview card (`src/card.js`): a 1200×630 PNG of its key facts, the customer's icon and (the full card only) the faces of who wrote in it, which Browser Run draws (`BROWSER_RUN_TOKEN`) and the data center keeps for as long as nothing on it changes. Public, outside Access: the token, signed with a key of `TOKEN_KEY`'s, names the thread and the level (`full` for Slack's unfurls in conversations of Adobe's people only, for 30 days; `brief` for Teams' previews and the Slack conversations whose members the app cannot know; `reduced` for the unfurlers known by their user agent), and only the unfurls and the preview pages carry one. 404 for any other token, 503 where Browser Run drew nothing. |
| `GET /preview/inbox/…` | The preview page of `/inbox/…` for the link unfurlers known by their user agent (`unfurlerPreview` in `src/card.js`): Open Graph tags with a thread's reduced card, which kind of request a request is, the inbox's name for anything else, and the `/inbox/…` address as `og:url`. Public, outside Access; a redirect rule of the zone sends their requests here ([Unfurlers' link previews](#inbox-and-access)). 404 without the user agent, 429 over `PREVIEW_LIMIT`. |
| `POST /teams/notify` | Microsoft Graph change-notification URL. Echoes `validationToken`. Drops notifications whose `clientState` is not `GRAPH_CLIENT_STATE`, stores the rest in pile 1, answers 202, then fetches and stores the message. Its log line has how long each step took (`steps`: `body`, `hash`, `r2`, `queue`) and in all (`ms`); a step over 1.5 s is logged while it runs (`slow`, with the notification's resource), since Graph cancels a notification it has had no answer to within seconds. |
| `POST /teams/lifecycle` | Graph lifecycle-notification URL. Stores lifecycle notifications the same way, then renews (`reauthorizationRequired`) or recreates (`subscriptionRemoved`) the subscription. `missed` starts a catch-up of the last two hours. |
| `GET /` | Redirects to `/inbox`. |
| `GET /favicon.ico`, `/apple-touch-icon.png`, `/icon-192.png`, `/icon-512.png`, `/icon-maskable.png`, `/icon.svg` | The icons (`src/icons.js`, generated by `scripts/icons.mjs` from `scripts/adobe-icon.svg`). |
| `GET /manifest.webmanifest`, `/sw.js` | The installable app (`src/pwa.js`): web app manifest (start `/inbox/@me`, standalone, shortcuts to Teams and Customers; links to it open in the app's open window, `handle_links` and `launch_handler`) and a service worker that caches nothing and only answers a page load made offline. Public, outside Access. |
| `GET /inbox/@me`, `/inbox/@<team>` | The inbox UI (one static page), behind Cloudflare Access: your view and a team's, and a thread open in either at `…/<platform>/<customer>/<thread>` (see "Addresses" below). `GET /inbox` opens your view too; the inbox's addresses from before, all in the query (`/inbox?team=…&t=…&m=…`), redirect (301) to these. |
| `GET /talk` | Talk, a demo: the inbox by voice. Redirects to your view with Talk's panel (`/inbox/@me#talk`), behind Access as the inbox is; see "Talk" below. |
| `GET /inbox/highlight.js` | The inbox's code highlighter (`src/ui-highlight.js` with [`@pierre/highlights`](https://diffs.com/highlights), an ES module with its lexers in WebAssembly), which the page imports with the first code block it shows; with an `etag`, so the browser keeps it until a deploy changes it. Behind Access, as `/inbox`. |
| `GET /inbox/fmc.js` | The renderer of the inbox's stack drawings (`src/ui-fmc.js`: Graphviz from [`@viz-js/viz`](https://github.com/mdaines/viz-js) in WebAssembly, and `src/fmc.js`, which draws FMC block diagrams), which the page imports the first time it shows a customer's stack; some 1.5 MB, 500 KB compressed, with an `etag` like the highlighter's. Behind Access, as `/inbox`. |
| `GET /inbox/three.js` | three.js (`src/ui-three.js`: the parts of [three.js](https://threejs.org) the Topics page draws its map with, and its orbit controls), which the page imports when it first draws the map; some 570 KB, 140 KB compressed, with an `etag` like the highlighter's. Behind Access, as `/inbox`. |
| `GET /spectrum`, `/spectrum/kb`, `/spectrum/admin`, `/spectrum/cogs` | Where the Spectrum 2 preview was: redirects (301) to the same page under `/inbox`, at its address (see "Addresses" below). |
| `GET /inbox/admin`, `/inbox/admin/teams`, `/inbox/admin/customers` | Teams, members, rules and manual assignments; customers, partners and vendors (name, icon, type, manual assignments). One static page, for the admin team; team managers see their teams' members there (add, remove, promote, demote). |
| `/api/admin/*` | Its API, for the admin team (team managers: `teams`, `team`, `people`, `members`, `follows`, `org-follows`, `release` and `share` of their teams only, and `swap` between two teams they manage; every member of an ops team: `orgs`, `org?slug=`, and asking for a merge or a partner's link): `teams` (PUT `{ slug, name?, selfManaged? }`), `team?slug=`, `members`, `people?q=` (to add as members), `members` (POST adds, PUT `{ team, person, role }` promotes or demotes, DELETE removes), `rules`, `assign` (POST `{ target, source, channelId, value, move? }`: a team added to a channel the admin team or nobody holds gets it filed under it; added to a channel another team holds, it is shared with it instead, answered as `shared`, and nothing moves; `move: true`, or the admin team, moves it), `share` (DELETE `{ source, channelId, team }`: the team stops following a channel shared with it), `release` (POST `{ source, channelId, team }`: a channel filed under `team` goes back to the admin team, by hand, a move), `org-follows` (PUT `{ team, org, follow? }`: the team follows the customer, a follow rule of field `org`, or with `follow: false` no more; answered with the teams that follow it, `followers`), `swap` (POST `{ source, channelId, team }`: a channel shared with `team` is filed under it instead, by hand, and the team it was filed under keeps it, shared; answered as `swapped`, with the `moves`; for the admin team and for whoever manages both teams), `follows` (PUT `{ team, tech, follow? }`: the team follows a technology of the tech stack, or with `follow: false` no more, so the threads that show it are in its inbox; `team?slug=` answers with its `follows` and what it may follow, `followable`), `channels?q=` (every word in the channel's name, Teams team name, org slug or name, or id; the answer says which `match`ed), `orgs` (each with `domain`, its usual mail domain; merged orgs left out; `unassigned` counts the channels and threads no rule files under an org; `review.duplicates` the pairs of orgs that wait for you, from what is kept, which decides whether Customers has its Review row, see "Review" in docs/ARCHITECTURE.md), `org?slug=` (GET, with the orgs `merged` into it, its channels one row each (a channel whose threads are not all re-filed yet is under the team the rules file it under, with `split` naming the rest), the teams that follow it as `follows`, and the open `requests` for its channels you see; its `rules` for the admin team only; a merged org answers 404 with `mergedInto`; `_unassigned` answers with its channels and, by channel id, the `suggestions` of orgs each may belong to, or a new one, `src/orgassign.js`; and POST/PUT/DELETE with JSON bodies), `org-duplicates[?pair=a:b][&fresh=1]` (the pairs of orgs that may be one company, each with its `signals` and Clef's probability `p`, the open `requests` first; `unchecked` counts those Clef is still to be asked about, which the next call asks; for every member of an ops team, who sees the pairs of the customers their teams own; see "Duplicate customers" in docs/ARCHITECTURE.md), `org-duplicates/dismiss` (POST `{ a, b, undo? }`: not the same), `org-partners[?pair=<customer>:<partner>][&fresh=1]` (the pairs of a customer and a partner that may work together, each with its `signals`, Clef's probability `p`, whether it is `confirmed` or `dismissed`, its dates (`since`, `until` of a former partner, and `first` and `last`, the first and last post of the partner's people in the customer's threads) and its requests that wait (`open`); with `pair`, that pair's `requests` too; `unchecked` as for the duplicates; `skipped` when the partner domains could not be read, the pairs then as kept; see "Partners" in docs/ARCHITECTURE.md), `org-partners/confirm` and `org-partners/dismiss` (POST `{ customer, partner, since?, undo? }`: confirming a former partner makes it one again), `org-partners/end` (POST `{ customer, partner, until, undo? }`: a former partner, until then), `org-partner-requests` (POST `{ customer, partner, action, since?, until?, note? }`: anyone on an ops team asks the admin team to decide that a partner works for a customer, `action` `link`, or no longer does, `end`; a thread of its inbox, `src/partnerrequests.js`; answered to anyone but the admin team without the pair's signals; DELETE `{ id }`: whoever asked takes it back; `org-partner-requests/decline` POST `{ id, reason? }`: the pair stays as it is; the open ones count among the admin team's requests), `org-merge` (POST `{ from, into, dryRun? }`: files `from` under `into` from now on, answered with the channels it re-files as `moves`, what else moved as `moved` and the knowledge base's copy as `kb`; DELETE `{ slug, dryRun? }` undoes it), `org-merge-requests` (POST `{ from, into, note? }`: anyone on an ops team asks for a merge; DELETE `{ id }`: whoever asked takes it back; `org-merge-requests/decline` POST `{ id, reason? }`; the open ones count among the admin team's requests, listed as `orgMerges` by `requests`), `org-icons?slug=[&fresh=1]` (icons for an org, ranked by Clef, `src/favicons.js`), `favicon?domain=` (as `GET /api/favicon`, below), `bots` (GET: every bot opspile knows, with its messages and where it posted last; `bot?key=`: one, with its latest three messages' previews and threads; PUT `{ key, ours?, name?, avatar? }`: the bot of identity key `key` is Adobe's, or not, and so counts as staff and shows on Adobe's side; `name` and `avatar` (an https image URL) are what the inbox shows for it instead of the platform's name and picture, its messages written before too, `null` the platform's again, `src/ourbots.js`), `account-pairs` (PUT `{ a, b, same }`: two accounts outside Adobe, of nobody in the inbox, are one person (`same: true`), so the customers' overviews and the topic map count them as one, or two people (`false`); `null` takes it back; `src/accountpairs.js`), `requests` (the channel requests, POST `{ team, source, channelId, note?, move? }` asks for one, `move` to have it filed under the team, and as `portal` the customers waiting in the [customer portal](#customer-portal), each with the teams that follow a technology it picked, and for the admin team as `integration` the people waiting for access through a host of the portal's [integration](docs/PORTAL-INTEGRATION.md#access-requests), each with its host's `product`, the organization's `orgName` and `tenant`, the person's `name`, verified `email` and `subject`, the tenant's `mapping` on that host (with its `route`, the team and org it is filed under) and what approving starts from (`suggest`: `name`, `<product>-<customer>`, `org`, `team`, `person`); `portalBound` says whether the portal is connected), `portal/open` (POST `{ id, team, name?, org?, share?, topic?, welcome? }`: opens a channel in the portal for the lobby of request `id`, files it under `team` and the customer `org` by hand, shares it with the teams of `share`, and posts `welcome` in it as the person; a manager opens one for a team they manage that follows what the lobby picked), `portal/decline` (POST `{ id, reason? }`: the admin team declines it, with a reason the customer reads), `portal/integration/approve` (POST `{ id, team?, name?, org?, person?, auto?, audience? }`, the admin team only, `auto` turning the channel's auto-approval on, `audience: "individual"` making a new organization's channel an [individual](docs/PORTAL-INTEGRATION.md#individual-channels) one before its first message: enrolls the person of access request `id` as `person`, recording who approved; an organization with an enabled channel on that host gets them in it and nothing else, one without gets its channel first, named `name`, filed under `team` and the customer `org` by hand as `portal/open` files one, before the person is enrolled and the channel enabled), `portal/integration/decline` (POST `{ id, reason? }`, the admin team only: declines it, with a reason the person's host is told; their next send after 30 days asks again), `portal/integration/channels` (GET, the admin team only: the channels of the user-token hosts, each with the customer's name its members are told (`shownName`: the admin team's `audienceName`, else the provider's `orgName`), `autoApprove` (who set it, `autoBy`), the extra organization IDs (`tenants`) and mail domains (`domains`) it catches, its `members`, how many were auto-approved (`autoMembers`, `autoLastHour` of at most `autoHourly`) and the latest of them, `autoApproved`, and who sees its threads, `audience` (`shared` or `individual`, who set it, `audienceBy`, `audienceAt`)), `portal/integration/audience` (PUT `{ channel, audience }`, the admin team only: a portal channel, an integration mapping's or a lobby's by its id, is `shared`, every customer of it sees every thread, or `individual`, each sees only the threads they started, wrote in or were added to; Adobe's people see all of them either way, and switching moves no thread; answered with `audience` and the channel), `portal/integration/audience-name` (PUT `{ channel, name }`, the admin team only: the customer's name a shared integration channel's members are told, `audienceName` on its `GET /threads` ([docs/PORTAL-INTEGRATION.md](docs/PORTAL-INTEGRATION.md#the-customers-name)), instead of the identity provider's name of its organization; one line, up to 120 characters, not the channel's name nor an org ID; empty takes it back; answered with the channel, its `audienceName`, `orgName` and `shownName`), `portal/integration/auto` (PUT `{ channel, on?, tenants?, domains? }`, the admin team only: turns the channel's [auto-approval](docs/PORTAL-INTEGRATION.md#auto-approval) on or off and sets the extra org IDs and exact mail domains it catches (each list replaces the channel's); a verified caller who lands in it is enrolled on their first call, at most 30 an hour; one another channel of the host holds is refused with 409 naming it, free mail with 400), `portal` (GET, the admin team, and the managers of a team an app is delegated to for that app only, as every `portal/*` route of the Portal page but the lists of every host and channel, `APP_ROUTES` in `src/portaladmin.js`: the Portal page's first read, `src/portaladmin.js`: every host with its settings (its `team`), every host's channels with their `route`, the access requests, the lobbies, the latest of the record with a `cursor`, the teams and the customers' names), `portal/members?channel=` (GET: a channel's members, revoked ones too), `portal/log?host=&channel=&before=` (GET: the record of the integration's changes, `integration_log`, the latest first; `before` the last page's `cursor`), `portal/host` (PUT `{ host, product?, audience?, suspended?, team? }`: what its channels are named after, the audience a new organization's channel gets when the approval says none, whether the host is suspended, admitting none of its calls, and the team it is delegated to, empty for none, which only the admin team sets: its managers then manage the app on the Portal page, and its new organizations' channels are filed under it), `portal/channel` (PUT `{ channel, enabled }`: suspends a channel, or resumes one enabled before; 409 for one never enabled), `portal/member` (PUT `{ channel, actor, active }`: revokes or restores a member), `portal/integration/hosts` (GET, the admin team only: every host, an assertion host too, each with how it signs people in (`mode`, its identity provider's public facts or its keys' IDs), its `scopes`, `defaultAudience` and `suspended`, its `product`, whether it auto-approves every organization (`autoApprove`, who set it, `autoBy`), its `channels`, how many its auto-approval made (`autoChannels`, `autoLastHour` of at most `autoHourly`)), `portal/integration/host-auto` (PUT `{ host, on }`, the admin team only: the host's own [auto-approval of every organization](docs/PORTAL-INTEGRATION.md#every-organization-of-a-host); on, each new organization's first access request is approved by the inbox at once, its channel `<product>-<customer>` filed under the team of the host's product and a customer (one the inbox knows by the verified mail domain only, else a new one) and auto-approving its next members, at most 10 an hour, as whoever turned it on; off stops it for organizations to come), `classify` (POST `{ limit? }`: Clef classifies up to 25 of the admin team's channels now), `conflicts` (POST `{ key, action, … }`: settles a conflict between the teams' technologies, as `resolve_tech_conflict`), `rule-conflicts` (POST `{ key, action, side?, follow?, fingerprint?, note?, dryRun? }`: settles a conflict between team rules, listed as `ruleConflicts` by `requests`: `win` (side `a` or `b` files the channels both rules match, the other rule leaves its pattern out, and with `follow` the other team follows them, a follow rule) or `keep`; `src/ruleconflicts.js`) and `relabel` (POST `{ after?, limit? (≤ 500, default 100), minMessages? (default 3), threads? }`, `threads` only those of a list: the labeled channel threads with that many messages, by key after `after`, labeled again though they did not change, five seconds apart; answers `{ queued, next }`, `next` the `after` of the next batch). Rule changes take `dryRun: true` and answer with the channels they would move; applied, they queue `refile` jobs. For the admin team, `team?slug=` also answers with `suggestions`: the admin team's channels where the team's members post, react or are members, and the ones Clef gives the team (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#2-channel-folders)). |
| `GET /inbox/portal[/<view>]`, `/inbox/portal/apps/<host>`, `/inbox/portal/orgs/<channel>` | **Portal**: the customer portal in one place, for the admin team (and an app's, for the managers of the team it is delegated to): its apps (the integration's hosts) and their settings, their organizations' channels with their members, the access requests and lobbies that wait, and the record of every change ([docs/PORTAL-INTEGRATION.md](docs/PORTAL-INTEGRATION.md#the-portal-page)). One static page over `GET /api/admin/portal` and the `portal/*` routes below. |
| `GET /inbox/cogs` | **COGS**: what the inbox costs at list prices, for the admin team. One static page over `GET /api/admin/cogs`; see "COGS" below. |
| `GET /inbox/cogs/experiments[/<id>\|/_metrics]` | COGS' **Experiments**, for the admin team: every experiment over its own window on a timeline, the running ones' scorecards, which ran at once, one experiment's plan and every metric it names, and the metrics' catalog. One static page over `GET /api/admin/cogs/experiments`; see "The Experiments page" in docs/ARCHITECTURE.md. |
| `GET /inbox/topics[/<node>]` | **Topics**: what the channel threads are about, for every internal user (a member of an ops team, or Adobe's on none: staff, or of `STAFF_DOMAINS`), as a map, with how much each part of it is talked about week by week under it, and what is trending, declining or peaked beside it. One static page over `GET /api/topics`: the topics found from the threads' vectors, drawn in 3D as bubbles in a space where the topics are by what their threads say (a long press pops a bubble, a double-click shows only its threads): the topics in the areas Clef puts them in, the people who posted in them in their teams or customers, and the products Clef says they are about in their products or vendors; a Follow on each puts its threads in your personal view, and the admin team and team managers change the areas there; see "Topic maps" in docs/ARCHITECTURE.md. |
| `GET /api/topics/trends`, `GET /api/topics/trends/match?term=`, `GET /api/topics/trends/threads?ids=` | The Topics page's trends (`src/trends.js`), for every internal user, as the page: every counted thread of the last 52 weeks, compactly, with the newest topic map's topic (`{ weeks, map: { id, assigned }, threads: [[id, week, channel, org, team, source, kind, topic, areas, tech, weeks]], tech: [{ id, name, product }], … }`), the threads a word or `~phrase` is in or about (`{ ids, semantic, capped }`), and some threads by id, to list. See "Trends" in docs/ARCHITECTURE.md. |
| `GET /api/teams`, `GET /api/teams/profile?team=` | Every ops team (`{ teams: [{ slug, name, members, self_managed }] }`), and a team's overview (`src/teamprofile.js`) of its last 26 weeks, for every internal user: its members with their pictures, titles, weeks, areas, technologies and key customers, its threads week by week (and `activity.days`, how many were active each day, from the first week's Monday), its top customers and collaborators, its technologies (followed, of its catalog, seen in its threads; each with its `icon`, src/techicon.js) and its knowledge base's entries by type (their titles for whoever may read it), and `may: { manage }`. Kept five minutes per isolate. |
| `GET /api/customers`, `GET /api/customers/profile?org=`, `GET /api/customers/partners?org=` | Every customer, partner and vendor (`{ orgs: [{ slug, name, type, icon, domain, channels, threads, latest }] }`, the list for Adobe's people on no team), and a customer's overview (`src/orgprofile.js`) of its last 26 weeks, for every internal user: its threads week by week, and broken down by who said it, which of its people, team, area, technology and channel (`breakdowns`, each `[{ id, name, weekly, n }]`, the biggest seven and the rest), how soon Adobe answers the threads its people start (`answers: { by: 'adobe', asked, answered, median, waits }`, in minutes, `waits` every one, shortest first; a vendor's is how soon it answers the threads Adobe starts, `by: 'them'`), its people (a partner's marked) with their pictures, titles, weeks, areas and technologies and, for whoever may read its knowledge base, their Contact there, Adobe's people in its threads with their teams, the teams that work it (their people's messages, the channels filed under or shared with them, a follow), Clef's areas of its threads, its channels, its technologies (seen in its threads, and the parts of its stack drawing for whoever may read it; each with its `icon`, src/techicon.js) and its knowledge base's entries by type, and `may: { read }`; a vendor's has `vendor` too (`src/vendors.js`): its open cases, its status posts week by week, and the customers whose threads show its products, with the threads of those lists the viewer works (`list`, each with its `inbox` link) and how many more there are (`hidden`); a partner's has `partner` (`src/partners.js` `partnerNumbers`): its customers (confirmed, likely, or where its people post, each with `signals`, `theirs`, `ours` and `waiting`), its people wherever they post, what waits on Adobe in its channels and in customers' (`waiting.list`, filtered the same way) and `answers: { own, customers }`; a customer's has `partners`, those that work for it or whose people posted in its threads (`{ slug, name, type, icon, linked, confirmed, p, signals, threads, people }`). A merged customer answers 404 with `mergedInto`. Kept five minutes per isolate; a decision on a customer and a partner forgets both in its isolate. The inbox's customer cards ask for it too, once a card first shows (docs/ARCHITECTURE.md, "Customer cards"). `partners?org=`: the org's confirmed and likely partners and the customers it works for, `{ org, partners, customers }`, each `{ slug, name, type, icon, confirmed, p, score, signals }` with `signals` a count per kind (`src/orgpartners.js`; docs/ARCHITECTURE.md, "Partners"). |
| `GET /api/teams/vendors?team=` | A team's vendors (`src/vendors.js`), for every internal user: the vendors it files, shares or follows a channel of, posts in, or whose products its customers' threads show (`vendors: [{ slug, name, icon, filed, shared, follows, inInbox, channels, posted, people, products, threads, cases: { open, them, us }, answers, last }]`), what waits on a vendor in its inbox (`waiting`, `waitingCount`, `waitingHidden`) and the vendors' cases that wait on Adobe (`ours`, `oursCount`, `oursHidden`), the threads only those the viewer works, and `may: { follow }` (its managers and the admin team, `PUT /api/admin/org-follows`). Kept five minutes per isolate. |
| `GET /api/topics/tech?tech=<id>&tech=…&name=` | What the Topics page's panel says of a product or technology (`src/techinfo.js`), for every internal user, read as the viewer may: `{ tech: [{ tech, name, kind, vendor, product, layer, description, aliases, teams: [{ team, name, enabled, description, path, repo, readable, entry: { title, description, body, truncated } }] }], product (with its `entry`), knowledge: [hit], rules, hiddenRules, follows: { teams, people }, stacks: [{ org, name, parts }], moreStacks, agents: [{ repo, kind, slug, name, write }] }`; `entry` is what the team's catalog file says (its record of it), null where the viewer does not read that knowledge base; `knowledge` as `GET /api/search`'s `kb` finds `name`. See "Topic maps" in docs/ARCHITECTURE.md. |
| `GET /api/topics`, `POST /api/topics` | The Topics page (`src/topicsapi.js`), for every internal user (a member of an ops team, or Adobe's on none): the newest map, as `/api/admin/topics` answers it, every team's `areas`, the viewer's `follows` (as `GET /api/follows`), every team's name (`teams`), the products' icons (`icons: { tech, product }`, by technology and by product name, src/techicon.js `iconMaps`), and `may: { areas: [team], rebuild }`. `POST` builds a map now, for the admin team and team managers, and gives the first 1,000 threads it does not have their topic. |
| `POST`, `PUT`, `DELETE /api/areas` | An area of a team's knowledge base (`areas/<id>.md`, src/areas.js), written as the person: `POST { team, id, title, what }` adds one, `PUT { team, id, title?, what?, enabled? }` renames, re-describes or switches it (the id stays), `DELETE { team, id }` deletes it. The admin team changes every team's, a team's managers their team's. Answers with every team's areas. |
| `GET /api/admin/browser-grants?thread=&person=&since=&limit=` | The audit trail of the agents' browser grants (`browser_grants`, src/browserrequests.js), for the admin team: `{ grants: [{ id, request, thread, change, operator: { id, name }, sites: [{ kind, url }], can, expires_at, reason, ended_by, at }] }`, newest first, at most `limit` (200, ≤ 500). A row for each change of a browser request's grant: who approved which sites and scopes for which thread's agent in their terminal (`change` `approved`), each change since (`widened`, `narrowed`, `changed`, `extended`, `shortened`, `expanded`: what the agent asked for with `slicc lease expand`), and its end (`ended`, with native's `reason`, `E_WIDENED`, `E_STOPPED` for the agent's own stop, and `ended_by` for End now in the inbox). `thread` an entry's key, `person` a person's id (whose terminal granted it, or who ended it), `since` a time. Rows are never changed or deleted. |
| `GET /api/admin/topics`, `POST /api/admin/topics` | The newest topic map (`src/topicmap.js`), for the admin team: `{ latest: { id, built_at, built_by, map }, available }` (`latest` null before the first; `available` whether there are `CONTENT` and `AI` to build one with). `POST` builds one now (about half a minute) and answers the same; 400 when there are too few threads, 503 without the index. |
| `GET /api/admin/cogs?from=&to=&service=&org=&team=&allocate=&by=` | The dashboard's numbers, for the admin team (`src/cogs/report.js`): the days `from` to `to` (`YYYY-MM-DD`, both included; the last 30 by default, at most 400), in the services, customers (org slugs, `''` for shared) and teams given (comma-separated; all by default). Flow (what was used) in dollars, per message and per new thread, per service and metric, per customer and per team, and for the chart (`chart`: `unit`, `by` and `columns`, each column's flow per service, and with `by=orgs` or `by=teams` per customer, the 10 biggest of what is selected and the rest as `(other)`, or per team, too) by the hour for a week or less, by the day up to 45 days, and by the week (from Monday, UTC) for longer; stock (what is kept) in dollars a month; what became of the agents' drafts (`drafts`), and the flow per accepted draft and per agent reply; the list prices (`prices`), where the data starts (`since`) and what was counted without a price (`unpriced`). Costs shared by no customer in particular are shared out by the customers' messages, unless `allocate=none`. `POST /api/admin/cogs/rollup` rolls up today and yesterday now, as the cron does. |
| `GET /api/admin/cogs/experiments?org=&team=&id=` | The Experiments page's numbers (`src/cogs/experiments.js`): every experiment of `src/experiments.js` and every one registered in D1 only, each over its own window (its status, plan state, scorecard of the metrics its plan names with the change against the baseline and its interval, from the counts or per unit adjusted for each unit's past), the pairs that ran at once (the days, the split's χ², the interactions on each one's primary metric), the events, the metrics and the facts they are made of; `id` adds that experiment's day-by-day primary metric, its 2×2s and its arms' tables. `PUT …/plans` and `PUT …/metrics` save a new version (409 when one was saved meanwhile; an amendment after the window opened says `why`), `POST`/`DELETE …/events` add and remove what changed for every arm at once (`src/experimentplans.js`). |
| `GET /api/admin/cogs/experiments/metrics?org=&team=` | The Metrics view's review (`src/metricreview.js`): per metric of the catalog whether it is a duplicate, redundant, too noisy, unused, not measured yet or useful, the one to keep in its place, the others it overlaps (the correlation of their estimated changes, per unit or per day, with its near end and its points), the smallest change it could find per experiment, and the plans naming it; and every pair's correlation. A metric is retired or restored by `PUT …/metrics` with `retired`. |
| `GET /inbox/admin/teams/<team>[/<section>]`, `/inbox/admin/customers/<org>[/<section>]` | Teams and Customers (one static page, see "Addresses" below); the requests are threads of the admin team's inbox, and the old addresses of Requests (`/inbox/admin?tab=requests&request=…`) redirect to them there. A team's page opens at its **Overview**, every internal user's (its people, customers, collaborators, technologies and knowledge base; see "Team overview" in docs/ARCHITECTURE.md); its members, rules, channels and follows are under **Manage** (`/manage`), for its managers and the admin team. A customer's page opens at its **Overview** too, every internal user's (its people, Adobe's people and teams on it, what it asks about, its channels, technologies and knowledge base; see "Customer overview" there), with a Follow of your own; who follows it and its channels (its name, icon and type for the admin team) are under **Manage** (`/manage`), for the members of the ops teams. A team's page and a customer's have their agent's sections too (`/agents`, `/mcp`, `/extraction`, `/kb/<file>`, `/history`): for the admin team, and team managers for the agents of their teams and of the customers their teams own (the other members of those teams see them there, read-only): their thread agents per channel, tools and MCP servers, a team's extraction rules, and the knowledge base's files, its concepts and the agents' `systemprompt.md` edited there (saved as you type), and its history. |
| `GET /inbox/admin?tab=…`, `/inbox/kb` | Where Teams and Customers were (`/inbox/admin?tab=…&team=…&org=…&view=…&path=…`), and the knowledge-base editor before them (`/inbox/kb?repo=…`, or the inbox's `org=` and `team=`): redirect (301) to the same on the team's or the customer's page. |
| `GET /api/kb`, `GET /api/kb/files?repo=`, `GET /api/kb/log?repo=`, `GET /api/kb/blobs?repo=&hashes=`, `GET`/`PUT`/`DELETE /api/kb/file` | The agents' API (ui/agent.js), for the admin team (team managers: their teams' knowledge bases, and those of the customers their teams own, one of whose channels is filed under or shared with the team; every internal user, on an ops team or on none (not someone signed in from `SIGNIN_DOMAINS` who is not Adobe's): every team's and every customer's knowledge base, and every `GET /api/kb*` of them, read-only, but for the files of their own team's and their teams' customers' knowledge bases, `systemprompt.md` and `areas/` aside, which they write too (a path with `./`, `../` or `//` is refused); `may` on each knowledge base says whether you change it, `write` whether you write its files): knowledge bases, files (the first 2000, breadth first, `truncated` when there are more), commits, the files of a listing by their blob hashes (at most 50, comma-separated; what the editor fetches ahead), and one file (`?repo=&path=`); `PUT { repo, path, content, base?, message? }` commits it as the signed-in person (`base`: the blob it was written from; without one the file must not exist yet), `DELETE { repo, path, base }` removes it. `409` with the current file when it changed meanwhile. |
| `GET`/`POST`/`PUT`/`DELETE /api/kb/mcp`, `POST /api/kb/mcp/check` | The agents' MCP servers of a knowledge base's team or customer (`?repo=`, or `{ repo, name, url, description?, auth?, headers?, oauth?, allow?, enabled? }`; `PUT`/`DELETE`/`check` by `id`), for whoever may edit it. The other members of a team `GET` its servers, and those of the customers it owns, read-only (`may: false`), their URLs without user info, query or fragment, which may carry a credential. `auth` is `headers` (default) or `oauth`, with `oauth: { clientId?, clientSecret?, scope? }` for a client registered at the server. Opspile sets `Referer` itself, the address in the inbox of the thread an agent calls for, so it is refused as a configured header (docs/ARCHITECTURE.md, "The calling thread"). Header values, tokens and client secrets are never returned, only header names and whether and by whom an OAuth server is connected; adding or changing a server connects to it and lists its tools. The answer also lists the **global** servers (`globals`): whether each is set up, its tools, and its switches for the knowledge base's team and channels. |
| `POST /api/kb/mcp/oauth/start`, `GET /api/kb/mcp/oauth/callback`, `POST /api/kb/mcp/oauth/disconnect` | The OAuth sign-in of an agents' MCP server (`auth: oauth`), for whoever may edit it: `start { id }` answers with the URL of the server's sign-in (discovery, client registration and PKCE done); the server sends the browser back to `callback?code&state`, which only the person who started may finish, keeps the grant (sealed with `TOKEN_KEY`), lists the tools and returns to the editor; `disconnect { id }` revokes the grant where the server can, and forgets it. The callback also finishes the global FluffyJaws server's sign-in (below). |
| `POST /teams/bot` | The messaging endpoint of the opspile Teams bot. The bot is notification-only and opspile reads Teams through Graph, so it answers every activity with 200 and keeps nothing. |
| `GET /api/kb/extraction?repo=`, `POST`/`DELETE /api/kb/extraction/rule`, `POST`/`DELETE /api/kb/extraction/tech`, `POST /api/kb/extraction/test` | A team's extraction rules and tech stack (src/extract.js), from its knowledge base (`?repo=`, or `{ repo, … }`): `GET` the team's and the admin team's, which apply to every channel (the members of the team, read-only: `may: false`); `rule { id?, name, kind, target, field, pattern, flags, value, transform, exclude, script, enabled }` adds a rule or changes rule `id`, `DELETE rule { id }`; `tech { tech, name, description, enabled }` adds or changes a technology, `DELETE tech { tech }`; `test { rule, text }` what a rule finds, unsaved too. For the admin team and the team's managers. |
| `GET /api/kb/tools?repo=`, `PUT /api/kb/tools` | The agents' switchable tools (`post_message`, `computer`, `extraction_rules`, `org_threads`, `any_thread`, `membership`, `web_search`, `resolve`, `label`) of a knowledge base's team or customer: whether this deployment can run each, the team's switch and the channels' switches; `PUT { tool, team, enabled }` for a team, `{ tool, channel, enabled }` for one channel (`enabled: null`: the channel follows its team again), for the admin team and the team's managers; `any_thread` only for the admin team, per channel, in internal channels. The `computer` comes with the secrets of the team or customer (`secrets`: names and hosts, never values) and, for a team, the image of its computers (`image`, one of `images`), which `PUT { tool: "computer", team, image }` chooses, for the admin team only. |
| `POST`, `PUT`, `DELETE /api/kb/tools/secrets` | The secrets of the agents' computers, for whoever may edit the knowledge base: `POST { repo, name, value, hosts, description?, newRelicAccountId? }` adds one (`name` is the shell's variable, `ACME_API_KEY`; `hosts` the only hosts it is sent to, `api.example.com` or `*.example.com`), `PUT { id, … }` changes it (`value` absent: kept), `DELETE { id }` removes it. The value is sealed with `TOKEN_KEY` and never shown again. A request of an agent's computer that carries one names the agent's thread in its `Referer`, over the shell's (docs/ARCHITECTURE.md, "Computer secrets"). |
| `PUT /api/kb/mcp/global`, `POST /api/kb/mcp/global/check` | A global MCP server (`github`, `fluffyjaws`, `slack_channels`) on or off: `{ server, team, enabled }` for a team, `{ server, channel, enabled }` for one channel (`enabled: null`: the channel follows its team again), for the admin team and the team's managers (`slack_channels` for the admin team only); `check { server }` connects to it and lists its tools again. |
| `POST /api/kb/mcp/global/connect`, `POST /api/kb/mcp/global/disconnect` | FluffyJaws' sign-in, for the admin team, where it signs in as a person (`FLUFFYJAWS_CLIENT_ID`): `connect { server: 'fluffyjaws', repo }` answers with the URL of the sign-in at FluffyJaws' Okta (opspile's own client, PKCE; no client registration), which comes back to `/api/kb/mcp/oauth/callback`, keeps the grant (sealed with `TOKEN_KEY`), lists the tools and returns to `repo`; `disconnect { server }` revokes the grant at Okta and forgets it. Every agent where it is on then acts as that person, whom the list of servers shows to everyone. |
| `POST /api/kb/github/manifest`, `GET /api/kb/github/created` | The GitHub Apps, for the admin team: `{ org?, name?, kind? }` answers with the manifest the editor posts to GitHub, of the global `github` server's read-only app, or with `kind: 'write'` of the app people connect their own GitHub account with (it reads and writes, and sends them back to `/api/me/github/callback`); GitHub sends the admin back to `created?code&state`, which keeps the app (its private key and client secret sealed with `TOKEN_KEY`) and goes on to its installation page. `PUT /api/kb/github/installation { id, approved }` allows an installation of the read-only app (agents read only allowed ones) or revokes it; the write app's need no allowing. |
| `GET`/`POST`/`PUT`/`DELETE /api/me/mcp`, `POST /api/me/mcp/check`, `…/oauth/start`, `…/oauth/disconnect` | The signed-in person's own MCP servers (`src/personaladmin.js`), theirs alone: the fields of a team's (`{ name, url, description?, auth?, headers?, oauth?, allow?, enabled? }`, `PUT`/`DELETE`/`check` by `id`; a new one without `auth` or headers signs in with OAuth), never their header values or tokens; `GET` also says their GitHub (connected, as which account) and how many threads have each granted now. `oauth/start { id, thread? }` answers with the server's sign-in, which comes back to `/api/kb/mcp/oauth/callback` and then to `thread`. No agent has one until they grant it to a thread (docs/ARCHITECTURE.md, "Personal MCP servers"). Nothing while viewing as someone else. |
| `GET`/`DELETE /api/me/connected-agents` | The agents outside the inbox (MCP clients of `/mcp`) that act as the signed-in person (`src/connectedagents.js`), theirs alone: `agents`, each with its `id` (for this list only; it gives no access), the `name` it gave itself, how it was connected (`via`: `redirect` with the `host` its key went to, `device` with the `place` its machine was started from, or null from before that was kept, with the `hosts` it registered), `since` (with `via` null, then or earlier), and its `state`: `waiting` (approved, its key not fetched), `active` in the last hour, or `quiet` since `quietSince`. `DELETE { id }` disconnects one at once; `404` for one that is not theirs, there or not. An admin who views the inbox as someone else gets, and ends, their own. See "MCP server" below. |
| `GET /api/me/github/start?thread=`, `GET /api/me/github/callback`, `POST /api/me/github/disconnect` | The signed-in person connects their own GitHub account through the write GitHub App (PKCE; the user access token and its refresh token sealed with `TOKEN_KEY`), coming back to `thread`; `disconnect` revokes the authorization at GitHub and forgets it. |
| `GET /api/me`, `/api/inbox?team=`, `/api/inbox?view=personal`, `/api/thread?thread=` | The signed-in person, a team's threads with read state, unread mentions of the viewer (`unreadMentions`), what the red badge counts (`unreadForYou`: those, and the others' messages since in the threads the viewer posted or was mentioned in, as Slack's badge, none from before the viewer's last post in the entry) and who each waits on (`waiting_on`: Clef's next actor, but never `us` when Adobe posted last), the personal view's threads (the conversations in the channels the viewer posted or was mentioned in during the last 90 days, 45 when their only posts there since were drafts they accepted (the agent's or a colleague's, src/drafted.js), plus the threads they posted in or were mentioned in themselves, whichever team they are filed under, with the view's `rooms`; the first page also carries `standing`, the viewer's regulars, the customers they were active with in two weeks and those they starred, which are among the regulars (`src/standing.js`); the last page also carries `elsewhere`, the viewer's teams that still have unread threads that view does not show, each `slug`, `name`, `members` and `unread`, left out when a team has none), one thread's messages from pile 2 (of a re-threaded group of more than 500 posts, those of the latest 500 with the first and the asked one; `earlier_posts` counts the rest), with what its header shows: the channel's tech stack (`tech`), what the thread itself shows (`thread_tech`), its facts, and in a group each member's `title` and root `permalink`. Both lists carry `profiles`: a profile card per author (Adobe, partner, customer or bot, title, mail domain, ops teams), keyed by platform account; a thread's, for a staff viewer, a person's full mail address too (`email`: their person's, else the account's), which the list's never carry. A thread also carries `mentioned`: who the people its messages `@`-mention are (Adobe, partner, customer or bot), by name, so the page sets mentions of people outside Adobe apart, `can_post_as_bot`: whether the viewer may send as the opspile app there (`POST /api/post/app`), and `can_work`: whether they may work it (reply, draft, decide on what its agent asks for) or only see it (a thread filed under a team they are not on: every internal user may open any thread, by its link too, as `maySee` in `src/shares.js` decides; their teams decide which threads their inboxes list), which the page says instead of a reply box. `GET /api/me` also says which rooms the inbox listens to (`rooms`: the person's teams, and the teams the channels of their personal view are filed under). Behind Access; the Worker also verifies the Access JWT and ties the email to a person in D1. |
| `GET /api/search?team=&q=`, `/api/search?view=personal&q=` | Search over a team's inbox (or the personal view, with every channel the viewer ever posted or was mentioned in, those that faded from its list too), on every platform at once (`src/search.js`): threads about `q` by meaning (the `CONTENT` vectors of their messages and of the threads as a whole), threads with a message that has every word of `q` (BM25 over the `SEARCH` items) and threads whose title, channel, customer or facts have its words, best match first. The entries come as `/api/inbox` shapes them, with `hits` in order: why each matched (`title`, `place`, `fact`, `text`, `topic`) and the message that matched best (`snippet`). And `kb`, up to ten entries of the knowledge bases about `q` (`src/kbsearch.js`), best first: those of the team (the personal view: of the viewer's teams) and of the customers it owns, that the viewer may read (none for someone on no team), by their words (every word in the title, aliases, type, tags, description or body, as `kb_concepts` keeps them) and by meaning (their `CONTENT` vectors, `type: kb`), each `{ repo, kind, slug, name, path, type, title, description, score, matched, snippet }`, `snippet` the markdown of the body around the words (whole lines), `matched` saying why (`title`, `tags`, `description`, `text`, `topic`). With `org=<slug>`, only that customer's threads and its partners' threads about it (`src/threadlinks.js` `aboutThreads`). |
| `POST /api/talk` | Talk's client secret (`src/talk.js`): `{ url, model, token, expires_at }`, for one Grok Voice connection of the page within a minute. The server's `XAI_API_KEY` stays on the server. Adobe's people only; `404` where the key is not set, `502` where xAI mints none. |
| `POST /api/post` | Reply in a thread **as the signed-in person**, through their own Slack or Microsoft account. `409` with `connect` when they have not connected it yet. In a [customer portal](#customer-portal) channel there is no account to connect: the inbox tells the portal who posts, by their mail address (with the picture the inbox knows of them), the text goes as it is (markdown, in which an `@Name` of someone in the channel is a mention there), and files are uploaded to the portal first (up to 10 of 10 MB). Only staff, only in their teams. `mentions` (account ids) turn each `@Name` of those accounts into a real Slack (`<@U…>`) or Teams (`<at>`) mention, so the person is notified. Emoji `:names:` go out as the platform knows them (another platform's name becomes Slack's, a name nobody has the emoji Clef picks, see docs/ARCHITECTURE.md "Replying"); `text` in the answer is the reply as sent. With files, the body is `multipart/form-data`: the JSON as `payload`, each file as `files` (up to 10; `src/attach.js`). Slack uploads them (`files.getUploadURLExternal`, `files.completeUploadExternal` in the thread, the text as `initial_comment`); Teams puts images inline (hosted contents) and uploads other files to the channel's SharePoint folder, attached by reference. `409` with `reconnect` and `files: true` when the account must be connected again with file access first. With `channel` (`source:tenant:channelId`, as `GET /api/channels` lists it) instead of `thread`, the message starts a thread there, in the same way; the answer's `thread` is the inbox entry it will be, once it has come back through the platform's events (none when Slack uploaded files: Slack does not name the message). With `channel` and `root`, the `id` such an answer gave, it replies in that thread, which the inbox may not have yet. With `mentions`, the answer also names the Adobe people mentioned who may never see it (`reminders`: `{ id, name, why, said, days, odds }`, those who have not posted for two weeks, or whom the mention model gives under even odds of an answer) and the post's link on its platform (`permalink`), for the page to suggest a personal reminder; see docs/ARCHITECTURE.md, "Mention reminders". |
| `GET /api/channels` | Where the signed-in person may start a thread, latest activity first: the conversation channels of their teams, those shared with their teams, and those of their personal view (`personal`), with the `teams` whose inboxes have each. Not Discord, where the inbox cannot post as them, and no alert or ignored channels. |
| `POST /api/post/app` | Reply in a thread **as the opspile app** (the Slack app, the Teams bot, the Discord bot, *Enterprise Support* in the customer portal) instead of as the signed-in person, `{ thread, text, mentions?, draft? }`: the same post as a thread agent's `post_message`, and only where that may post, in channels whose **Post messages** switch (team or channel, knowledge-base editor) is on and whose platform's bot is set up (`409` otherwise). Only staff, only in their teams. `mentions` as for `/api/post`: a real Slack (`<@U…>`, in the `markdown` block too), Discord (`<@id>`, the only pings the post makes) or Teams mention (`<at>` with a Bot Framework `mention` entity; a Teams bot stays plain text, since Teams gives no bot what a bot writes). Emoji `:names:` as for `/api/post`. `reminders` and `permalink` in the answer as for `/api/post`. Files as for `/api/post`: on Slack uploaded with the bot token, on Discord in the message (`files[n]`, 10 MB in all), on Teams only images (inline, PNG, JPEG or GIF up to 1 MB), since Teams lets bots send other files in personal chats only. |
| `POST /api/join`, `GET /api/join?thread=` | Request to join (`src/join.js`): `POST` `{ thread }` asks admin-bot (`TEAMS_ADMIN`) to add the signed-in colleague, by their mail address, to the Teams team of a thread they are not in, quietly (admin-bot says nothing in Teams; its admins approve in Slack): `{ ok, requested }`, or `{ ok, member: true }` when they are in already; `502` with admin-bot's reason, `409` without `TEAMS_ADMIN`. `GET` says whether they are in now (`{ member: 'in' \| 'out' \| null }`), listing the team again when that is over five minutes old; the page asks while it waits for the approval. `GET /api/thread` has `team_join: 'out'` where they are known not to be in it, and the reply box offers Request to join in place of Send; a Teams post refused with 403 has `join: true`. Only staff, only in their teams. |
| `POST /api/typing` | `{ thread }`: the signed-in person is writing a reply there. The inbox's reply box says so every four seconds while someone types in a [customer portal](#customer-portal) thread, and only the portal is told (`PORTAL.typing`), which shows its customers who is writing; `204`. Only staff, only in their teams. |
| `GET /api/waiting` | What waits for the signed-in person, for Inbox in every page's header (`src/waiting.js`): `threads`, their threads of the last 30 days with messages for them they have not read (`[{ thread, team, org, n }]`, `n` as the red badge counts it, `unreadForYou`: a bot's answer to them too), and `questions`, the open questions thread agents asked them (`{ open, team }`). Nothing while viewing as someone else. `GET /api/inbox?view=personal&g=<entry>` (repeated, up to 100) gives those entries of the personal view alone (`entry` of each thread here), so that the inbox has every thread this counts. |
| `POST /api/edit` | Edit a message one sent, `{ thread, id, text, mentions? }` (`thread` is the message's platform thread, as for `/api/react`), the way it was sent (`src/edit.js`): one's own message **as the signed-in person** (Slack `chat.update` with their token; Teams `PATCH` on the channel message or reply, which needs `ChannelMessage.ReadWrite`, see `TEAMS_EDITS`; the customer portal's `edit`, for its author; not on Discord, which lets only bots edit), or a message one posted **as the opspile app** (recorded in `app_posts`) as the app (Slack `chat.update` with the bot token, the Teams bot's update activity, Discord `PATCH`), where the app may still post. Mentions the message had (`@Name`) stay mentions. The edit comes back through the platform's events; `/api/thread` marks each message the viewer may edit (`editable: 'user' \| 'app'`), `/api/me` whose tokens may (`edit`). `409` with `connect` or `reconnect` as for replies. Only staff, only in their teams. |
| `POST /api/delete` | Delete a message one sent, for everyone, `{ thread, id }` (or `{ channel, root, id }` / `{ channel, id }` for a thread started from the inbox that the inbox does not have yet), the way it was sent (`src/edit.js`): one's own message **as the signed-in person** (Slack `chat.delete` with their token; Teams `softDelete`, with the same `ChannelMessage.ReadWrite` as editing; the customer portal's `remove`, for its author; not on Discord), or a message one posted **as the opspile app** as the app (Slack `chat.delete` with the bot token, the Teams bot's delete activity, Discord `DELETE`, the portal's `remove` as its bot). Also a message that is not back from the platform yet: one's own post is known by its answer, kept a day (`post_keys`). The deletion comes back through the platform's events, as one made there; a message already deleted answers `ok`. A reply just sent has Undo under its bubble for ten seconds, as one that failed has Retry (it puts the text back in the box), as a new thread's first message has ("Posted": its text goes back to the composer), and one's own message's ⋮ has Delete message, after a confirmation. `403` for anyone else's message; `409` with `connect` or `reconnect` as for replies. Only staff, only in their teams. |
| `POST /api/react` | Add (or with `remove`, take off) a reaction on one message **as the signed-in person**: `{ thread, id, emoji }`, where `thread` is the message's platform thread and `emoji` a picker name (`thumbsup`, `white_check_mark`, …) or a reaction as the thread shows it. Slack `reactions.add`/`remove`, Teams `setReaction`/`unsetReaction`, the customer portal's `react` (the emoji itself, as on Teams); recorded in D1 at once, then again by the platform's own event. `409` with `reconnect: 'slack'` for Slack tokens from before `reactions:write`. Only staff, only in their teams. |
| `POST /api/thread/about/dismiss`, `POST /api/thread/related/dismiss` | What a thread is linked with across a partner and its customers (`src/threadlinks.js`; docs/ARCHITECTURE.md, "Thread links") said wrong, for who may work the thread: `about { thread, org, role?, undo? }`, the thread is not about that customer (`role: 'partner'`: that partner's people are not in it); `related { thread, other, undo? }`, the two are not the same issue. `undo` shows it again. `GET /api/inbox` carries each entry's `linked: { about, with }` (the customers a partner's thread is about, the partners in a customer's: `{ slug, name, icon, p, via }`), `GET /api/thread` the same and `related`, the threads possibly about the same issue (`{ thread, score, p, via, org, org_name, org_icon, org_type, team, source, channel_name, last_at, can_see }`, `via` what shows it: `owner`, `clef`, `vector`, and `title` and `permalink` only where the viewer may see that thread). |
| `POST /api/resolve` | `{ thread, undo? }`: ✅ on the root message of the entry's latest platform thread, as the signed-in person (`white_check_mark` on Slack, `✅` on Teams), or with `undo` take their ✅ off every root of the entry, and the thread agent's resolution (`agent: true` in the answer). A staff ✅ on the root marks the thread resolved, and so does its agent, in the inbox only (see ARCHITECTURE, "Resolved"). |
| `GET`, `PUT`, `DELETE /api/draft` | The thread's shared draft (at most one per inbox entry), seen by everyone in the teams that follow the channel (the team it is filed under, and those it is shared with). `PUT { thread, text, mentions?, base }` saves it as the signed-in person, `DELETE { thread, base? }` discards it (a draft the thread's agent saved: the agent hears who discarded it); `base` is the `updated_at` of the draft the text was written from, and a draft that changed since answers `409` with the current one. A thread agent's draft has no picked `mentions`: each `@Name` in it that stands for exactly one account of the workspace or tenant becomes one when it saves (`writtenMentions`, also for its `post_message` and the MCP post tools); of several accounts by one name, the only one in the channel, or, when they are all one person's, that person's account for the thread (docs/ARCHITECTURE.md, "One account a person"). `post_message` and `update_draft` answer whom they tag. `POST /api/post` or `/api/post/app` with `draft: <base>` uses the draft up. Inbox entries carry `draft` (who, when, a preview), the thread its full `draft`. Only in their teams (admins can see any thread's draft). |
| `GET /api/person?thread=&p=&name=` | Who someone on a thread is in its knowledge bases, for their profile card: their Contact (`contacts/<first-last>.md`) in the thread's customer's and teams' knowledge bases that the viewer may read, found by the mail address of the account `p` (an identity key, `<source>:<tenant>:<user id>`), else by a name it goes by (and `name`, for people without an account): `{ entries: [{ repo, kind, name, path, title, description, status, stale }] }`. For those who may see the thread; bots have none. See docs/ARCHITECTURE.md, "Profile cards". |
| `GET /api/experts?thread=&suggested=` | The thread's expert finder (the inbox shows only what `suggested` gives: the thread agents' suggestions, unranked and unrecorded, without `list`): Adobe people worth pulling in who are not in it yet, best first, with their account `id`, `reasons` in words, `response` (`odds` of an answer to a mention within a week, typical `minutes` until it, and the `mentions` and `answered` the mention model learnt of them, once it knows three), `similar` (the similar threads they worked on: how many, the latest, the topic map's topics they are in) and `member` (whether they are in the channel; null when its members were never listed). A thread agent's suggestions come first, with `suggested`. Once Adobe staff wrote three messages in the thread, only those, unless the viewer was mentioned and has not posted since. `list` is the id the list was recorded under, for the viewer (not while viewing as someone else). See docs/ARCHITECTURE.md, "Expert finder". |
| `POST /api/experts/event` | What a page did with a list of `GET /api/experts` (the inbox sends none since its header lost the finder): `{ list, action, account? }`, the `action` one of `shown`, `open` (its ▾ list), `pick` (of `account`, someone on the list), `reject` (`account` is not the right person: left out of your lists of the thread from then on) and `dismiss` (the ▾ list closed or left with nobody picked); 204. Only of your own lists (`expert_events`, src/expertevents.js). |
| `GET /api/experts/events?since=&limit=` | For the admin team: the expert finder's lists and their events, oldest first, 500 a page, `next` when there are more; `npm run rank -- experts` fetches them. |
| `GET /api/draft/source?thread=&url=` | How the inbox can show one of the sources of the thread's draft: `{ view: 'frame' }`, `{ view: 'markdown', text }`, `{ view: 'message', message }` (a Slack or Teams message opspile has, src/messagelinks.js) or `{ view: 'none', reason }` (src/sources.js) |
| `GET /api/mentionable?thread=&q=` | Who can be mentioned in a reply: accounts in D1 for the thread's platform and workspace where `q` starts any word of the name, login, display name or mail, in any case; the thread's people first (customers, then Adobe), then the channel's members, then the other Adobe people whose messages are closest to the thread (`CONTENT` vectors, `expert`), then everyone else; within each, the closest first, the best match, staff. An empty `q` lists the channel's members in the background when that is a week old; a `q` that matches nobody lists them again, and waits for it, when that is more than 30 s old (someone just added to the channel, by the admin bots say, who never posted). With `pool`, also `pool`: everything the suggestions are picked from (`accounts`, `bots`), which the inbox ranks itself (`suggestMentions`, `src/mention-match.js`) for what is typed next. |
| `GET /api/emoji?q=` | The composer's emoji suggestions for `:q` being typed: the candidates of `src/shortcodes.js` (the emoji most alike by name and CLDR keywords, then common ones), as Slack names, most likely first by Clef's probabilities, all of them. The inbox shows them after the names that have `q` in them, until its list is full. Empty when Clef fails or takes over 4 seconds; rankings are remembered per isolate and for a day in the data center's cache, and the browser may keep one for a day. |
| `GET /api/emoji/custom` | Slack's custom emoji for the inbox, from `emoji.list`: `images` (name → address), `aliases` (name → the standard emoji it stands for), `complete` (whether Slack said). |
| `GET /api/emoji/closest?names=` | For names with neither a character nor an image (comma-separated, at most three looked at): name → the Slack name of the emoji Clef picks, without those it picks none for. Empty until `emoji.list` answered. |
| `GET /api/auth/{slack,teams}/start`, `…/callback`, `DELETE /api/auth/{slack,teams}` | Connect or disconnect a person's Slack (user scopes `chat:write`, `reactions:write`) or Microsoft account (delegated `ChannelMessage.Send`, `offline_access`, `User.Read`). `start?files=1` also asks for file uploads (Slack `files:write`; Microsoft `Files.ReadWrite.All`, for files other than inline images on Teams), which the inbox offers when someone first attaches a file. The account must be the person's own (same person in D1, or same email). Tokens are stored encrypted with `TOKEN_KEY`. On Slack, `?app=<name>` connects (or disconnects) the account in another Slack org, through its app, and `/api/me` says which threads' tenants that is (`slack_accounts`); every app returns to the one callback ([Slack orgs](#slack-orgs)). |
| `GET /api/file/open?t=&u=` | A file of the [customer portal](#customer-portal) a message of thread `t` links to, through the portal's Worker: an image is shown, anything else is a download. The other platforms' files open on their platform. |
| `GET /api/portal/avatar/<account>`, `/api/portal/logo/<domain>` | A picture someone uploaded in the customer portal, and a customer's logo there, through the portal's Worker, for anyone signed in: what the inbox shows as a portal account's avatar, on a customer's request and as the icon of a customer first met there. |
| `GET /api/favicon?domain=` | Google's favicon of a domain, for anyone Access signed in (without looking them up): the inbox's and the admin pages' icons of customers, links and platforms (`src/favicons.js`). Google's redirect is followed in the Worker and the image kept in the data center's cache (the Cache API) for a week; the browser keeps it a week too (`private, max-age=604800, stale-while-revalidate=604800`, with an ETag). 404 for an hour where Google has only its globe, 502 for a minute where it did not answer. Raster images only, sniffed, never an SVG. |
| `GET /api/org-icon/<org>/<hash>`, `/api/tech-icon/<team>/<hash>` | A customer's icon kept in its knowledge base (`src/orgicon.js`) and a product's beside its file of a team's catalog (`src/techiconfile.js`; a product's only while the catalog's compile has it, `tech_icons`), for anyone signed in: the picture of that blob as what its bytes are (PNG, JPEG, WebP or GIF, else 404), under `nosniff` and `default-src 'none'`, kept a year. |
| `GET /api/bots/icon?app=&def=` | A Teams app's color icon (the definition `def` of app `app`), its bot's picture, for anyone signed in: from Graph beta with `AppCatalog.Read.All` (a store app's from its public URL, without the token), PNG, JPEG, GIF or WebP only, cached a day; 404 otherwise (`src/bots.js`). |
| `GET /api/media?u=` | Images attached to messages (Slack files, Teams hosted contents), fetched with the platform's credentials; nothing else is fetched. |
| `GET /api/file?t=&u=` | A text file (CSV, log, JSON, HAR) a message of thread `t` links to, for the inbox's preview: fetched with the app's credentials as an agent's `read_file` does, and passed on only as `text/plain`, up to 10 MB (a HAR up to 150 MB). |
| `GET /api/file/stream?t=&u=` | A video or audio file a message of thread `t` links to, streamed with the browser's `Range` for the inbox's player (Slack's MP4 copy of a video where it made one). |
| `GET /api/file/poster?t=&u=` | The still Slack made of such a video, the player's poster. |
| `GET /api/people`, header `x-opspile-as: <person id>` | Admins: the people in the ops teams, and any API call as one of them (read-only: no reads, replies or connections). |
| `GET /api/requests`, `POST /api/requests/note`, `POST /api/requests/resolve` | The admin team's requests as threads of its inbox (src/requestthreads.js), for the admin team, and for everyone the questions thread agents asked them (kind `question`, src/questions.js; `?mine=1`: only those): every one as an inbox entry (`threads`, keyed `request:<kind>:<id>`, with `request: { kind, status, open }`, and for a question from a thread on Slack, Teams or Discord its `origin`, `{ source, permalink }`, for whoever may see that thread), whose `GET /api/thread` is the request, its decision log and what can be decided now (`request.actions`); `note { key, text }` writes in its log (in a question that waits for you, it is your answer: it closes it, as an answer or, when it declines, as "I don't know", with `done`); `resolve { key, action, values?, dryRun? }` decides it by one of those actions, through the `/api/admin/*` route it takes, as you (`dryRun`, where the action can be tried: what it would change). See "Requests as threads" in docs/ARCHITECTURE.md. |
| `POST /api/read`, `GET /api/live?team=` | Mark a thread read; the team's live WebSocket (read events and new activity), served by the team's Durable Object (or one of the viewer's `rooms`, scoped to the channels of their personal view). A new message's `thread` event names the people it newly mentions (`mentions`) and the people whose thread it is (`involved`: they posted in it, were mentioned in it or put 👀 on it; only a person's new message, not an edit or a bot's), with `by`, `author` and `at`, when it was posted in the last hour, so their inboxes notify them. |
| `GET /api/follows`, `PUT /api/follows` | What the signed-in person follows and mutes, and what their teams follow (`src/following.js`; docs/ARCHITECTURE.md, "Following"), also in `GET /api/me` as `follows`: `{ me: { tech, area, org, person, account, thread }, teams: { [slug]: { tech, area, org } }, muted: { org }, may, names, teamNames }`, `may` the teams they may follow for (those they manage; every team but the holding ones for the admin team), `names` what each is called (`kind:id`). `PUT { kind, target, follow? }` follows a product (`tech`), a topic (`area`), a customer (`org`, its slug), a person (`person`, an id), a customer's person by their account (`account`, an identity key `<source>:<tenant>:<user id>`, no bot's) or a conversation (`thread`, its key, one they may work: 404 otherwise), or with `follow: false` no more (`{ tech }` is `{ kind: 'tech', target }`); with `team`, as that team (its managers and the admin team; a product, a topic or a customer, never a person or a thread; a customer is a follow rule, as `PUT /api/admin/org-follows`). `PUT { kind: 'org', target, mute }` mutes a customer, your own only, or with `mute: false` no more: its threads leave your personal view until you post in one of them. Following a customer lifts your mute of it, and muting it ends your follow. Answers the state as `GET` does; `GET` also lists every technology one may follow (`tech`). Anyone signed in follows, on a team or not. Kept in D1 (`person_follows`, `person_follows_by`, `team_follows`, `team_follows_by`, `customer_marks`). |
| `GET /api/inbox?view=hand` | Needs a hand (`src/hand.js`; docs/ARCHITECTURE.md, "Needs a hand"): the entries of the signed-in person's personal view they could help with, as `view=personal` shapes them (`threads`, `people`, `profiles` …), latest first, each with `hand: { reasons: [{ kind, target, name }], staff, send, connect? }`: `send` how the person would reply (`person`, through their own Slack or Teams account, or `portal`; entries the inbox cannot send in, as Discord or a portal that is not bound, are left out), `connect: true` when that account is not connected yet (the page says to connect it), `reasons` the follows that matched (`kind` `tech`, `area`, `org`, `person`, `account` or `thread`, `name` as `GET /api/follows` names it), `staff` the counted messages of Adobe's people in the entry. Conversations in what they follow (a channel they only sit in is not enough) that wait on us (`waiting_on` `us`), are not resolved or imported, not on Discord (and in the portal only where they may post), last active in 14 days, not in hand (fewer than 3 staff messages, unless a colleague asked with 🛟), with no colleague's 👀 since the customer wrote, and not dismissed. The page applies how overdue is overdue; the Worker sends loose candidates, at most 100 (no paging). Viewing as someone (admin) answers the person looked at's, read-only, as the personal view does. |
| `POST /api/hand/dismiss`, `DELETE /api/hand/dismiss` | Takes an entry off the signed-in person's Needs a hand list, and puts it back: `{ thread }` (any member's key), kept as the entry's key (`COALESCE(logical_thread, thread)`). `POST` only for an entry they may work (404 otherwise, as for an unknown thread), `DELETE` removes the dismissal of the entry or a member. Both idempotent; `403` while viewing as someone else. Never shows anyone's dismissals but the person's own. Kept in D1 (`hand_dismissals`). |
| `POST /api/standing` | The star of the personal view's customer column (`src/standing.js`), for the signed-in person: `{ org, mark: 'star' }` makes a customer one of their regulars, whatever their messages say, until they unstar it; `{ org, mark: 'unstar' }` takes a customer out of their regulars, its star cleared and its messages so far no longer counted toward them (of one that is a regular by its star alone, only the star); `{ org, mark: 'mute' }` mutes it, as `PUT /api/follows { kind: 'org', mute }` does, but leaves a follow of it. With `at` (null, or the `was` it answered) it undoes one, an unstar with `starred` too (the `starred` it answered: the star it cleared). Answers `{ was, standing }` (an unstar's with `starred`), `standing` as the personal view's first page carries it (`{ regular, active, score, starred }`). Kept in D1 (`customer_marks`); what the person may see or work stays as it was. |
| `GET /api/follows/suggest?q=` | What to follow (`src/followsuggest.js`), for anyone signed in: `{ q, tech, area, org, days, max, model }`, each a list of `{ id, name, replied, mine, meaning, peers, team, recent, before, score, why, customers, customerCount, followers, followerCount }` (a technology or a topic with the names of the `teams` that follow it, a technology with its `product` and its `icon`, `/api/tech-icon/<team>/<hash>` of its catalog's picture, its product's or its vendor's, or null; a customer with its `icon`, and no `customers`). Ranked by the follow model (`src/followmodel.js`, fit daily into `follow_models`; `model` is when, or `prior`): the odds the viewer works on it next month, from where they replied (`replied`), their channels (`mine`), what is like their work by meaning (`meaning`, `CONTENT`), what their colleagues follow (`peers`), their teams' follows (`team`) and every team's conversations in the last `days` (`recent`, and `before` the `days` before). `why` is the signal it owes most to: `replied`, `channels`, `similar`, `peers`, `team` or `trending`. Without `q`, the best of each kind, less what they follow; two places of each kind for what is in none of their channels yet. With `q`, the products, topics and customers whose names have its words. `customers`: the three busiest of the last `days` the viewer may see (an internal viewer any, else those of their personal view; `customerCount` all). `followers`: the four latest colleagues who follow it and may sign in, `{ id, name, avatar }`, for an internal viewer only (`followerCount` for everyone). Never a thread. |
| `GET /api/settings`, `PUT /api/settings` | The signed-in person's settings (also in `GET /api/me` as `settings`): `mentions` (notify of messages that mention them; on by default), `threads` (notify of messages in threads they posted in, were mentioned in or put 👀 on; on by default), `bells` (views that notify of new messages: `{ view, sel, not }`, one of their teams or `~personal` with the filters picked and excluded by facet; at most 20), `traces` (show the thread agent's thinking under threads; off by default) and `channelTraces` (`{ <channel id>: true \| false }`, where a channel differs from `traces`; at most 500), `postingDeclined` (the channels where they said no to letting the agent post its replies itself, after sending three of its drafts there: src/postoffer.js; `PUT` adds those it lists) `expert` (the personal view as the expert view, every filter and each thread's status, people and reactions, instead of the simple one; off by default) `toured` (the inbox offered its tour and they took it or said no thanks; until then it offers it once: ui/tour.js), `translate` (show a thread Clef reads in another language than the browser's translated into the browser's; on by default) and `noTranslate` (the languages, as `ja` or `other`, whose threads show as written; `PUT` replaces the list). `PUT` changes what the body has; `channelTraces` changes the channels it names, `null` drops one. Kept in D1 (`person_settings`). |
| `GET /api/translate?thread=&to=` | The messages of a thread the viewer may see in language `to` (a browser language, as `en-US`; its primary subtag counts), for the inbox's translation: `{ to, messages: { "<thread>\|<id>": { text, for } }, more, failed }`, `text` null where a message is in that language already, `for` the version it is of. Workers AI's GLM-5.3 translates; D1 keeps each (`translations`, for 90 days). See docs/ARCHITECTURE.md, "Translation". |
| `GET /api/draft/translation?thread=&to=` | The thread's draft in language `to`, for reading it (it is sent as written): `{ to, draft: { for, from, text } \| null, failed }`, `for` the draft's version, `from` the language the model found it written in, `text` null where it is in `to` already; `draft` null when there is none. Asked whatever the thread's language, as a draft follows the customer's; kept as the messages' translations are. For those who may see the thread. |
| `POST /mcp` | An MCP server (Streamable HTTP, protocol `2026-07-28`; 2025 clients via `initialize`), with its own OAuth (open client registration, consent behind Access). See "MCP server" below. |
| `/.well-known/oauth-*`, `/oauth/authorize`, `/oauth/register`, `/oauth/token`, `/oauth/revoke`, `GET /api/oauth/consent/…`, `POST /api/oauth/authorize` | OAuth for MCP clients. |
| `POST /oauth/device_authorization`, `GET /oauth/device`, `GET`/`POST /api/oauth/device` | The device flow (RFC 8628), for MCP clients on a machine without a browser: the machine starts it (`client_id`, optional `scope` and `resource`) and polls `/oauth/token`; the person opens `/oauth/device`, which leads to the page behind Access where they type the code, see what asks, and approve or deny. Off (404) without `DEVICE_LIMIT`. See "MCP server" below. |
| `GET /oauth/client.json` | opspile's client ID metadata document, as the OAuth client of the agents' MCP servers: its client id at authorization servers that take one (`client_id_metadata_document_supported`), which fetch it. Public. |
| `GET /api/agent?thread=`, `POST /api/agent/seed` | Whether a thread has an agent and what it is doing (its watermark, pending runs, and its latest `turn`: `{ state: working \| done \| failed, text, startedAt, endedAt }`, which the inbox shows under the thread's last message); share knowledge with an agent: `{ thread, text }` for a thread's agent, `{ team, org, text }` for the knowledge-base agent of a team and customer. `kb` (`team` or `org`, on either form) chooses the knowledge base, and the agent cannot write the other; `{ team, kb: "team", text }` needs no customer. Without it the agent decides. Only in their teams. See "Thread agents". |
| `POST /api/agent/sidebar` | The sidebar: `{ thread, text }` (up to 8000 characters) to the thread's agent, in the inbox only, never posted to the platform. Answers `202` with the message; `409` where the thread has no agent. The agent answers once it is done with what it is doing, and cannot post, react or ask the admin bots while it does. The thread carries the conversation as `sidebar` (`id`, `role`: `person` or `agent`, `by`, `body`, `state`, `reply_to`, `at`; on an answer `to`, whom it answers, and `unseen`, whether they have not seen it), and `agent`, whether it has an agent. Only who may see the thread: every internal user, who may work it, and whoever talked in its sidebar before (`maySee`, `src/shares.js`), so a channel that moves away does not take the conversation from someone not Adobe's; `404` for anyone else. See "Thread agents" in ARCHITECTURE. |
| `POST /api/agent/sidebar/seen` | `{ thread, ids }`: you were shown the agent's answers `ids` to you in the thread's sidebar. Only your own answers are marked, once; the inbox's entries carry the ones you have not seen as `sideNew` (ids), the purple badge. Only who may see the thread, as `POST /api/agent/sidebar`. Answers `204`. |
| `GET /api/agent/remind?thread=`, `POST /api/agent/remind`, `POST /api/agent/remind/cancel` | Remind me if nobody posts in a thread for a while. `POST` takes `{ thread, after, note? }`, `after` a duration (`30m`, `4h`, `2d`; at least a minute, at most 7 days) and `note` (up to 500 characters) for the agent: `201` with the `reminder` (`id`, `seconds`, `set`, `due`, `note`); `400` with why not (an unreadable duration, or three of yours waiting in the thread already); `409` where the thread has no agent. `GET` lists yours waiting in the thread, soonest first; `POST …/cancel` with `{ thread, id }` cancels one of yours (`204`, or `404` where it is gone). The thread's agent keeps them (nothing is stored in D1) and counts the time again from every post. Once due, the reminder is your message in the thread's sidebar, which the agent answers there, so the answer reaches you; nothing is posted to the channel. Only who may use the thread's sidebar, as `POST /api/agent/sidebar`, asked again when it is due: the reminder of someone who may not any more is dropped unsaid. See "When it runs" in ARCHITECTURE. |
| `GET /api/kb/chat?repo=&chat=`, `POST /api/kb/chat`, `POST /api/kb/chat/bash` | The knowledge base's sidebar (ui/kbchat.js, on a team's or a customer's page), for whoever may read the knowledge base: you talk to its knowledge-base agent (`kb:<team>:`, `kb::<org>`), which reads every knowledge base and every thread of the inbox, and for the people on its team (`write`) writes that knowledge base and runs commands on its computer. `GET` answers your conversation `chat` (else the one you talked in last; `null` before the first): `messages` (`id`, `role`: `person` or `agent`, `body`, `state`, `reply_to`, `at`), the commands its agent asked you to run there (`bash`, as a thread's `bash_requests`, with `chat`), your earlier conversations (`chats`: `chat`, `at`, `messages`, `first`), `may` (you may talk there: the deployment has agents, and you are not viewing as someone else), `write` and, while the latest message waits, what the agent is doing (`working`). `POST { repo, text, chat?, fresh? }` (up to 8000 characters) asks in that conversation, the latest, or a new one (`fresh`), and answers `202` with `chat` and the `message`; `404` for a conversation that is not yours, `503` when the agent did not take it. `POST /api/kb/chat/bash { repo, chat, id, run, env? }` runs (`202`) or denies (`200`) a command of your conversation, only for who may write the knowledge base (`403`). See "The knowledge base's sidebar" in ARCHITECTURE. |
| `POST /api/agent/lease` | A native browser session for the thread's open browser request (`request_browser`), in the signed-in inbox. Staff who may work the anchor thread can connect (enroll) or deny it. Only the enrolling operator can inspect (the job's sites, scopes and deadline, as native offered and granted them), link a waiting terminal by its public broker fingerprint, or end enrollment. `revoke` (`{ thread, request }`, End now on the card) ends a running lease from the inbox, for its operator and the admin team (404 for anyone else, 409 for one not running): the request ends first (`E_REVOKED`, with `ended_by` and its audit row), then the thread agent's lease of it; answers with the request. The thread's `browser_requests` carry each grant's `history` (its audit rows, below) and `may_end`. The terminal verifies the thread identity and separately approves every job. No approval via HTTP. |
| `GET /lease/<object>/<session>` and its `/job/<id>` child | A native broker's outbound WebSocket upgrade only on PUBLIC_ORIGIN. No sign-in redirects, agent commands or files. A route or a connection is not a grant. |
| `POST /api/agent/tools/grant`, `POST /api/agent/tools/deny`, `POST /api/agent/tools/revoke` | A tool or MCP server the thread's agent asked for in its sidebar (`request_tool`, docs/ARCHITECTURE.md, "Tool requests"): `{ thread, id }` grants it to the thread for 24 hours or denies it, and says so to the agent as the person's sidebar message (`202` with the request and that `message`); `revoke` ends a grant early (`200`). A request that is no longer pending (or a grant that is over) answers `409` with who decided it; a thread without an agent `409` too. The thread carries its requests as `tool_requests` (`id`, `sidebar`: the message it was asked in, `kind`: `tool` or `server`, `name`, `title`, `about`, `reason`, `status`: `pending`, `granted`, `denied`, `revoked`, `expired` or `ended`, `deadline`, `by`, `expires_at`, `revoked_by`), its latest 50. Only who may work the thread; who only sees it (`POST /api/agent/sidebar`) gets `403`, naming the team it is filed under. |
| `POST /api/agent/release` | `{ thread, message, edited }`: lets the thread's agent read message `message` as you were shown it (`edited`, its `editedAt`, or null as posted), which its check withheld as a possible prompt injection (docs/ARCHITECTURE.md, "Prompt injection"). The agent keeps its verdict as passed, so its tools and its next messages show that version from then on (an edit after it is checked again), and is told so in its sidebar as your message, which never quotes the message (`202` with `released`, `{ by, at }`, and that `message`; `200` with `released` when someone let it already). A message the agent does not withhold answers `404`, one edited since you were shown it and a thread without an agent `409`. The thread's messages carry it as `withheld` (`p`, Clef's probability, and `released`, `{ by, at }` or null) beside the version it is of, null on the others. Only who may work the thread; who only sees it gets `403`, naming the team it is filed under. |
| `POST /api/bash/run`, `POST /api/bash/deny` | A command the thread's agent asked a person to run on its computer (`request_bash`, docs/ARCHITECTURE.md, "Agent tools"): `{ thread, id, env }` runs it, with a value for each variable the request names (`env`: `{ NAME: value }`, kept nowhere), and answers `202` with the request once the command has started; `{ thread, id }` denies it. A script the agent asked a person to run as themselves (`request_codemode`, "Scripts a person runs") is run the same way, `{ thread, id }`, calling the inbox's tools it names as the person who runs it, and answers `200` with the request once it has ended. A request that is no longer pending answers `409` with who decided it, a missing value `400`. The thread carries its requests as `bash_requests` (`id`, `kind`: `bash` or `codemode`, `command`: the command or the script, `reason`, `env`: names and descriptions, `tools`: a script's, `sidebar`: the sidebar message it was asked in answer to, which shows it in that conversation, `timeout`, `deadline`, `status`: `pending`, `running`, `done`, `timeout`, `failed`, `denied` or `expired`, `by`, `exit_code`, `error`), until an hour after they ended. Only who may work the thread; who only sees it gets `403`, naming the team it is filed under. |
| `GET`, `POST /diag/agent?name=` | One agent by name (an inbox entry key, `kb:<team>:<org>`, or `kb:<team>:` for no customer), guarded by `x-opspile-diag`: `GET` its status, `POST {}` delivers new messages, `POST { text }` seeds it. |
| `GET`, `POST /diag/dead` | The queue jobs that used up their retries, guarded by `x-opspile-diag`: `GET` lists them and counts them by kind; `POST` sends them out again, the oldest 100 or those of `{ "ids": […] }` |
| `GET`, `POST /diag/discord` | The Discord poller, guarded by `x-opspile-diag`: `GET` says when it polls next and how the last poll went (an error, e.g. a missing permission, included); `POST` polls now, and reads the last day again for edits, deletions and reactions. |
| `GET /diag/slack` | The Slack apps, one per Slack org, oldest first, guarded by `x-opspile-diag`: each one's events path, its tenants, which of its credentials are set, and what `auth.test` says of its bot token (its org's and workspace's ids). Never returns a token. |
| `GET /diag/teams` | Self-test of the Microsoft side, guarded by the `x-opspile-diag` header. Returns the token's granted roles and the number of visible teams; `?sub=1` also creates and immediately deletes a `/teams/getAllMessages` probe subscription; `?ensure=1` runs the cron's renewal now. Never returns a token. |
| entrypoint `PortalSource` | Not a route: where the [customer portal](#customer-portal)'s Worker reaches this one, through a service binding (`src/portalentry.js`). `events(list)` stores the portal's events in pile 1 and queues them, as `/slack/events` does Slack's; `technologies()` lists the tech stack's entries marked for the portal; `accessRequested({ id } | { channel })` says someone asked for access through a host of its integration, or was auto-approved into a channel, and the admin team's inboxes load their requests (a request of a host that auto-approves every organization is approved first, `autoApproveIntegration` in `src/admin.js`); `status({ domain, channel, root? })` says what a customer is told of Adobe's side of a thread (`src/portalstatus.js`): how many listen, the typical wait for the next answer, whether the thread's agent works on it, whether a draft waits. Only a Worker of the same account can bind it. |
| queue `helix-opspile-normalize` | Also carries thread backfill requests, the pages of a history import (`scripts/import.mjs`), label and vector jobs, thread-agent pokes, the updates of watched threads (`{ watched }`, src/watches.js), the listing of a Teams team's members that a notice of someone added asks for when the team was never listed (`{ members }`, src/suggest.js `listNoticedTeam`) and re-filing after a rule change (see ARCHITECTURE). Pile 1 → pile 2: reads the raw object, looks up the channel and author (cached in D1), applies the rules, and writes `channels/<org>/<team>/<source>-<channelId>/<rootId>/<messageId>.md`. Five retries, then `helix-opspile-normalize-dlq`. |
| queue `helix-opspile-topics` | The topic map's jobs alone (`src/topicrebuild.js` `consumeTopics`): `{ topicmap }`, a Rebuild's build and reconcile, and `{ topicsplit }`, a map's split, the cron's too; one message a batch, one batch at a time, so that a build (some 75 MB of the isolate's 128) shares its invocation with no other job. A job that throws is delivered again a minute on, three times at most. |
| cron `*/5 * * * *` | The one trigger: each tick runs its jobs by `src/schedule.js`, by the trigger's scheduled time. A job runs every five, ten or twenty minutes in a five-minute slot of its period (for twenty-minute jobs: slot 0 at :00, :20 and :40, slot 1 five minutes later, and so on), so that a quarter of them start in each tick instead of all at once; the light ones start together, the heavy ones (those that cost D1 most, measured, or a lot on the runs they work) one after another, each when the one before is done or 45 seconds after it started, and after D1 turned a query away as overloaded only once its ten-second window is over. **Every five minutes:** the GitHub issues and pull requests thread agents watch (`src/watches.js` `pollWatches`): those due, up to 30 a run, with the opspile GitHub App's installation token, as conditional requests (an unchanged item is a 304, free of the rate limit); a quiet item slower, a failing one backing off, all slower while the installation runs low, none while GitHub limits it. A change wakes the watching agent. A watch whose channel no longer has the `github` server ends, and so does one that ran out; their agents are told. Every tick also builds the search box's names once they are an hour old (`src/searchnames.js`) and, while the window of an experiment set against its past is open and an hour after, that comparison once an hour (`src/experimentpast.js`: every team's agents' turns, cost and tool calls per thread and per channel from the agents' memory, as the team's user, a page at a time, where it is set up; about 85 small queries and three reads of D1, some 8 seconds). |
| cron `*/5 * * * *`, every twenty minutes | Each job in its slot (`src/schedule.js`). Refreshes the shared counts used to identify partner and customer domains when they are half an hour old. Finds which customers each partner works for once the list it kept is an hour old, a scan of D1 at a time over a minute or so (`src/orgpartners.js` `sweepPartners`). Rolls up what today and yesterday used, for the COGS dashboard, by the day and, for the chart of a week, by the hour (and up to three of the last 30 days, or of the last week's hours, not rolled up yet; see "COGS"). Files, updates and closes the admin team's requests to install the GitHub App on Adobe's organizations (`ADOBE_GITHUB_ORGS`, `src/githubrequests.js`). Creates missing team knowledge bases (pile 3), reads the concepts of up to 30 knowledge bases the search has not read yet into `kb_concepts` and makes the vectors of up to 100 concepts that have none (`src/kbindex.js`), and imports or refreshes the Artifacts mirrors of the GitHub repositories agents may read. Starts the dreams of up to three customers whose channels have been quiet for eight hours, in the dream experiment, and asks the open ones where they stand (`src/dreams.js`). Counts, once an hour while an experiment that keeps it runs (`states`, the wrap-up experiment's), how many of each arm's threads are open and waiting on the team (`src/experimentstates.js`). Checks the global MCP servers once a day and keeps the tools they list for the agents. Refreshes the OAuth grants of the agents' MCP servers that were not refreshed for a week. Classifies 20 of the admin team's channels with Clef (the unclassified first, then those with new activity or a week-old label), listing their members on Slack or Teams first when that is a week old. Pokes the Discord poller, which keeps polling on its own alarm. Enqueues the 50 most recently active channel threads (not the history import's) whose message and thread vectors (`CONTENT`), or full-text items (`SEARCH`), are older than their latest message, so the first runs after a deploy vectorize and index what was there before. Fits the expert finder's mention model when the newest is a day old (`src/mentionmodels.js`). Builds a topic map for the Topics page when the newest is a week old (`src/topicmap.js`), a week old or keeps no vectors, reconciles it with the topic files and splits the topics that are too big (`src/topicdrafts.js`, `src/topicsplit.js`), and gives up to 1,000 threads it does not have the topic of the nearest centre, for its trends (`src/trends.js`). Ends the Rebuilds open longer than twenty minutes, whose job died (`src/topicrebuild.js` `endStaleRebuilds`). Keeps exactly one `/teams/getAllMessages` subscription (`created,updated,deleted`, no resource data) pointed at `/teams/notify`: renews it to 55 minutes, deletes duplicates, creates it if missing. Graph allows one per app and tenant, so one on a retired origin (or with its lifecycle URL elsewhere) is deleted and recreated; whenever a subscription is created, a **catch-up** reads every known Teams channel's changes since the gap (`messages/delta`) and the replies of the threads active in the three days before, and stores them like a backfill (`via: catchup`). Graph's subscription list is the record; nothing else is stored. Runs Hunch Engineering, at most once an hour (`src/hunches.js`). |
| cron `*/5 * * * *`, every ten minutes | Polls up to 20 due signal sources (`src/signals.js`). |

### Bindings

Nothing below is committed; set it on the Worker.

| Name | Kind | What |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | secret | Bot token of the opspile Slack app. Agents with `post_message` on post with it, which needs the bot scope `chat:write`, and react with it (`add_reaction`), which needs the bot scope `reactions:write`. Replies and the inbox read the workspace's custom emoji with it (bot scope `emoji:read`). A Slack post from the inbox that mentions a colleague who is not in the channel has the app add them first (bot scopes `channels:write.invites` and `groups:write.invites`; without them, nobody is added and the post goes out as before), and adds the person posting when Slack refuses their post for not being in the channel, then posts again |
| `SLACK_SIGNING_SECRET` | secret | Signing secret of the opspile Slack app |
| `SLACK_ADMIN_TOKEN` | secret | Optional: a user token of an Enterprise Grid org admin, from an org-wide install of a Slack app with the user scope `admin.users:write`. A colleague mentioned who is in the org but not in the channel's workspace (`org_user_not_in_team`) is added to that workspace (`admin.users.assign`) and then to the channel; without it, the inbox says they will not see the mention. Set `SLACK_ADMIN_TOKEN_REQUIRED=1` at deploy so `cf` checks it exists |
| `MS_CLIENT_SECRET` | secret | Client secret of the opspile Entra app registration |
| `DIAG_TOKEN` | secret | Random value required in `x-opspile-diag` for `/diag/*` |
| `GRAPH_CLIENT_STATE` | secret | Random value our Graph subscriptions carry as `clientState`; notifications without it are dropped |
| `SLACK_CLIENT_SECRET` | secret | Client secret of the opspile Slack app (people connecting their Slack account) |
| `TOKEN_KEY` | secret | 32 random bytes (base64url): encrypts people's OAuth tokens, the agents' MCP server credentials (headers, OAuth grants and client secrets, and the FluffyJaws grant) and their computers' secrets, and signs OAuth state and the link preview cards' tokens (`GET /card/…`) |
| `ACCESS_ACCOUNT_ID`, `ACCESS_APP_ID`, `ACCESS_POLICY_ID` | var | Optional: the Cloudflare account, Access application and allow policy of `/inbox` and `/api`. With them, the policy's email list follows the ops teams (staff members only), after every membership change and on the cron |
| `ACCESS_API_TOKEN` | secret | API token with *Access: Apps and Policies Write*, for that sync. Required when `ACCESS_APP_ID` is set. With *Access: Audit Logs Read* too, the COGS rollup counts the account's Access seats (`ACCESS_ACCOUNT_ID`; see "COGS") |
| `SIGNIN_DOMAINS` | var | Optional, comma-separated mail domains (usually the staff domains): **no-team mode**. Anyone with an email there may sign in without being on an ops team, and has the personal view (see "Inbox and Access"). The sync above adds an email-domain include for each to the policy (and never takes one off: remove it in Access after unsetting this) |
| `FEEDBACK_REPO` | var | Optional: the GitHub repository (`owner/name`) the agents' `send_feedback` files issues in (label `agent-feedback`), for the people who build opspile to work on the next day. With `FEEDBACK_GITHUB_TOKEN`; without both, agents have no `send_feedback`. It may be public: the feedback never names the case, and only a private repository's issues link to the thread. See "Thread agents" |
| `FEEDBACK_GITHUB_TOKEN` | secret | A fine-grained GitHub token with *Issues: Read and write* on `FEEDBACK_REPO` only, which files the feedback. Required when `FEEDBACK_REPO` is set. A repository secret: CI's deploy uploads it with the version |
| `ADOBE_GITHUB_ORGS` | var | Optional, comma-separated GitHub logins of **Adobe's own** organizations (never a customer's or a partner's). Once 5 threads of the last 90 days name one's repositories or sites (`repo` and `site` facts) and no installation of the opspile GitHub App there is allowed, the admin team's inbox has a request to install it there (`src/githubrequests.js`, see "Thread agents"), which closes itself once one is allowed. Without it, nobody is asked |
| `MS_CLIENT_ID` | var | Application (client) id of the Entra app |
| `SLACK_CLIENT_ID` | var | Client id of the opspile Slack app |
| `SLACK_JOIN_TEAMS` | var | Optional, comma-separated Slack workspace (team) ids: the app joins every public channel there by itself, a new one when it is created and the rest on the cron (40 a run), and imports the history of each one it is in that was never imported (30 a run, as far back as the first import went). Needs the bot scope `channels:join` and the `channel_created` and `channel_unarchive` events. Private channels still need an invite; channels the rules mark `ignore` are left out |
| `SLACK_APPS` | var | Optional: the opspile Slack apps of **other Slack orgs**, a JSON array, oldest first: `[{ "name", "tenants", "clientId", "joinTeams", "admin" }]` (`name` lowercase letters and digits; `tenants` the org's Enterprise Grid id or workspace id, as `/diag/slack` shows them; `joinTeams` as `SLACK_JOIN_TEAMS` for that org; `admin: true` has `cf` check its admin token exists). Each app is an internal app of its org, with the manifest and scopes of the first, its Event Subscriptions request URL `<origin>/slack/events/<name>` and the same OAuth redirect URL. The first app (the `SLACK_*` bindings above) is the oldest. See [Slack orgs](#slack-orgs) |
| `SLACK_<NAME>_BOT_TOKEN`, `SLACK_<NAME>_SIGNING_SECRET`, `SLACK_<NAME>_CLIENT_SECRET` | secret | Of each app in `SLACK_APPS` (`<NAME>` its name in capitals): its bot token, signing secret and client secret, as `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` and `SLACK_CLIENT_SECRET` are the first app's |
| `SLACK_<NAME>_ADMIN_TOKEN` | secret | Optional: that org's admin token, as `SLACK_ADMIN_TOKEN` is the first's |
| `SLACK_TENANTS` | var | Optional, comma-separated: the first Slack app's tenants. It is the app of every tenant no app of `SLACK_APPS` names anyway; with them, `/diag/slack` lists them |
| `MS_TENANT_ID` | var | Directory (tenant) id |
| `PUBLIC_ORIGIN` | var | This Worker's `https://` origin; Graph sends notifications there, a customer's icon kept in its knowledge base is shown from there (`/api/org-icon/…`, src/orgicon.js), and an agent's requests to its team's and customer's MCP servers, and its computer's requests that carry a secret, name their thread by its address there (`Referer`; without it, they fail) |
| `RETIRED_ORIGINS` | var | Optional, comma-separated origins the Worker answered on before `PUBLIC_ORIGIN`: pages opened there (`/`, `/inbox…`, the OAuth consent and connect pages) get a 301 to `PUBLIC_ORIGIN`; Slack events, Graph notifications, `/mcp` and the API still answer; the cron deletes Graph subscriptions that still point there |
| `WORKER_DOMAINS` | deploy | Optional, comma-separated custom domains of the deployed Worker (`cf deploy` adds the DNS record and certificate in the domain's zone, which must be in the account); `workers.dev` stays on |
| `STAFF_DOMAINS` | var | Comma-separated mail domains whose people count as staff (so do the Teams host tenant's own `owner_…` admin accounts, whatever their domain: `isHostAdmin` in `src/lookup.js`) |
| `ACCESS_TEAM_DOMAIN` | var | `https://<team>.cloudflareaccess.com` |
| `LEASE_LIMIT` | rate limiter | Optional. Set deploy variable `LEASE_RATE_NAMESPACE` to a dedicated rate-limiter namespace to enable native session enrollment and limit public upgrades (12 per minute per object at the edge). No operator secret in the Worker. Leave unset without compatible WASI and native slicc releases. |
| `PREVIEW_LIMIT` | rate limiter | Optional. Set deploy variable `PREVIEW_RATE_NAMESPACE` to a rate-limiter namespace of its own (a number no other limiter of the account uses) to limit the public previews under `/preview/` to 60 requests a minute per address and data center. Without it they answer without a limit. |
| `DEVICE_LIMIT` | rate limiter | Optional. Set the deploy variable `DEVICE_RATE_NAMESPACE` (a repository variable, for CI's deploy) to a rate-limiter namespace of its own, a whole number no other limiter of the account uses, to let MCP clients without a browser sign in with a code ("MCP server", below). It limits the codes one person types and the sign-ins one address (of IPv6, one /64) starts to 10 a minute each, per Cloudflare location. Without it that sign-in is off and not in the discovery document: codes could be guessed |
| `ACCESS_AUD` | var | Audience tag of the Access application in front of `/inbox` and `/api` |
| `AGENT_MODEL` | var | Optional: the Bedrock inference profile the thread agents start with and fall back to, e.g. `us.anthropic.claude-opus-5-5`. It is the model they run until the admin team sets others on the Models page (docs/ARCHITECTURE.md, "The models' lineup"), and says their geography. Agents are off without it. |
| `AGENT_CHANNELS` | var | Optional: comma-separated channel ids (Slack or Teams) where thread agents run until someone turns them off on the team's page (Teams, **Thread agents**, which also turns them on elsewhere) |
| `QUIET_EXEMPT` | var | Optional: comma-separated channel ids, or `<channel id>/<bot user id>` pairs, whose threads (all of them, or those the bot starts) the quiet experiment leaves out: their agents take every turn, however quiet the channel (`src/quiet.js`) |
| `AGENT_GATEWAY` | var | The AI Gateway (id) agents call Bedrock through |
| `AGENT_REGION` | var | Optional: Bedrock region, default `us-east-2` |
| `AI_GATEWAY_ACCOUNT` | var | Optional: the gateway's account id; the deploy fills in `CLOUDFLARE_ACCOUNT_ID` |
| `AGENT_ANTHROPIC_BETA` | var | Optional: the `anthropic-beta` features to ask for instead of pi's defaults, `none` for none |
| `AGENT_BASE_URL` | var | Optional, for development: an Anthropic Messages endpoint to use instead of the gateway |
| `WEB_SEARCH_PROVIDER` | var | Optional: the search provider of the agents' `web_search`: `webiq` (Microsoft Web IQ, the default where `WEBIQ_API_KEY` is set), or one of Cloudflare's Web Search API, through the `AI` binding: `ceramic` (the default otherwise, zero data retention), `linkup` or `exa`. See "Agent tools" |
| `WEBIQ_API_KEY` | secret | Optional: an API key of a Microsoft Web IQ profile (the Web IQ portal, **Key Management & API access**), for `web_search` on Web IQ, billed to the Azure subscription of its Web IQ resource. A repository secret: CI's deploy uploads it with the version |
| `XAI_API_KEY` | secret | Optional: an xAI API key, for Talk (`/talk`, Grok Voice). The Worker mints a client secret from it for each connection and never hands it to the page. A repository secret: CI's deploy uploads it with the version. Talk is off without it |
| `WEB_SEARCH_GATEWAY` | var | Optional: the AI Gateway (id, in the Worker's account) `web_search` goes through on Cloudflare's providers, default `AGENT_GATEWAY`. It pays with the account's AI Gateway credits, or a key of the provider stored on the gateway (alias `default`) |
| `TEAMS_APP_ID` | var | Optional: the opspile Teams app's id in the tenant's org catalog. With it, the opspile Teams bot (the Entra app, registered with the Bot Framework) posts the agents' replies in Teams threads (`post_message`); see "The opspile Teams bot" |
| `TEAMS_EDITS` | var | Optional: set (`1`) once the tenant's admins have consented to the delegated `ChannelMessage.ReadWrite` for the Entra app. Connecting Microsoft then asks for it too (tokens from before are upgraded on refresh, or connect again), so people can edit and delete their own Teams messages from the inbox (`POST /api/edit`, `POST /api/delete`); without it, Teams messages are edited and deleted in Teams |
| `TEAMS_BOT_SERVICE_URL` | var | Optional: the Bot Connector the Teams bot posts through, default `https://smba.trafficmanager.net/teams/` |
| `TEAMS_ADMIN` | service | Optional: the `MembershipRequests` entrypoint of the teams-admin-agent Worker (admin-bot) on the same account, for the agents' `request_membership` on Teams and the reply box's Request to join (`POST /api/join`, which needs admin-bot's `quiet`); the deploy binds it when `TEAMS_ADMIN_WORKER` names the Worker. See "Agent tools" |
| `TEAMS_ADMIN_BOT` | var | Optional: the name people mention admin-bot by, default `admin-bot`. A Teams message that starts with `@<name> add …` without mentioning the bot, which Teams never delivers to it, is filed through `TEAMS_ADMIN` (src/adminreplay.js) |
| `SLACK_AUTOMATION` | service | Optional: the `MembershipRequests` entrypoint of the slack-automation relay Worker (AEM Ops Automation), for `request_membership` on Slack with the two below; bound when `SLACK_AUTOMATION_WORKER` names the Worker |
| `SLACK_MCP` | service | Optional: the `SlackMcp` entrypoint of the same relay Worker, the global `slack_channels` MCP server (Slack channel management); bound with `SLACK_AUTOMATION` when `SLACK_AUTOMATION_WORKER` names the Worker. Without it the server is not set up |
| `PORTAL` | service | Optional: the `PortalPlatform` entrypoint of the [customer portal](#customer-portal)'s Worker, on the same account; the deploy binds it when `PORTAL_WORKER` names the Worker (`helix-opspile-portal`). With it the inbox posts, edits, reacts, uploads files and opens channels in the portal, and shows the files and pictures the portal keeps; without it, portal threads have no reply box |
| `MEMBERSHIP_SLACK_CHANNEL` | var | Optional: the Slack channel where membership requests are posted for the relay (its #general) |
| `MEMBERSHIP_SLACK_BOT` | var | Optional: the relay's bot user id, which those posts mention |
| `BROWSER_RUN_TOKEN` | secret | Account API token with *Browser Run Write* only, for the computers' browser (`playwright-cli` over CDP to Browser Run, `src/agent/browser.js`), and for drawing the link preview cards (its `/screenshot`, `src/card.js`; without it a Slack unfurl has no card, and `GET /card/…` answers 503). Required when `AGENT_MODEL` is set |
| `BROWSER_RUN_ACCOUNT` | var | Optional: the account of that token, for the computers' browser; the deploy fills in `CLOUDFLARE_ACCOUNT_ID`. Without either, the computers have no browser (`playwright-cli` is answered 503) |
| `FLUFFYJAWS_ISSUER` | var | Optional: FluffyJaws' Okta authorization server (its issuer, `https://<okta org>/oauth2/<server id>`), for the global `fluffyjaws` MCP server. Without it the server is not set up |
| `FLUFFYJAWS_CLIENT_ID` | var | Optional: opspile's Okta client there, a native (public) OIDC app with authorization code, PKCE and refresh tokens, whose sign-in redirect URI is `<PUBLIC_ORIGIN>/api/kb/mcp/oauth/callback`; it asks for `openid profile email offline_access`. With it, a member of the admin team **connects** FluffyJaws in the editor, and the agents act as them there |
| `FLUFFYJAWS_SERVICE_CLIENT_ID` | var | Optional: a FluffyJaws service app instead (an Okta service app registered with FluffyJaws, client credentials, scope `fluffyjaws`). With `FLUFFYJAWS_SERVICE_SECRET` it wins over the connected person: agents call FluffyJaws as `X-FluffyJaws-End-User: automation` |
| `FLUFFYJAWS_SERVICE_SECRET` | secret | That service app's client secret. Required when `FLUFFYJAWS_SERVICE_CLIENT_ID` is set |
| `BEDROCK_API_KEY` | secret | Amazon Bedrock API key (bearer token). Required when `AGENT_MODEL` is set |
| `AI_GATEWAY_TOKEN` | secret | Optional: a token for an authenticated gateway, sent as `cf-aig-authorization`; set `AI_GATEWAY_TOKEN_REQUIRED=1` at deploy so `cf` checks it exists |
| `DISCORD_GUILDS` | var | Optional, comma-separated: the Discord servers (guild ids) to read. With it (and `DISCORD_BOT_TOKEN`), the `DISCORD` object polls them; see "Discord" below |
| `DISCORD_BOT_TOKEN` | secret | The opspile Discord app's bot token. Required when `DISCORD_GUILDS` is set. Agents with `post_message` on post with it, which needs the Send Messages and Send Messages in Threads permissions, and react with it (`add_reaction`), which needs Add Reactions |
| `DISCORD_STAFF_ROLES` | var | Optional, comma-separated role ids: members with one of them count as staff (Discord shares no email, so the mail domain cannot say) |
| `DISCORD_HISTORY_DAYS` | var | Optional: how many days back the first poll reads, default 30 |
| `DISCORD_POLL_SECONDS` | var | Optional: how often the poller asks Discord for new messages, default 60 (at least 15) |
| `DISCORD_CLIENT_ID` | var | Optional: the Discord app's client id, so people can connect their Discord account (scope `identify`) and their posts and reactions there count as theirs |
| `DISCORD_CLIENT_SECRET` | secret | The Discord app's client secret. Required when `DISCORD_CLIENT_ID` is set |
| `CLICKHOUSE_URL` | var | Optional: the `https://` origin of the ClickHouse HTTP interface the klickhaus export writes to (`src/clickhouse.js`, "5. Stats (klickhaus)" in docs/ARCHITECTURE.md). The export is off unless all four `CLICKHOUSE_*` are set |
| `CLICKHOUSE_DATABASE` | var | The database of `opspile_messages_raw` |
| `CLICKHOUSE_USER` | var | The ClickHouse user the export writes as, which may only `INSERT` into `opspile_messages_raw` |
| `CLICKHOUSE_PASSWORD` | secret | That user's password, sent in `X-ClickHouse-Key`. Required when `CLICKHOUSE_URL` is set |
| `CLICKHOUSE_CLOUD_ORG` | var | Optional: the ClickHouse Cloud organization whose bill COGS counts (`src/cogs/clickhousecloud.js`; see "COGS"), with the two below. Off unless all three are set |
| `CLICKHOUSE_CLOUD_SERVICES` | var | Optional: opspile's services in that organization, comma-separated service ids, when it holds others' too: only their compute and their warehouses' storage and backups count. Empty: every service of the organization |
| `CLICKHOUSE_CLOUD_KEY_ID` | secret | The ID of a ClickHouse Cloud API key of that organization with `control-plane:organization:view` (the billing API). A repository secret: CI's deploy uploads it with the version |
| `CLICKHOUSE_CLOUD_KEY_SECRET` | secret | That key's secret, as above |
| `MEMORY_CLICKHOUSE_URL` | var | Optional: the `https://` origin of the HTTP interface of the ClickHouse service of the agents' memory, an experiment (`src/agent/memorydb.js`; "Memory experiment", below). Not the klickhaus export's: another service. Off unless all three `MEMORY_CLICKHOUSE_*` are set. The COGS dashboard's comparison of the experiments with their past reads it too: keep all three until an hour after the last window of an experiment with `past` closes (the dream experiment's, 2027-01-13 16:00 UTC) |
| `MEMORY_CLICKHOUSE_PASSWORD` | secret | The password of `opspile_writer`, which may only insert into the memory's tables, and make the users of new teams (`opspile_team_*`, SELECT of those tables only). A repository secret: CI's deploy uploads it with the version |
| `MEMORY_CLICKHOUSE_TEAM_KEY` | secret | The key each team's ClickHouse user's password is derived from (`opspile_team_<team>`, which reads only its team's rows). A repository secret, as above |
| `MCP_ORIGINS` | var | Optional, comma-separated: browser origins besides `PUBLIC_ORIGIN` that may call `/mcp` (requests with any other `Origin` get 403) |
| `KLICKHAUS_URL` | var | Optional: klickhaus' origin (or a path under it). With `KLICKHAUS_TEAMS`, the header has **Stats**, its `opspile.html` (the statistics of all threads) in a new tab, on the customer and team on screen |
| `D1_READ_REPLICAS` | var | Optional: `1` once the database's read replication is on ("Develop and deploy"). Room events made outside an `/api` request then ask the primary for its bookmark (one `SELECT 1`), so the reloads they set off see what changed; without it they carry none |
| `KLICKHAUS_TEAMS` | var | Optional, comma-separated ops team slugs whose members have klickhaus users: only they see Stats (admins too only as members of one), and `/api/me` gives them `stats: { url }` |
| `LOADER` | Worker Loader | Dynamic Workers: the processes of the agents' computers (the `computer` tool, on the SLICC kernel), and extraction rules that are scripts (without network access; without `LOADER` they do not run) |
| `GRAPHVIZ` | Service binding | The renderer Worker (`helix-opspile-graphviz`, its `Graphviz` entrypoint; [graphviz/cloudflare.config.ts](graphviz/cloudflare.config.ts)): Graphviz on the server, which lays out every write of a diagram (`.dot`) to a knowledge base and draws them for the editor (`POST /api/diagram`). Bound where the Worker is deployed (`--mode prod`, `--mode stage`), after the renderer: `npm run deploy:graphviz:prod` first. Without it, diagrams are checked by src/dot.js alone and drawn in the page |
| `ROOMS` | Durable Object | `TeamRoom`, one per ops team: live read state |
| `AGENTS` | Durable Object | `ThreadAgent`, one per inbox entry with an agent (and per team and customer for seeded knowledge) |
| `DISCORD` | Durable Object | `DiscordPoller`, one (`poller`): polls Discord on its alarm, and remembers each thread's parent channel, each inline reply's conversation, the last message stored per channel and thread, and what it saw of the last day's messages |
| `RAW` | R2 bucket | Pile 1: `helix-opspile-raw` (`-stage` for stage) |
| `CHANNELS` | R2 bucket | Pile 2: `helix-opspile-channels` (`-stage`) |
| `IMAGES` | R2 bucket | The images of the agents' computers on the SLICC kernel (docs/ARCHITECTURE.md, "The computer's shell"): `helix-opspile-images` (`-stage`). `cf deploy` makes it, and `npm run computer:images -- --mode prod` fills it, which the deploy job does. Never give it a lifecycle rule |
| `FILES` | R2 bucket | Copies of the files attached to messages, for agents' computers, and the pictures of drafts (`drafts/<id>`, a screenshot an agent attached: `src/draftfiles.js`): `helix-opspile-files` (`-stage`). Delete them after 30 days with a lifecycle rule, set once by hand after the first deploy: `npx wrangler r2 bucket lifecycle add helix-opspile-files expire-30d --expire-days 30` |
| `DB` | D1 | `helix-opspile` (`-stage`): teams, people, identities, channels, rules, orgs, partner domains, threads, messages, watermarks, mentions, backfills, history imports, labels, facts, drafts, agent repos and their mirrors, portal requests |
| `SIGNALS` | D1 | `helix-opspile-signals` (`-stage`): the teams' and customers' signal sources and what they said (`src/signals.js`, schema in `signals/migrations`), apart from `DB` since feeds polled every few minutes, hourly counts over weeks and the agents' own SQL would compete with the inbox's reads. `cf deploy` creates it; CI applies its migrations after the deploy (`cf d1 migrations apply <id> --dir signals/migrations`). Without it there are no signals, and Hunch Engineering looks at customers' threads only |
| `AI` | Workers AI | Clef (thread labels, re-threading, the agents' prompt-injection check) and Clairic (facts), `bge-base-en-v1.5` embeddings |
| `VECTORS` | Vectorize | `helix-opspile-roots` (`-stage`): one vector per root message. Create it by hand: 768 dimensions, cosine, metadata indexes `channel` (string) and `at` (number) |
| `CONTENT` | Vectorize | `helix-opspile-content` (`-stage`): one vector per message a person posted in a channel thread (`type: message`, with `person`, `staff`, `author`, `message`) and one per such thread, from all of its messages (`type: thread`), and one per concept of a knowledge base (`type: kb`, with its `team` or `org` slug, `repo`, `path`). Create it by hand, with its metadata indexes before the first vector: 768 dimensions, cosine; `type`, `channel`, `thread`, `org`, `team` (string), `person`, `at` (number), `staff` (boolean) |
| `SEARCH` | AI Search | `helix-opspile-messages` (`-stage`): full-text search, one item per message of a channel thread, people's and bots' (`src/fulltext.js`), queried with BM25 (`retrieval_type: keyword`, every word, the recent boosted by `at`). Create it by hand before the first deploy that has it (the binding needs it), with its metadata schema: `npx wrangler ai-search create helix-opspile-messages --type builtin --hybrid-search --custom-metadata team:text --custom-metadata channel:text --custom-metadata message:text --custom-metadata at:datetime`. Then `node scripts/replay.mjs --index` fills it (the cron does too, fifty threads a run). |
| `ARTIFACTS` | Artifacts | Pile 3: namespace `helix-opspile` (`-stage`), one repo per org (`kb-org-<slug>`) and per team (`kb-team-<slug>`), created when a channel is discovered and by the cron for every team; and read-only mirrors of GitHub repositories for the agents (`gh-<owner>-<name>-<time>`) |
| `NORMALIZE` | queue | Keys of new pile-1 objects for #6: `helix-opspile-normalize` (`-stage`) |
| `TOPICS` | queue | The topic map's jobs (`src/topicrebuild.js`): a Rebuild's build and reconcile, and each map's split, `helix-opspile-topics` (`-stage`), consumed one message a batch, one batch at a time, so that a build has its invocation to itself. Created by `cf deploy`; nothing to set |
| `USAGE` | Analytics Engine | `helix-opspile-usage` (`-stage`): what the Worker uses, counted where it happens, per customer, team, service and metric (`src/cogs/meter.js`). Created by its first write. Without it nothing is counted |
| `ANALYTICS` | Analytics SQL | Cloudflare's analytics of the account, and `USAGE`, read by the COGS rollup (`src/cogs/rollup.js`) without an API token |
| `COGS_RESOURCES` | var | Written by `cloudflare.config.ts`, not set by hand: the names of the Worker, its `USAGE` dataset, buckets, Vectorize indexes and Artifacts namespace, which the rollup asks Cloudflare's analytics about |

`cf deploy` creates the buckets and queues when they are missing. The D1 schema is in
`migrations/`; apply it with `cf d1 migrations apply <database id>` **before** the first
deploy, and load teams, people and rules (data, never committed) with `cf d1 query`.

### Inbox and Access

`/inbox`, `/api` and `/spectrum` (with every page under `/inbox`) are one
Cloudflare Access application. People sign in with **Slack** (Slack's OpenID Connect, through the opspile
Slack app), **Microsoft** (Entra ID, the opspile app registration, our tenant only), a
**one-time code** by email, or a **passkey**. Whichever they use, the application's allow policy decides, by
email: it lists the staff members of the ops teams, and the Worker keeps it so (see
`ACCESS_APP_ID` above) after every membership change in the admin pages and on the cron. The
Worker trusts only a verified `Cf-Access-Jwt-Assertion` whose email is a person in D1 on an ops
team. Their inbox lists the threads of their own teams; any thread opens for them, by its link
too, whichever team it is filed under (`maySee` in `src/shares.js`), and they work (reply, react,
resolve, draft) those of their teams, of their personal view, of the Slack channels the platform
lists them in, and of the standard channels of the Teams teams it does (`mayWork`).

**Passkeys** are Access's own login method (the account's *Passkeys* identity provider, allowed
in the application's login methods; the login page does not open the browser's passkey prompt by
itself). Anyone the policy lets in may add one: on the Access login page, *Sign in with a
passkey*, then *Don't have a passkey? Set one up*, and sign in once with Slack, Microsoft or a
code, which ties the passkey to that email. After that the passkey alone signs them in, to
the same email, so the policy and the Worker see no difference. *Manage passkeys* on the same
page renames or deletes one; an admin removes a lost one under Zero Trust, *Users*. A passkey
lets nobody in by itself: someone the policy drops (off every team) is out, passkey or not.

**No-team mode.** With `SIGNIN_DOMAINS`, anyone with an email at one of those domains may sign
in too, team or not (the policy gets those domains, see `SIGNIN_DOMAINS` above). Someone on no
team becomes a person in D1 when they first sign in, if they are not one yet (staff if the
domain is a staff domain), and has only the personal view: the channels they posted or were
mentioned in, and what they follow (products, topics, customers; the inbox suggests some, see
`GET /api/follows/suggest`). The MCP server's `list_threads` and `search_threads` are of that view
for them. Without `SIGNIN_DOMAINS`, only team members get in.

**The personal view** is everyone's, on a team or not: the conversations in the channels one
posted or was mentioned in, whichever team they are filed under. Anyone reads, replies, reacts,
resolves, drafts and seeds agents in those threads, as well as in their teams' inboxes. The inbox
listens to the rooms of the teams those channels are filed under (`/api/me`'s `rooms`); in a
room of a team one is not on, the socket is *scoped* (`src/room.js`): it hears only about the
threads of the channels of one's personal view (`recipients` in `src/shares.js`).
At the end of that view's unread list, once every page is loaded and no customer or platform
filter is narrowing it, the page names the teams that still have unread threads the view does
not already show. Fewer members come first, and the admin team last. A team's name opens its
inbox with unread still on, and without the type filter, so an alert in the count is on screen.

**Teams' link previews.** Microsoft's link preview service (user agent `SkypeUriPreview`) calls
from Teams' addresses, `52.112.0.0/14` and `52.122.0.0/15` (Microsoft 365's endpoints for Teams),
with no sign-in. The application has a **Bypass** policy for exactly those ranges ("Teams link
previews"), so the service reaches the Worker, which checks the address again (`TEAMS_PREVIEW_RANGES`
in `src/card.js`) and, for a request without an Access sign-in, answers a page of the inbox with
Open Graph tags only: a thread's brief card (the customer, the platform, the team, what it waits
on, its kind and urgency, how many messages, when; no title, name or text), the inbox's name for
any other page. The service says neither who shares the link nor where, so Teams gets no more.
`/api` stays the Worker's to refuse, as for every request without a verified sign-in. Slack's link
expander has no published addresses (it calls from AWS's, changing); Slack's previews come from
the opspile app's unfurls instead ("Link previews" in docs/ARCHITECTURE.md).

**Unfurlers' link previews.** bb and DoubbleVision ask for a link's preview from their servers, from
changing addresses, with a user agent that contains `(DoubbleVision Unfurler
+https://github.com/trieloff/bb)`. An Access policy cannot look at a user agent, so a **Single
Redirect** of the inbox's zone (*Rules*, *Redirect Rules*), which runs before Access, sends their
requests to `/preview/inbox/…`, outside the application (which covers `/inbox`, `/api` and
`/spectrum`, and must not cover `/preview`). It is a redirect because a URL Rewrite rule does not
work: it matches, but Access decides on the address from before the rewrite, so the unfurler still
gets the sign-in. When incoming requests match:

```
(http.host eq "<inbox host>"
  and http.request.method in {"GET" "HEAD"}
  and starts_with(http.request.uri.path, "/inbox/")
  and http.user_agent contains "(DoubbleVision Unfurler +https://github.com/trieloff/bb)"
  and not ip.src in {52.112.0.0/14 52.122.0.0/15})
```

Then redirect, *Dynamic*, to `concat("https://<inbox host>/preview", http.request.uri.path)`, with
status 302 and *Preserve query string*. The unfurler follows it with the same user agent. The last
condition leaves Teams' addresses their brief card, whatever user agent they send.

Anybody can send this user agent, so what is there is public: a thread's reduced card (the
customer's name and icon, the platform, how many messages, when the last one was), for a request
only which kind it is, as its address says (whether it exists or not: nothing is looked up), or the
inbox's name for a thread that is not there and any other page, alike. The Worker answers 404
without the user agent, which is less noise and no protection. So that a client that links its card
to the page's address does not send people to that 404, the page's `og:url` is the inbox's own
address of what was asked for (`/inbox/…`, on `PUBLIC_ORIGIN`), whether or not it is there. Deploy
the Worker first, then create the rule, and check it with a thread's address:

```sh
HOST=https://<inbox host>
UA='curl (DoubbleVision Unfurler +https://github.com/trieloff/bb)'
THREAD='/inbox/@me/teams/-/<the rest of the thread key>'
# Let through: 302 to $HOST/preview/inbox/…, then 200, and the reduced card's og:title,
# og:description and og:image, with the thread's own address (without /preview) as og:url.
curl -siL -A "$UA" "$HOST$THREAD"
# The same without the rule, the path given directly; without the user agent 404.
curl -si -A "$UA" "$HOST/preview$THREAD"
curl -sI "$HOST/preview$THREAD"
# Still the sign-in: 302 to <team>.cloudflareaccess.com, as this unfurler for the API, the design
# system's files, /inbox without a slash and a POST, and for a browser, no user agent and a similar
# one.
curl -sI -A "$UA" "$HOST/api/me"
curl -sI -A "$UA" "$HOST/spectrum/"
curl -sI -A "$UA" "$HOST/inbox"
curl -si -A "$UA" -X POST "$HOST$THREAD"
curl -sI -A 'Mozilla/5.0' "$HOST$THREAD"
curl -sI -A '' "$HOST$THREAD"
curl -sI -A 'DoubbleVision Unfurler' "$HOST$THREAD"
# No way around it: the sign-in, then 400. Never 200, and never a redirect to /preview.
curl -si --path-as-is -A "$UA" "$HOST/inbox/../api/me"
curl -si --path-as-is -A "$UA" "$HOST/inbox/../../api/me"
```

Access returns to the requested path after a Slack or Microsoft login, but without its query
string; pages that need parameters across a sign-in carry them in the path (see the OAuth
consent page below). So do the inbox's threads, and the teams, customers and files of Teams and
Customers (see "Addresses"): a link to one opens it after a sign-in too. Both identity providers redirect to
`https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`, which must be listed in the
Slack app's redirect URLs and the Entra app's web redirect URIs.

### Addresses

What a page shows is in its path, from the largest to the smallest; what narrows it down, and what
the Worker is asked for, is in the query; what is open on the page and nothing else needs is in
the fragment. [src/address.js](src/address.js) writes and reads them: the Workers route and
redirect with it and write their links with it (a request's thread, a vendor's cases, the
klickhaus export), and every page has it as the global `Address` (`address.js`, before the header,
src/ui-address.js bundled).

| Address | What it shows |
|---|---|
| `/inbox/@me` | Your view, Personal. `/inbox` opens it too. |
| `/inbox/@<team>` | A team's inbox. A view is the only thing under `/inbox` that starts with `@` (no slug does), and no team may be called `me` (`RESERVED_TEAMS`; `POST /api/admin/teams` refuses it). |
| `…/<platform>/<customer>/<thread>` | A thread open in either: the first part of its key (`slack`, `teams`, `discord`, `portal`, `request`), its customer's slug (`-` until the page knows it, and writes it in), and the rest of its key: `/inbox/@edge/slack/acme/E1:C1:1712345678.123456`. A view's address cut short of its thread (`/inbox/@me/slack/acme`) filters on that platform and customer. |
| `?f.<card>=<value>\|<value>&not.<card>=<value>` | The inbox's filters by card, `mentions=1` and `unread=1`; `filters=none` for none, and an address without any (a thread's link, a notification's) brings back the view's own, as they were left in the tab. The search (`q`, and `in` for a name picked), and whom an admin views the inbox as (`as`). |
| `#at=<message>&m=<message>` | Where the open thread is read, kept as you read it: the message at the top of the view (`at`, none at the thread's end, where a thread opens anyway) and the message in focus (`m`: a link's, the one ↑ and ↓ moved to, while it is in view). An address copied from the browser opens the thread there for whoever it is sent to, the message in focus marked; **Copy Opspile URL** on a message is `#m=` alone. A message is named by its own id: a re-threaded group's members are of one channel. |
| `#compose`, `#tour`, `#notify=help`, `#connected-agents` | The new conversation being written, the tour, the notification troubleshooter, your connected agents (these three once, as the page opens). |
| `/inbox/admin` | Teams and Customers, as it was: `/inbox/admin/teams`, `/inbox/admin/customers`. |
| `/inbox/admin/teams/<team>`, `/inbox/admin/customers/<org>` | Teams and Customers, at a team's or a customer's overview; `/manage`, `/agents`, `/mcp`, `/extraction`, `/history`, a team's `/vendors`, and `/kb/<file>` a section of its page (`#channel=<id>`: the thread agents at a channel). |
| `/inbox/admin/teams/_review[/<queue>]`, `/inbox/admin/customers/_review[/<queue>]` | Their Review and its queues (`unassigned`, `suggested`; Customers' `unassigned`, `duplicates`, `partners`, `domains`), and an entry of one: `/_review/suggested/<prefix>`, `/_review/duplicates/<org>/<org>`, `/_review/partners/<customer>/<partner>`. |
| `/inbox/topics/<node>` | Topics at a node (`tag:…`, `topic:…`, `product:tech:…`, `person:…`); `?team=&tl=&tq=&hide=&only=` narrow the map, `#open=<group>` (repeated) the groups opened on it. |
| `/inbox/cogs?range=…` | COGS, by its query (see "COGS"). |
| `/inbox/portal`, `/inbox/portal/<view>` | Portal, the admin team's: its overview, and `waiting`, `activity` or `lobbies` ([docs/PORTAL-INTEGRATION.md](docs/PORTAL-INTEGRATION.md#the-portal-page)). |
| `/inbox/portal/apps/<host>`, `/inbox/portal/orgs/<channel>` | Portal at an app (a host of the integration) or an organization's channel (its reserved ID). |
| `/channel/<channel>/<thread>#<message>` | The [customer portal](#customer-portal), its own Worker: a channel, a thread of it, and a message. |

A change of what is shown is a new entry in the browser's history (`pushState`): a thread, a view, a
filter, a team, a customer, a section, a file or a node picked, the new conversation, a channel or
a thread of the portal; Back and Forward go back to each, a thread where it was read. Settling the
address of what is on screen is not (`replaceState`): the customer of a thread the page learns,
where the thread is read as you scroll (once the scrolling stops), a search as it is typed, the
section a page opens at, what the fragment asked for once (`#tour`). The header's pages open as
they were left in the tab, fragment and all (ui/header.js).

The addresses from before had all of a page in the query: `/inbox?team=…&filters=1&f.type=…&t=…&m=…`,
`/inbox/admin?tab=orgs&org=…&view=…&path=…` (`/inbox/admin` alone is Teams still), `/inbox/kb?repo=…`, `/inbox/topics?sel=…&open=…`, `/inbox/portal?view=…&id=…`,
and the portal's `/?c=…&t=…`, which its messages' permalinks in the inbox have. The Workers
redirect them (301, not cached) to where they go now (`legacy`, `legacyPortal`), and the pages read
them as such where one is followed in them: a link pasted in the inbox, a notification shown before
the change, a thread an agent watches by its link. Real user monitoring reports a page's own
address with what its path names as a placeholder (`route`: `/inbox/@:team/slack/:customer/:thread`),
and never its query or fragment (see "Real user monitoring").

### Spectrum 2

The pages are in Adobe's [Spectrum 2](https://s2.spectrum.adobe.com) design. Each `ui/<page>.html`
(`<html class="spectrum">`) has no styles of its own; it links Spectrum 2's typeface, Adobe
Clean Spectrum VF (`ui/spectrum-fonts.css`, from Adobe Fonts); `spectrum-tokens.css`, which
`src/page.js` builds from the Spectrum 2 design tokens the page's stylesheets use
(`@spectrum-css/tokens`, light and dark, with the large scale on touch screens);
`ui/spectrum.css` (what every page shares: the base, the header, the colors the pages name, the
controls); and `ui/spectrum-<page>.css` (the page's own: its layout, then its look). Those
stylesheets set colors, sizes, spaces, radii and durations with tokens only
(`test/ui-spectrum.test.js`): spaces from the spacing scale (a value between two steps as their
sum, an odd pixel with the hairline border width), the layout's larger sizes on its 8px grid
plus the rest (`calc(var(--spectrum-spacing-100) * n + …)`), text on the type ramp, radii,
borders and durations on theirs. A zero length keeps its unit (`0px`): calc() cannot add a
unitless 0 to a length. Icons a stylesheet draws (a chevron, a checkmark, a cross) are
Spectrum 2's workflow icons as masks, in the color of the text: an empty
`<span class="s2-chevron" aria-hidden="true">` (`right` for a closed disclosure), `s2-check`,
`s2-cross`, not a `▾`, `✓` or `✕` in the text. A checkbox is Spectrum 2's, drawn by
`ui/spectrum.css`. Popovers and dialogs arrive as Spectrum 2's do (a popover over 190ms from
4px away, a dialog over 250ms from 20px, both gone in 130ms), and nothing moves for someone
who asked the browser for less motion. A page takes a closed dialog out with
`Dialog.remove(dlg)` (`ui/app.js`), which waits for it to have left; whoever waits for its
answer does not.

Every page is framed as Spectrum 2's [app frame](https://spectrum.adobe.com/foundations/app-frame)
is: the header and what navigates (the inbox's filters, a list of teams or knowledge bases)
sit on the frame's layer (`--frame`, background layer 1), and what is picked there is the
content area, one container on the base (`--content`), extra-large rounded, with the
emphasized drop shadow and no border. Inside it, parts that belong together are divided by a
hairline (the thread list and the open thread), sections by space and their titles; COGS and
Topics, which are dashboards, put their cards straight on the frame. Nothing else has a
shadow unless it floats (a menu, a popover, the filters slid out over the list), nothing has
a dashed edge but a drop zone and the agent's thought bubble, and a page has one
high-attention action at most: what deletes or declines is a secondary (outline) button,
red only where a dialog confirms it. Labels are in sentence case, also where they are stored
values (`vendor` shows as "Vendor"). No field has a placeholder: it has a label above it
(`<label class="fld">`, or a form's own), help text under it for a format or an example, and
a field that filters or finds has the magnifier (`<label class="s2-search">`) and an
`aria-label`. What a filter's value or a thread's kind and urgency is, the inbox shows with
Spectrum 2's workflow icons (`wf('alert-diamond')` in `ui/inbox.js`, a mask in
`ui/spectrum-inbox.css`); emoji are for what people put on messages. Deleting a team is
asked about first, in an alert dialog. The browser's chrome (`theme-color`) is the frame's
layer.
Your menu (`ui/menu.js`) is the same on every page of the inbox Worker. Its **Appearance** picks
the color scheme per browser (localStorage `opspile.scheme`):
the system's, as the browser prefers it (the default), light or dark. `ui/header.js` sets it as
`data-scheme` on `<html>`, which the tokens and the browser's chrome follow.

Code blocks in messages are highlighted with [`@pierre/highlights`](https://diffs.com/highlights),
the highlighter of slicc's chat (`src/ui-highlight.js`). A fence that names no language, as all of
Slack's, gets one by what it looks like (JSON, XML or HTML, a diff, Apache rewrites, HTTP, logs, SQL,
Java, JavaScript, Python, CSS, shell commands, YAML), and stays plain text when nothing is sure; so
does a block over 100,000 characters, and a line of 1,000 or more is one run. The highlighter writes
classes (`hl-keyword`, `hl-string`, …), not colors, and `ui/spectrum-inbox.css` colors them with
Spectrum 2's 1200 shades, which keep 4.5:1 on a code block in either color scheme
(`test/ui-highlight.test.js`); on your own bubble the code stays white. It is not in the page: the
inbox imports `/inbox/highlight.js` with the first code block it shows, which is plain text until
then.

A customer's stack is drawn as an FMC block diagram (`src/fmc.js`, after the
[FMC visualization guidelines](https://www.fmc-modeling.org/visualization_guidelines)): Graphviz
places the parts, and the renderer draws them as SVG with classes (`fmc-…`) that
`ui/spectrum-inbox.css` gives Spectrum 2 colors, so it follows the color scheme too. The inbox
imports it, `/inbox/fmc.js`, the first time it shows a stack. `npm run ui:dev` has a gallery of it
at `/__dev/fmc`: the guidelines' figures next to the same structures as DOT drawn by it, Helix 6's
architecture next to its OmniGraffle original, and the fake data's stacks
(`scripts/fmc-gallery.mjs`).

Until it was every page's look it was a preview under `/spectrum`; those addresses redirect to the
same pages under `/inbox`. `/spectrum` is still a path of the Access application (see "Inbox
and Access"), so they are behind it like the rest.

### MCP server

`/mcp` lets an agent outside the browser (Claude, an IDE, a CLI) work the inbox as the person
signed in, with twenty-five tools: `whoami`, `list_threads` (the latest of each inbox; with
`since` and `until`, back through it, a page at a time), `search_threads` (what `/api/search`
finds, in all of the person's teams, the knowledge bases' entries as `knowledge`; with `customer`,
that customer's threads and its partners' threads about it),
`get_knowledge` (one of those entries, as markdown), `get_thread`, `get_message`,
`related_threads` (the links the inbox kept, the hunches, and for Adobe's people the threads of any
customer alike by meaning), Hunch Engineering's `list_hunches`, `get_hunch`, `update_hunch`,
`query_signals` (SQL over the teams' and customers' signals) and `list_signal_sources` (Adobe's
people only),
`post_draft`, `post_as_user`,
`post_as_bot`, `react_to_message`, `delete_message`, `resolve_thread`, `seed_agent`, and the extraction rules and
tech stack of a team (`list_extraction_rules`, `test_extraction_rule`, `save_extraction_rule`,
`delete_extraction_rule`, `save_tech`, `delete_tech`; the changes for the admin team and the
team's managers), so an agent can be asked to update the rules; and `set_tech_icon`, a product's
icon beside its file of a team's catalog (a domain's favicon, an https image URL or a picture in
base64, or `remove`), for those who may write that team's knowledge base, as them
(src/techiconfile.js; docs/ARCHITECTURE.md, "A product's icon"). A thread
is answered three ways, as in the inbox: `post_draft` saves its shared draft (`PUT /api/draft`;
`base` names the version it replaces), which the team sees and sends, with the `sources` it
rests on, which only the team sees; `post_as_user` posts as
the person (`POST /api/post`); `post_as_bot` posts as the opspile app (`POST /api/post/app`),
where the channel lets the app post. Both post tools take the shared draft's version as
`draft`, which uses it up; `get_thread` shows the draft and `can_post_as_bot`. Their answer names
the `message` they posted, which `delete_message` takes back (`POST /api/delete`), also before the
platform has delivered it, as it went: as the person, or as the app.
`get_thread` returns its messages whole; past 40,000 characters together, the longest are cut
to the same length and marked `truncated`, and `get_message` returns one of them whole.
The tools that take a `thread` take its inbox link too, and its key without the platform (the
link's last segment) where one platform's thread of that key is the person's to read; those
that take a `message`, the link of the message (`#m=`). An id without its platform that is no
thread they may read is answered alike, there or not.

The admin team gets more tools, which nobody else sees in `tools/list` (for them it is
`cacheScope: private`) or can call (an unknown tool):

| Tool | What |
| --- | --- |
| `get_thread_trace` | Any thread like `get_thread`, with its agent's work in the same timeline, oldest first: what it was told, what it thought and said, every tool call with its arguments and result, and every MCP server call a code mode script made (`mcp_call`: arguments and status, not results; the agent keeps its latest 200); its prompt and tool changes; its model, tools, MCP servers, latest turn and token use. From the agent's transcript since its last reset; `limit`, `before` (paging) and `max_chars`. A channel without agents has no trace (its agent is not started to look). |
| `list_tech_conflicts` | The conflicts between the teams' technologies, as the admin team's inbox has them, a thread each: an id two teams define otherwise (`diverging`), or a name or alias two ids share (`name`); each with its `key`, the definitions, and `kept` when an admin kept it as it is. |
| `resolve_tech_conflict` | Settles one, by `key`, as you: `keep` (a `note`), `use` (a team's definition everywhere), `delete` (one definition), `unalias` (a shared name off one technology) or `merge` (`from` into `into`: every file of `from` goes and `into` lists it in `moved_from`, which rewrites what D1 keeps under it for good). Writes the teams' catalog files, or the D1 rows. |

It speaks MCP `2026-07-28`
over Streamable HTTP: stateless, `server/discover`, version and capabilities in each
request's `_meta`, header checks (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`), caching
hints, and plain JSON responses (no SSE, no `subscriptions/listen`). Clients of the 2025
revisions get `initialize` and the same tools, without a session. `post_as_user` and
`post_as_bot` post at once: the server never asks (no elicitation, which a client can claim and
then decline on its own), so the client's tool approval is the check. `get_thread` does not
mark anything read.

Sign-in is OAuth 2.1, served by the Worker itself (`src/oauth.js`): discovery
(`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`), open
dynamic client registration (`/oauth/register`, any https redirect URI or localhost), and
`/oauth/token` (PKCE S256, refresh tokens rotated). There is no list of allowed clients:
`/oauth/authorize` (public) signs the request into the path of the consent page `/api/oauth/consent/…`, behind Access like the rest of `/api` (Access keeps the path through a Slack or Microsoft login but drops the query); it shows who
asks and, in large type, the host the grant goes to, and the person decides. The page is in
Spectrum 2's look as the others are (see "Spectrum 2"): `src/pages.js` builds its head once,
`CONSENT_HEAD`, with `ui/spectrum-fonts.css`, the tokens, `ui/spectrum.css` and
`ui/spectrum-consent.css` inlined; it runs no script, and its CSP loads only those typefaces
(`font-src https://use.typekit.net`). It follows the browser's color scheme, not the one picked
in your menu, which takes a script. `npm run ui:dev` shows it at `/__dev/consent`. Codes and
tokens are stored hashed in D1 (`oauth_*`, migration 0015); an access token lives an hour.
`/oauth/revoke` with a refresh token ends the whole connection, with an access token that token
only. `/mcp` itself is **not** behind Access; it takes these tokens (or an Access assertion, for
`cloudflared access curl`). Connect a client to `<origin>/mcp`.

**From a machine without a browser** (a VM, a container), a client signs in with the device flow
(RFC 8628), where the inbox has it on (`DEVICE_LIMIT`). It asks `/oauth/device_authorization` for a
code and shows it. On any other computer, the person opens `<origin>/oauth/device`, signs in, types
the code, sees when, from about where and by what name it was started, and approves or denies; the
client meanwhile polls `/oauth/token`. The code lasts ten minutes, and is approved or denied once,
by one person, and redeemed once, by the client that started it. A client with nothing but this flow
registers without `redirect_uris`, with the device flow in its `grant_types`, and can then never use
the authorization code flow; a client registered with redirect URIs may use both.

Only approve a code of a machine you control, which you started just now: whoever started it reads
the inbox and replies as you. A stranger's code is the known attack on this flow, and there is no
host to show, as the consent page does. So, by decision, there is **no
`verification_uri_complete`**: a link that brings its code would take one click of whoever it is sent
to, and the page takes none from its address either; the person types it. The page says what an
approval gives away, and calls the client's name its own claim. A person gets 10 tries a minute at a
code, the right one after them refused too; D1 has only hashes of both codes. While an admin views
the inbox as someone else, what they approve is theirs, never that person's. `npm run ui:dev` shows
the page at `/__dev/device` (`?case=`).

**Your connected agents**, in your menu under **Agents outside the inbox** (or
`/inbox/@me#connected-agents`, which the page after an approval links to), lists every client you
approved, here or on the consent page: what it calls itself (its own claim), the host its key went
to or about where its machine was started, since when, and whether it was active in the last hour.
**Disconnect** ends its access at once, its access token too: its next request gets `401`, as one
without a token does. These are the programs that act as you *in* the inbox; what the inbox's own
agents may use *for* you is **Your tools for agents** ("Personal MCP servers", below). Clients
connected before the list was made are in it, without how, and "or earlier". See ARCHITECTURE,
"Connected agents". `npm run ui:dev` shows it at `/__dev/connected-agents` (`?case=`).

Many MCP clients cannot do the device flow themselves. Get the token as below, and give it to them as
the header `Authorization: Bearer <access token>`. The access token lasts **an hour**. The refresh
token lasts **30 days** and is replaced at every use: keep the new one each time, the old one is used
up. With `curl` and `jq`:

```sh
origin=https://inbox.example.com             # your inbox
grant=urn:ietf:params:oauth:grant-type:device_code
umask 077                                    # the files are yours alone

# Register, once.
client=$(curl -s "$origin/oauth/register" -H 'content-type: application/json' \
  -d "{\"client_name\":\"Agent on $(hostname)\",\"grant_types\":[\"$grant\"]}" | jq -r .client_id)

# Start, and show the code to type.
start=$(curl -s "$origin/oauth/device_authorization" -d "client_id=$client")
echo "$start" | jq -r '"Open \(.verification_uri) and type \(.user_code)"'

# Poll, until it is approved.
every=$(echo "$start" | jq -r .interval)
while sleep "$every"; do
  curl -s "$origin/oauth/token" -d "grant_type=$grant" -d "client_id=$client" \
    -d "device_code=$(echo "$start" | jq -r .device_code)" > tokens.json || continue
  case $(jq -r .error tokens.json) in
    authorization_pending) ;;
    slow_down) every=$((every + 5)) ;;
    null) echo 'Signed in.'; break ;;
    *) jq -r .error_description tokens.json; break ;;
  esac
done

# Call /mcp.
curl -s "$origin/mcp" -H "authorization: Bearer $(jq -r .access_token tokens.json)" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"whoami","arguments":{}}}'

# Refresh, at any time within the 30 days.
curl -sf "$origin/oauth/token" -d grant_type=refresh_token -d "client_id=$client" \
  -d "refresh_token=$(jq -r .refresh_token tokens.json)" > new.json && mv new.json tokens.json
```

### Thread agents

An agent per thread in the channels where agents are on follows the thread, keeps its
shared draft current (a person sends it), and fills the customer's and the team's knowledge
bases (OKF; see ARCHITECTURE, "Thread agents"). To turn them on:

1. Create an AI Gateway in the Worker's account (`AGENT_GATEWAY` is its id). Leave it
   unauthenticated, or create a token and set the secret `AI_GATEWAY_TOKEN`.
2. Create an [Amazon Bedrock API key](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html)
   that may invoke the model's inference profile in `AGENT_REGION`, and set it as the Worker
   secret `BEDROCK_API_KEY` (`npx wrangler secret put BEDROCK_API_KEY --name helix-opspile-prod`).
3. Export `AGENT_MODEL`, `AGENT_GATEWAY` and, optionally, `AGENT_CHANNELS` (and for CI, add
   them as repository secrets), apply the migrations and deploy.
4. Turn agents on or off per channel on the team's page in Teams (**Thread agents**): the
   admin team for every channel, team managers for their teams' channels.

**Choosing the models.** **COGS → Models** sets the agents' models without a deploy: the base, and
the models new threads are split between equally. When a model comes out, **Change the models**, add
its Bedrock profile (`us.anthropic.claude-opus-5-6`), make it the base if you like, and save: it is
asked once first, and refused if the Bedrock key or the account's data retention mode does not allow
it. Keep the old base in the split for a while, so that the new one can be compared with everything
before it. The page compares every model that ever ran. See "The models' lineup" in
docs/ARCHITECTURE.md. `POST /api/admin/cogs/experiments/test-model` with `{ "model": "<profile>" }`
only asks a model, and changes nothing.

GitHub repositories the agents may read are rows in `agent_repos`, data like the rules:
`INSERT INTO agent_repos (scope, slug, url, note) VALUES ('org', 'acme', 'https://github.com/acme/site', 'their site')`
(`scope` is `all`, `team` or `org`). The cron mirrors them into Artifacts within 20 minutes.
`GET /diag/agent?name=<thread key>` shows what an agent is doing (and its MCP servers); the
admin team sees everything it did with the MCP tool `get_thread_trace`.

**Feedback.** With `FEEDBACK_REPO` and `FEEDBACK_GITHUB_TOKEN` set, agents have
`send_feedback`: what would make their work better (a tool that failed or misled them, something
they needed, instructions that did not fit, or what someone asked them in the sidebar to pass
on) becomes an issue labelled `agent-feedback` in that repository, or a comment on an open one,
to work on the next day. Nothing of the case goes there (see ARCHITECTURE, "Thread agents"); its
thread is in D1: `SELECT thread FROM agent_feedback WHERE id = '<fb_… from the issue>'`.

**Scripts run as a person.** An agent sees only its own channel. When what it needs is
elsewhere in the inbox (a thread of another channel someone links, whether another team answered
the same question), it asks with **`request_codemode`** for a person on the team to run a code
mode script as themselves: the script calls the inbox's read-only tools it names
(`search_threads`, `list_threads`, `get_thread`, `get_message`, `get_knowledge`, `whoami`, as in
the MCP server below) with that person's permissions. The inbox shows it under the thread with
the tools it calls, **Deny** and **Run as me**; the agent is told later what it output, and that
it is the person's to see, not the channel's (see ARCHITECTURE, "Scripts a person runs").

**MCP servers.** Each ops team and each customer can have MCP servers for its agents, added on
the team's or the customer's page (Teams or Customers, **Tools and MCP servers**; whoever may
edit its knowledge base): a name, the server's `https://` Streamable HTTP URL, what
it is for, its credentials, and optionally the only tools agents may call. Credentials are
either request headers (sealed with `TOKEN_KEY`, never shown again) or an **OAuth** sign-in:
**Connect** sends whoever manages the server to the server's own sign-in (opspile finds its
authorization server, signs in there with its client ID metadata document
`<PUBLIC_ORIGIN>/oauth/client.json` where the server takes one, else registers itself, unless a
client id is given, and uses PKCE), and
the agents then call the server **as that person**, with what they may do there, until someone
disconnects it. Tokens are refreshed as they expire, one refresh at a time for all agents, and
the cron refreshes grants unused for a week so that refresh tokens stay alive. For a server that
takes neither, register a client there with the redirect URI
`<PUBLIC_ORIGIN>/api/kb/mcp/oauth/callback` and give its client id (and secret). Adding a server
connects to it and lists its tools. An agent gets the servers of its thread's team and customer,
and calls them only from code mode scripts (`await tools.mcp__<name>__<tool>(args)`); each
request names the thread in its `Referer`, the thread's address in the inbox, so a server can
keep each thread to its own data. See ARCHITECTURE, "Thread agents" ("The calling thread").

opspile's own `/mcp` is such a server: added with the URL `<PUBLIC_ORIGIN>/mcp` and **OAuth**,
and connected by someone, it gives the agents what that person sees in the inbox (and their
posting tools: limit it with **Only these tools**, e.g. `list_threads, search_threads,
get_thread, get_thread_trace`).

**Global MCP servers.** Three servers are built in, set up once for every team. GitHub is on for
the teams created since it is on by default, and FluffyJaws for every team (new ones too;
migration 0131 turned it on for the teams from before, leaving the switches people had set);
otherwise they are off until the admin team or a team's managers turn them on (Slack channel
management: the admin team only). They switch each for the team (in the team's knowledge base,
**MCP servers**) or for one channel (**Per channel**; a channel's switch wins over its team's):

- **`github`**, [GitHub's MCP server](https://github.com/github/github-mcp-server), read-only
  (`/mcp/readonly`, lockdown mode), as the opspile **GitHub App**: it reads exactly the
  repositories the app is installed on. To set it up, a member of the admin team opens
  **MCP servers** of any team's knowledge base, fills in the GitHub organization that should
  own the app (or nothing, for their own account) and **Create on GitHub**; GitHub asks to
  confirm, opspile keeps the app and sends them on to install it, on all of an account's
  repositories or a selection. The app is public, so it can be installed on any account
  (customers' organizations too), and so anyone can install it: an installation counts only
  once the admin team **Allow**s it in the same place (and **Revoke** takes it back).
  **Install elsewhere or change repositories** changes where it is installed. With several
  allowed installations, the server is there once per account (`github_<account>`). The app
  only asks for read access; it needs no webhook. With `ADOBE_GITHUB_ORGS` (Adobe's own
  organizations, never a customer's or a partner's), the admin team's inbox asks to install it
  on one of them that threads name and it does not read yet (Admin requests, **GitHub App
  installations**): how many threads, which repositories, the install link, **Allow** once it
  is installed there, or **Dismiss** for a while. It closes itself once an installation there
  is allowed.

  A second app, **for people's own accounts**, reads and writes (code, issues, pull requests,
  discussions): a member of the admin team creates it in the same place (**Create a second
  GitHub App, for people's own accounts**) and installs it where people should reach, which
  needs no allowing. Each person then connects their GitHub account in their menu, on any page
  (**Your tools for agents**), and may grant a thread's agent their GitHub, which acts as them
  there: see **Personal MCP servers** below. The global `github` server stays read-only.
- **`fluffyjaws`**, FluffyJaws' MCP server (`https://api.fluffyjaws.adobe.com/api/v1/mcp`):
  Adobe's internal support assistant, which searches its knowledge, product documentation,
  Slack, the wiki, Jira, GitHub code and support tickets. Its tools but
  `content_compass_recommend` (which saves a conversation there). Its chat
  (`fluffyjaws_chat`) and investigation take one to four minutes: agents wait 280 s for them,
  two minutes for any other MCP tool. The agents are told its tools' arguments, and opspile
  repairs the usual mistakes before a call goes (`message` for the chat's `query`, `query` for
  the searches' `searchQueries`, more than their three; src/agent/mcprepair.js). It takes an Okta
  token of its own authorization server (`FLUFFYJAWS_ISSUER`), in one of two ways:
  - **As a person** (`FLUFFYJAWS_CLIENT_ID`, opspile's Okta client; FluffyJaws' Okta does not
    let clients register themselves): a member of the admin team opens **MCP servers** of any
    knowledge base and **Connect as you** under FluffyJaws, and signs in at Okta. opspile keeps
    the grant sealed and refreshes it, and **every agent where FluffyJaws is on acts as that
    person** there, seeing what they see; the editor says whose identity it is, to everyone.
    **Connect again** replaces it (another person signs in), **Disconnect** revokes it. The
    daily check of the global servers refreshes the token, so the refresh token stays in use.
  - **As a service app** (`FLUFFYJAWS_SERVICE_CLIENT_ID`, `FLUFFYJAWS_SERVICE_SECRET`), which
    wins when both are set: no person, `X-FluffyJaws-End-User: automation`. To create one,
    request an Okta **Service** app (API services: client credentials, client secret) the way
    Okta apps are requested, have it allowed the scope `fluffyjaws` on FluffyJaws' authorization
    server, and register its client id in FluffyJaws' **Integrations** workspace (FluffyJaws'
    docs, "Register an app"); then set the two bindings and deploy.
- **`slack_channels`**, Slack channel management as AEM Ops Automation, from the
  slack-automation relay's `SlackMcp` entrypoint, which has no public URL: opspile reaches it
  through the service binding `SLACK_MCP` (bound with `SLACK_AUTOMATION_WORKER`), so there is
  no credential. Two tools read (`channel_profile`: who is in a channel, and how;
  `person_status`: one person's account), six write at once, without anyone confirming them:
  `invite_guest`, `add_to_channel`, `remove_from_channel`, `invite_slack_connect`,
  `disconnect_org` and `archive_channel`. The relay reports each write to the Slack admins, with
  `asked_by` and `reason`, which the agents are told to pass (the Slack user id of the person in
  the thread who asked, and why), and keeps its guards (the invite rules, no disconnection while
  leaving people have no guest account, never #general). It is for agents of Slack threads only,
  on for every team (migration 0168) and every new one, and **only the admin team switches
  it**, for a team or one Slack channel.

See ARCHITECTURE, "Global MCP servers".

**Personal MCP servers.** Anyone signed in may add MCP servers of their own, and connect their
GitHub account through the write GitHub App above, in their menu on any page (Thread Agent,
**Your tools for agents**); only they see them. No agent has one until it asks the person it
talks to in the sidebar (`request_tool`, `mcp:personal:…`) and they grant it on the card, to that
thread for a day; the agent then calls it only while it answers that person's sidebar messages,
acting as them, never on the thread's messages. Only they grant it: not their team's managers,
nor the admin team. See ARCHITECTURE, "Personal MCP servers".

**Agent tools.** Some of the agents' tools are off until the admin team or a team's managers
turn them on (a new team starts with **`computer`**, **`extraction_rules`**, **`org_threads`**, **`web_search`**, **`resolve`** and **`label`** on), the same way and on the same page (**Tools and MCP servers**, group **Tools**):
for the team, or for one channel (**Per channel**; a channel's switch wins over its team's):

- **`post_message`**: the agent posts a reply in its thread right away, as the opspile bot of
  the platform, next to keeping the draft, and reacts to messages with an emoji
  (`add_reaction`). The Slack app needs the bot scopes `chat:write` and `reactions:write`
  (reinstall it after adding a scope), the Discord bot the *Send Messages*, *Send Messages
  in Threads* and *Add Reactions* permissions; Teams needs the opspile Teams bot (below),
  which cannot react: Teams lets no bot. A platform whose bot is not set up does not get the
  tool.
- **`computer`**: pi's `bash` tool, on [Cloudflare Computer](https://github.com/cloudflare/computer):
  GNU bash and real programs on the [SLICC kernel](https://github.com/ai-ecoverse/slicc-kernel),
  their processes in Dynamic Workers (the `LOADER` binding), over a working directory per
  thread that keeps its files. The shell reaches the internet without a
  filter, so what an agent read can leave through it; the prompt says not to send anything to
  sites that are not the customer's or Adobe's, but for a link a person posted in the thread
  for Adobe to see, which it opens as posted, with the password posted for it. **Secrets**, added in the Computer tool of a
  team's or a customer's knowledge base, are API keys the agents use without holding them: the
  shell has `$NAME` as a placeholder, and the Worker's gateway, which every request of the
  shell goes through, puts the value in only in HTTPS requests to the hosts the secret lists
  (and takes it out of the answer), and names the agent's thread there, its address in the
  inbox, in `Referer`, as it is named to the MCP servers (over a `Referer` the shell set; none
  for a knowledge-base agent). A request that names one for another host is refused.
  With it the agent has **`request_bash`**: it asks a person on the team to run a command in
  that shell (a command, a reason, a timeout, a deadline, and the variables the person fills
  in, such as their own API token). The inbox shows the request under the thread, with **Run**
  and **Deny**; the agent is told later how it ended. What the person fills in goes to that one
  run and is kept nowhere, and is taken out of what the agent reads of the output; the page can
  remember it on the device, encrypted.
  **Image**, in the same row of a team's knowledge base, is the programs of that team's
  agents' computers, and only the admin team chooses it. There is one, **Browser + SLICC CLI**
  (`slicc`, the default): coreutils, grep, ripgrep, sed, gawk, jq, yq, find, diff, tar, gzip,
  zip, xz, html2markdown, curl, dig, host, nslookup, openssl, git, `qjs`, a JavaScript
  interpreter, `dot`, sqlite3, strings, `playwright-cli` with a browser, `slicc` and
  `newrelic-ro`. The others (Base, Data, GitHub with `gh`, and their browser variants) are gone
  since migration 0168.
  An image is a stack of read-only layers, as a container image is, defined in
  [scripts/computer-images.mjs](scripts/computer-images.mjs). They live in the `IMAGES`
  bucket, not in the Worker, and a computer mounts its image at `/opt/image` without copying
  it. A program's own TCP reaches port 443 of a site, past the secrets, so `openssl s_client`
  shows the site's own certificate chain: see docs/ARCHITECTURE.md, "The computer's shell".
- **`org_threads`**: the agent reads the other channels of its thread's customer (the org the
  thread is filed under), on every platform, never another org's: it lists them (`find_channels`),
  lists a channel's conversations (`list_any_channel_threads`) and reads one (`read_any_thread`).
  On for every team (migration 0102) and every new one, not in an internal org or an unassigned
  one; a team's managers turn it off for the team or one channel. See ARCHITECTURE, "Agent tools".
- **`any_thread`**: the agent reads any thread of the inbox (`read_any_thread`), by its key or a
  link to one of its messages, finds a customer's channels by the customer's or a channel's name
  or the sites their threads are about (`find_channels`), and lists a channel's conversations
  (`list_any_channel_threads`). Only the admin team turns it on, one channel at a time, in
  internal channels only (the org's type is **Internal**, and the channel is not shared). See
  ARCHITECTURE, "Agent tools".
- **`membership`**: where someone in the thread asks for people to be added to the channel (or
  removed), the agent files it with the admins' bot (`request_membership`), which neither adds
  anyone itself nor lets the agent: on Teams admin-bot (teams-admin-agent), whose admins approve
  in their Slack channel; on Slack AEM Ops Automation (the slack-automation relay), which the
  agent's post in #general mentions, and whose confirmations the person who asked (a member) or
  an admin clicks. Someone at Adobe may ask, in the thread or in the sidebar, for another channel
  the agent can read (`org_threads`, `any_thread`), such as the customer's own Teams team, when
  that channel's team turned `membership` on too. Each bot ignores what other bots post, so
  opspile reaches both through service bindings (`TEAMS_ADMIN_WORKER`, `SLACK_AUTOMATION_WORKER`);
  deploy those Workers with their `MembershipRequests` entrypoint first. A platform whose bot is not bound does not get it.
  On for every team (migration 0168) and every new one; a team's managers turn it off.
- **`web_search`**: the agent searches the public web (`web_search`): titles, addresses and
  descriptions (on Web IQ, the passages that answer the query) of up to 10 pages, which it
  reads on its computer (`playwright-cli` in an image with the browser, or curl). On for every team (migration 0077) and
  every new one. Each query leaves Adobe for the search provider (`WEB_SEARCH_PROVIDER`), so the
  prompt has the agent write general queries, never the customer's name, people, hosts or the
  thread's words, but for a company someone at Adobe asks it to find out about, which it searches
  by its public name only; the Worker logs that a search ran, never its query. Two services can answer:
  - [Microsoft Web IQ](https://learn.microsoft.com/web-iq/) (`webiq`): create a Web IQ resource
    in an Azure subscription, an API key of its profile in the Web IQ portal, and set it as the
    repository secret `WEBIQ_API_KEY` (`gh secret set WEBIQ_API_KEY`): the deploy uploads it
    with each version of the Worker (`--secrets-file`), so a redeploy keeps it.
    With the key, Web IQ is the provider unless `WEB_SEARCH_PROVIDER` says otherwise. Azure
    bills it, $7 per 1,000 searches.
  - Cloudflare's [Web Search API](https://developers.cloudflare.com/web-search/), on the `AI`
    binding (`ceramic`, the default without a Web IQ key, `linkup`, `exa`). AI Gateway bills
    it, at the provider's list price ($0.25 per 1,000 searches for Ceramic.ai): load
    **credits** on the account, or store the provider's key on the gateway
    (`WEB_SEARCH_GATEWAY`, default `AGENT_GATEWAY`) with the alias `default`.
- **`resolve`**: the agent marks its thread resolved (`resolve_thread`) once its issue or
  request is settled, or when someone asks it to in the sidebar, and takes that back. It counts
  as a staff ✅ on the first message, in the inbox only: nothing is posted or reacted in the
  channel. A customer's next message opens the thread again, and so does the Resolve button, which
  says when only the agent resolved a thread.
- **`label`**: the agent corrects Clef's kind, urgency and next actor of its thread
  (`label_thread`), in the inbox only. The kind holds until the agent changes it, the urgency
  and next actor until a person posts again. It also gives its thread its title (`set_title`),
  which holds until it sets another; it is asked to where Clef rejects the title the title model
  wrote. Where `label` is off, such a thread keeps the title it had, or shows its first words.
  `resolve` and `label` are on for every team (migration 0091) and every new one.

  Where the provider cannot be paid, every search fails and the agent goes on without it.

**Memory experiment.** Every agent writes its transcript and its traces to a ClickHouse service
of its own (`src/agent/memorydb.js`), where it is set up, and the thread agents in the memory
experiment's `sql` arm (`MEMORY` in `src/experiments.js`, half the threads of every team, for its
window; no switch) query them with SQL (`query_memory`), as they read threads: in an internal
channel every step their team's agents took; in a customer's channel their team's in that
customer's threads only, its thread agents' in shared channels, not its knowledge-base agents',
which read every customer, nor an individual channel's (a ClickHouse user per team and customer, made at its first query); in an
individual channel nothing. Full text, what they were told and answered included. It leaves Cloudflare. To set it up:

1. Put the service's admin credentials in `.env.clickhouse` (git ignores it): `CLICKHOUSE_URL`,
   `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`.
2. `npm run memory:setup` creates the `opspile` database, its tables `entries` and `spans`, the
   writer `opspile_writer`, and for every team of the inbox a user that reads only its team's
   rows. The first run adds a writer password and a team key to `.env.clickhouse`. A team made
   later gets its user from the Worker (as the writer, which may make `opspile_team_*` users
   only), when it is made or at its agents' first query; `npm run memory:setup -- --check <team>`
   shows what a team's user sees.
3. Set the repository secrets `MEMORY_CLICKHOUSE_URL`, `MEMORY_CLICKHOUSE_PASSWORD` and
   `MEMORY_CLICKHOUSE_TEAM_KEY` from it (`gh secret set NAME < value`) and deploy: from then on
   every agent writes.
4. `npm run memory:backfill` writes what the agents did before, from your machine: the inbox
   answers each agent's transcript as rows (`GET /api/admin/agent-memory`, for the admin team,
   through the Access session `npm run ui:session -- <inbox origin>` copies), and the script
   inserts them as the writer. Writing a row again changes nothing.
5. The experiment's window (`MEMORY`) decides which threads query their memory, and when.

The cron reads it too, for the COGS dashboard: each team's agents' turns, cost and tool calls per
thread or channel, as the team's user, for the experiments' comparison with their past
(`src/experimentpast.js`; docs/ARCHITECTURE.md, "How an experiment is set against its past").
That comparison needs the three `MEMORY_CLICKHOUSE_*` bindings while the window of an experiment
with `past` is open, and an hour after it closes, for its last build: the playbooks experiment's
until 2026-12-17 01:00 UTC, the memory experiment's until 2026-12-22 01:00, the prompt, wrap-up
and quiet experiments' until 2026-12-23 01:00, the dream experiment's until 2027-01-13 16:00 (a
day longer where that last build could not read every team's memory: it is built again hourly).
Whatever was built stays in R2 and on the cards after that. Without the bindings, a card that has
no build says so ("Not set against its past: … not set up"); one whose last build is from before
its window closed shows that build, with its time, and says it is not built again.

**The opspile Teams bot.** Microsoft Graph lets no app post to a channel; a Bot Framework bot
can, in the teams it is installed in. The bot is the opspile Entra app itself:

1. Register it with the Bot Framework: an Azure Bot (F0, kind `azurebot`) in any subscription,
   *Single tenant*, with the existing app (`MS_CLIENT_ID`, tenant `MS_TENANT_ID`), messaging
   endpoint `<PUBLIC_ORIGIN>/teams/bot`, and the Microsoft Teams channel on.
2. Add the Graph application permission `TeamsAppInstallation.ReadWriteSelfForTeam.All` to the
   app, and have an admin grant consent: with it the app installs itself (and only itself) in a
   team on its first post there.
3. Build the Teams app package with `node scripts/teams-app.mjs` (from `MS_CLIENT_ID` and
   `PUBLIC_ORIGIN`; written outside the repo) and have a Teams admin upload it to the org
   catalog (Teams admin center, **Manage apps**, **Upload new app**).
4. Set `TEAMS_APP_ID` to the app's id in the catalog (Graph `appCatalogs/teamsApps`, not the
   manifest id) and deploy.

See ARCHITECTURE, "Agent tools".

### Rules and replay

Rows in the `rules` table map a channel to an ops team, an org and a kind: for each target,
the matching rule with the lowest `priority` wins. `field` is `channel_id`, `name`,
`group_name` (the Teams team, or a customer portal channel's customer) or `connected` (Slack
Connect team ids); `pattern` is a case-insensitive regular expression and `value` may use `$1`.
For example `org | name | ^aem-(.+)$ | $1` files `aem-acme` under the org `acme`.

A rule of target `follow` files nothing: every follow rule that matches a channel shares it with
its team (`value`), unless the channel is filed under that team, as a share by hand does
(`src/followrules.js` writes them to `channel_teams`, after every rule change and on the cron).
A follow rule may also have the field `org` (migration 0098): it matches the org the other rules
file a channel under (`^acme$`), so the team follows that customer, every channel of it, now and
later. Its managers and the admin team follow a customer, or no more, on its page in Customers
(`PUT /api/admin/org-follows`).
Where two teams' rules match the same channel, and no manual assignment decides it, the admin
team settles the conflict in its inbox, where it is a thread (`src/ruleconflicts.js`): either team files the
channels, the other rule leaves its pattern out, and the other team may follow them; or it is
kept as it is.

The admin team edits teams, members, rules, manual assignments and orgs in Teams and Customers,
which also re-files the channels a change moves. Rules changed in D1 by hand need a replay
with `--clear`.

People from a partner's mail domain (or a subdomain of it) are shown as the partner's, not the
customer's: the domains are found from the threads of the orgs of type `partner`
(src/partners.js), and the admin team adds, renames or excludes one under **Partner domains** in
Customers (`/inbox/admin/customers/_review/domains`; rows of `partner_domains`).

Pile 2 is derived, so it can always be rebuilt from pile 1:

```sh
node scripts/replay.mjs --dry-run           # count what would be replayed
node scripts/replay.mjs --prefix slack/     # replay part of pile 1
node scripts/replay.mjs                     # after raising FORMAT (src/channels.js): rewrite what renders differently
node scripts/replay.mjs --clear             # after changing rules: empty pile 2, replay all
node scripts/replay.mjs --rethread          # redo re-threading for every root (after a replay)
node scripts/replay.mjs --rethread --channel <id>   # redo one channel's, oldest root first
node scripts/replay.mjs --relabel           # label every thread again (titles, Clef, tech stack)
node scripts/replay.mjs --vectorize         # embed every channel thread and its messages again
node scripts/replay.mjs --link --org <slug> # link an org's threads again (after making it public)
```

The threads a channel had before the inbox did come in through the **history import**
(`src/history.js`, docs/ARCHITECTURE.md, "History import"): every known Slack and Teams
channel's threads started since a day (`--since`, or `--days` back), read from
`conversations.history` and Graph's channel messages, one queue job a page. They are filed like any, but as `imported`: read by everyone,
waiting on nobody, quiet in the inbox, and without agent, label, vectors or full-text items
until `replay.mjs --relabel`, `--vectorize` or `--index` makes them. Alert channels only with
`--alerts`; Discord's poller reads `DISCORD_HISTORY_DAYS` back by itself.

```sh
node scripts/import.mjs --days 90 --dry-run       # how many channels, over how long
node scripts/import.mjs --since 2026-07-23        # from that day on, five channels a minute
node scripts/import.mjs --status              # where the imports stand (history_imports)
node scripts/import.mjs --resume              # send on the ones that stopped
```

Their labels, vectors and full-text items, when wanted, only theirs, a few first:

```sh
node scripts/replay.mjs --vectorize --imported --limit 50   # vectors and full-text items of 50
node scripts/replay.mjs --vectorize --imported --every 60   # of every imported thread, 50 a minute
node scripts/replay.mjs --relabel --imported --limit 50     # Clef's labels of 50, telling no inbox
node scripts/replay.mjs --relabel --imported --every 60
```

The Entra app needs these Microsoft Graph **application** permissions, with admin consent:
`Team.ReadBasic.All`, `Channel.ReadBasic.All`, `ChannelMessage.Read.All`, `User.Read.All`, and
`TeamsAppInstallation.ReadForTeam.All` (the cron lists each Teams team's installed bots, so replies
can mention them; `/diag/teams?bots=1` runs that once). `TeamMember.Read.All` is optional: with it,
the channel suggestions on the admin pages count the members of a Teams team who never post, and
thread agents can tell who is in a Teams team (`find_member`, and calling out a mention of someone
who is not), and so can the reply box (a suggestion "not in team", and a note after a reply that
mentions them); without it the suggestions go by posts and reactions there, and agents say they cannot
tell. On Slack they use `conversations.members`, which needs the
bot scopes `channels:read` (and `groups:read` for private channels).
`Files.Read.All` (or `Sites.Read.All`) is optional too: with it, the files attached to Teams
messages (SharePoint and OneDrive) are copied into pile 1 and their images shown in the inbox;
without it they stay links. Images pasted into a message (hosted contents) need only
`ChannelMessage.Read.All`.
`AppCatalog.Read.All` is optional as well: with it, Teams bots show their app's icon in the inbox
(Graph beta's `colorIcon` of the app definition installed, `GET /api/bots/icon`, which the cron's
list of installed bots points their picture at); without it they show their initials, unless an
admin gave them a picture in the bot's thread of the admin team's inbox.
For replies and reactions it also needs the **delegated** permissions `ChannelMessage.Send`
(which covers `setReaction`/`unsetReaction` on channel messages and inline images in replies),
`offline_access` and `User.Read`, for files other than images in replies `Files.ReadWrite.All`
(asked for only when someone attaches one), and the web redirect URI
`<origin>/api/auth/teams/callback`; editing and deleting one's
own Teams messages from the inbox also needs the delegated `ChannelMessage.ReadWrite` (admin
consent, then `TEAMS_EDITS`); for signing in to
the inbox, the web redirect URI of Access's callback and a client secret held by Access. The
Slack app needs the user scopes `chat:write`, `reactions:write` and `files:write` (the last
asked for only when someone first attaches a file to a reply) and the redirect URLs
`<origin>/api/auth/slack/callback` and Access's callback (Sign in with Slack asks for
`openid`, `email` and `profile` itself); the bot needs `team:read` for the workspace that links to
Slack open in (`team.info`), `links:read` and `links:write` for the unfurls of links to
threads (the bot event `link_shared`, and `PUBLIC_ORIGIN`'s host as its **App unfurl domain**;
adding the domain asks the org's admins to install the app again), `reactions:read` for the reaction
events, `emoji:read` for the workspace's custom emoji (`emoji.list`, so a custom `:name:` in a
reply stays as typed and the inbox shows its image; without it Clef replaces no name on Slack
that is not a standard one, since it may be a custom emoji, and the inbox shows them by name),
`files:read` for images and for the files shared in Slack Connect channels (their
events carry only a stub, which opspile looks up with `files.info`), and `files:write` for files
sent as the opspile app. Its Event Subscriptions request URL is
`<origin>/slack/events`.

### Slack orgs

opspile reads one Slack org (an Enterprise Grid org, or a workspace) per Slack app, each an
**internal** app of its org: Slack keeps `conversations.history` and `conversations.replies`
at its usual limits for internal apps, and cuts them to one call a minute for a distributed
app that is not in its Marketplace, which the history import and the backfills could not
live with. The first app is the `SLACK_*` bindings; another org's app is an entry of
`SLACK_APPS` with its own `SLACK_<NAME>_*` secrets (src/slackapps.js). To add one:

1. Create the app in that org, from the first app's manifest (the same bot and user scopes,
   events and OAuth redirect URLs), with the Event Subscriptions request URL
   `<origin>/slack/events/<name>`, and have the org's admins install it.
2. Set its secrets (`npx wrangler secret put SLACK_<NAME>_BOT_TOKEN --name …`, and the
   signing and client secrets), then add it to `SLACK_APPS` (the repository secret) with its
   client id, and deploy.
3. `GET /diag/slack` says what its bot token is: list the `enterprise` id it shows (or the
   `team` id of a workspace on its own) as its `tenants`, and deploy again.

Every Slack call is made as the app of the thread's tenant (`slackToken`): posts, reactions,
lookups, files, emoji, the history import. People connect an account in each org they reply
in; the inbox asks for the org's account where it has none. AEM Ops Automation (membership
requests, the `slack_channels` MCP server) manages the first org's workspaces, and is offered
only in its threads. A channel shared between two orgs (Slack Connect) reaches opspile through
both apps, and is **the older org's**: a younger app's events of a channel an older app is a
member of are not filed (src/slackowner.js; docs/ARCHITECTURE.md, "Slack orgs").

### Discord

A Discord application reads the servers in `DISCORD_GUILDS` through its bot, read-only:

1. Create the application in the [Developer Portal](https://discord.com/developers/applications);
   under **Bot**, turn on the **Message Content** intent (privileged; no review below 100 servers)
   and turn off **Public Bot** (first set **Installation › Install Link** to *None*). Set the
   bot's token as `DISCORD_BOT_TOKEN` (`cf workers secrets update DISCORD_BOT_TOKEN --worker
   helix-opspile-prod --type secret_text --text …`).
2. Add the bot to each server with the permissions *View Channels* and *Read Message History*
   (`https://discord.com/oauth2/authorize?client_id=<app id>&scope=bot&permissions=66560&guild_id=<guild id>`).
   It sees the channels those permissions open to it; private channels need a role.
3. Export `DISCORD_GUILDS` (and for CI, add it as a repository secret), and deploy. The cron
   starts the poller; `POST /diag/discord` polls at once. The first poll reads
   `DISCORD_HISTORY_DAYS` of history.
4. Optionally, `DISCORD_STAFF_ROLES` names the server roles of Adobe people, and with
   `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET` (OAuth2 redirect
   `<origin>/api/auth/discord/callback`) people connect their Discord account in the inbox.
   An account with a staff role that its person did not connect waits, once it wrote, in the
   admin team's inbox (Staff accounts), which links it to the colleague who uses it.

Discord lets only bots post and react through its API, and opspile acts as the person or not at
all: Discord threads have no reply box, reactions or ✅ in the inbox, only a link to reply in
Discord. Rules match the channel's `name`, and `group_name` is the server's name.

Discord has no webhooks for messages, only a gateway WebSocket, which would hold a Durable Object
in memory (billed by wall-clock time) around the clock. A support server gets a few messages a
day, so opspile polls instead: when nothing happened, a poll is two requests and a few hundred
milliseconds of the object's time. New messages show within a minute, edits, deletions and
reactions within about five.

### Customer portal

Some customers can use neither Slack nor Teams with Adobe. The customer portal is where the
inbox reaches them: they sign in with their work mail address, say what they use of Adobe's,
invite colleagues of the same mail domain and ask for a channel; the admin team (or the managers
of a team that follows what they picked) opens one from its thread in the admin team's inbox, and from then on the
customer writes there and Adobe answers from the inbox. In the inbox the portal is a platform
like Slack, with the source `portal`. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#customer-portal) for the design.

For an embedded app, the admin team can
[redirect an empty reservation](docs/PORTAL-INTEGRATION.md#empty-reservations) from the access
request, including one already approved. The inbox API is
`POST /api/admin/portal/integration/consolidate` with `{ id, channel, into, status }`. This is
not a channel rename or a way to move history.

It is a **second Worker** of this repository (`src/portal/`, its page `ui/portal.*`), deployed
from [portal/](portal/cloudflare.config.ts) with the repository's packages, as the renderer
Worker is from `graphviz/`: `helix-opspile-portal` (`npm run deploy:portal:prod`) and
`helix-opspile-portal-test` (`npm run deploy:portal:test`); `npm run portal:build` only builds
it, as CI does. It has its own D1 database, of the Worker's name, with the schema in
`portal/migrations`.

| Route | Purpose |
| --- | --- |
| `GET /`, `/channel/<channel>[/<thread>]` | The portal's page (`ui/portal.html`), behind the portal's Cloudflare Access application. Its address keeps what is on screen: `/channel/<channel>/<thread>`, at a message `#<message>` (see "Addresses"); another channel or thread is a new entry in the history. The addresses from before, `/?c=<channel>&t=<thread>`, redirect (301) there. |
| `/api/*` | Its API (`src/portal/api.js`), for whoever Access signed in, by their mail address: `me`, `profile`, `lobby`, `lobby/request`, `invite`, `threads`, `thread`, `people` (who can be mentioned), `status` (Adobe's side of a thread: how many listen, the typical wait, who is writing, whether the agent works on it or a draft waits, and a `stamp` that changes with the thread), `post` and `edit` (`html`, the page's rich text, which the portal makes markdown of, or `text`, markdown), `delete`, `react`, `upload` (a file for a message, as the request's body), `file/<id>/<name>`, `avatar` (one's picture; `avatar/<account>` someone's), `logo` (the customer's). Writes are JSON, or a file's bytes, from the portal's own page. `403` with `closed` for a mail domain the portal is not open to. |
| `/integrations/portal/v1/*` | [Backend integration for registered embedding hosts](docs/PORTAL-INTEGRATION.md): provision a managed channel on first post, read/reply and resume public updates. Separate service authentication and enrollment, not the page's sign-in. |
| entrypoint `PortalPlatform` | Not a route: what the inbox does in the portal, through its `PORTAL` binding (`src/portal/platform.js`): `post`, `edit`, `react`, `typing` (someone writes a reply), `upload` (a file for a message), `open` (a channel for a lobby), `decline`, `resend`, the integration's access requests and channels (`accessRequests`, `reserveAccess`, `enrollAccess`, `consolidateAccess`, `declineAccess`, `accessChannels`, `setAutoApprove`, `accessHosts`, `setHostAutoApprove`; [docs/PORTAL-INTEGRATION.md](docs/PORTAL-INTEGRATION.md#access-requests)), and as responses `file`, `avatar` and `logo`. |
| cron `*/2 * * * *` | Delivers the events the inbox has not heard of yet, asks the inbox for its technologies, and deletes delivered events older than a week and the files no message took within a day. |

Its bindings, from the environment, `portal/.env` or the repository's `.env` at deploy, as the
inbox's:

| Name | Kind | What |
| --- | --- | --- |
| `PORTAL_DOMAINS` | var | Comma-separated mail domains whose people may use the portal. Nobody else gets past its API, whatever Access lets in; empty, the portal is open to nobody |
| `PORTAL_INTEGRATION_AUD` | var | Optional, distinct Access audience for the service-only integration path. Unset disables the API. Host public keys or trusted identity provider, scopes, tenant mappings and roster are operator-managed portal D1 records; no host private credentials in Opspile. |
| `ACCESS_AUD` | var | The audience tag of the portal's Access application, exported as `PORTAL_ACCESS_AUD` at deploy |
| `ACCESS_TEAM_DOMAIN` | var | `https://<team>.cloudflareaccess.com`; at deploy `PORTAL_ACCESS_TEAM_DOMAIN`, else the inbox's `ACCESS_TEAM_DOMAIN` |
| `PUBLIC_ORIGIN` | var | Optional: the portal's own `https://` origin (`PORTAL_ORIGIN` at deploy), for the links to its messages its events carry |
| `PORTAL_NAME` | var | Optional: what the portal's events are keyed under in the inbox's pile 1 (default `test` or `prod`), so that two portals feeding one inbox stay apart |
| `OPSPILE` | service | Optional: the inbox Worker's `PortalSource` entrypoint, bound when `PORTAL_OPSPILE_WORKER` names it (`helix-opspile-prod`). Without it the portal stands alone: what happens in it waits in its outbox, and the lobby lists the technologies of `src/portal/tech.js` |
| `DB` | D1 | `helix-opspile-portal` (`-test`): people, lobbies, channels, messages, files, reactions, reads, who is writing, the outbox, and the integration's hosts, mappings, members and access requests |
| `FILES` | R2 bucket | `helix-opspile-portal-files` (`-test-files`): the files of messages, people's pictures and customers' logos. `cf deploy` makes it |
| `PORTAL_WORKER_DOMAINS` | deploy | Optional, comma-separated custom domains of the portal; `workers.dev` stays on |

To set one up:

1. **Access.** Add a self-hosted Access application for the portal's host name, with *One-time
   PIN* as its only login method (and *Instant Auth*, so the sign-in page is the mail address
   field), and one allow policy that includes the mail domains of `PORTAL_DOMAINS` (`Emails
   ending in`). Its audience tag is `PORTAL_ACCESS_AUD`. Everyone who signs in takes an Access
   seat.
2. **The database.** `cf d1 create --name helix-opspile-portal-test`, then
   `cf d1 migrations apply <database id> --dir portal/migrations`.
3. **Deploy it alone**: `PORTAL_DOMAINS=… PORTAL_ACCESS_AUD=… PORTAL_ORIGIN=https://… npm run
   deploy:portal:test`. People can sign in, fill their lobby and ask for a channel.
4. **Connect the two.** Each binds the other's entrypoint, so each must exist first: deploy the
   inbox with this code (it has `PortalSource`), deploy the portal again with
   `PORTAL_OPSPILE_WORKER=helix-opspile-prod`, then deploy the inbox with
   `PORTAL_WORKER=helix-opspile-portal-test` (for CI, the repository secret `PORTAL_WORKER`).
   The portal's next cron run delivers what waited.
5. **Deploy it from CI.** A push to `main` deploys the portal before the inbox
   ([scripts/deploy-portal.mjs](scripts/deploy-portal.mjs)): the Worker the repository secret
   `PORTAL_WORKER` names, its `portal/migrations` first, then the Worker, with the vars above
   from repository secrets of the names they are exported as: `PORTAL_DOMAINS`,
   `PORTAL_ACCESS_AUD`, `PORTAL_INTEGRATION_AUD`, `PORTAL_ORIGIN`, `PORTAL_OPSPILE_WORKER`, and
   where set `PORTAL_ACCESS_TEAM_DOMAIN` (else the inbox's `ACCESS_TEAM_DOMAIN`), `PORTAL_NAME`
   and `PORTAL_WORKER_DOMAINS`. It is skipped while `PORTAL_DOMAINS` is empty. `cf` has no
   `keep_vars`, so it refuses a deploy that would drop a var or service the deployed Worker has,
   and names the secret to set; `node scripts/deploy-portal.mjs --dry-run` (with `CF_PROFILE`
   and those variables) checks the same from a laptop.

`npm run portal:dev` serves the portal at <http://localhost:8790> with made-up data: the real
page, API and schema over an in-memory database, signed in as Dana, with Adobe's side played by
`POST /__dev/open`, `/__dev/decline`, `/__dev/reply`, `/__dev/typing` (someone writes for ten
seconds), `/__dev/working` and `/__dev/draft` (the agent's work and a draft, on and off)
([scripts/dev-portal.mjs](scripts/dev-portal.mjs);
`--lobby`, `--requested`, `--declined`, `--outsider` and `--closed` start it in those states).
The inbox's side is in `npm run ui:dev`: the customers waiting in the admin team's inbox (`--admin`), and a portal
channel's threads in Edge ops' inbox.

### COGS

`/inbox/cogs` (**COGS** in the header, for the admin team) shows what the inbox costs at the
providers' list prices (`src/cogs/prices.js`, with the date they were read and a link to each
price page; the page lists them under **List prices**), filtered by period, service, customer
and team:

- **Flow**: what the period's work used (requests, CPU time, rows, operations, tokens, queries),
  in dollars, per service, and **per message** and **per thread**: divided by the
  messages and the threads started in the period, in what is selected. These estimates (and a
  month at this rate) count from the first whole day every source has counted: the Worker's own
  counts started mid-day, and before them the period's messages were not all costed. A month at
  this rate divides by the time so far, today's hours included. The chart has about as
  many columns whatever the period: an hour each for a week or less (7 days), a day each up to
  45 days (30 days, a month), a week each for longer (90 days).
- **Where the flow goes**: a treemap of the period's flow under the chart, in its card. The
  switch in the card's heading puts both by service (each tile holds its metrics, a model or a
  bucket apiece), by customer (the 10 biggest a colour each, the rest Other), or by team, and is
  in the address (`by=`); a click on a tile picks it, as in the legend and the tables.
- **Stock**: what keeping it costs a month (R2, D1, Vectorize, AI Search, the agents' Durable
  Object storage, the Workers Paid plan, the Cloudflare Access seats): each day's measurement
  averaged over the period.
- **ClickHouse Cloud** (the agents' memory): what its billing API says each day cost, by service
  and by compute, storage, backups and the rest, shared out as the other shared costs are. Off
  without `CLICKHOUSE_CLOUD_ORG` and an API key of the organization (Bindings).
- **The agents' drafts**: of the drafts the thread agents saved, how many a person sent in the
  period (**accepted**: as they were, or edited first, in the reply box or saved over), discarded,
  or the agent withdrew itself; how many are open now; the replies the agents posted themselves
  (`post_message`); and the flow **per accepted draft** (and how much of it is the agents' model)
  and **per agent reply** (accepted drafts and the agents' own posts). These estimates count from
  the first whole day the drafts were recorded (`draft_events`, migration 0058), as well.
- **Customers** and **teams**, with their messages, threads, flow, cost per message and thread,
  the agents' drafts accepted and the cost per accepted draft, and stock. Work for no customer in particular (the inbox's lists, the cron, the team rooms,
  the buckets) is shared out by each customer's messages (a team's by its customers'), unless
  **Share out common costs** is off; then it is a line of its own, **Shared**.

Beside each big number (but **Open now**) is its trend: the same days a period earlier against
this period's whole days (a week's against the week before, weekday for weekday), an arrow and by
how much when the change is clear beyond the days' own ups and downs, else **steady**. A cost
that rises is red, one that falls green; acceptance the other way round; the drafts not sent and
the agents' posts are neither. Its tooltip names both spans and their numbers. Under three whole
days, or when the earlier span starts before every source (or the drafts) counted, there is none.

Costs are list prices at the margin: what a plan includes (10M Workers requests a month, 10,000
neurons a day, …) is listed, not taken off, so a customer's cost is what their work adds, and it
does not depend on who came first in the month.

The one exception is the sign-in. Everyone who signed in to an Access application of the account
(`ACCESS_ACCOUNT_ID`) holds a Zero Trust seat, at $7 a month (Pay-as-you-go), until an admin
removes them or seat expiration does. Every seat is priced: the Free plan's 50 are not taken
off, since past them Pay-as-you-go bills every seat. A seat is its holder's teams' (split between them) when they are a person on ops teams, else
shared. They are the account's seats, the users of its other Access applications too. The
rollup reads them from the Access API once a day, with `ACCESS_API_TOKEN` (which needs *Access:
Audit Logs Read* for it); without the token, or the permission, none are counted.

Where the numbers come from (`docs/ARCHITECTURE.md`, "COGS"):

- **The Worker counts** what it uses where it uses it (`src/cogs/meter.js`): every request, queue
  job, cron run and Durable Object gets its bindings counted (D1 rows, R2 operations, queue
  operations, Workers AI tokens per model, Vectorize dimensions, AI Search queries and uploads),
  the agents add their Bedrock tokens (from pi's ledger of the session) and the time their
  computers' browser connections take, and each piece of work names the customer and team it was for (a thread's,
  or its channel's once it is filed). That goes to Analytics Engine (`USAGE`).
- **Cloudflare's analytics** (`ANALYTICS`) give what the Worker cannot see: the Durable Objects'
  requests and duration per object (an agent's are its thread's customer's), the Worker's CPU
  time and log events, Artifacts operations per knowledge base, and what the buckets and indexes
  hold.
- **D1** gives the messages and threads per day, customer and team, and, once a day, its own size,
  the agents' storage and the full-text items.
- **The Access API** gives the account's seats, once a day. The drafts' events (`src/draftevents.js`) are read
  from D1 as they are, not rolled up.

The cron rolls all three up into `cogs_usage` (migration 0051) every 20 minutes, today and
yesterday, and fills in up to three of the last 30 days a run from what Cloudflare's analytics
and D1 still have (the Worker's own counts start at the deploy that brought them). The flow of
the Worker's counts and Cloudflare's analytics is also rolled up by the hour into `cogs_hours`
(migration 0052), kept for eight days, for the chart of a week. Nothing needs
setting up: the dataset is created by its first write, and the Analytics SQL binding needs no
token. A model or metric that is counted but not in the price list is listed under the page,
and costs nothing until it is priced.

### Iterate on the inbox UI

`npm run ui:dev` serves the inbox at <http://localhost:8787/inbox> with fake data and live
reload: saving a page or script under `ui/` reloads the page, and saving anything under `scripts/`
or `src/` restarts the server with fresh data. The pages are the same files the Worker serves, and the fake
API uses the same `readState`, `parse` and `render` helpers. D1, R2, the team's Durable Object
and Access are replaced by an in-memory store in
[scripts/dev-ui-fixtures.mjs](scripts/dev-ui-fixtures.mjs), and you are signed in as Dana.
New fake messages arrive every 25 seconds (`node scripts/dev-ui.mjs --no-sim` turns that off),
one in five mentioning Dana, who gets a notification once the browser allows them, as for any
message in a thread of theirs (`curl -X POST 'localhost:8787/__dev/simulate?mention=1'` sends one).
<http://localhost:8787/__dev/notify> has a button for each way the inbox notifies, and opens its
notification troubleshooter (`/inbox/@me#notify=help`). <http://localhost:8787/__dev/menu> opens
each page of the inbox Worker with your menu open (`menuCases` of the fixtures: the inbox with a
thread open, Teams, Customers, Topics; Portal, COGS and Experiments with `--admin`), to check
that it is the same on every page. Dana has not taken the tour, so the first load
offers it, until she takes it or says no thanks (the server restarting forgets that);
`/inbox/@me#tour` starts it again.
No Cloudflare login or `.dev.vars` is needed. Teams and Customers are at
<http://localhost:8787/inbox/admin/teams> and <http://localhost:8787/inbox/admin/customers>, the teams' and customers' agents in them over a few made-up
knowledge bases in memory ([scripts/dev-ui-kb.mjs](scripts/dev-ui-kb.mjs)), written by the same
code as production; the rest of the admin pages are the real `src/admin.js` over an
in-memory D1 with the migrations, seeded from the fake inbox
([scripts/dev-ui-admin.mjs](scripts/dev-ui-admin.mjs)); the fake inbox itself does not see
their changes. The COGS dashboard is at <http://localhost:8787/inbox/cogs>, over 120 days
of made-up usage in the same D1 ([scripts/dev-ui-cogs.mjs](scripts/dev-ui-cogs.mjs)), and the
topic map at <http://localhost:8787/inbox/topics>, over a made-up map of a few hundred threads
([scripts/dev-ui-topics.mjs](scripts/dev-ui-topics.mjs); the preview has no vectors, so it cannot
build one), with its trends over half a year of made-up threads in sixty channels, some topics
trending, some declining and some peaked. On all of them, Dana counts as a member of the admin team. `npm run ui:dev -- --admin`
makes her one in the inbox too, with what admins see there: the switch to the
admin pages and "View as" (read-only). `npm run ui:dev -- --manager` signs her in as
the manager of Edge ops instead, in no admin team: what a team manager sees. `--member` signs her
in as a plain member of her teams: Teams and Customers with their agents read-only, but for her own settings (whether the agent's
thinking shows in her inbox).

### Try an agent's computer

`npm run computer:dev` runs an agent's computer by itself in local workerd
([scripts/dev-computer/worker.mjs](scripts/dev-computer/worker.mjs)): the real `ThreadAgent` with
its Workspace and its kernel, without a model, an inbox or D1 (so without secrets), and with
the images in a local bucket. No Cloudflare login is needed. `image` chooses the image, as a
team's choice does, and it stays until the next change:

```sh
npm run computer:dev    # http://localhost:8788
curl localhost:8788 -d '{"command":"uname -a; ls -la"}'
curl localhost:8788 -d '{"command":"sqlite3 --version"}'
curl localhost:8788 -d '{"command":"sleep 9","timeout":2}'
curl localhost:8788 -d '{"command":"seq 1 30000","tool":true}'      # as the model reads it
curl localhost:8788/uploads -d '{"a.log":"line 1\nERROR boom\n"}'   # the thread's uploads
curl localhost:8788/shell -d '{}'                                     # what the agent is told
curl 'localhost:8788?thread=other' -d '{"command":"ls"}'              # another agent
```

The image's browser is Browser Run's, so it needs a token: put `BROWSER_RUN_TOKEN`
(*Browser Run Write*) and `BROWSER_RUN_ACCOUNT` into `scripts/dev-computer/.dev.vars` (not
committed). Without them `playwright-cli` runs, and finds no browser (503):

```sh
curl localhost:8788 -d '{"timeout":60,"command":"playwright-cli open https://www.aem.live/ && playwright-cli snapshot | head"}'
curl localhost:8788 -d '{"command":"playwright-cli resize 390 844; playwright-cli screenshot --filename=m.png"}'
```

The **Browser + SLICC CLI** image (`slicc`) has `sqlite3`, `strings`, `playwright-cli`,
`slicc` and [`newrelic-ro`](https://github.com/ai-ecoverse/ai-aligned-newrelic) besides the
shell, text, archive, network and git programs.
For NRQL and NerdGraph, save the **raw New Relic user key** as a Computer secret named
`NEW_RELIC_API_KEY`. Restrict it to **`api.newrelic.com`** (US, default). For EU or Japan use
`api.eu.newrelic.com` or `api.jp.newrelic.com` instead and run the command with
`NEW_RELIC_REGION=EU` or `NEW_RELIC_REGION=JP`.

To pin reads, set **Account ID** on that same key. Opspile supplies the number to the shell as
`NEW_RELIC_ACCOUNT_ID`. It is visible to agents, not a second secret. Keep the key unprefixed:
the CLI sees only its placeholder. With a pin, `newrelic-ro nrql query -q '<NRQL>'` uses that
account and a conflicting flag or NerdGraph query exits 2 before making a request. Without a pin,
use `-a <accountId>` to select an account. Grant the key only the read and account permissions
needed: a shell can change its environment or use another client on the same host.

Choosing this image does not connect to an owner's browser or grant a lease. The pinned WASI
1.89.0 includes the waiting requester.
Use native slicc 1.92.1 or later in a terminal for trust and per-request approval: its
full-screen console goes through `Browser ─ Link ─ Trust ─ Request ─ Access`, as the card does,
and links by itself once the card has the broker fingerprint (`--plain` for line prompts, or
`--headless` with `slicc lease review`). A browser
request (`request_browser`) names up to eight sites and the scopes its lease may have (`read`, and
any of `interact`, `eval` and `storage`); its card shows them all. The Worker refuses a lease with
more, admits a command only of a scope the request asked for and the terminal granted, screens
`slicc lease expand` to the request, and ends a lease the console widens past it. The operator
approves a lease once, per scope, not per command; each change of its grant is recorded, who
granted what and when (`GET /api/admin/browser-grants`), and its operator or the admin team can
end it from the card (End now). See
[Native browser sessions](docs/ARCHITECTURE.md#native-browser-sessions) for setup and operator steps.

Use it for a new version of `@ai-ecoverse/slicc-kernel`, or for a new image, layer or program
(`scripts/computer-images.mjs`): Node's tests cannot run the kernel. `npm run computer:check`
([scripts/dev-computer/check.mjs](scripts/dev-computer/check.mjs)) starts it on a free port and
checks what they cannot: every program of every image, that the shell refuses every change
to the uploads with an exit code and an error, and read them, and what the model reads of a long
output through the agent's bash tool (`tool`). Add a check for a program you add. `npm run computer:check -- http://localhost:8788` checks a computer that is running
already. `cf dev` runs the whole Worker with its own local bucket, which
`node scripts/computer-images.mjs --upload --local` fills.

Local workerd does not hold a computer to Cloudflare's limits (128 MB per Dynamic Worker,
module sizes, 10 Dynamic Workers at once), so on a push to any branch but main that changes
the computer, [.github/workflows/computer-stage.yml](.github/workflows/computer-stage.yml)
deploys the same computer to Cloudflare as `helix-opspile-computer-stage` (`wrangler deploy --env stage`, buckets
`helix-opspile-computer-stage-images` and `-files`, made by the workflow), puts the images into
its bucket and runs the same checks there. That Worker is a shell on the internet: it answers
only with the secret `COMPUTER_TOKEN` in `x-opspile-computer-token`, which each run makes and
replaces with an unknown one when it ends. It also gets the run's own `GITHUB_TOKEN` (read-only,
revoked by GitHub when the job ends, deleted from the Worker by the run) as its secret
`GITHUB_TOKEN`, which the computer's gateway puts into git's requests to github.com only, as it
does a team's secrets: git's checks clone as the run, not anonymously from Cloudflare's shared
addresses, which GitHub limits (429). After the checks the run measures what an agent of the
slicc image costs with the image cache (`--measure`; the workflow's `measure` input tries other
sizes) into its summary. It needs the repository's `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`, as the deploy does. The check waits for the Worker just deployed to
answer (two minutes at most), and tries a request again, with a bounded backoff, when the
network fails it or it answers 403 (the old token, while the deploy spreads), 429, or a 5xx of
Cloudflare's own (502–504, 520–530); never the Worker's 500, nor a command that ran and failed,
so a broken program still fails the job. Each attempt of a run checks on computers of its own,
named by the run and its attempt (`runOf` in check.mjs), so a rerun of a failed attempt starts
from computers where nothing has run yet, as the first did. What changes the computer is the
workflow's `paths`: itself, `package.json` and its lock (the kernel, the images' programs),
`scripts/computer-images.mjs`, `scripts/dev-computer/`, and every file of `src/` the Worker
imports; `test/computer-stage-paths.test.js` fails when an import is missing from them, or a
file is there that the Worker does not import, and names it.

### Try the renderer Worker

`npm run graphviz:dev` runs the renderer Worker
([src/graphviz/worker.js](src/graphviz/worker.js)) in local workerd, with the `graphviz` image
(dot, from `@ai-ecoverse/wasm-graphviz`) in a local bucket, as `npm run computer:dev` runs a
computer. `npm run graphviz:check` draws every figure of the FMC gallery through it and checks
that it draws what viz-js does in the page. `GRAPHVIZ_ORIGIN` points `npm run ui:dev` at it, so the
editor's diagrams are drawn on the server, as in production:

```sh
npm run graphviz:dev    # http://localhost:8789
curl localhost:8789/render -d '{"dot":"digraph { a -> b }"}'
curl localhost:8789/layout -d '{"dot":"digraph { a -> b }","format":"svg","engine":"neato"}'
npm run graphviz:check -- http://localhost:8789
GRAPHVIZ_ORIGIN=http://localhost:8789 npm run ui:dev
```

### Measure the inbox

`node scripts/dev-ui.mjs --big --no-sim --latency=400` serves a prod-sized fake inbox (some 250
threads from forty invented customers, a quarter of them 50–150 messages long) and makes every
`/api` answer wait 400 ms, as production's do. `node scripts/perf-ui.mjs` then drives a headless
Chrome over it with the CPU four times slower and prints the web vitals: load (LCP, time to a
usable list, long tasks), INP of the everyday interactions (opening threads, j/k, filters,
unread only, typing, @-mentions, profile cards, switching views), CLS, and what a live update
costs (`--runs=5`, `--origin=…`, `--profile[=step]`, `--trace=step`). Fake data only: it refuses
any origin but localhost. What it clicks is in `scripts/perf-ui-hooks.mjs`, and
`test/perf-ui.test.js` fails when the page stops writing one of those hooks.

To point the preview at production instead, sign in to the inbox in Chrome with remote
debugging on, then run `npm run ui:session -- <inbox origin>` (`--cdp http://127.0.0.1:<port>`
where its port is not 9222). It copies the Access
session cookie into `.dev-ui-session.json` (gitignored, never printed), and the preview switches
to the production API, read-only: writes are refused and the page's banner says so. Delete the
file, or run `npm run ui:session -- --clear`, to go back to fake data.

### Real user monitoring

Every page, the inbox's and the portal's, reports to Adobe's real user monitoring
([RUM](https://github.com/adobe/helix-rum-js), the one Edge Delivery sites use): `rum.js`, the
last script of each page, is `src/ui-rum.js` with `@adobe/helix-rum-js`, which picks one page
view in ten and loads the RUM enhancer for it from `rum.hlx.page`. The enhancer reports the
page's load, its web vitals (LCP, INP, CLS), errors, clicks, the media it shows and the `/api`
calls it makes, without cookies, and is pinned to the version of the
`@adobe/helix-rum-enhancer` devDependency with its subresource integrity (`rumEnhancer` in
`scripts/ui-markdown.mjs`): a new enhancer comes with a bump of it. Every "the inbox is busy"
(a 503 with `Retry-After`, D1 overloaded) is an error of the page too, `InboxBusy` with the
request's method and path (`… is busy again: …` for a read turned away a second time), raised
at the top level where RUM hears errors (`reportBusy` in `ui/app.js`), so RUM counts how often
it happens.

What it sends is cleaned in the browser first (`clean` in `src/ui-rum.js`), because the pages
show customers: a URL of the page's own origin keeps its path only, with what names a team, a
customer, a thread, a file or a channel in it a placeholder (`route` in `src/address.js`:
`/inbox/@:team/slack/:customer/:thread`; see "Addresses"), the page's own address in every
ping too (`guardBeacon`: helix-rum-js and the enhancer write it themselves), a link elsewhere is reduced to
its platform's origin (`https://slack.com`, `https://github.com`, … `PLATFORMS`) or to
`external`, and a click on an element with nothing to name it by is `text`, not the ten
characters of it the enhancer would send. `npm run ui:dev` and `npm run portal:dev` report
nothing unless asked with `?rum=on`, which also reports every page view on a deployed page; the
pings show in the console (debug level) and the network tab, `POST` to `rum.hlx.page`.

### Train the team order

Within a status, a team's inbox is ordered by the model in `ui/rank.js`: boosted trees (150
trees of depth 3, some 20 KB) over some fifty features of a thread, computed in the browser from the inbox entry (how long since the
last message, whether it waits on us, a customer's first message nobody at Adobe has answered,
Clef's urgency and resolved, a staff ✅, the kind, unseen by Adobe, reactions, what the last
message asks, …), in log-odds of "the team should turn to this one first". It is a
Bradley–Terry model whose strength is that score, learned from games of three kinds:

- **Judges.** A sample of threads (`pull`), paired in an Elo tournament where Clef says which
  comes first (`duel`); Haiku and Sonnet judge some of the pairs (`llm`), and you judge some
  (`judge`). Each pair is decided by the highest of those who judged it: you, then Sonnet, then
  Haiku, then Clef.
- **Picks.** When someone opens a thread by clicking it in the list, the inbox sends the threads
  on screen then, their places and their features to `POST /api/rank/pick` (table
  `rank_events`; not while viewing as someone else or searching; only in your own views, of a
  thread that exists), with each one's status pile. The cron deletes picks older than 90 days (`RANK_EVENTS_DAYS` in
  `src/rankevents.js`): by then the weekly training has fetched them into `.rank/events.jsonl`. The clicked thread wins over
  each of them: fully over those above it, less over those below it, which may not have been
  looked at. The model orders threads within a pile, so a pick only wins over the others of its
  pile (picks recorded before the piles were sent: over all of them).
- **Replies.** When the same person answers several customers on the same day, the customer
  answered sooner wins over the one answered later, each thread as it was when its customer
  wrote.

Each source is a share of the training (`DEFAULT_SHARES` in `scripts/rank-combo.mjs`: picks
30%, replies 20%, Sonnet 20%, you 15%, Clef 10%, Haiku 5%; a source without games gives its share
to the others), so Clef's thousands of games do not drown out the rest, and what the teams do
weighs more than what anyone says. The steps, each
reading what the ones before wrote into `.rank/` (gitignored; it holds production threads, so
it stays on your machine):

1. `npm run rank -- pull [--n all] [--alerts 0.1]` takes the threads of your teams' inboxes and
   your personal view (for the admin team, every team's, read as one of its members), with their
   messages, from the production API, read-only, with the session `npm run ui:session` copied.
   Alerts are a tenth of the sample. The sample before, and what was judged on it, moves to
   `.rank/<when it was pulled>/`, and is still trained on.
2. `npm run rank -- labels` fetches today's kind of every thread trained on, into
   `.rank/labels.json`. The training uses it instead of the kind a thread had when it was pulled
   or picked: a kind is a thread's subject, and when what the kinds mean changes (`people` and
   `meeting` split off `access` and `other`), the judgements and picks made before stay good.
   Run it after a relabel (`node scripts/replay.mjs --mode prod --relabel`); `weekly` runs it.
3. `npm run rank -- duel [--rounds 12]` plays the tournament with Swiss pairings: Clef reads
   two threads (their messages and what the inbox shows of them) and the team's policy
   (`POLICY` in `scripts/rank-lib.mjs`), and says which comes first, asked both ways round. More
   rounds add to the games played; changing what Clef is shown (`PROMPT_VERSION`) asks again.
   It calls Workers AI with `CLOUDFLARE_ACCOUNT_ID` (the Worker's account) and
   `CLOUDFLARE_API_TOKEN`, or the token of `wrangler login`.
4. `npm run rank -- llm [--judges haiku,sonnet] [--pairs 200]` has Claude models (on Bedrock,
   with a Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`, in `AWS_REGION`) judge the same games
   as Clef, shown the same, asked both ways round, with a sentence of why: the pairs you judged,
   then `--pairs` more. `--judges name=<model id>` adds others.
5. `npm run rank -- judge [--port 8796]` shows two threads of Clef's games side by side in the
   browser, and you pick the one the team should turn to first (← →, ↓ for "same", `s` to skip,
   `u` to undo). Then it shows what Clef, the Claude judges (with their reasons), the model and
   the old score said, and how often each agrees with you so far (Clef's also by how sure it
   was, and where asking it the other way round changed its mind). It can show any pair, pairs
   where one or both threads are still pending, the ones Clef was unsure of, or where the model
   and Clef, or the model and the old score, disagree; "Blind" hides the answers. Your answers
   go to `.rank/human.jsonl`. It follows a new sample by itself.
6. `npm run rank -- events` fetches the picks recorded since the last time
   (`GET /api/rank/events`, admin team) into `.rank/events.jsonl`.
   `npm run rank -- experts` does the same for the expert finder's lists and what was done
   with them (`GET /api/experts/events`) into `.rank/expert-events.jsonl`, for a better finder
   to be trained on later; `weekly` runs both.
7. `npm run rank -- train [--model boost|linear] [--trees 150] [--depth 3] [--shares click=0.3,…|counts]
   [--weights …] [--without a,b] [--dry-run]` fits the model on all samples, picks and replies, prints how often the model
   picks the winner of each source's games about a thread it was not trained on (five folds by
   thread: no game with a held-out thread is trained on, whatever its source), next to the hand-made score it replaces (`classicScore` in `ui/inbox.js`), and how
   often each judge agrees with you, and writes the model into `ui/rank.js` (between
   `// MODEL:` and `// END MODEL`). A feature seen in fewer than `--min-support` threads is not
   learned, and the policy's signs (`SIGNS` in `scripts/rank-combo.mjs`: resolved lowers a
   thread; waiting on us, urgency, unseen by Adobe and a first message nobody answered raise
   it) are
   kept: the trees are monotone in them (a split on such a feature must order its leaves so, as
   XGBoost's monotone constraints do); in a linear model (`--model linear`, L2 `--l2 30`) a
   weight the games would turn the other way is held at 0, and the training says which.
   `--without` leaves features out, to see what they are worth.
   Only feature names, thresholds and numbers are committed. A tree is `[feature, threshold,
   left, right]` or a leaf: the browser walks them (some 4 µs a thread), and D1 could as nested
   `CASE` expressions.
8. `npm run rank -- compare [--trees 150] [--depth 3]` puts the linear model next to boosted
   trees and a random forest (`scripts/rank-trees.mjs`, learned from the same games with the same
   pairwise loss), on the same folds: held-out accuracy per source, log loss, size and the time
   to score a thread.
9. `npm run rank -- weekly [--pr]` does it all once a week: a fresh session from the signed-in
   browser, the picks, a new sample, today's kinds, the tournament, the Claude judges on part of
   it, then the training; with `--pr`, the new weights go to a pull request against main (from a worktree of
   it, and only when main computes the same features). A bb automation runs it on Mondays.
10. `npm run rank -- behavior` looks at what the teams do instead: for every thread of the
   sample, whether someone on its team opened it in the inbox and how many read it, and for
   every time a customer wrote, whether and how soon Adobe answered; by kind, urgency, who has
   the next move, size, age, platform, team, and what the message says (a question, alarm words,
   thanks, its length, the time and day), with the odds of an answer within a day from a
   logistic regression, and how well the model, Clef's ratings and the old score pick the threads
   that were opened. It writes `.rank/behavior.md`.

A feature is added in `features()` of `ui/rank.js`, which the browser, the picks and the
training all run; train again after changing one. Picks keep the features they were sent with,
so a new feature is learned from picks only once the inbox computes it. `Rank.explain(entry)`
in the console lists what makes up a thread's score. Without a model (`const MODEL = null`) the
inbox orders by `classicScore`.

### Check the wait estimate

The [customer portal](#customer-portal) tells a customer how long Adobe usually takes to
answer, from the wait model (`src/wait-model.js`, docs/ARCHITECTURE.md, "Listening and the next
answer"). Before changing the model, see that it still beats one number for everyone:

```sh
npm run response:waits -- --database <D1 id> [--profile <cf profile>] [--days 28]
```

It reads the last 180 days' conversations from production, read-only (`cf d1 query`), walks
forward a day at a time over the last `--days`, estimating each wait from what was known
before it, and prints counts and errors only, no message and no name. The error is on the log
of the minutes, so 0.7 is about a factor of two.

### Measure Clef against another

The Worker's Clef (`CLEF` and `CLEF_MODEL` in src/label.js) beside another (`--a`, the first
Clef by default), on the same threads of a database and pile 2, read-only:

```sh
npm run clef:measure -- <D1 id> --bucket <pile 2's bucket> [--profile <cf profile>] \
  [--a clef] [--threads 40] [--cuts 60] [--screen 0] [--days 30] \
  [--roots 0 --roots-index <VECTORS index>] [--details <a file of your own>]
```

`--threads` threads are labeled again by `labelThread` itself, every Clef call it makes asked of
both models with the same input (Clairic and the title model are not asked); per kind of question
it prints how often the two agree at the threshold the code reads it at, and at which threshold
the other would say yes as often. `--cuts` places in customers' threads where the other side
posted next are asked who has to act next, the one who did being the truth. `--screen` customers'
messages from those threads and a few made-up ones are screened for prompt injection as the
agents' deliveries do. `--roots` roots are re-threaded once with each model as they arrived (no
reply of their own yet), and whether somebody answered one in its own platform thread since tells
a new topic. Label reviews are asked again too. It prints counts, shares and times only, sends no
write, and with `--details` writes what the two disagreed on, with the text they read, to that
file for a person to read (make it with mktemp, delete it after, never commit it). The scripts
below that ask Clef take `--model clef` to ask the first Clef instead.

### Measure the thread links

How many partner threads get a customer, and how surely (src/threadlinks.js, docs/ARCHITECTURE.md,
"Thread links"), on a database, read-only:

```sh
STAFF_DOMAINS=<Adobe's mail domains> npm run partners:threads -- <D1 id> [--profile <cf profile>] \
  [--clef <n> --bucket <pile 2's bucket>]
```

It finds the customers each partner works for as src/orgpartners.js does (without Clef, so its
candidates stand for the likely ones), scores every partner thread from its facts, channel name and
title, and counts the customers' threads a partner's people post in. With `--clef`, it measures n of
the last 90 days' partner threads as the link job does, their messages read from pile 2 and Clef
asked through `cf ai run`. It prints counts only, no message and no name, and sends no write.

What the facts two threads share would link, weighed by how rare they are (src/factweights.js), across
customers and as partner hints:

```sh
STAFF_DOMAINS=<Adobe's mail domains> npm run facts:links -- <D1 id> [--profile <cf profile>] \
  [--days <n>] [--vectors <CONTENT index>] [--clef <n> --bucket <pile 2's bucket>]
```

It reads the facts as the link job does, finds for every customer's thread the other customers'
threads active within `--days` (`FACTS_DAYS`) that share specific facts, takes out what a partner of
both explains, and counts the rest; with `--vectors` it compares their thread vectors
(`cf vectorize get-by-ids`), with `--clef` it asks n of them as the job does. It then counts the
partner pairs with a `facts` signal and the hints for the admin team. It prints counts and the
shapes of values (`aemcs_env pN-eN`, a pull request of an Adobe repository), never a name or a
customer's value, and sends no write.

Which areas, topics and technologies the weekly cron would split, and into how many parts
(src/topicsplit.js `planSplits`), on the newest cron map and the one before it:

```sh
npm run topics:splits -- <D1 id> --vectors <CONTENT index> [--map <id>] [--profile <cf profile>] \
  [--cache "$(mktemp -d)"] [--seeds <n>] [--tech <n>]
```

It reads the maps' threads (their keys, customers and last messages), `thread_areas`,
`thread_tech.about` and the threads' vectors (`cf vectorize get-by-ids`), splits each path as the
cron does, and prints per path its threads, share, cohesion, reasons, parts (threads and customers
each, and whether the map before had it too) and what each number of parts did. Paths, technology
ids and counts only, never a thread, a title or a customer; it sends no write. `--cache` keeps the
vectors between runs: delete the directory after.

### Score the product labels

The technologies a thread involves come from three pipelines: Clef's tech questions and the
extraction rules' detections (`labels.tech`, `thread_tech`), and the products Clairic names
(`product` facts, matched to the tech stack by src/products.js `coveredBy`; docs/ARCHITECTURE.md,
"Labels and facts"), which Clairic is no longer asked for: what is left of them scores as it
is. `scripts/truth.mjs` scores them against about 150 channel threads marked by hand. The set is kept in `.truth/`, which is never committed (`.gitignore`): it has thread
titles, customers and the marks.

```sh
npm run truth -- sample --database <D1 id> [--profile <cf profile>] [--n 150] [--seed truth-1]
npm run truth -- score --database <D1 id> [--profile <cf profile>] [--json]
npm run truth -- review --database <D1 id> --origin <inbox origin> [--out file.html]
```

- `sample` draws the threads into `.truth/sample.json`: channel threads of three messages or
  more, filed under a team, not `meeting` or `people`, split over the teams and, within a team,
  over the layer of what Clef and the rules saw (the rarest of a thread's layers, or `none`),
  both by the square root of their size, seeded, at most a tenth from one customer. It keeps
  the population it drew from, so `--from .truth/sample.json` draws the same threads again
  whatever changed in production since; `--before` leaves out the threads that started later.
- `.truth/marks.json` is written by hand: per thread, every entry of the tech stack it involves
  as `uses` (the thread shows the customer uses it) or `about` (the question, the problem or
  the work concerns it, which implies `uses`), the products no entry covers (`missing`, the
  vendor's product name), the parts the customer built (`own`) and a `note`:
  `{ "threads": { "<thread>": { "tech": { "eds": "about" }, "missing": [{ "name": "…" }], "own": [], "note": "" } } }`.
- `score` prints, per pipeline (and their union), the precision and recall of `uses` and of
  `about`, over all marked threads and over those Clef was asked about (a label from before
  migration 0059 has no `labels.tech`), per entry and overall (micro and macro), the hub share
  (the share of the threads that name each entry), and the long-tail recall (of the `missing`
  names, how many each pipeline names in that thread). A pipeline that does not tell `about`
  apart is scored with its `uses`. Ids are read through `tech_moves` where the table exists, so
  the marks' ids from before a catalog move score against labels from after it. `--json` also
  writes `.truth/score-<date>.json`.
- `review` writes `.truth/review.html`, one page with no dependencies: per thread its title
  (a link into the inbox), team, customer and layer, the marks with controls to change them,
  and what Clef and Clairic said. It exports the corrected marks as JSON (a download, else the
  clipboard, else a text box), in the format of `marks.json`.

### Discover signal feeds in the knowledge bases

Add `signals` to a Product, Product Area or Site's YAML frontmatter, in the editor or with
`kb_write`. Use only public addresses without credentials. For example:

```yaml
signals:
  - kind: statuspage
    url: https://status.example.org/
  - kind: rss
    url: https://example.org/releases.atom
```

These are references by default. To request polling of a new feed, a manager can add
`monitor: true` beside its `url`, or ask the knowledge base's agent to do so. The next sweep
checks the endpoint before creating a source. An existing subscription in another scope is not
copied. Remove the last monitor to retire a KB-managed feed after one day. The Signals card
links to its KB pages; use Turn off there to pause it right away. Manual sources and alert
channels are still managed on the card, independently of KB edits. The admin team's
`GET /api/signals/discovery` compares the last good snapshots to configured feeds. Check
`indexed` against `total` and `issues` before treating `unreferenced` as a complete list.
The agent's default signal query and individual hunch views put relevant feeds first. The
`why` field says what matched, such as a thread product or customer stack, not what caused an
incident. Explicit SQL keeps its own ordering. See
[Signal references](docs/ARCHITECTURE.md#signal-references)
for ranking rules and adding a feed kind.

### Bootstrap the teams' catalogs

The teams' catalogs (`products/` of their knowledge bases, docs/ARCHITECTURE.md "Labels and
facts") start from the tech stack that D1 has: `scripts/catalog-bootstrap.mjs` writes each
technology as a file at the path that will be its id, in the knowledge base of the team that
supports it (`PLACES` in `scripts/catalog-bootstrap-lib.mjs`; the admin team's otherwise). Each
file lists its D1 id in `moved_from`, so the compile rewrites what D1 stores under the old id
once. It reads production and writes nothing there.

```sh
npm run catalog:bootstrap -- --database <D1 id> --out <dir> [--profile <cf profile>]
```

It writes the files under `<dir>/<team>/`, and `<dir>/changes.json` (`[{ repo, path, content }]`,
one file each, as the agents' API takes them). It prints what each technology
becomes and any field the compile would change. Applying them is a write to production: an
admin writes them through the agents' API, one file at a time, so that each write compiles.

### Agents in the browser (WebMCP)

The inbox registers [WebMCP](https://developer.chrome.com/docs/ai/webmcp) tools, so an agent
in the browser (Gemini in Chrome, an extension) can work the inbox through the same UI as the
person signed in, instead of clicking through the DOM. Every tool changes what is on screen
(filters, the open thread, the reply box) and every write goes through the same endpoints as
a click, as that person. A read-only "view as" refuses writes.

| Tool | What |
| --- | --- |
| `get_inbox_state` | Viewer, team, filters, open thread, and counts per filter value |
| `filter_threads` | Set filters (and values to exclude), sort and team |
| `list_threads` | The threads shown, most relevant first |
| `search_threads` | Search on screen, as the search box does; the results, best match first, with the message that matched, and the knowledge bases' entries about it (`knowledge`) |
| `open_thread` | Open a thread (marks it read) and return its latest messages, whole; past 40,000 characters together, the longest are cut to the same length and marked `truncated` |
| `draft_reply` | Put a reply in the reply box for the person to send (in this browser only) |
| `post_draft` | Save a reply as the thread's shared draft, for the team (`base`: the draft it replaces; `sources`: what it rests on, which only the team sees) |
| `post_as_user` | Post a reply as the person |
| `post_as_bot` | Post a reply as the opspile app, where the channel lets the app post |
| `react_to_message` | Add or take off a reaction |
| `delete_message` | Delete a message you sent (as yourself or as the app), after asking you in the page |
| `resolve_thread` | ✅ on the first message, or take it off again |

Tool output that carries message text or titles is marked `untrustedContentHint`, and
`post_as_user`, `post_as_bot` and `delete_message` are marked `consequentialHint`. To try them, turn on
`chrome://flags/#enable-webmcp-testing` and open the inbox (`npm run ui:dev` works) with the
[Model Context Tool Inspector](https://chromewebstore.google.com/detail/model-context-tool-inspec/gbpdfapgefenggkahomfgkhfehlcenpd)
extension.

### Talk (voice, a demo)

`/talk` opens the inbox with Talk's panel (`ui/talk.js`). Start asks for the microphone and
connects the page straight to [Grok Voice](https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech),
xAI's speech-to-speech model, with a client secret the Worker mints for that one connection
(`POST /api/talk`, `XAI_API_KEY`). The model gets the inbox's WebMCP tools (the table above)
and calls them in the page, as the person signed in: the filters and the open thread change on
screen, and `post_as_user`, `post_as_bot` and `delete_message` ask the person on the page
before they act, as they do for any agent. Speaking over the model stops it. What the person
says, what the model answers and the tools it calls scroll by in the panel. Audio goes between
the browser and xAI only. No transcript is kept.

Grok Voice is billed to the xAI account of the key, per audio minute. It is also in Workers AI's
catalog (`xai/grok-voice`), billed through AI Gateway's unified billing, which needs prepaid
credits on the account. `npm run ui:dev` with `XAI_API_KEY` in its environment talks to Grok
Voice for real, over the fake data.

### Develop and deploy

**CI** ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs lint, tests and a build
check on every pull request. A push to `main` applies the D1 migrations and deploys
`helix-opspile-prod`, one deploy at a time (`deploy-prod`). The deploys run in the order their
runs' tests finish, not that of their commits, so every one waits its turn (`queue: max`), and
only the run of `main`'s head deploys. An older commit's run skips its deploy: the newer
commit's own run comes after it, and the older commit would roll production back
(docs/models/DeployOrder.tla). To deploy again (a changed secret), re-run the deploy of
`main`'s newest run; to roll back, revert on `main`. It authenticates with the repository
secrets `CLOUDFLARE_API_TOKEN` (an account token scoped to Workers scripts, R2, Queues, D1,
Artifacts and Workers Observability; it expires after a year) and `CLOUDFLARE_ACCOUNT_ID`, and
reads the plain-text vars from the secrets of the same name. Migrations must be additive,
because they run before the new code is live.

**Migrations** (`migrations/`, `portal/migrations/`, `signals/migrations/`) are named by the UTC
time they were made: `npm run migration -- <name>` (`--portal` or `--signals` for the other two
databases) writes `<YYYYMMDDHHMMSS>_<name>.sql`, so branches never pick the same number. The
older ones keep their `0001_` to `0171_`, which sort first. `cf d1 migrations apply` records
each migration it ran by its file name, and runs every file it has not recorded, by number and
then name (scripts/migrationfiles.mjs). So a merged migration is never renamed (production
would run it again) nor changed (a new database would run what production did not). A branch's
migration can also sort before one that merged after the branch was made: production runs it
after that one, the tests and `ui:dev` before it. CI's `test` job runs
`npm run migration -- --check <base>`, which refuses a merged migration renamed, changed or
gone, and a new one that sorts before one of the base's and shares a table with it that either
writes. `npm run migration -- --restamp <file>` gives an unmerged one the time now. Tests find
a migration by its name, not its number: `migration('tool_defaults')` and
`d1({ before: 'tool_defaults' })` in test/d1.js.

**D1 read replication** is a setting of the database, not of the deploy: `cf d1 update <database
id> --read-replication-mode auto` (or the dashboard's D1 settings) turns it on, `disabled` off.
The inbox's reads (`GET /api/*`) then run at the nearest copy of the database, in a D1 session
that starts from the bookmark the page sends (`x-d1-bookmark`, src/d1session.js); everything
else (writes, the queue, the crons but for the partner pairs' scans, the Durable Objects) still
goes to the primary. With it off,
the sessions are the primary's and nothing changes, so the code may deploy before it is on. Once
it is on, set `D1_READ_REPLICAS=1` (a repository secret, for CI's deploy), so the rooms' events
carry the bookmark that keeps the reloads they set off up to date, and those scans read a copy.

**Pull requests merge through a merge queue** (a ruleset on `main`): `gh pr merge --auto`
puts one in line, and it merges once CI's `test` and the AI review's `ai-review / review` have
passed, on the pull request and again on the queue's merge of it with `main`. Both workflows
run on `merge_group` for that, where the review passes without reviewing again.

**At least one commit of a pull request is a conventional commit** (`feat: …`, `fix(kb): …`;
.github/workflows/conventional-commits.yml), or the check `conventional-commits` fails: a pull
request without one is not released. On `merge_group` it passes, as the pull request passed it.

To deploy by hand instead: deploys go through the new Cloudflare CLI,
[`cf`](https://developers.cloudflare.com/cf/), which reads `cloudflare.config.ts` (`--mode
prod` or `--mode stage` selects the Worker; the [customer portal](#customer-portal)'s Worker
has its own in `portal/`, which CI builds but does not deploy). `cf deploy` and `cf dev` also build the pages'
addresses, the inbox's markdown bundle, the knowledge-base editor's text field, the code highlighter's, the stack renderer's and
three.js (`src/ui-address.bundle.js`, `src/ui-markdown.bundle.js`, `src/ui-editor.bundle.js`, `src/ui-highlight.bundle.js`,
`src/ui-fmc.bundle.js` and `src/ui-three.bundle.js`, not committed; `npm run build` by hand). The images of the agents' computers on the SLICC kernel
are not part of the Worker: after the first deploy, and whenever
[scripts/computer-images.mjs](scripts/computer-images.mjs) or a package it uses changes,
`npm run computer:images -- --mode prod` uploads what is new to the `IMAGES` bucket.

```sh
npm install
npm run lint
cf auth create <profile> && cf auth activate <profile>  # once, for the target account
printf 'MS_CLIENT_ID=…\nMS_TENANT_ID=…\nPUBLIC_ORIGIN=https://…\nSTAFF_DOMAINS=…\n' > .env
npm run deploy:prod                                    # or deploy:stage
```

`cf` has no `keep_vars`: the plain-text vars are part of every deploy, so the config reads them
from the environment or `.env` and refuses to deploy without them. Secrets are declared by
name only; `cf deploy` checks that they exist on the Worker and keeps their values. `cf`
cannot set a single secret yet, so use
`npx wrangler secret put SLACK_BOT_TOKEN --name helix-opspile-prod`, or pass
`--secrets-file` to `cf deploy` (required for the first deploy of a new Worker). For
`cf dev`, put the bindings in an uncommitted `.dev.vars`.
