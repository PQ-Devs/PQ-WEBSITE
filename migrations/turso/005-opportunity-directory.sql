-- Version 6: public external opportunity-discovery directory.
-- Separate from opportunity_sources; these URLs are never fetched by discovery.
CREATE TABLE IF NOT EXISTS opportunity_directory_links (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO opportunity_directory_links(id,name,description,url,enabled,created_at,updated_at) VALUES
  (1,'iYouth SA opportunity feeds','Browse its bursary, internship and learnership feeds.','https://iyouth.co.za/rss-feeds',1,datetime('now'),datetime('now')),
  (2,'SA Bursaries','Its contact page invites funders to submit listings; automated reuse permission is not confirmed.','https://www.zabursaries.co.za/bursary-news/',1,datetime('now'),datetime('now')),
  (3,'All Bursaries · still open','Use as a lead, then verify details with the funder; do not copy its descriptions.','https://allbursaries.co.za/bursaries-still-open',1,datetime('now'),datetime('now'));
INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(6,datetime('now'));
