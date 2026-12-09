const nodemailer = require('nodemailer');
const axios = require('axios');
const db = require('../db/database');

// ---------- Settings ----------
// MAIL_TRANSPORT:
//   auto (default): SMTP first, then Resend keys, then Brevo keys
//   smtp:           SMTP only
//   api:            Resend then Brevo only (no SMTP)
const transportMode = () => (process.env.MAIL_TRANSPORT || 'auto').toLowerCase();
const isDryRun = () => process.env.DRY_RUN === 'true';
const dailyLimit = () => Number(process.env.DAILY_EMAIL_LIMIT || 25);
const defaultSender = () => (process.env.MAIL_FROM || process.env.SMTP_USER || '').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randomDelayMs = () => {
    const min = Number(process.env.MIN_DELAY_SEC || 30);
    const max = Number(process.env.MAX_DELAY_SEC || 90);
    return (min + Math.random() * (max - min)) * 1000;
};

// Removes every configured secret from text before it reaches logs, the DB, or the UI.
function redact(msg) {
    let out = String(msg || '');
    for (const k of Object.keys(process.env)) {
        if (/KEY|PASS|SECRET/i.test(k) && process.env[k] && process.env[k].length > 4) {
            out = out.split(process.env[k]).join('***');
        }
    }
    return out;
}

// ---------- Sender addresses ----------
// Accepts "Display Name <email@domain.com>" or a bare "email@domain.com".
// Returns { name, email } with name optional.
function parseSender(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/^(.*?)\s*<\s*([^>]+?)\s*>$/);
    if (m) {
        const name = m[1].replace(/^"|"$/g, '').trim();
        return { name: name || null, email: m[2].trim() };
    }
    return { name: null, email: s };
}

// Resend takes a single string: "Name <email>" or "email".
function formatResendFrom({ name, email }) {
    return name ? `${name} <${email}>` : email;
}

// Brevo takes an object: { name, email } or { email }.
function formatBrevoFrom({ name, email }) {
    return name ? { name, email } : { email };
}

// Per-key sender: RESEND_MAIL_FROM_N / BREVO_MAIL_FROM_N first, then MAIL_FROM.
function senderFor(provider, index) {
    const perKey = process.env[`${provider.toUpperCase()}_MAIL_FROM_${index}`];
    const raw = (perKey && perKey.trim()) || defaultSender();
    return parseSender(raw);
}

// ---------- Key pools ----------
// Collects PREFIX_N (numbered) plus an optional single PREFIX_API_KEY fallback.
// Each entry keeps its index so the matching sender can be looked up.
// Duplicate values are dropped so the same key is never tried twice.
function buildPool(displayName, numberedPrefix, fallbackVar, senderProvider) {
    const re = new RegExp(`^${numberedPrefix}_(\\d+)$`);
    const numbered = Object.keys(process.env)
        .map((k) => {
            const m = k.match(re);
            return m ? { n: Number(m[1]), value: (process.env[k] || '').trim() } : null;
        })
        .filter((e) => e && e.value)
        .sort((a, b) => a.n - b.n)
        .map((e) => ({ label: `${displayName} #${e.n}`, value: e.value, index: e.n }));

    const single = (process.env[fallbackVar] || '').trim();
    if (single) numbered.push({ label: `${displayName} #fallback`, value: single, index: 'fallback' });

    const seen = new Set();
    return numbered
        .filter((e) => (seen.has(e.value) ? false : seen.add(e.value)))
        .map((e) => ({ ...e, from: senderFor(senderProvider, e.index) }));
}

const resendPool = () => buildPool('Resend', 'RESEND_API_KEY', 'RESEND_API_KEY', 'resend');
const brevoPool = () => buildPool('Brevo', 'BREVO_API_KEY', 'BREVO_API_KEY', 'brevo');

// Per-key cooldown state keyed by label (never the secret), and a round-robin cursor per provider.
const cooldownUntil = new Map();
const cursor = new Map();
const inCooldown = (label) => (cooldownUntil.get(label) || 0) > Date.now();

// Decides how to handle a failed API call.
//   rotate: try the next key and cool this one down
//   fatal:  the message is bad (for example an invalid recipient or unverified sender); no key will help
function classifyApiError(err) {
    const status = err.response?.status;
    if (status === 401) return { action: 'rotate', reason: 'invalid or revoked key (401)', cooldownMs: 24 * 3600_000 };
    if (status === 403) return { action: 'rotate', reason: 'quota or forbidden (403)', cooldownMs: 3600_000 };
    if (status === 429) return { action: 'rotate', reason: 'rate limited (429)', cooldownMs: 3600_000 };
    if (status >= 500) return { action: 'rotate', reason: `server error (${status})`, cooldownMs: 60_000 };
    if (!status) return { action: 'rotate', reason: err.code || 'network error', cooldownMs: 60_000 };
    return { action: 'fatal', reason: `rejected (${status})`, cooldownMs: 0 };
}

// ---------- SMTP ----------
let smtp = null;
const smtpConfigured = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

function getSmtp() {
    if (!smtp) {
        const port = Number(process.env.SMTP_PORT || 587);
        smtp = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port,
            secure: port === 465,       // 465 = implicit TLS
            requireTLS: port !== 465,   // 587 = STARTTLS
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
            connectionTimeout: 10000,
            greetingTimeout: 10000,
            socketTimeout: 15000,
        });
    }
    return smtp;
}

// SMTP failures that justify trying the HTTPS providers.
function isSmtpTransportFailure(err) {
    if (['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNRESET', 'ENOTFOUND', 'EDNS'].includes(err.code)) return true;
    const m = err.message || '';
    return /timed? ?out|connection/i.test(m) && !/auth|invalid|rejected/i.test(m);
}

// ---------- HTTPS providers ----------
// Each sender takes (key, from, msg) and throws an axios-style error on failure.
async function sendViaResend(key, from, { to, subject, text }) {
    await axios.post(
        'https://api.resend.com/emails',
        { from: formatResendFrom(from), to: [to], subject, text },
        { headers: { Authorization: `Bearer ${key}` }, timeout: 15000 }
    );
}

async function sendViaBrevo(key, from, { to, subject, text }) {
    await axios.post(
        'https://api.brevo.com/v3/smtp/email',
        { sender: formatBrevoFrom(from), to: [{ email: to }], subject, textContent: text },
        { headers: { 'api-key': key, 'Content-Type': 'application/json' }, timeout: 15000 }
    );
}

const PROVIDERS = [
    { id: 'resend', name: 'Resend', pool: resendPool, send: sendViaResend },
    { id: 'brevo', name: 'Brevo', pool: brevoPool, send: sendViaBrevo },
];

// Tries every key of one provider, round-robin, skipping cooled-down keys.
// Resolves with the label that succeeded, or throws a summary error.
async function sendViaProvider(p, msg) {
    const entries = p.pool();
    if (!entries.length) throw Object.assign(new Error(`${p.name}: no keys set`), { skip: true });

    const n = entries.length;
    const start = cursor.get(p.id) || 0;
    let lastReason = 'all keys cooling down';

    for (let i = 0; i < n; i++) {
        const idx = (start + i) % n;
        const entry = entries[idx];
        if (inCooldown(entry.label)) continue;

        try {
            await p.send(entry.value, entry.from, msg);
            cursor.set(p.id, (idx + 1) % n);
            return entry.label;
        } catch (err) {
            const { action, reason, cooldownMs } = classifyApiError(err);
            if (cooldownMs) cooldownUntil.set(entry.label, Date.now() + cooldownMs);
            lastReason = `${entry.label}: ${reason}`;
            if (action === 'fatal') {
                // Bad message, not a bad key. Stop here so the other keys aren't spent on it.
                const detail = err.response?.data?.message || err.response?.data?.name || '';
                throw Object.assign(new Error(redact(`${entry.label}: ${reason} ${detail}`)), { fatal: true });
            }
            console.warn(`[mail] ${entry.label} ${reason}. Rotating to next key.`);
        }
    }
    throw new Error(redact(lastReason));
}

// Sends one email across the configured chain. Returns the label of the key or transport that worked.
async function sendEmail(msg) {
    const mode = transportMode();

    if (mode !== 'api' && smtpConfigured()) {
        try {
            await getSmtp().sendMail({ from: defaultSender(), to: msg.to, subject: msg.subject, text: msg.text });
            return 'SMTP';
        } catch (err) {
            if (mode === 'smtp' || !isSmtpTransportFailure(err)) throw err;
            console.warn(`[mail] SMTP ${err.code || 'network error'}. Falling back to HTTPS providers.`);
        }
    } else if (mode === 'smtp') {
        throw new Error('MAIL_TRANSPORT=smtp but SMTP_HOST, SMTP_USER or SMTP_PASS is missing');
    }

    // Resend first (primary), then Brevo (fallback). Each walks its own key pool.
    const errors = [];
    for (const p of PROVIDERS) {
        try {
            return await sendViaProvider(p, msg);
        } catch (err) {
            if (err.fatal) throw err;   // bad recipient or sender: don't fall back
            if (err.skip) continue;     // provider not configured
            errors.push(err.message);
        }
    }

    throw new Error(
        errors.length
            ? `All mail providers failed. ${errors.join(' | ')}`
            : 'No mail transport configured. Set SMTP_* or RESEND_API_KEY_n / BREVO_API_KEY_n in .env'
    );
}

// Status summary for /api/config. Shows senders without exposing keys.
function mailStatus() {
    const describe = (pool) =>
        pool.map((e) => ({ key: e.label, from: e.from.email }));
    return {
        smtp: smtpConfigured(),
        mode: transportMode(),
        resend: describe(resendPool()),
        brevo: describe(brevoPool()),
    };
}

// ---------- Queue ----------
let chain = Promise.resolve(); // one send at a time
let pending = 0;
let lastSentAt = 0;
const pendingLeads = new Set(); // lead ids already waiting, so repeat clicks don't stack

function sentToday() {
    return db
        .prepare(`SELECT COUNT(*) AS c FROM outreach_logs WHERE channel='email' AND status='sent' AND date(created_at)=date('now')`)
        .get().c;
}

function logOutreach(leadId, status, detail) {
    db.prepare(`INSERT INTO outreach_logs (lead_id, channel, status, detail) VALUES (?, 'email', ?, ?)`).run(
        leadId,
        status,
        redact(detail)
    );
}

async function runJob(leadId, log) {
    const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(leadId);
    if (!lead) return;

    // Never send twice to the same lead.
    if (lead.status === 'sent') return log(`Skipped ${lead.name}: already sent`);

    const to = JSON.parse(lead.emails || '[]')[0];
    if (!to) {
        db.prepare(`UPDATE leads SET status='failed' WHERE id=?`).run(leadId);
        logOutreach(leadId, 'failed', 'No email address on this lead');
        return log(`Skipped ${lead.name}: no email address`);
    }

    if (sentToday() >= dailyLimit()) {
        // Return the lead to the queue as a draft so it can be retried tomorrow.
        db.prepare(`UPDATE leads SET status='drafted' WHERE id=?`).run(leadId);
        return log(`Daily limit of ${dailyLimit()} emails reached. ${lead.name} stays in the queue.`);
    }

    if (isDryRun()) {
        db.prepare(`UPDATE leads SET status='drafted' WHERE id=?`).run(leadId);
        logOutreach(leadId, 'dry_run', `Would send to ${to}`);
        return log(`[DRY RUN] Simulated email to ${to} (${lead.name})`);
    }

    if (lastSentAt) {
        const wait = randomDelayMs();
        log(`Waiting ${Math.round(wait / 1000)}s before next send to protect deliverability…`);
        await sleep(wait);
    }

    try {
        const via = await sendEmail({ to, subject: lead.email_subject, text: lead.email_body });
        lastSentAt = Date.now();
        db.prepare(`UPDATE leads SET status='sent' WHERE id=?`).run(leadId);
        logOutreach(leadId, 'sent', `Sent to ${to} via ${via}`);
        log(`Sent email to ${to} (${lead.name}) via ${via}`);
    } catch (e) {
        const msg = redact(e.message);
        db.prepare(`UPDATE leads SET status='failed' WHERE id=?`).run(leadId);
        logOutreach(leadId, 'failed', msg);
        log(`Email to ${to} failed: ${msg}`);
    }
}

// Queues a send. Repeat requests for a lead already waiting are ignored.
function enqueueEmail(leadId, log = () => { }) {
    if (pendingLeads.has(leadId)) {
        log(`Lead ${leadId} is already in the send queue.`);
        return pending;
    }
    pendingLeads.add(leadId);
    pending++;
    chain = chain
        .then(() => runJob(leadId, log))
        .catch((e) => log(`Mailer error: ${redact(e.message)}`))
        .finally(() => {
            pendingLeads.delete(leadId);
            pending--;
        });
    return pending;
}

module.exports = { enqueueEmail, sentToday, isDryRun, mailStatus };