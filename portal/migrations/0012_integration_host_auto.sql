-- Auto-approval of every organization of a user-token host (docs/PORTAL-INTEGRATION.md,
-- "Auto-approval"). Opt-in per host, for a product whose sign-in is all the vetting it needs: a
-- verified caller of an organization with no channel on the host is an access request that the
-- inbox approves at once, as the admin team would, its channel auto-approving the organization's
-- next members. Who turned it on is who approved them (`approved_by`).
ALTER TABLE integration_hosts ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0;
ALTER TABLE integration_hosts ADD COLUMN auto_by TEXT;   -- who turned it on (or off), last
ALTER TABLE integration_hosts ADD COLUMN auto_at INTEGER;
CREATE TRIGGER integration_host_auto BEFORE UPDATE OF auto_approve ON integration_hosts
WHEN NEW.auto_approve = 1 AND (NEW.identity IS NULL OR NEW.auto_by IS NULL)
BEGIN SELECT RAISE(ABORT, 'only a host with an identity provider auto-approves, and someone turns it on'); END;

-- A channel the host's auto-approval reserved, not a person: for its hourly cap, and for the
-- admin team to see.
ALTER TABLE integration_customers ADD COLUMN auto_reserved INTEGER NOT NULL DEFAULT 0;
CREATE INDEX integration_customers_auto ON integration_customers(host, approved_at)
  WHERE auto_reserved = 1;
