---- MODULE ExperimentPasts ----
(* The experiments' comparison with their past, one R2 object that the five-minute cron builds:
   `sweepPasts`, `buildPasts` and `settled` in src/experimentpast.js. docs/STATE-MACHINES.md,
   "Experiments' past"; docs/models/README.md runs it.

   Time is whole ticks of an hour (STALE_MS, SETTLE_MS). Two experiments, whose windows close so
   that a build at End[e] or later is the last of e if it read every team, and one at Retry[e] or
   later whatever failed (`settled`). Up to two cron runs at once (a build slow enough for the next
   run to start), each these steps, one call each:
     Tick    time passes
     Head    sweepPasts' head of the object: nothing more where its metadata says `done`, or where
             its `at` is less than a tick old; else the run goes on, at this tick
     Read    readStored: the object (another run may have written since its Head)
     Build   buildPasts: an experiment settled in what it read is kept as it was; every other one
             is read again at the run's tick, a team of it failing or not
     Write   the put: the object whole, its `at` the run's tick, and `done` in its metadata where
             every part of what it built is settled
   The broken configurations take a guard away: settled whatever failed (FixFailed), done once
   the last window's last build is due rather than from the parts (FixDone), done kept from the
   object before rather than replaced with the metadata (FixReplace).

   Promise: once the object says done, and so the cron stops, every experiment's part in it is a
   build after its window closed that read every team, or one from after Retry (Final).

   Code (compared with this model; `npm run models -- --stamp ExperimentPasts` after comparing again):
     src/experimentpast.js settled e68b522f
     src/experimentpast.js buildPasts 00ae11d3
     src/experimentpast.js sweepPasts db2238b7
*)
EXTENDS Naturals

CONSTANTS MaxTime,    \* the ticks checked
          FixFailed,  \* settled asks that every team was read, until Retry
          FixDone,    \* done is that every part built is settled
          FixReplace  \* the put replaces the metadata whole

Exps == {"a", "b"}
End == [a |-> 1, b |-> 2]
Retry == [e \in Exps |-> End[e] + 1]
Runs == {1, 2}
None == [at |-> 0, built |-> FALSE, failed |-> FALSE]
NoParts == [e \in Exps |-> None]
Part == [at : 0..MaxTime, built : BOOLEAN, failed : BOOLEAN]

VARIABLES now, obj, pc, t, prev, out
vars == <<now, obj, pc, t, prev, out>>

Settled(p, e) == /\ p.built /\ p.at >= End[e]
                 /\ (FixFailed => (~p.failed \/ p.at >= Retry[e]))

Init == /\ now = 0
        /\ obj = [at |-> 0, fresh |-> FALSE, done |-> FALSE, parts |-> [e \in Exps |-> None]]
        /\ pc = [r \in Runs |-> "idle"]
        /\ t = [r \in Runs |-> 0]
        /\ prev = [r \in Runs |-> NoParts]
        /\ out = [r \in Runs |-> NoParts]

Tick == /\ now < MaxTime
        /\ now' = now + 1
        /\ UNCHANGED <<obj, pc, t, prev, out>>

\* Built less than a tick ago: fresh.
Head(r) == /\ pc[r] = "idle" /\ ~obj.done
           /\ ~(obj.fresh /\ now = obj.at)
           /\ pc' = [pc EXCEPT ![r] = "read"] /\ t' = [t EXCEPT ![r] = now]
           /\ UNCHANGED <<now, obj, prev, out>>

Read(r) == /\ pc[r] = "read"
           /\ prev' = [prev EXCEPT ![r] = obj.parts] /\ pc' = [pc EXCEPT ![r] = "build"]
           /\ UNCHANGED <<now, obj, t, out>>

Build(r) == /\ pc[r] = "build"
            /\ \E failed \in [Exps -> BOOLEAN] :
                 out' = [out EXCEPT ![r] = [e \in Exps |->
                          IF Settled(prev[r][e], e) THEN prev[r][e]
                          ELSE [at |-> t[r], built |-> TRUE, failed |-> failed[e]]]]
            /\ pc' = [pc EXCEPT ![r] = "write"]
            /\ UNCHANGED <<now, obj, t, prev>>

Done(parts, at) == IF FixDone THEN \A e \in Exps : Settled(parts[e], e)
                   ELSE at >= End["b"]

Write(r) == /\ pc[r] = "write"
            /\ obj' = [at |-> t[r], fresh |-> TRUE, parts |-> out[r],
                       done |-> Done(out[r], t[r]) \/ (~FixReplace /\ obj.done)]
            \* What the run held is gone with it.
            /\ pc' = [pc EXCEPT ![r] = "idle"] /\ t' = [t EXCEPT ![r] = 0]
            /\ prev' = [prev EXCEPT ![r] = NoParts] /\ out' = [out EXCEPT ![r] = NoParts]
            /\ UNCHANGED now

Next == Tick \/ \E r \in Runs : Head(r) \/ Read(r) \/ Build(r) \/ Write(r)

Spec == Init /\ [][Next]_vars

TypeOK == /\ now \in 0..MaxTime
          /\ pc \in [Runs -> {"idle", "read", "build", "write"}]
          /\ obj.parts \in [Exps -> Part]

\* Done: every part is a last build that read every team, or one from after Retry.
Final == obj.done => \A e \in Exps :
           LET p == obj.parts[e] IN
             p.built /\ p.at >= End[e] /\ (~p.failed \/ p.at >= Retry[e])
====
