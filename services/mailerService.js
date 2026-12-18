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

// Removes secrets from text before it reaches logs, the database, or the UI.
function redact(msg) {
    let out = String(msg || '');
    for (const k of Object.keys(process.env)) {
        if (/KEY|PASS|SECRET|DATABASE_URL/i.test(k) && process.env[k] && process.env[k].length > 4) {
            out = out.split(process.env[k]).join('***');
        }
    }
    return out;
}

// ---------- Sender addresses ----------
// Accepts "Display Name <email@domain.com>" or a bare "email@domain.com".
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

// Per-key cooldowns keyed by label (never the secret), and a round-robin cursor per provider.
const cooldownUntil = new Map();
const cursor = new Map();
const inCooldown = (label) => (cooldownUntil.get(label) || 0) > Date.now();

// rotate: try the next key and cool this one down
// fatal:  the message is bad (invalid recipient or unverified sender); no key will help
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
                const detail = err.response?.data?.message || err.response?.data?.name || '';
                throw Object.assign(new Error(redact(`${entry.label}: ${reason} ${detail}`)), { fatal: true });
            }
            console.warn(`[mail] ${entry.label} ${reason}. Rotating to next key.`);
        }
    }
    throw new Error(redact(lastReason));
}

// Sends one email across the chain. Returns the label of the key or transport that worked.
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

// Status for /api/config. Shows senders but never keys.
function mailStatus() {
    const describe = (pool) => pool.map((e) => ({ key: e.label, from: e.from.email }));
    return {
        smtp: smtpConfigured(),
        mode: transportMode(),
        resend: describe(resendPool()),
        brevo: describe(brevoPool()),
    };
}

// ---------- Database helpers ----------
async function sentToday() {
    const r = await db.get(
        `SELECT COUNT(*)::int AS c FROM outreach_logs
     WHERE channel IN ('email', 'email_followup') AND status = 'sent' AND created_at::date = CURRENT_DATE`
    );
    return r ? r.c : 0;
}

async function alreadySent(leadId) {
    return !!(await db.get(
        `SELECT 1 AS x FROM outreach_logs WHERE lead_id = $1 AND channel = 'email' AND status = 'sent' LIMIT 1`,
        [leadId]
    ));
}

async function setStatus(leadId, status) {
    await db.run('UPDATE leads SET status = $1 WHERE id = $2', [status, leadId]);
}

async function logOutreach(leadId, status, detail) {
    await db.run(
        `INSERT INTO outreach_logs (lead_id, channel, status, detail) VALUES ($1, 'email', $2, $3)`,
        [leadId, status, redact(detail)]
    );
}

// ---------- Queue ----------
let chain = Promise.resolve(); // one send at a time
let pending = 0;
let lastSentAt = 0;
const pendingLeads = new Set(); // lead ids waiting to send, so repeat clicks don't stack

function parseEmails(lead) {
    try {
        return JSON.parse(lead.emails || '[]');
    } catch {
        return [];
    }
}

async function runJob(leadId, log) {
    const lead = await db.get('SELECT * FROM leads WHERE id = $1', [leadId]);
    if (!lead) return;

    if (await alreadySent(leadId)) return log(`Skipped ${lead.name}: already sent`);

    const to = parseEmails(lead)[0];
    if (!to) {
        await setStatus(leadId, 'failed');
        await logOutreach(leadId, 'failed', 'No email address on this lead');
        return log(`Skipped ${lead.name}: no email address`);
    }

    if ((await sentToday()) >= dailyLimit()) {
        // Leave it in the queue as a draft so it can go out tomorrow.
        await setStatus(leadId, 'drafted');
        return log(`Daily limit of ${dailyLimit()} emails reached. ${lead.name} stays in the queue.`);
    }

    if (isDryRun()) {
        await setStatus(leadId, 'drafted');
        await logOutreach(leadId, 'dry_run', `Would send to ${to}`);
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
        await setStatus(leadId, 'sent');
        await logOutreach(leadId, 'sent', `Sent to ${to} via ${via}`);
        log(`Sent email to ${to} (${lead.name}) via ${via}`);
        await scheduleFollowupFor(leadId).catch((e) => log(`Follow-up scheduling skipped: ${redact(e.message)}`));
    } catch (e) {
        const msg = redact(e.message);
        await setStatus(leadId, 'failed');
        await logOutreach(leadId, 'failed', msg);
        log(`Email to ${to} failed: ${msg}`);
    }
}

// Queues a send. Repeat requests for a lead already waiting are ignored.
function enqueueEmail(leadId, log = () => { }) {
    const id = Number(leadId);
    if (pendingLeads.has(id)) {
        log(`Lead ${id} is already in the send queue.`);
        return pending;
    }
    pendingLeads.add(id);
    pending++;
    chain = chain
        .then(() => runJob(id, log))
        .catch((e) => log(`Mailer error: ${redact(e.message)}`))
        .finally(() => {
            pendingLeads.delete(id);
            pending--;
        });
    return pending;
}

// True while a lead's email is waiting in the send queue.
function isQueued(leadId) {
    return pendingLeads.has(Number(leadId));
}

// ---------- Follow-ups ----------
// Follow-ups are scheduled only for campaigns with followup_enabled = true, and only for emails sent
// after that setting is on. Their state lives on the original email's outreach_logs row.
const pendingFollowups = new Set(); // outreach_logs ids with a follow-up waiting to send

// Sets the Day 3 follow-up on a freshly sent initial email, if the campaign has follow-ups on.
async function scheduleFollowupFor(leadId) {
    await db.run(
        `UPDATE outreach_logs ol
            SET followup_step = 0, next_followup_at = NOW() + INTERVAL '3 days'
           FROM leads l, campaigns c
          WHERE l.id = ol.lead_id AND c.id = l.campaign_id
            AND ol.lead_id = $1 AND ol.channel = 'email' AND ol.status = 'sent'
            AND ol.next_followup_at IS NULL AND c.followup_enabled = true`,
        [leadId]
    );
}

async function runFollowupJob({ logId, leadId, step, subject, body }, log) {
    const lead = await db.get('SELECT * FROM leads WHERE id = $1', [leadId]);
    const row = await db.get('SELECT followup_step FROM outreach_logs WHERE id = $1', [logId]);
    // Stop if the state changed while this job waited, so a follow-up never goes out twice.
    if (!lead || !row || row.followup_step !== step - 1) return;
    if (['replied', 'skipped'].includes(lead.status)) {
        return log(`Skipped follow-up for ${lead.name}: lead is ${lead.status}`);
    }

    const to = parseEmails(lead)[0];
    if (!to) return;

    if ((await sentToday()) >= dailyLimit()) {
        return log(`Daily limit reached. Follow-up for ${lead.name} waits for tomorrow.`);
    }
    if (isDryRun()) {
        return log(`[DRY RUN] Simulated follow-up ${step} to ${to} (${lead.name})`);
    }

    if (lastSentAt) {
        const wait = randomDelayMs();
        log(`Waiting ${Math.round(wait / 1000)}s before next send to protect deliverability…`);
        await sleep(wait);
    }

    try {
        const via = await sendEmail({ to, subject, text: body });
        lastSentAt = Date.now();
        await db.run(
            `INSERT INTO outreach_logs (lead_id, channel, status, detail) VALUES ($1, 'email_followup', 'sent', $2)`,
            [leadId, redact(`Follow-up ${step} to ${to} via ${via}`)]
        );
        // Step 1 is due 7 days after the original send. Step 2 is the last one, so nothing is scheduled after it.
        await db.run(
            `UPDATE outreach_logs
                SET followup_step = $1,
                    next_followup_at = CASE WHEN $1 = 1 THEN created_at + INTERVAL '7 days' ELSE NULL END
              WHERE id = $2`,
            [step, logId]
        );
        log(`Sent follow-up ${step} to ${to} (${lead.name}) via ${via}`);
    } catch (e) {
        const msg = redact(e.message);
        await db.run(`UPDATE outreach_logs SET next_followup_at = NOW() + INTERVAL '1 hour' WHERE id = $1`, [logId]);
        log(`Follow-up to ${to} failed: ${msg}. Retrying in an hour.`);
    }
}

// Queues a follow-up. Returns false if one is already waiting for this email.
function enqueueFollowup(job, log = () => { }) {
    if (pendingFollowups.has(job.logId)) return false;
    pendingFollowups.add(job.logId);
    chain = chain
        .then(() => runFollowupJob(job, log))
        .catch((e) => log(`Mailer error: ${redact(e.message)}`))
        .finally(() => pendingFollowups.delete(job.logId));
    return true;
}

function isFollowupQueued(logId) {
    return pendingFollowups.has(Number(logId));
}

module.exports = {
    enqueueEmail,
    sentToday,
    isDryRun,
    mailStatus,
    isQueued,
    alreadySent,
    enqueueFollowup,
    isFollowupQueued,
};