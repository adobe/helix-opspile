---- MODULE GraphRetry ----
(* One request to Microsoft that Teams may throttle (Graph as the person or as the app, and the
   Bot Connector), asked again while Microsoft says not now: src/graphretry.js `graphFetch`;
   docs/STATE-MACHINES.md, "Microsoft's throttling"; docs/models/README.md runs it.

   graphFetch's steps, each one call or one decision:
     Send      fetch(url, init): the request goes                                       (sends)
     Answer    Microsoft answers, whatever it did before: done (a 2xx, or a refusal that is not
               "not now"), or 429 or 503, each with a Retry-After of `ra` (0 for none, which
               graphFetch waits as `?? 0`)
     Decide    retryable(status, idempotent): a 429 always, a 503 only for a request that does
               the same twice (`idem`, by its method or the caller's say). The wait is the
               Retry-After plus backoffMs(attempt), "equal jitter": anything from half the
               ceiling to the ceiling, which doubles each try up to `Cap`. The last try
               (`Tries`), or a wait past what is left of the budget, gives the answer back at
               once, without waiting (`refused`, and the inbox says when to try again).
     Sleep     sleep(wait): the clock moves on by the wait; the next try comes after it
   The clock moves only in Sleep: Microsoft's answer and the decision take no time here, which
   is the hardest case for NoEarlyRetry (nothing else pushes the next send later). The time unit
   is 250 ms, and the bounds are INTERACTIVE's: 4 tries, 8 s of waiting, 500 ms to 4 s.

   Promises: at most `Tries` sends (BoundedTries) and `Budget` of waiting (WithinBudget); never a
   send before the Retry-After Microsoft asked for (NoEarlyRetry); never a request that may have
   done its work sent again after a 503 (NoUnsafeRetry); and an end, whatever Microsoft answers
   (Terminates).

   Code (compared with this model; `npm run models -- --stamp GraphRetry` after comparing again):
     src/graphretry.js retryAfterMs 2c557ca3
     src/graphretry.js backoffMs cc202863
     src/graphretry.js retryable 31f7d905
     src/graphretry.js graphFetch 13a65c2f
*)
EXTENDS Naturals

CONSTANTS Tries,          \* tries
          Budget,         \* budgetMs
          Base,           \* baseMs
          Cap,            \* capMs
          RetryAfters,    \* the Retry-After values Microsoft may send, 0 for none
          FixBound,       \* the loop stops at the last try
          FixBudget,      \* and before a wait past the budget
          FixRetryAfter,  \* the wait is the Retry-After plus the backoff, not the backoff alone
          FixIdempotent   \* a 503 goes again only for an idempotent request

Min(a, b) == IF a < b THEN a ELSE b
\* backoffMs: the ceiling of try `a`, and what the jitter makes of it.
Ceiling(a) == Min(Cap, Base * 2^(a - 1))
Backoffs(a) == (Ceiling(a) \div 2)..Ceiling(a)

VARIABLES pc,         \* "send", "answer", "decide", "sleep", "done"
          idem,       \* whether the request does the same twice
          sends,      \* requests sent
          attempt,    \* graphFetch's attempt
          waited,     \* graphFetch's waited: all it slept
          now,        \* the clock
          notBefore,  \* the last answer's time plus its Retry-After
          status,     \* the last answer: "none", "final", "429", "503"
          ra,         \* its Retry-After
          wait,       \* the wait Decide chose
          outcome     \* "none", "answered", "refused"
vars == <<pc, idem, sends, attempt, waited, now, notBefore, status, ra, wait, outcome>>

Init == /\ pc = "send" /\ idem \in BOOLEAN
        /\ sends = 0 /\ attempt = 1 /\ waited = 0 /\ now = 0 /\ notBefore = 0
        /\ status = "none" /\ ra = 0 /\ wait = 0 /\ outcome = "none"

Send == /\ pc = "send"
        /\ sends' = sends + 1
        /\ pc' = "answer"
        /\ UNCHANGED <<idem, attempt, waited, now, notBefore, status, ra, wait, outcome>>

Answer == /\ pc = "answer"
          /\ \/ status' = "final" /\ ra' = 0
             \/ status' \in {"429", "503"} /\ ra' \in RetryAfters
          /\ notBefore' = now + ra'
          /\ pc' = "decide"
          /\ UNCHANGED <<idem, sends, attempt, waited, now, wait, outcome>>

Retryable == status = "429" \/ (status = "503" /\ (idem \/ ~FixIdempotent))

Decide == /\ pc = "decide"
          /\ IF ~Retryable
               THEN /\ pc' = "done"
                    /\ outcome' = IF status = "final" THEN "answered" ELSE "refused"
                    /\ UNCHANGED wait
               ELSE \E b \in Backoffs(attempt) :
                      LET w == (IF FixRetryAfter THEN ra ELSE 0) + b
                          last == (FixBound /\ attempt >= Tries)
                                    \/ (FixBudget /\ waited + w > Budget)
                      IN IF last
                           THEN pc' = "done" /\ outcome' = "refused" /\ UNCHANGED wait
                           ELSE pc' = "sleep" /\ wait' = w /\ UNCHANGED outcome
          /\ UNCHANGED <<idem, sends, attempt, waited, now, notBefore, status, ra>>

Sleep == /\ pc = "sleep"
         /\ now' = now + wait /\ waited' = waited + wait /\ attempt' = attempt + 1
         /\ pc' = "send"
         /\ UNCHANGED <<idem, sends, notBefore, status, ra, wait, outcome>>

Next == Send \/ Answer \/ Decide \/ Sleep

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK == /\ pc \in {"send", "answer", "decide", "sleep", "done"} /\ idem \in BOOLEAN
          /\ sends \in Nat /\ attempt \in Nat \ {0} /\ waited \in Nat /\ now \in Nat
          /\ status \in {"none", "final", "429", "503"} /\ ra \in RetryAfters \cup {0}
          /\ outcome \in {"none", "answered", "refused"}

BoundedTries == sends <= Tries
WithinBudget == waited <= Budget
NoEarlyRetry == pc = "send" => now >= notBefore
NoUnsafeRetry == (pc = "send" /\ status = "503") => idem

Terminates == <>(pc = "done")
====
