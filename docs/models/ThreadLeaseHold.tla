---- MODULE ThreadLeaseHold ----
(* The hold that keeps a ThreadAgent in memory while a native terminal is enrolled: two
   enrollments one after the other, a hold each, and the runtime's quiet eviction.

   An enrollment and its WebSocket exist only in the object's memory, and a WebSocket without
   messages is no activity to the runtime: an object without incoming requests or events is
   evicted after 70-140 s, and the terminal's connection with it. The promise: a quiet eviction
   never drops a live enrollment (NoQuietLoss), and no hold outlives the enrollment it was asked
   for (NoStrayHold), so the object is not kept for nothing. A restart (deploy, runtime update)
   drops every enrollment and hold together; that is not a loss here, a new enrollment follows.

   Actions, in the code's words:
     Enroll    ThreadLease.enroll installs `current` and asks `keep(s)` for a hold
               (`agent.keepAlive()`, whose first heartbeat is a storage write: it can arrive
               late). Keep = FALSE stands for the code before the hold.
     Arrive    the hold arrives: kept (`held`) while `this.current === s`, else released at
               once. CheckCurrent = FALSE keeps it without that check.
     Link      the listener is trusted (`touch`, `linked`); Job and JobEnd stand for its jobs.
     Retire    `retire(s)`: End enrollment, parent disconnect (`connection().closed`), policy or
               image change, the setup deadline, or IDLE_MS without a job (`live` false at the next
               check: the idle hour is modelled as a retire that needs no running job). It calls
               the held release; Release = FALSE leaves the hold.
     Evict     the runtime evicts a quiet object: only without a hold or a hold in flight.
     Restart   the runtime restarts the object: memory, enrollment, holds are gone.

   Timing assumed: a hold arrives (milliseconds) long before a quiet object can be evicted
   (over a minute), so Evict waits for holds in flight. A hold whose storage write throws is
   logged and leaves its enrollment as unprotected as before; that is not modelled. Policy reads
   and crypto are ThreadLease.tla's.

   Code (compared with this model):
     src/agent/threadlease.js ThreadLease.enroll 78508497
     src/agent/threadlease.js ThreadLease.keep 5a125b95
     src/agent/threadlease.js ThreadLease.retire ad9daa72
     src/agent/threadlease.js ThreadLease.live 86d05aae
     src/agent/threadlease.js ThreadLease.touch c00b80a0
*)
EXTENDS Naturals
CONSTANTS Keep, CheckCurrent, Release
VARIABLES current, count, phase, busy, holds, arming, lost
vars == <<current, count, phase, busy, holds, arming, lost>>
Ids == 1..2
Mine == IF current = 0 THEN {} ELSE {current}

Init == /\ current = 0 /\ count = 0 /\ phase = "none" /\ busy = FALSE
        /\ holds = {} /\ arming = {} /\ lost = FALSE

Enroll == /\ current = 0 /\ count < 2
          /\ current' = count + 1 /\ count' = count + 1 /\ phase' = "setup" /\ busy' = FALSE
          /\ arming' = IF Keep THEN arming \cup {count + 1} ELSE arming
          /\ UNCHANGED <<holds, lost>>
Arrive(e) == /\ e \in arming /\ arming' = arming \ {e}
             /\ holds' = IF ~CheckCurrent \/ current = e THEN holds \cup {e} ELSE holds
             /\ UNCHANGED <<current, count, phase, busy, lost>>
Link == /\ phase = "setup" /\ phase' = "linked"
        /\ UNCHANGED <<current, count, busy, holds, arming, lost>>
Job == /\ phase = "linked" /\ ~busy /\ busy' = TRUE
       /\ UNCHANGED <<current, count, phase, holds, arming, lost>>
JobEnd == /\ busy /\ busy' = FALSE
          /\ UNCHANGED <<current, count, phase, holds, arming, lost>>
\* Any reason to retire, the idle hour included (which needs ~busy; the others do not).
Retire == /\ current # 0 /\ current' = 0 /\ phase' = "none" /\ busy' = FALSE
          /\ holds' = IF Release THEN holds \ {current} ELSE holds
          /\ UNCHANGED <<count, arming, lost>>
Evict == /\ holds = {} /\ arming = {}
         /\ lost' = (lost \/ current # 0)
         /\ current' = 0 /\ phase' = "none" /\ busy' = FALSE
         /\ UNCHANGED <<count, holds, arming>>
Restart == /\ current' = 0 /\ phase' = "none" /\ busy' = FALSE /\ holds' = {} /\ arming' = {}
           /\ UNCHANGED <<count, lost>>

Next == Enroll \/ (\E e \in Ids : Arrive(e)) \/ Link \/ Job \/ JobEnd \/ Retire \/ Evict \/ Restart
Spec == Init /\ [][Next]_vars

TypeOK == /\ current \in 0..2 /\ count \in 0..2 /\ phase \in {"none", "setup", "linked"}
          /\ busy \in BOOLEAN /\ holds \subseteq Ids /\ arming \subseteq Ids /\ lost \in BOOLEAN
NoQuietLoss == ~lost
NoStrayHold == holds \subseteq Mine
====
