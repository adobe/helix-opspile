-- Slack channel topics were stored as Slack writes them, in mrkdwn: `&amp;`, `&lt;`, `&gt;` and
-- `<url|label>` tokens, which the pages then showed escaped ("Adobe &amp;lt;-&amp;gt; …"). The
-- lookup now keeps the text Slack shows (slackPlain, src/slackmd.js). The rows written before it
-- are decoded here, and put at the head of the channel sweep (src/channelsweep.js) and of the
-- next message's lookup, which write their tokens as text too.
UPDATE channels SET fetched_at = '1970-01-01T00:00:00.000Z', checked_at = NULL
  WHERE source = 'slack' AND (topic LIKE '%&%' OR topic LIKE '%<%');

UPDATE channels
  SET topic = REPLACE(REPLACE(REPLACE(topic, '&lt;', '<'), '&gt;', '>'), '&amp;', '&')
  WHERE source = 'slack' AND topic LIKE '%&%';
