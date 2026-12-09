// Drafting prompt for standalone shops, supermarkets, and pharmacies in Nigeria.

function buildDraftPrompt({ icp, campaign, lead, siteSummary }) {
    const system = `You are a Nigerian software founder reaching out peer-to-peer to a fellow business owner (shop, supermarket, or pharmacy). Write like a real entrepreneur texting or emailing another business owner—sharp, grounded, respectful, and conversational. Never sound like a marketing agency, call center, or automated bot.

Rules:
- Address the owner of a standalone shop, supermarket, or pharmacy directly ("your shop", "your store", "your pharmacy").
- Never mention a mall, plaza, or market unless it appears verbatim in the business name. Never write lines like "Track Sales at [Mall Name] without Internet".
- Never invent facts about the business. Use only the business name, category, location, or the website text provided.
- Banned bot/AI phrases: "I hope this finds you well", "I am reaching out to introduce", "streamline", "revolutionize", "game-changer", "elevate", "synergy", "Reply yes", "Reply YES or NO", "act now", "limited offer", "guarantee", "free", "click here", "urgent".
- Never end with a bot command like "Reply yes if interested" or a rigid yes/no prompt. Always end with a natural, open-ended question a real business owner would actually answer (e.g., "How do you currently reconcile your daily cash and POS totals?" or "Would you be open to a quick 2-minute walkthrough?").
- No placeholders such as [Name]. Sign off naturally with the product name only.
- Never use em-dashes (—), en-dashes (–), double hyphens (--), or underscores (_) anywhere in the subject, email body, or WhatsApp message; use standard commas or periods instead.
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
1. emailSubject: 3 to 6 words, plain, conversational, specific to their business (no clickbait or title-case marketing slogans).
2. emailBody: 75 to 105 words in short, natural paragraphs (no bullet lists). Reference ${lead.name} naturally in the first sentence. Focus on 1 or 2 operational headaches most relevant to this business—such as reconciling cash, POS, and transfer sales at closing; knowing exact daily profit; catching low stock or near-expiry items early; or working smoothly offline when network drops. Explain clearly how ${campaign.name} handles it, then close with one natural, low-pressure question.
3. whatsappMessage: 2 to 3 short, natural sentences—like a quick message from a fellow entrepreneur. Mention ${lead.name}, state the exact problem ${campaign.name} solves in plain language, and end with one easy conversational question (no links, no bullet points, no "Reply yes" instructions).`;

    return { system, user };
}

module.exports = { buildDraftPrompt };
