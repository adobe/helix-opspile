---- MODULE ThreadPlace ----
(* Where the open thread is read, kept in the address (`#at=`, `#m=`): the inbox's notes of it as
   the reader scrolls, the place an address asks for as a page opens at it, and leaving a thread
   before a note is made. ui/inbox.js `threadPlace`, `notePlace`, `placeSoon`, `flushPlace`,
   `cancelPlace`, `placeOpened`, `showPlace`, `openThread`, `toUrl`, `settleUrl`;
   docs/STATE-MACHINES.md, "Where the thread is read"; docs/models/README.md runs it.

   The page is one thread: what runs between two awaits, or in one event's handler, is one step.
   A place is a position of a thread's scroller, `start` (its first message at the top), `mid` or
   `end` (where an address says nothing, `at` none); the message in focus (`m`) is noted in the
   same steps as `at` and is left out. The address is the history entry on screen, `hist[idx]`.
     Load(t, a)    the page opened at thread t's address, at place `a` (none: `end`): fromUrl puts
                   it in `threadPlace` and, where it names one, in `state.jump` (`keep`); start()
                   opens the thread twice, the open and a live draw as the workspace's emoji come
                   (openThread with `switching` false: `state.open` is the address's already)
     Draw(c)       an openThread call `c` past its fetch: dropped where another thread is open by
                   then, or another call opened a thread since it began (`superseded`); else the
                   pane drawn (a new scroller, unless the same thread is patched:
                   `patch: !switching`), then placed: kept where a live draw comes after the open
                   (`late`) or updates a thread on screen (`keepTop`: the place the pane's scroller
                   had when the call began, another thread's where it was another's), else
                   `placeOpened`: at the
                   jump, else at the thread's first unread (`First`); a live draw leaves the jump
                   for the open, which clears it. A scroller placed elsewhere than it was fires a
                   scroll event (`placeSoon`), and placeOpened notes the place itself too
     Scroll(p)     the reader scrolls the pane's scroller: `placeSoon`, the timer armed again for it
     Note          the timer: notePlace(the scroller it was armed for), which notes nothing when
                   another thread is open, the pane shows another, the scroller is not the pane's
                   any more, or a jump of the open thread is still to be drawn; else `at` from that
                   scroller, and settleUrl writes the address in place (`replaceState`)
     Open(t)       another thread opened from the list: flushPlace (a note still to be made, made
                   now, into the entry left), then openThread: the jump of another thread dropped,
                   `threadPlace` anew, a new entry (`pushState`), its fetch
     Back, Forward popstate: cancelPlace (the entry on screen is another already), fromUrl, and
                   the entry's thread opened at its place (a jump, `keep`), in that entry
     Live          a room event for the open thread: a live openThread call, `switching` false
   Timing: a scroll event is seen before the next step; the timer fires any time after it is armed.

   Promises: an entry names only a place of its own thread (NoStray); while a jump of the open
   thread is still to be drawn, the address is the place it asked for (AskedKept); a thread opened
   at an asked place is shown there once both its draws are done, unless the reader scrolled
   (OpensAsked), whichever comes first; once nothing is under way, the address is where the open
   thread is shown (Settled); and an entry left by opening another thread names where its thread
   was left, once it was drawn for that entry (LeftKept: before, the entry keeps what it asked). Back and Forward cannot write the entry
   they leave: a scroll less than the timer's 250 ms before them is not kept in it.

   Code (compared with this model; `npm run models -- --stamp ThreadPlace` after comparing again):
     ui/inbox.js notePlace 6c6a2259
     ui/inbox.js placeSoon 8a2d0e94
     ui/inbox.js flushPlace 45ee0067
     ui/inbox.js cancelPlace 17677c9a
     ui/inbox.js placeOpened 1a57c035
     ui/inbox.js showPlace a66eebce
     ui/inbox.js openThread d1d3ff65
     ui/inbox.js toUrl 7c9a3d8b
     ui/inbox.js settleUrl f91795cc
*)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Threads,      \* the threads of the list
          Pos,          \* a scroller's places: "start", "mid", "end"
          First,        \* thread -> where it opens without a jump (its first unread, or its end)
          MaxNav, MaxScroll, MaxLive,
          FixDetached,  \* notePlace notes only the pane's scroller of the open thread
          FixJump,      \* notePlace waits for the open thread's jump to be drawn
          FixLiveKeep,  \* a live placeOpened leaves the jump for the open draw
          FixLate,      \* a live draw keeps a place another draw made since it began (`late`)
          FixFlush,     \* leaving a thread notes a place still to be noted (flushPlace)
          FixOpened,    \* placeOpened notes where it put the thread (placeSoon)
          FixSeq        \* a call begun before the latest one that opened a thread draws nothing

\* The bounds of the configurations: A opens at its first message, B further down.
FirstUnread == [t \in {"A", "B"} |-> IF t = "A" THEN "start" ELSE "mid"]

None == "none"
NoJump == [t |-> None, at |-> None]
AtOf(p) == IF p = "end" THEN None ELSE p
\* A scroller is made by a draw at most: one for each call.
MaxIds == 2 + MaxNav + MaxLive
Ids == 1..MaxIds
Entry == [t : Threads, at : Pos \cup {None}, from : Threads \cup {None}]

VARIABLES open, shown, cur, sc, nextId, jump, place, due, hist, idx, calls, left,
          asked, moved, navs, scrolls, lives, openings
vars == <<open, shown, cur, sc, nextId, jump, place, due, hist, idx, calls, left,
          asked, moved, navs, scrolls, lives, openings>>

\* An openThread call: its thread, live or not, `switching`, its `prevScroller` (the pane's, 0 for
\* none) with that scroller's place then (`keepTop`), and its `opening` (`openings` then).
Call(t, live, sw, n) == [t |-> t, live |-> live, sw |-> sw, prev |-> cur,
                         top |-> IF cur # 0 THEN sc[cur].p ELSE "start", n |-> n]

Init == \E t \in Threads, a \in Pos :
          /\ open = t /\ shown = None /\ cur = 0
          /\ sc = [i \in Ids |-> [t |-> None, p |-> "start", on |-> FALSE]] /\ nextId = 1
          /\ jump = IF a = "end" THEN NoJump ELSE [t |-> t, at |-> a]
          /\ place = [t |-> t, at |-> AtOf(a)]
          /\ due = 0
          /\ hist = <<[t |-> t, at |-> AtOf(a), from |-> None]>> /\ idx = 1
          \* The open (start's) and the live draw as the emoji come: prevScroller none for both.
          /\ calls = {[t |-> t, live |-> TRUE, sw |-> FALSE, prev |-> 0, top |-> "start", n |-> 0],
                      [t |-> t, live |-> FALSE, sw |-> FALSE, prev |-> 0, top |-> "start", n |-> 0]}
          /\ left = <<"unset">>
          /\ asked = IF a = "end" THEN NoJump ELSE [t |-> t, at |-> a]
          /\ moved = FALSE /\ navs = 0 /\ scrolls = 0 /\ lives = 0 /\ openings = 0

\* notePlace(scroller s), and settleUrl: the note into the entry on screen.
NoteOf(s) ==
  IF /\ open # None
     /\ (~FixDetached \/ (shown = open /\ s = cur /\ sc[s].on))
     /\ (~FixJump \/ jump.t # open)
    THEN /\ place' = [t |-> open, at |-> AtOf(sc[s].p)]
         /\ hist' = [hist EXCEPT ![idx] = [t |-> open, at |-> AtOf(sc[s].p), from |-> sc[s].t]]
    ELSE UNCHANGED <<place, hist>>

Note == /\ due # 0
        /\ NoteOf(due)
        /\ due' = 0
        /\ UNCHANGED <<open, shown, cur, sc, nextId, jump, idx, calls, left, asked, moved,
                       navs, scrolls, lives, openings>>

Scroll(p) == /\ scrolls < MaxScroll /\ cur # 0 /\ sc[cur].p # p
             /\ sc' = [sc EXCEPT ![cur].p = p]
             /\ due' = cur
             /\ moved' = (moved \/ sc[cur].t = open)
             /\ scrolls' = scrolls + 1
             /\ UNCHANGED <<open, shown, cur, nextId, jump, place, hist, idx, calls, left, asked,
                            navs, lives, openings>>

\* An openThread call past its fetch.
Draw(c) ==
  /\ c \in calls
  /\ calls' = calls \ {c}
  /\ IF c.t # open \/ (FixSeq /\ c.n # openings)
       THEN UNCHANGED <<shown, cur, sc, nextId, jump, due>>   \* `state.open !== key || superseded()`
       ELSE LET fresh == c.sw \/ shown # c.t                     \* renderPane: a new scroller
                s == IF fresh THEN nextId ELSE cur
                \* `late`: a live call patching a scroller drawn since it began; without FixLate,
                \* as it was: only where the pane had none when it began.
                late == IF FixLate THEN c.live /\ ~c.sw /\ ~fresh /\ cur # c.prev
                        ELSE c.prev = 0 /\ c.live /\ ~c.sw /\ shown = c.t
                \* keepTop, of when it was called: the same scroller (without FixLate, any)
                keep == c.live /\ ~c.sw /\ c.prev # 0 /\ (~FixLate \/ s = c.prev)
                was == IF fresh THEN "start" ELSE sc[cur].p
                byJump == jump.t = c.t
                to == IF late THEN was
                      ELSE IF keep THEN c.top
                      ELSE IF byJump THEN jump.at ELSE First[c.t]
                placing == ~late /\ ~keep                        \* placeOpened
            IN /\ nextId' = IF fresh THEN nextId + 1 ELSE nextId
               /\ sc' = [i \in Ids |->
                           IF i = s THEN [t |-> c.t, p |-> to, on |-> TRUE]
                           ELSE IF fresh /\ i = cur THEN [sc[i] EXCEPT !.on = FALSE]
                           ELSE sc[i]]
               /\ cur' = s /\ shown' = c.t
               /\ jump' = IF placing /\ (~c.live \/ ~FixLiveKeep) THEN NoJump ELSE jump
               /\ due' = IF to # was \/ (placing /\ FixOpened) THEN s ELSE due
  /\ UNCHANGED <<open, place, hist, idx, left, asked, moved, navs, scrolls, lives, openings>>

Open(t) ==
  /\ navs < MaxNav /\ t # open
  \* flushPlace, into the entry left: what it says, and where its thread was left.
  /\ LET flushed == FixFlush /\ due # 0
         noted == flushed /\ open # None
                  /\ (~FixDetached \/ (shown = open /\ due = cur /\ sc[due].on))
                  /\ (~FixJump \/ jump.t # open)
         was == IF noted
                  THEN [hist EXCEPT ![idx] = [t |-> open, at |-> AtOf(sc[due].p), from |-> sc[due].t]]
                  ELSE hist
         \* Its thread drawn for this entry: no draw of it under way, its jump drawn.
         drawnAt == shown = open /\ cur # 0 /\ jump.t # open /\ \A c \in calls : c.t # open
     IN /\ hist' = Append(SubSeq(was, 1, idx), [t |-> t, at |-> None, from |-> None])
        /\ left' = Append(SubSeq([left EXCEPT ![idx] = IF drawnAt THEN AtOf(sc[cur].p) ELSE "unset"],
                                 1, idx), "unset")
        /\ due' = IF flushed THEN 0 ELSE due
  /\ idx' = idx + 1
  /\ open' = t
  /\ jump' = NoJump
  /\ place' = [t |-> t, at |-> None]
  /\ calls' = calls \cup {Call(t, FALSE, TRUE, openings + 1)}
  /\ openings' = openings + 1
  /\ asked' = NoJump /\ moved' = FALSE
  /\ navs' = navs + 1
  /\ UNCHANGED <<shown, cur, sc, nextId, scrolls, lives>>

\* popstate to entry i: cancelPlace, fromUrl, its thread opened at its place (`keep`).
Pop(i) ==
  /\ navs < MaxNav /\ i \in 1..Len(hist)
  /\ idx' = i /\ due' = 0
  /\ left' = [left EXCEPT ![i] = "unset"]
  /\ LET e == hist[i] IN
       IF e.t # open
         THEN /\ open' = e.t
              /\ jump' = IF e.at = None THEN NoJump ELSE [t |-> e.t, at |-> e.at]
              /\ asked' = IF e.at = None THEN NoJump ELSE [t |-> e.t, at |-> e.at]
              /\ place' = [t |-> e.t, at |-> e.at]
              /\ calls' = calls \cup {Call(e.t, FALSE, TRUE, openings + 1)}
              /\ openings' = openings + 1
              /\ moved' = FALSE
              /\ UNCHANGED <<sc, hist>>
         ELSE \* the same thread at another place: showPlace (no two entries of one in a row here)
              UNCHANGED <<open, jump, asked, place, calls, moved, sc, hist, openings>>
  /\ navs' = navs + 1
  /\ UNCHANGED <<shown, cur, nextId, scrolls, lives>>

Back == idx > 1 /\ Pop(idx - 1)
Forward == idx < Len(hist) /\ Pop(idx + 1)

Live == /\ lives < MaxLive /\ open # None
        /\ calls' = calls \cup {Call(open, TRUE, FALSE, openings)}
        /\ lives' = lives + 1
        /\ UNCHANGED <<open, shown, cur, sc, nextId, jump, place, due, hist, idx, left, asked,
                       moved, navs, scrolls, openings>>

Next == \/ Note \/ Back \/ Forward \/ Live
        \/ \E p \in Pos : Scroll(p)
        \/ \E c \in calls : Draw(c)
        \/ \E t \in Threads : Open(t)

Spec == Init /\ [][Next]_vars

TypeOK == /\ open \in Threads \cup {None} /\ shown \in Threads \cup {None}
          /\ openings \in 0..MaxNav
          /\ cur \in 0..MaxIds /\ due \in 0..MaxIds
          /\ \A i \in 1..Len(hist) : hist[i] \in Entry
          /\ idx \in 1..Len(hist) /\ Len(left) = Len(hist)

\* An entry names only a place of its own thread: never one another thread's scroller had.
NoStray == \A i \in 1..Len(hist) : hist[i].at # None /\ hist[i].from # None
                                   => hist[i].from = hist[i].t

\* While the open thread's jump is still to be drawn, the address is the place it asked for.
AskedKept == jump.t # None /\ jump.t = open => hist[idx].at = jump.at

\* Opened at an asked place, whichever draw comes first: there once both are done, unless the
\* reader scrolled since.
OpensAsked == (asked.t # None /\ asked.t = open /\ ~moved /\ shown = open /\ cur # 0
               /\ \A c \in calls : c.t # open)
              => sc[cur].p = asked.at

\* Once nothing is under way, the address says where the open thread is shown.
Settled == (due = 0 /\ calls = {} /\ jump.t = None /\ open # None /\ shown = open /\ cur # 0)
           => hist[idx].t = open /\ hist[idx].at = AtOf(sc[cur].p)

\* An entry left by opening another thread, once drawn for it: where its thread was left.
LeftKept == \A i \in 1..Len(hist) : i # idx /\ left[i] # "unset" => hist[i].at = left[i]
====
