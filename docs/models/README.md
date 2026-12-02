# Models

TLA+ models of the lifecycles in [STATE-MACHINES.md](../STATE-MACHINES.md) whose interleavings
tests rarely reach. Each checks every order of the steps of a small, bounded case, with
[everystate](https://github.com/mattzcarey/everystate) (no Java needed). A pass covers the model at
its bounds, not the code: each lists the functions its actions stand for, and the commit at which it
was last compared with them.

| Model | What it checks | Code | Last compared |
| --- | --- | --- | --- |
| [Watch.tla](Watch.tla) | A watched thread's agent is told of every message, also when a tell fails while a later job runs | `notifyWatched` (src/watches.js), `watchUpdate` (src/agent/watches.js) | this PR |

```sh
cd docs/models
npx everystate Watch.tla                              # exit 0: the code as it is
npx everystate -config WatchBroken.cfg Watch.tla      # exit 12: the restore and operation id before the fix
npx everystate -config WatchBrokenMark.cfg Watch.tla  # exit 12: only the restore fixed
```

A `*Broken*.cfg` is the model with a guard taken away: it must fail, or the check proves nothing.
