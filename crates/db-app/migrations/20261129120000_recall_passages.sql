-- Local-only search passages for "Mirna remembers": each note's transcript cut
-- into speaker turns of up to about 40 seconds, plus its summaries and typed
-- note, with an optional embedding from the on-device model. Rebuilt from the
-- note whenever its source_signature changes, so it never needs syncing.
CREATE TABLE IF NOT EXISTS recall_passages (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('transcript', 'summary', 'note')),
  idx INTEGER NOT NULL,
  start_ms INTEGER,
  end_ms INTEGER,
  speaker TEXT NOT NULL DEFAULT '',
  human_id TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  words_json TEXT NOT NULL DEFAULT '[]',
  embedding BLOB,
  embedding_model TEXT NOT NULL DEFAULT ''
) STRICT;

CREATE INDEX IF NOT EXISTS idx_recall_passages_session
ON recall_passages (session_id, kind, idx);

CREATE TABLE IF NOT EXISTS recall_sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  source_signature TEXT NOT NULL,
  built_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
