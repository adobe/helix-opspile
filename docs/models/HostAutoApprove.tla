---- MODULE HostAutoApprove ----
(* A user-token host's own auto-approval of every organization (portal migration 0012): the portal
   tells the inbox of an access request, and the inbox approves it as the admin team would,
   reserving the organization's channel, filing it, then enrolling the person and enabling it.
   src/admin.js `autoApproveIntegration`, `approveIntegration`; src/portal/integration-requests.js
   `reserveAccess`, `enrollAccess`; docs/STATE-MACHINES.md, "Auto-approval of every organization
   of a host"; docs/models/README.md runs it.

   One organization, two people of it (a, b), each with an access request. The portal tells the
   inbox of a request when it is new and again on the person's later calls (`captureAccess`'s
   retell), so a request may be approved by two runs at once. Each run (`Flows`) is these steps,
   each one D1 statement or one call:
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
     AutoEnroll  autoEnroll on a person's call: an enabled, auto-approving channel enrolls them
                 (its member insert, and their request approved, in one batch).
     Off         the admin team turns the host off (setHostAuto), at any time, once.

   Promises: a channel is enabled only once its team and customer are filed (no message before
   its route); nobody is a member of a channel that is not enabled; nobody is enrolled twice; and
   no run of the host's auto-approval enrolls anyone once the host is off.

   Code (compared with this model; `npm run models -- --stamp HostAutoApprove` after comparing):
     src/admin.js autoApproveIntegration b1384574
     src/admin.js approveIntegration d9cb0c9f
     src/portal/integration-requests.js reserveAccess 97f04e40
     src/portal/integration-requests.js enrollBatch edce2a00
     src/portal/integration-requests.js enrollAccess c8941455
     src/portal/integration-auto.js autoEnroll 875f253c
*)
EXTENDS Naturals

CONSTANTS Flows,     \* run -> the person whose request it approves
          MaxCrash,  \* runs that fail half way, in all
          FixHostOn, \* Enroll's claim is conditional on the host being on
          FixOrder   \* Enroll waits for both rules to be filed

\* Two runs for a (one a retell), one for b.
TwoAndARetell == <<"a", "a", "b">>

F == DOMAIN Flows
P == {"a", "b"}

VARIABLES hostOn, chan, team, org, status, member, enrolls, pc, lateEnroll, crashes
vars == <<hostOn, chan, team, org, status, member, enrolls, pc, lateEnroll, crashes>>

Init == /\ hostOn = TRUE /\ chan = "none" /\ team = FALSE /\ org = FALSE
        /\ status = [p \in P |-> "pending"] /\ member = [p \in P |-> FALSE]
        /\ enrolls = [p \in P |-> 0]
        /\ pc = [f \in F |-> "read"] /\ lateEnroll = FALSE /\ crashes = 0

Read(f) == /\ pc[f] = "read"
           /\ pc' = [pc EXCEPT ![f] = IF status[Flows[f]] = "pending" /\ hostOn /\ chan # "enabled"
                                        THEN "reserve" ELSE "done"]
           /\ UNCHANGED <<hostOn, chan, team, org, status, member, enrolls, lateEnroll, crashes>>

Reserve(f) == /\ pc[f] = "reserve"
              /\ CASE chan = "enabled"  -> pc' = [pc EXCEPT ![f] = "enroll"] /\ UNCHANGED chan
                   [] chan = "reserved" -> pc' = [pc EXCEPT ![f] = "team"] /\ UNCHANGED chan
                   [] hostOn            -> chan' = "reserved" /\ pc' = [pc EXCEPT ![f] = "team"]
                   [] OTHER             -> pc' = [pc EXCEPT ![f] = "done"] /\ UNCHANGED chan
              /\ UNCHANGED <<hostOn, team, org, status, member, enrolls, lateEnroll, crashes>>

FileTeam(f) == /\ pc[f] = "team" /\ team' = TRUE /\ pc' = [pc EXCEPT ![f] = "org"]
               /\ UNCHANGED <<hostOn, chan, org, status, member, enrolls, lateEnroll, crashes>>

FileOrg(f) == /\ pc[f] = "org" /\ org' = TRUE /\ pc' = [pc EXCEPT ![f] = "enroll"]
              /\ UNCHANGED <<hostOn, chan, team, status, member, enrolls, lateEnroll, crashes>>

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
             /\ UNCHANGED <<hostOn, team, org, crashes>>

Crash(f) == /\ pc[f] \in {"reserve", "team", "org", "enroll"} /\ crashes < MaxCrash
            /\ crashes' = crashes + 1 /\ pc' = [pc EXCEPT ![f] = "done"]
            /\ UNCHANGED <<hostOn, chan, team, org, status, member, enrolls, lateEnroll>>

\* The channel, once enabled, auto-approves the organization's next members on their calls.
AutoEnroll(p) == /\ chan = "enabled" /\ ~member[p]
                 /\ member' = [member EXCEPT ![p] = TRUE]
                 /\ enrolls' = [enrolls EXCEPT ![p] = @ + 1]
                 /\ status' = [status EXCEPT ![p] = "approved"]
                 /\ UNCHANGED <<hostOn, chan, team, org, pc, lateEnroll, crashes>>

Off == /\ hostOn /\ hostOn' = FALSE
       /\ UNCHANGED <<chan, team, org, status, member, enrolls, pc, lateEnroll, crashes>>

Next == \/ Off
        \/ \E p \in P : AutoEnroll(p)
        \/ \E f \in F : Read(f) \/ Reserve(f) \/ FileTeam(f) \/ FileOrg(f) \/ Enroll(f)
                        \/ Crash(f)

Spec == Init /\ [][Next]_vars

TypeOK == /\ chan \in {"none", "reserved", "enabled"} /\ crashes \in 0..MaxCrash
          /\ pc \in [F -> {"read", "reserve", "team", "org", "enroll", "done"}]

\* No message before its route: an enabled channel is filed under its team and its customer.
Routed == chan = "enabled" => (team /\ org)

\* A member is of an enabled channel, once.
MemberOfEnabled == \A p \in P : member[p] => chan = "enabled"
Once == \A p \in P : enrolls[p] <= 1

\* Off stops the host's own auto-approval, half way too.
OffStops == ~lateEnroll
====
