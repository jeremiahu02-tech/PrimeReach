const axios = require('axios');

const FIELD_MASK = [
    'places.id',
    'places.displayName',
    'places.formattedAddress',
    'places.nationalPhoneNumber',
    'places.internationalPhoneNumber',
    'places.websiteUri',
    'places.rating',
    'places.userRatingCount',
    'nextPageToken',
].join(',');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// GOOGLE_MAPS_API_KEY is preferred; GOOGLE_PLACES_API_KEY is the fallback.
function getPlacesKey() {
    return (process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_PLACES_API_KEY || '').trim();
}

function hasPlacesKey() {
    return !!getPlacesKey();
}

function normalize(p) {
    return {
        place_id: p.id,
        name: p.displayName?.text || 'Unknown business',
        address: p.formattedAddress || '',
        phone_national: p.nationalPhoneNumber || null,
        phone_intl: p.internationalPhoneNumber || null,
        website: p.websiteUri || null,
        rating: p.rating ?? null,
        review_count: p.userRatingCount ?? null,
    };
}

// Fetches exactly ONE page of results. The caller owns pagination, so it can
// stop between pages and resume later from the returned nextPageToken.
// Returns { places, nextPageToken } where nextPageToken is null on the last page.
async function searchPage(textQuery, pageToken = null) {
    const apiKey = getPlacesKey();
    if (!apiKey) throw new Error('Set GOOGLE_MAPS_API_KEY (or GOOGLE_PLACES_API_KEY) in .env');

    const body = { textQuery, pageSize: 20 };
    if (pageToken) {
        body.pageToken = pageToken;
        await sleep(2000); // Google needs a moment before a nextPageToken becomes valid
    }

    try {
        const { data } = await axios.post('https://places.googleapis.com/v1/places:searchText', body, {
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': apiKey,
                'X-Goog-FieldMask': FIELD_MASK,
            },
            timeout: 15000,
        });
        return {
            places: (data.places || []).map(normalize),
            nextPageToken: data.nextPageToken || null,
        };
    } catch (e) {
        const msg = e.response?.data?.error?.message || e.message;
        throw new Error(`Places API: ${String(msg).split(apiKey).join('***')}`);
    }
}

module.exports = { searchPage, hasPlacesKey, getPlacesKey };