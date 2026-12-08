---- MODULE ComposerKeep ----
(* What was typed in a thread's reply box and not sent, kept in localStorage for the next page:
   the page (ui/inbox.js, "reply boxes kept"), `state.composers` (`Composers`) and the store
   `opspile.composers.<person>`. docs/STATE-MACHINES.md, "Reply box"; docs/models/README.md runs it.

   One person, one thread, two pages (tabs of one browser; a reload is a Leave and a Load of the
   same page). The thread's inbox entry is its root `m` until it is folded into a group, after
   which the entry is the group `g` and `m` one of its members (Rethread: the server's, any time).

   The steps, each one task of a page:
     Load      the page starts: `restoreComposers` reads the store, every box it has
     Open      the thread opens at its entry (`openThread`): with FixMembers the group takes in
               its roots' boxes first (`adoptMemberComposers`), then `composerFor` makes an empty
               box where there is none (`Composers.set`, which `keepComposer` marks changed)
     Remap     the open root was folded into its group meanwhile: its box goes to the group
               (`openThread`, `entryKey`; with FixMoves `moveComposer`)
     Type      the person writes in the open box (`oninput`)
     Send      the person sends it: the box is emptied at once (`send`, `sendAsApp`; with
               FixSendSaves `emptyComposer`, which saves it in the same task)
     Save      the moment after a change, or as the page is hidden or left: `saveComposers`,
               `flushComposers`: one read and one write of the store
     Follow    another page's write arrives (the `storage` event): with FixFollow, a box this page
               did not change since it last saw the store takes the store's value
               (`followComposers`), and text that comes to the root of the group the page shows
               goes to the group (`moveComposer`)
     Leave     the page goes (pagehide saves first: only a page with nothing unsaved goes)

   Timing (`Timing`): the person acts in one page at a time. Going to another tab hides the page
   (`visibilitychange`, which saves), the other page's storage events are in before the person
   can act on it, and a page that shows the root of a group fetches the thread again (the group's
   room event), and Remaps, before the person acts there again. A store read and its write are
   one step: they run in one task, microseconds apart, and the person does not save in two tabs
   at once. A crash within the 300 ms after a keystroke loses that keystroke: left out (Leave
   saves first). A storage event is the store's value when it was written; two writes before it
   arrives are its last one, which, without FixReread, the page takes as it is.

   Promises:
     NoLoss        the text the person wrote last and did not send is in the store, once the
                   pages are quiet (nothing unsaved, every event in, no page showing a root that
                   is in a group); ComposerKeepDeaf.cfg checks it without the storage events
     Shown         a page that has the thread open shows that text, once quiet
     NotResent     no page shows text that was sent, and the store holds none, once quiet: a
                   reload or another tab does not put a sent reply back in a box

   Text is modelled as the pieces in it: typing adds one, a box moved to the group with the
   group's own text has both (`joinTexts`), sending sends all of a box.

   Left out: the draft (a box that holds it unchanged is kept as an empty box: the draft is on
   the server), mentions (they go with the text), the week's expiry, files, the Undo of a sent
   reply (`backInBox`, the person writing it again), a box emptied by hand (saved a moment later,
   as any change), the new thread's composer, and viewing as somebody else (nothing is kept).

   Code (compared with this model; `npm run models -- --stamp ComposerKeep` after comparing again):
     ui/inbox.js Composers.set 9e1c8d10
     ui/inbox.js Composers.delete b96a5416
     ui/inbox.js composerFor c5e58436
     ui/inbox.js storedComposers 5dfab773
     ui/inbox.js keepComposer 7c330139
     ui/inbox.js ownComposer 3453f1ec
     ui/inbox.js keptComposer 485ff62f
     ui/inbox.js flushComposers a8c6e088
     ui/inbox.js writeComposers df45360c
     ui/inbox.js saveComposers 03c64b36
     ui/inbox.js composerFromStore 26c5d734
     ui/inbox.js restoreComposers 0f02d728
     ui/inbox.js joinTexts 120bcdb2
     ui/inbox.js moveComposer 46d0cc71
     ui/inbox.js groupMembers 2b298a5f
     ui/inbox.js adoptMemberComposers dc8d97c0
     ui/inbox.js emptyComposer 145d6e69
     ui/inbox.js followComposers 8674fbff
*)
EXTENDS Integers, FiniteSets

CONSTANTS MaxTexts,     \* pieces of text the person writes, in all
          MaxLoads,     \* page loads, in all (the first of each page included)
          FixSeen,      \* `saveComposers` removes a box's entry only when it is what the page last saw
          FixFollow,    \* `followComposers`: a page follows another's writes to boxes it did not change
          FixMembers,   \* the group's box takes in its member's when the group opens
          FixMoves,     \* a box moves to the group in the store, at once (`moveComposer`), not only
                        \* in the page's memory, where the group's own box won and the root's went
          FixReread,    \* `followComposers` reads the store again, not the event's value
          FixSendSaves, \* `send` saves the emptied box at once, not a moment later
          Timing        \* the person acts in one page at a time (see above)

Pages == 1..2
Keys == {"m", "g"}
\* A box's text is the pieces of text in it: typing adds one, two boxes put together have both's.
\* `None` is no box (`state.composers` has no entry), {} an empty one.
Pieces == 1..MaxTexts
None == {0}
Vals == (SUBSET Pieces) \cup {None}
NoEvt == {-1}

VARIABLES alive,    \* the page is loaded
          mem,      \* its boxes, by key (`state.composers`)
          changed,  \* the keys it changed and has not saved (`composersChanged`)
          seen,     \* what it last read or wrote of the store, by key (`composersSeen`)
          evt,      \* the storage event on its way to it, by key: the value written, or NoEvt
          opened,   \* the key of the box it shows, or "none"
          store,    \* localStorage (`opspile.composers.<person>`): the text by key, {} for none
          grouped,  \* the root was folded into the group
          latest,   \* the piece the person wrote last, while not sent (0: none)
          sent,     \* the pieces that were sent
          ntext, nload
vars == <<alive, mem, changed, seen, evt, opened, store, grouped, latest, sent, ntext, nload>>

Entry == IF grouped THEN "g" ELSE "m"
Val(v) == IF v = None THEN {} ELSE v
\* Nothing unsaved, every event in, and no page still showing the root of a group (its next
\* fetch of the thread, which the group's room event asks for, takes it to the group: Remap).
Quiet == \A p \in Pages : /\ changed[p] = {} /\ \A k \in Keys : evt[p][k] = NoEvt
                          /\ ~(grouped /\ opened[p] = "m")
Other(p) == CHOOSE q \in Pages : q # p
\* The person is at page `p` (Timing): the other one is saved, p's events are in, and p does not
\* show the root of a group (the group's room event has it fetch the thread, and Remap, within
\* about a second: the person does not write there, wait for the other page, and send, before).
At(p) == ~Timing \/ (/\ changed[Other(p)] = {} /\ \A k \in Keys : evt[p][k] = NoEvt
                     /\ ~(grouped /\ opened[p] = "m"))

TypeOK ==
  /\ alive \in [Pages -> BOOLEAN]
  /\ mem \in [Pages -> [Keys -> Vals]]
  /\ changed \in [Pages -> SUBSET Keys]
  /\ seen \in [Pages -> [Keys -> SUBSET Pieces]]
  /\ evt \in [Pages -> [Keys -> (SUBSET Pieces) \cup {NoEvt}]]
  /\ opened \in [Pages -> Keys \cup {"none"}]
  /\ store \in [Keys -> SUBSET Pieces]
  /\ grouped \in BOOLEAN
  /\ latest \in 0..MaxTexts /\ sent \subseteq Pieces
  /\ ntext \in 0..MaxTexts /\ nload \in 0..MaxLoads

Gone == [k \in Keys |-> None]

Init == /\ alive = [p \in Pages |-> FALSE]
        /\ mem = [p \in Pages |-> Gone]
        /\ changed = [p \in Pages |-> {}]
        /\ seen = [p \in Pages |-> [k \in Keys |-> {}]]
        /\ evt = [p \in Pages |-> [k \in Keys |-> NoEvt]]
        /\ opened = [p \in Pages |-> "none"]
        /\ store = [k \in Keys |-> {}]
        /\ grouped = FALSE /\ latest = 0 /\ sent = {} /\ ntext = 0 /\ nload = 0

\* The other page gets an event of each key whose value `new` changes.
Tell(p, new) == LET q == Other(p) IN
  IF alive[q] THEN [evt EXCEPT ![q] = [k \in Keys |-> IF new[k] # store[k] THEN new[k] ELSE evt[q][k]]]
  ELSE evt

\* `saveComposers` for page `p`: for each changed key, the box's text over the store's, or, for a
\* box with none, its entry removed (with FixSeen, only when the store has what the page last
\* saw: else another page wrote it since, and it stays).
Saved(p, k) == IF k \notin changed[p] THEN store[k]
               ELSE IF Val(mem[p][k]) # {} THEN mem[p][k]
               ELSE IF ~FixSeen \/ store[k] = seen[p][k] THEN {} ELSE store[k]
Flushed(p) == [k \in Keys |-> Saved(p, k)]
SeenAfter(p) == [k \in Keys |-> IF k \in changed[p] /\ (Val(mem[p][k]) # {} \/ Flushed(p)[k] = {})
                                 THEN Flushed(p)[k] ELSE seen[p][k]]

\* `restoreComposers`: every box the store has, and what it saw of each.
Load(p) == /\ ~alive[p] /\ nload < MaxLoads
           /\ nload' = nload + 1
           /\ alive' = [alive EXCEPT ![p] = TRUE]
           /\ mem' = [mem EXCEPT ![p] = [k \in Keys |-> IF store[k] # {} THEN store[k] ELSE None]]
           /\ seen' = [seen EXCEPT ![p] = store]
           /\ evt' = [evt EXCEPT ![p] = [k \in Keys |-> NoEvt]]
           /\ UNCHANGED <<changed, opened, store, grouped, latest, sent, ntext>>

\* `moveComposer(m, g)`: the page's boxes saved first, then, in the same task, the root's entry
\* put into the group's (both texts when both have one) and removed, and the page's boxes and
\* what it saw of both set from the store. One step: it all runs in one task.
Move(p, done) ==
  LET f == Flushed(p)
      new == [k \in Keys |-> IF k = "g" THEN f["g"] \cup f["m"] ELSE {}]
  IN /\ store' = new
     /\ evt' = [Tell(p, new) EXCEPT ![p] = [k \in Keys |-> IF k = done THEN NoEvt ELSE @[k]]]
     /\ mem' = [mem EXCEPT ![p] = [k \in Keys |-> IF k = "g" THEN new["g"] ELSE None]]
     /\ seen' = [seen EXCEPT ![p] = new]
     /\ changed' = [changed EXCEPT ![p] = {}]

\* The thread opens at its entry. With FixMembers the group, when the page has a box of its root,
\* takes it in (`adoptMemberComposer`): with FixMoves through the store, else in memory, as the
\* group's box when it has no text. Else `composerFor` makes an empty box where there is none,
\* which `keepComposer` marks changed (and a save of it removes nothing another page wrote, with
\* FixSeen).
Open(p) ==
  /\ alive[p] /\ At(p) /\ opened[p] # Entry
  /\ opened' = [opened EXCEPT ![p] = Entry]
  /\ IF FixMembers /\ grouped /\ Val(mem[p]["m"]) # {}
       THEN IF FixMoves THEN Move(p, "none")
            ELSE /\ mem' = [mem EXCEPT ![p]["g"] = IF Val(mem[p]["g"]) = {} THEN mem[p]["m"] ELSE @,
                                       ![p]["m"] = None]
                 /\ changed' = [changed EXCEPT ![p] = @ \cup {"m", "g"}]
                 /\ UNCHANGED <<seen, evt, store>>
       ELSE /\ IF mem[p][Entry] = None
                 THEN /\ mem' = [mem EXCEPT ![p][Entry] = {}]
                      /\ changed' = [changed EXCEPT ![p] = @ \cup {Entry}]
                 ELSE UNCHANGED <<mem, changed>>
            /\ UNCHANGED <<seen, evt, store>>
  /\ UNCHANGED <<alive, grouped, latest, sent, ntext, nload>>

\* The server folds the root into a group.
Rethread == /\ ~grouped /\ grouped' = TRUE
            /\ UNCHANGED <<alive, mem, changed, seen, evt, opened, store, latest, sent, ntext, nload>>

\* `openThread` of the open root, now a member: what was typed there belongs to the group. With
\* FixMoves, `moveComposer`; before, in memory: the group's box, if the page had one, won.
Remap(p) ==
  /\ alive[p] /\ grouped /\ opened[p] = "m"
  /\ opened' = [opened EXCEPT ![p] = "g"]
  /\ IF FixMoves THEN Move(p, "none")
     ELSE /\ mem' = [mem EXCEPT ![p]["g"] = IF mem[p]["g"] = None THEN mem[p]["m"] ELSE @,
                                ![p]["m"] = None]
          /\ changed' = [changed EXCEPT ![p] = @ \cup {"m", "g"}]
          /\ UNCHANGED <<seen, evt, store>>
  /\ UNCHANGED <<alive, grouped, latest, sent, ntext, nload>>

\* The person writes in the open box: a new piece, after what is there.
Type(p) == LET k == opened[p] IN
  /\ alive[p] /\ At(p) /\ k # "none" /\ ntext < MaxTexts
  /\ ntext' = ntext + 1 /\ latest' = ntext + 1
  /\ mem' = [mem EXCEPT ![p][k] = Val(@) \cup {ntext + 1}]
  /\ changed' = [changed EXCEPT ![p] = @ \cup {k}]
  /\ UNCHANGED <<alive, seen, evt, opened, store, grouped, sent, nload>>

\* `send`: the box empties at once, and, with FixSendSaves, is saved at once (`saveComposers`
\* in the same task).
Sent(p) == LET k == opened[p] IN
  /\ sent' = sent \cup mem[p][k]
  /\ latest' = IF latest \in mem[p][k] THEN 0 ELSE latest
  /\ mem' = [mem EXCEPT ![p][k] = {}]
Send(p) == LET k == opened[p] IN
  /\ alive[p] /\ At(p) /\ k # "none" /\ Val(mem[p][k]) # {}
  /\ Sent(p)
  /\ IF FixSendSaves
       THEN LET c == changed[p] \cup {k}
                f == [j \in Keys |-> IF j \notin c THEN store[j]
                                     ELSE IF j # k /\ Val(mem[p][j]) # {} THEN mem[p][j]
                                     ELSE IF ~FixSeen \/ store[j] = seen[p][j] THEN {} ELSE store[j]]
            IN /\ store' = f
               /\ evt' = Tell(p, f)
               /\ seen' = [seen EXCEPT ![p] = [j \in Keys |->
                             IF j \in c /\ ((j # k /\ Val(mem[p][j]) # {}) \/ f[j] = {}) THEN f[j]
                             ELSE seen[p][j]]]
               /\ changed' = [changed EXCEPT ![p] = {}]
       ELSE /\ changed' = [changed EXCEPT ![p] = @ \cup {k}]
            /\ UNCHANGED <<seen, evt, store>>
  /\ UNCHANGED <<alive, opened, grouped, ntext, nload>>

\* `saveComposers`, the moment after a change or as the page is hidden.
Save(p) ==
  /\ alive[p] /\ changed[p] # {}
  /\ store' = Flushed(p)
  /\ evt' = Tell(p, Flushed(p))
  /\ seen' = [seen EXCEPT ![p] = SeenAfter(p)]
  /\ changed' = [changed EXCEPT ![p] = {}]
  /\ UNCHANGED <<alive, mem, opened, grouped, latest, sent, ntext, nload>>

\* The `storage` event for key `k`. With FixFollow, a box the page did not change since it last
\* saw the store (no box counts as an empty one) takes the value; without, nothing listens. With
\* FixMembers, text that comes to the root of the group the page shows goes into the group's
\* box (`moveComposer`, in the same task).
Follow(p, k) ==
  /\ alive[p] /\ evt[p][k] # NoEvt
  /\ LET v == IF FixReread THEN store[k] ELSE evt[p][k]
     IN IF FixFollow /\ k \notin changed[p] /\ Val(mem[p][k]) = seen[p][k]
          THEN IF FixMembers /\ FixMoves /\ k = "m" /\ v # {} /\ grouped /\ opened[p] = "g"
                 THEN /\ Move(p, k)
                 ELSE /\ mem' = [mem EXCEPT ![p][k] = IF v # {} THEN v ELSE IF @ = None THEN None ELSE {}]
                      /\ seen' = [seen EXCEPT ![p][k] = v]
                      /\ evt' = [evt EXCEPT ![p][k] = NoEvt]
                      /\ UNCHANGED <<changed, store>>
          ELSE /\ evt' = [evt EXCEPT ![p][k] = NoEvt]
               /\ UNCHANGED <<mem, seen, changed, store>>
  /\ UNCHANGED <<alive, opened, grouped, latest, sent, ntext, nload>>

\* pagehide: `saveComposers` first (so only a page with nothing unsaved goes), and its memory goes.
Leave(p) == /\ alive[p] /\ changed[p] = {}
            /\ alive' = [alive EXCEPT ![p] = FALSE]
            /\ mem' = [mem EXCEPT ![p] = Gone]
            /\ opened' = [opened EXCEPT ![p] = "none"]
            /\ evt' = [evt EXCEPT ![p] = [k \in Keys |-> NoEvt]]
            /\ UNCHANGED <<changed, seen, store, grouped, latest, sent, ntext, nload>>

Next == \/ Rethread
        \/ \E p \in Pages : \/ Load(p) \/ Open(p) \/ Remap(p) \/ Type(p) \/ Send(p)
                            \/ Save(p) \/ Leave(p) \/ \E k \in Keys : Follow(p, k)

Spec == Init /\ [][Next]_vars

NoLoss == Quiet /\ latest > 0 => \E k \in Keys : latest \in store[k]
Shown == Quiet => \A p \in Pages : opened[p] = Entry /\ latest > 0 => latest \in Val(mem[p][Entry])
NotResent == Quiet => /\ \A k \in Keys : store[k] \cap sent = {}
                      /\ \A p \in Pages, k \in Keys : Val(mem[p][k]) \cap sent = {}
====
