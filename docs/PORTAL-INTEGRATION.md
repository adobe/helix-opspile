# Embed Enterprise Support in another host (v1)

A signed-in member of a registered host can start and follow support conversations inside that
host. The audience is **all approved members of this host's customer and its support staff**, or,
in an [individual channel](#individual-channels), **the member, whoever support adds, and its
support staff** (`audience` on `GET /threads`, and for a shared channel the customer's name,
`audienceName`, when it is known). Show that audience before accepting a message. Only send the title, optional public topic and
customer-written body. Don't send private diagnostics, session links, prompts or staff notes.

The host renders its own list, conversation and composer. Its browser calls its **own backend**;
only that backend calls the portal Worker at `/integrations/portal/v1`. The API doesn't grant
CORS access, frame the standalone portal, use its cookies, or require a particular login provider,
chat platform, email domain or channel naming convention.

## Operator setup

1. Apply the [portal migrations](../portal/migrations) to the **portal database**, not the inbox's.
   Connect the existing `OPSPILE` and `PORTAL` service bindings (README, “Customer portal”).
2. Protect the integration path with a separate Cloudflare Access application and a **Service Auth**
   policy allowing the specific backend service tokens. Use the portal's Access team domain and
   set the portal Worker var `PORTAL_INTEGRATION_AUD` to this application's audience. With no
   audience or with the standalone portal audience, integration access is disabled. Leave the
   ordinary portal's hostname policy, one-time PIN and frame restrictions in place.
3. Register each host in portal D1, out of band. Use independent service credentials and signing
   keys per host and environment. Register the Access service token's **client ID** (the signed
   `common_name`), not its display name. Keep the service secret and signing private key on the
   host backend only. Register an RSA public JWKS with unique `kid`s; use RSA keys of at least
   2048 bits. To rotate, add the new public key, switch signers, then remove the old key.

   ```sql
   -- Bound parameters, not literal secrets. Only PUBLIC key material belongs here.
   INSERT INTO integration_hosts(id, service_id, issuer, jwks, scopes, product)
     VALUES (:host, :access_client_id, :issuer, :public_jwks,
       '["threads:create","threads:read","threads:reply","changes:read"]', :product);
   ```

   `product` (optional; lowercase letters, digits and `-`, up to 30) is what the host's channels
   are named after: our convention is `#<product>-<customer>`, so a host with product `agents`
   gets channels like `agents-paper-mill`. The inbox suggests these names when it approves
   [access requests](#access-requests); an admin can always change them. To set it on a host
   registered before: `UPDATE integration_hosts SET product = :product WHERE id = :host`.

   A host whose users sign in with a provider Opspile trusts can instead forward their token
   ([User tokens](#user-tokens)). Register it with the provider and **no** assertion keys; a host
   uses one mode or the other, and the database refuses a host with both.

   **For a user-token host, steps 4 and 5 are done in the inbox:** whoever signs in, is not
   enrolled and sends becomes an [access request](#access-requests) that the admin team approves.
   The SQL below is for assertion hosts, and for what an approval refuses (a suspended channel, a
   revoked member).

4. Map the host's stable tenant ID (for a user-token host, the provider's organization ID, such
   as `0123456789ABCDEF01234567@AdobeOrg`) to an approved customer key and a channel name of your choice.
   For example, an inventory console might map `account-42` to `paper-mill` and display
   `Mill support`. There is one mapping per `(host, tenant)` and `(host, customer)`. A different
   console using those exact identifiers gets its own channel, accounts, request keys and history.

   ```sql
   INSERT INTO integration_customers(host, tenant, customer, name)
     VALUES (:host, :tenant, :customer_key, :channel_name) RETURNING channel;
   ```

   Save the returned **reserved channel ID**. Before enabling the tenant, in the **inbox** set
   up the existing manual assignment rules for this ID (Rules: source `portal`, field
   `channel_id`, pattern `^<reserved ID>$`, priority 10, note `manual assignment`). One rule
   targets the approved **team**, the other the approved **org**. Verify the effective rules,
   including sharing/follow rules, with the support owner. Do not fall back to a display-name
   match. This ordering means no first message can arrive before its route is configured; normal
   outbox and normalization retries use these same rules. Neither Worker accesses the other's DB.

5. Enroll **specific subjects**, not everyone the host can sign in. Use names suitable for display
   to the customer. For an ID-only host, create an actor without an email and link the returned ID
   to the approved subject. If using a verified email alias, link only the uniquely matching actor
   **in this channel**, after separately approving the subject. An actor already linked to another
   subject (including an inactive member) cannot be claimed. Require a human to resolve conflicts;
   do not replace mappings. Never link to an ordinary portal user, staff or bot.

   ```sql
   INSERT INTO integration_actors(channel, name, verified_email)
     VALUES (:channel, :display_name, :lowercase_verified_email_or_null) RETURNING actor;
   INSERT INTO integration_members(channel, subject, actor) VALUES (:channel, :subject, :actor);
   -- Only after checking the channel route, audience and roster:
   UPDATE integration_customers SET enabled = 1 WHERE channel = :channel;
   ```

   To link a previously approved actor by alias instead of creating another, use a parameterized
   `INSERT INTO integration_members(channel, subject, actor) SELECT channel, :approved_subject,
   actor FROM integration_actors WHERE channel = :channel AND verified_email = :email`. Require
   exactly one inserted row; on no match or a uniqueness conflict, stop. No runtime email lookup
   can enroll a new subject.

   A member linked by email must also present the same issuer-verified email on every call.
   A matching email alone never authorizes anything. There is one exception, explicit and opt-in:
   a domain the admin team lists on an auto-approving channel of a user-token host
   ([Auto-approval](#auto-approval)), and only for an address the provider verified, matched
   exactly. Revoke a member, suspend a channel or suspend a host on the inbox's
   [Portal page](#the-portal-page), which records who did (or with SQL: `integration_members.active`
   to `0`, `integration_customers.enabled` to `0`, `integration_hosts.suspended` to `1`). Don't
   delete and reassign identities. These are configuration changes, not host-specific code or
   deploys. Reads, retries and polls recheck enrollment.

## Backend request

Send the Access service credentials in `CF-Access-Client-Id` / `CF-Access-Client-Secret` over
HTTPS. Access forwards a signed application token; the Worker checks that token, its audience
and service identity. A browser-supplied ID or host hint is **not** accepted as identity.

Also send `Authorization: Bearer <JWT>` signed by the registered host (`alg: RS256`, registered
`kid`). Use the verified **server session** to derive `tenant` and `sub`. Don't forward a login
token, unless the host registered its provider ([User tokens](#user-tokens)). Sign a new assertion on each attempt, including retries. Example backend adapter for one
operation (the host supplies its own JWT library and session verification):

```js
async function createRequest(session, { title, body }, requestKey) {
  const path = '/integrations/portal/v1/threads';
  const iat = Math.floor(Date.now() / 1000);
  const jwt = await signRS256({
    iss: config.issuer, aud: config.integrationAudience, iat, exp: iat + 45,
    jti: crypto.randomUUID(), tenant: session.activeAccountId, sub: session.memberId,
    method: 'POST', path, scope: 'threads:create',
    // If the enrollment uses an alias, add email and email_verified: true
    // ONLY from an issuer-verified address in this session.
  }, config.privateKey, config.kid);
  return fetch(new URL(path, config.portalOrigin), {
    method: 'POST', redirect: 'error', headers: {
      'CF-Access-Client-Id': config.serviceId, 'CF-Access-Client-Secret': config.serviceSecret,
      Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json',
      'Idempotency-Key': requestKey,
    }, body: JSON.stringify({ title, body }),
  });
}
```

`aud` is the integration Access audience string, times are Unix seconds (up to 60 seconds from
`iat` to `exp`), `method` is uppercase, and `path` is the exact pathname without a query string.
The signed `scope` must be the one for the route, and allowed for the host. Configure the origin,
paths and scopes server-side. Don't proxy arbitrary upstream URLs, headers or JSON. Protect the
host's own endpoints against CSRF and session mix-ups. Return private, non-cacheable responses.

## User tokens

A host can opt in, per registration, to forward the token its user signed in with instead of
signing an assertion. The provider, not the host, then names the tenant, subject and email. The
Access service credentials stay the host's identity in every case: a user token without them, or
sent through a host that did not register this provider and client, is refused (`401`). Adobe IMS
is the only provider so far (`src/portal/integration-identity.js`).

```sql
-- Fictional values. An IMS host has no assertion keys; its issuer is the provider's.
INSERT INTO integration_hosts(id, service_id, issuer, jwks, scopes, identity)
  VALUES ('panel-prod', :access_client_id, 'https://ims-na1.adobelogin.com', '{"keys":[]}',
    '["threads:create","threads:read","threads:reply","changes:read"]', json(:identity));
```

```json
{
  "provider": "adobe-ims",
  "environment": "prod",
  "issuer": "https://ims-na1.adobelogin.com",
  "keys": "https://ims-na1.adobelogin.com/ims/keys",
  "clientIds": ["example-support-panel"],
  "tenant": "profile.ownerOrg",
  "subject": "token.user_id",
  "email": "profile.email"
}
```

- `environment` is `prod` (`ims-na1`) or `stg1` (`ims-na1-stg1`); `issuer` and `keys` must be
  that environment's, so a registration cannot point at another key source. Register a separate
  host (and service token) per environment: a token of one is refused by the other.
- `clientIds` are the IMS clients the host's sign-in uses; IMS access tokens have no audience, so
  the token's `client_id` is checked against them. Prefer one client per host.
- `tenant`, `subject` and `email` are the only mappings so far: the profile's `ownerOrg`, the
  token's `user_id` (which must equal the profile's `userId`), and the profile's `email` when
  `emailVerified` (or `null`, so that only members enrolled without an alias can authorize).
- Anything else in the object, or a value not listed here, makes the host authorize nobody.

**Verification.** The token must be an RS256 JWT signed by one of the environment's own
`ims_na1[-stg1]-key-*` keys from `/ims/keys` (the legacy `ims` key both environments publish is
never used), with `type: "access_token"`, the environment's `as`, no other `iss`, an accepted
`client_id`, a `user_id`, and `created_at + expires_in` (milliseconds) still ahead. Opspile then
reads `/ims/profile/v1` with the token: a `401`/`403` there means the token is revoked (`401`), a
network error, other status or a body that is not JSON means IMS is unavailable (`503`), never
`401`. Keys are kept an hour (refetched at most once a minute for a new `kid`), a verified token
up to five minutes (never past its expiry) and a profile one minute, in bounded caches keyed by
the token's SHA-256. A revocation therefore takes effect within a minute. Tokens are never logged
or stored.

**The organization.** IMS user access tokens carry no organization claim. Its reliable source is
the profile's `ownerOrg`: the organization owning the profile the user chose at sign-in (an
Enterprise, Federated or Business ID). Someone in several organizations has a profile per
organization, and the sign-in is where they pick one; each has its own `user_id`, so it is a
different subject. Memberships listed by `/ims/organizations` (an Adobe ID added to other
organizations, administrators of several) never choose the tenant: nothing the host sends can
choose among them. The list is only read for the name of the `ownerOrg` itself, on an
[access request](#access-requests). A profile without `ownerOrg` (a personal Adobe ID, or a
sign-in without the `additional_info.ownerOrg` scope) gets `403 not_enrolled`. The exception is
a verified address at a domain an auto-approving channel lists
([Auto-approval](#auto-approval)). With Directory Trust the owner is the
organization that owns the directory; enroll that one.

**Request headers.** The same as with assertions, except the bearer token:

| Header | Value |
| --- | --- |
| `CF-Access-Client-Id`, `CF-Access-Client-Secret` | The host's service token for this environment. |
| `Authorization` | `Bearer <the user's IMS access token>`, as issued; sign-in scopes at least `AdobeID,openid,additional_info.ownerOrg`, and `read_organizations` for the organization's name on an access request. |
| `Content-Type` | `application/json` on `POST` and `PUT`. |
| `Idempotency-Key` | On both `POST`s, as below. |

```js
// Fictional backend of a user-token host. It sends no tenant, organization or subject.
async function listRequests(imsAccessToken) {
  const path = '/integrations/portal/v1/threads';
  return fetch(new URL(path, config.portalOrigin), {
    redirect: 'error', headers: {
      'CF-Access-Client-Id': config.serviceId, 'CF-Access-Client-Secret': config.serviceSecret,
      Authorization: `Bearer ${imsAccessToken}`,
    },
  });
}
```

There is no mode header: the registration decides. Tenant, organization, subject or email headers
are ignored. Retries send the same token and the original `Idempotency-Key`; Opspile counts each
admitted operation for the rate limits itself. Unlike an assertion, a user token is not bound to
one request or single-use: only the host's backend, with its service credentials, can present it.
On `401`, have the user sign in again; on `503`, back off and keep the session.

## Access requests

A host with an identity provider ([User tokens](#user-tokens)) needs no SQL per person: a caller
the provider verified, of a host that allows sending, who is not enrolled, **asks for access by
sending** a valid `POST /threads` (including an idempotency key). The portal records one request
per `(host, tenant, subject)` and, unless approved in time to post, answers `403 not_enrolled` with
the request's state (below). Reading (`GET /threads`, a thread, `PUT …/read`), `/changes` and
replying ask for nothing: they answer `403 not_enrolled` with the
state of a request the person made by sending, if any. A host should keep the composer available
on a plain `403 not_enrolled` and retry a pending send with the same idempotency key. Only those
who write to support need a new channel.

The inbox's admin team (the people who open the portal's lobbies) sees a request in its inbox,
as a thread of *Integration access*, with the host and its product, the organization's
name and ID, the person's name, verified email and IMS user ID, and when they first asked. They
decide it there (or with the admin API, README), unless the host approves
[every organization](#every-organization-of-a-host) by itself:

- **Approve, new organization.** The organization has no channel on this host. The admin names
  the channel (suggested: `<product>-<customer>`; see below), the customer and the team. The
  portal reserves the channel, disabled. The inbox creates the customer and files the channel
  by hand (the manual rules of step 4: source `portal`, field `channel_id`,
  `^<reserved ID>$`, priority 10, one for the team and one for the org). Only then is the person
  enrolled and the channel enabled. If filing fails, nobody is enrolled. The channel stays
  reserved. **Finish** uses the reserved name, which is no longer editable. To use an existing
  channel instead, see [Empty reservations](#empty-reservations).
- **Approve, known organization.** The organization has an enabled channel on this host already
  (made by an approval or by hand). The person is enrolled in it. Nothing else changes, and its
  routing stays as it was.
- **Decline**, with an optional reason. The person's host is told the reason (below), so write
  it for them. After 30 days, their next send opens the request again.

Enrollment keeps the rules of step 5: an approval enrolls the request's own subject only, as a
new actor without an email (the subject is the provider's user ID). It never links an ordinary
portal user, staff or bot, and records who approved it (`integration_members.approved_by`,
`integration_requests.decided_by`). A subject with a member row of any state (revoked, or
enrolled under another verified email) is not captured. Neither is a channel that was enabled
and suspended since, or that an operator reserved by hand and has not enabled. Those stay with
an operator, as before.

**What is recorded.** The provider's display name, the email only when the provider says it is
verified, the tenant (the IMS organization ID) and the organization's name. The name comes from
`GET /ims/organizations/v6` with the user's token, only from the entry whose `orgRef` is the
tenant. It needs the `read_organizations` sign-in scope; without the scope, or when IMS does not
answer within three seconds, the name is left empty. Each organization's name is kept a day (a
miss ten minutes) in a bounded cache, and the response is read up to 256 KB. Tokens are never
stored. A request is refreshed by a send at most every 15 minutes (every minute on a host that
approves every organization). At most 1,000 requests wait per host, 100 per tenant, and 120 new
ones per host and hour. Beyond that nothing is recorded, and the error says so (no `request`).
Decided requests, and pending ones not repeated for 180 days, are pruned.

**Assertion hosts** don't capture: the host names its users itself, and its operator enrolls them
as in steps 4 and 5. Capture is for providers Opspile verifies.

**The suggested name.** The customer part is kept short, because IMS names are often long
(`Paper Mill International Holdings Inc. - Marketing (Prod)`). It is built from the part before
` - `, `:`, `|` or `(`, without legal forms and filler words, from the first words that fit in
20 characters (`paper-mill`). When the verified email's domain gives a company name no longer
than that (`ada@mill.example` gives `mill`; public mail providers give nothing), the inbox
suggests that instead. A customer the inbox already knows (by that domain, slug or name) is
suggested as the customer.

**The error body.** `403` keeps the code `not_enrolled`, so a host that knows only the code
still works:

| Body | Meaning |
| --- | --- |
| `{"error":{"code":"not_enrolled","request":"pending"}}` | Waiting for approval: recorded (or refreshed) by this send, or by an earlier one. |
| `{"error":{"code":"not_enrolled","request":"declined","reason":"…"}}` | Declined; `reason` only when the admin gave one (plain text, for the person). |
| `{"error":{"code":"not_enrolled"}}` | Nothing recorded: an assertion host, a scope the host lacks, a read or reply of someone who never sent, a profile without `ownerOrg` that no listed domain places, a member row (revoked or another email), or the bounds reached. |

Once approved, the person's next call is admitted as any member's.

### Empty reservations

An organization's own channel takes precedence over a verified domain, even if the app reserved
it but never finished the approval. Adding a domain rule does not change existing assignments.
The admin team can open the access request in the inbox (also linked from the Portal page):

- **Approve in #…** redirects a pending request instead of finishing the reservation.
- **Move to #…** moves the only member of an approved but still empty channel. The member keeps
  their account, gets a fresh cursor and must present the exact verified address on every call.

Both remove the unused reservation. Neither enrolls the whole organization. Only a channel
reserved automatically and never used for a post qualifies. It must have no other requests,
actors or catches. Both channels must be individual, on the same user-token host. The destination
must already auto-approve that verified mail domain. An existing inbox filing must agree on team
and customer. Suspensions and revocations cannot be undone this way.

The operation is admin-only, not delegated: `POST /api/admin/portal/integration/consolidate`
takes the request `id`, original `channel` ID, destination `into` ID and the request's `status`
(`pending` or `approved`). A stale choice is refused. After a lost response repeat the same
operation or use **Finish removing** on the request to finish inbox cleanup. The Portal page's
history records who made the change. The host should relist with a fresh cursor after a move.

## Auto-approval

Once an organization is onboarded, the admin team can let its people in without a request each.
A channel of a user-token host can be marked **auto-approving**: from then on, a verified caller
of that host who lands in the channel is enrolled on their **first call**, and the call goes on
as a member's. The admin turns it on when approving the organization's first request (*Auto-approve
future members of this organization*), or later on the channel's thread in the admin team's inbox
(*Integration channels*, *Set auto-approval*), or with `PUT /api/admin/portal/integration/auto`
(README). It is off by default, and assertion hosts never have it.

**Who lands in a channel.** Tried in this order; the first match decides:

1. The caller's tenant (the profile's `ownerOrg`) is the channel's own tenant.
2. The caller's tenant is one of the channel's **extra organization IDs**. This lands another IMS
   organization of the same customer in the same channel.
3. Only if the tenant lands in no channel of the host: the caller's email is one the provider
   marks **verified**, and its domain is one of the channel's **mail domains**, matched exactly.
   A subdomain matches only when it is listed itself. This catches people who sign in with a
   personal profile, or another organization's, but a company address. An unverified address
   never matches.

Each organization ID and domain belongs to at most one channel per host. An ID can't be another
channel's own tenant either. A conflict is refused with `409`, naming the channel that holds the
value. Free-mail domains (`gmail.com`, `outlook.com`, `yahoo.co.uk`, …) are refused as catch
domains.

**What an auto-approval does.** It enrolls as an approval does:

- A new actor, for that subject only, named as the provider names them. It never links an
  existing portal user, staff or bot, and never touches a subject with a member row on the host
  (in any channel or state).
- The member is recorded as auto-approved (`integration_members.auto`), with the rule that
  matched (`via`: none for the channel's tenant, `org:<id>` or `domain:<domain>`) and the admin
  who set that rule (`approved_by`).
- A member caught by a domain is bound to that verified address, as an alias enrollment is
  (step 5). Every later call must present it, verified. The binding is the member's
  (`integration_members.bound_email`, portal migration 0011), not the actor's alias, so another
  profile of the same person with the same verified address
  ([One person, several profiles](#one-person-several-profiles)) is enrolled as a member of its
  own, bound to it too.
- A pending request of theirs, if any, is marked approved.
- The admin team sees every auto-approval on the channel's thread, as an entry at its time, with
  the member counts.

Auto-approval never enrolls into a disabled or suspended channel. It enrolls at most 30 people per
channel per hour. Beyond that cap, or when anything else stops it, the caller is not admitted: a
send of theirs is an [access request](#access-requests) as before. Turning it off stops new
auto-enrollments. Existing members stay until they are revoked (`integration_members.active = 0`).

**Resolution.** On a host with an identity provider, a member is found by subject (the provider's
user ID). A subject is a member of at most one channel per host; the database refuses a second.
The call is admitted when:

- the caller's tenant is the channel's own tenant,
- or it is one of the channel's organization IDs,
- or the member was caught by a domain and presents its bound verified address.

Reads, writes and `/changes` all resolve this way. Assertion hosts keep resolving by
`(tenant, subject)`.

An operator can set the same with SQL (bound parameters):

```sql
UPDATE integration_customers SET auto_approve = 1, auto_by = :admin_email, auto_at = unixepoch()
  WHERE channel = :channel;
INSERT INTO integration_catches(host, channel, kind, value, added_by, added_at)
  VALUES (:host, :channel, 'domain', :lowercase_domain, :admin_email, unixepoch());
```

### Every organization of a host

A product whose sign-in already decides who may use it can go one step further: the admin team
turns on the **host's** auto-approval, and every organization that signs in through that host is
onboarded by itself. Use it only where the host's sign-in is the vetting you need, because nobody
reviews who gets a channel. It is off by default, and assertion hosts never have it.

- **A new organization.** Its first person's first send (`POST /threads`) is an
  [access request](#access-requests). Reading asks for nothing, so an organization whose people
  only read gets no channel. The inbox approves the request at once, as the admin team would: it
  creates the channel (named `<product>-<customer>`), files it under the inbox team named as the
  host's `product` and a customer, and turns on the channel's auto-approval. The customer is one
  the inbox already knows only when it matches the person's **verified** mail domain. The
  organization's name is free text, so a name match is never enough: without a domain match the
  organization becomes a new customer (`-2`, `-3` when the name is taken, its channel likewise).
  Then it enrolls the person and enables the channel. The send waits for it, up to five seconds,
  and then goes on as the new member's (`201`), the first thread in the new channel. When the
  approval takes longer, stops half way or is not made (below), the send gets
  `403 not_enrolled`, `request: "pending"`, as before. Everyone else of the organization is then
  enrolled on their first call, by the channel, a read too.
- **What stays with the admin team.** An organization that has a channel already keeps that
  channel's own setting. So does a host whose `product` names no inbox team, a channel that is
  suspended, and any request beyond **10 new organizations per host and hour**. These wait as
  ordinary requests. A run that fails half way, or took longer than the send waited, is retried
  on the person's later sends, at most every minute.
- **Who approved it.** Whoever turned the host on (`approved_by`, `decided_by`), with the request
  marked `auto-approved`. The admin team sees each one as a decided request in its inbox.
- **When the name is taken.** The inbox sends up to 99 choices in one reservation: the suggested
  name, then `-2` through `-99`. For a new customer it skips any suffix whose customer slug already
  belongs to an org, merge or rule. The portal reserves the first available key on this host,
  counting disabled channels too. That suffix goes on the new customer's slug as well. A known
  customer's slug stays the same. If no choice is left, the request waits for the admin team.
- **Turning it off** stops it for organizations still to come, even one half way. Their requests
  then wait for the admin team. Channels made so far, and their auto-approval, stay as they are.

The admin team sets it with `PUT /api/admin/portal/integration/host-auto` `{ host, on }`, and lists
the hosts with `GET /api/admin/portal/integration/hosts` (README). An operator can set it with SQL:

```sql
UPDATE integration_hosts SET auto_approve = 1, auto_by = :admin_email, auto_at = unixepoch()
  WHERE id = :host;
```

## The Portal page

The inbox's **Portal** page (`/inbox/portal`, in the header for the admin team) has everything of
the portal in one place. An app may be **delegated to a team** (below): the managers of that team
have the page too, for that app only, and the header shows it to them.

- **Waiting.** Each access request, with its approval and decline. Who sees a new organization's
  threads is a choice there, set to its host's default (below), not a box left unticked. The
  standalone portal's lobbies asking for a channel are listed too, and are decided in the admin
  team's inbox, where the welcome message is written.
- **An app** (a host). How it signs its people in (its identity provider, or its public keys' IDs),
  its scopes, its organizations and its requests. Its settings: the `product` its channels are
  named after; the **default audience** of its new organizations (`shared` or `individual`,
  `integration_hosts.default_audience`), which an approval starts from and the host's own
  [auto-approval](#every-organization-of-a-host) uses; approving every organization; and
  **suspending** it (`integration_hosts.suspended`): no call of it is admitted, as with no
  scopes, and none is recorded as a request, while its scopes, channels and members stay. And
  **Managed by**, the team it is delegated to (`integration_hosts.team`, portal migration 0014),
  which only the admin team sets.
- **A delegated app.** The managers of its team change its settings (all but whom it is delegated
  to), its organizations' settings and members, and approve and decline its access requests, a new
  organization's channel filed under that team only; they see its history, and nothing of another
  app or of the standalone portal's lobbies (src/portaladmin.js `portalScope`). Its new
  organizations' channels are filed under the team, by an approval or the host's own
  auto-approval, instead of the team of its product. The access requests stay threads of the
  admin team's inbox too. A team merged takes its apps with it; a team deleted gives them back to
  the admin team.
- **An organization** (a channel), in the sidebar under its app, which opens and folds as the
  Topics page's groups do, named for the customer the inbox files it under, its channel's name
  after it. Its facts: the **customer** and the **team** it is
  filed under, linked to their pages in Customers and Teams (whose channel tables link an app's
  channel back here, and a lobby's channel to the lobbies), and the identity provider's
  organization it signs in as. Who sees its threads,
  the name its people are told, its auto-approval, its members (**revoke** and restore them), and
  suspending or resuming the channel. A channel that was never enabled is finished by approving
  its request, which files it first; the page does not enable it.
- **Activity**, and each app's and organization's history: the record of every change of them,
  `integration_log`. The database's triggers write it, in each change's own transaction, so it
  holds what an operator's SQL changed too (by nobody's name) and what the portal's auto-approval
  did. It is kept 400 days. It holds no key material and no tokens.

Registering a host, its keys, its identity provider and its Access service token stays an
operator's SQL ([Operator setup](#operator-setup)).

## Individual channels

A channel is **shared** by default: every member sees every thread. A product whose every end user
is their own customer (people of one organization who don't work together on what they ask, a
consumer product, an organization's people using a tool each for themselves) makes it
**individual**: each member sees only the threads they started, wrote in, or were added to by
support, and hears of no other member's. Support sees every thread of the channel in the inbox,
as in any channel.

What it changes, for a member of an individual channel:

- `GET /threads`, `GET /threads/{root}`, `PUT /threads/{root}/read`, `POST /threads/{root}/replies`:
  only their threads; another's is `404 not_found`, as a foreign object is.
- `unread`, `unreadThreads` and `GET /changes` count and list only their threads, and the feed's
  watermark moves only with them: a colleague's thread changes no cursor, page or count of theirs.
- `POST /threads` starts a thread that is theirs; nobody else of the channel sees it.
- `GET /threads` says `audience: "individual"` (otherwise `"shared"`), for the host to show.
- Only a member starts a thread: support answers in theirs, and a thread support would start
  there (from the inbox, or the app) is refused with `409`, since no member would see it.
- Support may add a member of the same channel to a thread (`addToThread` of the portal's
  platform binding); they then see it, and their feed says `added` (theirs only).

Support's side: the thread agent of an individual channel learns about each end user into a
knowledge base of their own, not the organization's, and reads only that person's threads
(docs/ARCHITECTURE.md, "An end user's knowledge base").

The standalone portal's channels can be individual too: each person sees their threads only (the
list, a thread, its status and who writes there, its files, reactions, replies, and whom they can
mention). Its lobby (who is in it, invitations, its logo) stays the company's.

The admin team sets it in the inbox, on the channel's thread (*Integration channels*, *Set
audience*), on an [access request](#access-requests) that makes a new organization's channel
(*Individual customers*), or with `PUT /api/admin/portal/integration/audience` (README). A new
channel is individual from before its first message. Switching an existing channel moves no
thread and rewrites nothing: each thread stays its writers', so after switching to individual a
member keeps the threads they started or wrote in, and loses the others'; switching back shows
every thread to every member again. The host's next list says the new `audience`; a host showing
the audience refreshes it from there.

An operator can set the same with SQL (bound parameters; no row is shared):

```sql
INSERT INTO channel_audiences(channel, audience, set_by, set_at)
  VALUES (:channel, 'individual', :admin_email, unixepoch())
  ON CONFLICT (channel) DO UPDATE SET audience = excluded.audience, set_by = excluded.set_by,
    set_at = excluded.set_at;
INSERT OR IGNORE INTO thread_members(root, user, added_by, at)  -- add a member to a thread
  VALUES (:root, :actor, :admin_email, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
```

### One person, several profiles

An IMS user often has several profiles (an Enterprise ID of their employer, a personal Adobe ID),
each with its own user ID and so its own subject and member. When the provider (or a host's signed
assertion, `email` with `email_verified: true`) verifies the same address for two of them, they are
one person:

- The portal keeps the address on each member's account as a **merge key** (`users.verified_email`,
  portal migration 0009), written on an admitted call that presents it verified, and kept until
  another is. It is never the account's mail address: nothing signs in with it, it enrolls and
  admits nobody (enrollment, and the alias binding of a domain-caught member, are as before), and
  an unverified address is never kept.
- In an individual channel, a member reads the threads of every active member of the same channel
  with the same merge key: their threads from either profile. Never across channels or hosts, and
  only while both profiles verified the address in the last 30 days (`users.verified_at`): an
  address given to someone new after its owner left stops joining them to the former owner's
  profile. Revoke a member who leaves (`integration_members.active = 0`) to end it at once.
- The inbox hears it with each message (`author.verifiedEmail`, only for an account without a mail
  address, and `author.verifiedAt`, when it was last verified) and keeps it apart from the account's mail address (`identities.merge_email`): the
  accounts of one address are one person in the customers' overviews and the topic map, and the
  admin team is not asked whether they are ("one person?"). It never links them to a person of the
  inbox nor makes them staff, whatever its domain: an embedded account is the customer's side.

A channel's audience is not its organization's type: a channel filed under an internal
organization, whose end users are each their own customer, is individual, and its organization
stays internal in the inbox.

## HTTPS/JSON contract

All paths below are relative to `/integrations/portal/v1`. Write bodies accept only the fields
listed. Strings are text, not HTML. Render public message bodies as text or sanitized markdown.

| Request | Scope | Response |
| --- | --- | --- |
| `POST /threads` `{title,body,topic?}` | `threads:create` | `201 {threadId,channelId,channelName,requestId}`, `Location` for the thread. An enrollment with no channel gets one. |
| `GET /threads` | `threads:read` | `{items:[{id,title,lastActivity,resolved,unread}],next,unreadThreads,changeCursor,audience,audienceName?}`. Before the first thread: empty list, zero unread and a usable cursor. `audience`: `shared` or `individual` ([Individual channels](#individual-channels)). `audienceName`: [whom "shared" means](#the-customers-name). |
| `GET /threads/{root}` | `threads:read` | `{id,title,resolved,messages:[{id,at,kind,name,body,rev,deleted}],next}`. No implicit read acknowledgement. |
| `POST /threads/{root}/replies` `{body}` | `threads:reply` | `201 {id,threadId}`. Only a root of the caller's channel is a valid target, and in an individual channel one of the caller's threads. |
| `PUT /threads/{root}/read` `{through}` | `threads:read` | `{unreadThreads}`. Acknowledge up to that displayed message ID, never a later reply. |
| `GET /changes?after={cursor}` | `changes:read` | `{events:[{id,type:"thread.updated",threadId,reason}],next,hasMore,unreadThreads}`. Reasons: `created`, `reply`, `edited`, `deleted`, `resolution`, `read`, `added`. Read and added changes are viewer-only; refetch the thread on a reason you don't know. |

- Title: one nonblank line, at most 120 characters; body: nonblank, at most 2,000 (UTF-16 code
  units). A host can register public topic keys (`integration_hosts.topics`, a JSON array); no
  topics by default. The portal root is title, optional topic and body separated by blank lines;
  a body that is the title again (`body.trim() === title.trim()`, a one-line request) is left out.
- Both POSTs require `Idempotency-Key` (1–128 ASCII letters, digits, `.`, `_`, `:`, `-`). Keep one
  key per user intent; a timeout doesn't mean the message wasn't committed. The same member,
  operation and input return `200` with the original IDs. Reusing the key with different input
  (including a different reply target) returns `409 key_conflict`. Receipts aren't pruned with
  the feed; retry only while the member is still authorized.
- List/detail take `limit` (default 25, max 100) and `cursor` (`next:null` when done). Threads
  sort by last non-deleted message time, then ID descending; messages by insertion order. A
  collection cursor belongs to this viewer and collection, including the root for detail. If
  the snapshot changes while paging, restart on `410` rather than mixing two snapshots.
- `unread` counts non-deleted messages by others after this viewer's marker. Staff and app replies
  show as **Adobe Support**; no upstream identities, emails, agent progress, files or reactions
  are returned. The staff checkmark on the root supplies `resolved`; a deleted message has an
  empty body. The feed contains no message bodies and has no effect on inbox delivery.

### The customer's name

`GET /threads` names the customer a **shared** channel is shared with, so the host can say who
reads it ("Everyone at Paper Mill who uses Support, and Adobe Support"): `audienceName`, plain
text, one line, up to 120 characters (200 for a provider's name). It is optional and additive:

- **Present** only when the channel is `shared` and a name is known.
- **Absent** for an `individual` channel, and when no name is known. Say it in general words then
  ("Your team and Adobe Support").
- **Where it comes from:** the name the admin team set on the channel, else the identity
  provider's name of the channel's own organization (`/ims/organizations/v6`, cached a day). That
  one is recorded when a request of the organization is approved, or, for a channel made by
  hand, on a member's call whose token has the `read_organizations` scope. Never the channel's
  `<product>-<customer>` name, never an organization ID.
- **Who sets it:** the admin team, on the channel's thread in the inbox (*Integration channels*,
  *Set customer name*), or with `PUT /api/admin/portal/integration/audience-name` (README). An
  empty name takes it back to the provider's. An operator can set it with SQL:

  ```sql
  UPDATE integration_customers SET audience_name = :name, audience_name_by = :admin_email,
    audience_name_at = unixepoch() WHERE channel = :channel;
  ```

It is each channel's: another host's channel of the same organization says its own.

Adobe's inbox shows the same name as the channel's group, before the channel's name (`Paper Mill ›
#aem-paper-mill-2`): in the thread's header, the channel lists and the agents' channel search,
for a shared or an individual channel. Without a name the group is the channel's own name, and a
group that only repeats the channel's name (letters and digits alike) is not shown. Setting the
name, or recording the provider's, tells the inbox at once.

### Keeping the host's UI current

1. Load the list, badge and `changeCursor` together. Poll `/changes` every 10 seconds while the
   host is visible (even with its support panel closed), and immediately on focus or reconnect.
2. Apply the unread count and refetch changed visible threads/list. Deduplicate by event `id`.
   Save `next` **after** applying successfully; drain immediately while `hasMore` (100 per page).
   Empty batches have `events:[]`. A failed poll leaves the last good view and cursor in place.
3. Keep state per account and subject. On logout/tenant or profile switch, abort requests, ignore
   late responses and discard that view's drafts, cursors and badge. Never reuse cached pages
   for the next viewer. On `410 cursor_expired` (including after seven days offline), discard
   the snapshot and start from the list again. No webhooks or push permissions are needed.

Errors have shape `{"error":{"code":"…"}}`: `400 invalid_input` / `invalid_cursor`, `401
invalid_assertion` (also a user token refused), `403 not_enrolled` (including scope denial and
a user without an organization; for a user-token host it may say an
[access request](#access-requests)'s `request` and `reason`), `404 not_found` (including a
foreign object), `409 key_conflict`, `410 cursor_expired`, `429 rate_limited`, `503 unavailable`.
The pilot allows 60 admitted operations/minute per viewer, 600 per channel and 6,000 per host.
Honor `Retry-After` on 429; back off with jitter on transient failures. Use a **fresh assertion**
(or the same user token) and the **original operation key** when retrying a write. Never log credentials or message text.
