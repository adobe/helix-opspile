# Models

TLA+ models of the lifecycles in [STATE-MACHINES.md](../STATE-MACHINES.md), checked with
[everystate](https://github.com/mattzcarey/everystate) (a devDependency, no Java). Tests check the
orders of steps someone thought to write; a model checks every order of the steps of a small,
bounded case, which is where retries, leases, conditional writes and redelivered queue jobs go
wrong. A pass covers the model at its bounds, not the code: what keeps the two together is below.

| Model | What it checks | Code |
| --- | --- | --- |
| [OrgIcon.tla](OrgIcon.tla) | A customer's `orgs.icon` follows its knowledge base's icon file whatever order writes of it push and keep the column in, and an icon the admin team set meanwhile stays | `orgIconBefore`, `headIcon`, `writeOrgIcon`, `syncOrgIcon` (src/orgicon.js) |
| [Watch.tla](Watch.tla) | A watched thread's agent is told of every message, also when a tell fails while a later job runs | `notifyWatched` (src/watches.js), `watchUpdate` (src/agent/watches.js) |

```sh
npm run models                    # every model; npm test runs them too (test/models.test.js)
npm run models -- Watch           # one
npx everystate -config docs/models/WatchBroken.cfg docs/models/Watch.tla   # a trace, in TLC's form
```

## What a model has

- **`Foo.tla`**, the model, its header saying what each action stands for in the code (one action
  per D1 statement, call or other step that can interleave with others) and the promise it checks.
- **A `Code:` block** in that header: each file and top-level function (or `Class.method`) the
  model stands for, with a fingerprint of its tokens (comments and layout do not count). `npm test`
  fails when one of them changes: compare the model with the code, change the model where they
  differ, then `npm run models -- --stamp Foo`. Stamping without comparing defeats the check.
- **`Foo.cfg`**, the configuration that must hold: the bounds (2 or 3 of each thing is usually
  enough) and the invariants or properties. It should check in a few seconds at most.
- **`FooBroken.cfg`** (and other `FooBroken*.cfg`), at least one: the model with a guard of the
  code taken away (a constant that switches it off), which must break the promise. A model that
  never failed proves nothing.
- **A row in the table above**, and a mention in the lifecycle's entry of STATE-MACHINES.md.

## How to write one

Follow the skill that comes with everystate: `node_modules/everystate/skills/formal-verification/SKILL.md`
(pick the promise, model the steps, bound it, see it fail, report the trace in the code's words).
For opspile:

- Model what the code does, statement by statement, not what its comment says it does. Include the
  failures the platform has: a queue job delivered again (and late), a Durable Object that does not
  answer, D1 overloaded, two isolates or cron runs at once, a request that dies half way.
- Say what timing the model assumes, and model it where it matters (Watch.tla's `Timing`): without
  it the checker finds races that need a D1 statement to take a minute.
- A violation on the code as it is is a bug to fix, with a test of `test/` that drives the trace
  against the real code and fails before the fix. Never weaken a property to get a pass.
