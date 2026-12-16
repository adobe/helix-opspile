---- MODULE OAuthGrant ----
(* The MCP OAuth grant and the FluffyJaws grant: their refresh, sign-in and disconnect.
   The MCP OAuth grant of an agents' MCP server (src/agent/mcpoauth.js, the `oauth*` columns of
   `mcp_servers`, and of `person_mcp_servers`, a person's own, which the same code writes with its
   table) and the FluffyJaws grant (src/agent/fluffyjaws.js, the row of `mcp_global_grants`)
   follow the same steps, and differ where the constants say. A person's GitHub grant
   (src/agent/githubuser.js, their row of `github_user_grants`) is the FluffyJaws grant's steps,
   one row per person (`Fluffy`: signing in again revokes the grant before, a disconnect deletes
   the row): GitHub rotates refresh tokens as Okta may. docs/STATE-MACHINES.md, "MCP OAuth
   grant", "FluffyJaws grant" and "GitHub user grant"; docs/models/README.md runs it.

   The row holds the grant sealed (`ver`: a seal is new every time, so two writes never leave
   the same value), its refresh token `rt`, which grant it is (`at`: `oauth_at`,
   `connected_at`; 0 once disconnected), whether it was dropped (`err`) and the lease (`lock`:
   `oauth_lock`, `refresh_lock`). The authorization server keeps the refresh tokens it accepts
   (`live`); each belongs to the grant it was issued for (`fam`).

   A refresher is `freshToken` / `freshGrantToken` (an agent's, or the cron's
   `keepOAuthAlive`), here one whose token needs a refresh. Each step is one D1 statement, one
   batch or one call:
     Start      load: the row; its seal is the one to replace (`rejected`, an expiring token)
     Load       load again, after a lease someone else held: a new seal is a usable token
     Lease      `lease` / underLease: UPDATE lock WHERE lock IS NULL OR lock < now
     Again      underLease's `load`: someone may have refreshed since
     Call       refreshAuthorization / tokenRequest: the server rotates the refresh token
                (`Rotate`), or says invalid_grant for one it no longer accepts
     Answer     the answer comes back; or it is lost (AnswerLost: the call timed out after it
                took effect, the request died)
     Drop       `drop`: UPDATE SET tokens NULL, error WHERE seal = the one it read
     Write      `refresh`: UPDATE SET the new tokens WHERE seal = the one it read
                (`Conditional`); D1 may turn it away (overloaded, not run) or answer an error
                after it ran, at most MaxD1Fail times in all; `insist`, the fix, asks it again
                up to `Retries` times (the code: twice, 0.5-1.5 s and 1-2 s later)
     Check      SELECT oauth_at / grantRow: is it still the same grant (`SameGrantCheck`)?
     Revoke     revoke what the refresh got (RFC 7009)
     Release    `release`: UPDATE lock = NULL WHERE lock = its own; a null result loops back
   A refresher may die at any step but Start (Crash, MaxFaults in all with AnswerLost); its
   lease stays until it runs out (RunOut).

   Signing in is `finishSignIn` / `finishConnect`, once: the callback reads the row (SRead), the
   code is exchanged (SMint, a new grant), the row is overwritten, lease included (SWrite), and
   FluffyJaws only (`Fluffy`) revokes the grant before (SRevoke); FluffyJaws' row may be gone by
   then (a disconnect deletes it), and the grant just made is revoked (`NoRowRevokes`, the fix). Disconnecting is
   `disconnect` / `disconnectGrant`, once, and so is a change of URL or client that forgets the
   grant (`resetOauth` in src/agent/mcpoauth.js): the row is read (DRead), its grant revoked (DRevoke)
   and forgotten (DForget: UPDATE, or DELETE). `ForgetFirst`, the fix: the write reads what it
   replaces in the same batch (DELETE … RETURNING, SELECT then UPDATE), and revokes that after.

   Timing: D1 statements take ms (a retry of the write waits 0.5-1.5 s), and `CallTimeout`: the
   call to the authorization server gives up within the lease (30 s): FluffyJaws' 10 s
   TIMEOUT_MS, and REFRESH_TIMEOUT_MS of the MCP OAuth refresh, the fix. So a lease runs out
   under a holder only once the holder is dead or past its write.

   Promises:
     OneRefresh  at most one refresh of a grant is at the authorization server at a time
     NoOverwrite the row's refresh token is of the row's grant: a refresh never writes over a
                 sign-in or a disconnect
     KeptAlive   once nothing runs, a grant kept is one the server accepts, and was not dropped:
                 a rotated refresh token is never lost, unless a call that took effect never
                 answered (that grant is `broken`)
     NoOrphan    once nothing runs, every refresh token the server accepts was kept in the row,
                 and none is of a grant that was disconnected (or, for FluffyJaws, replaced):
                 what a losing refresh got is revoked, unless it is the same grant; save what a
                 dead request held (`lost`)

   Left out: the sign-in under way (`oauth_pending`), its failures, a server that hands out no
   refresh token, revocation that fails (it is quiet: best effort), access tokens agents keep in
   memory, two sign-ins or disconnects at once, the release failing (as a dead holder's lease).

   Code (compared with this model; `npm run models -- --stamp OAuthGrant` after comparing again):
     src/agent/mcpoauth.js finishSignIn 0c980ee5
     src/agent/mcpoauth.js load 7e04beee
     src/agent/mcpoauth.js drop 001f342e
     src/agent/mcpoauth.js insist 12b89330
     src/agent/mcpoauth.js refresh 9ac793b7
     src/agent/mcpoauth.js lease e75a7c07
     src/agent/mcpoauth.js release 3ac339f4
     src/agent/mcpoauth.js underLease 19267663
     src/agent/mcpoauth.js freshToken 939b968a
     src/agent/mcpoauth.js disconnect 298d6f97
     src/agent/mcpoauth.js keepOAuthAlive af5f88f4
     src/agent/mcpoauth.js resetOauth 5fa34dca
     src/agent/fluffyjaws.js finishConnect 8d1180d2
     src/agent/fluffyjaws.js disconnectGrant 2e2f5a0a
     src/agent/fluffyjaws.js load 6b3b8b54
     src/agent/fluffyjaws.js drop 4fc249cf
     src/agent/fluffyjaws.js refresh 431f240b
     src/agent/fluffyjaws.js underLease b55f5549
     src/agent/fluffyjaws.js freshGrantToken 6748e95a
     src/agent/githubuser.js finishConnect 8bc76a78
     src/agent/githubuser.js disconnectUser 7742f785
     src/agent/githubuser.js load 698576a1
     src/agent/githubuser.js drop 3b94bc85
     src/agent/githubuser.js refresh ed7bb817
     src/agent/githubuser.js underLease 9a5e1423
     src/agent/githubuser.js freshUserToken 8be5524b
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Refreshers,     \* agents (and the cron) asking for a token at once
          MaxRt,          \* refresh tokens the server issues, in all
          MaxFaults,      \* refreshers that die, or whose call never answers, in all
          MaxD1Fail,      \* times D1 fails the refresh's write, in all
          Retries,        \* times the refresh asks its write again (0 before the fix)
          Rotate,         \* the server rotates refresh tokens (opspile's own, Okta)
          Conditional,    \* the refresh writes only over the seal it read
          SameGrantCheck, \* a losing refresh keeps what it got when the grant is the same
          Fluffy,         \* FluffyJaws: signing in again revokes the grant before, and
                          \* disconnecting deletes the row
          NoRowRevokes,   \* a sign-in that finds no row revokes the grant it made
          ForgetFirst,    \* sign-in and disconnect revoke what their write replaced
          CallTimeout     \* the call to the server gives up within the lease

ASSUME MaxRt >= 2 + Cardinality(Refreshers)

RTs == 1..MaxRt
NoLock == [n |-> 0, exp |-> FALSE]
Busy == {"again", "call", "answer", "drop", "write"}   \* a holder whose lease outlives this
Holds == {"answer", "write", "check", "revoke"}       \* what a dead refresher had is gone

VARIABLES stored, lock, live, fam, minted, vers, leases, kept, owed, lost, broken,
          faults, d1fails, pc, base, mine, cur, got, tries, res,
          spc, sBefore, sGot, dpc, dBefore
vars == <<stored, lock, live, fam, minted, vers, leases, kept, owed, lost, broken,
          faults, d1fails, pc, base, mine, cur, got, tries, res,
          spc, sBefore, sGot, dpc, dBefore>>
rvars == <<pc, base, mine, cur, got, tries, res>>
svars == <<spc, sBefore, sGot>>
dvars == <<dpc, dBefore>>

Connected(s) == s.at # 0 /\ ~s.err

Init == /\ stored = [ver |-> 1, rt |-> 1, at |-> 1, err |-> FALSE]
        /\ lock = NoLock
        /\ live = {1} /\ fam = [t \in RTs |-> IF t = 1 THEN 1 ELSE 0]
        /\ minted = 1 /\ vers = 1 /\ leases = 0
        /\ kept = {1} /\ owed = {} /\ lost = {} /\ broken = {}
        /\ faults = 0 /\ d1fails = 0
        /\ pc = [r \in Refreshers |-> "idle"]
        /\ base = [r \in Refreshers |-> 0] /\ mine = [r \in Refreshers |-> 0]
        /\ cur = [r \in Refreshers |-> [ver |-> 0, rt |-> 0, at |-> 0]]
        /\ got = [r \in Refreshers |-> 0] /\ tries = [r \in Refreshers |-> 0]
        /\ res = [r \in Refreshers |-> "done"]
        /\ spc = "idle" /\ sBefore = 0 /\ sGot = 0
        /\ dpc = "idle" /\ dBefore = 0

Go(r, to) == pc' = [pc EXCEPT ![r] = to]
Fin(r, how) == /\ pc' = [pc EXCEPT ![r] = "release"] /\ res' = [res EXCEPT ![r] = how]
Write(s) == /\ stored' = s /\ vers' = vers + 1

\* ---- a refresher: freshToken, underLease, refresh ----

Start(r) == /\ pc[r] = "idle"
            /\ IF Connected(stored)
                 THEN /\ base' = [base EXCEPT ![r] = stored.ver] /\ Go(r, "lease")
                 ELSE /\ Go(r, "done") /\ UNCHANGED base
            /\ UNCHANGED <<stored, lock, live, fam, minted, vers, leases, kept, owed, lost,
                           broken, faults, d1fails, mine, cur, got, tries, res, svars, dvars>>

Load(r) == /\ pc[r] = "load"
           /\ IF Connected(stored) /\ stored.ver = base[r] THEN Go(r, "lease") ELSE Go(r, "done")
           /\ UNCHANGED <<stored, lock, live, fam, minted, vers, leases, kept, owed, lost,
                          broken, faults, d1fails, base, mine, cur, got, tries, res, svars, dvars>>

Lease(r) == /\ pc[r] = "lease"
            /\ IF lock.n = 0 \/ lock.exp
                 THEN /\ leases' = leases + 1
                      /\ lock' = [n |-> leases + 1, exp |-> FALSE]
                      /\ mine' = [mine EXCEPT ![r] = leases + 1]
                      /\ Go(r, "again")
                 ELSE /\ Go(r, "load")                       \* sleep, and load again
                      /\ UNCHANGED <<leases, lock, mine>>
            /\ UNCHANGED <<stored, live, fam, minted, vers, kept, owed, lost, broken, faults,
                           d1fails, base, cur, got, tries, res, svars, dvars>>

Again(r) == /\ pc[r] = "again"
            /\ IF Connected(stored) /\ stored.ver = base[r]
                 THEN /\ cur' = [cur EXCEPT ![r] = [ver |-> stored.ver, rt |-> stored.rt,
                                                    at |-> stored.at]]
                      /\ Go(r, "call") /\ UNCHANGED res
                 ELSE /\ Fin(r, "done") /\ UNCHANGED cur   \* a usable token, or not connected
            /\ UNCHANGED <<stored, lock, live, fam, minted, vers, leases, kept, owed, lost,
                           broken, faults, d1fails, base, mine, got, tries, svars, dvars>>

Call(r) == /\ pc[r] = "call"
           /\ IF cur[r].rt \in live
                THEN IF Rotate
                       THEN /\ minted < MaxRt
                            /\ minted' = minted + 1
                            /\ live' = (live \ {cur[r].rt}) \cup {minted + 1}
                            /\ fam' = [fam EXCEPT ![minted + 1] = fam[cur[r].rt]]
                            /\ got' = [got EXCEPT ![r] = minted + 1]
                            /\ Go(r, "answer")
                       ELSE /\ got' = [got EXCEPT ![r] = cur[r].rt] /\ Go(r, "answer")
                            /\ UNCHANGED <<minted, live, fam>>
                ELSE /\ Go(r, "drop") /\ UNCHANGED <<minted, live, fam, got>>   \* invalid_grant
           /\ UNCHANGED <<stored, lock, vers, leases, kept, owed, lost, broken, faults, d1fails,
                          base, mine, cur, tries, res, svars, dvars>>

Answer(r) == /\ pc[r] = "answer" /\ Go(r, "write")
             /\ UNCHANGED <<stored, lock, live, fam, minted, vers, leases, kept, owed, lost,
                            broken, faults, d1fails, base, mine, cur, got, tries, res, svars,
                            dvars>>

\* What refresher r held when it died or its answer was lost: a token nobody has, and with
\* rotation a grant whose stored refresh token the server no longer accepts.
Lose(r) == /\ lost' = IF Rotate /\ got[r] # stored.rt THEN lost \cup {got[r]} ELSE lost
           /\ broken' = IF Rotate /\ got[r] # stored.rt THEN broken \cup {fam[got[r]]} ELSE broken

AnswerLost(r) == /\ pc[r] = "answer" /\ faults < MaxFaults
                 /\ faults' = faults + 1 /\ Lose(r) /\ Fin(r, "done")
                 /\ UNCHANGED <<stored, lock, live, fam, minted, vers, leases, kept, owed,
                                d1fails, base, mine, cur, got, tries, svars, dvars>>

Drop(r) == /\ pc[r] = "drop"
           /\ IF stored.ver = cur[r].ver
                THEN /\ Write([ver |-> vers + 1, rt |-> 0, at |-> stored.at, err |-> TRUE])
                     /\ Fin(r, "done")                         \* NotConnectedError
                ELSE /\ Fin(r, "null") /\ UNCHANGED <<stored, vers>>
           /\ UNCHANGED <<lock, live, fam, minted, leases, kept, owed, lost, broken, faults,
                          d1fails, base, mine, cur, got, tries, svars, dvars>>

Applies(r) == ~Conditional \/ stored.ver = cur[r].ver
Stored(r) == /\ Write([ver |-> vers + 1, rt |-> got[r], at |-> stored.at, err |-> FALSE])
             /\ kept' = kept \cup {got[r]}

WriteOk(r) == /\ pc[r] = "write"
              /\ IF Applies(r)
                   THEN /\ Stored(r) /\ Fin(r, "done")
                   ELSE /\ Go(r, "check") /\ UNCHANGED <<stored, vers, kept, res>>
              /\ UNCHANGED <<lock, live, fam, minted, leases, owed, lost, broken, faults,
                             d1fails, base, mine, cur, got, tries, svars, dvars>>

\* D1 fails the write: `ran` says whether it ran first. `store` asks it again, Retries times.
WriteFail(r, ran) == /\ pc[r] = "write" /\ d1fails < MaxD1Fail
                     /\ d1fails' = d1fails + 1
                     /\ IF ran /\ Applies(r) THEN Stored(r) ELSE UNCHANGED <<stored, vers, kept>>
                     /\ IF tries[r] < Retries
                          THEN /\ tries' = [tries EXCEPT ![r] = tries[r] + 1]
                               /\ UNCHANGED <<pc, res>>
                          ELSE /\ Fin(r, "done") /\ UNCHANGED tries        \* it throws
                     /\ UNCHANGED <<lock, live, fam, minted, leases, owed, lost, broken, faults,
                                    base, mine, cur, got, svars, dvars>>

Check(r) == /\ pc[r] = "check"
            /\ IF stored.at # cur[r].at \/ ~SameGrantCheck
                 THEN Go(r, "revoke") /\ UNCHANGED res
                 ELSE Fin(r, "null")
            /\ UNCHANGED <<stored, lock, live, fam, minted, vers, leases, kept, owed, lost,
                           broken, faults, d1fails, base, mine, cur, got, tries, svars, dvars>>

Revoke(r) == /\ pc[r] = "revoke"
             /\ live' = live \ {got[r]} /\ Fin(r, "null")
             /\ UNCHANGED <<stored, lock, fam, minted, vers, leases, kept, owed, lost, broken,
                            faults, d1fails, base, mine, cur, got, tries, svars, dvars>>

Release(r) == /\ pc[r] = "release"
              /\ lock' = IF lock.n = mine[r] THEN NoLock ELSE lock
              /\ Go(r, IF res[r] = "null" THEN "load" ELSE "done")
              /\ UNCHANGED <<stored, live, fam, minted, vers, leases, kept, owed, lost, broken,
                             faults, d1fails, base, mine, cur, got, tries, res, svars, dvars>>

Crash(r) == /\ pc[r] \notin {"idle", "done"} /\ faults < MaxFaults
            /\ faults' = faults + 1
            /\ IF pc[r] \in Holds THEN Lose(r) ELSE UNCHANGED <<lost, broken>>
            /\ Go(r, "done")
            /\ UNCHANGED <<stored, lock, live, fam, minted, vers, leases, kept, owed, d1fails,
                           base, mine, cur, got, tries, res, svars, dvars>>

\* The lease runs out: LOCK_MS after it was taken, so only under a holder that is dead or past
\* its write, unless the call to the server can take longer.
RunOut == /\ lock.n # 0 /\ ~lock.exp
          /\ CallTimeout => \A r \in Refreshers : mine[r] = lock.n => pc[r] \notin Busy
          /\ lock' = [lock EXCEPT !.exp = TRUE]
          /\ UNCHANGED <<stored, live, fam, minted, vers, leases, kept, owed, lost, broken,
                         faults, d1fails, rvars, svars, dvars>>

\* ---- signing in again: finishSignIn, finishConnect ----

SRead == /\ spc = "idle" /\ sBefore' = stored.rt /\ spc' = "mint"
         /\ UNCHANGED <<stored, lock, live, fam, minted, vers, leases, kept, owed, lost, broken,
                        faults, d1fails, rvars, sGot, dvars>>

SMint == /\ spc = "mint" /\ minted < MaxRt
         /\ minted' = minted + 1 /\ live' = live \cup {minted + 1}
         /\ fam' = [fam EXCEPT ![minted + 1] = 2]
         /\ sGot' = minted + 1 /\ spc' = "write"
         /\ UNCHANGED <<stored, lock, vers, leases, kept, owed, lost, broken, faults, d1fails,
                        rvars, sBefore, dvars>>

\* FluffyJaws' row is gone once disconnected: its UPDATE then changes nothing, and (`NoRowRevokes`)
\* the grant just made is revoked.
SWrite == /\ spc = "write"
          /\ IF Fluffy /\ stored.at = 0
               THEN /\ live' = IF NoRowRevokes THEN live \ {sGot} ELSE live
                    /\ spc' = "done"
                    /\ UNCHANGED <<stored, vers, lock, kept, owed, sBefore>>
               ELSE /\ Write([ver |-> vers + 1, rt |-> sGot, at |-> 2, err |-> FALSE])
                    /\ lock' = NoLock
                    /\ kept' = kept \cup {sGot}
                    /\ owed' = IF Fluffy /\ stored.at # 0 THEN owed \cup {stored.at} ELSE owed
                    /\ sBefore' = IF ForgetFirst THEN stored.rt ELSE sBefore
                    /\ spc' = IF Fluffy THEN "revoke" ELSE "done"
                    /\ UNCHANGED live
          /\ UNCHANGED <<fam, minted, leases, lost, broken, faults, d1fails, rvars, sGot, dvars>>

SRevoke == /\ spc = "revoke" /\ live' = live \ {sBefore} /\ spc' = "done"
           /\ UNCHANGED <<stored, lock, fam, minted, vers, leases, kept, owed, lost, broken,
                          faults, d1fails, rvars, sBefore, sGot, dvars>>

\* ---- disconnecting: disconnect, disconnectGrant ----

DRead == /\ dpc = "idle" /\ dBefore' = stored.rt
         /\ dpc' = IF ForgetFirst THEN "forget" ELSE "revoke"
         /\ UNCHANGED <<stored, lock, live, fam, minted, vers, leases, kept, owed, lost, broken,
                        faults, d1fails, rvars, svars>>

DRevoke == /\ dpc = "revoke" /\ live' = live \ {dBefore}
           /\ dpc' = IF ForgetFirst THEN "done" ELSE "forget"
           /\ UNCHANGED <<stored, lock, fam, minted, vers, leases, kept, owed, lost, broken,
                          faults, d1fails, rvars, svars, dBefore>>

DForget == /\ dpc = "forget"
           /\ Write([ver |-> vers + 1, rt |-> 0, at |-> 0, err |-> FALSE])
           /\ lock' = NoLock
           /\ owed' = IF stored.at # 0 THEN owed \cup {stored.at} ELSE owed
           /\ dBefore' = IF ForgetFirst THEN stored.rt ELSE dBefore
           /\ dpc' = IF ForgetFirst THEN "revoke" ELSE "done"
           /\ UNCHANGED <<live, fam, minted, leases, kept, lost, broken, faults, d1fails, rvars,
                          svars>>

Next == \/ \E r \in Refreshers :
             \/ Start(r) \/ Load(r) \/ Lease(r) \/ Again(r) \/ Call(r) \/ Answer(r)
             \/ AnswerLost(r) \/ Drop(r) \/ WriteOk(r) \/ WriteFail(r, TRUE)
             \/ WriteFail(r, FALSE) \/ Check(r) \/ Revoke(r) \/ Release(r) \/ Crash(r)
        \/ RunOut
        \/ SRead \/ SMint \/ SWrite \/ SRevoke
        \/ DRead \/ DRevoke \/ DForget

Spec == Init /\ [][Next]_vars

TypeOK == /\ stored.rt \in 0..MaxRt /\ stored.at \in 0..2 /\ stored.err \in BOOLEAN
          /\ live \subseteq RTs /\ kept \subseteq RTs /\ lost \subseteq RTs
          /\ owed \subseteq 1..2 /\ broken \subseteq 1..2
          /\ faults \in 0..MaxFaults /\ d1fails \in 0..MaxD1Fail
          /\ pc \in [Refreshers -> {"idle", "load", "lease", "again", "call", "answer", "drop",
                                     "write", "check", "revoke", "release", "done"}]
          /\ spc \in {"idle", "mint", "write", "revoke", "done"}
          /\ dpc \in {"idle", "revoke", "forget", "done"}

Quiet == /\ \A r \in Refreshers : pc[r] \in {"idle", "done"}
         /\ spc \in {"idle", "done"} /\ dpc \in {"idle", "done"}

OneRefresh == \A r, s \in Refreshers :
                (r # s /\ pc[r] \in {"call", "answer"} /\ pc[s] \in {"call", "answer"})
                  => cur[r].at # cur[s].at

NoOverwrite == stored.rt # 0 => fam[stored.rt] = stored.at

KeptAlive == (Quiet /\ stored.at # 0 /\ stored.at \notin broken)
               => (~stored.err /\ stored.rt \in live)

NoOrphan == Quiet => \A t \in live \ lost : t \in kept /\ fam[t] \notin owed
====
