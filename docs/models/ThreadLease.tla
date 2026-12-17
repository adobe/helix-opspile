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
   the request a lease must fit, and the ops it admits, are BrowserRequest.tla's.

   The time left: the job's request records native's deadline (`expires_at`, what the card of
   anyone but the operator shows, and how long the request is open), and must follow the
   operator's extensions. ThreadLease.sync writes the job's latest grant and deadline, one write
   at a time (InOrder = FALSE writes each change at once, and they land in any order); a write
   that lands for a job whose deadline moved meanwhile is followed by one of the new deadline,
   and one that fails is written again at the next recheck (Recheck, `arm`). InStep: with no
   write in flight and none failed, the record is native's deadline. A write that does not land
   because the request ended meanwhile (End now, `approvedBrowserRequest` answers false) is one
   that fails; End now's own end of the job (ThreadLease.stop) and the recheck's of a job whose
   request is no longer open (`closed`) are Retire, which may come at any point. What a command
   may use of the grant once it is written (`recorded`) is BrowserRequest.tla's.

   Code (compared with this model):
     src/agent/threadlease.js ThreadLease.enroll e7cb96f6
     src/agent/threadlease.js ThreadLease.control b447e7dc
     src/agent/threadlease.js ThreadLease.operation 5af8c3fb
     src/agent/threadlease.js ThreadLease.job 40046ffc
     src/agent/threadlease.js ThreadLease.sync 1005b15f
     src/agent/threadlease.js ThreadLease.arm 294d10b5
     src/agent/threadlease.js ThreadLease.retire ad9daa72
     src/agent/threadlease.js ThreadLease.live dc36ca73
     src/agent/threadlease.js ThreadLease.check 087232b4
     src/agent/leasepolicy.js leasePolicy f6244789
*)
EXTENDS Integers
CONSTANTS FenceSetup, CheckOperator, CheckHolder, CheckDeadline, InOrder
VARIABLES epoch, current, count, setup, cancelled, phase, holder, issued, deadline, clock,
          version, admittedAt, staff, result, sampled, void, badSetup, leaked,
          record, writes, failed
vars == <<epoch, current, count, setup, cancelled, phase, holder, issued, deadline, clock,
          version, admittedAt, staff, result, sampled, void, badSetup, leaked,
          record, writes, failed>>
\* `record` is the deadline the current job's request has (0: none yet), `writes` the writes of
\* a job's deadline in flight, <<holder, deadline>>, and `failed` that one failed since the last.
Rec == <<record, writes, failed>>
NoResult == <<0, 0, 0>>
Init == /\ epoch = 0 /\ current = 0 /\ count = 0 /\ setup = -1 /\ cancelled = FALSE
        /\ phase = "none" /\ holder = 0 /\ issued = 0 /\ deadline = 0 /\ clock = 0
        /\ version = 0 /\ admittedAt = 0 /\ staff = TRUE /\ result = NoResult /\ sampled = "no"
        /\ void = FALSE /\ badSetup = FALSE /\ leaked = FALSE
        /\ record = 0 /\ writes = {} /\ failed = FALSE

\* ThreadLease.sync on a view of the current job with deadline `d`: in order, only while no
\* write is in flight (the one in flight is followed by the latest when it lands) and only what
\* the request does not have yet; else every change at once.
Write(d) == IF InOrder /\ (writes # {} \/ record = d)
              THEN UNCHANGED <<writes, failed>>
              ELSE writes' = writes \cup {<<holder, d>>} /\ failed' = FALSE

\* Enrollment captures its generation, then awaits the primary operator and assignment check.
BeginSetup == /\ current = 0 /\ setup = -1 /\ count < 2 /\ staff /\ setup' = epoch
              /\ cancelled' = FALSE
              /\ UNCHANGED <<epoch, current, count, phase, holder, issued, deadline, clock,
                             version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
              /\ UNCHANGED Rec
Install == /\ setup >= 0 /\ current = 0 /\ count < 2 /\ epoch < 4 /\ staff
           /\ (~FenceSetup \/ setup = epoch)
           /\ current' = count + 1 /\ count' = current' /\ epoch' = epoch + 1
           /\ setup' = -1 /\ badSetup' = (badSetup \/ cancelled) /\ cancelled' = FALSE
           /\ phase' = "enrolled" /\ deadline' = clock + 1 /\ admittedAt' = version
           /\ UNCHANGED <<holder, issued, clock, version, staff, result, sampled, void, leaked>>
           /\ UNCHANGED Rec
RejectSetup == /\ setup >= 0 /\ setup' = -1 /\ cancelled' = FALSE
               /\ UNCHANGED <<epoch, current, count, phase, holder, issued, deadline, clock,
                              version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
               /\ UNCHANGED Rec
Policy == staff /\ version = admittedAt
Live == current # 0 /\ (phase = "waiting" \/ clock < deadline)
Pin == /\ phase = "enrolled" /\ Live /\ Policy /\ phase' = "pinned" /\ deadline' = clock + 1
       /\ UNCHANGED <<epoch, current, count, setup, cancelled, holder, issued, clock, version,
                      admittedAt, staff, result, sampled, void, badSetup, leaked>>
       /\ UNCHANGED Rec
Trust == /\ phase = "pinned" /\ Live /\ Policy /\ phase' = "waiting" /\ deadline' = 0
         /\ UNCHANGED <<epoch, current, count, setup, cancelled, holder, issued, clock, version,
                        admittedAt, staff, result, sampled, void, badSetup, leaked>>
         /\ UNCHANGED Rec
\* A new job is for a new request, which has no deadline yet.
Start == /\ phase = "waiting" /\ Live /\ Policy /\ issued < 2
         /\ phase' = "pending" /\ holder' = issued + 1 /\ issued' = holder' /\ deadline' = clock + 1
         /\ record' = 0
         /\ UNCHANGED <<epoch, current, count, setup, cancelled, clock, version,
                        admittedAt, staff, result, sampled, void, badSetup, leaked, writes, failed>>
\* Native approval alone starts a fresh deadline; subsequent reads never move it. The onJob of
\* the approval writes it to the request (ThreadLease.job, sync).
Approve == /\ phase = "pending" /\ Live /\ Policy /\ phase' = "active" /\ deadline' = clock + 2
           /\ Write(clock + 2) /\ UNCHANGED record
           /\ UNCHANGED <<epoch, current, count, setup, cancelled, holder, issued, clock,
                          version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
\* Begin the return of successfully read page text, capturing the session, holder and deadline.
BeginResult == /\ phase = "active" /\ Live /\ result = NoResult
               /\ result' = <<current, holder, deadline>> /\ sampled' = "no" /\ void' = ~Policy
               /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                              deadline, clock, version, admittedAt, staff, badSetup, leaked>>
               /\ UNCHANGED Rec
SamplePolicy == /\ result # NoResult /\ sampled = "no"
                /\ sampled' = IF (staff \/ ~CheckOperator) /\ version = admittedAt THEN "allow" ELSE "deny"
                /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                               deadline, clock, version, admittedAt, staff, result, void, badSetup, leaked>>
                /\ UNCHANGED Rec
\* Release's current check is live(s) after the policy await. The unique issued holder models
\* both the job object (requester's job === expected) and its fresh JKT (operation's comparison).
\* Even an identically scoped second job approved at the same clock value has a new identity.
Release == /\ sampled = "allow" /\ Live /\ phase = "active" /\ current = result[1]
           /\ (~CheckHolder \/ holder = result[2]) /\ (~CheckDeadline \/ deadline = result[3])
           /\ leaked' = (leaked \/ void) /\ result' = NoResult /\ sampled' = "no" /\ void' = FALSE
           /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued, deadline,
                          clock, version, admittedAt, staff, badSetup>>
           /\ UNCHANGED Rec
Refuse == /\ result # NoResult /\ result' = NoResult /\ sampled' = "no" /\ void' = FALSE
          /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                         deadline, clock, version, admittedAt, staff, badSetup, leaked>>
          /\ UNCHANGED Rec
\* The operator extends the active lease in the native console (`e`, `E`): a scope record moves
\* the requester's deadline (`job().expires`) later, at any point of a read, its policy read too,
\* and its onJob writes it to the request.
Extend == /\ phase = "active" /\ clock < deadline /\ deadline < 4 /\ deadline' = deadline + 1
          /\ Write(deadline + 1) /\ UNCHANGED record
          /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued, clock,
                         version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
\* A write lands (`events.approved`, approvedBrowserRequest): on its job's request, which is the
\* current job's only for its holder. In order, the latest follows where the deadline moved.
Land(w) == /\ w \in writes
           /\ record' = IF w[1] = holder THEN w[2] ELSE record
           /\ IF InOrder /\ phase = "active" /\ record' # deadline
                 THEN writes' = {<<holder, deadline>>} /\ failed' = FALSE
                 ELSE writes' = writes \ {w} /\ UNCHANGED failed
           /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued, deadline,
                          clock, version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
\* It fails (D1 busy, the room's notice, the request ended meanwhile): `tell` answers false, and
\* nothing is marked written.
Fail(w) == /\ w \in writes /\ writes' = writes \ {w} /\ failed' = TRUE /\ UNCHANGED record
           /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued, deadline,
                          clock, version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
\* The minute's recheck (`arm`) of a live enrollment writes what the request still lacks.
Recheck == /\ InOrder /\ Live /\ Policy /\ phase = "active" /\ writes = {} /\ record # deadline
           /\ writes' = {<<holder, deadline>>} /\ failed' = FALSE /\ UNCHANGED record
           /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued, deadline,
                          clock, version, admittedAt, staff, result, sampled, void, badSetup, leaked>>
\* A child ending does not retire a healthy listener. No approval carries to its next job.
Finish == /\ (phase = "active" \/ phase = "pending") /\ phase' = "waiting" /\ holder' = 0
          /\ deadline' = 0 /\ void' = (result # NoResult)
          /\ UNCHANGED <<epoch, current, count, setup, cancelled, issued, clock, version,
                         admittedAt, staff, result, sampled, badSetup, leaked>>
          /\ UNCHANGED Rec
\* Parent disconnect, image replacement, object loss, idle or ingress policy failure, End now in
\* the inbox (ThreadLease.stop), or a recheck that finds the job's request no longer open.
Retire == /\ (current # 0 \/ setup >= 0) /\ epoch < 4 /\ epoch' = epoch + 1
          /\ current' = 0 /\ phase' = "none" /\ holder' = 0 /\ deadline' = 0
          /\ cancelled' = (setup >= 0) /\ void' = (result # NoResult)
          /\ UNCHANGED <<count, setup, issued, clock, version, admittedAt, staff,
                         result, sampled, badSetup, leaked>>
          /\ UNCHANGED Rec
LosePolicy == /\ (staff \/ version = 0)
              /\ ((staff /\ staff' = FALSE /\ UNCHANGED version)
                  \/ (version = 0 /\ version' = 1 /\ UNCHANGED staff))
              /\ void' = (void \/ (result # NoResult /\ sampled = "no"))
              /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                             deadline, clock, admittedAt, result, sampled, badSetup, leaked>>
              /\ UNCHANGED Rec
Tick == /\ clock < 2 /\ clock' = clock + 1
        /\ void' = (void \/ (result # NoResult /\ clock' >= result[3]))
        /\ UNCHANGED <<epoch, current, count, setup, cancelled, phase, holder, issued,
                       deadline, version, admittedAt, staff, result, sampled, badSetup, leaked>>
        /\ UNCHANGED Rec
Next == BeginSetup \/ Install \/ RejectSetup \/ Pin \/ Trust \/ Start \/ Approve \/ BeginResult \/ SamplePolicy
        \/ Release \/ Refuse \/ Extend \/ Finish \/ Retire \/ LosePolicy \/ Tick
        \/ (\E w \in writes : Land(w) \/ Fail(w)) \/ Recheck
Spec == Init /\ [][Next]_vars
TypeOK == /\ current \in 0..2 /\ epoch \in 0..4 /\ count \in 0..2 /\ holder \in 0..2
          /\ phase \in {"none", "enrolled", "pinned", "waiting", "pending", "active"} /\ deadline \in 0..4
          /\ staff \in BOOLEAN /\ sampled \in {"no", "allow", "deny"}
          /\ record \in 0..4 /\ writes \subseteq (1..2) \X (0..4) /\ failed \in BOOLEAN
NoRevivedSetup == ~badSetup
NoWithdrawnText == ~leaked
InStep == (phase = "active" /\ writes = {} /\ ~failed) => record = deadline
====
