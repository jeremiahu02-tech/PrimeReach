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

async function searchPlaces(textQuery, maxPages = 2, onLog = () => { }, shouldStop = () => false) {
    const apiKey = getPlacesKey();
    if (!apiKey) throw new Error('Set GOOGLE_MAPS_API_KEY (or GOOGLE_PLACES_API_KEY) in .env');

    const results = [];
    let pageToken;

    for (let page = 0; page < maxPages; page++) {
        // Check before every request, including the next page after a token wait.
        if (shouldStop()) {
            onLog('Stop requested. Skipping remaining result pages.');
            break;
        }

        const body = { textQuery, pageSize: 20 };
        if (pageToken) body.pageToken = pageToken;

        try {
            const { data } = await axios.post('https://places.googleapis.com/v1/places:searchText', body, {
                headers: {
                    'Content-Type': 'application/json',
                    'X-Goog-Api-Key': apiKey,
                    'X-Goog-FieldMask': FIELD_MASK,
                },
                timeout: 15000,
            });
            (data.places || []).forEach((p) => results.push(normalize(p)));
            pageToken = data.nextPageToken;
            if (!pageToken) break;
            onLog(`Page ${page + 1} returned ${data.places?.length || 0} places. Fetching next page…`);
            await sleep(2000); // nextPageToken takes a moment to become valid
        } catch (e) {
            const msg = e.response?.data?.error?.message || e.message;
            throw new Error(`Places API: ${String(msg).split(apiKey).join('***')}`);
        }
    }
    return results;
}

module.exports = { searchPlaces, hasPlacesKey };