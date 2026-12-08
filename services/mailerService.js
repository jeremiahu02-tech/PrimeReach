const nodemailer = require('nodemailer');
const db = require('../db/database');

let transporter = null;
let chain = Promise.resolve(); // serializes all sends
let pending = 0;
let lastSentAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isDryRun = () => process.env.DRY_RUN === 'true';
const dailyLimit = () => Number(process.env.DAILY_EMAIL_LIMIT || 25);

function getTransporter() {
    if (!transporter) {
        const port = Number(process.env.SMTP_PORT || 587);
        transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port,
            secure: port === 465,
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
        });
    }
    return transporter;
}

function sentToday() {
    return db
        .prepare(`SELECT COUNT(*) AS c FROM outreach_logs WHERE channel='email' AND status='sent' AND date(created_at)=date('now')`)
        .get().c;
}

function logOutreach(leadId, status, detail) {
    db.prepare(`INSERT INTO outreach_logs (lead_id, channel, status, detail) VALUES (?, 'email', ?, ?)`).run(
        leadId,
        status,
        detail
    );
}

function randomDelayMs() {
    const min = Number(process.env.MIN_DELAY_SEC || 30);
    const max = Number(process.env.MAX_DELAY_SEC || 90);
    return (min + Math.random() * (max - min)) * 1000;
}

async function runJob(leadId, log) {
    const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(leadId);
    if (!lead) return;
    const to = JSON.parse(lead.emails || '[]')[0];

    if (!to) {
        db.prepare(`UPDATE leads SET status='failed' WHERE id=?`).run(leadId);
        logOutreach(leadId, 'failed', 'No email address on this lead');
        return log(`Skipped ${lead.name}: no email address`);
    }
    if (sentToday() >= dailyLimit()) {
        log(`Daily limit of ${dailyLimit()} emails reached. ${lead.name} stays in the queue.`);
        return;
    }

    if (isDryRun()) {
        logOutreach(leadId, 'dry_run', `Would send to ${to}`);
        return log(`[DRY RUN] Simulated email to ${to} (${lead.name})`);
    }

    if (lastSentAt) {
        const wait = randomDelayMs();
        log(`Waiting ${Math.round(wait / 1000)}s before next send to protect deliverability…`);
        await sleep(wait);
    }

    try {
        await getTransporter().sendMail({
            from: process.env.SMTP_USER,
            to,
            subject: lead.email_subject,
            text: lead.email_body,
        });
        lastSentAt = Date.now();
        db.prepare(`UPDATE leads SET status='sent' WHERE id=?`).run(leadId);
        logOutreach(leadId, 'sent', `Sent to ${to}`);
        log(`Sent email to ${to} (${lead.name})`);
    } catch (e) {
        db.prepare(`UPDATE leads SET status='failed' WHERE id=?`).run(leadId);
        logOutreach(leadId, 'failed', e.message);
        log(`Email to ${to} failed: ${e.message}`);
    }
}

// Queue a send. Jobs run one at a time, so the spacing and daily cap always apply.
function enqueueEmail(leadId, log = () => { }) {
    pending++;
    chain = chain
        .then(() => runJob(leadId, log))
        .catch((e) => log(`Mailer error: ${e.message}`))
        .finally(() => pending--);
    return pending;
}

module.exports = { enqueueEmail, sentToday, isDryRun };