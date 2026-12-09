---- MODULE HandList ----
(* The page's Needs a hand list: the personal view's third pick, asked for with GET /api/inbox?view=hand,
   kept as `hand.keys`, refreshed once a minute, an entry taken off by "Not for me" (POST
   /api/hand/dismiss) and brought back by its Undo (DELETE), while the view moves between Personal
   and a team. ui/inbox.js `syncHand`, `loadHand`, `handStale`, `dismissHand`, `undoHand`,
   `handEmpty`, `handOn` (`whichShow`, `scopeOf`), `switchView`; src/hand.js `dismissHand`, `undoHand`
   and the read of the rows at GET time (`notDismissed`); docs/STATE-MACHINES.md, "Needs a hand";
   docs/models/README.md runs it.

   One tab, whose steps (what runs between two awaits, or in one handler) are one step each, and
   the server's `hand_dismissals` rows, which the list reads when it is asked. `view` is
   `state.sort` (the pick on screen; Personal is `P`), `data` the scope of `state.data` (it follows
   `view` when `loadInbox` ends, so it lags a switch), the pick is Needs a hand throughout.
     Sync          `syncHand`, which every `render` ends with (so no step runs between a change and
                   it: `rend`): leaves `loading` alone and idles the rest, and stops the timer, when
                   the pick is not on or the data is not Personal's; else starts the timer, and
                   where `status` is `idle` calls `loadHand()` (`keys` forgotten, `loading`)
     Read(r)       the server reads `hand_dismissals` for request r: the list is what is not dismissed
     Deliver(r)    r's answer, after `await get`: dropped when `gen` moved on; where the scope or the
                   pick changed, `idle` and `syncHand`; else `keys` is the answer, `ok`, not failed
     FailReq(r)    r fails (the network, a 5xx, a timeout): dropped when `gen` moved on; else `error`
                   (`ok` for a quiet refresh, which keeps its rows) and `failed`
     Tick          the 60 s timer: `loadHand(true)`, which keeps the rows and does not render
     DismissStart(k) / PostApply(k) / PostOk(k) / PostFail(k)
                   "Not for me": the POST goes out for a row on screen, the server inserts the row,
                   the answer is ok (`gen` up, a `loading` list `idle`, the row out of `keys`, render)
                   or fails (nothing changes; the server may have inserted it already)
     UndoStart(k) / DelApply(k) / DelOk(k) / DelFail(k)
                   the Undo (not while a POST for the entry is out, as a POST is not while a DELETE
                   is: `hand.busy`): DELETE out, the row removed, the answer ok (`gen` up, `idle` if
                   `loading`, `keys` has it again, render) or failed
     SwitchView    `switchView`: `state.sort` moves at once and renders; `data` follows
     DataArrives   `loadInbox` ends: `state.data` is the view's, render
     Retry         the "Try again" button: `handStale`, render
     OtherDismiss  another tab inserts a dismissal row
   Timing: a request may be answered, fail or be answered in any order, and a POST or DELETE may
   take as long as it likes; the `hidden()` test of the timer is left out (a tick may not happen).
   `loadInbox` is taken to end for the view that is on (it has no check of its own).

   Promises: a response older than the latest ask never replaces the list (NoStaleApply); an
   entry whose dismissal succeeded is not shown until it is undone (NotShownDismissed); no hand row
   is drawn while `state.data` is not Personal's (NoRowsOffScope); the empty message is drawn only
   after a load that succeeded, a failure being an error with Try again (FailureNotEmpty); a list
   that is on screen and has the data is never left `idle` (SyncedOn); `loading` always has its
   request (LoadingHasRequest); and, with fairness, `loading` ends (LoadingEnds) and an undone entry
   is shown again (UndoneBack, with no failure: HandListLive.cfg).

   Found by it (fixed with this model): `handOn` was true over a team's `state.data` after a switch
   back to Personal (FixScope), and an Undo's slow DELETE answer put back a row dismissed again
   since (FixBusy). Left out: `as=`, a follow changing (`handStale`, the same as Retry), rows older
   than the inbox's pages, groups and members, the overdue test (every listed entry is overdue).

   Code (compared with this model; `npm run models -- --stamp HandList` after comparing again):
     ui/inbox.js syncHand 61f7f42f
     ui/inbox.js loadHand 5ee63da4
     ui/inbox.js handStale ef6e04b6
     ui/inbox.js dismissHand 38c08561
     ui/inbox.js undoHand 19c34cea
     ui/inbox.js handEmpty ed79bf3a
     ui/inbox.js handOn 2cdd0dac
     ui/inbox.js switchView 4d7eb88e
     src/hand.js dismissHand d057af35
     src/hand.js undoHand 2dcf2e6b
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Keys,       \* the entries of the list
          MaxSwitch, MaxTick, MaxDismiss, MaxUndo, MaxRetry, MaxFail, MaxOther,
          FixGen,     \* loadHand drops an answer when `hand.gen` moved on
          FixIdle,    \* a dismissal or undo idles a `loading` list (`hand.status = 'idle'`)
          FixScope,   \* `handOn` is false while `state.data` is not Personal's
          FixFailed,  \* a failed quiet refresh sets `hand.failed`
          FixBusy     \* a dismissal and an undo of one entry do not overlap (`hand.busy`)

VARIABLES view, data, keys, status, failed, gen, timer, reqs, seq, epoch, rend,
          srv, post, del, dis, undone, other, applied, badApply,
          nSw, nTick, nDis, nUndo, nRetry, nFail, nOther
vars == <<view, data, keys, status, failed, gen, timer, reqs, seq, epoch, rend,
          srv, post, del, dis, undone, other, applied, badApply,
          nSw, nTick, nDis, nUndo, nRetry, nFail, nOther>>

Scopes == {"P", "T"}
Status == {"idle", "loading", "ok", "error"}
Wire == {"none", "sent", "applied"}

\* `handOn()`: whichShow() is 'hand' (the pick is made throughout; a team has none).
HandOn == view = "P" /\ (~FixScope \/ data = "P")
\* syncHand's test: the pick is on and the data is Personal's.
Live == HandOn /\ data = "P"
Shown == IF HandOn THEN keys ELSE {}

\* What the list draws when no row is shown (handEmpty), "rows" when there are some.
Display == IF ~HandOn THEN "off"
           ELSE IF Shown # {} THEN "rows"
           ELSE IF status # "loading" /\ (failed \/ status = "error") THEN "error"
           ELSE IF status # "ok" THEN "looking"
           ELSE "empty"

NewReq(q) == [gen |-> gen + 1, scope |-> data, quiet |-> q, read |-> FALSE, snap |-> {},
              seq |-> seq + 1, epoch |-> epoch]

Init == /\ view = "P" /\ data = "P" /\ keys = {} /\ status = "idle" /\ failed = FALSE
        /\ gen = 0 /\ timer = FALSE /\ reqs = {} /\ seq = 0 /\ epoch = 0
        /\ rend = TRUE          \* the first render
        /\ srv = {} /\ post = [k \in Keys |-> "none"] /\ del = [k \in Keys |-> "none"]
        /\ dis = {} /\ undone = {} /\ other = {} /\ applied = "none" /\ badApply = FALSE
        /\ nSw = 0 /\ nTick = 0 /\ nDis = 0 /\ nUndo = 0 /\ nRetry = 0 /\ nFail = 0 /\ nOther = 0

\* syncHand, at the end of a render.
Sync ==
  /\ rend /\ rend' = FALSE
  /\ IF ~Live
       THEN /\ status' = IF status = "loading" THEN status ELSE "idle"
            /\ timer' = FALSE
            /\ UNCHANGED <<gen, reqs, seq, keys>>
       ELSE /\ timer' = TRUE
            /\ IF status = "idle"
                 THEN /\ gen' = gen + 1 /\ reqs' = reqs \cup {NewReq(FALSE)} /\ seq' = seq + 1
                      /\ keys' = {} /\ status' = "loading"        \* loadHand()
                 ELSE UNCHANGED <<gen, reqs, seq, keys, status>>
  /\ UNCHANGED <<view, data, failed, epoch, srv, post, del, dis, undone, other, applied, badApply,
                 nSw, nTick, nDis, nUndo, nRetry, nFail, nOther>>

\* The timer: loadHand(true), which returns where a load is under way, and does not render.
Tick ==
  /\ ~rend /\ nTick < MaxTick /\ timer /\ Live /\ status # "loading"
  /\ gen' = gen + 1 /\ reqs' = reqs \cup {NewReq(TRUE)} /\ seq' = seq + 1
  /\ status' = "loading"
  /\ nTick' = nTick + 1
  /\ UNCHANGED <<view, data, keys, failed, timer, epoch, rend, srv, post, del, dis, undone, other,
                 applied, badApply, nSw, nDis, nUndo, nRetry, nFail, nOther>>

\* The server reads the rows (GET /api/inbox?view=hand).
Read(r) ==
  /\ ~rend /\ r \in reqs /\ ~r.read
  /\ reqs' = (reqs \ {r}) \cup {[r EXCEPT !.read = TRUE, !.snap = Keys \ srv]}
  /\ UNCHANGED <<view, data, keys, status, failed, gen, timer, seq, epoch, rend, srv, post, del,
                 dis, undone, other, applied, badApply, nSw, nTick, nDis, nUndo, nRetry, nFail,
                 nOther>>

\* loadHand after its `await get`, when the request was answered.
Deliver(r) ==
  /\ ~rend /\ r \in reqs /\ r.read
  /\ reqs' = reqs \ {r}
  /\ IF FixGen /\ r.gen # gen
       THEN UNCHANGED <<status, keys, failed, rend, applied, badApply>>
       ELSE IF data # r.scope \/ ~HandOn
         THEN /\ status' = "idle" /\ rend' = TRUE
              /\ UNCHANGED <<keys, failed, applied, badApply>>
         ELSE /\ keys' = r.snap /\ status' = "ok" /\ failed' = FALSE /\ rend' = TRUE
              /\ applied' = "ok"
              /\ badApply' = (badApply \/ r.seq # seq \/ r.epoch # epoch)
  /\ UNCHANGED <<view, data, gen, timer, seq, epoch, srv, post, del, dis, undone, other,
                 nSw, nTick, nDis, nUndo, nRetry, nFail, nOther>>

\* loadHand's catch: the request failed.
FailReq(r) ==
  /\ ~rend /\ r \in reqs /\ nFail < MaxFail
  /\ reqs' = reqs \ {r}
  /\ nFail' = nFail + 1
  /\ IF r.gen # gen
       THEN UNCHANGED <<status, failed, rend, applied>>
       ELSE /\ status' = IF r.quiet THEN "ok" ELSE "error"
            /\ failed' = (FixFailed \/ ~r.quiet)
            /\ rend' = TRUE /\ applied' = "fail"
  /\ UNCHANGED <<view, data, keys, gen, timer, seq, epoch, srv, post, del, dis, undone, other,
                 badApply, nSw, nTick, nDis, nUndo, nRetry, nOther>>

\* dismissHand: the POST goes out (a row on screen, none already out for it).
DismissStart(k) ==
  /\ ~rend /\ nDis < MaxDismiss /\ k \in Shown /\ post[k] = "none" /\ (~FixBusy \/ del[k] = "none")
  /\ post' = [post EXCEPT ![k] = "sent"]
  /\ nDis' = nDis + 1
  /\ UNCHANGED <<view, data, keys, status, failed, gen, timer, reqs, seq, epoch, rend, srv, del,
                 dis, undone, other, applied, badApply, nSw, nTick, nUndo, nRetry, nFail, nOther>>

\* src/hand.js dismissHand: INSERT OR IGNORE.
PostApply(k) ==
  /\ ~rend /\ post[k] = "sent"
  /\ srv' = srv \cup {k} /\ post' = [post EXCEPT ![k] = "applied"]
  /\ UNCHANGED <<view, data, keys, status, failed, gen, timer, reqs, seq, epoch, rend, del, dis,
                 undone, other, applied, badApply, nSw, nTick, nDis, nUndo, nRetry, nFail, nOther>>

PostOk(k) ==
  /\ ~rend /\ post[k] = "applied"
  /\ post' = [post EXCEPT ![k] = "none"]
  /\ gen' = gen + 1
  /\ status' = IF FixIdle /\ status = "loading" THEN "idle" ELSE status
  /\ keys' = keys \ {k} /\ dis' = dis \cup {k} /\ undone' = undone \ {k}
  /\ epoch' = epoch + 1 /\ rend' = TRUE
  /\ UNCHANGED <<view, data, failed, timer, reqs, seq, srv, del, other, applied, badApply,
                 nSw, nTick, nDis, nUndo, nRetry, nFail, nOther>>

\* The request failed or was refused: the row stays; the server may or may not have it.
PostFail(k) ==
  /\ ~rend /\ post[k] \in {"sent", "applied"} /\ nFail < MaxFail
  /\ post' = [post EXCEPT ![k] = "none"] /\ nFail' = nFail + 1
  /\ UNCHANGED <<view, data, keys, status, failed, gen, timer, reqs, seq, epoch, rend, srv, del,
                 dis, undone, other, applied, badApply, nSw, nTick, nDis, nUndo, nRetry, nOther>>

\* The Undo note: DELETE goes out for an entry whose dismissal was ok.
UndoStart(k) ==
  /\ ~rend /\ nUndo < MaxUndo /\ k \in dis /\ del[k] = "none" /\ (~FixBusy \/ post[k] = "none")
  /\ del' = [del EXCEPT ![k] = "sent"] /\ dis' = dis \ {k}
  /\ nUndo' = nUndo + 1
  /\ UNCHANGED <<view, data, keys, status, failed, gen, timer, reqs, seq, epoch, rend, srv, post,
                 undone, other, applied, badApply, nSw, nTick, nDis, nRetry, nFail, nOther>>

\* src/hand.js undoHand: DELETE the viewer's row.
DelApply(k) ==
  /\ ~rend /\ del[k] = "sent"
  /\ srv' = srv \ {k} /\ del' = [del EXCEPT ![k] = "applied"]
  /\ UNCHANGED <<view, data, keys, status, failed, gen, timer, reqs, seq, epoch, rend, post, dis,
                 undone, other, applied, badApply, nSw, nTick, nDis, nUndo, nRetry, nFail, nOther>>

DelOk(k) ==
  /\ ~rend /\ del[k] = "applied"
  /\ del' = [del EXCEPT ![k] = "none"]
  /\ gen' = gen + 1
  /\ status' = IF FixIdle /\ status = "loading" THEN "idle" ELSE status
  /\ keys' = keys \cup {k} /\ undone' = undone \cup {k}
  /\ epoch' = epoch + 1 /\ rend' = TRUE
  /\ UNCHANGED <<view, data, failed, timer, reqs, seq, srv, post, dis, other, applied, badApply,
                 nSw, nTick, nDis, nUndo, nRetry, nFail, nOther>>

DelFail(k) ==
  /\ ~rend /\ del[k] \in {"sent", "applied"} /\ nFail < MaxFail
  /\ del' = [del EXCEPT ![k] = "none"] /\ nFail' = nFail + 1
  /\ UNCHANGED <<view, data, keys, status, failed, gen, timer, reqs, seq, epoch, rend, srv, post,
                 dis, undone, other, applied, badApply, nSw, nTick, nDis, nUndo, nRetry, nOther>>

\* switchView: `state.sort` at once, and a render; `state.data` is the old scope's until loadInbox ends.
SwitchView ==
  /\ ~rend /\ nSw < MaxSwitch
  /\ view' = (IF view = "P" THEN "T" ELSE "P") /\ rend' = TRUE /\ nSw' = nSw + 1
  /\ UNCHANGED <<data, keys, status, failed, gen, timer, reqs, seq, epoch, srv, post, del, dis,
                 undone, other, applied, badApply, nTick, nDis, nUndo, nRetry, nFail, nOther>>

DataArrives ==
  /\ ~rend /\ data # view
  /\ data' = view /\ rend' = TRUE
  /\ UNCHANGED <<view, keys, status, failed, gen, timer, reqs, seq, epoch, srv, post, del, dis,
                 undone, other, applied, badApply, nSw, nTick, nDis, nUndo, nRetry, nFail, nOther>>

\* The Try again button: handStale() and a render.
Retry ==
  /\ ~rend /\ nRetry < MaxRetry /\ HandOn /\ failed
  /\ gen' = gen + 1 /\ status' = IF status # "idle" THEN "idle" ELSE status
  /\ rend' = TRUE /\ nRetry' = nRetry + 1
  /\ UNCHANGED <<view, data, keys, failed, timer, reqs, seq, epoch, srv, post, del, dis, undone,
                 other, applied, badApply, nSw, nTick, nDis, nUndo, nFail, nOther>>

OtherDismiss(k) ==
  /\ ~rend /\ nOther < MaxOther /\ k \notin srv
  /\ srv' = srv \cup {k} /\ other' = other \cup {k} /\ nOther' = nOther + 1
  /\ UNCHANGED <<view, data, keys, status, failed, gen, timer, reqs, seq, epoch, rend, post, del,
                 dis, undone, applied, badApply, nSw, nTick, nDis, nUndo, nRetry, nFail>>

Next == \/ Sync \/ Tick \/ SwitchView \/ DataArrives \/ Retry
        \/ \E r \in reqs : Read(r) \/ Deliver(r) \/ FailReq(r)
        \/ \E k \in Keys : DismissStart(k) \/ PostApply(k) \/ PostOk(k) \/ PostFail(k)
                           \/ UndoStart(k) \/ DelApply(k) \/ DelOk(k) \/ DelFail(k)
                           \/ OtherDismiss(k)

Spec == Init /\ [][Next]_vars
        /\ WF_vars(Sync)
        /\ WF_vars(\E r \in reqs : Read(r))
        /\ WF_vars(\E r \in reqs : Deliver(r))
        /\ WF_vars(DataArrives)
        /\ \A k \in Keys : WF_vars(PostApply(k)) /\ WF_vars(PostOk(k))
                           /\ WF_vars(DelApply(k)) /\ WF_vars(DelOk(k))

TypeOK == /\ view \in Scopes /\ data \in Scopes /\ keys \subseteq Keys /\ status \in Status
          /\ failed \in BOOLEAN /\ timer \in BOOLEAN /\ rend \in BOOLEAN
          /\ srv \subseteq Keys /\ dis \subseteq Keys /\ undone \subseteq Keys /\ other \subseteq Keys
          /\ post \in [Keys -> Wire] /\ del \in [Keys -> Wire]
          /\ applied \in {"none", "ok", "fail"} /\ badApply \in BOOLEAN
          /\ \A r \in reqs : r.snap \subseteq Keys

\* An answer older than the latest ask, or than a dismissal or undo done since, never replaces the list.
NoStaleApply == ~badApply

\* A dismissal that succeeded stays off the list until it is undone.
NotShownDismissed == \A k \in dis : k \notin Shown

\* Nothing of Needs a hand is drawn over another scope's data.
NoRowsOffScope == data # "P" => Shown = {}

\* "Nothing needs a hand" only after a load that succeeded.
FailureNotEmpty == Display = "empty" => applied = "ok"

\* A list that is on screen, with the data, is loading, loaded or failed, never waiting to be asked.
SyncedOn == (~rend /\ Live) => status # "idle"

\* `loading` has the request whose answer ends it.
LoadingHasRequest == status = "loading" => \E r \in reqs : r.gen = gen

\* No permanent "Looking for what needs a hand…".
LoadingEnds == (status = "loading") ~> (status # "loading")

\* An entry whose undo succeeded is on the list again, where the list is on screen, unless it is
\* dismissed again, here or in another tab.
UndoneBack == \A k \in Keys :
  (k \in undone /\ Live) ~> (k \in Shown \/ ~Live \/ k \in other \/ k \notin undone)
====
