import { supabase } from './supabase.js';

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function buildSearchQuery(message) {
    return String(message || '').replace(/\s+/g, ' ').trim();
}

function detectLibraryIntent(message) {
    const text = String(message || '').toLowerCase();
    if (!text.trim()) return { isLibraryRequest: false, reason: 'empty' };

    const hasLibrarySignals = /\b(book|books|textbook|textbooks|pdf|past papers?|exam papers?|novels?|nursing|primary|jce|msce|form [1-4]|class [1-4]|download|study guide|revision|syllabus|library)\b/i.test(text);
    if (!hasLibrarySignals) return { isLibraryRequest: false, reason: 'no-signal' };

    let category = 'books';
    if (/(past paper|exam paper|jce|msce|form [1-4]|class [1-4])/i.test(text)) category = 'past-papers';
    else if (/(nursing|pharmacology|nurse|medical book)/i.test(text)) category = 'nursing-books';
    else if (/\bnovels?\b/i.test(text)) category = 'novels';
    else if (/(primary|std|standard|junior)/i.test(text)) category = 'primary-books';
    else if (/(pdf|educational pdf|download)/i.test(text)) category = 'educational-pdfs';

    const levelMatch = text.match(/\b(?:form|class)\s*(1|2|3|4|one|two|three|four)\b/i);
    const level = levelMatch ? levelMatch[0].replace(/\s+/g, ' ').trim() : '';
    const subjects = [
        'business studies', 'computer science', 'computer studies', 'social studies',
        'biology', 'chemistry', 'physics', 'mathematics', 'maths',
        'english', 'agriculture', 'geography', 'history', 'nursing'
    ];
    const subject = subjects.find((candidate) => new RegExp(`\\b${candidate.replace(/\s+/g, '\\s+')}\\b`, 'i').test(text)) || '';
    return {
        isLibraryRequest: true,
        category,
        subject,
        level,
        query: buildSearchQuery(message)
    };
}

async function searchMebvLibrary(query, context = {}) {
    const normalizedQuery = buildSearchQuery(query || context.query || '');
    if (!normalizedQuery) {
        return { ok: false, results: [], error: 'Enter a topic or question to search the indexed library.' };
    }

    try {
        const { data, error } = await supabase.functions.invoke('msofi-library', {
            body: {
                action: 'search',
                query: normalizedQuery,
                category: context.category || 'library',
                subject: context.subject || '',
                level: context.level || ''
            }
        });
        if (error) throw new Error(error.message || 'The indexed library could not be reached.');
        if (!data?.success) {
            throw new Error(data?.error || 'The indexed library search failed.');
        }
        if (!Array.isArray(data.results)) {
            throw new Error('The indexed library returned an invalid result list.');
        }
        return {
            ok: true,
            results: data.results,
            query: normalizedQuery,
            source: data.source || 'indexed_document_content',
            warning: data.warning
                ? 'Results use text matching because semantic ranking is temporarily unavailable.'
                : ''
        };
    } catch (error) {
        console.error('Msofi indexed library search failed:', error?.message || error);
        return {
            ok: false,
            results: [],
            error: error?.message || 'The indexed library could not be searched.'
        };
    }
}

export {
    detectLibraryIntent,
    searchMebvLibrary,
    escapeHtml
};

export default {
    detectLibraryIntent,
    searchMebvLibrary,
    escapeHtml
};
