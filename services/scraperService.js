const axios = require('axios');
const cheerio = require('cheerio');

const UA = 'Mozilla/5.0 (compatible; PrimeReachBot/1.0; polite lead research)';
const JUNK = /\.(png|jpe?g|gif|svg|webp|css|js)$|sentry\.io|wixpress\.com|example\.com|domain\.com|yourdomain|@2x/i;
const AGGREGATORS = /facebook\.|instagram\.|yelp\.|tripadvisor\.|linkedin\.|google\.|twitter\.|x\.com|tiktok\./i;

// ---------- Serper key pool (SERPER_API_KEY_N, plus SERPER_API_KEY) ----------
function buildSerperPool() {
    const numbered = Object.keys(process.env)
        .map((k) => {
            const m = k.match(/^SERPER_API_KEY_(\d+)$/);
            return m ? { n: Number(m[1]), value: (process.env[k] || '').trim() } : null;
        })
        .filter((e) => e && e.value)
        .sort((a, b) => a.n - b.n)
        .map((e) => ({ label: `Serper #${e.n}`, value: e.value }));

    const single = (process.env.SERPER_API_KEY || '').trim();
    if (single) numbered.push({ label: 'Serper #fallback', value: single });

    const seen = new Set();
    return numbered.filter((e) => (seen.has(e.value) ? false : seen.add(e.value)));
}

const serperCooldown = new Map(); // label -> timestamp when usable again
let serperCursor = 0; // round-robin pointer

function serperClassify(err) {
    const status = err.response?.status;
    if (status === 429) return { reason: 'rate limited (429)', cooldownMs: 60_000 };
    if (status === 403) return { reason: 'quota or auth error (403)', cooldownMs: 60 * 60_000 };
    return { reason: status ? `HTTP ${status}` : err.code || 'network error', cooldownMs: 15_000 };
}

// Round-robin across keys; on 403/429 or any error, fail over to the next key.
// Returns the Serper JSON, or null when every key is exhausted or cooling down.
async function serperSearch(query, num = 5) {
    const pool = buildSerperPool();
    if (!pool.length) return null;

    const n = pool.length;
    for (let i = 0; i < n; i++) {
        const idx = (serperCursor + i) % n;
        const entry = pool[idx];
        if ((serperCooldown.get(entry.label) || 0) > Date.now()) continue;

        try {
            const { data } = await axios.post(
                'https://google.serper.dev/search',
                { q: query, num },
                { headers: { 'X-API-KEY': entry.value, 'Content-Type': 'application/json' }, timeout: 8000 }
            );
            serperCursor = (idx + 1) % n;
            console.log(`[serper] ${entry.label} handled query`);
            return data;
        } catch (err) {
            const { reason, cooldownMs } = serperClassify(err);
            serperCooldown.set(entry.label, Date.now() + cooldownMs);
            console.warn(`[serper] ${entry.label} failed: ${reason}. Failing over.`);
        }
    }
    console.warn('[serper] All Serper keys exhausted or cooling down.');
    return null;
}

// ---------- Scraping ----------
function toAbsolute(url) {
    if (!url) return null;
    return /^https?:\/\//i.test(url) ? url : `https://${url}`;
}

async function fetchHtml(url) {
    try {
        const r = await axios.get(toAbsolute(url), {
            timeout: 8000,
            maxContentLength: 2_000_000,
            maxRedirects: 5,
            responseType: 'text',
            headers: { 'User-Agent': UA, Accept: 'text/html' },
            validateStatus: (s) => s < 400,
        });
        return typeof r.data === 'string' ? r.data : null;
    } catch {
        return null;
    }
}

function cleanText(html) {
    const $ = cheerio.load(html);
    $('script, style, noscript, svg, iframe, template').remove();
    return $('body').text().replace(/\s+/g, ' ').trim();
}

function extractEmails(html) {
    const found = new Set();
    const $ = cheerio.load(html);
    $('a[href^="mailto:"]').each((_, a) => {
        found.add($(a).attr('href').slice(7).split('?')[0]);
    });
    (html.match(/[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}/gi) || []).forEach((m) => found.add(m));

    return [...found]
        .map((e) => e.toLowerCase().trim())
        .filter((e) => e.length < 80 && !JUNK.test(e) && !/^(noreply|no-reply|donotreply)@/.test(e));
}

function findContactLinks(html, base) {
    const $ = cheerio.load(html);
    const host = new URL(base).hostname;
    const out = new Set();
    $('a[href]').each((_, a) => {
        const href = $(a).attr('href') || '';
        const text = $(a).text() || '';
        if (/contact|about/i.test(href + ' ' + text)) {
            try {
                const u = new URL(href, base);
                if (u.hostname === host) out.add(u.href.split('#')[0]);
            } catch { }
        }
    });
    if (!out.size) {
        try {
            out.add(new URL('/contact', base).href);
            out.add(new URL('/about', base).href);
        } catch { }
    }
    return [...out].slice(0, 2);
}

async function enrichWebsite(website) {
    const url = toAbsolute(website);
    const home = await fetchHtml(url);
    if (!home) return { summary: '', emails: [] };

    const emails = new Set(extractEmails(home));
    let summary = cleanText(home).slice(0, 2500);

    for (const page of findContactLinks(home, url)) {
        const html = await fetchHtml(page);
        if (!html) continue;
        extractEmails(html).forEach((e) => emails.add(e));
        if (summary.length < 1200) summary = `${summary} ${cleanText(html)}`.slice(0, 2500);
    }
    return { summary, emails: [...emails].slice(0, 5) };
}

// Used when Google returns no website for a business.
async function findWebsiteViaSearch(name, address) {
    const data = await serperSearch(`${name} ${address || ''}`.trim(), 5);
    if (!data) return null;
    const link = (data.organic || []).map((o) => o.link).find((l) => l && !AGGREGATORS.test(l));
    return link || null;
}

// ---------- Contact utilities ----------
// Returns E.164 like "+2348012345678" or null.
function toE164(p) {
    const intl = (p.phone_intl || '').replace(/\D/g, '');
    if (intl.length >= 8) return `+${intl}`;

    const national = (p.phone_national || '').replace(/\D/g, '');
    const cc = (process.env.DEFAULT_COUNTRY_CODE || '').replace(/\D/g, '');
    if (national.length >= 7 && national.startsWith('0') && cc) return `+${cc}${national.slice(1)}`;
    return null;
}

// Digits-only number for wa.me links, with encoded message.
function waLink(e164, message) {
    const digits = String(e164 || '').replace(/\D/g, '');
    if (!digits) return null;
    return `https://wa.me/${digits}?text=${encodeURIComponent(message || '')}`;
}

module.exports = {
    fetchHtml,
    cleanText,
    extractEmails,
    enrichWebsite,
    findWebsiteViaSearch,
    serperSearch,
    toE164,
    waLink,
};