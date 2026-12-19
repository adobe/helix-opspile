---- MODULE TalkSession ----
(* Talk's sessions let go of all they hold, and only of their own. ui/talk.js, TalkSession;
   docs/STATE-MACHINES.md, "Talk".

   The person presses Start and Stop in any order, at most Sessions times Start. Start makes a
   session the current one (only when none is: `if (session) return`). Each session then runs
   its start() alone, one await at a time, any of them interleaved with Stop and with the
   others' steps:
     Mic      getUserMedia answers: the session holds the microphone
     Ctx      new AudioContext() and its resume() answer: it holds the context
     Token    POST /api/talk answers
     Socket   new WebSocket: it holds the socket, and is live
   With Guard, each step that acquired checks `closed` and, when it was stopped meanwhile, lets
   go of what it holds and goes no further. Without it (GuardBroken), it goes on, and checks
   only before the socket, without letting go: #1060. Stop marks the current session closed and
   lets go of what it holds at that moment. Fail is a step that throws (the microphone refused,
   the network, a socket that closes): with Own, the session stops itself and tells the page,
   unless it was stopped already; without it (OwnBroken), the page's stop() stops whichever
   session is current, a newer one. Unmodelled: what a live session sends and plays (no
   resource is acquired there), and the panel's text.

   NoLeak: a session that is over (stopped, failed or done starting) and closed holds nothing.
   OnlyAsked: a session is closed only by Stop while it was current, or by its own failure.
   TalkSessionBroken.cfg: Stop while the browser asks for the microphone; it answers, and the
   session keeps the microphone and makes an audio context nobody closes.
   TalkSessionBrokenOwn.cfg: session 1 is stopped while the browser asks, 2 is started, 1's
   microphone is refused, and the page stops 2.

   Code (compared with this model; `npm run models -- --stamp TalkSession` after comparing again):
     ui/talk.js TalkSession.start f9004977
     ui/talk.js TalkSession.stop 47a67401
     ui/talk.js TalkSession.release e7eba3b8
*)
EXTENDS Naturals
CONSTANTS Sessions, Guard, Own
S == 1..Sessions
VARIABLES pc, held, closed, asked, current, started
vars == <<pc, held, closed, asked, current, started>>

Init == /\ pc = [s \in S |-> "idle"]
        /\ held = [s \in S |-> {}]
        /\ closed = [s \in S |-> FALSE]
        /\ asked = [s \in S |-> FALSE]
        /\ current = 0
        /\ started = 0

Start == /\ current = 0 /\ started < Sessions
         /\ started' = started + 1 /\ current' = started + 1
         /\ pc' = [pc EXCEPT ![started + 1] = "mic"]
         /\ UNCHANGED <<held, closed, asked>>

\* The page's stop(): the current session, and what it holds now.
Stop == /\ current # 0
        /\ closed' = [closed EXCEPT ![current] = TRUE]
        /\ asked' = [asked EXCEPT ![current] = TRUE]
        /\ held' = [held EXCEPT ![current] = {}]
        /\ current' = 0
        /\ UNCHANGED <<pc, started>>

\* An await that answered with `r` (or none), then on to `next`; with Guard, a session stopped
\* meanwhile lets go and ends there.
Acquire(s, at, r, next) ==
  /\ pc[s] = at
  /\ IF Guard /\ closed[s]
       THEN /\ held' = [held EXCEPT ![s] = {}]
            /\ pc' = [pc EXCEPT ![s] = "over"]
       ELSE /\ held' = [held EXCEPT ![s] = held[s] \cup r]
            /\ pc' = [pc EXCEPT ![s] = next]
  /\ UNCHANGED <<closed, asked, current, started>>

Mic(s) == Acquire(s, "mic", {"mic"}, "ctx")
Ctx(s) == Acquire(s, "ctx", {"ctx"}, "token")
Token(s) == Acquire(s, "token", {}, "socket")
\* Without Guard, the code checks `closed` here, before the socket, and returns: holding on.
Socket(s) == /\ pc[s] = "socket"
             /\ IF closed[s]
                  THEN /\ held' = [held EXCEPT ![s] = IF Guard THEN {} ELSE held[s]]
                       /\ pc' = [pc EXCEPT ![s] = "over"]
                  ELSE /\ held' = [held EXCEPT ![s] = held[s] \cup {"ws"}]
                       /\ pc' = [pc EXCEPT ![s] = "live"]
             /\ UNCHANGED <<closed, asked, current, started>>

\* A step that throws, or the live socket closing.
Fail(s) == /\ pc[s] \in {"mic", "ctx", "token", "socket", "live"}
           /\ pc' = [pc EXCEPT ![s] = "over"]
           /\ IF Own
                THEN IF closed[s]
                       THEN /\ held' = [held EXCEPT ![s] = {}]
                            /\ UNCHANGED <<closed, asked, current>>
                       ELSE /\ closed' = [closed EXCEPT ![s] = TRUE]
                            /\ asked' = [asked EXCEPT ![s] = TRUE]
                            /\ held' = [held EXCEPT ![s] = {}]
                            /\ current' = IF current = s THEN 0 ELSE current
                \* The page's stop(), as it was: the current session, whichever it is.
                ELSE IF current # 0
                       THEN /\ closed' = [closed EXCEPT ![current] = TRUE]
                            /\ held' = [held EXCEPT ![current] = {}]
                            /\ current' = 0
                            /\ asked' = [asked EXCEPT ![s] = TRUE]
                       ELSE UNCHANGED <<closed, asked, current, held>>
           /\ UNCHANGED started

Next == Start \/ Stop \/ \E s \in S : Mic(s) \/ Ctx(s) \/ Token(s) \/ Socket(s) \/ Fail(s)
Spec == Init /\ [][Next]_vars

TypeOK == /\ pc \in [S -> {"idle", "mic", "ctx", "token", "socket", "live", "over"}]
          /\ held \in [S -> SUBSET {"mic", "ctx", "ws"}]
          /\ closed \in [S -> BOOLEAN] /\ asked \in [S -> BOOLEAN]
          /\ current \in 0..Sessions /\ started \in 0..Sessions

NoLeak == \A s \in S : closed[s] /\ pc[s] \in {"over", "live"} => held[s] = {}
OnlyAsked == \A s \in S : closed[s] => asked[s]
====
