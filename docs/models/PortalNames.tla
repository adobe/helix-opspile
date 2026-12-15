---- MODULE PortalNames ----
(* Two new tenants of the same host request the same base channel name at once. Each needs a
   fresh customer, so its inbox customer and portal channel must get the same suffix. Bounds:
   two candidate suffixes after excluding unrelated taken names, and two tenants. Host approval
   stays on, with capacity. No outside edits or cross-host claims on the inbox slugs. The model
   stops at filing the org; HostAutoApprove checks host settings, crashes, retries and enrollment.

   Read: the inbox's takenOrgs rules out customer slugs already filed. The first suggestion
   may still be taken in the portal, or the other tenant may reserve it in the meantime.
   Reserve: reserveAccess chooses the first remaining key and inserts it in one D1 statement.
   File: approveIntegration uses the returned name to find the matching inbox slug. With
   FixPair off it files the first suggestion even if the portal reserved the other one.

   Code:
     src/admin.js takenOrgs fa090efe
     src/admin.js autoApproveIntegration 0323fb93
     src/admin.js approveIntegration 51b484f4
     src/portal/integration-requests.js reserveAccess 8d41804f
*)
EXTENDS Naturals
CONSTANT FixPair
Tenants == {"a", "b"}
Names == 1..2
None == 0
VARIABLES pc, choices, reserved, filed
vars == <<pc, choices, reserved, filed>>

Init == /\ pc = [t \in Tenants |-> "read"]
        /\ choices = [t \in Tenants |-> {}]
        /\ reserved = [t \in Tenants |-> None]
        /\ filed = [t \in Tenants |-> None]

First(s) == IF 1 \in s THEN 1 ELSE 2
Used(mapping) == {mapping[t] : t \in Tenants}

Read(t) == /\ pc[t] = "read"
           /\ choices' = [choices EXCEPT ![t] = Names \ Used(filed)]
           /\ pc' = [pc EXCEPT ![t] = "reserve"]
           /\ UNCHANGED <<reserved, filed>>

Reserve(t) == LET free == choices[t] \ Used(reserved) IN
              /\ pc[t] = "reserve" /\ free # {}
              /\ reserved' = [reserved EXCEPT ![t] = First(free)]
              /\ pc' = [pc EXCEPT ![t] = "file"]
              /\ UNCHANGED <<choices, filed>>

File(t) == /\ pc[t] = "file"
           /\ filed' = [filed EXCEPT ![t] = IF FixPair THEN reserved[t] ELSE First(choices[t])]
           /\ pc' = [pc EXCEPT ![t] = "done"]
           /\ UNCHANGED <<choices, reserved>>

Next == \E t \in Tenants : Read(t) \/ Reserve(t) \/ File(t)
Spec == Init /\ [][Next]_vars
TypeOK == /\ pc \in [Tenants -> {"read", "reserve", "file", "done"}]
          /\ choices \in [Tenants -> SUBSET Names]
          /\ reserved \in [Tenants -> 0..2] /\ filed \in [Tenants -> 0..2]
Unique == reserved["a"] = None \/ reserved["a"] # reserved["b"]
Paired == \A t \in Tenants : filed[t] = None \/ filed[t] = reserved[t]
====
