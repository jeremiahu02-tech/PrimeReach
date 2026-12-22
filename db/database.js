const { Pool } = require('pg');

const url = (process.env.DATABASE_URL || '').trim();
if (!url) {
  throw new Error('DATABASE_URL is not set. Add your PostgreSQL connection string to .env (see .env.example).');
}

// Local Postgres usually has no TLS. Hosted Postgres (Render, Supabase, Neon) needs it.
const isLocal = /localhost|127\.0\.0\.1/.test(url);

const pool = new Pool({
  connectionString: url,
  ssl: isLocal ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => console.error('[db] idle client error:', err.message));

// Every row.
async function all(text, params = []) {
  const r = await pool.query(text, params);
  return r.rows;
}

// First row, or undefined.
async function get(text, params = []) {
  const r = await pool.query(text, params);
  return r.rows[0];
}

// Raw result. Use rowCount for updates and deletes.
function run(text, params = []) {
  return pool.query(text, params);
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS campaigns (
    id            SERIAL PRIMARY KEY,
    name          TEXT NOT NULL,
    product_url   TEXT,
    description   TEXT,
    region        TEXT,
    goal          TEXT,
    icp_json      TEXT,
    queries_json  TEXT,
    pitch_rules   TEXT,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  )`,
  // Upgrades campaigns tables created before pitch rules existed. Existing rows are kept.
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS pitch_rules TEXT`,
  // Autopilot and follow-up settings. Existing rows get the defaults and are otherwise untouched.
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS autopilot_enabled BOOLEAN DEFAULT false`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS followup_enabled BOOLEAN DEFAULT false`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS daily_email_cap INTEGER DEFAULT 15`,
  // Tone preset for drafts. Existing campaigns get the default.
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS tone TEXT DEFAULT 'direct_founder'`,
  `CREATE TABLE IF NOT EXISTS leads (
    id               SERIAL PRIMARY KEY,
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
    created_at       TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (campaign_id, place_id)
  )`,
  // Hook text shown on lead cards. Null means the UI falls back to a summary excerpt.
  `ALTER TABLE leads ADD COLUMN IF NOT EXISTS icebreaker TEXT`,
  `CREATE TABLE IF NOT EXISTS outreach_logs (
    id          SERIAL PRIMARY KEY,
    lead_id     INTEGER REFERENCES leads(id) ON DELETE CASCADE,
    channel     TEXT,
    status      TEXT,
    detail      TEXT,
    created_at  TIMESTAMPTZ DEFAULT NOW()
  )`,
  // Follow-up state lives on the outreach_logs row of the original email.
  `ALTER TABLE outreach_logs ADD COLUMN IF NOT EXISTS followup_step INTEGER DEFAULT 0`,
  `ALTER TABLE outreach_logs ADD COLUMN IF NOT EXISTS next_followup_at TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS idx_leads_campaign_status ON leads(campaign_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_logs_created ON outreach_logs(created_at)`,
  // Added for the Approval Queue, which looks up each lead's channel history.
  `CREATE INDEX IF NOT EXISTS idx_logs_lead_channel ON outreach_logs(lead_id, channel)`,
  `CREATE INDEX IF NOT EXISTS idx_logs_followup_due ON outreach_logs(next_followup_at)
     WHERE channel = 'email' AND status = 'sent'`,
];

// Creates tables, adds missing columns, and creates indexes. Safe to run on every start.
async function init() {
  for (const stmt of SCHEMA) await pool.query(stmt);
  console.log('[db] PostgreSQL schema ready');
}

module.exports = { pool, all, get, run, init };