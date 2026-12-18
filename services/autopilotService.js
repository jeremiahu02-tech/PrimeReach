// Autopilot: optional background discovery, initial sends, and follow-ups.
// Runs only when POST /api/cron/run is called. Manual workflows never import this file.
const db = require('../db/database');
const places = require('./placesService');
const scraper = require('./scraperService');
const llm = require('./llmService');
const mailer = require('./mailerService');
const { isScrapableWebsite, checkPlace, hasContact } = require('./leadFilters');

const LLM_GAP_MS = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultLog = (msg) => console.log(`[autopilot] ${msg}`);
const parse = (s, fallback) => {
    try {
        return s ? JSON.parse(s) : fallback;
    } catch {
        return fallback;
    }
};
const parseEmails = (lead) => parse(lead.emails, []);

// In-memory state. A restart resets these. Dedupe on place_id keeps results correct anyway.
let isRunning = false;
const queryCursor = new Map(); // campaign id -> index of the next query to search
const pageState = new Map();   // "campaignId:queryIndex" -> next Places page token (absent = page 1)

const clampCap = (v) => {
    const n = Number(v);
    return Number.isInteger(n) ? Math.min(50, Math.max(1, n)) : 15;
};
const globalCap = () => Math.max(1, Number(process.env.AUTOPILOT_GLOBAL_DAILY_CAP || 25));
const leadsPerRun = () => Math.min(10, Math.max(5, Number(process.env.AUTOPILOT_LEADS_PER_RUN || 5)));

function emptySummary() {
    return { discovered: 0, drafted: 0, sentInitial: 0, sentFollowups: 0, skipped: 0, errors: [] };
}

function mapCampaign(row) {
    return { ...row, icp: parse(row.icp_json, null), queries: parse(row.queries_json, []) };
}

// Sends already logged today (initial and follow-ups), optionally for one campaign.
async function sendsToday(campaignId = null) {
    const r = campaignId
        ? await db.get(
            `SELECT COUNT(*)::int AS c FROM outreach_logs ol JOIN leads l ON l.id = ol.lead_id
             WHERE l.campaign_id = $1 AND ol.channel IN ('email', 'email_followup') AND ol.status = 'sent'
               AND ol.created_at::date = CURRENT_DATE`,
            [campaignId]
        )
        : await db.get(
            `SELECT COUNT(*)::int AS c FROM outreach_logs
             WHERE channel IN ('email', 'email_followup') AND status = 'sent' AND created_at::date = CURRENT_DATE`
        );
    return r ? r.c : 0;
}

// Caps count sends already logged plus jobs queued earlier in this cycle.
async function remaining(campaign, queued) {
    const campaignUsed = (await sendsToday(campaign.id)) + (queued.campaign.get(campaign.id) || 0);
    const globalUsed = (await sendsToday()) + queued.global;
    return {
        campaignLeft: clampCap(campaign.daily_email_cap) - campaignUsed,
        globalLeft: globalCap() - globalUsed,
    };
}

function noteQueued(campaign, queued) {
    queued.global++;
    queued.campaign.set(campaign.id, (queued.campaign.get(campaign.id) || 0) + 1);
}

// Saves a discovered place if it is new and passes the same filters as manual discovery.
async function saveNewLead(c, query, place, summary) {
    const existing = await db.get('SELECT id FROM leads WHERE campaign_id = $1 AND place_id = $2', [c.id, place.place_id]);
    if (existing) {
        summary.skipped++;
        return null;
    }

    const check = checkPlace(place, { region: c.region, query });
    if (!check.ok) {
        summary.skipped++;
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
        summary.skipped++;
        return null;
    }
    summary.discovered++;
    return db.get('SELECT * FROM leads WHERE id = $1', [inserted.id]);
}

// Enrich, check contact, draft, then send the initial email only when it is safe to.
async function processNewLead(c, lead, summary, queued, log) {
    let website = lead.website && isScrapableWebsite(lead.website) ? lead.website : null;
    if (!website) {
        const found = await scraper.findWebsiteViaSearch(lead.name, lead.address);
        if (found && isScrapableWebsite(found)) website = found;
    }
    let site = { summary: '', emails: [] };
    if (website) site = await scraper.enrichWebsite(website);

    await db.run(`UPDATE leads SET website = $1, emails = $2, summary = $3, status = 'enriched' WHERE id = $4`, [
        website || lead.website || null,
        JSON.stringify(site.emails),
        site.summary,
        lead.id,
    ]);

    if (!hasContact({ emails: site.emails, phone: lead.phone })) {
        await db.run(`UPDATE leads SET status = 'no_contact' WHERE id = $1`, [lead.id]);
        summary.skipped++;
        return;
    }

    // Same pipeline as manual drafting: locked prompt, pitch rules, then validation.
    const d = await llm.draftOutreach({ icp: c.icp, campaign: c, lead, siteSummary: site.summary });
    await db.run(
        `UPDATE leads SET email_subject = $1, email_body = $2, whatsapp_message = $3, status = 'drafted' WHERE id = $4`,
        [d.emailSubject, d.emailBody, d.whatsappMessage, lead.id]
    );
    summary.drafted++;

    // WhatsApp-only leads stay in the Approval Queue for manual wa.me sending.
    const to = site.emails[0];
    if (!to || !d.emailBody) return;

    // Drafts with missing links or phrases stay in the queue for review.
    if (d.warnings.length) {
        summary.skipped++;
        log(`Held for review: ${lead.name} (${d.warnings.length} check(s) to review)`);
        return;
    }

    const left = await remaining(c, queued);
    if (left.campaignLeft <= 0 || left.globalLeft <= 0) {
        summary.skipped++;
        log(`Daily cap reached. ${lead.name} stays in the queue.`);
        return;
    }

    await db.run(`UPDATE leads SET status = 'approved' WHERE id = $1`, [lead.id]);
    mailer.enqueueEmail(lead.id, log);
    noteQueued(c, queued);
    summary.sentInitial++;
}

async function discoverFor(c, summary, queued, log) {
    if (!c.icp || !c.queries.length) {
        summary.errors.push(`${c.name}: run the ICP Analyzer and save search queries first`);
        return;
    }
    if (!places.hasPlacesKey()) {
        summary.errors.push('GOOGLE_MAPS_API_KEY is not set, so discovery was skipped');
        return;
    }

    const target = leadsPerRun();
    const found = [];
    let idx = queryCursor.get(c.id) || 0;
    let searches = 0;

    // At most two Places calls per campaign per cycle, to protect API credits.
    while (found.length < target && searches < Math.min(2, c.queries.length)) {
        const qi = idx % c.queries.length;
        const q = c.queries[qi];
        const key = `${c.id}:${qi}`;
        const token = pageState.get(key) || null;
        searches++;
        try {
            const page = await places.searchPage(q, token);
            pageState.set(key, page.nextPageToken || null);
            for (const place of page.places) {
                if (found.length >= target) break;
                const row = await saveNewLead(c, q, place, summary);
                if (row) found.push(row);
            }
            if (!page.nextPageToken) idx = qi + 1; // this query has no more pages: move on
        } catch (e) {
            summary.errors.push(`${c.name}: search "${q}" failed: ${e.message}`);
            pageState.delete(key);
            idx = qi + 1;
        }
    }
    queryCursor.set(c.id, idx % c.queries.length);

    for (const row of found) {
        try {
            await processNewLead(c, row, summary, queued, log);
        } catch (e) {
            summary.errors.push(`${row.name}: ${e.message}`);
        }
        await sleep(LLM_GAP_MS);
    }
}

// Day 3 bump (step 1) and Day 7 final check-in (step 2) for sent emails that are due.
async function runFollowups(summary, queued, log) {
    const due = await db.all(
        `SELECT ol.id AS log_id, ol.lead_id, ol.followup_step
         FROM outreach_logs ol
         JOIN leads l ON l.id = ol.lead_id
         JOIN campaigns c ON c.id = l.campaign_id
         WHERE ol.channel = 'email' AND ol.status = 'sent'
           AND ol.followup_step < 2
           AND ol.next_followup_at IS NOT NULL AND ol.next_followup_at <= NOW()
           AND c.followup_enabled = true
           AND l.status NOT IN ('replied', 'skipped', 'failed')
         ORDER BY ol.next_followup_at
         LIMIT 50`
    );

    for (const d of due) {
        if (mailer.isFollowupQueued(d.log_id)) continue;

        const lead = await db.get('SELECT * FROM leads WHERE id = $1', [d.lead_id]);
        if (!lead || !parseEmails(lead)[0]) continue;
        const crow = await db.get('SELECT * FROM campaigns WHERE id = $1', [lead.campaign_id]);
        if (!crow) continue;
        const campaign = mapCampaign(crow);

        const left = await remaining(campaign, queued);
        if (left.campaignLeft <= 0 || left.globalLeft <= 0) {
            summary.skipped++;
            continue;
        }

        const step = d.followup_step + 1;
        let draft;
        try {
            draft = await llm.draftFollowup({
                campaign,
                lead,
                step,
                originalSubject: lead.email_subject,
                originalBody: lead.email_body,
            });
        } catch (e) {
            summary.errors.push(`${lead.name}: follow-up draft failed: ${e.message}`);
            continue;
        }
        if (!draft.emailBody) continue;
        if (draft.warnings.length) {
            summary.skipped++;
            log(`Follow-up held for review: ${lead.name}`);
            continue;
        }

        mailer.enqueueFollowup(
            {
                logId: d.log_id,
                leadId: lead.id,
                step,
                subject: `Re: ${lead.email_subject || 'following up'}`,
                body: draft.emailBody,
            },
            log
        );
        noteQueued(campaign, queued);
        summary.sentFollowups++;
        await sleep(LLM_GAP_MS);
    }
}

// One cycle: follow-ups first (they are existing commitments), then discovery for autopilot campaigns.
async function runAutopilotCycle({ log = defaultLog } = {}) {
    const summary = emptySummary();
    if (isRunning) {
        summary.errors.push('A cycle is already running. This request was skipped.');
        return summary;
    }
    isRunning = true;
    const queued = { global: 0, campaign: new Map() };

    try {
        await runFollowups(summary, queued, log);

        const rows = await db.all('SELECT * FROM campaigns WHERE autopilot_enabled = true ORDER BY id');
        for (const row of rows) {
            const c = mapCampaign(row);
            try {
                await discoverFor(c, summary, queued, log);
            } catch (e) {
                summary.errors.push(`${c.name}: ${e.message}`);
            }
        }
    } catch (e) {
        summary.errors.push(e.message);
    } finally {
        isRunning = false;
    }

    log(`Cycle finished: ${JSON.stringify(summary)}`);
    return summary;
}

module.exports = { runAutopilotCycle, isCycleRunning: () => isRunning };