require('dotenv').config();
const express = require('express');
const path = require('path');
const db = require('./db/database');
const places = require('./services/placesService');
const scraper = require('./services/scraperService');
const llm = require('./services/llmService');
const mailer = require('./services/mailerService');
const { isScrapableWebsite, checkPlace, skipLogLine, hasContact } = require('./services/leadFilters');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0'; // required for Render/Railway/containers
const MAX_LEADS_PER_RUN = Number(process.env.MAX_LEADS_PER_RUN || 10);
const MAX_PAGES_PER_QUERY = Number(process.env.MAX_PAGES_PER_QUERY || 3);
const LLM_GAP_MS = 1500; // gentle pacing for free-tier LLM rate limits
const LEAD_STATUSES = ['new', 'enriched', 'drafted', 'approved', 'sent', 'failed', 'replied', 'skipped', 'no_contact'];

const logs = {};
const activeRuns = new Map(); // campaignId -> { stopRequested }
const cursors = new Map();    // campaignId -> { queries, queryIndex, started, pageToken, pagesFetched, pending }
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

const insertLead = db.prepare(`
  INSERT OR IGNORE INTO leads
    (campaign_id, place_id, name, address, website, phone, whatsapp_phone, rating, review_count, status)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')`);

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

// ---------- Discovery: start a fresh batch, or resume for "Find more" ----------
function newCursor(queries) {
    return { queries: [...queries], queryIndex: 0, started: false, pageToken: null, pagesFetched: 0, pending: [] };
}

function startRun(req, res, mode) {
    const c = getCampaign(req.params.id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    if (activeRuns.has(c.id)) return res.status(409).json({ error: 'Discovery is already running for this campaign' });

    let cursor;
    if (mode === 'more') {
        cursor = cursors.get(c.id);
        if (!cursor || cursor.queryIndex >= cursor.queries.length) {
            return res.status(400).json({ error: 'Nothing more to fetch. Click Run all queries to start over.' });
        }
    } else {
        const queries = Array.isArray(req.body?.queries) && req.body.queries.length ? req.body.queries.map(String) : c.queries;
        if (!queries || !queries.length) return res.status(400).json({ error: 'No search queries. Generate or add an ICP first.' });
        cursor = newCursor(queries);
        cursors.set(c.id, cursor);
    }

    const run = { stopRequested: false };
    activeRuns.set(c.id, run);
    res.status(202).json({ started: true, mode, queries: cursor.queries });
    runDiscovery(c, cursor, run);
}

app.post('/api/campaigns/:id/discover', (req, res) => startRun(req, res, 'fresh'));
app.post('/api/campaigns/:id/discover/more', (req, res) => startRun(req, res, 'more'));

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
    const cursor = cursors.get(id);
    const running = activeRuns.has(id);
    res.json({
        running,
        hasRun: !!cursor,
        canFindMore: !running && !!cursor && cursor.queryIndex < cursor.queries.length,
        maxLeadsPerRun: MAX_LEADS_PER_RUN,
        lines: logs[id] || [],
    });
});

async function runDiscovery(c, cursor, run) {
    try {
        const batch = await collectBatch(c, cursor, run, MAX_LEADS_PER_RUN);

        if (!run.stopRequested) {
            log(c.id, `Batch ready: ${batch.length} lead(s). Enriching and drafting…`);
            for (const row of batch) {
                if (run.stopRequested) break;
                await processLead(c, row, run);
            }
        }

        if (run.stopRequested) {
            log(c.id, 'Discovery stopped by user. Saved progress is intact.');
        } else if (cursor.queryIndex < cursor.queries.length) {
            log(c.id, `Batch complete (${batch.length} lead(s)). Click Find more for the next batch.`);
        } else {
            log(c.id, 'All queries exhausted. Discovery run complete.');
        }
    } catch (e) {
        log(c.id, `Pipeline error: ${e.message}. Saved progress is intact.`);
    } finally {
        activeRuns.delete(c.id);
    }
}

// Leads saved earlier but never enriched or drafted (for example, after a stop).
function leftoverLeads(c, limit) {
    const draftClause = c.icp ? "OR (status = 'enriched' AND email_body IS NULL)" : '';
    return db
        .prepare(`SELECT * FROM leads WHERE campaign_id = ? AND (status = 'new' ${draftClause}) ORDER BY id LIMIT ?`)
        .all(c.id, limit);
}

// Collects up to `limit` leads for this run: leftovers first, then new valid places.
// Stops fetching as soon as the batch is full.
async function collectBatch(c, cursor, run, limit) {
    const batch = leftoverLeads(c, limit);
    const stats = { saved: 0, dupes: 0, skipped: 0 };

    while (batch.length < limit && cursor.queryIndex < cursor.queries.length) {
        if (run.stopRequested) break;
        const q = cursor.queries[cursor.queryIndex];

        // 1) Work through places already fetched from the last page.
        if (cursor.pending.length) {
            const row = saveIfValid(c, q, cursor.pending.shift(), stats);
            if (row) batch.push(row);
            continue;
        }

        // 2) Current query has no more pages: move to the next query.
        if (cursor.started && !cursor.pageToken) {
            log(c.id, `Finished query "${q}".`);
            cursor.queryIndex++;
            cursor.started = false;
            cursor.pagesFetched = 0;
            continue;
        }

        // 3) Fetch the next page.
        if (!cursor.started) log(c.id, `Searching Google Places: "${q}"`);
        try {
            const { places: found, nextPageToken } = await places.searchPage(q, cursor.pageToken);
            cursor.started = true;
            cursor.pagesFetched++;
            cursor.pending = found;
            cursor.pageToken = nextPageToken && cursor.pagesFetched < MAX_PAGES_PER_QUERY ? nextPageToken : null;
            log(c.id, `Page ${cursor.pagesFetched}: ${found.length} place(s) returned.`);
        } catch (e) {
            log(c.id, `Search failed for "${q}": ${e.message}`);
            cursor.queryIndex++;
            cursor.started = false;
            cursor.pagesFetched = 0;
            cursor.pageToken = null;
            cursor.pending = [];
        }
    }

    log(
        c.id,
        `Collected ${batch.length}/${limit} lead(s) this run. ${stats.saved} new saved, ${stats.skipped} filtered out, ${stats.dupes} duplicate(s).`
    );
    return batch;
}

// Applies the duplicate and quality filters, then saves. Returns the saved row or null.
function saveIfValid(c, query, place, stats) {
    if (getLeadByPlace(c.id, place.place_id)) {
        stats.dupes++;
        return null;
    }
    const check = checkPlace(place, { region: c.region, query });
    if (!check.ok) {
        log(c.id, skipLogLine(place, check.reason));
        stats.skipped++;
        return null;
    }
    const phone = scraper.toE164(place);
    const r = insertLead.run(
        c.id,
        place.place_id,
        place.name,
        place.address,
        place.website,
        phone,
        phone ? phone.replace(/\D/g, '') : null,
        place.rating,
        place.review_count
    );
    if (!r.changes) {
        stats.dupes++;
        return null;
    }
    stats.saved++;
    return getLead(r.lastInsertRowid);
}

async function processLead(c, row, run) {
    try {
        // Step 1: enrich (website, emails, summary). Stop is checked before each network step.
        if (row.status === 'new') {
            if (run.stopRequested) return;

            let website = row.website;
            if (website && !isScrapableWebsite(website)) {
                log(c.id, `Not scraping ${row.name}: ${website} is a social or map link`);
                website = null;
            }
            if (!website) {
                if (run.stopRequested) return;
                const found = await scraper.findWebsiteViaSearch(row.name, row.address);
                if (found && isScrapableWebsite(found)) website = found;
            }

            if (run.stopRequested) return;
            let site = { summary: '', emails: [] };
            if (website) site = await scraper.enrichWebsite(website);

            db.prepare(`UPDATE leads SET website=?, emails=?, summary=?, status='enriched' WHERE id=?`).run(
                website || row.website || null,
                JSON.stringify(site.emails),
                site.summary,
                row.id
            );
            log(c.id, `Enriched ${row.name}: ${site.emails.length} email(s)${website ? '' : ' (no website)'}`);
            row = getLead(row.id);
        }

        // Step 2: contact gate. No email and no phone means no LLM call.
        if (run.stopRequested) return;
        if (!hasContact(leadOut(row))) {
            db.prepare(`UPDATE leads SET status='no_contact' WHERE id=?`).run(row.id);
            log(c.id, `Skipped drafting for ${row.name} (no email or phone)`);
            return;
        }

        // Step 3: draft (only if an ICP exists and no draft yet).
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

    // Digits only, country code kept (for example 2348012345678).
    const digits = String(lead.whatsapp_phone).replace(/\D/g, '');
    const message = lead.whatsapp_message || '';
    const encoded = encodeURIComponent(message);

    // Both URLs are built here; the browser picks one based on the device.
    const links = {
        mobile: `https://wa.me/${digits}?text=${encoded}`,
        desktop: `https://web.whatsapp.com/send?phone=${digits}&text=${encoded}`,
    };

    db.prepare(`UPDATE leads SET status='sent' WHERE id=?`).run(lead.id);
    db.prepare(`INSERT INTO outreach_logs (lead_id, channel, status, detail) VALUES (?, 'whatsapp', 'opened', ?)`).run(
        lead.id,
        `Opened WhatsApp chat for +${digits}`
    );
    log(lead.campaign_id, `WhatsApp opened for ${lead.name}`);
    res.json({ links });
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
        maxLeadsPerRun: MAX_LEADS_PER_RUN,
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