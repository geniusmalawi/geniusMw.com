const SUBJECT_ALIASES = [
    ['human biology', /\bhuman biology\b/i],
    ['cell biology', /\bcell biology\b/i],
    ['plant biology', /\bplant biology\b/i],
    ['animal biology', /\banimal biology\b/i],
    ['biological science', /\bbiological sciences?\b/i],
    ['biology', /\bbiology\b/i],
    ['human anatomy', /\bhuman anatomy\b|\banatomy\b/i],
    ['agricultural economics', /\bagricultural economics?\b/i],
    ['agricultural science', /\bagricultural sciences?\b/i],
    ['computer science', /\bcomputer sciences?\b/i],
    ['computer studies', /\bcomputer studies\b/i],
    ['mathematics', /\bmathematics\b|\bmaths?\b/i],
    ['physics', /\bphysics\b/i],
    ['chemistry', /\bchemistry\b/i],
    ['agriculture', /\bagriculture\b/i],
];

const SUBJECT_EXPANSIONS = {
    biology: ['biological science', 'general biology', 'human biology', 'cell biology', 'plant biology', 'animal biology', 'genetics', 'ecology', 'microbiology'],
    'human biology': ['biology', 'anatomy', 'physiology'],
    'cell biology': ['biology', 'genetics', 'microbiology'],
    'plant biology': ['biology', 'botany', 'plant science'],
    'animal biology': ['biology', 'zoology'],
    'human anatomy': ['anatomy', 'biology', 'physiology'],
    'agricultural economics': ['agriculture', 'agricultural science', 'farm management'],
    'agricultural science': ['agriculture', 'crop science', 'animal science'],
    agriculture: ['agricultural science', 'crop science', 'livestock', 'agricultural economics'],
    'computer science': ['computer studies', 'programming', 'information technology'],
    'computer studies': ['computer science', 'information technology'],
    mathematics: ['maths', 'algebra', 'geometry'],
    physics: ['physical science', 'mechanics', 'electricity'],
    chemistry: ['chemical science', 'organic chemistry'],
};

function cleanQuery(value) {
    return String(value || '')
        .normalize('NFKC')
        .replace(/[’‘]/g, "'")
        .replace(/[^\p{L}\p{N}'-]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^[\s'-]+|[\s'-]+$/g, '');
}

function getSubject(value) {
    const match = SUBJECT_ALIASES.find(([, pattern]) => pattern.test(value));
    return match ? match[0] : '';
}

/**
 * @param {string} message
 * @returns {{ query: string, alternateQueries: string[], subject: string, author: string, originalQuery: string }}
 */
function extractBookSearchTerms(message) {
    const originalQuery = String(message || '').trim().slice(0, 1000);
    let cleaned = originalQuery
        .normalize('NFKC')
        .replace(/[’‘]/g, "'")
        .replace(/^(?:please\s+)?(?:can|could|would|will)\s+you\s+/i, '')
        .replace(/^(?:please\s+)?(?:i\s+(?:want|need)\s+(?:to\s+)?|i\s+would\s+like\s+to\s+|i'm\s+looking\s+for\s+|i\s+am\s+looking\s+for\s+)/i, '')
        .replace(/^(?:please\s+)?(?:find|search(?:\s+for)?|look\s+for|locate|show(?:\s+me)?|give(?:\s+me)?|download|get|list|recommend|suggest)\s+(?:me\s+)?/i, '')
        .replace(/^(?:please\s+)?(?:find|search|show|give|download|list)\s+(?:me\s+)?/i, '')
        .replace(/^(?:all|some|any|a|an|the|more)\s+/i, '');

    const authorMatch = cleaned.match(/\b(?:written\s+by|authored\s+by|by)\s+(.+)$/i);
    const author = authorMatch ? cleanQuery(authorMatch[1]) : '';
    if (authorMatch) cleaned = cleaned.slice(0, authorMatch.index);

    cleaned = cleanQuery(cleaned)
        .replace(/^(?:(?:books?|textbooks?|text\s+books?|novels?|study\s+guides?|pdfs?)\s+)?(?:about|on|concerning)\s+/i, '')
        .replace(/^(?:books?|textbooks?|text\s+books?|novels?|study\s+guides?|pdfs?)\s+(?:about|on|for|in)\s+/i, '')
        .replace(/\b(?:books?|textbooks?|text\s+books?|novels?|study\s+guides?|pdfs?)\b/gi, ' ')
        .replace(/\b(?:please|download|find|search|show|give|recommend|suggest|list|some|any|all)\b/gi, ' ')
        .replace(/\b(?:about|concerning)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const subject = getSubject(cleaned) || getSubject(originalQuery);
    const normalized = cleanQuery(cleaned);
    const query = subject || normalized || author;
    const alternates = [];
    if (normalized && normalized.toLowerCase() !== query.toLowerCase()) alternates.push(normalized);
    if (author && author.toLowerCase() !== query.toLowerCase()) alternates.push(author);
    for (const expanded of SUBJECT_EXPANSIONS[subject] || []) {
        if (expanded.toLowerCase() !== query.toLowerCase()) alternates.push(expanded);
    }

    return {
        query: query.slice(0, 240),
        alternateQueries: [...new Set(alternates.map(cleanQuery).filter(Boolean))].slice(0, 12),
        subject,
        author,
        originalQuery,
    };
}

export { cleanQuery, extractBookSearchTerms };
