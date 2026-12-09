# AGENTS.md

Guidance for coding agents working on helix-opspile.

## What this is

An ops inbox fed from Slack, Microsoft Teams and Discord, and from its own customer portal (a
second Worker, for customers who can use none of the three), running on Cloudflare (Workers, R2,
Queues, D1/Durable Objects). Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before
changing anything: it defines the four piles and the on-disk layout of pile 2. **Clef**, in
code and docs, is the decision model that labels threads and channels.

## Rules

- **This repository is public.** Never commit message content, channel or team names,
  customer names, account ids, tenant ids, app ids or tokens — not in code, fixtures,
  docs, issues, commit messages or screenshots. Identifiers live in Worker bindings.
- Credentials are Worker secrets; plain ids are Worker vars. Both are listed in the
  README's "Bindings" section — keep that list current when you add one.
- Entra client-credentials token redemption only works server-side (from the Worker);
  a browser-origin request fails with AADSTS9002326.
- Code style is `@adobe/eslint-config-helix` (`npm run lint`), ES modules, 2-space indent,
  max line length 100.
- **A change ends in a pull request:** once it is done and tested, commit it to a branch, push,
  and open a PR (`gh pr create`), unless you were told not to. A change to the pages gets
  screenshots in it ("Debugging", below).

## Non-obvious code

- `ui/*.html` name their scripts (`<script type="module" src="inbox.js"></script>`), and
  `src/page.js` inlines them where the page is served. Never write a script into a page
  (`test/ui-scripts.test.js` fails on one). A file a page names goes into its Worker's map
  too, `SCRIPTS` in `src/pages.js` (`PORTAL_SCRIPTS` in `src/portal/pages.js`), which build
  the pages as the Worker loads: without it the Worker does not start
  (`test/ui-pages.test.js` builds them from those maps). `ui/app.js` is every page's script. It
  fetches `/api/*` without following redirects: a redirect is Cloudflare Access's sign-in, so
  the page shows "Sign in again" instead of "Failed to fetch" (`POST /__dev/signout` in
  `npm run ui:dev` shows it).
- People see this product as **Enterprise Support** ("the inbox" in a sentence), with the
  Adobe icon; the bots post under their own names per platform, so the pages call them "the
  bot". `opspile` stays the code name: the repository, identifiers, agent prompts, the MCP
  server, and messages about how a deployment is set up.
- The header is every page's too: its styles in `ui/spectrum.css` and `ui/header.js`, the global
  `Header`: the switch between the pages, which keeps where each page was left in the browser
  tab, and you with your menu. Change it there, not in a page.
- **Every page's address is written and read by `src/address.js`** (README, "Addresses"; the
  pages' global `Address`, `address.js`, bundled from `src/ui-address.js`), and so are the links
  the Worker writes to them and the routes it serves them at (`pageOf`). What a page shows is in
  the path, from the largest to the smallest (whose inbox, `@me` or `@<team>`, so no team is
  `me`; the thread's platform, customer and key; a team or customer under `/inbox/admin`, a
  section, a file); what narrows it and what the Worker is asked for in the query (filters, the
  search, `as`); what is open on the page and nothing else needs in the fragment (where the open
  thread is read, `#at=` and `#m=`; `#compose`, `#open=`). Never build an address by hand: a new
  page, part or parameter goes there, with its `read…`, and an address it replaces into its
  `legacy…`, which the Workers redirect. A change of what is shown is `pushState`, settling the
  address of what is on screen `replaceState`. Real user monitoring reports a path through
  `route` there: a new segment that names someone or something gets a placeholder in it.
- **The sidebar of Teams, Customers and Topics is one** (`ui/sidenav.js`, the global `SideNav`;
  its styles "the sidebar" in `ui/spectrum.css`): one-line rows of one height, ranked by activity
  (`recent`, the threads active in the last 30 days, `src/listactivity.js`) unless its footer's
  sort asks for names, and its filter on the footer's left. `ui/admin.js` and `ui/topics.js` draw
  their rows with it: change it there.
- **What waits in Teams and Customers is one sidebar row, Review** (`ui/review.js`, the global
  `Review`; "review" in `ui/admin.js`): its page has a tab per queue (unassigned channels,
  duplicates, likely partners, partner domains; suggested teams), each an address of its own
  (`/inbox/admin/customers/_review/<queue>`, src/address.js). The
  row is drawn from the first paint, or not at all (`Review.shown`), and what loads later changes
  its count only: nothing is ever added above the rows of a list once it is drawn
  (`test/ui-review.test.js`). A new queue is a tab there, never a section of the sidebar.
- **The pages are Spectrum 2** (README, "Spectrum 2"), and their styles are all in
  `ui/spectrum.css` (every page's: the base, the header, the shared look) and
  `ui/spectrum-<page>.css` (the page's layout, then its look), which the pages link. A page
  has no `<style>` and the scripts write no static `style=""`: add a class and its rule there,
  with Spectrum 2 tokens (`var(--spectrum-…)`) only, no raw colors, lengths or durations
  (`test/ui-spectrum.test.js`); `spectrum-tokens.css` is built from what they use.
- **The customer portal is a second Worker in this repository**, not part of the inbox's:
  `src/portal/` (its entry `src/portal/worker.js`), its page `ui/portal.html`, `ui/portal.js` and
  `ui/spectrum-portal.css` (Spectrum 2 and `ui/app.js` as every page, but its own header: not
  `ui/header.js`, which is the staff's), its own D1 schema in `portal/migrations`, and its own
  `portal/cloudflare.config.ts` (`npm run deploy:portal:test`, as the renderer Worker's in
  `graphviz/`). To the inbox it is a
  platform, the source `portal` (`src/portalsource.js`, `src/portalrequests.js`). Neither Worker
  reads the other's database: they talk through the two entrypoints only (`PortalSource` in
  `src/portalentry.js`, `PortalPlatform` in `src/portal/worker.js`), and those two files are the
  only ones of them that import `cloudflare:workers`, so the rest stays testable in Node.
  `src/portal/ids.js` is the one file both import. What a customer sees is never a team's or
  another customer's: standalone portal API calls start from the signed-in mail address's domain.
  The service-only integration starts from a verified host, enrolled tenant and subject instead
  ([docs/PORTAL-INTEGRATION.md](docs/PORTAL-INTEGRATION.md)); its managed lobbies are never
  accessible by signing in with email.
  `npm run portal:dev` previews it (README, "Customer portal"). What people upload there (files,
  pictures, logos) is served so that a browser runs none of it (`src/portal/files.js`,
  `openThreadFile` in `src/fileview.js`): keep it so, and never serve SVG or HTML inline.
- **The Portal page is the admin team's place for everything of the portal**, and a delegated
  app's for the managers of its team (`integration_hosts.team`, `portalScope` and `APP_ROUTES` in
  `src/portaladmin.js`: a new route of the page that is an app's goes there) (`/inbox/portal`,
  `ui/portaladmin.html`, `ui/portaladmin.js`, `ui/spectrum-portaladmin.css`; its API
  `src/portaladmin.js` beside the `portal/integration/*` routes of `src/admin.js`; in the portal
  `src/portal/integration-admin.js`): the apps, their organizations and members, what waits, and
  the record, `integration_log`, which only the portal database's triggers write (portal
  migration 0013). A new setting of a host, a channel or a member gets a trigger there, and its
  sentence in `sentence` of `ui/portaladmin.js`; a new write the inbox makes with no column that
  says who did it sets `integration_log_by` in its batch. `ui/portal.html` is the customer
  portal's own page, not this one.
- **A team's page and a customer's open at their overview** (`ui/team.js`, the global
  `TeamView`, from `src/teamprofile.js`; `ui/customer.js`, `CustomerView`, from
  `src/orgprofile.js`; both drawn with `ui/overview.js`, `Overview`, in
  `ui/spectrum-overview.css`): everyone's at Adobe, as the Topics page. A person's card there and
  their profile card in the inbox are drawn by one script, `ui/person.js` (the global `Person`),
  from the same person (`src/person.js`, `src/personsql.js`): change what both show there. What
  changes them is their second section, Manage (`own` in `ui/admin.js`, `/manage`): a team's
  managers' and the admin team's, a customer's the ops teams'.
- **The overviews are stored** (`profile_snapshots`; docs/ARCHITECTURE.md, "Stored overviews"):
  what was said is counted by the cron (`teamCore`, `orgCore`, src/profilerefresh.js), what people
  change is read on every view (`teamInputs`, `orgInputs`: a change there counts it again), and the
  knowledge base is drawn over them (`withTeamKb`, `withOrgKb`). A new number that people change
  goes into the inputs; one from the knowledge base into its `with…Kb`, never the stored part.
- **Teams and Customers read their sections ahead** (`cached` in `ui/admin.js`): the overview's
  and Manage's GETs go through it, are kept for a minute, and every change the page or the agent
  makes forgets them (docs/STATE-MACHINES.md, "Teams and Customers read ahead"). A new section's
  read goes through `cached` and into `warm`; a change through `call`, never `send`.
- **A team's and a customer's agent are sections of their pages** in Teams and Customers
  (`ui/admin.html`): `ui/agent.js` (the global `Agent`; thread agents, tools and MCP servers,
  extraction rules, the knowledge base and its editor) draws into the `#files` and `#editor`
  that `ui/admin.js` makes, which keeps the address (`/inbox/admin/teams/<team>/kb/<file>`). Before
  anything replaces what it shows, `ui/admin.js` awaits `Agent.leave()` (it saves, or asks). Its
  styles are `ui/spectrum-agent.css`, all under `.agent`. `/inbox/kb`, the page it was, redirects
  there.
  Beside every section of those pages is the knowledge base's sidebar (`ui/kbchat.js`, the global
  `KbChat`, in `ui/spectrum-kbchat.css`): whoever may read the knowledge base talks there to its
  knowledge-base agent (`kb:<team>:`, `kb::<org>`), in conversations of their own, each a session
  pinned to that knowledge base (`src/kbchat.js`, `src/agent/kbchat.js`), and it changes the
  knowledge base only for the people on its team (`mayWrite` in `src/kbaccess.js`, which also says
  who writes its files in the editor). Only those sessions read every thread and have the agent's
  switchable tools (`kbChatExtension` in `src/agent/tools.js`, `KB_AGENT_TOOLS` in
  `src/agent/agenttools.js`).
- **Following and muting is one component, `ui/follow.js`** (the global `Follow`, its look in
  `ui/spectrum.css`, `.fo`): whatever may be followed (a product, a topic, a customer, a person) gets
  `Follow.button({ kind, id, name })` wherever a page shows it, never a button of its own; for whoever
  manages a team it is a split button whose chevron picks who follows (you, or the team). A mute is
  always your own, and only of a customer. Every page sets it from `GET /api/follows` (or `/api/me`'s
  `follows`) and every change goes through `PUT /api/follows` (`src/following.js`); your menu's
  Following is its too. A page reacts to a change with `Follow.on`.
- `ui/writing.js` (the global `Writing`) is the markdown formatting of a text box and the keys
  that format, the inbox's and the portal's: change a shortcut there, not in either page. The
  portal's box is rich text (`ui/richtext.js`, the global `RichText`): it sends HTML, and
  `src/portal/richtext.js` makes the markdown a message is kept in, through `src/html.js`'s
  tree. Nothing but that markdown is stored or shown: never render what a box sent as HTML.
- What a customer is told of Adobe's side of a thread (`src/portalstatus.js`: how many listen,
  the typical wait, the agent at work, a draft) is a number or a yes, never who or what: no
  name, team, agent step or draft text goes to the portal. `src/wait-model.js` is the estimate;
  `npm run response:waits` checks it against production before it is changed.
- Generated files: `src/emoji.js` (from `scripts/emoji.mjs`, do not edit it by hand),
  `src/ui-address.bundle.js` (every page's `Address`, src/address.js), `src/ui-markdown.bundle.js`, `src/ui-editor.bundle.js` (CodeMirror, the knowledge-base
  editor's text field) and `src/ui-highlight.bundle.js` (@pierre/highlights, the code
  highlighter the Worker serves at `/inbox/highlight.js`) and `src/ui-fmc.bundle.js` (Graphviz
  and `src/fmc.js`, the stack drawing's renderer, at `/inbox/fmc.js`) and `src/ui-three.bundle.js`
  (three.js, the Topics page's map, at `/inbox/three.js`) and `src/ui-rum.bundle.js` (every
  page's real user monitoring, `rum.js`, below; all from `scripts/ui-markdown.mjs`, not
  committed), and
  `src/ui-spectrum.bundle.js` (Spectrum 2's tokens, from `@spectrum-css/tokens`, the same
  way). The `.wf-<kind>.ringed` masks at the end of `ui/spectrum-inbox.css` (a
  kind's icon inside an outline of its own shape) are written by `node scripts/wf-rings.mjs`,
  and committed: run it after changing `KIND_ICON` or a kind's icon. `npm run build` builds the bundles, and so do `npm test`, `npm run lint`,
  `npm run ui:dev`, `cf deploy` and `cf dev`. Run `npm ci` first in a fresh checkout; a new bb
  worktree has its packages from `.bb-env-setup.sh` (on a Mac, a clone of another checkout's with the same lockfile).
- `/api/*` and `/mcp` hold D1 reads (`all()`, `first()` of a `SELECT`) for a 0 ms timer and send
  those asked for together as one `db.batch` (`src/d1batch.js`): one D1 request instead of one
  each. Writes, `run()` and `raw()` go at once. A query that fails in a batch is asked again on
  its own, so only it fails; `Server-Timing` counts a batch as one call. When D1 is overloaded
  ("D1 DB is overloaded", a few seconds at a time), a read is instead asked again once, in its
  batch, 0.5–1.5 s later, and `/api/*` answers what still fails with 503 and `Retry-After`,
  which `ui/app.js` waits out once for a `GET`. A write is asked again only where it names what it
  started from, so that a second time changes nothing (a conditional write), as `insist` in
  src/agent/mcpoauth.js asks a refresh's. The thread agents' D1 asks a read again once so
  too, but batches nothing (`patientDatabase` in src/d1batch.js, `agentEnv` in
  src/agent/agentenv.js): a query goes when it is asked. Each `/api/*` request is one D1 session
  (src/d1session.js): with read replication on, a `GET` reads at the nearest copy, as new as the
  bookmark the page sends (`x-d1-bookmark`, kept by `ui/app.js`), and room events carry the
  primary's (src/notify.js). Wrap `env.DB` only in ways that pass `withSession` on, and that
  answer `UNDERLYING` (src/d1batch.js) with the binding under them: every request wraps it anew
  (COGS, timing, batching), and what an isolate keeps by the database is keyed by the binding.
- **A thread agent's system prompt has a short arm** while the prompt experiment runs
  (src/agent/shortprompt.js): a new section of the prompt goes into its `KEPT`, `SHORTENED` or
  `GUIDED` (`test/shortprompt.test.js` names one that is in none), and a tool whose rules are in a
  section into `TOOL_TOPICS`, so that `guide` finds them.
- `src/agent/stub.js` reaches the `ThreadAgent` Durable Objects without importing the Agents
  SDK, so the paths that use it stay testable in Node. Keep SDK imports out of everything but
  `src/agent/agent.js`, and `agents/websearch` (it imports no `cloudflare:workers`) out of all
  but `src/agent/websearch.js`. The same goes for `@ai-ecoverse/slicc-kernel` (it imports
  `cloudflare:workers`): `src/agent/kernel.js` and `src/agent/image.js` have what Node can
  test, and `npm run computer:dev` runs an agent's computer in local workerd, its kernel and
  every image, to try the rest (README, "Try an agent's computer"); `npm run computer:check`
  runs every image's programs there, and on Cloudflare in the `Computer on stage` workflow, on
  a push to any branch but main that changes what the computer imports. Its `paths` list the
  files of `src/` the computer Worker imports: a new import from `src/agent/agent.js` goes
  there too (`test/computer-stage-paths.test.js` names it).
- The programs of a computer on the SLICC kernel are an **image** in the `IMAGES` bucket, not
  in the Worker: a stack of read-only layers, mounted at `/opt/image`.
  `scripts/computer-images.mjs` defines the layers and the images, from the
  `@ai-ecoverse/wasm-*` devDependencies, and `npm run computer:images` uploads them. Add a
  program to a layer there, with its package pinned, and name it in the `tools` of the images
  that have the layer.
- **Every page reports to Adobe's RUM** (README, "Real user monitoring"): `rum.js`, the last
  script of each page, is `src/ui-rum.js` with `@adobe/helix-rum-js`, and the enhancer it loads
  from rum.hlx.page is pinned to the `@adobe/helix-rum-enhancer` devDependency, with its hash:
  a new one comes with a bump of it. All it sends passes `clean` there first: no query, no
  hash, no other site but a platform's origin, no text of the page. A new checkpoint goes
  through `sampleRUM`, never `navigator.sendBeacon`, so that it does too.
- `ui/rank.js` is the team order's model; its `MODEL` block is written by `npm run rank -- train`
  (README, "Train the team order"), not by hand. `.rank/` holds production threads: never commit it.
- `scripts/dev-ui-fixtures.mjs` is the fake data of `npm run ui:dev`. Add the case a UI change
  is about, so the preview (and its screenshot) shows it.

- The knowledge bases' layout (which OKF type goes in which directory, one Contact per person at
  `contacts/<first-last>.md`) is `LAYOUT` in `src/agent/okf.js`: the agents' prompt is written
  from it, their writes are checked against it, and the inbox's profile cards find people by it
  (`src/kbpeople.js`). Change it there, and in docs/ARCHITECTURE.md, "Layout".

- Message bodies become markdown through a syntax tree, never by regular expressions on
  markdown: `src/html.js` (Teams), `src/slackmd.js` (Slack blocks and mrkdwn) and
  `src/discordmd.js` build mdast, and `src/mdast.js` writes it. A platform's quirk goes into its
  module's tree; what every platform needs (spacing around bold, link form) into `src/mdast.js`.

- **A channel thread's title is drafted, then checked by Clef** (`titleThread` in src/label.js;
  docs/STATE-MACHINES.md, "Thread title"): a draft Clef rejects is no title, and the thread's agent
  is asked for one (`set_title`), whose title then holds. A thread whose messages say nothing of
  their own (`saysNothing`) is not titled. Title a channel thread through `titleThread`, never
  `writeTitle` alone, and keep the example in the title model's instructions one that no thread is
  about: it copied the one it had into titles.

- **The search box's suggestions ask neither the Worker nor D1 as you type** (src/searchnames.js,
  ui/searchnames.js; docs/ARCHITECTURE.md, "Search names"): every customer, channel and person is
  in one JSON the cron writes to R2 hourly, which `GET /api/search/names` serves from there and
  the page matches. A picked one searches with `in=` (src/searchentity.js), from indexes alone.
  Keep both so: a new kind of name goes into the build, not into a query per keystroke.

- **The search finds knowledge-base entries in D1, not in Artifacts:** `kb_concepts`
  (src/kbindex.js) has a row per concept and `CONTENT` a vector (`type: kb`), kept by every
  write (src/agent/kbwrite.js) and the cron; src/kbsearch.js answers `/api/search`'s `kb` from
  them, and the agents' `search_knowledge` (src/agent/kbsearch.js, `searchBases`), which searches
  exactly the knowledge bases `accessibleRepos` gives the agent: hand it those, never a list of its
  own. A query of the threads' vectors names its `type` (`message`, `thread`), or it gets
  the concepts' too.

- **A customer's icon may live in its knowledge base** (`icon.png` and its kin at the root of
  kb-org, `ICON_FILES` in src/agent/okf.js; src/orgicon.js): the one picture a knowledge base has,
  written only as `bytes` through `writeKnowledge` (its customer's agent's `customer_icon`), never
  an entry, and served from `/api/org-icon/<slug>/<hash>` as what its bytes are, never an SVG.
  Every write of it keeps `orgs.icon` with it (`syncOrgIcon`, docs/models/OrgIcon.tla): read the icon from `orgs.icon` as
  before. Without one, an org's usual mail domain is never a confirmed partner's
  (`orgMailDomains` in src/orgpartners.js, `withoutPartners` in src/partners.js).

- **A merged org is a rule:** `loadRules` (src/lookup.js) adds every row of `org_merges` as a
  rule of target `merge`, and `classify` files what the other rules give a merged slug under the
  org it went into (`mergedOrg` in src/rules.js). Get the rules from `loadRules`, never from
  `SELECT * FROM rules`, or a merged org comes back. The duplicate search, the merge and its
  requests are src/orgmerge.js.

- **A vendor's threads are the other way round** (an org of type `vendor`): Adobe is the customer
  there. Clef is asked `VENDOR_QUESTIONS` (src/label.js), `waitingOn` (src/threads.js) says
  `vendor` for what waits on the other side whatever the label says, and src/vendors.js is a
  vendor's page and a team's Vendors section, whose thread titles go only to those who work the
  thread (`visible`). docs/ARCHITECTURE.md, "Vendors".

- **A public org's channels are no customer's** (an org of type `public`: a community's Discord
  server, an event's Slack channel; docs/ARCHITECTURE.md, "Public channels"): it is left out of
  whatever reads customers (partners, duplicates, customer domains), and its threads are linked
  with the customers and partners whose people post there (`thread_orgs` roles `customer` and
  `partner`, src/threadlinks.js), by mail domain (`customerDomains`, `partnerDomains` in
  src/partners.js), which puts them where those customers' followers have their threads.

- **Which customers a partner works for is `org_partners`** (src/orgpartners.js, docs/ARCHITECTURE.md,
  "Partners"): candidates from signals, Clef's verdict, the admin team's confirm or dismiss. Read
  it through `partnersOf` and `customersOf` (confirmed and likely, merged orgs left out), never
  `SELECT * FROM org_partners`; its `signals` hold domains, owners and entry paths, for the admin
  team only.
  A partner's page is `partnerNumbers` (src/partners.js), which is handed `customersOf` by its
  caller (src/orgprofile.js): src/orgpartners.js reaches src/partners.js through src/orgmerge.js,
  so src/partners.js imports neither, nor src/profiles.js (`partnerOf` is src/partners.js's).

- **Threads are linked across a partner and its customers** (src/threadlinks.js, the `{ link }` job
  after each label; docs/ARCHITECTURE.md, "Thread links"): the customer a partner's thread is about,
  the partners in a customer's (`thread_orgs`), and the threads possibly about the same issue
  (`thread_links`). A linked thread's title and link go only to who may see it (`canSee` in the
  inbox, `readable` for an agent, src/agent/related.js); the others are counted, never quoted.

- **An individual channel's customers are each their own** (a portal channel's audience, portal
  migration 0008; not an org type: the org holds the whole channel, and may be internal). The
  portal keeps every customer read to their own threads (`theirs` in `src/portal/store.js`, every
  path: lists, threads, counts, the feed, typing, files, mentions); its thread agents learn into
  the end user's own knowledge base, `kb-person`, never `kb-org`, and read only that person's
  threads (`src/individual.js`, `target.individual`). A new read path of the portal or a new agent
  tool that reads threads asks it too. An embedded account's verified address is a merge key
  (`users.verified_email`, `identities.merge_email`), never its `email`: it makes nobody staff.

- **Slack is one app per Slack org** (`src/slackapps.js`; README, "Slack orgs"): the first from the
  `SLACK_*` bindings, the others from `SLACK_APPS`, oldest first. Call Slack as the app of the
  thread's tenant (`slackApi(env, method, params, tenant)`, `slackToken(env, tenant)`), never with
  `env.SLACK_BOT_TOKEN`, which is the first app's only; a person's own token is keyed by
  `accountKey`. A channel shared between two orgs is the older one's (`src/slackowner.js`).

- **Two ClickHouse services:** the klickhaus export (`src/clickhouse.js`, `CLICKHOUSE_*`: metadata,
  no text) and the agents' memory, an experiment (`src/agent/memorydb.js`, `MEMORY_CLICKHOUSE_*`:
  every agent's transcript and traces, full text, queried by the agents of its experiment's `sql`
  arm, `MEMORY` in src/experiments.js, as the user of what they may read: their team's in an
  internal channel, their team's of one customer in its channel, none in an individual one,
  `memoryScope` in src/agent/agenttools.js). A column of the memory's tables is in
  `TABLES` there, which the agents' prompt names: change both.

- **An experiment with `past` is judged against its own past** (src/experiments.js;
  src/experimentpast.js, `pastOf` in src/cogs/report.js): a unit's arm is a function of its key,
  so each arm is set against its own threads', customers' or channels' two weeks before the
  window, read hourly by the cron from the agents' memory as each team's user, into one R2
  object. A new experiment by thread, customer or channel gets `past: true`, and needs the
  `MEMORY_CLICKHOUSE_*` bindings until an hour after its window closes (README, "Bindings").

- **The agents ask Adobe's bots in a Slack channel, never directly** (`ask_bots`,
  `src/agent/askbot.js`): Slack lets no bot write to another, so the opspile app posts in the
  channel the admin team named in the bot's thread (`identities.askable`, `ask_channel`,
  `src/ourbots.js`), Adobe's only, which is checked again before every question. Only a Slack bot
  with a user (`U…`) may be asked. A call posts once and then parks between reads of the Slack
  thread (pi-durable's `sleep`), holding no request: keep both so.

- **Most lifecycles here are implicit:** a nullable timestamp, a watermark, whether a row exists.
  [docs/STATE-MACHINES.md](docs/STATE-MACHINES.md) lists them, with the rules they follow. Read the
  entry before changing one, and add one for anything new with a lifecycle.
- **A lifecycle that interleaves has a model** ([docs/models](docs/models/README.md), TLA+, checked
  by everystate in `npm test`): one whose steps can run in another order than written (queue jobs
  delivered again or at once, retries, leases, conditional writes, cron runs, Durable Objects that
  do not answer). A change that adds one, or changes the steps of one, adds or changes its model in
  the same pull request, with a `Broken` configuration that fails. A model names the functions it
  stands for, and `npm test` fails once one of them changes: compare the model with the code before
  `npm run models -- --stamp <Model>`, never instead. A model that fails on the code as it is, is a
  bug: fix it with a test that drives its trace.

## Debugging

- **The inbox in a browser: `playwright-cli`, without `--cdp`.** Chrome runs with remote
  debugging on a port of its choosing, which `playwright-cli` finds by itself (`tab-list`,
  then `tab-select`; never assume 9222), and is signed in to the inbox (Cloudflare Access),
  so `goto`, `snapshot`, `eval`, `click` and `screenshot` work on the production inbox as the
  user sees it.
  `screenshot` and `drop` take refs from `snapshot` (`e492`), not CSS selectors. To check a
  fix before it is deployed, run `npm run ui:dev` (`PORT=` for another port) and open it in
  the same browser; `npm run ui:session -- <inbox origin> --cdp http://127.0.0.1:<port>`
  points it at production's API, read-only.
- **Screenshots for pull requests** come from `npm run ui:dev`, never from production. To
  attach them, pass the files to `gh`: `gh pr create`, `gh pr edit` and `gh pr comment` take
  `--attach '<file>#<alt text>'`, once per file. A body that names a file
  (`![alt](./shot.png)`) gets its `user-attachments` URL there; one it does not name is added at
  the end. A motion is caught half-way by making its duration long in the page first
  (`--side-motion` on `main`, for one).
- **Cloudflare: `cf`**, the Cloudflare CLI (reads `cloudflare.config.ts`; `--mode prod` or
  `--mode stage`), for everything: the Worker, D1, R2, logs and secrets. Find a command with
  `cf cli search "<task>"`, then `<command> --help`, and keep the search anonymous.
  - **D1:** `cf d1 list --name helix-opspile` gives the database's id (`helix-opspile-stage` for
    stage), and `cf d1 query <database id> --sql "SELECT …"` reads it (`--body` for params).
  - **R2:** `cf r2 objects list --bucket-name helix-opspile-raw --prefix <key prefix>` and
    `cf r2 objects get --bucket-name … <key>`: pile 1 (`RAW`, keys in src/raw.js and
    src/discord.js), pile 2 (`CHANNELS`), the files.
  - **Logs:** `cf o11y telemetry query` searches the Worker's logs, `cf o11y telemetry live-tail`
    follows them. **Secrets:** `cf workers secrets update`.
  - **The account:** `cf auth list` names the auth profiles (`--profile`). When one can reach
    more than one account, `cf` refuses to guess and lists them: set `CLOUDFLARE_ACCOUNT_ID` to
    the one that `cf d1 list --name helix-opspile` finds the database in. Never commit it.
- **Not `npx wrangler`:** it has its own login, which is not there in a non-interactive shell,
  and it does nothing here that `cf` does not. Its commands in the README (`wrangler secret put`,
  `wrangler r2 bucket lifecycle`) are for people setting a deployment up.
- Production is live. Read from it freely, but get the user's go-ahead before anything that
  writes: D1 changes, secrets, deploys, posts.
- `/diag/*` (the `DIAG_TOKEN` secret in the `x-opspile-diag` header; see the README) shows
  the Teams side, the Discord poller and single thread agents as the Worker sees them.
