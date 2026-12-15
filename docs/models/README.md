# Models

TLA+ models of the lifecycles in [STATE-MACHINES.md](../STATE-MACHINES.md), checked with
[everystate](https://github.com/mattzcarey/everystate) (a devDependency, no Java). Tests check the
orders of steps someone thought to write; a model checks every order of the steps of a small,
bounded case, which is where retries, leases, conditional writes and redelivered queue jobs go
wrong. A pass covers the model at its bounds, not the code: what keeps the two together is below.

Each model's header says what it checks and which code it stands for; `npm run models -- --list`
lists them, with the first line of each header.

```sh
npm run models                    # every model; npm test runs them too (test/models.test.js)
OPSPILE_MODELS=quick npm test     # without the configurations: CI's test job, beside its models job
npm run models -- Watch           # one
npm run models -- --list          # what there is
npx everystate -config docs/models/WatchBroken.cfg docs/models/Watch.tla   # a trace, in TLC's form
```

## What a model has

- **`Foo.tla`**, the model, its header saying what each action stands for in the code (one action
  per D1 statement, call or other step that can interleave with others) and the promise it checks.
- **A `Code:` block** in that header: each file and top-level function (or `Class.method`) the
  model stands for, with a fingerprint of its tokens (comments and layout do not count), or a
  workflow's job (`.github/workflows/ci.yml deploy`: the job as parsed, without its `env`).
  `npm test` fails when one of them changes: compare the model with the code, change the model
  where they differ, then `npm run models -- --stamp Foo`. Stamping without comparing defeats the
  check.
- **`Foo.cfg`**, the configuration that must hold: the bounds (2 or 3 of each thing is usually
  enough) and the invariants or properties. It should check in a few seconds: `npm test` checks
  every configuration at once, a worker thread each, and fails one that takes more than 15 s of
  CPU time (`LIMIT_MS` in scripts/models.mjs: CPU, not the clock, so that a busy machine does not
  fail it). In CI they are checked by a job of their own, `models`, beside the tests, and are
  required to pass as the tests are. Bigger bounds are for `npx everystate -workers auto` by hand.
- **`FooBroken.cfg`** (and other `FooBroken*.cfg`), at least one: the model with a guard of the
  code taken away (a constant that switches it off), which must break the promise. A model that
  never failed proves nothing.
- **A mention in the lifecycle's entry** of STATE-MACHINES.md, naming the model.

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
