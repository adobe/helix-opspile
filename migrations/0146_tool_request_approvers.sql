-- Who decides a tool request (src/toolrequests.js, src/agent/toolrequest.js): NULL for anyone
-- who may work the thread, as before; a team's slug when the agent asked for another team's MCP
-- server, which carries that team's sealed headers, for its managers and the admin team; 'admin'
-- for a global server only the admin team switches (`admins`, src/agent/globals.js). Set when it
-- is asked, from the server's owner and the thread's team then. It routes the request: a thread
-- of the inbox of those who decide (src/requestthreads.js, kind `tool`); `decideTool`
-- (src/agent/stub.js) asks again who decides when one is clicked, from the server and the
-- thread as they are then, and takes the stricter of the two.
ALTER TABLE tool_requests ADD COLUMN approvers TEXT;
CREATE INDEX tool_requests_approvers ON tool_requests (approvers, created_at)
  WHERE approvers IS NOT NULL;
