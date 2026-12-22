require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const path = require('path');
const db = require('./db/database');
const places = require('./services/placesService');
const scraper = require('./services/scraperService');
const llm = require('./services/llmService');
const mailer = require('./services/mailerService');
const autopilot = require('./services/autopilotService');
const { isScrapableWebsite, checkPlace, skipLogLine, hasContact } = require('./services/leadFilters');
const {
    MAX_PITCH_RULES,
    DEFAULT_PITCH_RULES,
    validatePitchRulesInput,
    effectivePitchRules,
    findWarnings,
    TONE_PRESETS,
} = require('./services/outreachPrompt');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0'; // required for Render, Railway, and containers
const MAX_LEADS_PER_RUN = Number(process.env.MAX_LEADS_PER_RUN || 10);
const MAX_PAGES_PER_QUERY = Number(process.env.MAX_PAGES_PER_QUERY || 3);
const LLM_GAP_MS = 1500;
const LEAD_STATUSES = ['new', 'enriched', 'drafted', 'approved', 'sent', 'failed', 'replied', 'skipped', 'no_contact'];
// Leads in these statuses can appear in the Approval Queue. Each channel leaves the
// queue once it is documented in outreach_logs, so status alone never hides a lead.
const QUEUE_STATUSES = ['drafted', 'approved', 'sent', 'failed'];

// Tone presets: only the four known keys are accepted. New campaigns default to direct_founder.
const DEFAULT_TONE = 'direct_founder';
const isTone = (key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(TONE_PRESETS, key);
// Lead hook: the saved icebreaker, or the first 180 characters of the site summary.
const icebreakerFallback = (summary) => (summary ? String(summary).trim().slice(0, 180) : null);

const logs = {};
const activeRuns = new Map(); // campaignId -> { stopRequested }
const cursors = new Map();    // campaignId -> paging state for Find more
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Express 4 does not catch rejected promises from async handlers. This passes them to the error handler.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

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
const campaignOut = (c) =>
    c
        ? {
            ...c,
            pitch_rules: c.pitch_rules || '',
            autopilot_enabled: !!c.autopilot_enabled,
            followup_enabled: !!c.followup_enabled,
            daily_email_cap: c.daily_email_cap ?? 15,
            tone: isTone(c.tone) ? c.tone : DEFAULT_TONE,
            icp: parse(c.icp_json, null),
            queries: parse(c.queries_json, []),
        }
        : null;
const leadOut = (l) =>
    l ? { ...l, emails: parse(l.emails, []), icebreaker: l.icebreaker || icebreakerFallback(l.summary) } : null;

// Autopilot and follow-up settings. Omitted fields keep their saved values.
function parseCampaignSettings(b, existing) {
    const flag = (v, fallback) => {
        if (v === undefined || v === null || v === '') return fallback;
        return v === true || v === 'true' || v === 1 || v === '1';
    };
    let cap = existing?.daily_email_cap ?? 15;
    if (b.daily_email_cap !== undefined && b.daily_email_cap !== null && b.daily_email_cap !== '') {
        const n = Number(b.daily_email_cap);
        if (!Number.isInteger(n) || n < 1 || n > 50) {
            return { ok: false, error: 'Daily email cap must be a whole number from 1 to 50.' };
        }
        cap = n;
    }
    // Omitted tone keeps the saved value on update, and falls back to the default on create.
    let tone = isTone(existing?.tone) ? existing.tone : DEFAULT_TONE;
    if (b.tone !== undefined && b.tone !== null && b.tone !== '') {
        if (!isTone(b.tone)) {
            return { ok: false, error: `Tone must be one of: ${Object.keys(TONE_PRESETS).join(', ')}.` };
        }
        tone = b.tone;
    }
    return {
        ok: true,
        value: {
            autopilot_enabled: flag(b.autopilot_enabled, !!existing?.autopilot_enabled),
            followup_enabled: flag(b.followup_enabled, !!existing?.followup_enabled),
            daily_email_cap: cap,
            tone,
        },
    };
}

async function getCampaign(id) {
    return campaignOut(await db.get('SELECT * FROM campaigns WHERE id = $1', [id]));
}
async function getLead(id) {
    return db.get('SELECT * FROM leads WHERE id = $1', [id]);
}
async function getLeadByPlace(cid, placeId) {
    return db.get('SELECT * FROM leads WHERE campaign_id = $1 AND place_id = $2', [cid, placeId]);
}
async function emailAlreadySent(leadId) {
    return !!(await db.get(
        `SELECT 1 AS x FROM outreach_logs WHERE lead_id = $1 AND channel = 'email' AND status = 'sent' LIMIT 1`,
        [leadId]
    ));
}

// ---------- Campaigns ----------
app.get('/api/campaigns', wrap(async (req, res) => {
    const rows = await db.all('SELECT * FROM campaigns ORDER BY id DESC');
    res.json(rows.map(campaignOut));
}));

app.get('/api/campaigns/:id', wrap(async (req, res) => {
    const c = await getCampaign(req.params.id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    res.json(c);
}));

app.post('/api/campaigns', wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ error: 'Product name is required' });

    const pitch = validatePitchRulesInput(b.pitch_rules ?? b.pitchRules);
    if (!pitch.ok) return res.status(400).json({ error: pitch.error });

    const settings = parseCampaignSettings(b, null);
    if (!settings.ok) return res.status(400).json({ error: settings.error });

    const row = await db.get(
        `INSERT INTO campaigns (name, product_url, description, region, goal, pitch_rules,
                                autopilot_enabled, followup_enabled, daily_email_cap, tone)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [
            b.name,
            b.product_url || '',
            b.description || '',
            b.region || '',
            b.goal || '',
            pitch.value,
            settings.value.autopilot_enabled,
            settings.value.followup_enabled,
            settings.value.daily_email_cap,
            settings.value.tone,
        ]
    );
    res.json(await getCampaign(row.id));
}));

app.put('/api/campaigns/:id', wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ error: 'Product name is required' });

    const existing = await getCampaign(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Campaign not found' });

    // If pitch rules are omitted from the request, keep the saved value.
    let pitchValue = existing.pitch_rules || '';
    const raw = b.pitch_rules ?? b.pitchRules;
    if (raw !== undefined && raw !== null) {
        const pitch = validatePitchRulesInput(raw);
        if (!pitch.ok) return res.status(400).json({ error: pitch.error });
        pitchValue = pitch.value;
    }

    const settings = parseCampaignSettings(b, existing);
    if (!settings.ok) return res.status(400).json({ error: settings.error });

    await db.run(
        `UPDATE campaigns SET name=$1, product_url=$2, description=$3, region=$4, goal=$5, pitch_rules=$6,
                autopilot_enabled=$7, followup_enabled=$8, daily_email_cap=$9, tone=$10
         WHERE id=$11`,
        [
            b.name,
            b.product_url || '',
            b.description || '',
            b.region || '',
            b.goal || '',
            pitchValue,
            settings.value.autopilot_enabled,
            settings.value.followup_enabled,
            settings.value.daily_email_cap,
            settings.value.tone,
            req.params.id,
        ]
    );
    res.json(await getCampaign(req.params.id));
}));

// ---------- Auto-ICP ----------
app.post('/api/campaigns/:id/analyze', wrap(async (req, res) => {
    const c = await getCampaign(req.params.id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    try {
        log(c.id, `Analyzing ${c.product_url || '(no URL)'}…`);
        const html = c.product_url ? await scraper.fetchHtml(c.product_url) : null;
        let siteText = '';
        if (html) siteText = scraper.cleanText(html).slice(0, 4000);
        else log(c.id, 'Product URL unavailable. Using your description only.');

        const icp = await llm.analyzeICP({ campaign: c, siteText });
        await db.run('UPDATE campaigns SET icp_json=$1, queries_json=$2 WHERE id=$3', [
            JSON.stringify(icp),
            JSON.stringify(icp.targetNiches),
            c.id,
        ]);
        log(c.id, 'ICP generated. Review and save it before running discovery.');
        res.json(await getCampaign(c.id));
    } catch (e) {
        log(c.id, `ICP analysis failed: ${e.message}`);
        res.status(500).json({ error: e.message });
    }
}));

app.put('/api/campaigns/:id/icp', wrap(async (req, res) => {
    const c = await getCampaign(req.params.id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    const b = req.body || {};
    const icp = {
        ...(c.icp || {}),
        valueProposition: b.valueProposition || '',
        painPoints: Array.isArray(b.painPoints) ? b.painPoints : [],
        pitchAngle: b.pitchAngle || '',
    };
    const queries = (Array.isArray(b.queries) ? b.queries : []).map((q) => String(q).trim()).filter(Boolean).slice(0, 5);
    await db.run('UPDATE campaigns SET icp_json=$1, queries_json=$2 WHERE id=$3', [
        JSON.stringify(icp),
        JSON.stringify(queries),
        c.id,
    ]);
    res.json(await getCampaign(c.id));
}));

// ---------- Discovery: fresh run, Find more, stop, logs ----------
function newCursor(queries) {
    return { queries: [...queries], queryIndex: 0, started: false, pageToken: null, pagesFetched: 0, pending: [] };
}

async function startRun(req, res, mode) {
    const c = await getCampaign(req.params.id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    if (activeRuns.has(c.id)) return res.status(409).json({ error: 'Discovery is already running for this campaign' });

    let cursor;
    if (mode === 'more') {
        cursor = cursors.get(c.id);
        if (!cursor || cursor.queryIndex >= cursor.queries.length) {
            return res.status(400).json({ error: 'Nothing more to fetch. Click Run all queries to start over.' });
        }
    } else {
        const queries =
            Array.isArray(req.body?.queries) && req.body.queries.length ? req.body.queries.map(String) : c.queries;
        if (!queries || !queries.length) return res.status(400).json({ error: 'No search queries. Generate or add an ICP first.' });
        cursor = newCursor(queries);
        cursors.set(c.id, cursor);
    }

    const run = { stopRequested: false };
    activeRuns.set(c.id, run);
    res.status(202).json({ started: true, mode, queries: cursor.queries });
    runDiscovery(c, cursor, run); // handles its own errors and cleanup
}

app.post('/api/campaigns/:id/discover', wrap((req, res) => startRun(req, res, 'fresh')));
app.post('/api/campaigns/:id/discover/more', wrap((req, res) => startRun(req, res, 'more')));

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
async function leftoverLeads(c, limit) {
    const draftClause = c.icp ? "OR (status = 'enriched' AND email_body IS NULL)" : '';
    return db.all(
        `SELECT * FROM leads WHERE campaign_id = $1 AND (status = 'new' ${draftClause}) ORDER BY id LIMIT $2`,
        [c.id, limit]
    );
}

// Collects up to `limit` leads: leftovers first, then new valid places. Stops fetching once full.
async function collectBatch(c, cursor, run, limit) {
    const batch = await leftoverLeads(c, limit);
    const stats = { saved: 0, dupes: 0, skipped: 0 };

    while (batch.length < limit && cursor.queryIndex < cursor.queries.length) {
        if (run.stopRequested) break;
        const q = cursor.queries[cursor.queryIndex];

        // 1) Work through places already fetched from the last page.
        if (cursor.pending.length) {
            const row = await saveIfValid(c, q, cursor.pending.shift(), stats);
            if (row) batch.push(row);
            continue;
        }

        // 2) This query has no more pages: move to the next query.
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

// Duplicate and quality filters, then save. Returns the saved row or null.
async function saveIfValid(c, query, place, stats) {
    if (await getLeadByPlace(c.id, place.place_id)) {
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
    const inserted = await db.get(
        `INSERT INTO leads (campaign_id, place_id, name, address, website, phone, whatsapp_phone, rating, review_count, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'new')
     ON CONFLICT (campaign_id, place_id) DO NOTHING
     RETURNING id`,
        [
            c.id,
            place.place_id,
            place.name,
            place.address,
            place.website,
            phone,
            phone ? phone.replace(/\D/g, '') : null,
            place.rating,
            place.review_count,
        ]
    );
    if (!inserted) {
        stats.dupes++;
        return null;
    }
    stats.saved++;
    return getLead(inserted.id);
}

async function processLead(c, row, run) {
    try {
        // Step 1: enrich. Stop is checked before each network step.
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

            await db.run(`UPDATE leads SET website=$1, emails=$2, summary=$3, status='enriched' WHERE id=$4`, [
                website || row.website || null,
                JSON.stringify(site.emails),
                site.summary,
                row.id,
            ]);
            log(c.id, `Enriched ${row.name}: ${site.emails.length} email(s)${website ? '' : ' (no website)'}`);
            row = await getLead(row.id);
        }

        // Step 2: contact gate. No email and no phone means no LLM call.
        if (run.stopRequested) return;
        if (!hasContact(leadOut(row))) {
            await db.run(`UPDATE leads SET status='no_contact' WHERE id=$1`, [row.id]);
            log(c.id, `Skipped drafting for ${row.name} (no email or phone)`);
            return;
        }

        // Step 3: draft, only if an ICP exists and no draft yet.
        if (run.stopRequested) return;
        if (!c.icp || row.email_body) return;

        // Same pipeline as single-lead regeneration: locked prompt, rules, then validation.
        const d = await llm.draftOutreach({ icp: c.icp, campaign: c, lead: row, siteSummary: row.summary || '' });
        await db.run(
            `UPDATE leads SET email_subject=$1, email_body=$2, whatsapp_message=$3, status='drafted' WHERE id=$4`,
            [d.emailSubject, d.emailBody, d.whatsappMessage, row.id]
        );
        log(c.id, `Drafted outreach for ${row.name}${d.warnings.length ? ` (${d.warnings.length} check(s) to review)` : ''}`);
        await sleep(LLM_GAP_MS);
    } catch (e) {
        log(c.id, `Lead "${row.name}" error: ${e.message}`);
        if (row.status === 'new') await db.run(`UPDATE leads SET status='failed' WHERE id=$1`, [row.id]);
    }
}

// ---------- Leads ----------
app.get('/api/leads', wrap(async (req, res) => {
    const { campaign, status } = req.query;
    const where = ['1=1'];
    const params = [];
    if (campaign) {
        params.push(Number(campaign));
        where.push(`campaign_id = $${params.length}`);
    }
    if (status) {
        const list = String(status).split(',').filter((s) => LEAD_STATUSES.includes(s));
        if (list.length) {
            params.push(list);
            where.push(`status = ANY($${params.length}::text[])`);
        }
    }
    const rows = await db.all(`SELECT * FROM leads WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 500`, params);
    res.json(rows.map(leadOut));
}));

app.put('/api/leads/:id', wrap(async (req, res) => {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const b = req.body || {};
    if (b.status && !LEAD_STATUSES.includes(b.status)) return res.status(400).json({ error: 'Invalid status' });
    await db.run(
        `UPDATE leads SET
       email_subject    = COALESCE($1::text, email_subject),
       email_body       = COALESCE($2::text, email_body),
       whatsapp_message = COALESCE($3::text, whatsapp_message),
       status           = COALESCE($4::text, status)
     WHERE id = $5`,
        [b.email_subject ?? null, b.email_body ?? null, b.whatsapp_message ?? null, b.status ?? null, lead.id]
    );
    res.json(leadOut(await getLead(lead.id)));
}));

// Regenerates one lead's draft through the same pipeline as bulk drafting.
app.post('/api/leads/:id/regenerate', wrap(async (req, res) => {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const c = await getCampaign(lead.campaign_id);
    if (!c || !c.icp) {
        return res.status(400).json({ error: 'Run the ICP Analyzer for this campaign before regenerating drafts.' });
    }
    if (mailer.isQueued(lead.id)) {
        return res.status(409).json({ error: 'This email is waiting in the send queue. Wait for it to send first.' });
    }
    if (await emailAlreadySent(lead.id)) {
        return res.status(409).json({ error: 'The email was already sent, so this draft cannot be replaced.' });
    }

    try {
        const d = await llm.draftOutreach({ icp: c.icp, campaign: c, lead, siteSummary: lead.summary || '' });
        await db.run(
            `UPDATE leads SET email_subject=$1, email_body=$2, whatsapp_message=$3,
         status = CASE WHEN status IN ('approved', 'sent') THEN status ELSE 'drafted' END
       WHERE id=$4`,
            [d.emailSubject, d.emailBody, d.whatsappMessage, lead.id]
        );
        log(c.id, `Regenerated draft for ${lead.name}${d.warnings.length ? ` (${d.warnings.length} check(s) to review)` : ''}`);
        res.json({ lead: leadOut(await getLead(lead.id)), warnings: d.warnings });
    } catch (e) {
        log(c.id, `Regenerate failed for ${lead.name}: ${e.message}`);
        res.status(500).json({ error: e.message });
    }
}));

// ---------- Approval Queue ----------
// Returns each lead that still has at least one unsent channel, plus which channels are left.
// A channel is "done" once outreach_logs records it: email with status 'sent', WhatsApp with 'opened' or 'sent'.
app.get('/api/campaigns/:id/queue', wrap(async (req, res) => {
    const campaignId = Number(req.params.id);
    const campaign = await getCampaign(campaignId);
    const leads = await db.all(
        `SELECT * FROM leads WHERE campaign_id = $1 AND status = ANY($2::text[]) ORDER BY id DESC`,
        [campaignId, QUEUE_STATUSES]
    );
    if (!leads.length) return res.json([]);

    const ids = leads.map((l) => l.id);
    const docs = await db.all(
        `SELECT lead_id, channel FROM outreach_logs
     WHERE lead_id = ANY($1::int[])
       AND ((channel = 'email' AND status = 'sent')
         OR (channel = 'whatsapp' AND status IN ('opened', 'sent')))`,
        [ids]
    );
    const done = new Map();
    for (const d of docs) {
        if (!done.has(d.lead_id)) done.set(d.lead_id, new Set());
        done.get(d.lead_id).add(d.channel);
    }

    const rules = effectivePitchRules(campaign);
    const out = [];
    for (const l of leads) {
        const finished = done.get(l.id) || new Set();
        const emails = parse(l.emails, []);
        const emailOpen = emails.length > 0 && !!l.email_body && !finished.has('email');
        const waOpen = !!l.whatsapp_phone && !!l.whatsapp_message && !finished.has('whatsapp');
        if (!emailOpen && !waOpen) continue;
        out.push({
            ...leadOut(l),
            channels: { email: emailOpen, whatsapp: waOpen },
            emailQueued: mailer.isQueued(l.id),
            warnings: findWarnings(
                { emailSubject: l.email_subject, emailBody: l.email_body, whatsappMessage: l.whatsapp_message },
                rules
            ),
        });
    }
    res.json(out);
}));

app.post('/api/leads/:id/send-email', wrap(async (req, res) => {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!lead.email_body) return res.status(400).json({ error: 'No email draft to send' });
    if (!parse(lead.emails, [])[0]) return res.status(400).json({ error: 'No email address on this lead' });
    if (await emailAlreadySent(lead.id)) return res.status(409).json({ error: 'This email was already sent' });

    await db.run(`UPDATE leads SET status='approved' WHERE id=$1 AND status IN ('drafted', 'failed', 'approved')`, [lead.id]);
    const position = mailer.enqueueEmail(lead.id, (m) => log(lead.campaign_id, m));
    res.json({ queued: true, position, dryRun: mailer.isDryRun() });
}));

// Builds the WhatsApp links. Nothing is logged here, so a blocked popup doesn't count as sent.
app.post('/api/leads/:id/whatsapp', wrap(async (req, res) => {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!lead.whatsapp_phone) return res.status(400).json({ error: 'No valid phone number for WhatsApp' });

    const digits = String(lead.whatsapp_phone).replace(/\D/g, '');
    const encoded = encodeURIComponent(lead.whatsapp_message || '');
    res.json({
        links: {
            mobile: `https://wa.me/${digits}?text=${encoded}`,
            desktop: `https://web.whatsapp.com/send?phone=${digits}&text=${encoded}`,
        },
    });
}));

// Called by the browser only after the WhatsApp window opened. Documents the action.
app.post('/api/leads/:id/whatsapp-opened', wrap(async (req, res) => {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const digits = String(lead.whatsapp_phone || '').replace(/\D/g, '');
    await db.run(
        `INSERT INTO outreach_logs (lead_id, channel, status, detail) VALUES ($1, 'whatsapp', 'opened', $2)`,
        [lead.id, `Opened WhatsApp chat for +${digits}`]
    );
    log(lead.campaign_id, `WhatsApp opened for ${lead.name}`);
    res.json({ ok: true });
}));

app.post('/api/leads/:id/skip', wrap(async (req, res) => {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    await db.run(`UPDATE leads SET status='skipped' WHERE id=$1`, [lead.id]);
    res.json({ ok: true });
}));

// ---------- Analytics & config ----------
app.get('/api/campaigns/:id/stats', wrap(async (req, res) => {
    const rows = await db.all(
        'SELECT status, COUNT(*)::int AS n FROM leads WHERE campaign_id = $1 GROUP BY status',
        [req.params.id]
    );
    const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    const history = await db.all(
        `SELECT l.name, ol.channel, ol.status, ol.detail, ol.created_at
     FROM outreach_logs ol
     JOIN leads l ON l.id = ol.lead_id
     WHERE l.campaign_id = $1
     ORDER BY ol.id DESC
     LIMIT 100`,
        [req.params.id]
    );
    res.json({ byStatus, history });
}));

// ---------- Mission Control dashboard (all campaigns, read-only) ----------
// Streaks and "today" use calendar dates in the database session, matching mailerService.sentToday().
const shiftDay = (ymd, delta) => {
    const d = new Date(`${ymd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
};

// Consecutive sent days ending today or yesterday. A quiet morning does not break the streak.
function streakEndingNear(sentDays, today) {
    const days = new Set(sentDays);
    let cursor = days.has(today) ? today : shiftDay(today, -1);
    let n = 0;
    while (days.has(cursor)) {
        n++;
        cursor = shiftDay(cursor, -1);
    }
    return n;
}

app.get('/api/stats/dashboard', wrap(async (req, res) => {
    const f = await db.get(
        `SELECT
           (SELECT COUNT(*)::int FROM leads) AS discovered,
           (SELECT COUNT(*)::int FROM leads WHERE email_body IS NOT NULL OR whatsapp_message IS NOT NULL) AS drafted,
           (SELECT COUNT(DISTINCT lead_id)::int FROM outreach_logs WHERE channel = 'email' AND status = 'sent') AS sent,
           (SELECT COUNT(DISTINCT lead_id)::int FROM outreach_logs WHERE channel = 'email_followup' AND status = 'sent') AS followups,
           (SELECT COUNT(*)::int FROM leads WHERE status = 'replied') AS replied`
    );
    const today = await db.get('SELECT CURRENT_DATE::text AS today');
    const sentDays = await db.all(
        `SELECT DISTINCT created_at::date::text AS day FROM outreach_logs WHERE status = 'sent'`
    );
    const todaySent = await db.get(
        `SELECT COUNT(*)::int AS c FROM outreach_logs
         WHERE channel IN ('email', 'email_followup') AND status = 'sent' AND created_at::date = CURRENT_DATE`
    );
    const feed = await db.all(
        `SELECT ol.id, l.name AS "leadName", ol.channel, ol.status, ol.detail,
                ol.followup_step AS "followupStep", ol.created_at AS "createdAt"
         FROM outreach_logs ol
         LEFT JOIN leads l ON l.id = ol.lead_id
         ORDER BY ol.created_at DESC, ol.id DESC
         LIMIT 15`
    );
    res.json({
        funnel: {
            discovered: f.discovered,
            drafted: f.drafted,
            sent: f.sent,
            followups: f.followups,
            replied: f.replied,
        },
        streakDays: streakEndingNear(sentDays.map((r) => r.day), today.today),
        todaySent: todaySent.c,
        feed,
    });
}));

app.get('/api/config', wrap(async (req, res) => {
    res.json({
        dryRun: mailer.isDryRun(),
        dailyLimit: Number(process.env.DAILY_EMAIL_LIMIT || 25),
        sentToday: await mailer.sentToday(),
        llmProviders: llm.availableProviders(),
        placesConfigured: !!(process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_PLACES_API_KEY),
        smtpConfigured: !!process.env.SMTP_HOST,
        serperConfigured: Object.keys(process.env).some((k) => /^SERPER_API_KEY(_\d+)?$/.test(k) && process.env[k]),
        maxLeadsPerRun: MAX_LEADS_PER_RUN,
        mail: mailer.mailStatus(),
        database: 'postgres',
        defaultPitchRules: DEFAULT_PITCH_RULES,
        pitchRulesMaxLength: MAX_PITCH_RULES,
        cronConfigured: !!process.env.CRON_SECRET,
        autopilotGlobalDailyCap: Math.max(1, Number(process.env.AUTOPILOT_GLOBAL_DAILY_CAP || 25)),
    });
}));

// ---------- Health and cron ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Compares the secret in constant time. Returns false when CRON_SECRET is not set.
function cronAuthorized(req) {
    const expected = process.env.CRON_SECRET || '';
    if (!expected) return false;
    const given = req.headers['x-cron-secret'] || req.query.secret;
    if (typeof given !== 'string' || !given) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/api/cron/run', wrap(async (req, res) => {
    if (!cronAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
    const summary = await autopilot.runAutopilotCycle();
    res.json(summary);
}));

// Final error handler. Must come after all routes.
app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({ error: err.message });
});

// Tables must exist before the server accepts requests.
async function start() {
    await db.init();
    app.listen(PORT, HOST, () => {
        console.log(`PrimeReach running on port ${PORT} (bound to ${HOST})`);
        console.log(`Mode: ${mailer.isDryRun() ? 'DRY RUN (no emails sent)' : 'LIVE'}`);
    });
}

start().catch((err) => {
    console.error('[startup] failed:', err.message);
    process.exit(1);
});