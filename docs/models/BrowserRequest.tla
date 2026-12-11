---- MODULE BrowserRequest ----
(* One browser request of one thread (src/browserrequests.js), its agent's lease, and the
   notice that a terminal is linked, from two checks of the enrollment at once (the card's
   status poll and the minute's recheck) and across a new enrollment after an eviction.

   Scopes: `Items` stand for what a request and a lease hold, its sites and its scopes alike
   (`read` always): the request asks for `asked`, which its card shows; the agent's lease asks
   for `offer`; native grants `grant` of it, all or less, and the operator's console changes it
   with scope records later (any set, wider too). What the person saw on the card is the
   ceiling.

   Promises: no terminal can fetch a lease wider than the request for review, nor is shown an
   ask past it (NoWideOffer: its notice, job id and holder without the scope, may reach it
   first; the job is retired, and its `/job/<id>` answers 410); no running lease holds more than
   the request (NoWideGrant); no command is admitted of a scope outside both the request and
   the current grant (NoWideRun); no page text is returned for a request that is no longer open
   (NoDeadText: denied in the card while the lease was starting, or refused); the agent is told
   at most once that a terminal is linked (TellOnce); and a request marked connected was told,
   or is being told (NoLostTell).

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
                pending and unapproved (`asked`). The agent's lease asks for any `offer`.
     Offer      the requester's onJob(pending), after its scope-less notice: ThreadLease.job
                throws for a lease that does not fit (leaseFits: every site and scope within
                the request; FitCheck = FALSE lets it through), which retires the job, and
                refuseBrowserRequest; else the terminal may fetch it.
     Approve    native approval of all of the offer or less (the requester takes no grant
                wider than its offer): approvedBrowserRequest, where still pending and
                unapproved.
     Expand(x)  the agent asks for more on its running lease (`slicc lease expand`): the
                screened facade (ThreadLease.open, leasefacade.js screened, expandFits) answers
                an ask past the request EACCES before the requester sees it (ExpandCheck =
                FALSE lets it through to the terminal's console). The operator may approve an
                ask within it: a scope record, Scope.
     Scope(g)   a scope record from the console (the operator extended, narrowed or widened the
                lease, or approved an ask), which the requester has taken: ThreadLease.job
                throws for one past the request, and the requester stops the job, as End
                (ScopeCheck = FALSE keeps it running with it); else the grant is `g`.
     Run(x)     a command of scope `x`: ThreadLease.operation's request stage admits it only
                where both the request and the current grant have `x` (opFits; OpCheck = FALSE
                admits any). The broker checks it too; this is the host's own promise.
     Read       a result: ThreadLease.operation's result stage needs the job's request open
                (ResultCheck = FALSE skips it).
     End        the job ends: endedBrowserRequest makes an approved request done.

   Timing: none assumed; every step may interleave. The deadline's clock is left out: an
   expired request is not open, as a denied one, and approval after it is the same race as
   Deny's. A command's site is the requester's to check (`within`), against the grant that
   NoWideGrant keeps within the request. Native's own checks of the holder, scope and time are
   ThreadLease.tla's and slicc's; the deadline the console extends, and the request's record of
   it, too.

   Code (compared with this model):
     src/browserrequests.js linkedBrowserRequest 361ec22a
     src/browserrequests.js denyBrowserRequest bcb67c5b
     src/browserrequests.js refuseBrowserRequest c3cf6cad
     src/browserrequests.js approvedBrowserRequest f19a38ad
     src/browserrequests.js endedBrowserRequest 7c63c479
     src/agent/browserrequest.js browserEvents 584ed320
     src/agent/browserscope.js leaseFits 8450dce9
     src/agent/browserscope.js opFits e0f35c62
     src/agent/browserscope.js expandFits b5df9e9b
     src/agent/leasefacade.js screened 4b3dfd33
     src/agent/threadlease.js ThreadLease.job 3a7b1f91
     src/agent/threadlease.js ThreadLease.operation 9e950fa0
     src/agent/threadlease.js ThreadLease.open 95337fe1
     src/agent/threadlease.js ThreadLease.live dc36ca73
*)
EXTENDS Naturals
CONSTANTS CondWrite, Revert, FitCheck, ResultCheck, ExpandCheck, ScopeCheck, OpCheck
VARIABLES status, approved, connected, told, inflight, flag, enrollments, job, asked, offer,
          grant, wideOffer, wideGrant, wideRun, deadText
vars == <<status, approved, connected, told, inflight, flag, enrollments, job, asked, offer,
          grant, wideOffer, wideGrant, wideRun, deadText>>
Checks == {"poll", "timer"}
Items == {"read", "a", "b"}
\* What a request or a lease may hold: read, and any of the rest.
Holdings == {h \in SUBSET Items : "read" \in h}
Open == status = "pending"
Init == /\ status = "pending" /\ approved = FALSE /\ connected = FALSE /\ told = 0
        /\ inflight = 0 /\ flag = FALSE /\ enrollments = 1 /\ job = "none"
        /\ asked \in Holdings /\ offer = {"read"} /\ grant = {"read"}
        /\ wideOffer = FALSE /\ wideGrant = FALSE /\ wideRun = FALSE /\ deadText = FALSE

Deny == /\ status = "pending" /\ ~approved /\ status' = "denied"
        /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, job, asked, offer,
                       grant, wideOffer, wideGrant, wideRun, deadText>>
\* `flag` is `a.told` of the current enrollment; both checks read it in the one isolate.
Tell(c) == /\ ~flag /\ flag' = TRUE
           /\ IF status = "pending" /\ ~approved /\ (~CondWrite \/ ~connected)
                 THEN connected' = TRUE /\ inflight' = inflight + 1
                 ELSE UNCHANGED <<connected, inflight>>
           /\ UNCHANGED <<status, approved, told, enrollments, job, asked, offer, grant,
                          wideOffer, wideGrant, wideRun, deadText>>
TellOk == /\ inflight > 0 /\ inflight' = inflight - 1 /\ told' = told + 1
          /\ UNCHANGED <<status, approved, connected, flag, enrollments, job, asked, offer, grant,
                         wideOffer, wideGrant, wideRun, deadText>>
TellFail == /\ inflight > 0 /\ inflight' = inflight - 1 /\ flag' = FALSE
            /\ connected' = IF Revert THEN FALSE ELSE connected
            /\ UNCHANGED <<status, approved, told, enrollments, job, asked, offer, grant,
                           wideOffer, wideGrant, wideRun, deadText>>
Reenroll == /\ enrollments < 2 /\ enrollments' = enrollments + 1 /\ flag' = FALSE
            /\ UNCHANGED <<status, approved, connected, told, inflight, job, asked, offer, grant,
                           wideOffer, wideGrant, wideRun, deadText>>
Check == /\ job = "none" /\ status = "pending" /\ ~approved
         /\ job' = "checked" /\ offer' \in Holdings
         /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, asked,
                        grant, wideOffer, wideGrant, wideRun, deadText>>
Offer == /\ job = "checked"
         /\ IF FitCheck /\ ~(offer \subseteq asked)
               THEN /\ job' = "ended"
                    /\ status' = IF status = "pending" /\ ~approved THEN "refused" ELSE status
                    /\ UNCHANGED wideOffer
               ELSE /\ job' = "offered" /\ wideOffer' = (wideOffer \/ ~(offer \subseteq asked))
                    /\ UNCHANGED status
         /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, asked, offer,
                        grant, wideGrant, wideRun, deadText>>
Approve == /\ job = "offered" /\ job' = "active"
           /\ grant' \in {g \in Holdings : g \subseteq offer}
           /\ approved' = (approved \/ status = "pending")
           /\ UNCHANGED <<status, connected, told, inflight, flag, enrollments, asked, offer,
                          wideOffer, wideGrant, wideRun, deadText>>
Expand(x) == /\ job = "active"
             /\ wideOffer' = (wideOffer \/ (~ExpandCheck /\ ~(x \subseteq asked)))
             /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, job,
                            asked, offer, grant, wideGrant, wideRun, deadText>>
Scope(g) == /\ job = "active"
            /\ IF ScopeCheck /\ ~(g \subseteq asked)
                  THEN /\ job' = "ended"
                       /\ status' = IF approved /\ status = "pending" THEN "done" ELSE status
                       /\ UNCHANGED <<grant, wideGrant>>
                  ELSE /\ grant' = g /\ wideGrant' = (wideGrant \/ ~(g \subseteq asked))
                       /\ UNCHANGED <<status, job>>
            /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, asked, offer,
                           wideOffer, wideRun, deadText>>
Run(x) == /\ job = "active" /\ (~OpCheck \/ (x \in asked /\ x \in grant))
          /\ wideRun' = (wideRun \/ ~(x \in asked /\ x \in grant))
          /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, job,
                         asked, offer, grant, wideOffer, wideGrant, deadText>>
Read == /\ job = "active" /\ (~ResultCheck \/ Open)
        /\ deadText' = (deadText \/ ~Open)
        /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, job, asked,
                       offer, grant, wideOffer, wideGrant, wideRun>>
End == /\ job \in {"offered", "active"} /\ job' = "ended"
       /\ status' = IF approved /\ status = "pending" THEN "done" ELSE status
       /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, asked, offer, grant,
                      wideOffer, wideGrant, wideRun, deadText>>

Next == Deny \/ (\E c \in Checks : Tell(c)) \/ TellOk \/ TellFail \/ Reenroll \/ Check \/ Offer
        \/ Approve \/ (\E x \in SUBSET Items : x # {} /\ Expand(x)) \/ (\E g \in Holdings : Scope(g))
        \/ (\E x \in Items : Run(x)) \/ Read \/ End
Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in {"pending", "denied", "refused", "done"} /\ approved \in BOOLEAN
          /\ connected \in BOOLEAN /\ told \in 0..3 /\ inflight \in 0..3 /\ flag \in BOOLEAN
          /\ enrollments \in 1..2 /\ job \in {"none", "checked", "offered", "active", "ended"}
          /\ asked \in Holdings /\ offer \in Holdings /\ grant \in Holdings
NoWideOffer == ~wideOffer
NoWideGrant == ~wideGrant
NoWideRun == ~wideRun
NoDeadText == ~deadText
TellOnce == told <= 1
NoLostTell == connected => (told > 0 \/ inflight > 0)
====
