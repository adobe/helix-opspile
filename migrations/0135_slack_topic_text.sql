-- Slack channel topics were stored as Slack writes them, in mrkdwn: `&amp;`, `&lt;`, `&gt;` and
-- `<url|label>` tokens, which the pages then showed escaped ("Adobe &amp;lt;-&amp;gt; …"). The
-- lookup now keeps the text Slack shows (slackPlain, src/slackmd.js). The rows written before it
-- are decoded here; their tokens become text at their next lookup, a message's or the weekly
-- channel sweep's (src/channelsweep.js). `fetched_at` stays: updateChannelName orders renames by it.
UPDATE channels
  SET topic = REPLACE(REPLACE(REPLACE(topic, '&lt;', '<'), '&gt;', '>'), '&amp;', '&')
  WHERE source = 'slack' AND topic LIKE '%&%';
