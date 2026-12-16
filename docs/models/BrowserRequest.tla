---- MODULE BrowserRequest ----
(* One browser request of one thread (src/browserrequests.js), its agent's lease, the audit
   trail of its grant (`browser_grants`), End now in the inbox, and the notice that a terminal
   is linked, from two checks of the enrollment at once (the card's status poll and the
   minute's recheck) and across a new enrollment after an eviction.

   Scopes: `Items` stand for what a request and a lease hold, its sites and its scopes alike
   (`read` always): the request asks for `asked`, which its card shows; the agent's lease asks
   for `offer`; native grants `grant` of it, all or less, and the operator's console changes it
   with scope records later (any set, wider too). What the person saw on the card is the
   ceiling. The request's row records what the lease holds (`rec`, its `granted`), and each
   change of it is an audit row: `lastGrant` is the grant of the latest, `endRows` counts the
   rows of its end. Every row carries the request's operator and the time of the statement
   that writes it (both read from the request's row there), so a row is the who and when.

   Promises: no terminal can fetch a lease wider than the request for review, nor is shown an
   ask past it (NoWideOffer: its notice, job id and holder without the scope, may reach it
   first; the job is retired, and its `/job/<id>` answers 410); no running lease holds more than
   the request (NoWideGrant); no command is admitted of a scope outside both the request and
   the current grant (NoWideRun); no page text is returned for a request that is no longer open
   (NoDeadText: denied in the card while the lease was starting, refused, or ended in the
   inbox); the agent is told at most once that a terminal is linked (TellOnce); a request
   marked connected was told, or is being told (NoLostTell); the request's record of the grant
   and its audit trail never disagree, and an ended request has one end row (Agree); no
   command runs on a grant without its audit row (AuditedRun); and none runs once End now has
   ended the request, whether the thread agent was told or not (NoRunAfterEnd).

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
                wider than its offer): the job is active, holding `grant`. The request records
                it by Sync.
     Sync       ThreadLease.sync -> events.approved -> approvedBrowserRequest: the grant
                (`rec`, and approved_at) and its audit row in one batch, both on the state it
                read (pending: a denial or End now that lands first wins, and neither is
                written), then the host's `recorded` (`a.recorded`). Batch = FALSE writes the
                row in a statement of its own, after the grant's (SyncRow).
     Expand(x)  the agent asks for more on its running lease (`slicc lease expand`): the
                screened facade (ThreadLease.open, leasefacade.js screened, expandFits) answers
                an ask past the request EACCES before the requester sees it (ExpandCheck =
                FALSE lets it through to the terminal's console). The operator may approve an
                ask within it: a scope record, Scope.
     Scope(g)   a scope record from the console (the operator extended, narrowed or widened the
                lease, or approved an ask), which the requester has taken: ThreadLease.job
                throws for one past the request, and the requester stops the job, as End
                (ScopeCheck = FALSE keeps it running with it); else the grant is `g`, which
                Sync records.
     Run(x)     a command of scope `x`: ThreadLease.operation's request stage
                (ThreadLease.command) admits it only where both the request and the current
                grant have `x` (opFits; OpCheck = FALSE admits any), the grant on the record has
                it (`recorded`, after the write in flight; AuditGate = FALSE skips it), and the
                job's request is still open (EndGate = FALSE skips it). The broker checks the
                scope too; this is the host's own promise. One of a job not approved yet goes on
                for the requester to refuse (E_PENDING): no Run, as the approval is another
                event than the check, never in between.
     Read       a result: ThreadLease.operation's result stage needs the job's request open
                (ResultCheck = FALSE skips it).
     End        the job ends (a revoke or a change in the terminal, its time, the agent's own
                stop): endedBrowserRequest makes an approved request done, with its end row in
                the same batch (endApproved; Batch = FALSE: a statement after, EndRow).
     Revoke     End now (src/agent/stub.js revokeBrowser, its operator or the admin team):
                revokeBrowserRequest makes a running request (pending and approved) done, with
                who ended it and its end row, in one batch, before the thread agent is told.
     Stop       the thread agent ends the job of a request no longer open: told by the Worker
                (ThreadAgent.stopBrowser, ThreadLease.stop), or at its minute's recheck
                (ThreadLease.closed). It may come late, or not at all (the agent did not
                answer); the job's end then writes nothing (the request is done already).
     EndRow     (Batch = FALSE) the end's row, written after the request's end.

   Timing: none assumed; every step may interleave. The deadline's clock is left out: an
   expired request is not open, as a denied one, and approval after it is the same race as
   Deny's. A command's site is the requester's to check (`within`), against the grant that
   NoWideGrant keeps within the request. Native's own checks of the holder, scope and time are
   ThreadLease.tla's and slicc's; the deadline the console extends, and the request's record of
   it, too. What kind of change a row records (`changeOf`) is a label, not modeled. A command
   admitted before End now (its check read the request open) may still be under way when it
   lands; none is admitted after.

   Code (compared with this model):
     src/browserrequests.js linkedBrowserRequest 361ec22a
     src/browserrequests.js denyBrowserRequest bcb67c5b
     src/browserrequests.js refuseBrowserRequest c3cf6cad
     src/browserrequests.js approvedBrowserRequest 808cdb75
     src/browserrequests.js endApproved c51aa193
     src/browserrequests.js endedBrowserRequest 4ac360c2
     src/browserrequests.js revokeBrowserRequest 2742b358
     src/agent/browserrequest.js browserEvents 82491ba6
     src/agent/stub.js revokeBrowser 6e5d7bcd
     src/agent/browserscope.js leaseFits 8450dce9
     src/agent/browserscope.js opFits e0f35c62
     src/agent/browserscope.js expandFits b5df9e9b
     src/agent/leasefacade.js screened 4b3dfd33
     src/agent/threadlease.js ThreadLease.job 40046ffc
     src/agent/threadlease.js ThreadLease.sync 1005b15f
     src/agent/threadlease.js ThreadLease.stop a6974997
     src/agent/threadlease.js ThreadLease.closed dd46568c
     src/agent/threadlease.js ThreadLease.arm 294d10b5
     src/agent/threadlease.js ThreadLease.command 880a991d
     src/agent/threadlease.js ThreadLease.operation 5af8c3fb
     src/agent/threadlease.js ThreadLease.open 9dfed07d
     src/agent/threadlease.js ThreadLease.live dc36ca73
*)
EXTENDS Naturals
CONSTANTS CondWrite, Revert, FitCheck, ResultCheck, ExpandCheck, ScopeCheck, OpCheck,
          Batch, AuditGate, EndGate
VARIABLES status, approved, connected, told, inflight, flag, enrollments, job, asked, offer,
          grant, wideOffer, wideGrant, wideRun, deadText,
          rec, recorded, lastGrant, rowDue, endRows, endDue, revoked, unaudited, runAfterEnd
lease == <<status, approved, connected, told, inflight, flag, enrollments, job, asked, offer,
           grant, wideOffer, wideGrant, wideRun, deadText>>
audit == <<rec, recorded, lastGrant, rowDue, endRows, endDue, revoked, unaudited, runAfterEnd>>
vars == <<lease, audit>>
Checks == {"poll", "timer"}
Items == {"read", "a", "b"}
\* What a request or a lease may hold: read, and any of the rest.
Holdings == {h \in SUBSET Items : "read" \in h}
Open == status = "pending"
Init == /\ status = "pending" /\ approved = FALSE /\ connected = FALSE /\ told = 0
        /\ inflight = 0 /\ flag = FALSE /\ enrollments = 1 /\ job = "none"
        /\ asked \in Holdings /\ offer = {"read"} /\ grant = {"read"}
        /\ wideOffer = FALSE /\ wideGrant = FALSE /\ wideRun = FALSE /\ deadText = FALSE
        /\ rec = {} /\ recorded = {} /\ lastGrant = {} /\ rowDue = FALSE /\ endRows = 0
        /\ endDue = FALSE /\ revoked = FALSE /\ unaudited = FALSE /\ runAfterEnd = FALSE

\* The request ends (endApproved): done, with its end row in the same batch, or after it.
Ends == /\ status' = "done"
        /\ IF Batch THEN endRows' = endRows + 1 /\ UNCHANGED endDue
                    ELSE endDue' = TRUE /\ UNCHANGED endRows
NoEnd == UNCHANGED <<status, endRows, endDue>>

Deny == /\ status = "pending" /\ ~approved /\ status' = "denied"
        /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, job, asked, offer,
                       grant, wideOffer, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
\* `flag` is `a.told` of the current enrollment; both checks read it in the one isolate.
Tell(c) == /\ ~flag /\ flag' = TRUE
           /\ IF status = "pending" /\ ~approved /\ (~CondWrite \/ ~connected)
                 THEN connected' = TRUE /\ inflight' = inflight + 1
                 ELSE UNCHANGED <<connected, inflight>>
           /\ UNCHANGED <<status, approved, told, enrollments, job, asked, offer, grant,
                          wideOffer, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
TellOk == /\ inflight > 0 /\ inflight' = inflight - 1 /\ told' = told + 1
          /\ UNCHANGED <<status, approved, connected, flag, enrollments, job, asked, offer, grant,
                         wideOffer, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
TellFail == /\ inflight > 0 /\ inflight' = inflight - 1 /\ flag' = FALSE
            /\ connected' = IF Revert THEN FALSE ELSE connected
            /\ UNCHANGED <<status, approved, told, enrollments, job, asked, offer, grant,
                           wideOffer, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
Reenroll == /\ enrollments < 2 /\ enrollments' = enrollments + 1 /\ flag' = FALSE
            /\ UNCHANGED <<status, approved, connected, told, inflight, job, asked, offer, grant,
                           wideOffer, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
Check == /\ job = "none" /\ status = "pending" /\ ~approved
         /\ job' = "checked" /\ offer' \in Holdings
         /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, asked,
                        grant, wideOffer, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
Offer == /\ job = "checked"
         /\ IF FitCheck /\ ~(offer \subseteq asked)
               THEN /\ job' = "ended"
                    /\ status' = IF status = "pending" /\ ~approved THEN "refused" ELSE status
                    /\ UNCHANGED wideOffer
               ELSE /\ job' = "offered" /\ wideOffer' = (wideOffer \/ ~(offer \subseteq asked))
                    /\ UNCHANGED status
         /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, asked, offer,
                        grant, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
Approve == /\ job = "offered" /\ job' = "active"
           /\ grant' \in {g \in Holdings : g \subseteq offer}
           /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, asked,
                          offer, wideOffer, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
\* One write at a time (`a.writing`), of the latest grant, while the job runs.
Sync == /\ job = "active" /\ grant # recorded /\ ~rowDue
        /\ IF status = "pending"
              THEN /\ approved' = TRUE /\ rec' = grant
                   /\ IF Batch THEN /\ lastGrant' = grant /\ recorded' = grant
                                    /\ UNCHANGED rowDue
                               ELSE /\ rowDue' = TRUE /\ UNCHANGED <<lastGrant, recorded>>
              ELSE UNCHANGED <<approved, rec, lastGrant, recorded, rowDue>>
        /\ UNCHANGED <<status, connected, told, inflight, flag, enrollments, job, asked, offer,
                       grant, wideOffer, wideGrant, wideRun, deadText>>
        /\ UNCHANGED <<endRows, endDue, revoked, unaudited, runAfterEnd>>
SyncRow == /\ rowDue /\ rowDue' = FALSE /\ lastGrant' = rec /\ recorded' = rec
           /\ UNCHANGED lease
           /\ UNCHANGED <<rec, endRows, endDue, revoked, unaudited, runAfterEnd>>
Expand(x) == /\ job = "active"
             /\ wideOffer' = (wideOffer \/ (~ExpandCheck /\ ~(x \subseteq asked)))
             /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, job,
                            asked, offer, grant, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
Scope(g) == /\ job = "active"
            /\ IF ScopeCheck /\ ~(g \subseteq asked)
                  THEN /\ job' = "ended"
                       /\ IF approved /\ status = "pending" THEN Ends ELSE NoEnd
                       /\ UNCHANGED <<grant, wideGrant>>
                  ELSE /\ grant' = g /\ wideGrant' = (wideGrant \/ ~(g \subseteq asked))
                       /\ UNCHANGED job /\ NoEnd
            /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, asked, offer,
                           wideOffer, wideRun, deadText>>
            /\ UNCHANGED <<rec, recorded, lastGrant, rowDue, revoked, unaudited, runAfterEnd>>
Run(x) == /\ job = "active" /\ (~OpCheck \/ (x \in asked /\ x \in grant))
          /\ (~AuditGate \/ x \in recorded) /\ (~EndGate \/ Open)
          /\ wideRun' = (wideRun \/ ~(x \in asked /\ x \in grant))
          /\ unaudited' = (unaudited \/ x \notin lastGrant)
          /\ runAfterEnd' = (runAfterEnd \/ revoked)
          /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, job,
                         asked, offer, grant, wideOffer, wideGrant, deadText>>
          /\ UNCHANGED <<rec, recorded, lastGrant, rowDue, endRows, endDue, revoked>>
Read == /\ job = "active" /\ (~ResultCheck \/ Open)
        /\ deadText' = (deadText \/ ~Open)
        /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, job, asked,
                       offer, grant, wideOffer, wideGrant, wideRun>> /\ UNCHANGED audit
End == /\ job \in {"offered", "active"} /\ job' = "ended"
       /\ IF approved /\ status = "pending" THEN Ends ELSE NoEnd
       /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, asked, offer, grant,
                      wideOffer, wideGrant, wideRun, deadText>>
       /\ UNCHANGED <<rec, recorded, lastGrant, rowDue, revoked, unaudited, runAfterEnd>>
Revoke == /\ status = "pending" /\ approved /\ revoked' = TRUE /\ Ends
          /\ UNCHANGED <<approved, connected, told, inflight, flag, enrollments, job, asked,
                         offer, grant, wideOffer, wideGrant, wideRun, deadText>>
          /\ UNCHANGED <<rec, recorded, lastGrant, rowDue, unaudited, runAfterEnd>>
Stop == /\ ~Open /\ job \in {"offered", "active"} /\ job' = "ended"
        /\ UNCHANGED <<status, approved, connected, told, inflight, flag, enrollments, asked,
                       offer, grant, wideOffer, wideGrant, wideRun, deadText>> /\ UNCHANGED audit
EndRow == /\ endDue /\ endDue' = FALSE /\ endRows' = endRows + 1
          /\ UNCHANGED lease
          /\ UNCHANGED <<rec, recorded, lastGrant, rowDue, revoked, unaudited, runAfterEnd>>

Next == Deny \/ (\E c \in Checks : Tell(c)) \/ TellOk \/ TellFail \/ Reenroll \/ Check \/ Offer
        \/ Approve \/ Sync \/ SyncRow \/ (\E x \in SUBSET Items : x # {} /\ Expand(x))
        \/ (\E g \in Holdings : Scope(g)) \/ (\E x \in Items : Run(x)) \/ Read \/ End
        \/ Revoke \/ Stop \/ EndRow
Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in {"pending", "denied", "refused", "done"} /\ approved \in BOOLEAN
          /\ connected \in BOOLEAN /\ told \in 0..3 /\ inflight \in 0..3 /\ flag \in BOOLEAN
          /\ enrollments \in 1..2 /\ job \in {"none", "checked", "offered", "active", "ended"}
          /\ asked \in Holdings /\ offer \in Holdings /\ grant \in Holdings
          /\ rec \in Holdings \cup {{}} /\ recorded \in Holdings \cup {{}}
          /\ lastGrant \in Holdings \cup {{}} /\ endRows \in 0..2
NoWideOffer == ~wideOffer
NoWideGrant == ~wideGrant
NoWideRun == ~wideRun
NoDeadText == ~deadText
TellOnce == told <= 1
NoLostTell == connected => (told > 0 \/ inflight > 0)
\* The request's grant is its latest grant row's, and an ended request has its one end row.
Agree == /\ rec = lastGrant
         /\ endRows = IF status = "done" THEN 1 ELSE 0
AuditedRun == ~unaudited
NoRunAfterEnd == ~runAfterEnd
====
