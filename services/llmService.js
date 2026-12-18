const axios = require('axios');
const { buildDraftPrompt, buildFollowupPrompt, validateDraftAgainstRules } = require('./outreachPrompt');

// ---------- Key pool ----------
// Collects PREFIX_KEY_1..N (numbered) plus a single fallback variable.
// Duplicate values are dropped so the same key is never tried twice.
function buildPool(displayName, numberedPrefix, fallbackVar) {
    const re = new RegExp(`^${numberedPrefix}_(\\d+)$`);
    const numbered = Object.keys(process.env)
        .map((k) => {
            const m = k.match(re);
            return m ? { n: Number(m[1]), value: (process.env[k] || '').trim() } : null;
        })
        .filter((e) => e && e.value)
        .sort((a, b) => a.n - b.n)
        .map((e) => ({ label: `${displayName} #${e.n}`, value: e.value }));

    const fallback = (process.env[fallbackVar] || '').trim();
    if (fallback) numbered.push({ label: `${displayName} #fallback`, value: fallback });

    const seen = new Set();
    return numbered.filter((e) => (seen.has(e.value) ? false : seen.add(e.value)));
}

// Replaces every secret in a message so keys never reach the console.
function redact(msg) {
    let out = String(msg);
    for (const k of Object.keys(process.env)) {
        if (/KEY|SECRET|PASS/i.test(k) && process.env[k] && process.env[k].length > 6) {
            out = out.split(process.env[k]).join('***');
        }
    }
    return out;
}

// Per-key cooldown state, keyed by label (never by secret).
const cooldownUntil = new Map();
const cursor = new Map(); // provider id -> next key index to try first

function inCooldown(label) {
    return (cooldownUntil.get(label) || 0) > Date.now();
}

function classify(err) {
    const status = err.response?.status;
    if (status === 429) return { reason: 'rate limited (429)', cooldownMs: 60_000 };
    if (status === 401 || status === 403) return { reason: `auth/quota error (${status})`, cooldownMs: 60 * 60_000 };
    if (status >= 500) return { reason: `server error (${status})`, cooldownMs: 15_000 };
    return { reason: err.code || err.message || 'unknown error', cooldownMs: 10_000 };
}

// ---------- Providers ----------
const PROVIDERS = [
    {
        id: 'groq',
        name: 'Groq',
        pool: () => buildPool('Groq', 'GROQ_KEY', 'GROQ_API_KEY'),
        model: () => process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
        url: 'https://api.groq.com/openai/v1/chat/completions',
    },
    {
        id: 'openrouter',
        name: 'OpenRouter',
        pool: () => buildPool('OpenRouter', 'OPENROUTER_KEY', 'OPENROUTER_API_KEY'),
        model: () => process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct',
        url: 'https://openrouter.ai/api/v1/chat/completions',
    },
    {
        id: 'cerebras',
        name: 'Cerebras',
        pool: () => buildPool('Cerebras', 'CEREBRAS_KEY', 'CEREBRAS_API_KEY'),
        model: () => process.env.CEREBRAS_MODEL || 'llama-3.3-70b',
        url: 'https://api.cerebras.ai/v1/chat/completions',
    },
    {
        id: 'gemini',
        name: 'Gemini',
        pool: () => buildPool('Gemini', 'GEMINI_KEY', 'GEMINI_API_KEY'),
        model: () => process.env.GEMINI_MODEL || 'gemini-1.5-flash',
    },
];

function availableProviders() {
    return PROVIDERS.filter((p) => p.pool().length).map((p) => `${p.name} (${p.pool().length} key${p.pool().length > 1 ? 's' : ''})`);
}

async function callProvider(p, entry, system, user) {
    const model = p.model();

    if (p.id === 'gemini') {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${entry.value}`;
        const { data } = await axios.post(
            url,
            {
                systemInstruction: { parts: [{ text: system }] },
                contents: [{ role: 'user', parts: [{ text: user }] }],
                generationConfig: { responseMimeType: 'application/json', temperature: 0.6 },
            },
            { timeout: 45000 }
        );
        return data.candidates[0].content.parts.map((x) => x.text).join('');
    }

    const headers = { Authorization: `Bearer ${entry.value}` };
    if (p.id === 'openrouter') {
        headers['HTTP-Referer'] = 'http://localhost';
        headers['X-Title'] = 'PrimeReach';
    }
    const { data } = await axios.post(
        p.url,
        {
            model,
            temperature: 0.6,
            response_format: { type: 'json_object' },
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
            ],
        },
        { headers, timeout: 45000 }
    );
    return data.choices[0].message.content;
}

function parseJSON(raw) {
    const clean = String(raw).replace(/```json|```/g, '').trim();
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start === -1 || end === -1) throw new Error('response contained no JSON object');
    return JSON.parse(clean.slice(start, end + 1));
}

// Tries PRIMARY_LLM_PROVIDER first, then the rest. Within each provider, cycles
// through its keys round-robin, cooling down keys that hit 429 or auth/quota errors.
async function completeJSON(system, user) {
    const primary = (process.env.PRIMARY_LLM_PROVIDER || '').toLowerCase();
    const order = [...PROVIDERS].sort((a, b) => (a.id === primary ? -1 : b.id === primary ? 1 : 0));
    const withKeys = order.filter((p) => p.pool().length);
    if (!withKeys.length) throw new Error('No LLM keys set in .env (GROQ_KEY_1, OPENROUTER_KEY_1, CEREBRAS_API_KEY, or GEMINI_API_KEY)');

    let lastErr;
    for (const p of withKeys) {
        const entries = p.pool();
        const n = entries.length;
        const start = cursor.get(p.id) || 0;

        for (let i = 0; i < n; i++) {
            const idx = (start + i) % n;
            const entry = entries[idx];
            if (inCooldown(entry.label)) continue;

            try {
                const result = parseJSON(await callProvider(p, entry, system, user));
                cursor.set(p.id, (idx + 1) % n);
                console.log(`[llm] ${entry.label} handled request (model: ${p.model()})`);
                return result;
            } catch (err) {
                const { reason, cooldownMs } = classify(err);
                cooldownUntil.set(entry.label, Date.now() + cooldownMs);
                lastErr = err;
                console.warn(`[llm] ${entry.label} failed: ${reason}. Rotating to next key.`);
            }
        }
        console.warn(`[llm] ${p.name} has no usable keys right now. Trying next provider.`);
    }
    throw new Error(`All LLM keys failed or are cooling down. Last error: ${redact(lastErr?.message || 'none')}`);
}

async function analyzeICP({ campaign, siteText }) {
    const system =
        'You are a B2B go-to-market strategist. Respond ONLY with a valid JSON object. No prose, no markdown. Never use em-dashes (—), en-dashes (–), double hyphens (--), underscores (_), or bracketed placeholders like [Owner] or [Name].';
    const user = `Product: ${campaign.name}
URL: ${campaign.product_url}
Description: ${campaign.description}
Target region: ${campaign.region}
Outbound goal: ${campaign.goal}
Website text (may be empty):
${siteText || '(unavailable, rely on the description)'}

Return JSON with exactly these keys:
"valueProposition": string, 1-2 sentences, no em-dashes, double hyphens, or underscores.
"targetNiches": array of 3-5 Google Maps search queries combining a business type with the location, e.g. "retail stores in Lagos, Nigeria".
"painPoints": array of 3-5 strings describing prospects' problems this product solves.
"pitchAngle": string, one conversational sentence with no placeholders like [Owner] and no em-dashes (—), double hyphens (--), or underscores (_).`;

    const r = await completeJSON(system, user);
    const cleanText = (s) => String(s || '').replace(/\s*[—–]\s*|--|_/g, ', ').replace(/\s{2,}/g, ' ').trim();

    return {
        valueProposition: cleanText(r.valueProposition),
        targetNiches: (r.targetNiches || []).map(String).filter(Boolean).slice(0, 5),
        painPoints: (r.painPoints || []).map(cleanText).slice(0, 5),
        pitchAngle: cleanText(r.pitchAngle),
    };
}


async function draftOutreach({ icp, campaign, lead, siteSummary }) {
    // Locked system prompt, rules passed in <user_pitch_rules>, then cleaned and checked.
    const { system, user, pitchRules } = buildDraftPrompt({ icp, campaign, lead, siteSummary });

    const r = await completeJSON(system, user);
    const draft = {
        emailSubject: String(r.emailSubject || '').slice(0, 120),
        emailBody: String(r.emailBody || ''),
        whatsappMessage: String(r.whatsappMessage || ''),
    };
    // Returns { emailSubject, emailBody, whatsappMessage, warnings }.
    return validateDraftAgainstRules(draft, pitchRules);
}

// Short follow-up body with the same formatting and link checks as outreach drafts.
async function draftFollowup({ campaign, lead, step, originalSubject, originalBody }) {
    const { system, user, pitchRules } = buildFollowupPrompt({ campaign, lead, step, originalSubject, originalBody });
    const r = await completeJSON(system, user);
    const cleaned = validateDraftAgainstRules(
        { emailSubject: '', emailBody: String(r.emailBody || ''), whatsappMessage: '' },
        pitchRules
    );
    return { emailBody: cleaned.emailBody, warnings: cleaned.warnings };
}

module.exports = { analyzeICP, draftOutreach, draftFollowup, availableProviders };