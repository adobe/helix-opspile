-- A visible account pin belongs to the same team or customer as the selected New Relic key.
-- Only the key is secret: newrelic-ro must read the numeric ID before it makes a request.
ALTER TABLE agent_secrets ADD COLUMN newrelic_account_id INTEGER
  CHECK (newrelic_account_id IS NULL OR (name = 'NEW_RELIC_API_KEY'
    AND typeof(newrelic_account_id) = 'integer' AND newrelic_account_id BETWEEN 1 AND 2147483647));
