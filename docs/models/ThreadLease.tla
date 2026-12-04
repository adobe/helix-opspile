---- MODULE ThreadLease ----
(* A late browser read cannot deliver text across enrollment generations. ThreadLease is
   per object (two concurrent objects are tested in test/threadlease.test.js). Two enrollments
   sequentially use this object. Enroll installs a fresh holder after the staff check; Approve
   is onJob(active), the one native decision. Begin is an authorized request. Verify is the
   asynchronous check(result) policy read. Release is its return and the requester's final
   synchronous identity/expiry check. End includes revoke, image change, disconnect and DO
   eviction: there is no restore. Refile changes the primary policy generation, including a
   move away and back. A read concurrent with a refile linearizes at its primary read; a read
   that starts after it cannot release. An enrollment change *during* that read must also
   refuse. Clock, the broker's thumbprint/signatures and HTTPS document policy are external
   inputs, not reimplemented by this model. Bounded to two jobs, one refile and one read
   in flight; interleaved second approval, deadlines and failures are allowed.

   Code (compared with this model):
     src/agent/threadlease.js ThreadLease.enroll d59cd73f
     src/agent/threadlease.js ThreadLease.retire e97413ed
     src/agent/threadlease.js ThreadLease.live a2dafba5
     src/agent/threadlease.js ThreadLease.check b73954cd
     src/agent/leasepolicy.js leasePolicy 17313066
*)
EXTENDS Naturals
CONSTANT Guard
VARIABLES job, next, phase, version, enrolled, pending, verified, bad
vars == <<job, next, phase, version, enrolled, pending, verified, bad>>
Init == /\ job = 0 /\ next = 1 /\ phase = "none" /\ version = 0 /\ enrolled = 0
        /\ pending = 0 /\ verified = FALSE /\ bad = FALSE
Enroll == /\ job = 0 /\ next <= 2
          /\ job' = next /\ next' = next + 1 /\ phase' = "pending" /\ enrolled' = version
          /\ UNCHANGED <<version, pending, verified, bad>>
Approve == /\ phase = "pending" /\ enrolled = version /\ phase' = "active"
           /\ UNCHANGED <<job, next, version, enrolled, pending, verified, bad>>
Begin == /\ phase = "active" /\ enrolled = version /\ pending = 0 /\ pending' = job
         /\ UNCHANGED <<job, next, phase, version, enrolled, verified, bad>>
Verify == /\ pending = job /\ job # 0 /\ phase = "active" /\ enrolled = version
          /\ verified' = TRUE /\ UNCHANGED <<job, next, phase, version, enrolled, pending, bad>>
Release == /\ verified /\ phase = "active" /\ (~Guard \/ pending = job)
           /\ bad' = (bad \/ pending # job) /\ pending' = 0 /\ verified' = FALSE
           /\ UNCHANGED <<job, next, phase, version, enrolled>>
End == /\ job # 0 /\ job' = 0 /\ phase' = "none"
       /\ UNCHANGED <<next, version, enrolled, pending, verified, bad>>
Refile == /\ version = 0 /\ version' = 1
          /\ UNCHANGED <<job, next, phase, enrolled, pending, verified, bad>>
Refuse == /\ pending # 0 /\ pending' = 0 /\ verified' = FALSE
          /\ UNCHANGED <<job, next, phase, version, enrolled, bad>>
Next == Enroll \/ Approve \/ Begin \/ Verify \/ Release \/ End \/ Refile \/ Refuse
Spec == Init /\ [][Next]_vars
TypeOK == /\ job \in 0..2 /\ next \in 1..3 /\ phase \in {"none", "pending", "active"}
          /\ pending \in 0..2 /\ verified \in BOOLEAN /\ bad \in BOOLEAN
SameEnrollment == ~bad
====
