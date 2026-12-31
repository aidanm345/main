CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE apps (
  network TEXT PRIMARY KEY, client_id TEXT NOT NULL, secret_enc TEXT NOT NULL, extra TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE oauth_states (state TEXT PRIMARY KEY, network TEXT NOT NULL, data_enc TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE accounts (
  id TEXT PRIMARY KEY, network TEXT NOT NULL, remote_id TEXT NOT NULL, handle TEXT NOT NULL, name TEXT, avatar TEXT,
  creds_enc TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ok', error TEXT, refresh_lock INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (network, remote_id)
);
CREATE TABLE media (
  id TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL, chunks INTEGER NOT NULL, alt TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE posts (
  id TEXT PRIMARY KEY, text TEXT NOT NULL, media TEXT NOT NULL DEFAULT '[]', options TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL, scheduled_at INTEGER, source TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX posts_when ON posts (scheduled_at);
CREATE TABLE targets (
  id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  text TEXT, status TEXT NOT NULL, state TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0, committed INTEGER NOT NULL DEFAULT 0,
  remote_id TEXT, url TEXT, error TEXT, published_at INTEGER, UNIQUE (post_id, account_id)
);
CREATE INDEX targets_due ON targets (status, next_at);
CREATE TABLE account_stats (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, day TEXT NOT NULL,
  followers INTEGER, posts INTEGER, PRIMARY KEY (account_id, day)
);
CREATE TABLE remote_posts (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, remote_id TEXT NOT NULL,
  text TEXT, url TEXT, published_at INTEGER NOT NULL,
  views INTEGER, reach INTEGER, likes INTEGER, comments INTEGER, shares INTEGER, saves INTEGER,
  updated_at INTEGER NOT NULL, PRIMARY KEY (account_id, remote_id)
);
CREATE INDEX remote_posts_when ON remote_posts (published_at);
