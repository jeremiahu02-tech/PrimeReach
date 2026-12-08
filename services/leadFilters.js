// Lead quality, location, and noise filters. Runs before a place is saved or drafted.

const NOISE = /\b(shopping mall|mall|international market|market|warehouse|waze|plaza|head ?quarters)\b/i;
const NOISE_EXEMPT = /supermarket|pharmacy|chemist|mini ?mart/i;

// Cities/areas outside the campaign's target. Rejected unless the campaign targets them.
const OTHER_AREAS = ['Lekki', 'Lagos', 'Abuja', 'FCT', 'Ogbomoso', 'Port Harcourt', 'Kano'];

const BLOCKED_HOST = /(^|\.)(waze\.com|facebook\.com|fb\.com|instagram\.com|twitter\.com|x\.com|tiktok\.com|linkedin\.com)$/i;

// Returns true only for real business websites we should scrape.
function isScrapableWebsite(url) {
    if (!url) return false;
    try {
        const u = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
        const host = u.hostname.replace(/^www\./i, '');
        if (BLOCKED_HOST.test(host)) return false;
        if (host === 'maps.google.com' || host.endsWith('goo.gl')) return false;
        if (/(^|\.)google\./i.test(host) && u.pathname.toLowerCase().startsWith('/maps')) return false;
        return true;
    } catch {
        return false;
    }
}

// Checks a normalized place against noise and location rules.
// `region` is the campaign's target location; `query` is the search query that found it.
function checkPlace(place, { region = '', query = '' } = {}) {
    const name = place.name || '';
    const address = place.address || '';

    if (NOISE.test(name) && !NOISE_EXEMPT.test(name)) {
        return { ok: false, reason: 'noise (mall, market, warehouse, or plaza)' };
    }

    const target = `${region} ${query}`.toLowerCase();
    for (const area of OTHER_AREAS) {
        const inAddress = new RegExp(`\\b${area}\\b`, 'i').test(address);
        if (inAddress && !target.includes(area.toLowerCase())) {
            return { ok: false, reason: `out of area (${area})` };
        }
    }
    return { ok: true };
}

// Clean log line for Live progress.
function skipLogLine(place, reason) {
    return `Skipped ${reason}: ${place.name} (${place.address || 'no address'})`;
}

// A lead is contactable if it has at least one email or a phone number.
function hasContact(lead) {
    const emails = Array.isArray(lead.emails) ? lead.emails : [];
    return emails.length > 0 || !!lead.phone;
}

module.exports = { isScrapableWebsite, checkPlace, skipLogLine, hasContact };