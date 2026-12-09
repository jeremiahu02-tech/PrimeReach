const $ = (s) => document.querySelector(s);
const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const WHATSAPP_TAB = 'primereach_whatsapp'; // one named tab, reused across leads

let campaigns = [];
let cur = null;
let runningNow = false;
let prevRunning = false;
let canFindMoreNow = false;
let hasRunNow = false;
let leadFilter = 'all';   // 'all' | 'contact'
let leadCache = [];
let queueLeads = new Map(); // lead id (string) -> lead, for the current approval queue
const emailInFlight = new Set(); // lead ids with an email request currently underway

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
    renderCampaign();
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
    renderQueries();
    $('#cName').focus();
};

$('#btnSaveCampaign').onclick = () =>
    run(async () => {
        const body = {
            name: $('#cName').value.trim(),
            product_url: $('#cUrl').value.trim(),
            description: $('#cDesc').value.trim(),
            region: $('#cRegion').value.trim(),
            goal: $('#cGoal').value.trim(),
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

// ---------- Lead Finder: start, stop, find more ----------
// mode 'fresh' starts from query 1 and page 1. 'more' resumes from the server's saved cursor.
async function startDiscovery(mode, queries) {
    if (!cur) return;
    setRunning(true); // optimistic; pollLogs corrects this from the server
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

// Shows a line in Live progress immediately, before the server confirms.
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

    // Refresh leads while a run is active, and once more when it ends.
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
          <td><strong>${esc(l.name)}</strong><br><span class="hint">${esc(l.address)}</span></td>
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
}, 2000);

// ---------- Approval Queue ----------
async function loadQueue() {
    if (!cur) return;
    const leads = await api(`/api/leads?campaign=${cur.id}&status=drafted,approved`);
    queueLeads = new Map(leads.map((l) => [String(l.id), l]));
    const box = $('#queue');
    if (!leads.length) {
        box.innerHTML = '<p class="hint">Nothing waiting for review. Run discovery to generate drafts.</p>';
        return;
    }
    box.innerHTML = leads
        .map((l) => {
            const noEmail = !l.emails.length;
            const queued = l.status === 'approved';
            const emailLabel = queued ? 'Queued ✓' : 'Approve &amp; Send Email';
            const emailAttrs = noEmail
                ? 'disabled title="No email found"'
                : queued
                    ? 'disabled title="Already in the send queue"'
                    : '';
            return `
    <div class="card" data-card="${l.id}">
      <div class="meta"><strong>${esc(l.name)}</strong> · ${esc(l.emails[0] || 'no email')} · ${esc(l.phone || 'no phone')}</div>
      <label>Subject <input class="subj" value="${esc(l.email_subject)}" /></label>
      <label>Email body <textarea class="body" rows="6">${esc(l.email_body)}</textarea></label>
      <label>WhatsApp message <textarea class="wa" rows="3">${esc(l.whatsapp_message)}</textarea></label>
      <div class="actions">
        <button class="primary" data-act="email" data-no-email="${noEmail ? 1 : 0}" ${emailAttrs}>${emailLabel}</button>
        <button class="ok" data-act="wa" ${l.whatsapp_message && (l.whatsapp_phone || l.phone) ? '' : 'disabled title="No phone number"'}>Open WhatsApp</button>
        <button class="danger" data-act="skip">Skip</button>
      </div>
    </div>`;
        })
        .join('');

    box.querySelectorAll('[data-act]').forEach((btn) => {
        btn.onclick = () => queueAction(btn.closest('[data-card]').dataset.card, btn.dataset.act, btn);
    });
}

// Email button states: idle (clickable), sending (in flight), queued (waiting on the server).
function setEmailButton(btn, state) {
    const noEmail = btn.dataset.noEmail === '1';
    if (state === 'sending') {
        btn.textContent = 'Sending…';
        btn.disabled = true;
    } else if (state === 'queued') {
        btn.textContent = 'Queued ✓';
        btn.disabled = true;
    } else {
        btn.textContent = 'Approve & Send Email';
        btn.disabled = noEmail;
    }
}

// ---------- WhatsApp URL resolution ----------
// Builds both URLs from a phone number and message. Digits only, country code kept.
function buildWhatsAppUrls(phone, message) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (!digits) return null;
    const text = encodeURIComponent(message || '');
    return {
        desktop: `https://web.whatsapp.com/send?phone=${digits}&text=${text}`,
        mobile: `https://wa.me/${digits}?text=${text}`,
    };
}

// Accepts any of the response shapes the server might return:
//   { urls: { desktop, mobile } }   { links: { desktop, mobile } }   { whatsappUrl }
// If none is present, rebuilds the URLs from the lead's phone and the edited message.
function resolveWhatsAppUrls(res, lead, message) {
    const urls = res?.urls || res?.links || null;
    if (urls?.desktop || urls?.mobile) {
        return { desktop: urls.desktop || urls.mobile, mobile: urls.mobile || urls.desktop };
    }
    if (typeof res?.whatsappUrl === 'string' && res.whatsappUrl) {
        return { desktop: res.whatsappUrl, mobile: res.whatsappUrl };
    }
    return buildWhatsAppUrls(lead?.whatsapp_phone || lead?.phone, message);
}

// Opens the chat in the persistent named tab. Returns false (instead of throwing) if blocked.
function openWhatsApp(url) {
    const win = window.open(url, WHATSAPP_TAB);
    if (!win) {
        toast('Popup blocked. Allow popups for this site, then try again.', true);
        return false;
    }
    return true;
}

// ---------- Queue actions ----------
async function queueAction(id, action, btn) {
    const card = document.querySelector(`[data-card="${id}"]`);
    const lead = queueLeads.get(String(id));
    const edits = {
        email_subject: card.querySelector('.subj').value,
        email_body: card.querySelector('.body').value,
        whatsapp_message: card.querySelector('.wa').value,
    };

    if (action === 'skip') {
        await run(() => api(`/api/leads/${id}/skip`, { method: 'POST' }), 'Skipped');
        return loadQueue();
    }

    if (action === 'email') {
        // Block repeat clicks before the request even starts.
        if (emailInFlight.has(String(id))) return;
        emailInFlight.add(String(id));
        setEmailButton(btn, 'sending');

        let queued = false;
        try {
            await api(`/api/leads/${id}`, { method: 'PUT', body: edits });
            const r = await api(`/api/leads/${id}/send-email`, { method: 'POST' });
            queued = true;
            toast(r.dryRun ? 'Dry run: simulated send queued' : `Email queued (position ${r.position})`);
        } catch (e) {
            toast(e.message, true);
        } finally {
            emailInFlight.delete(String(id));
            if (queued) {
                setEmailButton(btn, 'queued');
                loadQueue(); // the server now reports this lead as approved, which keeps it Queued
            } else {
                setEmailButton(btn, 'idle'); // failed: let the user retry cleanly
            }
        }
        return;
    }

    if (action === 'wa') {
        btn.disabled = true;
        await run(async () => {
            // Save inline edits first, so the WhatsApp link uses the latest message.
            await api(`/api/leads/${id}`, { method: 'PUT', body: edits });
            const r = await api(`/api/leads/${id}/whatsapp`, { method: 'POST' });
            const urls = resolveWhatsAppUrls(r, lead, edits.whatsapp_message);
            if (!urls) throw new Error('No phone number for this lead, so WhatsApp cannot be opened.');
            const url = IS_MOBILE ? urls.mobile : urls.desktop;
            if (openWhatsApp(url)) toast('WhatsApp opened. Press send there.');
            loadQueue();
        });
        btn.disabled = false;
    }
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

// ---------- Boot ----------
loadConfig().catch(() => { });
loadCampaigns();