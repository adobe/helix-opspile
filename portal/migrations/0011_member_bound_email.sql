-- The address a member a caught domain placed is bound to (docs/PORTAL-INTEGRATION.md,
-- "Auto-approval"): every later call of theirs must present it, verified. It was the actor's
-- `integration_actors.verified_email`, which is unique in a channel (an alias links one actor), so
-- a second profile of one person (docs/PORTAL-INTEGRATION.md, "One person, several profiles":
-- another IMS organization, or a personal Adobe ID, with the same verified company address) could
-- not be enrolled in the channel at all, neither by the auto-approval nor by an approval. Bound on
-- the member instead, an address may be several members' of a channel, each of them a subject the
-- provider verified it for; the actor's address stays the alias of a hand enrollment, unique.
ALTER TABLE integration_members ADD COLUMN bound_email TEXT
  CHECK (bound_email IS NULL OR bound_email = lower(trim(bound_email)));

-- The members caught so far: bound to the address their actor was.
UPDATE integration_members SET bound_email = (SELECT a.verified_email FROM integration_actors a
    WHERE a.channel = integration_members.channel AND a.actor = integration_members.actor)
  WHERE via LIKE 'domain:%' AND bound_email IS NULL;
