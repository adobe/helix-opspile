---- MODULE HostAutoApprove ----
(* A user-token host's own auto-approval of every organization (portal migration 0012): the portal
   tells the inbox of an access request, and the inbox approves it as the admin team would,
   reserving the organization's channel, filing it, then enrolling the person and enabling it.
   src/admin.js `autoApproveIntegration`, `approveIntegration`; src/portal/integration-requests.js
   `captureAccess`, `reserveAccess`, `enrollAccess`; src/portal/integration-auth.js `ask`;
   docs/STATE-MACHINES.md, "Auto-approval of every organization of a host"; docs/models/README.md
   runs it.

   One organization, two people of it (a, b). A person who is not a member asks for access only by
   sending a valid post (`ask`, `threads:create`): the portal records and announces their request,
   when it is new and again on their later sends (`captureAccess`'s retell), so a request may be
   approved by two runs at once. Their reads tell the inbox nothing. Each run (`Flows`) starts
   only once its person was told of, and is these steps, each one D1 statement or one call:
     Read      getIntegrationRequest: the request, the host's setting, the organization's channel.
               Not pending, the host off, or an enabled channel: not this run's (done).
     Reserve   reserveAccess with auto: the channel reserved by another run is resumed; a new one
               is inserted only WHERE the host is on (else refused: done). Enabled meanwhile:
               `existing`, nothing to file.
     FileTeam  assign: the manual rule of the team, then
     FileOrg   assign: the manual rule of the customer. Each idempotent (an existing rule updated).
     Enroll    enrollAccess with auto: one batch claimed by UPDATE ... WHERE status = 'pending'
               AND the host is on; the member, and the reserved channel enabled.
     Crash     D1, the portal or the Worker fails after any step: the run stops where it is.
   The portal's own steps beside them:
     Send        a person sends: a member of the enabled channel posts; anyone else is recorded,
                 the inbox told, and the send waits.
     Woke        the wait ends (the run finished, or SEND_WAIT_MS passed, in any order with the
                 run's steps): the send finds the person again and posts only as a member of the
                 enabled channel, else is refused (403, request pending) and may send again.
     Look        a person who is not a member reads: tells the inbox nothing.
     AutoEnroll  autoEnroll on a person's call, a read too: an enabled, auto-approving channel
                 enrolls them (its member insert, and their request approved, in one batch).
     Off         the admin team turns the host off (setHostAuto), at any time, once.

   Promises: a channel is enabled only once its team and customer are filed (no message before
   its route); nobody is a member of a channel that is not enabled; nobody is enrolled twice; no
   run of the host's auto-approval enrolls anyone once the host is off; no channel is made for an
   organization nobody sent from; and a send posts only as a member of the enabled channel.

   Code (compared with this model; `npm run models -- --stamp HostAutoApprove` after comparing):
     src/admin.js autoApproveIntegration 0323fb93
     src/admin.js approveIntegration 51b484f4
     src/portal/integration-requests.js reserveAccess 8d41804f
     src/portal/integration-requests.js enrollBatch edce2a00
     src/portal/integration-requests.js enrollAccess c8941455
     src/portal/integration-auto.js autoEnroll 875f253c
     src/portal/integration-auth.js ask c3f4c806
     src/portal/integration-requests.js captureAccess 9f031b2b
*)
EXTENDS Naturals

CONSTANTS Flows,     \* run -> the person whose request it approves
          MaxCrash,  \* runs that fail half way, in all
          FixHostOn, \* Enroll's claim is conditional on the host being on
          FixOrder,  \* Enroll waits for both rules to be filed
          FixRefind, \* a send that waited finds the person again before it posts
          FixSendOnly \* only a send tells the inbox of a request, not a read

\* Two runs for a (one a retell), one for b.
TwoAndARetell == <<"a", "a", "b">>

F == DOMAIN Flows
P == {"a", "b"}

VARIABLES hostOn, chan, team, org, status, member, enrolls, pc, lateEnroll, crashes,
          sendPc,  \* person -> their send: idle, wait, posted, refused
          sent,    \* person -> they sent while not a member
          told     \* person -> the inbox was told of their request
run == <<hostOn, chan, team, org, status, member, enrolls, pc, lateEnroll, crashes>>
vars == <<run, sendPc, sent, told>>

Init == /\ hostOn = TRUE /\ chan = "none" /\ team = FALSE /\ org = FALSE
        /\ status = [p \in P |-> "pending"] /\ member = [p \in P |-> FALSE]
        /\ enrolls = [p \in P |-> 0]
        /\ pc = [f \in F |-> "read"] /\ lateEnroll = FALSE /\ crashes = 0
        /\ sendPc = [p \in P |-> "idle"] /\ sent = [p \in P |-> FALSE]
        /\ told = [p \in P |-> FALSE]

Read(f) == /\ pc[f] = "read" /\ told[Flows[f]]
           /\ pc' = [pc EXCEPT ![f] = IF status[Flows[f]] = "pending" /\ hostOn /\ chan # "enabled"
                                        THEN "reserve" ELSE "done"]
           /\ UNCHANGED <<hostOn, chan, team, org, status, member, enrolls, lateEnroll, crashes>>
           /\ UNCHANGED <<sendPc, sent, told>>

Reserve(f) == /\ pc[f] = "reserve"
              /\ CASE chan = "enabled"  -> pc' = [pc EXCEPT ![f] = "enroll"] /\ UNCHANGED chan
                   [] chan = "reserved" -> pc' = [pc EXCEPT ![f] = "team"] /\ UNCHANGED chan
                   [] hostOn            -> chan' = "reserved" /\ pc' = [pc EXCEPT ![f] = "team"]
                   [] OTHER             -> pc' = [pc EXCEPT ![f] = "done"] /\ UNCHANGED chan
              /\ UNCHANGED <<hostOn, team, org, status, member, enrolls, lateEnroll, crashes>>
              /\ UNCHANGED <<sendPc, sent, told>>

FileTeam(f) == /\ pc[f] = "team" /\ team' = TRUE /\ pc' = [pc EXCEPT ![f] = "org"]
               /\ UNCHANGED <<hostOn, chan, org, status, member, enrolls, lateEnroll, crashes>>
               /\ UNCHANGED <<sendPc, sent, told>>

FileOrg(f) == /\ pc[f] = "org" /\ org' = TRUE /\ pc' = [pc EXCEPT ![f] = "enroll"]
              /\ UNCHANGED <<hostOn, chan, team, status, member, enrolls, lateEnroll, crashes>>
              /\ UNCHANGED <<sendPc, sent, told>>

Enroll(f) == LET p == Flows[f] IN
             /\ \/ pc[f] = "enroll"
                \/ ~FixOrder /\ pc[f] \in {"team", "org"}
             /\ IF status[p] = "pending" /\ (hostOn \/ ~FixHostOn) /\ ~member[p]
                  THEN /\ status' = [status EXCEPT ![p] = "approved"]
                       /\ member' = [member EXCEPT ![p] = TRUE]
                       /\ enrolls' = [enrolls EXCEPT ![p] = @ + 1]
                       /\ chan' = "enabled"
                       /\ lateEnroll' = (lateEnroll \/ ~hostOn)
                  ELSE UNCHANGED <<status, member, enrolls, chan, lateEnroll>>
             /\ pc' = [pc EXCEPT ![f] = "done"]
             /\ UNCHANGED <<hostOn, team, org, crashes, sendPc, sent, told>>

Crash(f) == /\ pc[f] \in {"reserve", "team", "org", "enroll"} /\ crashes < MaxCrash
            /\ crashes' = crashes + 1 /\ pc' = [pc EXCEPT ![f] = "done"]
            /\ UNCHANGED <<hostOn, chan, team, org, status, member, enrolls, lateEnroll>>
            /\ UNCHANGED <<sendPc, sent, told>>

\* The channel, once enabled, auto-approves the organization's next members on their calls.
AutoEnroll(p) == /\ chan = "enabled" /\ ~member[p]
                 /\ member' = [member EXCEPT ![p] = TRUE]
                 /\ enrolls' = [enrolls EXCEPT ![p] = @ + 1]
                 /\ status' = [status EXCEPT ![p] = "approved"]
                 /\ UNCHANGED <<hostOn, chan, team, org, pc, lateEnroll, crashes, sendPc, sent, told>>

Off == /\ hostOn /\ hostOn' = FALSE
       /\ UNCHANGED <<chan, team, org, status, member, enrolls, pc, lateEnroll, crashes>>
       /\ UNCHANGED <<sendPc, sent, told>>

Admitted(p) == member[p] /\ chan = "enabled"

\* A send: a member posts; anyone else is recorded, the inbox told, and the send waits for it.
Send(p) == /\ sendPc[p] \in {"idle", "refused"}
           /\ IF Admitted(p)
                THEN sendPc' = [sendPc EXCEPT ![p] = "posted"] /\ UNCHANGED <<sent, told>>
                ELSE /\ sendPc' = [sendPc EXCEPT ![p] = "wait"]
                     /\ sent' = [sent EXCEPT ![p] = TRUE]
                     /\ told' = [told EXCEPT ![p] = TRUE]
           /\ UNCHANGED run

\* The wait ends, whether or not the run finished: the send posts only if the person is admitted.
Woke(p) == /\ sendPc[p] = "wait"
           /\ sendPc' = [sendPc EXCEPT ![p] = IF Admitted(p) \/ ~FixRefind THEN "posted"
                                                                       ELSE "refused"]
           /\ UNCHANGED <<run, sent, told>>

\* A read of someone who is not a member asks for nothing.
Look(p) == /\ ~Admitted(p)
           /\ told' = IF FixSendOnly THEN told ELSE [told EXCEPT ![p] = TRUE]
           /\ UNCHANGED <<run, sendPc, sent>>

Next == \/ Off
        \/ \E p \in P : AutoEnroll(p) \/ Send(p) \/ Woke(p) \/ Look(p)
        \/ \E f \in F : Read(f) \/ Reserve(f) \/ FileTeam(f) \/ FileOrg(f) \/ Enroll(f)
                        \/ Crash(f)

Spec == Init /\ [][Next]_vars

TypeOK == /\ chan \in {"none", "reserved", "enabled"} /\ crashes \in 0..MaxCrash
          /\ pc \in [F -> {"read", "reserve", "team", "org", "enroll", "done"}]
          /\ sendPc \in [P -> {"idle", "wait", "posted", "refused"}]

\* No message before its route: an enabled channel is filed under its team and its customer.
Routed == chan = "enabled" => (team /\ org)

\* A member is of an enabled channel, once.
MemberOfEnabled == \A p \in P : member[p] => chan = "enabled"
Once == \A p \in P : enrolls[p] <= 1

\* Off stops the host's own auto-approval, half way too.
OffStops == ~lateEnroll

\* Reading asks for nothing: no channel for an organization nobody sent from.
NoSendNoChannel == chan # "none" => \E p \in P : sent[p]

\* A send that waited posts only as a member of the enabled channel.
PostedAsMember == \A p \in P : sendPc[p] = "posted" => Admitted(p)
====
