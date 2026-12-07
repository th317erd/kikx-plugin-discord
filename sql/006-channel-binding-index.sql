-- Indexes for listing bindings by owner rather than by channel.
--
-- The table is keyed by channel_id, which answers "where does this channel land". The
-- question this plugin now asks from a tool is the other direction: "which channels does
-- this bot own?" and "which channels feed this session?". Without these, both are a
-- sequential scan of every binding on each call - cheap today, a surprise later.
CREATE INDEX IF NOT EXISTS discord_channel_session_bot_key_idx
  ON discord_channel_session (bot_key);

CREATE INDEX IF NOT EXISTS discord_channel_session_session_id_idx
  ON discord_channel_session (session_id);
