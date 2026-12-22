---- MODULE ModelLineups ----
(* The agents' models changed from two tabs, while a thread's agent opens and works.
   docs/STATE-MACHINES.md, "Models' lineup"; `npm run models` checks it.

   Load, Save  a tab's form is made from the version it loaded (`body.version`). saveLineup: the
               new models are asked first, which takes seconds, so the version read then may be
               old at the insert: INSERT ... WHERE MAX(version) = the one it was made from (Check).
               Without, it writes the next version all the same.
   Begin       the agent reads the lineup (syncLineup): as Pi opens (`open`), or before it is told
               anything (syncTools). Two reads can be under way at once.
   Read        D1 answers with the latest version at that time.
   Fail        D1 does not, or the object is evicted: the read is forgotten. The lineup in memory
               or in storage stays (both `kept`), and nothing is pinned.
   Keep        agent.lineup and storage, a newer version only (Newer). Without, whatever was read.
   Pin         pinnedArm, once, in the first open, with the lineup kept then: the version whose
               phase the thread is judged in, and one of its models. Opens share the decision
               (`pinning`, Share); a pin in storage is read, never decided again. The hash picks
               one model per version; which one does not matter, so every one is tried.
   Asked       askedModel at any time: the pin's model while the kept lineup has it, else its base.
   Counted     livePin: the use is counted for the pin's phase while the kept lineup is that one.
   Record      agent_arms; a failure and a retry stutter, as the pin stands in storage first.

   Bounds: versions 0 (AGENT_MODEL alone) to 3, their models fixed: 1 splits a and b, 2 makes c the
   base and keeps a, 3 has c alone. Two tabs, two reads. No timing assumed, no liveness.
   Broken: a save without the version check undoes another it never saw. BrokenStale: an old read
   comes last, and the agent goes back to a lineup that is over. BrokenPin: two opens decide apart.

   Code (compared with this model; npm run models -- --stamp ModelLineups):
     src/lineups.js saveLineup 12029c7c
     src/lineups.js currentLineup 7c211b76
     src/agent/arms.js syncLineup 44427aa3
     src/agent/arms.js pinnedArm 9eaac40e
     src/agent/arms.js chosen 6e8e6569
     src/agent/arms.js livePin 6525904f
     src/agent/agent.js ThreadAgent.currentArm dd3401aa
*)
EXTENDS Naturals, FiniteSets
CONSTANTS Check, Newer, Share
Tabs == 1..2
Reads == 1..2
Last == 3
Base(v) == IF v < 2 THEN "a" ELSE "c"
Models(v) == CASE v = 0 -> {} [] v = 1 -> {"a", "b"} [] v = 2 -> {"c", "a"} [] v = 3 -> {"c"}
None == 99
VARIABLES version, made, form, pc, open, got, kept, pins, recorded
vars == <<version, made, form, pc, open, got, kept, pins, recorded>>

Init == /\ version = 0 /\ made = [v \in 1..Last |-> None]
        /\ form = [t \in Tabs |-> None]
        /\ pc = [i \in Reads |-> "idle"] /\ open = [i \in Reads |-> FALSE]
        /\ got = [i \in Reads |-> 0]
        /\ kept = None /\ pins = {} /\ recorded = {}

Load(t) == /\ form[t] = None /\ form' = [form EXCEPT ![t] = version]
           /\ UNCHANGED <<version, made, pc, open, got, kept, pins, recorded>>
Save(t) == /\ form[t] # None /\ version < Last
           /\ form' = [form EXCEPT ![t] = None]
           /\ IF Check /\ form[t] # version THEN UNCHANGED <<version, made>>
              ELSE /\ version' = version + 1
                   /\ made' = [made EXCEPT ![version + 1] = form[t]]
           /\ UNCHANGED <<pc, open, got, kept, pins, recorded>>

\* An open decides the pin, if there is none yet; another open meanwhile waits for it (Share).
Begin(i) == /\ pc[i] = "idle"
            /\ \E o \in BOOLEAN :
                 /\ o => pins = {} /\ (~Share \/ \A j \in Reads : pc[j] = "idle" \/ ~open[j])
                 /\ open' = [open EXCEPT ![i] = o]
            /\ pc' = [pc EXCEPT ![i] = "read"]
            /\ UNCHANGED <<version, made, form, got, kept, pins, recorded>>
Read(i) == /\ pc[i] = "read" /\ pc' = [pc EXCEPT ![i] = "keep"]
           /\ got' = [got EXCEPT ![i] = version]
           /\ UNCHANGED <<version, made, form, open, kept, pins, recorded>>
\* A failed read of an agent that has a lineup goes on with it; of one without, it ends.
Fail(i) == /\ pc[i] # "idle"
           /\ pc' = [pc EXCEPT ![i] = IF pc[i] = "read" /\ open[i] /\ kept # None THEN "pin" ELSE "idle"]
           /\ UNCHANGED <<version, made, form, open, got, kept, pins, recorded>>
Keep(i) == /\ pc[i] = "keep"
           /\ kept' = IF Newer /\ kept # None /\ got[i] <= kept THEN kept ELSE got[i]
           /\ pc' = [pc EXCEPT ![i] = IF open[i] THEN "pin" ELSE "idle"]
           /\ UNCHANGED <<version, made, form, open, got, pins, recorded>>
\* A pin is the version and the model; a lineup of one model, or none, pins to none for good.
Pin(i) == /\ pc[i] = "pin" /\ pc' = [pc EXCEPT ![i] = "idle"]
          /\ IF Cardinality(Models(kept)) > 1
             THEN \E m \in Models(kept) : pins' = pins \cup {<<kept, m>>}
             ELSE pins' = pins \cup {<<0, "none">>}
          /\ UNCHANGED <<version, made, form, open, got, kept, recorded>>
Record == /\ recorded' = recorded \cup {p \in pins : p[1] # 0}
          /\ UNCHANGED <<version, made, form, pc, open, got, kept, pins>>

Next == Record \/ (\E t \in Tabs : Load(t) \/ Save(t))
        \/ (\E i \in Reads : Begin(i) \/ Read(i) \/ Fail(i) \/ Keep(i) \/ Pin(i))
Spec == Init /\ [][Next]_vars

Asked(p) == IF p[2] \in Models(kept) THEN p[2] ELSE Base(kept)
TypeOK == /\ version \in 0..Last /\ kept \in (0..version) \cup {None}
          /\ recorded \subseteq pins /\ \A i \in Reads : pc[i] \in {"idle", "read", "keep", "pin"}
\* Every version was made from the one before it: no change is undone unseen.
NothingLost == \A v \in 1..version : made[v] = v - 1
\* A thread is of one model, decided once.
OneDecision == Cardinality(pins) <= 1
\* What is counted for a phase's arm ran on that arm's model.
CountedAsRun == \A p \in pins : (kept = p[1] /\ kept # 0) => Asked(p) = p[2]
\* An agent never goes back to a lineup that is over.
NeverBack == [][kept # None => (kept' # None /\ kept' >= kept)]_vars
====
