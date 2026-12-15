---- MODULE SignalMonitor ----
(* Explicit KB monitors (src/signalmonitors.js). One URL, two cron deliveries, each with a fresh
   holder token. Claim takes monitor_run; Expire may let another delivery in at any step, even
   during a probe. Read is the last complete intent or unknown. Observe reads configured sources.
   Probe stands for a successful HTTP probe and the re-read of the declaration. Fail is a failed
   probe, disappearance or lost run; expiry lets a later delivery try. Apply is the conditional
   INSERT (activate) or UPDATE (refresh); the release is fenced by the same token. Manual can add
   a source in a different scope in between. Pause is a manager decision, not a cron decision.
   The three possible reads stand for KB edits, deletion and unavailable snapshots. Two observed
   absences stand for the first absence and another after the grace period. No timing assumption.
   A KB edit after the last read is seen on a later run; not a transaction across databases.
   Left out: quotas, IDs, paths and the HTTP response itself. SignalPoll checks item writes.

   Code (compared with this model; `npm run models -- --stamp SignalMonitor` after comparing):
     src/signalmonitors.js reconcileMonitors 513860bf
     src/signalmonitors.js desired d0fabc7a
     src/signalmonitors.js activate f42ec37c
     src/signalmonitors.js refresh 70ebe74c
*)
EXTENDS Naturals
CONSTANTS Runs, Fence, CheckURL, KeepPause
VARIABLES holder, pc, intent, source, paused, rejected, stale, widened
vars == <<holder, pc, intent, source, paused, rejected, stale, widened>>
Managed == {"live", "grace", "retired"}
Init == /\ holder = "none" /\ pc = [r \in Runs |-> "start"]
        /\ intent = [r \in Runs |-> "unknown"] /\ source \in {"none", "live"}
        /\ paused = FALSE /\ rejected = FALSE /\ stale = FALSE /\ widened = FALSE
Claim(r) == /\ pc[r] = "start" /\ holder = "none" /\ holder' = r
            /\ pc' = [pc EXCEPT ![r] = "read"]
            /\ UNCHANGED <<source, intent, paused, rejected, stale, widened>>
Read(r) == /\ pc[r] = "read" /\ pc' = [pc EXCEPT ![r] = "observe"]
           /\ \E i \in {"yes", "no", "unknown"} : intent' = [intent EXCEPT ![r] = i]
           /\ UNCHANGED <<holder, source, paused, rejected, stale, widened>>
Observe(r) == /\ pc[r] = "observe"
              /\ pc' = [pc EXCEPT ![r] = CASE source = "none" /\ intent[r] = "yes" -> "probe"
                                            [] source \in Managed /\ intent[r] # "unknown" -> "refresh"
                                            [] OTHER -> "release"]
              /\ UNCHANGED <<holder, source, intent, paused, rejected, stale, widened>>
Probe(r) == /\ pc[r] = "probe" /\ pc' = [pc EXCEPT ![r] = "create"]
            /\ UNCHANGED <<holder, source, intent, paused, rejected, stale, widened>>
Fail(r) == /\ pc[r] \in {"read", "observe", "probe", "create", "refresh"}
           /\ pc' = [pc EXCEPT ![r] = "release"]
           /\ UNCHANGED <<holder, source, intent, paused, rejected, stale, widened>>
Apply(r) == /\ pc[r] \in {"create", "refresh"}
            /\ LET add == pc[r] = "create"
                   ok == (holder = r \/ ~Fence) /\ (~add \/ source = "none" \/ ~CheckURL)
               IN /\ stale' = (stale \/ (ok /\ holder # r))
                  /\ widened' = (widened \/ (ok /\ add /\ source = "other"))
                  /\ source' = CASE ~ok -> source
                                  [] intent[r] = "yes" -> "live"
                                  [] source = "live" -> "grace"
                                  [] OTHER -> "retired"
                  /\ paused' = IF ok /\ ~KeepPause THEN FALSE ELSE paused
            /\ pc' = [pc EXCEPT ![r] = "release"] /\ UNCHANGED <<holder, intent, rejected>>
Release(r) == /\ pc[r] = "release" /\ pc' = [pc EXCEPT ![r] = "done"]
              /\ holder' = IF holder = r THEN "none" ELSE holder
              /\ UNCHANGED <<source, intent, paused, rejected, stale, widened>>
Expire == /\ holder # "none" /\ holder' = "none"
          /\ UNCHANGED <<pc, source, intent, paused, rejected, stale, widened>>
Manual == /\ source = "none" /\ source' = "other"
          /\ UNCHANGED <<holder, pc, intent, paused, rejected, stale, widened>>
Pause == /\ source = "live" /\ paused' = TRUE /\ rejected' = TRUE
         /\ UNCHANGED <<holder, pc, intent, source, stale, widened>>
Next == \/ Manual \/ Pause \/ Expire
        \/ \E r \in Runs : Claim(r) \/ Read(r) \/ Observe(r) \/ Probe(r) \/ Fail(r) \/ Apply(r) \/ Release(r)
Spec == Init /\ [][Next]_vars
TypeOK == holder \in Runs \cup {"none"} /\ source \in Managed \cup {"none", "other"}
NoStale == ~stale
NoPromotion == ~widened
PauseWins == rejected => paused
====
