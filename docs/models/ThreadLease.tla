---- MODULE ThreadLease ----
(* One waiting terminal in one ThreadAgent, up to two enrollments and two native jobs. The spec records cancellation
   independently of the guards: retiring even an empty object cancels an outstanding setup;
   ending a job or passing the deadline its read was checked against invalidates any result in
   flight: an operator's extension in the native console (`Extend`, slicc 1.89.0) does not revive
   it; the release's deadline comparison withholds it. Losing the
   operator or assignment before the primary result-policy read invalidates that result too.
   A later policy write linearizes after that read. An epoch represents changes of kernel or
   enrollment, including change away and back. Finite clock units stand for review or grant
   durations. Crypto, scope, D1 query internals and aborts on lost sockets are external inputs;
   the request a lease must fit, and the ops it admits (READS), are BrowserRequest.tla's.

   Code (compared with this model):
     src/agent/threadlease.js ThreadLease.enroll e7cb96f6
     src/agent/threadlease.js ThreadLease.control b447e7dc
     src/agent/threadlease.js ThreadLease.operation f1866382
     src/agent/threadlease.js ThreadLease.retire ad9daa72
     src/agent/threadlease.js ThreadLease.live dc36ca73
     src/agent/threadlease.js ThreadLease.check 087232b4
     src/agent/leasepolicy.js leasePolicy 90df303d
*)
EXTENDS Integers
CONSTANTS FenceSetup, CheckOperator, CheckHolder, CheckDeadline
VARIABLES epoch, current, count, setup, cancelled, phase, holder, issued, deadline, clock,
          version, admittedAt, staff, result, sampled, void, badSetup, leaked
vars == <<epoch, current, count, setup, cancelled, phase, holder, issued, deadline, clock,
          version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
NoResult == <<0, 0, 0>>
Init == /\ epoch = 0 /\ current = 0 /\ count = 0 /\ setup = -1 /\ cancelled = FALSE
        /\ phase = "none" /\ holder = 0 /\ issued = 0 /\ deadline = 0 /\ clock = 0
        /\ version = 0 /\ admittedAt = 0 /\ staff = TRUE /\ result = NoResult /\ sampled = "no"
        /\ void = FALSE /\ badSetup = FALSE /\ leaked = FALSE

\* Enrollment captures its generation, then awaits the primary operator and assignment check.
BeginSetup == /\ current = 0 /\ setup = -1 /\ count < 2 /\ staff /\ setup' = epoch
              /\ cancelled' = FALSE
              /\ UNCHANGED <<epoch, current, count, phase, holder, issued, deadline, clock,
                             version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
Install == /\ setup >= 0 /\ current = 0 /\ count < 2 /\ epoch < 4 /\ staff
           /\ (~FenceSetup \/ setup = epoch)
           /\ current' = count + 1 /\ count' = current' /\ epoch' = epoch + 1
           /\ setup' = -1 /\ badSetup' = (badSetup \/ cancelled) /\ cancelled' = FALSE
           /\ phase' = "enrolled" /\ deadline' = clock + 1 /\ admittedAt' = version
           /\ UNCHANGED <<holder, issued, clock, version, staff, result, sampled, void, leaked>>
RejectSetup == /\ setup >= 0 /\ setup' = -1 /\ cancelled' = FALSE
               /\ UNCHANGED <<epoch, current, count, phase, holder, issued, deadline, clock,
                              version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
Policy == staff /\ version = admittedAt
Live == current # 0 /\ (phase = "waiting" \/ clock < deadline)
Pin == /\ phase = "enrolled" /\ Live /\ Policy /\ phase' = "pinned" /\ deadline' = clock + 1
       /\ UNCHANGED <<epoch, current, count, setup, cancelled, holder, issued, clock, version,
                      admittedAt, staff, result, sampled, void, badSetup, leaked>>
Trust == /\ phase = "pinned" /\ Live /\ Policy /\ phase' = "waiting" /\ deadline' = 0
         /\ UNCHANGED <<epoch, current, count, setup, cancelled, holder, issued, clock, version,
                        admittedAt, staff, result, sampled, void, badSetup, leaked>>
Start == /\ phase = "waiting" /\ Live /\ Policy /\ issued < 2
         /\ phase' = "pending" /\ holder' = issued + 1 /\ issued' = holder' /\ deadline' = clock + 1
         /\ UNCHANGED <<epoch, current, count, setup, cancelled, clock, version,
                        admittedAt, staff, result, sampled, void, badSetup, leaked>>
\* Native approval alone starts a fresh deadline; subsequent reads never move it.
Approve == /\ phase = "pending" /\ Live /\ Policy /\ phase' = "active" /\ deadline' = clock + 2
           /\ UNCHANGED <<epoch, current, count, setup, cancelled, holder, issued, clock,
                          version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
\* Begin the return of successfully read page text, capturing the session, holder and deadline.
BeginResult == /\ phase = "active" /\ Live /\ result = NoResult
               /\ result' = <<current, holder, deadline>> /\ sampled' = "no" /\ void' = ~Policy
               /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                              deadline, clock, version, admittedAt, staff, badSetup, leaked>>
SamplePolicy == /\ result # NoResult /\ sampled = "no"
                /\ sampled' = IF (staff \/ ~CheckOperator) /\ version = admittedAt THEN "allow" ELSE "deny"
                /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                               deadline, clock, version, admittedAt, staff, result, void, badSetup, leaked>>
\* Release's current check is live(s) after the policy await. The unique issued holder models
\* both the job object (requester's job === expected) and its fresh JKT (operation's comparison).
\* Even an identically scoped second job approved at the same clock value has a new identity.
Release == /\ sampled = "allow" /\ Live /\ phase = "active" /\ current = result[1]
           /\ (~CheckHolder \/ holder = result[2]) /\ (~CheckDeadline \/ deadline = result[3])
           /\ leaked' = (leaked \/ void) /\ result' = NoResult /\ sampled' = "no" /\ void' = FALSE
           /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued, deadline,
                          clock, version, admittedAt, staff, badSetup>>
Refuse == /\ result # NoResult /\ result' = NoResult /\ sampled' = "no" /\ void' = FALSE
          /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                         deadline, clock, version, admittedAt, staff, badSetup, leaked>>
\* The operator extends the active lease in the native console (`e`, `E`): a scope record moves
\* the requester's deadline (`job().expires`) later, at any point of a read, its policy read too.
Extend == /\ phase = "active" /\ clock < deadline /\ deadline < 4 /\ deadline' = deadline + 1
          /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued, clock,
                         version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
\* A child ending does not retire a healthy listener. No approval carries to its next job.
Finish == /\ (phase = "active" \/ phase = "pending") /\ phase' = "waiting" /\ holder' = 0
          /\ deadline' = 0 /\ void' = (result # NoResult)
          /\ UNCHANGED <<epoch, current, count, setup, cancelled, issued, clock, version,
                         admittedAt, staff, result, sampled, badSetup, leaked>>
\* Parent disconnect, image replacement, object loss, idle or ingress policy failure.
Retire == /\ (current # 0 \/ setup >= 0) /\ epoch < 4 /\ epoch' = epoch + 1
          /\ current' = 0 /\ phase' = "none" /\ holder' = 0 /\ deadline' = 0
          /\ cancelled' = (setup >= 0) /\ void' = (result # NoResult)
          /\ UNCHANGED <<count, setup, issued, clock, version, admittedAt, staff,
                         result, sampled, badSetup, leaked>>
LosePolicy == /\ (staff \/ version = 0)
              /\ ((staff /\ staff' = FALSE /\ UNCHANGED version)
                  \/ (version = 0 /\ version' = 1 /\ UNCHANGED staff))
              /\ void' = (void \/ (result # NoResult /\ sampled = "no"))
              /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                             deadline, clock, admittedAt, result, sampled, badSetup, leaked>>
Tick == /\ clock < 2 /\ clock' = clock + 1
        /\ void' = (void \/ (result # NoResult /\ clock' >= result[3]))
        /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                       deadline, version, admittedAt, staff, result, sampled, badSetup, leaked>>
Next == BeginSetup \/ Install \/ RejectSetup \/ Pin \/ Trust \/ Start \/ Approve \/ BeginResult \/ SamplePolicy
        \/ Release \/ Refuse \/ Extend \/ Finish \/ Retire \/ LosePolicy \/ Tick
Spec == Init /\ [][Next]_vars
TypeOK == /\ current \in 0..2 /\ epoch \in 0..4 /\ count \in 0..2 /\ holder \in 0..2
          /\ phase \in {"none", "enrolled", "pinned", "waiting", "pending", "active"} /\ deadline \in 0..4
          /\ staff \in BOOLEAN /\ sampled \in {"no", "allow", "deny"}
NoRevivedSetup == ~badSetup
NoWithdrawnText == ~leaked
====
