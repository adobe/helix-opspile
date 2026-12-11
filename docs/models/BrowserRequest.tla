---- MODULE BrowserRequest ----
(* One browser request of one thread (src/browserrequests.js), its agent's lease, and the
   notice that a terminal is linked, from two checks of the enrollment at once (the card's
   status poll and the minute's recheck) and across a new enrollment after an eviction.

   Promises: no terminal can fetch a lease wider than the request for review, nor is shown an
   ask to widen it (NoWideOffer: its notice, job id and holder without the scope, may reach it
   first; the job is retired, and its `/job/<id>` answers 410); no page text
   is returned for a request that is no longer open (NoDeadText: denied in the card while the
   lease was starting, or refused); the agent is told at most once that a terminal is linked
   (TellOnce); and a request marked connected was told, or is being told (NoLostTell).

   Actions, in the code's words:
     Deny       denyBrowserRequest: pending and not approved -> denied.
     Tell(c)    ThreadLease.live notices the trusted listener (`a.told` false) and calls
                events.linked: linkedBrowserRequest sets connected_at where it is NULL
                (CondWrite = FALSE drops that condition), then tellAgent.
     TellOk     the agent got the sidebar message.
     TellFail   it did not: connected_at is set back (Revert = FALSE keeps it), and `a.told`
                is false again, so the next check tries again.
     Reenroll   a new enrollment (after an eviction): its `a.told` starts false.
     Check      ThreadLease.operation, request stage of `start`: the open request must be
                pending and unapproved (`asked`). The agent picks a scope that fits or not.
     Offer      the requester's onJob(pending), after its scope-less notice: ThreadLease.job
                throws for a lease that does not fit (leaseFits: every site within the request,
                reading only; FitCheck = FALSE lets it through), which retires the job, and
                refuseBrowserRequest; else the terminal may fetch it.
     Approve    native approval: approvedBrowserRequest, where still pending and unapproved.
     Expand     the agent asks for more on its running lease (`slicc lease expand`, slicc
                1.89.0): ThreadLease.operation's request stage admits only the ops of reading
                (READS), so the ask never reaches the terminal's console (ExpandCheck = FALSE
                lets it through, a wider ask for review).
     Read       a result: ThreadLease.operation's result stage needs the job's request open
                (ResultCheck = FALSE skips it).
     End        the job ends: endedBrowserRequest makes an approved request done.

   Timing: none assumed; every step may interleave. The deadline's clock is left out: an
   expired request is not open, as a denied one, and approval after it is the same race as
   Deny's. Native's own checks of the holder, scope and time are ThreadLease.tla's and slicc's.

   Code (compared with this model):
     src/browserrequests.js linkedBrowserRequest 361ec22a
     src/browserrequests.js denyBrowserRequest bcb67c5b
     src/browserrequests.js refuseBrowserRequest c3cf6cad
     src/browserrequests.js approvedBrowserRequest 7e6354ed
     src/browserrequests.js endedBrowserRequest 7c63c479
     src/agent/browserrequest.js browserEvents f5e96613
     src/agent/threadlease.js ThreadLease.job afe7f207
     src/agent/threadlease.js ThreadLease.operation f1866382
     src/agent/threadlease.js ThreadLease.live dc36ca73
*)
EXTENDS Naturals
CONSTANTS CondWrite, Revert, FitCheck, ResultCheck, ExpandCheck
VARIABLES status, approved, connected, told, inflight, flag, enrollments, job, fit,
          wideOffer, deadText
vars == <<status, approved, connected, told, inflight, flag, enrollments, job, fit,
          wideOffer, deadText>>
Checks == {"poll", "timer"}
Open == status = "pending"
Init == /\ status = "pending" /\ approved = FALSE /\ connected = FALSE /\ told = 0
        /\ inflight = 0 /\ flag = FALSE /\ enrollments = 1 /\ job = "none" /\ fit = TRUE
        /\ wideOffer = FALSE /\ deadText = FALSE

Deny == /\ status = "pending" /\ ~approved /\ status' = "denied"
        /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, job, fit, wideOffer, deadText>>
\* `flag` is `a.told` of the current enrollment; both checks read it in the one isolate.
Tell(c) == /\ ~flag /\ flag' = TRUE
           /\ IF status = "pending" /\ ~approved /\ (~CondWrite \/ ~connected)
                 THEN connected' = TRUE /\ inflight' = inflight + 1
                 ELSE UNCHANGED <<connected, inflight>>
           /\ UNCHANGED <<status, approved, told, enrollments, job, fit, wideOffer, deadText>>
TellOk == /\ inflight > 0 /\ inflight' = inflight - 1 /\ told' = told + 1
          /\ UNCHANGED <<status, approved, connected, flag, enrollments, job, fit, wideOffer, deadText>>
TellFail == /\ inflight > 0 /\ inflight' = inflight - 1 /\ flag' = FALSE
            /\ connected' = IF Revert THEN FALSE ELSE connected
            /\ UNCHANGED <<status, approved, told, enrollments, job, fit, wideOffer, deadText>>
Reenroll == /\ enrollments < 2 /\ enrollments' = enrollments + 1 /\ flag' = FALSE
            /\ UNCHANGED <<status, approved, connected, told, inflight, job, fit, wideOffer, deadText>>
Check == /\ job = "none" /\ status = "pending" /\ ~approved
         /\ job' = "checked" /\ fit' \in BOOLEAN
         /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, wideOffer, deadText>>
Offer == /\ job = "checked"
         /\ IF FitCheck /\ ~fit
               THEN /\ job' = "ended"
                    /\ status' = IF status = "pending" /\ ~approved THEN "refused" ELSE status
                    /\ UNCHANGED wideOffer
               ELSE /\ job' = "offered" /\ wideOffer' = (wideOffer \/ ~fit)
                    /\ UNCHANGED status
         /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, fit, deadText>>
Approve == /\ job = "offered" /\ job' = "active"
           /\ approved' = (approved \/ status = "pending")
           /\ UNCHANGED <<status, connected, told, inflight, flag, enrollments, fit, wideOffer, deadText>>
Expand == /\ job = "active" /\ wideOffer' = (wideOffer \/ ~ExpandCheck)
          /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, job, fit, deadText>>
Read == /\ job = "active" /\ (~ResultCheck \/ Open)
        /\ deadText' = (deadText \/ ~Open)
        /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, job, fit, wideOffer>>
End == /\ job \in {"offered", "active"} /\ job' = "ended"
       /\ status' = IF approved /\ status = "pending" THEN "done" ELSE status
       /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, fit, wideOffer, deadText>>

Next == Deny \/ (\E c \in Checks : Tell(c)) \/ TellOk \/ TellFail \/ Reenroll \/ Check \/ Offer
        \/ Approve \/ Expand \/ Read \/ End
Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in {"pending", "denied", "refused", "done"} /\ approved \in BOOLEAN
          /\ connected \in BOOLEAN /\ told \in 0..3 /\ inflight \in 0..3 /\ flag \in BOOLEAN
          /\ enrollments \in 1..2 /\ job \in {"none", "checked", "offered", "active", "ended"}
NoWideOffer == ~wideOffer
NoDeadText == ~deadText
TellOnce == told <= 1
NoLostTell == connected => (told > 0 \/ inflight > 0)
====
