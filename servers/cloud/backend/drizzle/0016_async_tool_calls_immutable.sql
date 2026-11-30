-- async_tool_calls hangs off a message (message_id), so like every such table
-- it's written once. What it holds about the call (whose, which tool, the
-- work's id, the turn's choices) never changes; only where the call is does:
-- its status, how many times the model was asked, and when an instance
-- claimed it. Those are the columns the trigger tolerates.
CREATE TRIGGER "async_tool_calls_immutable" BEFORE UPDATE ON "async_tool_calls"
	FOR EACH ROW EXECUTE FUNCTION "refuse_update"('status', 'attempts', 'resume_claimed_at');
