import { supabase } from './supabase.js';
import { extractBookSearchTerms } from '../supabase/functions/_shared/msofi-search-terms.mjs';

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function detectSupplementaryBookIntent(message) {
    const text = String(message || '').trim();
    if (!text) return { isEducational: false, subject: '', query: '' };

    if (/\b(?:download|find|search|show|recommend|suggest|list)\b.*\b(?:book|textbook|novel|pdf)\b/i.test(text)) {
        return { isEducational: false, subject: '', query: '' };
    }

    const topics = [
        ['biology', /\b(biology|photosynthesis|genetics|ecology|microbiology|anatomy|cell biology)\b/i],
        ['chemistry', /\b(chemistry|chemical|organic chemistry|atom|periodic table)\b/i],
        ['physics', /\b(physics|motion|electricity|magnetism|thermodynamics)\b/i],
        ['mathematics', /\b(mathematics|maths|algebra|geometry|calculus|statistics)\b/i],
        ['accounting', /\b(accounting|bookkeeping|balance sheet|financial statements)\b/i],
        ['agriculture', /\b(agriculture|farming|crop|livestock|climate change)\b/i],
        ['entrepreneurship', /\b(entrepreneurship|business plan|small business)\b/i],
        ['computer science', /\b(computer science|programming|coding|algorithms|data structures)\b/i],
        ['nursing', /\b(nursing|patient care|pharmacology)\b/i],
        ['geography', /\b(geography|climate|population|environment)\b/i],
    ];
    const match = topics.find(([, pattern]) => pattern.test(text));
    return match
        ? { isEducational: true, subject: match[0], query: text.slice(0, 240) }
        : { isEducational: false, subject: '', query: '' };
}

function detectLibraryIntent(message) {
    const text = String(message || '').toLowerCase();
    if (!text.trim()) return { isLibraryRequest: false, reason: 'empty' };

    const hasLibrarySignals = /\b(book|books|textbook|textbooks|pdf|past papers?|exam papers?|novels?|nursing|primary|jce|msce|form [1-4]|class [1-4]|download|study guide|revision|syllabus|library|biology|chemistry|physics|mathematics|accounting|agriculture|entrepreneurship|anatomy)\b/i.test(text);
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
        'agricultural economics', 'agricultural science', 'human anatomy',
        'biology', 'chemistry', 'physics', 'mathematics', 'maths',
        'english', 'agriculture', 'geography', 'history', 'nursing'
    ];
    const subject = subjects.find((candidate) => new RegExp(`\\b${candidate.replace(/\s+/g, '\\s+')}\\b`, 'i').test(text)) || '';
    const searchTerms = extractBookSearchTerms(message);
    return {
        isLibraryRequest: true,
        category,
        subject,
        level,
        query: searchTerms.query,
        alternateQueries: searchTerms.alternateQueries,
        originalQuery: searchTerms.originalQuery,
        author: searchTerms.author
    };
}

async function searchMebvLibrary(query, context = {}) {
    const terms = extractBookSearchTerms(context.originalQuery || query || context.query || '');
    const normalizedQuery = terms.query;
    if (!normalizedQuery) {
        return { ok: false, results: [], error: 'Enter a topic or question to search the indexed library.' };
    }

    try {
        const { data, error } = await supabase.functions.invoke('msofi-library', {
            body: {
                action: 'search',
                query: normalizedQuery,
                original_query: terms.originalQuery,
                alternate_queries: [...new Set([...terms.alternateQueries, ...(context.alternateQueries || [])])],
                author: context.author || terms.author || '',
                category: context.category || 'library',
                subject: context.subject || terms.subject || '',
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
            searchState: data.search_state || 'complete',
            diagnostics: data.diagnostics || null,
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
    detectSupplementaryBookIntent,
    extractBookSearchTerms,
    searchMebvLibrary,
    escapeHtml
};

export default {
    detectLibraryIntent,
    detectSupplementaryBookIntent,
    extractBookSearchTerms,
    searchMebvLibrary,
    escapeHtml
};
