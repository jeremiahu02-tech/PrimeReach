const $ = (s) => document.querySelector(s);
const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const WHATSAPP_TAB = 'primereach_whatsapp';
const CHAN_STYLE = 'border-top:1px solid var(--border);padding-top:12px;margin-top:12px';
const WARN_STYLE =
    'display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;font-size:12px;color:var(--warn);' +
    'background:rgba(245,181,70,0.08);border:1px solid rgba(245,181,70,0.35);border-radius:8px;padding:6px 10px;margin:8px 0';
const PITCH_MAX = 1200;
const DEFAULT_TONE = 'direct_founder';
const TONE_KEYS = ['direct_founder', 'friendly_local', 'bold_witty', 'short_note'];

let campaigns = [];
let cur = null;
let runningNow = false;
let prevRunning = false;
let canFindMoreNow = false;
let hasRunNow = false;
let leadFilter = 'all';
let leadCache = [];
let queueLeads = new Map();   // lead id (string) -> queue item
let queueSig = '';            // signature of the last rendered queue, to avoid needless redraws
let queueHasQueued = false;   // true while any email is waiting to send
let freshDraftsPending = false; // set after a regenerate, so the new text is not overwritten by old edits
let defaultPitchRules = '';   // loaded from /api/config
const emailInFlight = new Set();

async function api(path, opts = {}) {
    const res = await fetch(path, {
        ...opts,
        headers: { 'Content-Type': 'application/json' },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
}

function toast(msg, isErr = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast show' + (isErr ? ' err' : '');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.className = 'toast'), 3500);
}

async function run(fn, okMsg) {
    try {
        const r = await fn();
        if (okMsg) toast(okMsg);
        return r;
    } catch (e) {
        toast(e.message, true);
    }
}

// ---------- Tabs ----------
document.querySelectorAll('nav.tabs button').forEach((b) => {
    b.onclick = () => {
        document.querySelectorAll('nav.tabs button').forEach((x) => x.classList.toggle('active', x === b));
        document.querySelectorAll('section.tab').forEach((s) => s.classList.toggle('hidden', s.id !== `tab-${b.dataset.tab}`));
        loadActiveTab(b.dataset.tab);
    };
});

function activeTab() {
    return document.querySelector('nav.tabs button.active').dataset.tab;
}

function loadActiveTab(tab = activeTab()) {
    if (tab === 'finder') loadLeads();
    if (tab === 'queue') loadQueue();
    if (tab === 'analytics') loadStats();
}

// ---------- Config ----------
async function loadConfig() {
    const c = await api('/api/config');
    const badge = $('#modeBadge');
    badge.textContent = c.dryRun ? 'DRY RUN' : 'LIVE SENDING';
    badge.className = 'badge ' + (c.dryRun ? 'dry' : 'live');
    badge.title = `Sent today: ${c.sentToday}/${c.dailyLimit} · LLMs: ${c.llmProviders.join(', ') || 'none'}`;
    defaultPitchRules = c.defaultPitchRules || '';
    renderPitch();
}

// ---------- Campaigns ----------
async function loadCampaigns(keepId) {
    campaigns = await api('/api/campaigns');
    const sel = $('#campaignSelect');
    sel.innerHTML =
        campaigns.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('') || '<option value="">No campaigns yet</option>';
    const pick = campaigns.find((c) => c.id == keepId) || campaigns[0] || null;
    selectCampaign(pick ? pick.id : null);
}

function selectCampaign(id) {
    cur = campaigns.find((c) => c.id == id) || null;
    if (cur) $('#campaignSelect').value = cur.id;
    prevRunning = false;
    runningNow = false;
    canFindMoreNow = false;
    hasRunNow = false;
    leadCache = [];
    queueSig = '';
    renderCampaign();
    renderPitch();
    renderQueries();
    loadActiveTab();
    pollLogs();
}

function renderCampaign() {
    const c = cur || {};
    const icp = c.icp || {};
    $('#cName').value = c.name || '';
    $('#cUrl').value = c.product_url || '';
    $('#cDesc').value = c.description || '';
    $('#cRegion').value = c.region || '';
    $('#cGoal').value = c.goal || '';
    $('#icpValue').value = icp.valueProposition || '';
    $('#icpPain').value = (icp.painPoints || []).join('\n');
    $('#icpPitch').value = icp.pitchAngle || '';
    $('#icpQueries').value = (c.queries || []).join('\n');
    $('#btnAnalyze').disabled = !cur;
    $('#btnSaveIcp').disabled = !cur;
}

// Shows the campaign's saved pitch rules, or the neutral default when blank.
function renderPitch() {
    const saved = (cur?.pitch_rules || '').trim();
    $('#cPitch').value = saved || defaultPitchRules;
    updatePitchCount();
    renderAutomation();
}

// Autopilot toggles and cap load with the selected campaign, or defaults for a new one.
function renderAutomation() {
    $('#cAutopilot').checked = !!cur?.autopilot_enabled;
    $('#cFollowup').checked = !!cur?.followup_enabled;
    $('#cDailyCap').value = cur?.daily_email_cap ?? 15;
    setTone(cur?.tone || DEFAULT_TONE);
}

function updatePitchCount() {
    const len = $('#cPitch').value.length;
    $('#pitchCount').textContent = `${len} / ${PITCH_MAX}`;
    $('#pitchCount').style.color = len >= PITCH_MAX ? 'var(--warn)' : '';
}

// Saves the default as an empty value, so future default improvements still apply.
function pitchForSave() {
    const norm = (s) => String(s || '').replace(/\r\n?/g, '\n').trim();
    const text = norm($('#cPitch').value);
    return text === norm(defaultPitchRules) ? '' : text;
}

function renderQueries() {
    const list = $('#queryList');
    const qs = cur?.queries || [];
    if (!qs.length) {
        list.innerHTML = '<span class="hint">No queries yet. Run the ICP Analyzer on the Campaigns tab first.</span>';
    } else {
        list.innerHTML = qs
            .map((q, i) => `<div class="chip"><span>${esc(q)}</span><button data-q="${i}">Run</button></div>`)
            .join('');
        list.querySelectorAll('button[data-q]').forEach((b) => {
            b.onclick = () => startDiscovery('fresh', [qs[b.dataset.q]]);
        });
    }
    setRunning(runningNow);
}

// Single source of truth for discovery controls.
function setRunning(on) {
    runningNow = on;
    const hasQueries = !!(cur && cur.queries && cur.queries.length);
    $('#btnRunAll').disabled = on || !hasQueries;
    $('#stopDiscoveryBtn').disabled = !on;
    $('#findMoreBtn').disabled = on || !canFindMoreNow;
    document.querySelectorAll('button[data-q]').forEach((b) => (b.disabled = on));
    updateRunSummary();
}

function updateRunSummary() {
    const el = $('#runSummary');
    if (runningNow) el.textContent = 'Discovery is running…';
    else if (!hasRunNow) el.textContent = 'Run a batch to start collecting leads.';
    else if (canFindMoreNow) el.textContent = 'Batch finished. Click Find more for the next batch.';
    else el.textContent = 'All queries exhausted. Run all queries to start over.';
}

$('#campaignSelect').onchange = (e) => selectCampaign(e.target.value);
$('#btnNewCampaign').onclick = () => {
    cur = null;
    canFindMoreNow = false;
    hasRunNow = false;
    setRunning(false);
    renderCampaign();
    renderPitch();
    renderQueries();
    $('#cName').focus();
};

$('#cPitch').oninput = updatePitchCount;

// Tone pills set the hidden cTone field, which is saved with the campaign.
function setTone(key) {
    const tone = TONE_KEYS.includes(key) ? key : DEFAULT_TONE;
    $('#cTone').value = tone;
    document.querySelectorAll('#cTonePills .pill').forEach((p) => {
        const on = p.dataset.tone === tone;
        p.classList.toggle('active', on);
        p.setAttribute('aria-checked', String(on));
    });
}
document.querySelectorAll('#cTonePills .pill').forEach((p) => (p.onclick = () => setTone(p.dataset.tone)));
$('#btnResetPitch').onclick = () => {
    $('#cPitch').value = defaultPitchRules;
    updatePitchCount();
    toast('Pitch rules reset to the default. Save the campaign to keep it.');
};

$('#btnSaveCampaign').onclick = () =>
    run(async () => {
        const body = {
            name: $('#cName').value.trim(),
            product_url: $('#cUrl').value.trim(),
            description: $('#cDesc').value.trim(),
            region: $('#cRegion').value.trim(),
            goal: $('#cGoal').value.trim(),
            pitch_rules: pitchForSave(),
            autopilot_enabled: $('#cAutopilot').checked,
            followup_enabled: $('#cFollowup').checked,
            daily_email_cap: Number($('#cDailyCap').value),
            tone: $('#cTone').value,
        };
        const saved = await api(cur ? `/api/campaigns/${cur.id}` : '/api/campaigns', {
            method: cur ? 'PUT' : 'POST',
            body,
        });
        await loadCampaigns(saved.id);
    }, 'Campaign saved');

$('#btnAnalyze').onclick = async () => {
    if (!cur) return;
    const btn = $('#btnAnalyze');
    btn.disabled = true;
    btn.textContent = 'Analyzing…';
    await run(async () => {
        const updated = await api(`/api/campaigns/${cur.id}/analyze`, { method: 'POST' });
        cur = updated;
        const i = campaigns.findIndex((c) => c.id === updated.id);
        if (i > -1) campaigns[i] = updated;
        renderCampaign();
        renderQueries();
    }, 'ICP generated. Review and save.');
    btn.textContent = 'Run Auto-ICP Analyzer';
    btn.disabled = !cur;
};

$('#btnSaveIcp').onclick = () =>
    run(async () => {
        const lines = (id) => $(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
        const updated = await api(`/api/campaigns/${cur.id}/icp`, {
            method: 'PUT',
            body: {
                valueProposition: $('#icpValue').value.trim(),
                painPoints: lines('#icpPain'),
                pitchAngle: $('#icpPitch').value.trim(),
                queries: lines('#icpQueries'),
            },
        });
        cur = updated;
        const i = campaigns.findIndex((c) => c.id === updated.id);
        if (i > -1) campaigns[i] = updated;
        renderCampaign();
        renderQueries();
    }, 'ICP and queries saved');

// ---------- Lead Finder ----------
async function startDiscovery(mode, queries) {
    if (!cur) return;
    setRunning(true);
    await run(async () => {
        const body = mode === 'fresh' ? { queries } : undefined;
        const endpoint = mode === 'more' ? 'discover/more' : 'discover';
        await api(`/api/campaigns/${cur.id}/${endpoint}`, { method: 'POST', body });
        toast(mode === 'more' ? 'Finding the next batch…' : `Discovery started for ${queries.length} queue(s)`);
    });
    pollLogs();
}

$('#btnRunAll').onclick = () => cur && startDiscovery('fresh', cur.queries);
$('#findMoreBtn').onclick = () => cur && startDiscovery('more');

$('#stopDiscoveryBtn').onclick = async () => {
    if (!cur) return;
    $('#stopDiscoveryBtn').disabled = true;
    appendLocalLog('Stopping discovery after current step...');
    await run(async () => {
        await api(`/api/campaigns/${cur.id}/discovery/stop`, { method: 'POST' });
        toast('Stopping after the current step…');
    });
    pollLogs();
};

function appendLocalLog(line) {
    const pre = $('#logs');
    pre.textContent += (pre.textContent ? '\n' : '') + `[${new Date().toLocaleTimeString()}] ${line}`;
    pre.scrollTop = pre.scrollHeight;
}

async function pollLogs() {
    if (!cur) return;
    const campaignAtStart = cur.id;
    const r = await api(`/api/campaigns/${campaignAtStart}/logs`).catch(() => null);
    if (!r || !cur || cur.id !== campaignAtStart) return;

    const pre = $('#logs');
    const nearBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent = r.lines.join('\n');
    if (nearBottom) pre.scrollTop = pre.scrollHeight;
    $('#logCount').textContent = `${r.lines.length} line${r.lines.length === 1 ? '' : 's'}`;

    hasRunNow = r.hasRun;
    canFindMoreNow = r.canFindMore;
    setRunning(r.running);

    if ((r.running || prevRunning) && activeTab() === 'finder') loadLeads();
    prevRunning = r.running;
}

// ---------- Leads table with contact filter ----------
function statusCell(status) {
    const label = status === 'no_contact' ? 'no contact' : status;
    return `<span class="status ${esc(status)}">${esc(label)}</span>`;
}

function renderLeadRows() {
    const hasContactRow = (l) => l.emails.length > 0 || !!l.phone;
    const rows = leadFilter === 'contact' ? leadCache.filter(hasContactRow) : leadCache;

    $('#leadCount').textContent = leadFilter === 'contact' ? `${rows.length} of ${leadCache.length}` : `${leadCache.length}`;

    $('#leadRows').innerHTML =
        rows
            .map((l) => {
                const muted = l.status === 'no_contact' || l.status === 'skipped' ? ' is-muted' : '';
                const web = l.website
                    ? `<a href="${esc(l.website)}" target="_blank" rel="noopener">${esc(l.website.replace(/^https?:\/\//, '').slice(0, 30))}</a>`
                    : '—';
                return `<tr class="${muted.trim()}">
          <td><strong>${esc(l.name)}</strong><br><span class="hint">${esc(l.address)}</span>${icebreakerHtml(l)}</td>
          <td>${web}</td>
          <td>${l.emails.length ? esc(l.emails[0]) : '—'}</td>
          <td>${esc(l.phone || '—')}</td>
          <td>${statusCell(l.status)}</td>
        </tr>`;
            })
            .join('') ||
        `<tr><td colspan="5" class="hint">${leadFilter === 'contact' ? 'No leads with a contact yet.' : 'No leads yet.'}</td></tr>`;
}

async function loadLeads() {
    if (!cur) return;
    const campaignAtStart = cur.id;
    const leads = await api(`/api/leads?campaign=${campaignAtStart}`).catch(() => null);
    if (!leads || !cur || cur.id !== campaignAtStart) return;
    leadCache = leads;
    renderLeadRows();
}

document.querySelectorAll('.segmented .seg').forEach((b) => {
    b.onclick = () => {
        leadFilter = b.dataset.filter;
        document.querySelectorAll('.segmented .seg').forEach((x) => x.classList.toggle('active', x === b));
        renderLeadRows();
    };
});

setInterval(() => {
    if (cur) pollLogs();
    if (cur && activeTab() === 'queue' && queueHasQueued) loadQueue();
}, 2000);

// ---------- Approval Queue ----------
// Shows only unsent channels. A sent email or opened WhatsApp chat is removed from its
// card, and the card disappears once nothing is left to send.
async function loadQueue() {
    if (!cur) return;
    const campaignAtStart = cur.id;
    const leads = await api(`/api/campaigns/${campaignAtStart}/queue`).catch(() => null);
    if (!leads || !cur || cur.id !== campaignAtStart) return;

    queueLeads = new Map(leads.map((l) => [String(l.id), l]));
    queueHasQueued = leads.some((l) => l.emailQueued);

    const sig = JSON.stringify(
        leads.map((l) => [
            l.id,
            l.channels.email,
            l.channels.whatsapp,
            l.emailQueued,
            emailInFlight.has(String(l.id)),
            l.email_subject,
            l.email_body,
            l.whatsapp_message,
            (l.warnings || []).join('|'),
        ])
    );
    if (sig === queueSig) return;
    queueSig = sig;
    renderQueue(leads);
}

// Keeps unsaved edits in open cards when the queue redraws.
function captureDrafts() {
    const out = {};
    document.querySelectorAll('[data-card]').forEach((card) => {
        const fields = {};
        card.querySelectorAll('.subj, .body, .wa').forEach((el) => (fields[el.className] = el.value));
        out[card.dataset.card] = fields;
    });
    return out;
}

function restoreDrafts(saved) {
    Object.entries(saved).forEach(([id, fields]) => {
        const card = document.querySelector(`[data-card="${id}"]`);
        if (!card) return;
        Object.entries(fields).forEach(([cls, val]) => {
            const el = card.querySelector(`.${cls}`);
            if (el) el.value = val;
        });
    });
}

function renderQueue(leads) {
    const box = $('#queue');
    if (!leads.length) {
        box.innerHTML = '<p class="hint">Nothing waiting for review. Run discovery to generate drafts.</p>';
        return;
    }
    // After a regenerate, show the new draft instead of restoring the old unsaved edits.
    const saved = freshDraftsPending ? null : captureDrafts();
    box.innerHTML = leads.map(cardHtml).join('');
    if (saved) restoreDrafts(saved);
    box.querySelectorAll('[data-act]').forEach((btn) => {
        btn.onclick = () => queueAction(btn.closest('[data-card]').dataset.card, btn.dataset.act, btn);
    });
}

// Amber note listing anything to check before sending (missing link, phrase, or cleaned text).
function warningHtml(l) {
    const w = l.warnings || [];
    if (!w.length) return '';
    return `<div class="warn" title="${esc(w.join('\n'))}" style="${WARN_STYLE}">
        <strong>Check before sending:</strong>
        <span>${w.map((x) => esc(x)).join(' · ')}</span>
      </div>`;
}

// One or two muted lines of the lead's icebreaker. Empty when the lead has none.
function icebreakerHtml(l) {
    const text = String(l.icebreaker || '').trim();
    return text ? `<div class="icebreaker" title="${esc(text)}">${esc(text)}</div>` : '';
}

function cardHtml(l) {
    const id = String(l.id);
    const busy = emailInFlight.has(id);

    let emailBlock = '';
    if (l.channels.email) {
        const label = l.emailQueued ? 'Queued ✓' : busy ? 'Sending…' : 'Approve & Send Email';
        const disabled = l.emailQueued || busy ? 'disabled' : '';
        emailBlock = `
      <div class="chan" style="${CHAN_STYLE}">
        <div class="hint">Email · ${esc(l.emails[0])}</div>
        <label>Subject <input class="subj" value="${esc(l.email_subject)}" /></label>
        <label>Body <textarea class="body" rows="6">${esc(l.email_body)}</textarea></label>
        <div class="actions"><button class="primary" data-act="email" ${disabled}>${label}</button></div>
      </div>`;
    }

    let waBlock = '';
    if (l.channels.whatsapp) {
        waBlock = `
      <div class="chan" style="${CHAN_STYLE}">
        <div class="hint">WhatsApp · +${esc(l.whatsapp_phone)}</div>
        <label>Message <textarea class="wa" rows="3">${esc(l.whatsapp_message)}</textarea></label>
        <div class="actions"><button class="ok" data-act="wa">Open WhatsApp</button></div>
      </div>`;
    }

    const regenDisabled = l.emailQueued || busy ? 'disabled' : '';
    return `
    <div class="card" data-card="${id}">
      <div class="meta"><strong>${esc(l.name)}</strong> · ${esc(l.address || '')}</div>
      ${icebreakerHtml(l)}
      ${warningHtml(l)}
      ${emailBlock}
      ${waBlock}
      <div class="actions">
        <button data-act="regen" ${regenDisabled}>Regenerate draft</button>
        <button class="danger" data-act="skip">Skip lead</button>
      </div>
    </div>`;
}

async function queueAction(id, action, btn) {
    const lead = queueLeads.get(String(id));
    const card = document.querySelector(`[data-card="${id}"]`);
    if (!lead || !card) return;

    if (action === 'skip') {
        await run(() => api(`/api/leads/${id}/skip`, { method: 'POST' }), 'Lead skipped');
        return loadQueue();
    }
    if (action === 'email') return sendEmailAction(id, card, btn);
    if (action === 'wa') return openWhatsAppAction(id, lead, card, btn);
    if (action === 'regen') return regenerateAction(id, btn);
}

// Runs the same drafting pipeline as bulk drafting: locked prompt, pitch rules, then checks.
async function regenerateAction(id, btn) {
    if (!confirm('Regenerate replaces the current email and WhatsApp text with a new draft. Continue?')) return;
    btn.disabled = true;
    btn.textContent = 'Regenerating…';
    try {
        const r = await api(`/api/leads/${id}/regenerate`, { method: 'POST' });
        freshDraftsPending = true;
        const n = (r.warnings || []).length;
        toast(n ? `New draft ready. ${n} check(s) to review.` : 'New draft ready.');
    } catch (e) {
        toast(e.message, true);
    } finally {
        await loadQueue();
        freshDraftsPending = false;
    }
}

async function sendEmailAction(id, card, btn) {
    const key = String(id);
    if (emailInFlight.has(key)) return;
    emailInFlight.add(key);
    btn.disabled = true;
    btn.textContent = 'Sending…';

    try {
        await api(`/api/leads/${id}`, {
            method: 'PUT',
            body: {
                email_subject: card.querySelector('.subj').value,
                email_body: card.querySelector('.body').value,
            },
        });
        const r = await api(`/api/leads/${id}/send-email`, { method: 'POST' });
        toast(r.dryRun ? 'Dry run: simulated send queued' : `Email queued (position ${r.position})`);
    } catch (e) {
        toast(e.message, true);
    } finally {
        emailInFlight.delete(key);
        await loadQueue();
    }
}

async function openWhatsAppAction(id, lead, card, btn) {
    btn.disabled = true;
    try {
        const message = card.querySelector('.wa').value;
        await api(`/api/leads/${id}`, { method: 'PUT', body: { whatsapp_message: message } });
        const r = await api(`/api/leads/${id}/whatsapp`, { method: 'POST' });

        const urls = resolveWhatsAppUrls(r, lead, message);
        if (!urls) throw new Error('No phone number for this lead, so WhatsApp cannot be opened.');

        // Only document the action once the window actually opened.
        if (openWhatsApp(IS_MOBILE ? urls.mobile : urls.desktop)) {
            await api(`/api/leads/${id}/whatsapp-opened`, { method: 'POST' });
            toast('WhatsApp opened. Press send there.');
        }
    } catch (e) {
        toast(e.message, true);
    } finally {
        btn.disabled = false;
        await loadQueue();
    }
}

// ---------- WhatsApp URL resolution ----------
function buildWhatsAppUrls(phone, message) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (!digits) return null;
    const text = encodeURIComponent(message || '');
    return {
        desktop: `https://web.whatsapp.com/send?phone=${digits}&text=${text}`,
        mobile: `https://wa.me/${digits}?text=${text}`,
    };
}

// Accepts { links }, { urls }, or { whatsappUrl }. Falls back to building URLs from the lead.
function resolveWhatsAppUrls(res, lead, message) {
    const urls = res?.links || res?.urls || null;
    if (urls?.desktop || urls?.mobile) {
        return { desktop: urls.desktop || urls.mobile, mobile: urls.mobile || urls.desktop };
    }
    if (typeof res?.whatsappUrl === 'string' && res.whatsappUrl) {
        return { desktop: res.whatsappUrl, mobile: res.whatsappUrl };
    }
    return buildWhatsAppUrls(lead?.whatsapp_phone || lead?.phone, message);
}

// Returns false instead of throwing when the browser blocks the popup.
function openWhatsApp(url) {
    const win = window.open(url, WHATSAPP_TAB);
    if (!win) {
        toast('Popup blocked. Allow popups for this site, then try again.', true);
        return false;
    }
    return true;
}

// ---------- Analytics ----------
async function loadStats() {
    if (!cur) return;
    const s = await api(`/api/campaigns/${cur.id}/stats`);
    const order = ['new', 'enriched', 'drafted', 'approved', 'sent', 'failed', 'replied', 'skipped', 'no_contact'];
    $('#statCards').innerHTML = order
        .map((k) => `<div class="stat"><div class="n">${s.byStatus[k] || 0}</div><div class="l">${k.replace('_', ' ')}</div></div>`)
        .join('');
    $('#historyRows').innerHTML =
        s.history
            .map(
                (h) => `<tr>
          <td>${esc(h.created_at)}</td>
          <td>${esc(h.name)}</td>
          <td>${esc(h.channel)}</td>
          <td><span class="status ${esc(h.status === 'dry_run' ? 'drafted' : h.status)}">${esc(h.status)}</span></td>
          <td>${esc(h.detail || '')}</td>
        </tr>`
            )
            .join('') || '<tr><td colspan="5" class="hint">No outreach yet.</td></tr>';
}

// ---------- Mission Control ----------
// Covers all campaigns. Refreshes every few seconds and redraws the feed only when it changed.
let missionSig = '';
const FUNNEL_STEPS = [
    ['discovered', 'Discovered'],
    ['drafted', 'Drafted'],
    ['sent', 'Sent'],
    ['followups', 'Follow-ups'],
    ['replied', 'Replied'],
];

async function loadMission() {
    const d = await api('/api/stats/dashboard').catch(() => null);
    if (!d) return;
    renderStreak(d.streakDays, d.todaySent);
    renderFunnel(d.funnel);
    renderFeed(d.feed);
}

function renderStreak(days, todaySent) {
    const badge = $('#streakBadge');
    badge.textContent = days > 0 ? `🔥 ${days}-day streak` : 'No streak yet';
    badge.classList.toggle('active', days > 0);
    $('#todaySent').textContent = `${todaySent} sent today`;
}

// Bars are relative to discovered leads, so each stage reads as a share of the top of the funnel.
function renderFunnel(f) {
    const top = Math.max(f.discovered || 0, 1);
    $('#funnel').innerHTML = FUNNEL_STEPS.map(([key, label]) => {
        const n = f[key] || 0;
        const pct = Math.min(100, Math.round((n / top) * 100));
        return `<div class="funnel-step">
          <div class="n">${n}</div>
          <div class="l">${label}</div>
          <div class="bar"><span style="width:${pct}%"></span></div>
        </div>`;
    }).join('');
}

function feedLine(item) {
    const when = new Date(item.createdAt).toLocaleString([], {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
    const channel = item.followupStep > 0 ? `follow-up ${item.followupStep}` : String(item.channel || '').replace(/_/g, ' ');
    const detail = item.detail ? `<span class="hint feed-detail">${esc(item.detail)}</span>` : '';
    const statusClass = item.status === 'dry_run' ? 'drafted' : item.status;
    return `<li class="feed-item">
      <span class="feed-time">${esc(when)}</span>
      <span class="feed-body"><strong>${esc(item.leadName || 'Unknown lead')}</strong> · ${esc(channel)}${detail}</span>
      <span class="status ${esc(statusClass)}">${esc(item.status)}</span>
    </li>`;
}

function renderFeed(items) {
    const sig = JSON.stringify(items.map((i) => [i.id, i.status]));
    if (sig === missionSig) return;
    missionSig = sig;
    $('#feedCount').textContent = `${items.length}`;
    $('#feed').innerHTML =
        items.map(feedLine).join('') ||
        '<li class="hint feed-empty">No actions yet. Send an email or open WhatsApp to see them here.</li>';
}

// ---------- Boot ----------
loadConfig().catch(() => { });
loadMission();
setInterval(loadMission, 5000);
loadCampaigns();