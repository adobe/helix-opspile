---- MODULE CustomerColumn ----
(* The order of the simple personal view's customer column, and the places it holds while the
   pointer is on it. ui/inbox.js `columnPlace`, `blockOf`, `standingWith`, `columnOrder`,
   `pointerOnColumn`, `forgetColumn`; docs/STATE-MACHINES.md, "Customer column";
   docs/models/README.md runs it.

   The page is one tab: each event's handler renders the column at its end (simpleCustomers,
   which asks columnPlace for every customer), so an event and its render are one step. A
   customer is a number (its name, for the order's last tie), with what the column knows of it:
   starred or not (`standing.starred`, a star's answer), a regular by posting hours or not (the
   constant Regular: it changes only with a reload, which starts afresh), unread or not (its
   threads, or something that waits for you), and its score (`standing.score`, 0..MaxScore).
   Excluded customers and the inactive block are left out: the first go to the end at once and are
   never held, the second is a block below the others as the regulars are above them.
     PointerOn     the pointer comes onto the column: pointerOnColumn(true), which does not render
                   (the model's render there changes nothing: the places are the last render's)
     PointerOff    it leaves: pointerOnColumn(false), forgetColumn, a render
     Away          the inbox back after AWAY_MS away (forgetSoon): forgetColumn, a render
     Arrive(c)     something unread at c (a room event, a page)
     Read(c)       c's last unread thread read
     Star(c), Unstar(c)   markCustomer: the standing it answers
     Post(c), Age(c)      c's score up (a post of yours) or down (its messages age)
     Open(c), Close       a thread of c opened, or none (openCustomer)
   Timing: none; any event may come at any time, the pointer on the column or not.

   Promises: a starred customer is above every customer with nothing unread, not a regular, that
   has not been starred since its place was last let go (StarredFirst; the report of
   adobe/helix-opspile-feedback#10: one you had read came last, below the customers you read under
   the pointer); with the pointer elsewhere every customer but the open thread's is at its place as
   it is now (Settled); and while the pointer stays on the column, no place goes down (Held).
   FixBlock off is the order before: by pile (unread or not) held, and by regulars only within a
   pile. FixPointer off is the hold before adobe/helix-opspile#906: whether the pointer is on the
   column or not.

   Code (compared with this model; `npm run models -- --stamp CustomerColumn` after comparing again):
     ui/inbox.js standingWith 64b99a27
     ui/inbox.js blockOf 9630f2e7
     ui/inbox.js columnOrder 3df5cf4a
     ui/inbox.js columnPlace f6f799cd
     ui/inbox.js pointerOnColumn f891046a
     ui/inbox.js forgetColumn eabafd93
*)
EXTENDS Naturals

CONSTANTS N,            \* customers 1..N
          Regular,      \* the regulars by posting hours (a subset of 1..N)
          MaxScore,
          FixBlock,     \* one order of blocks, held as blocks (blockOf)
          FixPointer    \* places are held only while the pointer is on the column

C == 1..N
None == [b |-> 9, s |-> 0]

VARIABLES starred, unread, score, on, open, held, ever, prev, kept
vars == <<starred, unread, score, on, open, held, ever, prev, kept>>

\* What a customer's place is made of now: its block (starred 0, unread 1, regular 2, other 3),
\* or before FixBlock its pile (unread 1, the rest 2).
BlockNow(c, st, un) ==
  IF FixBlock
    THEN IF st[c] THEN 0 ELSE IF un[c] THEN 1 ELSE IF c \in Regular THEN 2 ELSE 3
    ELSE IF un[c] THEN 1 ELSE 2
Now(c, st, un, sc) == [b |-> BlockNow(c, st, un), s |-> sc[c]]

\* columnPlace's hold of `was` with `now`: up at once (a block above, with the higher score), the
\* score up at once, nothing down.
Hold(was, now) ==
  IF was = None THEN now
  ELSE IF now.b < was.b THEN [b |-> now.b, s |-> IF now.s > was.s THEN now.s ELSE was.s]
  ELSE IF now.s > was.s THEN [was EXCEPT !.s = now.s]
  ELSE was

\* A render: every customer's place, held where the pointer is on the column (or, before
\* FixPointer, always) and for the open thread's customer.
Render(st, un, sc, p, o, h) ==
  [c \in C |-> IF (FixPointer /\ ~p) /\ c # o THEN Now(c, st, un, sc)
               ELSE Hold(h[c], Now(c, st, un, sc))]

\* forgetColumn: the places let go, but the open thread's customer's.
Forget(o, h) == [c \in C |-> IF c = o THEN h[c] ELSE None]

\* What a customer is for the order before FixBlock, within a pile: regulars (starred ones among
\* them) 0, the others 1.
Section(c, st) == IF st[c] \/ c \in Regular THEN 0 ELSE 1

\* columnOrder: whether c is above d.
Above(c, d) ==
  LET a == held[c]
      b == held[d]
  IN IF a.b # b.b THEN a.b < b.b
     ELSE IF ~FixBlock /\ Section(c, starred) # Section(d, starred)
       THEN Section(c, starred) < Section(d, starred)
     ELSE IF a.s # b.s THEN a.s > b.s
     ELSE c < d

\* A place lower than another: a block below, or the same with a lower score.
Lower(x, y) == x.b > y.b \/ (x.b = y.b /\ x.s < y.s)

\* A step that changes the facts `st`, `un`, `sc`, `o`, the pointer `p`, and renders, after
\* letting go of the places if `forget`.
Step(st, un, sc, p, o, forget) ==
  LET h0 == IF forget THEN Forget(o, held) ELSE held
      h1 == Render(st, un, sc, p, o, h0)
      holding(c) == ~((FixPointer /\ ~p) /\ c # o)
  IN /\ starred' = st /\ unread' = un /\ score' = sc /\ on' = p /\ open' = o
     /\ held' = h1
     \* Starred since its place was last let go (a ghost, for StarredFirst).
     /\ ever' = [c \in C |-> st[c] \/ (ever[c] /\ holding(c) /\ h0[c] # None)]
     /\ prev' = held
     /\ kept' = (on /\ p /\ ~forget)

Init == /\ starred \in [C -> BOOLEAN] /\ unread \in [C -> BOOLEAN]
        /\ score \in [C -> 0..MaxScore] /\ on = FALSE /\ open = 0
        /\ held = [c \in C |-> Now(c, starred, unread, score)]
        /\ ever = starred /\ prev = held /\ kept = FALSE

PointerOn == ~on /\ Step(starred, unread, score, TRUE, open, FALSE)
PointerOff == on /\ Step(starred, unread, score, FALSE, open, TRUE)
Away == Step(starred, unread, score, on, open, TRUE)
Arrive(c) == ~unread[c] /\ Step(starred, [unread EXCEPT ![c] = TRUE], score, on, open, FALSE)
Read(c) == unread[c] /\ Step(starred, [unread EXCEPT ![c] = FALSE], score, on, open, FALSE)
Star(c) == ~starred[c] /\ Step([starred EXCEPT ![c] = TRUE], unread, score, on, open, FALSE)
Unstar(c) == starred[c] /\ Step([starred EXCEPT ![c] = FALSE], unread, score, on, open, FALSE)
Post(c) == score[c] < MaxScore /\ Step(starred, unread, [score EXCEPT ![c] = @ + 1], on, open, FALSE)
Age(c) == score[c] > 0 /\ Step(starred, unread, [score EXCEPT ![c] = @ - 1], on, open, FALSE)
Open(c) == open # c /\ Step(starred, unread, score, on, c, FALSE)
Close == open # 0 /\ Step(starred, unread, score, on, 0, FALSE)

Next == \/ PointerOn \/ PointerOff \/ Away \/ Close
        \/ \E c \in C : Arrive(c) \/ Read(c) \/ Star(c) \/ Unstar(c) \/ Post(c) \/ Age(c)
                        \/ Open(c)

Spec == Init /\ [][Next]_vars

TypeOK == /\ starred \in [C -> BOOLEAN] /\ unread \in [C -> BOOLEAN]
          /\ score \in [C -> 0..MaxScore] /\ on \in BOOLEAN /\ open \in C \cup {0}
          /\ \A c \in C : held[c].b \in 0..3 /\ held[c].s \in 0..MaxScore

\* A starred customer is above every customer with nothing unread, not a regular, that has not
\* been starred since its place was last let go.
StarredFirst == \A c, d \in C : c # d /\ starred[c] /\ ~unread[d] /\ ~starred[d] /\ ~ever[d]
                                /\ d \notin Regular => Above(c, d)

\* With the pointer elsewhere, every customer but the open thread's is at its place now.
Settled == ~on => \A c \in C \ {open} : held[c] = Now(c, starred, unread, score)

\* While the pointer stays on the column, no place goes down.
Held == kept => \A c \in C : ~Lower(held[c], prev[c])
====
