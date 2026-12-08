const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const dataDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, 'primereach.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS campaigns (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    product_url   TEXT,
    description   TEXT,
    region        TEXT,
    goal          TEXT,
    icp_json      TEXT,
    queries_json  TEXT,
    created_at    TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS leads (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id      INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    place_id         TEXT NOT NULL,
    name             TEXT,
    address          TEXT,
    website          TEXT,
    phone            TEXT,
    whatsapp_phone   TEXT,
    rating           REAL,
    review_count     INTEGER,
    emails           TEXT,
    summary          TEXT,
    email_subject    TEXT,
    email_body       TEXT,
    whatsapp_message TEXT,
    status           TEXT DEFAULT 'new',
    created_at       TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (campaign_id, place_id)
  );

  CREATE TABLE IF NOT EXISTS outreach_logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id    INTEGER REFERENCES leads(id) ON DELETE CASCADE,
    channel    TEXT,
    status     TEXT,
    detail     TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_leads_campaign_status ON leads(campaign_id, status);
  CREATE INDEX IF NOT EXISTS idx_logs_created ON outreach_logs(created_at);
`);

module.exports = db;