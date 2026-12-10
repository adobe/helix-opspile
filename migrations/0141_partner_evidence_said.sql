-- What a person told a knowledge base's agent in their conversation on its page (src/kbchat.js),
-- as an item of a partner request's evidence (src/agent/partnerrequest.js): their words as they
-- wrote them (`said`, up to 1000 characters), when (`said_at`, their message's time) and on which
-- knowledge base's page (`said_in`, its repo). Whose words they are is `added_by`: the agent files
-- the item for the conversation's person only. `message` is then the message's id in the
-- conversation (`kb_chat_messages.id`), and `thread` and `link` are null: the conversation is the
-- person's own, and nobody else opens it.
ALTER TABLE org_partner_evidence ADD COLUMN said TEXT;
ALTER TABLE org_partner_evidence ADD COLUMN said_at TEXT;
ALTER TABLE org_partner_evidence ADD COLUMN said_in TEXT;
