# AGENTS.md

Ops inbox (Slack, Teams, Discord, own customer portal as a second Worker) on Cloudflare. Read
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first. **Clef** is the labeling model. Lint skips
comments and Markdown: wrap them at 100 yourself.

## Most often got wrong

- **Public repo.** No real customer, person, channel or team names, ids or message text in code,
  fixtures, doc examples, commits, **PR descriptions** or screenshots. Use placeholders.
- **New binding:** list it in README "Bindings" *and* pass it in the `.github/workflows/ci.yml`
  deploy. If you skip ci.yml, it's unset in production.
- **Who sees what.** Check each cross-boundary read, and test it from the far side: another
  team (`canSee`, agents `readable`), another customer (portal reads start from the signed-in
  domain or host), an individual channel (`target.individual`), admin-only data. Unseeable
  threads are counted, never quoted. The portal and RUM get no names or text.
- **A failure is not an answer.** A Clef timeout or a failed lookup leaves the row unasked, so
  it's retried. Never store it as no, none or deleted.
- **Interleaving lifecycles need a TLA+ model** ([docs/models](docs/models/README.md)): queue
  redelivery, retries, leases, cron, concurrent tabs, Durable Objects. It comes in the same PR,
  with a failing `Broken` config and a [docs/STATE-MACHINES.md](docs/STATE-MACHINES.md) entry.
  Compare the model with the code before `npm run models -- --stamp`.
- **New migration:** `npm run migration -- <name>` (`--portal`, `--signals`) names it by the time.
  Never rename or edit a merged one. CI's check says when to `--restamp` yours (README).
- **A UI change gets its case in `scripts/dev-ui-fixtures.mjs`.** Take PR screenshots from
  `npm run ui:dev`, not production, with `gh pr create --attach '<file>#<alt>'`.

## Traps

- Pages name their scripts (`src/page.js` inlines them). A new one goes into `SCRIPTS` or
  `PORTAL_SCRIPTS`, or the Worker won't start. No `<style>` or `style=""`: use classes in
  `ui/spectrum*.css` with `var(--spectrum-…)` only.
- Use `ui/app.js`'s fetch for `/api/*`, without your own `redirect`.
- Build page addresses only with `src/address.js`.
- Shared components: header, your menu (`ui/menu.js`), `ui/sidenav.js`, `ui/follow.js`,
  `ui/person.js`, `ui/writing.js`. Change them; never copy them into a page.
- Markdown is built as mdast (`src/mdast.js`), never with regexes. Store and show markdown, not
  HTML. Never serve uploads inline as HTML or SVG.
- Only the files that import `cloudflare:workers` or SDKs today may (`src/agent/agent.js`,
  `src/portalentry.js`, …), so the rest runs in Node.
- `env.DB` wrappers pass `withSession` on and answer `UNDERLYING` (src/d1batch.js). Retry only
  conditional writes.
- Call Slack with `slackApi(…, tenant)`, never `env.SLACK_BOT_TOKEN`.
- Use `loadRules`, not `SELECT * FROM rules`; `partnersOf` and `customersOf`, not
  `org_partners`; `titleThread`, not `writeTitle`.
- Never hand-edit `src/emoji.js`, `src/ui-*.bundle.js` or `ui/rank.js`'s `MODEL`.

## Working

- A finished change ends in a PR (`gh pr create`).
- Production is live. Ask before any write (D1, secrets, deploys, posts).
- Use `cf`, not `npx wrangler`. With several accounts, set `CLOUDFLARE_ACCOUNT_ID` from
  `cf d1 list --name helix-opspile` (never commit it).
- Browser: `playwright-cli` without `--cdp` (`tab-list`, `tab-select`; refs from `snapshot`).
