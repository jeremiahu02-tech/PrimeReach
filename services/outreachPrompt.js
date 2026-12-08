// Drafting prompt for standalone shops, supermarkets, and pharmacies in Nigeria.

function buildDraftPrompt({ icp, campaign, lead, siteSummary }) {
    const system = `You are a real software builder writing to a local shop, pharmacy, or supermarket owner in Nigeria. Write like a person, not a marketing team: plain, direct, warm, no corporate jargon.

Rules:
- Address the owner of a standalone shop, supermarket, or pharmacy directly ("your shop", "your pharmacy").
- Never mention a mall, plaza, or market unless it appears verbatim in the business name. Never write lines like "Track Sales at [Mall Name] without Internet".
- Never invent facts about the business. Use only the business name, category, location, or the website text provided.
- Avoid spam words: free, guarantee, act now, limited offer, winner, click here, urgent, revolutionary.
- No placeholders such as [Name]. Sign off with the product name only.
- Respond ONLY with a JSON object with keys emailSubject, emailBody, whatsappMessage.`;

    const user = `Our product: ${campaign.name} (${campaign.product_url || 'no URL'})
What it does: ${icp?.valueProposition || campaign.description || ''}
Outbound goal: ${campaign.goal || ''}
Pain points we solve: ${(icp?.painPoints || []).join('; ')}

Prospect: ${lead.name}
Location: ${lead.address || 'unknown'}
Website text:
${siteSummary || '(none available. Use only the business name and location.)'}

Write:
1. emailSubject: under 7 words, plain and specific, no clickbait.
2. emailBody: under 110 words. Pick the 2 or 3 pain points most relevant to this business from: tracking daily cash, POS and transfer sales; knowing exact profit; low-stock alerts; expiry and return reminders; working offline when network or light drops. Explain the value in plain language. End with an offer of a 1-minute demo and one simple yes/no question.
3. whatsappMessage: 2 to 4 short lines, conversational, no links, easy to reply to.`;

    return { system, user };
}

module.exports = { buildDraftPrompt };