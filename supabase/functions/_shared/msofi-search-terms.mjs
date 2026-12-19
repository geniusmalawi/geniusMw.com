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

function extractRequestedFormat(value) {
    const text = String(value || '').toLowerCase();
    if (/\bpptx?\b|\bpower\s*point\b/i.test(text)) return 'PPTX';
    if (/\bdocx?\b|\bword\b/i.test(text)) return 'DOCX';
    if (/\bxlsx?\b|\bexcel\b/i.test(text)) return 'XLSX';
    if (/\bepub\b/i.test(text)) return 'EPUB';
    if (/\bcsv\b/i.test(text)) return 'CSV';
    if (/\bpdf\b/i.test(text)) return 'PDF';
    if (/\bpresentations?\b/i.test(text)) return 'PPTX';
    return '';
}

function extractDocumentType(value) {
    const text = String(value || '').toLowerCase();
    if (/\bpresentations?\b|\bpptx?\b|\bpower\s*point\b|\bsldes?\b/i.test(text)) return 'presentation';
    if (/\bnotes?\b|\bstudy\s*notes?\b/i.test(text)) return 'notes';
    if (/\btextbooks?\b|\btext\s*books?\b/i.test(text)) return 'textbook';
    if (/\bbooks?\b/i.test(text)) return 'book';
    if (/\bpapers?\b|\bpast\s+papers?\b/i.test(text)) return 'past_paper';
    if (/\breports?\b/i.test(text)) return 'report';
    return '';
}

function isPreviousSearchFollowUp(value) {
    const text = String(value || '').trim();
    return /^\s*(?:list|show|repeat|display)\s+(?:them|the (?:books?|results?|recommendations?)|my (?:books?|results?))\s*[.!?]*$/i.test(text);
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
        .replace(/\b(?:please|download|find|search|show|give|recommend|suggest|list|some|any|all|presentation|presentations|notes?|paper|papers)\b/gi, ' ')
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
    if (/cardiovascular|heart|circulation|blood vessels/i.test(originalQuery)) {
        alternates.push("cardiovascular system", "human heart", "blood circulation", "cardiac cycle");
    }
    if (/anatomy|physiology/i.test(originalQuery)) {
        alternates.push("anatomy and physiology");
    }

    return {
        query: query.slice(0, 240),
        alternateQueries: [...new Set(alternates.map(cleanQuery).filter(Boolean))].slice(0, 12),
        subject,
        author,
        originalQuery,
        primaryTopic: subject || normalized || author,
        secondaryTopics: [...new Set(
            ["cardiovascular system", "human heart", "blood circulation", "cardiac cycle", "anatomy", "physiology"]
                .filter((topic) => new RegExp(topic.replace(/\s+/g, "\\s+"), "i").test(originalQuery))
        )].slice(0, 8),
        academicDiscipline: subject || "",
        documentType: extractDocumentType(originalQuery),
        preferredFormat: extractRequestedFormat(originalQuery),
        requestedAuthor: author,
        detailLevel: /\b(?:basic|simple|summary|overview|brief)\b/i.test(originalQuery) ? "basic"
            : /\b(?:advanced|detailed|in-depth|comprehensive|exam|research)\b/i.test(originalQuery) ? "advanced"
                : "general",
        wantsDownload: /\b(?:download|full file|original file)\b/i.test(originalQuery),
    };
}

export { cleanQuery, extractBookSearchTerms, isPreviousSearchFollowUp };
