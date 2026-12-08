const $ = (s) => document.querySelector(s);
const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let campaigns = [];
let cur = null;
let runningNow = false;   // server-confirmed state for the selected campaign
let prevRunning = false;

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
            b.onclick = () => startDiscovery([qs[b.dataset.q]]);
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
    document.querySelectorAll('button[data-q]').forEach((b) => (b.disabled = on));
}

$('#campaignSelect').onchange = (e) => selectCampaign(e.target.value);
$('#btnNewCampaign').onclick = () => {
    cur = null;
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
        renderCampaign();
        renderQueries();
    }, 'ICP and queries saved');

// ---------- Lead Finder ----------
async function startDiscovery(queries) {
    if (!cur) return;
    setRunning(true); // optimistic; pollLogs corrects this from the server
    await run(async () => {
        await api(`/api/campaigns/${cur.id}/discover`, { method: 'POST', body: { queries } });
        toast(`Discovery started for ${queries.length} queue(s)`);
    });
    pollLogs();
}

$('#btnRunAll').onclick = () => cur && startDiscovery(cur.queries);

$('#stopDiscoveryBtn').onclick = async () => {
    if (!cur) return;
    $('#stopDiscoveryBtn').disabled = true;
    await run(async () => {
        await api(`/api/campaigns/${cur.id}/discovery/stop`, { method: 'POST' });
        toast('Stopping after the current step…');
    });
    pollLogs();
};

async function pollLogs() {
    if (!cur) return;
    const campaignAtStart = cur.id;
    const r = await api(`/api/campaigns/${campaignAtStart}/logs`).catch(() => null);
    if (!r || !cur || cur.id !== campaignAtStart) return;

    const pre = $('#logs');
    const nearBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent = r.lines.join('\n');
    if (nearBottom) pre.scrollTop = pre.scrollHeight;

    setRunning(r.running);
    // Refresh leads while a run is active, and once more when it ends.
    if ((r.running || prevRunning) && activeTab() === 'finder') loadLeads();
    prevRunning = r.running;
}

async function loadLeads() {
    if (!cur) return;
    const leads = await api(`/api/leads?campaign=${cur.id}`);
    $('#leadRows').innerHTML =
        leads
            .map((l) => {
                const web = l.website
                    ? `<a href="${esc(l.website)}" target="_blank" rel="noopener">${esc(l.website.replace(/^https?:\/\//, '').slice(0, 30))}</a>`
                    : '—';
                return `<tr>
          <td><strong>${esc(l.name)}</strong><br><span class="hint">${esc(l.address)}</span></td>
          <td>${web}</td>
          <td>${l.emails.length ? esc(l.emails[0]) : '—'}</td>
          <td>${esc(l.phone || '—')}</td>
          <td><span class="status ${esc(l.status)}">${esc(l.status)}</span></td>
        </tr>`;
            })
            .join('') || '<tr><td colspan="5" class="hint">No leads yet.</td></tr>';
}

setInterval(() => {
    if (cur) pollLogs();
}, 2000);

// ---------- Approval Queue ----------
async function loadQueue() {
    if (!cur) return;
    const leads = await api(`/api/leads?campaign=${cur.id}&status=drafted,approved`);
    const box = $('#queue');
    if (!leads.length) {
        box.innerHTML = '<p class="hint">Nothing waiting for review. Run discovery to generate drafts.</p>';
        return;
    }
    box.innerHTML = leads
        .map(
            (l) => `
    <div class="card" data-card="${l.id}">
      <div class="meta"><strong>${esc(l.name)}</strong> · ${esc(l.emails[0] || 'no email')} · ${esc(l.phone || 'no phone')}</div>
      <label>Subject <input class="subj" value="${esc(l.email_subject)}" /></label>
      <label>Email body <textarea class="body" rows="6">${esc(l.email_body)}</textarea></label>
      <label>WhatsApp message <textarea class="wa" rows="3">${esc(l.whatsapp_message)}</textarea></label>
      <div class="actions">
        <button class="primary" data-act="email" ${l.emails.length ? '' : 'disabled title="No email found"'}>Approve &amp; Send Email</button>
        <button class="ok" data-act="wa" ${l.whatsapp_message && l.phone ? '' : 'disabled title="No phone number"'}>Open WhatsApp</button>
        <button class="danger" data-act="skip">Skip</button>
      </div>
    </div>`
        )
        .join('');

    box.querySelectorAll('[data-act]').forEach((btn) => {
        btn.onclick = () => queueAction(btn.closest('[data-card]').dataset.card, btn.dataset.act, btn);
    });
}

async function queueAction(id, action, btn) {
    const card = document.querySelector(`[data-card="${id}"]`);
    const edits = {
        email_subject: card.querySelector('.subj').value,
        email_body: card.querySelector('.body').value,
        whatsapp_message: card.querySelector('.wa').value,
    };

    if (action === 'skip') {
        await run(() => api(`/api/leads/${id}/skip`, { method: 'POST' }), 'Skipped');
        return loadQueue();
    }

    // Open a blank tab synchronously so popup blockers allow it.
    let waWindow = null;
    if (action === 'wa') waWindow = window.open('', '_blank');

    btn.disabled = true;
    await run(async () => {
        await api(`/api/leads/${id}`, { method: 'PUT', body: edits });
        if (action === 'email') {
            const r = await api(`/api/leads/${id}/send-email`, { method: 'POST' });
            toast(r.dryRun ? 'Dry run: simulated send queued' : `Email queued (position ${r.position})`);
            loadQueue();
        } else if (action === 'wa') {
            const r = await api(`/api/leads/${id}/whatsapp`, { method: 'POST' });
            if (waWindow) waWindow.location.href = r.link;
            toast('WhatsApp opened. Press send there.');
            loadQueue();
        }
    });
    if (waWindow && waWindow.location.href === 'about:blank') waWindow.close();
    btn.disabled = false;
}

// ---------- Analytics ----------
async function loadStats() {
    if (!cur) return;
    const s = await api(`/api/campaigns/${cur.id}/stats`);
    const order = ['new', 'enriched', 'drafted', 'approved', 'sent', 'failed', 'replied', 'skipped'];
    $('#statCards').innerHTML = order
        .map((k) => `<div class="stat"><div class="n">${s.byStatus[k] || 0}</div><div class="l">${k}</div></div>`)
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