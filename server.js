require('dotenv').config();
const express = require('express');
const path = require('path');
const db = require('./db/database');
const places = require('./services/placesService');
const scraper = require('./services/scraperService');
const llm = require('./services/llmService');
const mailer = require('./services/mailerService');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0'; // required for Render/Railway/containers; use 127.0.0.1 to restrict to this machine
const MAX_LEADS_PER_QUERY = Number(process.env.MAX_LEADS_PER_QUERY || 20);
const LLM_GAP_MS = 1500; // gentle pacing for free-tier LLM rate limits
const LEAD_STATUSES = ['new', 'enriched', 'drafted', 'approved', 'sent', 'failed', 'replied', 'skipped'];

const logs = {};
// campaignId -> { stopRequested: boolean } for each in-progress discovery run
const activeRuns = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(cid, msg) {
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
    const arr = (logs[cid] = logs[cid] || []);
    arr.push(line);
    if (arr.length > 300) arr.shift();
    console.log(`[campaign ${cid}] ${msg}`);
}

const parse = (s, fallback) => {
    try {
        return s ? JSON.parse(s) : fallback;
    } catch {
        return fallback;
    }
};
const campaignOut = (c) => (c ? { ...c, icp: parse(c.icp_json, null), queries: parse(c.queries_json, []) } : null);
const leadOut = (l) => (l ? { ...l, emails: parse(l.emails, []) } : null);
const getCampaign = (id) => campaignOut(db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id));
const getLead = (id) => db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
const getLeadByPlace = (cid, placeId) =>
    db.prepare('SELECT * FROM leads WHERE campaign_id = ? AND place_id = ?').get(cid, placeId);

// ---------- Campaigns ----------
app.get('/api/campaigns', (req, res) => {
    res.json(db.prepare('SELECT * FROM campaigns ORDER BY id DESC').all().map(campaignOut));
});

app.post('/api/campaigns', (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ error: 'Product name is required' });
    const r = db
        .prepare('INSERT INTO campaigns (name, product_url, description, region, goal) VALUES (?, ?, ?, ?, ?)')
        .run(b.name, b.product_url || '', b.description || '', b.region || '', b.goal || '');
    res.json(getCampaign(r.lastInsertRowid));
});

app.put('/api/campaigns/:id', (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ error: 'Product name is required' });
    db.prepare('UPDATE campaigns SET name=?, product_url=?, description=?, region=?, goal=? WHERE id=?').run(
        b.name,
        b.product_url || '',
        b.description || '',
        b.region || '',
        b.goal || '',
        req.params.id
    );
    res.json(getCampaign(req.params.id));
});

// ---------- Auto-ICP ----------
app.post('/api/campaigns/:id/analyze', async (req, res) => {
    const c = getCampaign(req.params.id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    try {
        log(c.id, `Analyzing ${c.product_url || '(no URL)'}…`);
        const html = c.product_url ? await scraper.fetchHtml(c.product_url) : null;
        let siteText = '';
        if (html) siteText = scraper.cleanText(html).slice(0, 4000);
        else log(c.id, 'Product URL unavailable. Using your description only.');

        const icp = await llm.analyzeICP({ campaign: c, siteText });
        db.prepare('UPDATE campaigns SET icp_json=?, queries_json=? WHERE id=?').run(
            JSON.stringify(icp),
            JSON.stringify(icp.targetNiches),
            c.id
        );
        log(c.id, 'ICP generated. Review and save it before running discovery.');
        res.json(getCampaign(c.id));
    } catch (e) {
        log(c.id, `ICP analysis failed: ${e.message}`);
        res.status(500).json({ error: e.message });
    }
});

app.put('/api/campaigns/:id/icp', (req, res) => {
    const c = getCampaign(req.params.id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    const b = req.body || {};
    const icp = {
        ...(c.icp || {}),
        valueProposition: b.valueProposition || '',
        painPoints: Array.isArray(b.painPoints) ? b.painPoints : [],
        pitchAngle: b.pitchAngle || '',
    };
    const queries = (Array.isArray(b.queries) ? b.queries : []).map((q) => String(q).trim()).filter(Boolean).slice(0, 5);
    db.prepare('UPDATE campaigns SET icp_json=?, queries_json=? WHERE id=?').run(JSON.stringify(icp), JSON.stringify(queries), c.id);
    res.json(getCampaign(c.id));
});

// ---------- Discovery ----------
app.post('/api/campaigns/:id/discover', (req, res) => {
    const c = getCampaign(req.params.id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    if (activeRuns.has(c.id)) return res.status(409).json({ error: 'Discovery is already running for this campaign' });

    const queries = (Array.isArray(req.body?.queries) && req.body.queries.length ? req.body.queries : c.queries) || [];
    if (!queries.length) return res.status(400).json({ error: 'No search queries. Generate or add an ICP first.' });

    const run = { stopRequested: false };
    activeRuns.set(c.id, run);
    res.status(202).json({ started: true, queries });
    runDiscovery(c, queries, run); // cleans up activeRuns in its own finally block
});

app.post('/api/campaigns/:id/discovery/stop', (req, res) => {
    const id = Number(req.params.id);
    const run = activeRuns.get(id);
    if (!run) return res.status(404).json({ ok: false, error: 'No discovery run is active for this campaign' });
    if (!run.stopRequested) {
        run.stopRequested = true;
        log(id, 'Stopping discovery after current step...');
    }
    res.json({ ok: true, stopping: true });
});

app.get('/api/campaigns/:id/logs', (req, res) => {
    const id = Number(req.params.id);
    res.json({ running: activeRuns.has(id), lines: logs[id] || [] });
});

async function runDiscovery(c, queries, run) {
    try {
        for (const q of queries) {
            if (run.stopRequested) break;
            await discoverQuery(c, q, run);
        }
        log(
            c.id,
            run.stopRequested ? 'Discovery stopped by user. Saved progress is intact.' : 'Discovery run complete.'
        );
    } catch (e) {
        log(c.id, `Pipeline error: ${e.message}. Saved progress is intact.`);
    } finally {
        activeRuns.delete(c.id);
    }
}

async function discoverQuery(c, query, run) {
    log(c.id, `Searching Google Places: "${query}"`);
    let found;
    try {
        found = await places.searchPlaces(
            query,
            2,
            (m) => log(c.id, m),
            () => run.stopRequested
        );
    } catch (e) {
        log(c.id, `Search failed: ${e.message}`);
        return;
    }

    // Save results even if a stop was requested, so no search effort is lost.
    const insert = db.prepare(`
    INSERT OR IGNORE INTO leads
      (campaign_id, place_id, name, address, website, phone, whatsapp_phone, rating, review_count, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')`);
    let added = 0;
    for (const p of found) {
        const phone = scraper.toE164(p);
        const r = insert.run(
            c.id,
            p.place_id,
            p.name,
            p.address,
            p.website,
            phone,
            phone ? phone.replace(/\D/g, '') : null,
            p.rating,
            p.review_count
        );
        if (r.changes) added++;
    }
    log(c.id, `${found.length} places found, ${added} new, ${found.length - added} duplicates skipped.`);
    if (run.stopRequested) return;

    // Process every lead still waiting for enrichment or a draft, including ones
    // left over from an earlier stopped run.
    const hasIcp = c.icp ? 1 : 0;
    const pending = db
        .prepare(
            `SELECT * FROM leads
       WHERE campaign_id = ?
         AND (status = 'new' OR (status = 'enriched' AND email_body IS NULL AND ${hasIcp} = 1))
       ORDER BY id LIMIT ?`
        )
        .all(c.id, MAX_LEADS_PER_QUERY);

    for (const lead of pending) {
        if (run.stopRequested) break;
        await processLead(c, lead, run);
    }
}

async function processLead(c, lead, run) {
    let row = lead;
    try {
        if (row.status === 'new') {
            if (run.stopRequested) return;
            let website = row.website;
            if (!website) {
                if (run.stopRequested) return;
                website = await scraper.findWebsiteViaSearch(row.name, row.address);
            }
            if (run.stopRequested) return;
            let site = { summary: '', emails: [] };
            if (website) site = await scraper.enrichWebsite(website);

            db.prepare(`UPDATE leads SET website=?, emails=?, summary=?, status='enriched' WHERE id=?`).run(
                website || null,
                JSON.stringify(site.emails),
                site.summary,
                row.id
            );
            log(c.id, `Enriched ${row.name}: ${site.emails.length} email(s)${website ? '' : ' (no website)'}`);
            row = getLead(row.id);
        }

        if (run.stopRequested) return;
        if (!c.icp || row.email_body) return;

        const d = await llm.draftOutreach({ icp: c.icp, campaign: c, lead: row, siteSummary: row.summary || '' });
        db.prepare(`UPDATE leads SET email_subject=?, email_body=?, whatsapp_message=?, status='drafted' WHERE id=?`).run(
            d.emailSubject,
            d.emailBody,
            d.whatsappMessage,
            row.id
        );
        log(c.id, `Drafted outreach for ${row.name}`);
        await sleep(LLM_GAP_MS);
    } catch (e) {
        log(c.id, `Lead "${row.name}" error: ${e.message}`);
        if (row.status === 'new') db.prepare(`UPDATE leads SET status='failed' WHERE id=?`).run(row.id);
    }
}

// ---------- Leads & approval queue ----------
app.get('/api/leads', (req, res) => {
    const { campaign, status } = req.query;
    let sql = 'SELECT * FROM leads WHERE 1=1';
    const args = [];
    if (campaign) {
        sql += ' AND campaign_id = ?';
        args.push(campaign);
    }
    if (status) {
        const list = String(status).split(',').filter((s) => LEAD_STATUSES.includes(s));
        if (list.length) {
            sql += ` AND status IN (${list.map(() => '?').join(',')})`;
            args.push(...list);
        }
    }
    sql += ' ORDER BY id DESC LIMIT 500';
    res.json(db.prepare(sql).all(...args).map(leadOut));
});

app.put('/api/leads/:id', (req, res) => {
    const lead = getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const b = req.body || {};
    if (b.status && !LEAD_STATUSES.includes(b.status)) return res.status(400).json({ error: 'Invalid status' });
    db.prepare(
        `UPDATE leads SET
       email_subject = COALESCE(?, email_subject),
       email_body = COALESCE(?, email_body),
       whatsapp_message = COALESCE(?, whatsapp_message),
       status = COALESCE(?, status)
     WHERE id = ?`
    ).run(b.email_subject ?? null, b.email_body ?? null, b.whatsapp_message ?? null, b.status ?? null, lead.id);
    res.json(leadOut(getLead(lead.id)));
});

app.post('/api/leads/:id/send-email', (req, res) => {
    const lead = getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!lead.email_body) return res.status(400).json({ error: 'No email draft to send' });
    db.prepare(`UPDATE leads SET status='approved' WHERE id=?`).run(lead.id);
    const position = mailer.enqueueEmail(lead.id, (m) => log(lead.campaign_id, m));
    res.json({ queued: true, position, dryRun: mailer.isDryRun() });
});

app.post('/api/leads/:id/whatsapp', (req, res) => {
    const lead = getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!lead.whatsapp_phone) return res.status(400).json({ error: 'No valid phone number for WhatsApp' });
    const link = scraper.waLink(`+${lead.whatsapp_phone}`, lead.whatsapp_message || '');
    db.prepare(`UPDATE leads SET status='sent' WHERE id=?`).run(lead.id);
    db.prepare(`INSERT INTO outreach_logs (lead_id, channel, status, detail) VALUES (?, 'whatsapp', 'opened', ?)`).run(
        lead.id,
        `Opened WhatsApp chat for +${lead.whatsapp_phone}`
    );
    log(lead.campaign_id, `WhatsApp opened for ${lead.name}`);
    res.json({ link });
});

app.post('/api/leads/:id/skip', (req, res) => {
    const lead = getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    db.prepare(`UPDATE leads SET status='skipped' WHERE id=?`).run(lead.id);
    res.json({ ok: true });
});

// ---------- Analytics & config ----------
app.get('/api/campaigns/:id/stats', (req, res) => {
    const rows = db
        .prepare('SELECT status, COUNT(*) AS n FROM leads WHERE campaign_id=? GROUP BY status')
        .all(req.params.id);
    const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    const history = db
        .prepare(
            `SELECT l.name, l.emails, ol.channel, ol.status, ol.detail, ol.created_at
       FROM outreach_logs ol JOIN leads l ON l.id = ol.lead_id
       WHERE l.campaign_id = ? ORDER BY ol.id DESC LIMIT 100`
        )
        .all(req.params.id);
    res.json({ byStatus, history });
});

app.get('/api/config', (req, res) => {
    res.json({
        dryRun: mailer.isDryRun(),
        dailyLimit: Number(process.env.DAILY_EMAIL_LIMIT || 25),
        sentToday: mailer.sentToday(),
        llmProviders: require('./services/llmService').availableProviders(),
        placesConfigured: !!(process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_PLACES_API_KEY),
        smtpConfigured: !!process.env.SMTP_HOST,
        serperConfigured: Object.keys(process.env).some((k) => /^SERPER_API_KEY(_\d+)?$/.test(k) && process.env[k]),
    });
});

app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({ error: err.message });
});

app.listen(PORT, HOST, () => {
    console.log(`PrimeReach running on port ${PORT} (bound to ${HOST})`);
    console.log(`Mode: ${mailer.isDryRun() ? 'DRY RUN (no emails sent)' : 'LIVE'}`);
});