// =====================================================================
// GENIUS MALAWI - MSOFI AI INTELLIGENCE INTERACTIVE CONTROLLER
// Location: js/msofi-ai.js
// Purpose: Handles chat execution flow, enforces daily free tier usage caps,
//          evaluates disclaimers, parses PDF attachments, triggers voice capture,
//          and communicates with the secure Supabase Edge Function API.
// Dependencies: js/supabase.js
// =====================================================================

import { supabase, authAPI, storageAPI, validateFile, subscribeToProfileUpdates } from './supabase.js';
import { detectLibraryIntent, detectSupplementaryBookIntent, searchMebvLibrary, escapeHtml } from './msofi-gateway.js?v=2026.12.10';
import { readGeminiEventStream } from './gemini-stream.js';
import { isLibraryMarkup } from './msofi-markup.mjs';
import { ENV } from './env.js';

const DEBUG = false;
const debugLog = (...args) => {
    if (DEBUG) console.log(...args);
};

// Navigation monitoring via native API overrides was removed to avoid
// assigning to read-only Location properties in some browsers.
// Use `popstate`/`hashchange` listeners or wrap app navigation functions instead.

// Application state variables
let currentUser = null;
let userProfile = null;
let activeConversationId = null;
let currentDailyUsage = { chat_count: 0, pdf_upload_count: 0, image_gen_count: 0 };
let attachedFileInstance = null;
let attachedFilePreviewUrl = null;
let pendingLibraryResults = null;
let pendingLibraryQuery = null;
let pendingLibraryOriginalQuery = '';
let activeLibraryDocumentId = null;
const activeLibraryActions = new Set();
let activeBookPreviewUrl = null;
let activeBookPreviewFormat = '';
let activeBookPreviewPage = 1;
let activeBookPreviewZoom = 100;
let bookPreviewReturnFocus = null;
let persistedConversationTurns = [];
let aiConversationSubscription = null;
let conversationHistory = [];
let conversationHistorySearchQuery = '';
let profilePanelState = { mode: 'overview' };
let profilePhotoPreviewUrl = null;
let profilePhotoFile = null;
let messageToolbarSequence = 0;
let suppressAutoScroll = false;
let scrollToBottomButton = null;
let messageResizeObserver = null;
let messageMutationObserver = null;
let pendingScrollFrame = 0;
let activeGenerationController = null;
let submissionInFlight = false;
let profileSaveInFlight = false;
let sidebarSearchActiveIndex = -1;
const SCROLL_BOTTOM_DISTANCE = 160;
const SCROLL_BUTTON_FADE_DISTANCE = 240;

function logOverlayEvent(action, reason, callingFunction) {
    if (!DEBUG) return;
    const timestamp = new Date().toISOString();
    debugLog(`[Msofi Overlay] ${action} | Reason: ${reason} | Calling function: ${callingFunction} | Timestamp: ${timestamp}`);
}

function openModalOverlay(reason, callingFunction) {
    const overlay = document.getElementById('msofi-modal-overlay');
    if (!overlay) return null;

    releaseBookPreview();
    overlay.removeAttribute('hidden');
    overlay.classList.remove('hidden');
    overlay.style.display = '';
    overlay.style.pointerEvents = 'auto';
    overlay.innerHTML = '';
    logOverlayEvent('Overlay opened', reason, callingFunction);
    return overlay;
}

function hideModalOverlay(reason, callingFunction) {
    const overlay = document.getElementById('msofi-modal-overlay');
    if (!overlay) return;

    releaseBookPreview();
    overlay.classList.remove('hidden');
    overlay.style.display = '';
    overlay.style.pointerEvents = 'none';
    overlay.setAttribute('hidden', 'hidden');
    overlay.innerHTML = '';
    logOverlayEvent('Overlay hidden', reason, callingFunction);
}

function showAboutMsofiModal() {
    const overlay = openModalOverlay('About Msofi AI', 'showAboutMsofiModal');
    if (!overlay) return;

    overlay.innerHTML = `
        <div class="msofi-modal-card" style="max-width: 640px; width: min(92vw, 640px);">
            <div class="msofi-modal-header">
                <div>
                    <div class="msofi-modal-title">About Msofi AI</div>
                    <div class="msofi-toast-body" style="margin-top:6px;">A friendly digital assistant designed to help you think, learn, create, and get work done.</div>
                </div>
                <button type="button" class="btn-secondary" data-action="close">Close</button>
            </div>
            <img class="msofi-about-art" src="../assets/Icon.png?v=2026.1.9" alt="Msofi AI's official character and logo">
            <div style="display:flex; flex-direction:column; gap:12px; color:#000;">
                <p style="margin:0; font-size:14px; line-height:1.6;">The experience is designed to stay simple, fast, and dependable while keeping your conversations and uploaded files centered around the current workspace.</p>
                <div style="border:1px solid rgba(0,0,0,0.14); border-radius:10px; padding:12px; background:#ffffff;">
                    <div style="font-size:12px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; margin-bottom:6px;">What you can do</div>
                    <ul style="margin:0; padding-left:18px; font-size:13px; line-height:1.6;">
                        <li>Ask questions and get guided answers.</li>
                        <li>Use the chat workspace with recent conversations and search.</li>
                        <li>Upload files and work with the current conversation context.</li>
                    </ul>
                </div>
                <div style="display:flex; justify-content:flex-end;">
                    <button type="button" class="btn-primary" data-action="support">Open Help & Support</button>
                </div>
            </div>
        </div>
    `;

    overlay.querySelector('[data-action="close"]').addEventListener('click', () => {
        hideModalOverlay('About modal closed', 'showAboutMsofiModal');
    });
    overlay.querySelector('[data-action="support"]').addEventListener('click', () => {
        window.location.assign('./support.html');
    });
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) hideModalOverlay('About modal closed', 'showAboutMsofiModal');
    });
}

function showProfileStatusModal({ title, body, tone = 'info', confirmLabel = 'Close', onConfirm, showCancel = false, cancelLabel = 'Cancel' }) {
    const overlay = openModalOverlay(`Profile status modal (${title})`, 'showProfileStatusModal');
    if (!overlay) return;

    const icon = tone === 'success' ? '✓' : tone === 'error' ? '!' : tone === 'warning' ? '!' : 'i';
    overlay.innerHTML = `
        <div class="msofi-modal-card">
            <div class="msofi-modal-header">
                <div>
                    <div class="msofi-modal-title">${escapeHtml(title || 'Notice')}</div>
                    <div class="msofi-toast-body" style="margin-top:6px;">${escapeHtml(body || '')}</div>
                </div>
            </div>
            <div class="msofi-modal-actions">
                ${showCancel ? `<button type="button" class="btn-secondary" data-action="cancel">${escapeHtml(cancelLabel)}</button>` : ''}
                <button type="button" class="btn-primary" data-action="confirm">${escapeHtml(confirmLabel)}</button>
            </div>
        </div>
    `;

    const confirmBtn = overlay.querySelector('[data-action="confirm"]');
    const cancelBtn = overlay.querySelector('[data-action="cancel"]');

    const close = () => {
        hideModalOverlay('Profile status modal closed', 'showProfileStatusModal');
    };

    confirmBtn?.addEventListener('click', async () => {
        close();
        try {
            await onConfirm?.();
        } catch (err) {
            console.error('Profile status modal confirm handler failed:', err?.message || err);
        }
    });
    cancelBtn?.addEventListener('click', close);
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) close();
    });

    return overlay;
}

function showFeedback({ title, body, tone = 'info', duration = 2600 }) {
    const layer = document.getElementById('msofi-feedback-layer');
    if (!layer) return;

    const toast = document.createElement('div');
    toast.className = 'msofi-toast';
    toast.dataset.tone = tone;
    toast.innerHTML = `
        <div class="msofi-toast-icon">${tone === 'success' ? '✓' : tone === 'error' ? '!' : tone === 'warning' ? '!' : 'i'}</div>
        <div>
            <div class="msofi-toast-title">${escapeHtml(title || 'Notice')}</div>
            <div class="msofi-toast-body">${escapeHtml(body || '')}</div>
        </div>
    `;
    layer.appendChild(toast);
    window.setTimeout(() => {
        toast.remove();
    }, duration);
}

function releaseBookPreview() {
    if (activeBookPreviewUrl) URL.revokeObjectURL(activeBookPreviewUrl);
    activeBookPreviewUrl = null;
    activeBookPreviewFormat = '';
    activeBookPreviewPage = 1;
    activeBookPreviewZoom = 100;
    bookPreviewReturnFocus = null;
    const overlay = document.getElementById('msofi-modal-overlay');
    overlay?.classList.remove('msofi-book-preview-open');
    if (document.fullscreenElement && overlay?.contains(document.fullscreenElement)) {
        document.exitFullscreen?.().catch(() => {});
    }
}

function updateBookPreviewPdfLocation() {
    const overlay = document.getElementById('msofi-modal-overlay');
    const frame = overlay?.querySelector('[data-book-preview-frame]');
    const pageInput = overlay?.querySelector('[data-book-preview-page-input]');
    const pageLabel = overlay?.querySelector('[data-book-preview-page-label]');
    if (!activeBookPreviewUrl || !frame) return;
    frame.src = `${activeBookPreviewUrl}#page=${activeBookPreviewPage}&zoom=${activeBookPreviewZoom}`;
    if (pageInput) pageInput.value = String(activeBookPreviewPage);
    if (pageLabel) pageLabel.textContent = `Page ${activeBookPreviewPage}`;
}

function renderBookPreview(fileBlob, fileName, mimeType, returnFocus = null, documentId = '', downloadable = true) {
    const overlay = openModalOverlay('Book preview opened', 'renderBookPreview');
    if (!overlay) throw new Error('The preview dialog is unavailable.');

    overlay.classList.add('msofi-book-preview-open');
    activeBookPreviewUrl = URL.createObjectURL(fileBlob);
    activeBookPreviewFormat = mimeType;
    activeBookPreviewPage = 1;
    activeBookPreviewZoom = 100;
    bookPreviewReturnFocus = returnFocus;
    const isPdf = mimeType === 'application/pdf';
    const title = escapeHtml(fileName || 'Book preview');
    overlay.innerHTML = `
        <section class="msofi-book-preview-dialog" role="dialog" aria-modal="true" aria-labelledby="msofi-book-preview-title"
            data-book-preview-document-id="${escapeHtml(documentId)}"
            data-book-preview-file-name="${title}"
            data-book-preview-mime="${escapeHtml(mimeType)}">
            <header class="msofi-book-preview-header">
                <div class="msofi-book-preview-heading">
                    <h2 id="msofi-book-preview-title">${title}</h2>
                    <span>${isPdf ? 'PDF preview' : 'Text preview'}</span>
                </div>
                <div class="msofi-book-preview-toolbar">
                    ${isPdf ? `
                        <button type="button" data-book-preview-page-step="-1" aria-label="Previous page">Previous</button>
                        <label class="msofi-book-preview-page-control">
                            <span class="msofi-visually-hidden">Page number</span>
                            <input type="number" min="1" value="1" data-book-preview-page-input aria-label="Page number">
                            <span data-book-preview-page-label>Page 1</span>
                        </label>
                        <button type="button" data-book-preview-page-step="1" aria-label="Next page">Next</button>
                        <button type="button" data-book-preview-zoom="-10" aria-label="Zoom out">−</button>
                        <button type="button" data-book-preview-zoom="10" aria-label="Zoom in">+</button>
                        <button type="button" data-book-preview-fullscreen>Fullscreen</button>
                    ` : ''}
                    ${downloadable ? '<button type="button" data-book-preview-download>Download book</button>' : ''}
                    <button type="button" data-book-preview-close aria-label="Close preview">Close</button>
                </div>
            </header>
            <div class="msofi-book-preview-stage" data-book-preview-stage>
                <div class="msofi-book-preview-loading" role="status">Loading preview…</div>
            </div>
        </section>
    `;

    const stage = overlay.querySelector('[data-book-preview-stage]');
    if (isPdf) {
        stage.innerHTML = `<iframe data-book-preview-frame title="${title}" allow="fullscreen"></iframe>`;
        updateBookPreviewPdfLocation();
        overlay.querySelector('[data-book-preview-page-input]')?.addEventListener('change', (event) => {
            const requestedPage = Number(event.currentTarget.value);
            if (Number.isInteger(requestedPage) && requestedPage > 0) {
                activeBookPreviewPage = requestedPage;
                updateBookPreviewPdfLocation();
            }
        });
    } else {
        fileBlob.text().then((text) => {
            if (!overlay.isConnected || !activeBookPreviewUrl) return;
            const previewText = document.createElement('pre');
            previewText.className = 'msofi-book-preview-text';
            previewText.textContent = text;
            stage.replaceChildren(previewText);
        }).catch((error) => {
            if (!overlay.isConnected) return;
            stage.textContent = `This file could not be previewed: ${error.message || 'The browser could not read its contents.'}`;
        });
    }

    overlay.addEventListener('click', handleBookPreviewClick);
    window.addEventListener('keydown', handleBookPreviewKeydown);
    overlay.querySelector('[data-book-preview-close]')?.focus();
}

function closeBookPreview() {
    const overlay = document.getElementById('msofi-modal-overlay');
    const returnFocus = bookPreviewReturnFocus;
    if (overlay) {
        overlay.removeEventListener('click', handleBookPreviewClick);
        window.removeEventListener('keydown', handleBookPreviewKeydown);
    }
    hideModalOverlay('Book preview closed', 'closeBookPreview');
    if (returnFocus?.isConnected) returnFocus.focus();
}

async function handleBookPreviewClick(event) {
    const overlay = document.getElementById('msofi-modal-overlay');
    if (!overlay?.querySelector('.msofi-book-preview-dialog')) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target === overlay || target?.closest('[data-book-preview-close]')) {
        closeBookPreview();
        return;
    }
    if (action === 'speak') {
        if (!('speechSynthesis' in window)) {
            showFeedback({ title: 'Voice unavailable', body: 'This browser does not support spoken responses.', tone: 'warning' });
            return;
        }
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(stripMessageMarkup(messageText));
        utterance.lang = document.documentElement.lang || 'en-US';
        window.speechSynthesis.speak(utterance);
        showFeedback({ title: 'Speaking response', body: '', tone: 'info', duration: 1600 });
        return;
    }
    const pageButton = target?.closest('[data-book-preview-page-step]');
    if (pageButton) {
        activeBookPreviewPage = Math.max(1, activeBookPreviewPage + Number(pageButton.dataset.bookPreviewPageStep || 0));
        updateBookPreviewPdfLocation();
        return;
    }
    const zoomButton = target?.closest('[data-book-preview-zoom]');
    if (zoomButton) {
        activeBookPreviewZoom = Math.min(200, Math.max(50, activeBookPreviewZoom + Number(zoomButton.dataset.bookPreviewZoom || 0)));
        updateBookPreviewPdfLocation();
        return;
    }
    if (target?.closest('[data-book-preview-fullscreen]')) {
        const stage = overlay.querySelector('[data-book-preview-stage]');
        try {
            if (!document.fullscreenElement) await stage?.requestFullscreen?.();
            else await document.exitFullscreen?.();
        } catch (error) {
            showFeedback({ title: 'Fullscreen unavailable', body: error.message || 'Fullscreen is not supported by this browser.', tone: 'warning' });
        }
        return;
    }
    const downloadButton = target?.closest('[data-book-preview-download]');
    if (downloadButton) {
        const dialog = overlay.querySelector('.msofi-book-preview-dialog');
        await handleIndexedDocumentAction(
            dialog?.dataset.bookPreviewDocumentId,
            dialog?.dataset.bookPreviewFileName,
            'download',
            downloadButton,
            dialog?.dataset.bookPreviewMime
        );
    }
}

function handleBookPreviewKeydown(event) {
    if (event.key === 'Escape' && activeBookPreviewUrl) closeBookPreview();
    if (activeBookPreviewFormat === 'application/pdf' && event.key === 'ArrowLeft') {
        activeBookPreviewPage = Math.max(1, activeBookPreviewPage - 1);
        updateBookPreviewPdfLocation();
    }
    if (activeBookPreviewFormat === 'application/pdf' && event.key === 'ArrowRight') {
        activeBookPreviewPage += 1;
        updateBookPreviewPdfLocation();
    }
}

async function handleIndexedDocumentAction(documentId, suggestedName = '', action = 'download', triggerButton = null, requestedMimeType = '', downloadable = true) {
    if (!documentId) {
        showFeedback({ title: 'Document unavailable', body: 'This library item has no indexed document reference.', tone: 'error' });
        return;
    }

    if (action === 'save') {
        try {
            await platformInvoke('workspace_save', {
                document: {
                    source_document_id: documentId,
                    title: suggestedName || 'Saved library document',
                    source_type: 'library',
                    mime_type: requestedMimeType,
                    file_name: suggestedName
                }
            });
            showFeedback({ title: 'Saved to My Workspace', body: suggestedName || 'Library document', tone: 'success' });
        } catch (error) {
            showFeedback({ title: 'Unable to save document', body: error.message || 'Please try again.', tone: 'error' });
        }
        return;
    }

    const actionKey = `${documentId}:${action}`;
    if (activeLibraryActions.has(actionKey)) return;
    activeLibraryActions.add(actionKey);
    const initialButtonText = triggerButton?.textContent || '';
    if (triggerButton) {
        triggerButton.disabled = true;
        triggerButton.setAttribute('aria-busy', 'true');
        triggerButton.textContent = action === 'preview' ? 'Loading preview…' : 'Preparing download…';
    }
    if (action === 'download') {
        showFeedback({ title: 'Preparing download', body: 'Retrieving the authorized library file…', tone: 'info', duration: 3000 });
    }

    try {
        const { data, error } = await supabase.functions.invoke('msofi-library', {
            body: {
                action: 'document',
                document_id: documentId,
                download: action !== 'preview'
            }
        });
        if (error) throw new Error(error.message || 'The document could not be retrieved.');
        if (!(data instanceof Blob)) {
            const detail = data?.error || 'The document service returned an invalid file response.';
            throw new Error(detail);
        }

        const mimeType = data.type || requestedMimeType || 'application/octet-stream';
        const knownPreviewTypes = new Set(['application/pdf', 'text/plain', 'text/markdown', 'text/csv']);
        if (action === 'preview') {
            if (!knownPreviewTypes.has(mimeType)) {
                throw new Error('This file format cannot be previewed in the browser. Download it to open it with a compatible app.');
            }
            renderBookPreview(data, suggestedName, mimeType, triggerButton, documentId, downloadable);
        } else {
            const link = document.createElement('a');
            const filename = String(suggestedName || 'Msofi-library-document')
                .replace(/[\\/:*?"<>|\r\n]/g, '_')
                .trim()
                .slice(0, 240) || 'Msofi-library-document';
            const extension = mimeType === 'application/pdf' ? '.pdf'
                : mimeType === 'text/csv' ? '.csv'
                    : mimeType === 'application/epub+zip' ? '.epub'
                        : mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ? '.docx'
                            : mimeType === 'text/markdown' ? '.md'
                                : mimeType === 'text/plain' ? '.txt' : '';
            const objectUrl = URL.createObjectURL(data);
            link.href = objectUrl;
            link.download = extension && !filename.toLowerCase().endsWith(extension) ? `${filename}${extension}` : filename;
            document.body.appendChild(link);
            link.click();
            link.remove();
            window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
        }
        showFeedback({
            title: action === 'preview' ? 'Book preview ready' : 'Download started',
            body: '',
            tone: 'success'
        });
    } catch (error) {
        console.error('Msofi library document action failed:', error?.message || error);
        showFeedback({
            title: action === 'preview' ? 'Preview unavailable' : 'Download unavailable',
            body: action === 'preview'
                ? 'The authorized file could not be previewed. Check your connection or permissions and try again.'
                : 'The authorized file could not be downloaded. Use the Download book button on its card to retry.',
            tone: 'error'
        });
    } finally {
        activeLibraryActions.delete(actionKey);
        if (triggerButton?.isConnected) {
            triggerButton.disabled = false;
            triggerButton.removeAttribute('aria-busy');
            triggerButton.textContent = initialButtonText;
        }
    }
}

async function getIndexedBookDetails(documentId) {
    const { data, error } = await supabase.functions.invoke('msofi-library', {
        body: { action: 'book_details', document_id: documentId }
    });
    if (error) throw new Error(error.message || 'The selected book record could not be retrieved.');
    if (!data?.success || !data.book || data.book.id !== documentId) {
        throw new Error(data?.error || 'The library returned an invalid book record.');
    }
    return data.book;
}

function getBookRecommendationsFromConversation() {
    for (let turnIndex = persistedConversationTurns.length - 1; turnIndex >= 0; turnIndex -= 1) {
        const template = document.createElement('template');
        template.innerHTML = String(persistedConversationTurns[turnIndex]?.response || '');
        const books = Array.from(template.content.querySelectorAll('[data-library-recommendation-id]'))
            .map((card) => ({
                id: card.getAttribute('data-library-recommendation-id') || '',
                document_id: card.getAttribute('data-library-recommendation-id') || '',
                title: card.getAttribute('data-library-recommendation-title') || ''
            }))
            .filter((book) => book.id && book.title);
        if (books.length) return books;
    }
    return [];
}

function getLibrarySearchStateFromConversation() {
    let recentResults = null;
    for (let turnIndex = persistedConversationTurns.length - 1; turnIndex >= 0; turnIndex -= 1) {
        const turn = persistedConversationTurns[turnIndex];
        const prompt = String(turn?.prompt || '').trim();
        const intent = detectLibraryIntent(prompt);
        const template = document.createElement('template');
        template.innerHTML = String(turn?.response || '');
        const cards = Array.from(template.content.querySelectorAll('[data-library-recommendation-id]'));
        if (cards.length && !recentResults) {
            const results = cards.map((card) => ({
                id: card.getAttribute('data-library-recommendation-id') || '',
                document_id: card.getAttribute('data-library-recommendation-id') || '',
                title: card.getAttribute('data-library-recommendation-title') || ''
            })).filter((book) => book.id);
            if (results.length) recentResults = results;
        }
        if (intent.isLibraryRequest && intent.query) {
            return {
                results: recentResults || [],
                query: intent.query,
                originalQuery: prompt
            };
        }
    }
    return { results: recentResults || [], query: '', originalQuery: '' };
}

function buildProfilePayload(payload = {}, existingProfile = userProfile || {}, authUser = currentUser) {
    const fallbackProfile = {
        full_name: existingProfile?.full_name || authUser?.user_metadata?.full_name || authUser?.email || '',
        username: existingProfile?.username || authUser?.user_metadata?.username || '',
        email: existingProfile?.email || authUser?.email || null,
        phone: existingProfile?.phone || null,
        bio: existingProfile?.bio || null,
        district: existingProfile?.district || null,
        occupation: existingProfile?.occupation || null,
        education: existingProfile?.education || null,
        profile_photo: existingProfile?.profile_photo || authUser?.user_metadata?.profile_photo || null
    };

    const nextPayload = {};

    const trackedFields = ['full_name', 'username', 'email', 'phone', 'bio', 'district', 'occupation', 'education', 'profile_photo'];
    for (const field of trackedFields) {
        const incomingValue = payload?.[field];
        if (incomingValue === undefined) continue;

        if (incomingValue === null) {
            if (field === 'profile_photo') {
                nextPayload[field] = null;
            } else if (['email', 'phone', 'bio', 'district', 'occupation', 'education'].includes(field)) {
                nextPayload[field] = null;
            }
            continue;
        }

        const normalizedValue = typeof incomingValue === 'string' ? incomingValue.trim() : incomingValue;
        const compareValue = normalizedValue === '' ? null : normalizedValue;
        if (compareValue !== (fallbackProfile[field] ?? null)) {
            nextPayload[field] = compareValue;
        }
    }

    if (payload?.updated_at !== undefined) {
        nextPayload.updated_at = payload.updated_at;
    }

    const resolveField = (field, fallback) => Object.prototype.hasOwnProperty.call(nextPayload, field)
        ? nextPayload[field]
        : fallback;

    const finalPayload = {
        full_name: resolveField('full_name', fallbackProfile.full_name || ''),
        username: resolveField('username', fallbackProfile.username || ''),
        phone: resolveField('phone', fallbackProfile.phone),
        bio: resolveField('bio', fallbackProfile.bio),
        district: resolveField('district', fallbackProfile.district),
        occupation: resolveField('occupation', fallbackProfile.occupation),
        education: resolveField('education', fallbackProfile.education),
        profile_photo: resolveField('profile_photo', fallbackProfile.profile_photo),
        updated_at: nextPayload.updated_at || new Date().toISOString()
    };

    if (Object.prototype.hasOwnProperty.call(nextPayload, 'email')) {
        finalPayload.email = nextPayload.email;
    }

    return finalPayload;
}

async function upsertProfileRecord(payload, userId = currentUser?.id) {
    if (!userId) throw new Error('You must be signed in to save your profile.');

    const existingProfileResponse = await supabase
        .from('profiles')
        .select('id, role, full_name, username, bio, district, occupation, education, profile_photo, email, phone, created_at')
        .eq('id', userId)
        .maybeSingle();

    if (existingProfileResponse.error) throw existingProfileResponse.error;
    if (!existingProfileResponse.data) throw new Error('Your account profile could not be found.');

    const safePayload = buildProfilePayload(payload, existingProfileResponse.data, currentUser);

    const { data, error } = await supabase
        .from('profiles')
        .update(safePayload)
        .eq('id', userId)
        .select('id, role, full_name, username, bio, district, occupation, education, profile_photo, email, phone, created_at')
        .single();

    if (error) throw error;
    return data;
}

async function safeBootstrap(moduleName, initFn) {
    debugLog('START:', moduleName);
    try {
        await initFn();
        debugLog('SUCCESS:', moduleName);
    } catch (err) {
        console.error('FAILED:', moduleName, err);
        console.error(`Failed to initialize ${moduleName}:`, err?.message || err);
    }
}

function setupThemeSwitcher() {
    const themeButton = document.getElementById('msofi-theme-toggle');
    if (!themeButton || themeButton.dataset.themeBound === 'true') return;

    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    let themePreference = document.documentElement.dataset.msofiTheme || 'system';
    const applyTheme = () => {
        const isDark = themePreference === 'dark' || (themePreference === 'system' && mediaQuery.matches);
        document.documentElement.dataset.msofiTheme = themePreference;
        themeButton.setAttribute('aria-pressed', String(isDark));
        const nextTheme = isDark ? 'light' : 'dark';
        themeButton.setAttribute('aria-label', `Switch to ${nextTheme} theme`);
        themeButton.setAttribute('title', `Switch to ${nextTheme} theme`);
        document.querySelector('meta[name="theme-color"]')?.setAttribute('content', isDark ? '#171a20' : '#f6f8fc');
    };

    themeButton.dataset.themeBound = 'true';
    themeButton.addEventListener('click', () => {
        const isDark = themePreference === 'dark' || (themePreference === 'system' && mediaQuery.matches);
        themePreference = isDark ? 'light' : 'dark';
        try {
            localStorage.setItem('msofi_ai_theme', themePreference);
        } catch (error) {
            console.error('Unable to save the Msofi AI theme preference:', error);
        }
        applyTheme();
    });

    const handleSystemThemeChange = () => {
        if (themePreference === 'system') applyTheme();
    };
    if (mediaQuery.addEventListener) mediaQuery.addEventListener('change', handleSystemThemeChange);
    else mediaQuery.addListener?.(handleSystemThemeChange);
    applyTheme();
}

function showConfirmation({ title, body, confirmLabel = 'Confirm', onConfirm }) {
    const overlay = openModalOverlay('Confirmation dialog requested', 'showConfirmation');
    if (!overlay) return;

    overlay.innerHTML = `
        <div class="msofi-modal-card">
            <div class="msofi-modal-header">
                <div>
                    <div class="msofi-modal-title">${escapeHtml(title || 'Confirm action')}</div>
                    <div class="msofi-toast-body" style="margin-top:6px;">${escapeHtml(body || '')}</div>
                </div>
            </div>
            <div class="msofi-modal-actions">
                <button type="button" class="btn-secondary" data-action="cancel">Cancel</button>
                <button type="button" class="btn-primary" data-action="confirm">${escapeHtml(confirmLabel)}</button>
            </div>
        </div>
    `;

    const confirmBtn = overlay.querySelector('[data-action="confirm"]');
    const cancelBtn = overlay.querySelector('[data-action="cancel"]');

    const close = () => {
        hideModalOverlay('Confirmation dialog closed', 'showConfirmation');
    };

    confirmBtn?.addEventListener('click', async () => {
        close();
        try {
            await onConfirm?.();
        } catch (err) {
            console.error('Confirmation callback failed:', err?.message || err);
            showFeedback({ title: 'Action failed', body: err?.message || 'Please try again.', tone: 'error' });
        }
    });
    cancelBtn?.addEventListener('click', close);
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) close();
    });
}

function openProfileModal(mode = 'overview') {
    const overlay = openModalOverlay(`Profile modal requested (${mode})`, 'openProfileModal');
    if (!overlay) return;

    const profilePhoto = userProfile?.profile_photo || currentUser?.user_metadata?.profile_photo;
    const fullName = userProfile?.full_name || currentUser?.user_metadata?.full_name || currentUser?.email || 'Msofi User';
    const username = userProfile?.username || '';
    const bio = userProfile?.bio || '';
    const district = userProfile?.district || '';
    const occupation = userProfile?.occupation || '';
    const education = userProfile?.education || '';
    const phone = userProfile?.phone || '';
    const email = currentUser?.email || userProfile?.email || '';
    const createdAtValue = userProfile?.created_at || currentUser?.created_at;
    const createdAtDate = createdAtValue ? new Date(createdAtValue) : null;
    const createdAt = createdAtDate && !Number.isNaN(createdAtDate.getTime())
        ? createdAtDate.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
        : 'Unavailable';
    const defaultPhoto = '../assets/Icon.png?v=2';
    let pendingPhotoFile = null;
    let removePhotoOnSave = false;
    let previewObjectUrl = null;

    const releasePreviewUrl = () => {
        if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
        previewObjectUrl = null;
    };

    const closeProfileModal = () => {
        releasePreviewUrl();
        hideModalOverlay('Profile modal closed by user', 'openProfileModal');
    };

    overlay.innerHTML = `
        <div class="msofi-modal-card">
            <div class="msofi-modal-header">
                <div>
                    <div class="msofi-modal-title">Profile</div>
                    <div class="msofi-toast-body" style="margin-top:6px;">Manage your account details and profile picture.</div>
                </div>
                <button type="button" class="btn-secondary" data-action="close-modal">Close</button>
            </div>
            <div class="msofi-account-card" style="margin-bottom:12px;">
                <div class="msofi-account-actions-inline" style="margin-bottom:10px; align-items:center;">
                    <img class="msofi-account-photo-preview" src="${escapeHtml(profilePhoto || defaultPhoto)}" alt="Profile picture preview">
                    <div style="flex:1; min-width:140px;">
                        <p><strong>${escapeHtml(fullName)}</strong></p>
                        <p>${escapeHtml(username ? `@${username}` : '')}</p>
                        <p>${escapeHtml(bio || 'Share a short bio to personalize your account.')}</p>
                        <p id="msofi-profile-photo-status" role="status" aria-live="polite">Changes to your photo apply when you save.</p>
                    </div>
                </div>
                <div class="msofi-account-actions-inline">
                    <button type="button" class="btn-primary" data-action="upload-photo-modal">Upload Photo</button>
                    <button type="button" class="btn-secondary" data-action="remove-photo-modal">Remove Photo</button>
                </div>
                <input type="file" id="msofi-profile-photo-modal-input" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" hidden>
            </div>
            <div class="msofi-account-card">
                <h4>Account Details</h4>
                <form class="msofi-account-form" id="msofi-profile-modal-form">
                    <div id="msofi-profile-save-error" class="msofi-profile-save-error" role="alert" hidden></div>
                    <label>Full name<input id="msofi-profile-modal-fullname" value="${escapeHtml(fullName)}" required></label>
                    <label>Username<input id="msofi-profile-modal-username" value="${escapeHtml(username)}" required></label>
                    <label>Email<input id="msofi-profile-modal-email" value="${escapeHtml(email)}" type="email" autocomplete="email" required></label>
                    <label>Phone<input id="msofi-profile-modal-phone" value="${escapeHtml(phone)}" inputmode="tel"></label>
                    <label>Bio<textarea id="msofi-profile-modal-bio">${escapeHtml(bio)}</textarea></label>
                    <label>District<input id="msofi-profile-modal-district" value="${escapeHtml(district)}"></label>
                    <label>Occupation<input id="msofi-profile-modal-occupation" value="${escapeHtml(occupation)}"></label>
                    <label>Education<input id="msofi-profile-modal-education" value="${escapeHtml(education)}"></label>
                    <p class="msofi-account-created">Account created ${escapeHtml(createdAt)}</p>
                    <div class="msofi-account-actions-inline">
                        <a class="btn-secondary" href="../pages/forgot-password.html?next=%2Fpages%2Fmsofi-ai.html">Password and security</a>
                        <button type="button" class="btn-secondary" data-action="sign-out">Sign out</button>
                    </div>
                    <div class="msofi-account-actions-inline">
                        <button type="submit" class="btn-primary" data-action="save-profile">Save Changes</button>
                        <button type="button" class="btn-secondary" data-action="close-modal">Cancel</button>
                    </div>
                </form>
            </div>
        </div>
    `;

    const setBusyState = (busy) => {
        const form = document.getElementById('msofi-profile-modal-form');
        const saveButton = form?.querySelector('[data-action="save-profile"]');
        const uploadButton = overlay.querySelector('[data-action="upload-photo-modal"]');
        const removeButton = overlay.querySelector('[data-action="remove-photo-modal"]');
        const signOutButton = overlay.querySelector('[data-action="sign-out"]');
        if (saveButton) {
            saveButton.disabled = busy;
            saveButton.textContent = busy ? 'Saving...' : 'Save Changes';
        }
        if (uploadButton) uploadButton.disabled = busy;
        if (removeButton) removeButton.disabled = busy;
        if (signOutButton) signOutButton.disabled = busy;
    };

    overlay.querySelectorAll('[data-action="close-modal"]').forEach((button) => {
        button.addEventListener('click', closeProfileModal);
    });
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) closeProfileModal();
    });

    const fileInput = overlay.querySelector('#msofi-profile-photo-modal-input');
    if (fileInput) {
        fileInput.addEventListener('change', (event) => {
            const [file] = event.target.files || [];
            if (!file) return;
            if (profileSaveInFlight) {
                event.target.value = '';
                return;
            }

            const validation = validateFile(file, 'avatar');
            if (!validation.valid) {
                overlay.querySelector('#msofi-profile-photo-status').textContent = validation.error || 'Please choose a different image.';
                event.target.value = '';
                return;
            }

            releasePreviewUrl();
            pendingPhotoFile = file;
            removePhotoOnSave = false;
            previewObjectUrl = URL.createObjectURL(file);
            overlay.querySelector('.msofi-account-photo-preview').src = previewObjectUrl;
            overlay.querySelector('#msofi-profile-photo-status').textContent = 'Photo preview ready. Save changes to apply it.';
            event.target.value = '';
        });
    }

    overlay.querySelector('[data-action="upload-photo-modal"]')?.addEventListener('click', () => {
        fileInput?.click();
    });

    overlay.querySelector('[data-action="remove-photo-modal"]')?.addEventListener('click', () => {
        if (profileSaveInFlight) return;
        releasePreviewUrl();
        pendingPhotoFile = null;
        removePhotoOnSave = true;
        overlay.querySelector('.msofi-account-photo-preview').src = defaultPhoto;
        overlay.querySelector('#msofi-profile-photo-status').textContent = 'Photo removal selected. Save changes to apply it.';
    });

    overlay.querySelector('[data-action="sign-out"]')?.addEventListener('click', async () => {
        try {
            await authAPI.signOut();
            window.location.replace('../index.html');
        } catch (error) {
            showProfileStatusModal({ title: 'Unable to sign out', body: error.message || 'Please try again.', tone: 'error' });
        }
    });

    const form = document.getElementById('msofi-profile-modal-form');
    form?.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (profileSaveInFlight) return;

        const nextFullName = document.getElementById('msofi-profile-modal-fullname').value.trim();
        const nextUsername = document.getElementById('msofi-profile-modal-username').value.trim();
        const nextEmail = document.getElementById('msofi-profile-modal-email').value.trim();
        const nextPhone = document.getElementById('msofi-profile-modal-phone').value.trim();
        const nextBio = document.getElementById('msofi-profile-modal-bio').value.trim();
        const nextDistrict = document.getElementById('msofi-profile-modal-district').value.trim();
        const nextOccupation = document.getElementById('msofi-profile-modal-occupation').value.trim();
        const nextEducation = document.getElementById('msofi-profile-modal-education').value.trim();
        const errorMessage = overlay.querySelector('#msofi-profile-save-error');
        errorMessage.hidden = true;

        if (!nextFullName || !nextUsername) {
            errorMessage.textContent = 'Full name and username are required.';
            errorMessage.hidden = false;
            return;
        }

        if (!nextEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
            errorMessage.textContent = 'Please enter a valid email address before saving.';
            errorMessage.hidden = false;
            return;
        }

        let uploadedPhoto = null;
        let emailConfirmationPending = false;
        let previousPhotoCleanupFailed = false;
        const previousPhotoUrl = userProfile?.profile_photo || '';
        try {
            profileSaveInFlight = true;
            setBusyState(true);
            if (nextEmail !== (currentUser?.email || userProfile?.email || '')) {
                const { data: authData, error: authError } = await supabase.auth.updateUser(
                    { email: nextEmail },
                    { emailRedirectTo: new URL('/pages/msofi-ai.html', window.location.origin).toString() }
                );
                if (authError) throw authError;
                emailConfirmationPending = (authData?.user?.email || currentUser?.email || '').toLowerCase() !== nextEmail.toLowerCase();
                if (currentUser && authData?.user) currentUser = { ...currentUser, ...authData.user };
            }

            const payload = {
                full_name: nextFullName,
                username: nextUsername,
                phone: nextPhone || null,
                bio: nextBio || null,
                district: nextDistrict || null,
                occupation: nextOccupation || null,
                education: nextEducation || null,
                updated_at: new Date().toISOString()
            };

            if (pendingPhotoFile) {
                uploadedPhoto = await storageAPI.uploadFile(pendingPhotoFile, 'avatars', 'avatar', { fullResponse: true });
                payload.profile_photo = uploadedPhoto.publicUrl;
            } else if (removePhotoOnSave) {
                payload.profile_photo = null;
            }

            const updatedProfile = await upsertProfileRecord(payload, currentUser?.id);
            userProfile = { ...(userProfile || {}), ...updatedProfile };
            if (currentUser) {
                currentUser = {
                    ...currentUser,
                    user_metadata: {
                        ...(currentUser.user_metadata || {}),
                        full_name: nextFullName,
                        username: nextUsername,
                        profile_photo: updatedProfile.profile_photo
                    }
                };
            }

            if ((pendingPhotoFile || removePhotoOnSave) && previousPhotoUrl && previousPhotoUrl !== updatedProfile.profile_photo) {
                const previousPhotoPath = getOwnedAvatarPath(previousPhotoUrl, currentUser?.id);
                if (previousPhotoPath) {
                    const { error: removeError } = await supabase.storage.from('avatars').remove([previousPhotoPath]);
                    if (removeError) {
                        previousPhotoCleanupFailed = true;
                        console.error('Unable to remove previous profile photo:', removeError);
                    }
                }
            }

            refreshProfileUI();
            releasePreviewUrl();
            hideModalOverlay('Profile updated successfully', 'openProfileModal');
            showProfileStatusModal({
                title: 'Profile saved',
                body: [
                    emailConfirmationPending
                        ? 'Your profile is updated. Confirm the email change using the message sent to your new address.'
                        : 'Your account details are now updated everywhere in Msofi AI.',
                    previousPhotoCleanupFailed ? 'Your old photo could not be deleted from storage; contact support if it remains accessible.' : ''
                ].filter(Boolean).join(' '),
                tone: 'success'
            });
        } catch (err) {
            if (uploadedPhoto?.path) {
                const { error: cleanupError } = await supabase.storage.from(uploadedPhoto.bucket).remove([uploadedPhoto.path]);
                if (cleanupError) console.error('Unable to clean up an unused profile photo:', cleanupError);
            }
            errorMessage.textContent = err.message || 'Unable to save your profile. Please try again.';
            errorMessage.hidden = false;
        } finally {
            profileSaveInFlight = false;
            setBusyState(false);
        }
    });
}

function getOwnedAvatarPath(publicUrl, userId) {
    if (!publicUrl || !userId) return null;
    try {
        const url = new URL(publicUrl, window.location.href);
        const marker = '/storage/v1/object/public/avatars/';
        const markerIndex = url.pathname.indexOf(marker);
        if (markerIndex === -1) return null;
        const path = decodeURIComponent(url.pathname.slice(markerIndex + marker.length));
        if (path.split('/')[0] !== userId || path.split('/').includes('..')) return null;
        return path;
    } catch (error) {
        return null;
    }
}

function createConversationId() {
    if (window.crypto?.randomUUID) {
        return window.crypto.randomUUID();
    }

    return `conv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function createConversationRecord(id, title = 'New Conversation', createdAt = new Date().toISOString()) {
    return {
        id,
        title,
        updated_at: createdAt,
        pinned: false,
        messages: []
    };
}

function parseConversationMetadata(modelValue) {
    if (!modelValue) return {};

    if (typeof modelValue === 'object') return modelValue;

    if (typeof modelValue === 'string') {
        const trimmed = modelValue.trim();
        if (!trimmed) return {};
        try {
            return JSON.parse(trimmed);
        } catch (err) {
            return {};
        }
    }

    return {};
}

function buildConversationMetadata(conversationId, title, pinned, updatedAt, libraryDocumentId = null) {
    return JSON.stringify({
        conversation_id: conversationId,
        conversation_title: title,
        pinned: Boolean(pinned),
        updated_at: updatedAt,
        library_document_id: libraryDocumentId || null
    });
}

function isMeaningfulPrompt(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';

    return raw
        .replace(/^(hi|hello|hey|thanks|thank you|please|can you|could you|would you|help me|i need)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function generateConversationTitle(prompt) {
    const meaningfulPrompt = isMeaningfulPrompt(prompt);
    if (!meaningfulPrompt) return 'New Conversation';

    const words = meaningfulPrompt
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean)
        .filter((word) => !/^(a|an|the|and|or|but|for|to|of|in|on|with|my|our|your|is|are|can|could|would|should|please|help|tell|show|give|need|want|use|from|about|into|this|that|these|those|i|we|you|it|be|do|does|did|what|when|where|why|how|who|which|hi|hello|hey)$/i.test(word))
        .slice(0, 12);

    if (!words.length) return 'New Conversation';

    const targetWords = Math.min(8, Math.max(4, words.length));
    const titleWords = words.slice(0, targetWords);
    return titleWords.join(' ');
}

function formatConversationTimestamp(value) {
    if (!value) return 'Just now';

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Just now';

    return date.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
    });
}

function getConversationById(conversationId) {
    return conversationHistory.find((conversation) => conversation.id === conversationId) || null;
}

function ensureActiveConversation() {
    if (activeConversationId && getConversationById(activeConversationId)) {
        return getConversationById(activeConversationId);
    }

    const fallback = createConversationRecord(createConversationId(), 'New Conversation');
    conversationHistory = [fallback, ...conversationHistory.filter((conversation) => conversation.id !== fallback.id)];
    activeConversationId = fallback.id;
    return fallback;
}

function setActiveConversation(conversationId) {
    const conversation = getConversationById(conversationId);
    if (!conversation) return;

    activeConversationId = conversation.id;
    persistedConversationTurns = (conversation.messages || []).map((entry) => ({ ...entry }));
    activeLibraryDocumentId = conversation.messages?.[conversation.messages.length - 1]?.library_document_id || null;
    const libraryState = getLibrarySearchStateFromConversation();
    pendingLibraryResults = libraryState.results.length ? libraryState.results : null;
    pendingLibraryQuery = libraryState.query || null;
    renderPersistedConversationHistory({ forceScroll: true });
    renderConversationHistoryList();
}

function updateConversationTitle(conversationId, title) {
    const conversation = getConversationById(conversationId);
    if (!conversation) return;

    conversation.title = title || 'New Conversation';
    conversation.updated_at = conversation.updated_at || new Date().toISOString();
    renderConversationHistoryList();
}

function startNewConversation() {
    const conversationId = createConversationId();
    activeConversationId = conversationId;
    activeLibraryDocumentId = null;
    pendingLibraryResults = null;
    pendingLibraryQuery = null;
    conversationHistory = [
        createConversationRecord(conversationId, 'New Conversation'),
        ...conversationHistory.filter((conversation) => conversation.id !== conversationId)
    ];
    persistedConversationTurns = [];
    showConversationWelcomeCard();
    renderConversationHistoryList();
    if (window.innerWidth <= 1024) window.closeMsofiMobileSidebar?.();
    document.getElementById('chat-text-input')?.focus();
}

function renameActiveConversation() {
    const conversation = getConversationById(activeConversationId);
    if (!conversation) {
        showFeedback({ title: 'Nothing to rename', body: 'Start or select a conversation first.', tone: 'info' });
        return;
    }

    const overlay = openModalOverlay('Rename conversation requested', 'renameActiveConversation');
    if (!overlay) return;

    overlay.innerHTML = `
        <form class="msofi-modal-card" role="dialog" aria-modal="true" aria-labelledby="msofi-rename-title">
            <div class="msofi-modal-header">
                <div>
                    <div class="msofi-modal-title" id="msofi-rename-title">Rename conversation</div>
                    <p class="msofi-toast-body">Choose a clear name for this conversation.</p>
                </div>
            </div>
            <label class="msofi-rename-label" for="msofi-conversation-name">Conversation name</label>
            <input id="msofi-conversation-name" class="form-control" type="text" maxlength="80" required value="${escapeHtml(conversation.title || '')}">
            <div class="msofi-modal-actions">
                <button type="button" class="btn-secondary" data-action="cancel">Cancel</button>
                <button type="submit" class="btn-primary">Save name</button>
            </div>
        </form>
    `;

    const form = overlay.querySelector('form');
    const nameInput = overlay.querySelector('#msofi-conversation-name');
    const returnFocus = document.getElementById('msofi-topbar-menu-btn');
    const close = () => {
        hideModalOverlay('Rename conversation closed', 'renameActiveConversation');
        returnFocus?.focus();
    };
    nameInput?.focus();
    nameInput?.select();

    overlay.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            close();
            return;
        }
        if (event.key !== 'Tab') return;

        const focusable = Array.from(overlay.querySelectorAll('input:not([disabled]), button:not([disabled])'));
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
        }
    });

    overlay.querySelector('[data-action="cancel"]')?.addEventListener('click', close);
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) close();
    });
    form?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const title = String(nameInput?.value || '').trim();
        if (!title) {
            nameInput?.focus();
            return;
        }

        const oldTitle = conversation.title;
        const oldUpdatedAt = conversation.updated_at;
        conversation.title = title;
        renderConversationHistoryList();
        close();

        try {
            await persistConversationMetadata(conversation.id, title, conversation.pinned);
            showFeedback({
                title: 'Conversation renamed',
                body: currentUser?.id && conversation.messages.length
                    ? 'The new name has been saved.'
                    : 'The name is saved for this session and will be included when you send a message.',
                tone: 'success'
            });
        } catch (error) {
            conversation.title = oldTitle;
            conversation.updated_at = oldUpdatedAt;
            renderConversationHistoryList();
            console.error('Unable to save conversation name:', error);
            showFeedback({ title: 'Rename failed', body: error?.message || 'The conversation name could not be saved.', tone: 'error' });
        }
    });
}

function findRenderedTurnBubbles(prompt, response) {
    const viewport = document.getElementById('messages-viewport');
    if (!viewport) return null;

    const userBubbles = Array.from(viewport.querySelectorAll('.ai-message-bubble-user'));
    const userBubble = userBubbles.reverse().find((bubble) =>
        bubble.dataset.messageText === prompt ||
        (prompt === 'Uploaded attachment' && bubble.querySelector('.msofi-message-attachment'))
    );
    const assistantBubbles = Array.from(viewport.querySelectorAll('.ai-message-bubble[data-role="assistant"]'));
    const assistantBubble = assistantBubbles.reverse().find((bubble) => bubble.dataset.messageText === response);
    return userBubble && assistantBubble ? { userBubble, assistantBubble } : null;
}

function hasRenderedPersistedTurn(turnId) {
    const viewport = document.getElementById('messages-viewport');
    return Array.from(viewport?.querySelectorAll('[data-persisted-turn-id]') || [])
        .some((bubble) => bubble.dataset.persistedTurnId === turnId);
}

function addMessageToConversation(conversationId, prompt, response, rowId, createdAt, libraryDocumentId = activeLibraryDocumentId, preserveLiveBubbles = false) {
    const conversation = getConversationById(conversationId) || createConversationRecord(conversationId, 'New Conversation', createdAt || new Date().toISOString());
    if (!conversationHistory.some((entry) => entry.id === conversationId)) {
        conversationHistory = [conversation, ...conversationHistory];
    }

    const message = {
        id: rowId || `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        prompt: String(prompt || '').trim(),
        response: String(response || '').trim(),
        created_at: createdAt || new Date().toISOString(),
        library_document_id: libraryDocumentId || null
    };

    const existingMessage = conversation.messages.find((entry) => entry.id === message.id);
    if (!existingMessage) {
        conversation.messages.push(message);
    }

    conversation.updated_at = message.created_at;
    if (!conversation.title || conversation.title === 'New Conversation') {
        const inferredTitle = generateConversationTitle(message.prompt);
        conversation.title = inferredTitle;
    }

    if (activeConversationId === conversationId) {
        persistedConversationTurns = conversation.messages.map((entry) => ({ ...entry }));
        const liveBubbles = preserveLiveBubbles ? findRenderedTurnBubbles(message.prompt, message.response) : null;
        if (liveBubbles && rowId) {
            liveBubbles.userBubble.dataset.persistedTurnId = rowId;
            liveBubbles.assistantBubble.dataset.persistedTurnId = rowId;
        } else {
            renderPersistedConversationHistory();
        }
    }

    renderConversationHistoryList();
}

function getFilteredConversationList() {
    return conversationHistory
        .filter((conversation) => !conversation.pinned && !conversation.deleted)
        .filter((conversation) => {
            const query = (conversationHistorySearchQuery || '').trim().toLowerCase();
            if (!query) return true;
            return `${conversation.title || ''} ${conversation.messages?.map((entry) => `${entry.prompt || ''} ${entry.response || ''}`).join(' ')}`.toLowerCase().includes(query);
        })
        .sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0));
}

function getFilteredPinnedConversationList() {
    return conversationHistory
        .filter((conversation) => conversation.pinned && !conversation.deleted)
        .filter((conversation) => {
            const query = (conversationHistorySearchQuery || '').trim().toLowerCase();
            if (!query) return true;
            return `${conversation.title || ''} ${conversation.messages?.map((entry) => `${entry.prompt || ''} ${entry.response || ''}`).join(' ')}`.toLowerCase().includes(query);
        })
        .sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0));
}

function renderConversationHistoryList() {
    const list = document.getElementById('chat-history-list');
    const section = document.getElementById('conversation-history-section');
    const count = document.getElementById('conversation-history-count');
    const currentTitle = document.getElementById('msofi-current-chat-title');

    if (!list || !section) return;

    const visibleConversations = getFilteredConversationList();
    const pinnedConversations = getFilteredPinnedConversationList();

    const orderedConversations = [...pinnedConversations, ...visibleConversations];
    const activeConversation = getConversationById(activeConversationId);
    if (currentTitle) currentTitle.textContent = activeConversation?.title || 'New chat';
    const isAuthenticated = Boolean(currentUser?.id);
    section.hidden = false;

    if (count) {
        count.textContent = String(conversationHistory.filter((conversation) => !conversation.deleted).length);
    }

    if (!orderedConversations.length) {
        list.innerHTML = isAuthenticated
            ? '<p class="conversation-history-empty">No previous chat history found.</p>'
            : '<p class="conversation-history-empty">Sign in to save this workspace history across devices.</p>';
        return;
    }

    list.innerHTML = orderedConversations.map((conversation) => {
        const isActive = activeConversationId === conversation.id;
        const title = escapeHtml(conversation.title || 'New Conversation');

        return `
            <button type="button" class="conversation-history-title-only ${isActive ? 'active' : ''}" data-action="open" data-conversation-id="${conversation.id}" ${isActive ? 'aria-current="true"' : ''} title="${title}">
                ${title}
            </button>
        `;
    }).join('');

    list.querySelectorAll('[data-action="open"]').forEach((button) => {
        button.addEventListener('click', () => {
            const conversationId = button.getAttribute('data-conversation-id');
            const conversation = getConversationById(conversationId);
            if (!conversation) return;
            setActiveConversation(conversationId);
        });
    });
}

async function persistConversationMetadata(conversationId, title, pinned = false, deleted = false) {
    if (!currentUser?.id || !conversationId) return;

    const conversation = getConversationById(conversationId);
    if (!conversation) return;

    const updatedAt = new Date().toISOString();
    const libraryDocumentId = conversation.messages?.[conversation.messages.length - 1]?.library_document_id || null;
    const metadata = buildConversationMetadata(conversationId, title || 'New Conversation', pinned, updatedAt, libraryDocumentId);
    const messageIds = (conversation.messages || []).map((entry) => entry.id).filter(Boolean);

    if (!messageIds.length) return;

    const { error } = await supabase
        .from('ai_chat_history')
        .update({ model: metadata })
        .in('id', messageIds)
        .eq('user_id', currentUser.id);

    if (error) throw error;
    conversation.updated_at = updatedAt;
}

async function deleteCurrentConversation() {
    const conversation = getConversationById(activeConversationId);
    if (!conversation) return;

    const conversationId = conversation.id;
    const remainingConversations = conversationHistory.filter((entry) => entry.id !== conversationId && !entry.deleted);

    if (currentUser?.id) {
        const messageIds = (conversation.messages || []).map((entry) => entry.id).filter(Boolean);
        if (messageIds.length) {
            const { error } = await supabase
                .from('ai_chat_history')
                .delete()
                .in('id', messageIds)
                .eq('user_id', currentUser.id);
            if (error) throw error;
        }
    }

    conversation.deleted = true;
    conversation.updated_at = new Date().toISOString();
    conversationHistory = conversationHistory.filter((entry) => entry.id !== conversationId);

    if (remainingConversations.length) {
        const nextConversation = [...remainingConversations].sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0))[0];
        activeConversationId = nextConversation?.id || null;
        persistedConversationTurns = (nextConversation?.messages || []).map((entry) => ({ ...entry }));
        activeLibraryDocumentId = nextConversation?.messages?.[nextConversation.messages.length - 1]?.library_document_id || null;
        renderPersistedConversationHistory({ forceScroll: true });
    } else {
        activeConversationId = null;
        activeLibraryDocumentId = null;
        persistedConversationTurns = [];
        showConversationWelcomeCard();
    }

    renderConversationHistoryList();
    renderPersistedConversationHistory({ forceScroll: true });
    showFeedback({ title: 'Conversation deleted', body: 'The selected chat was removed from your workspace.', tone: 'success' });
}

async function getAuthenticatedUserId() {
    if (currentUser?.id) return currentUser.id;

    try {
        const { data: { user }, error } = await supabase.auth.getUser();
        if (error) throw error;
        if (user?.id) {
            currentUser = currentUser ? { ...currentUser, id: user.id } : { id: user.id };
            return user.id;
        }
    } catch (err) {
        console.warn('Unable to resolve authenticated user id for ai_usage write:', err?.message || err);
    }

    return null;
}

function setupAuthStateListener() {
    if (typeof supabase?.auth?.onAuthStateChange !== 'function') return;

    supabase.auth.onAuthStateChange(async (event, session) => {
        if (event === 'SIGNED_OUT') {
            currentUser = null;
            conversationHistory = [];
            activeConversationId = null;
            activeLibraryDocumentId = null;
            pendingLibraryResults = null;
            pendingLibraryQuery = null;
            persistedConversationTurns = [];
            showConversationWelcomeCard();
            renderConversationHistoryList();
            window.location.replace('../index.html');
            return;
        }

        if (session?.user) {
            currentUser = session.user;
            await loadUserProfile();
            if (event === 'USER_UPDATED' && currentUser.email) {
                try {
                    await syncAuthenticatedProfileEmail();
                } catch (error) {
                    console.error('Unable to synchronize the confirmed account email:', error);
                }
            }
            await fetchOrInitDailyUsage();
            renderLimitTracker();
            await loadPersistedConversationHistory();
        }
    });
}

document.addEventListener('DOMContentLoaded', async () => {
    hideModalOverlay('Startup begin', 'DOMContentLoaded');
    setupThemeSwitcher();

    try {
        debugLog('START:', 'loadUserProfile');
        const session = await authAPI.checkSession(true);
        if (!session?.user) return;
        currentUser = session.user;
        debugLog('SUCCESS:', 'loadUserProfile');
    } catch (err) {
        console.error('FAILED:', 'loadUserProfile', err);
        authAPI.redirectToLogin('/pages/msofi-ai.html');
        return;
    }

    try {
        debugLog('START:', 'loadUserProfile');
        await loadUserProfile();
        debugLog('SUCCESS:', 'loadUserProfile');
        try {
            await syncAuthenticatedProfileEmail();
        } catch (err) {
            console.error('Unable to synchronize the account email:', err);
        }
    } catch (err) {
        console.error('FAILED:', 'loadUserProfile', err);
        console.warn('Profile bootstrap warning:', err?.message || err);
        userProfile = {
            role: null,
            full_name: currentUser?.user_metadata?.full_name || currentUser?.email || 'Msofi Guest',
            username: currentUser?.user_metadata?.username || '',
            bio: '',
            district: '',
            occupation: '',
            education: '',
            email: currentUser?.email || ''
        };
    }

    try {
        debugLog('START:', 'fetchOrInitDailyUsage');
        await fetchOrInitDailyUsage();
        debugLog('SUCCESS:', 'fetchOrInitDailyUsage');
    } catch (err) {
        console.error('FAILED:', 'fetchOrInitDailyUsage', err);
        console.warn('Usage bootstrap warning:', err?.message || err);
        currentDailyUsage = { chat_count: 0, pdf_upload_count: 0, image_gen_count: 0 };
    }

    debugLog('START:', 'renderLimitTracker');
    renderLimitTracker();
    debugLog('SUCCESS:', 'renderLimitTracker');

    try {
        debugLog('START:', 'setupSidebarNavigation');
        setupSidebarNavigation();
        debugLog('SUCCESS:', 'setupSidebarNavigation');
    } catch (err) {
        console.error('FAILED:', 'setupSidebarNavigation', err);
    }

    try {
        debugLog('START:', 'setupAccountMenu');
        setupAccountMenu();
        debugLog('SUCCESS:', 'setupAccountMenu');
    } catch (err) {
        console.error('FAILED:', 'setupAccountMenu', err);
    }

    try {
        debugLog('START:', 'setupConversationHistorySearch');
        setupConversationHistorySearch();
        debugLog('SUCCESS:', 'setupConversationHistorySearch');
    } catch (err) {
        console.error('FAILED:', 'setupConversationHistorySearch', err);
    }

    try {
        debugLog('START:', 'setupMessageViewportAutoScroll');
        setupMessageViewportAutoScroll();
        debugLog('SUCCESS:', 'setupMessageViewportAutoScroll');
    } catch (err) {
        console.error('FAILED:', 'setupMessageViewportAutoScroll', err);
    }

    try {
        debugLog('START:', 'setupMessagingSubmission');
        setupMessagingSubmission();
        debugLog('SUCCESS:', 'setupMessagingSubmission');
    } catch (err) {
        console.error('FAILED:', 'setupMessagingSubmission', err);
    }

    window.addEventListener('focus', () => scrollViewportToBottom());
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') scrollViewportToBottom();
    });

    try {
        debugLog('START:', 'loadPersistedConversationHistory');
        await loadPersistedConversationHistory();
        debugLog('SUCCESS:', 'loadPersistedConversationHistory');
    } catch (err) {
        console.error('FAILED:', 'loadPersistedConversationHistory', err);
        console.warn('Conversation bootstrap warning:', err?.message || err);
        conversationHistory = [];
        activeConversationId = null;
        activeLibraryDocumentId = null;
        persistedConversationTurns = [];
        showConversationWelcomeCard();
        renderConversationHistoryList();
    }

    await safeBootstrap('auth state listener', async () => {
        setupAuthStateListener();
    });

    await safeBootstrap('mode switcher', async () => {
        setupModeSwitcher();
    });

    await safeBootstrap('AI tools menu', async () => {
        setupComposerToolsMenu();
    });

    await safeBootstrap('topbar controls', async () => {
        setupTopbarControls();
    });

    await safeBootstrap('chat lifecycle', async () => {
        setupChatLifecycle();
    });

    await safeBootstrap('sidebar navigation', async () => {
        setupSidebarNavigation();
    });

    await safeBootstrap('account menu', async () => {
        setupAccountMenu();
    });

    await safeBootstrap('attachment flow', async () => {
        setupAttachmentFlow();
    });

    await safeBootstrap('voice input', async () => {
        setupVoiceInput();
    });

    await safeBootstrap('message submission', async () => {
        setupMessagingSubmission();
    });

    await safeBootstrap('conversation search', async () => {
        setupConversationHistorySearch();
    });

    await safeBootstrap('profile sync updates', async () => {
        subscribeToProfileUpdates((payload) => {
            if (!payload) return;
            if (payload.profile_photo) {
                userProfile = userProfile ? { ...userProfile, profile_photo: payload.profile_photo } : { profile_photo: payload.profile_photo };
                refreshProfileUI();
            }
        });
    });

    hideModalOverlay('Initialization complete', 'DOMContentLoaded');
    dismissSplashLoader();
});

// ==========================================
// 1. SPLASH LOADER TRANSITION
// ==========================================
function dismissSplashLoader() {
    const splash = document.getElementById('ai-splash');
    if (!splash) return;

    splash.classList.add('hidden');
    splash.setAttribute('aria-hidden', 'true');
    splash.style.display = 'none';
    splash.style.visibility = 'hidden';
    splash.style.pointerEvents = 'none';
    splash.style.opacity = '0';
}

// ==========================================
// 2. PROFILE & RESOURCE LIMIT INGESTION
// ==========================================
async function loadUserProfile() {
    try {
        if (!currentUser?.id) {
            userProfile = {
                role: null,
                full_name: currentUser?.user_metadata?.full_name || 'Msofi Guest',
                username: currentUser?.user_metadata?.username || '',
                bio: '',
                district: '',
                occupation: '',
                education: '',
                email: currentUser?.email || ''
            };
        } else {
            const { data, error } = await supabase
                .from('profiles')
                .select('role, full_name, username, bio, district, occupation, education, profile_photo, email, phone, created_at')
                .eq('id', currentUser.id)
                .maybeSingle();

            if (error) throw error;
            userProfile = data || {};

            if (!userProfile?.full_name && currentUser?.user_metadata?.full_name) {
                userProfile.full_name = currentUser.user_metadata.full_name;
            }
            if (!userProfile?.email && currentUser?.email) {
                userProfile.email = currentUser.email;
            }
        }

        const badgeContainer = document.getElementById('user-badge-container');
        if (badgeContainer) {
            const isPremium = ['premium_user', 'super_admin'].includes(userProfile?.role);
            badgeContainer.innerHTML = isPremium 
                ? `<span class="badge badge-premium">PREMIUM PASS</span>` 
                : `<span class="badge badge-verified" style="color:#333333; border-color:rgba(0,0,0,0.12);">FREE TIER</span>`;
        }
        refreshProfileUI();
    } catch (err) {
        console.warn('Profile load warning:', err?.message || err);
        userProfile = {
            role: null,
            full_name: currentUser?.user_metadata?.full_name || currentUser?.email || 'Msofi Guest',
            username: currentUser?.user_metadata?.username || '',
            bio: '',
            district: '',
            occupation: '',
            education: '',
            email: currentUser?.email || ''
        };
        const badgeContainer = document.getElementById('user-badge-container');
        if (badgeContainer) {
            badgeContainer.innerHTML = `<span class="badge badge-verified" style="color:#333333; border-color:rgba(0,0,0,0.12);">FREE TIER</span>`;
        }
        refreshProfileUI();
    }
}

async function syncAuthenticatedProfileEmail() {
    if (!currentUser?.id || !currentUser.email || userProfile?.email === currentUser.email) return;

    const { error } = await supabase.rpc('sync_my_profile_email');
    if (error) throw error;
    userProfile = { ...(userProfile || {}), email: currentUser.email };
}

async function fetchOrInitDailyUsage() {
    const today = new Date().toISOString().split('T')[0];
    const userId = await getAuthenticatedUserId();

    if (!userId) {
        currentDailyUsage = { chat_count: 0, pdf_upload_count: 0, image_gen_count: 0 };
        return;
    }

    try {
        // Query daily log record safely
        const { data, error } = await supabase
            .from('ai_usage')
            .select('chat_count, pdf_upload_count, image_gen_count')
            .eq('user_id', userId)
            .eq('request_date', today)
            .maybeSingle();

        if (error) {
            console.warn("ai_usage lookup warning:", error.message);
        }

        if (data) {
            currentDailyUsage = data;
        } else {
            // Register standard ledger entry for today if absent
            const { data: inserted, error: insertErr } = await supabase
                .from('ai_usage')
                .insert({
                    user_id: userId,
                    request_date: today,
                    chat_count: 0,
                    pdf_upload_count: 0,
                    image_gen_count: 0
                })
                .select('chat_count, pdf_upload_count, image_gen_count')
                .single();

            if (insertErr) throw insertErr;
            currentDailyUsage = inserted;
        }
    } catch (err) {
        console.error('Failed to initialize local usage ledger:', err.message);
        // Fallback gracefully to prevent UI thread lockups
        currentDailyUsage = { chat_count: 0, pdf_upload_count: 0, image_gen_count: 0 };
    }
}

function renderLimitTracker() {
    const tracker = document.getElementById('ai-limit-tracker');
    if (!tracker) return;

    const isPremium = ['premium_user', 'super_admin'].includes(userProfile?.role);
    if (isPremium) {
        tracker.textContent = 'Msofi AI Mode: Unlimited Access Enabled';
        tracker.style.display = 'block';
    } else {
        const pdfLeft = Math.max(0, 1 - currentDailyUsage.pdf_upload_count);
        const imgLeft = Math.max(0, 2 - currentDailyUsage.image_gen_count);
        tracker.innerHTML = `Daily Limits left: Document Analysis: <strong>${pdfLeft}/1</strong> | Images: <strong>${imgLeft}/2</strong>`;
        tracker.style.display = 'block';
    }
}

function getConversationWelcomeMarkup() {
    return `
        <div id="welcome-message-card" class="msofi-welcome-card">
            <img class="msofi-welcome-art" src="../assets/Icon.png?v=2026.12.19.2" alt="Msofi AI assistant mascot">
            <p class="msofi-welcome-eyebrow">Your thoughtful AI assistant</p>
            <h1>How can I help you today?</h1>
            <p class="msofi-welcome-description">Ask Msofi AI anything. Let’s explore, create and solve problems together.</p>
            <div class="msofi-starter-prompts" aria-label="Suggested prompts">
                <button type="button" class="msofi-starter-prompt" data-starter-prompt="Help me write a clear, engaging introduction for an article about a topic I care about.">
                    <span class="msofi-starter-prompt-title">Writing & creativity</span>
                    <span>Shape an idea into a first draft</span>
                </button>
                <button type="button" class="msofi-starter-prompt" data-starter-prompt="Explain a topic I’m learning in simple steps, then give me a short example.">
                    <span class="msofi-starter-prompt-title">Learning & research</span>
                    <span>Understand a new topic, step by step</span>
                </button>
                <button type="button" class="msofi-starter-prompt" data-starter-prompt="Help me debug a programming problem. I’ll share the code and explain what I expected to happen.">
                    <span class="msofi-starter-prompt-title">Programming</span>
                    <span>Work through a coding challenge</span>
                </button>
                <button type="button" class="msofi-starter-prompt" data-starter-prompt="Help me turn a business or project goal into a practical plan with clear next steps.">
                    <span class="msofi-starter-prompt-title">Business & productivity</span>
                    <span>Make a practical plan with next steps</span>
                </button>
            </div>
        </div>
    `;
}

function showConversationWelcomeCard() {
    const viewport = document.getElementById('messages-viewport');
    if (!viewport) return;

    releaseMessagePreviewUrls(viewport);
    suppressAutoScroll = true;
    viewport.innerHTML = getConversationWelcomeMarkup();
    viewport.scrollTop = 0;
    hideScrollToBottomButton();
}

function releaseMessagePreviewUrls(viewport) {
    viewport.querySelectorAll('[data-attachment-preview-url]').forEach((bubble) => {
        URL.revokeObjectURL(bubble.dataset.attachmentPreviewUrl);
    });
}

function renderPersistedConversationHistory({ forceScroll = false } = {}) {
    const viewport = document.getElementById('messages-viewport');
    if (!viewport) return;

    if (!persistedConversationTurns.length) {
        if (!document.getElementById('welcome-message-card')) {
            showConversationWelcomeCard();
        }
        return;
    }

    const previousScrollTop = viewport.scrollTop;
    const shouldStickToBottom = forceScroll || isViewportNearBottom(viewport);
    if (!shouldStickToBottom) suppressAutoScroll = true;

    releaseMessagePreviewUrls(viewport);
    viewport.innerHTML = '';
    persistedConversationTurns.forEach((turn) => {
        appendMessageBubble('user', turn.prompt, false, null, null, turn.id, false);
        appendMessageBubble('msofi', turn.response, false, null, null, turn.id, false);
    });
    window.requestAnimationFrame(() => {
        if (shouldStickToBottom) {
            scrollViewportToBottom(true);
            return;
        }

        viewport.scrollTop = Math.min(previousScrollTop, viewport.scrollHeight - viewport.clientHeight);
        updateScrollToBottomButton();
    });
}

async function loadPersistedConversationHistory() {
    if (!currentUser?.id) {
        conversationHistory = [];
        activeConversationId = null;
        activeLibraryDocumentId = null;
        persistedConversationTurns = [];
        showConversationWelcomeCard();
        renderConversationHistoryList();
        return;
    }

    try {
        const { data, error } = await supabase
            .from('ai_chat_history')
            .select('id, prompt, response, created_at, model')
            .eq('user_id', currentUser.id)
            .order('created_at', { ascending: true });

        if (error) throw error;

        const groupedConversations = new Map();
        (data || []).forEach((row) => {
            const metadata = parseConversationMetadata(row.model);
            const conversationId = metadata.conversation_id || `conv-${row.id}`;
            if (!groupedConversations.has(conversationId)) {
                groupedConversations.set(conversationId, createConversationRecord(conversationId, metadata.conversation_title || generateConversationTitle(row.prompt), metadata.updated_at || row.created_at));
                groupedConversations.get(conversationId).pinned = Boolean(metadata.pinned);
            }

            const conversation = groupedConversations.get(conversationId);
            conversation.messages.push({
                id: row.id,
                prompt: row.prompt || '',
                response: row.response || '',
                created_at: row.created_at,
                library_document_id: metadata.library_document_id || null
            });
            conversation.updated_at = metadata.updated_at || row.created_at || conversation.updated_at;
            if (conversation.title === 'New Conversation' || conversation.title === 'Conversation') {
                conversation.title = metadata.conversation_title || generateConversationTitle(row.prompt);
            }
        });

        conversationHistory = Array.from(groupedConversations.values())
            .sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0));

        if (!activeConversationId && conversationHistory.length) {
            activeConversationId = conversationHistory[0].id;
        }

        const activeConversation = getConversationById(activeConversationId);
        persistedConversationTurns = (activeConversation?.messages || []).map((entry) => ({ ...entry }));
        activeLibraryDocumentId = activeConversation?.messages?.[activeConversation.messages.length - 1]?.library_document_id || null;
        const libraryState = getLibrarySearchStateFromConversation();
        pendingLibraryResults = libraryState.results.length ? libraryState.results : null;
        pendingLibraryQuery = libraryState.query || null;
        renderPersistedConversationHistory({ forceScroll: true });
        renderConversationHistoryList();
        subscribeToConversationHistory();
    } catch (err) {
        console.error('Failed to restore Msofi AI conversation history:', err.message);
        conversationHistory = [];
        activeConversationId = null;
        activeLibraryDocumentId = null;
        persistedConversationTurns = [];
        renderPersistedConversationHistory({ forceScroll: true });
        renderConversationHistoryList();
    }
}

function subscribeToConversationHistory() {
    if (!currentUser?.id) return;

    if (aiConversationSubscription) {
        try {
            supabase.removeChannel(aiConversationSubscription);
        } catch (err) {
            console.warn('Unable to remove previous conversation subscription:', err?.message || err);
        }
    }

    aiConversationSubscription = supabase.channel(`msofi-ai-history-${currentUser.id}`);
    aiConversationSubscription
        .on('postgres_changes', {
            event: 'INSERT',
            schema: 'public',
            table: 'ai_chat_history',
            filter: `user_id=eq.${currentUser.id}`
        }, (payload) => {
            const row = payload.new;
            if (!row) return;
            const metadata = parseConversationMetadata(row.model);
            const conversationId = metadata.conversation_id || `conv-${row.id}`;
            const conversation = getConversationById(conversationId) || createConversationRecord(conversationId, metadata.conversation_title || generateConversationTitle(row.prompt), row.created_at);
            if (!conversationHistory.some((entry) => entry.id === conversationId)) {
                conversationHistory = [conversation, ...conversationHistory];
            }

            const alreadyExists = conversation.messages?.some((entry) => entry.id === row.id);
            if (!alreadyExists) {
                conversation.messages.push({
                    id: row.id,
                    prompt: row.prompt || '',
                    response: row.response || '',
                    created_at: row.created_at,
                    library_document_id: metadata.library_document_id || null
                });
                conversation.updated_at = row.created_at;
                conversation.title = metadata.conversation_title || conversation.title || generateConversationTitle(row.prompt);
                conversation.pinned = Boolean(metadata.pinned);
                if (activeConversationId === conversationId) {
                    persistedConversationTurns = conversation.messages.map((entry) => ({ ...entry }));
                    activeLibraryDocumentId = metadata.library_document_id || null;
                    const liveTurn = submissionInFlight
                        ? findRenderedTurnBubbles(row.prompt || '', row.response || '')
                        : null;
                    if (liveTurn) {
                        liveTurn.userBubble.dataset.persistedTurnId = row.id;
                        liveTurn.assistantBubble.dataset.persistedTurnId = row.id;
                    } else if (!hasRenderedPersistedTurn(row.id)) {
                        renderPersistedConversationHistory();
                    }
                }
                renderConversationHistoryList();
            }
        })
        .on('postgres_changes', {
            event: 'UPDATE',
            schema: 'public',
            table: 'ai_chat_history',
            filter: `user_id=eq.${currentUser.id}`
        }, (payload) => {
            const row = payload.new;
            if (!row) return;
            const metadata = parseConversationMetadata(row.model);
            const conversationId = metadata.conversation_id || `conv-${row.id}`;
            const conversation = getConversationById(conversationId);
            if (!conversation) return;

            const existingMessage = conversation.messages.find((entry) => entry.id === row.id);
            if (existingMessage) {
                existingMessage.prompt = row.prompt || existingMessage.prompt;
                existingMessage.response = row.response || existingMessage.response;
                existingMessage.created_at = row.created_at || existingMessage.created_at;
                existingMessage.library_document_id = metadata.library_document_id || null;
            }
            conversation.title = metadata.conversation_title || conversation.title || generateConversationTitle(row.prompt || '');
            conversation.pinned = Boolean(metadata.pinned);
            conversation.updated_at = metadata.updated_at || row.created_at || conversation.updated_at;
            renderConversationHistoryList();
        })
        .subscribe();
}

async function persistCurrentConversationTurn(prompt, response, libraryDocumentId = activeLibraryDocumentId) {
    if (!currentUser?.id) return;

    const normalizedPrompt = String(prompt || '').trim();
    const normalizedResponse = String(response || '').trim();
    if (!normalizedPrompt && !normalizedResponse) return;

    const conversationId = activeConversationId || createConversationId();
    if (!activeConversationId) {
        activeConversationId = conversationId;
        const newConversation = createConversationRecord(conversationId, generateConversationTitle(normalizedPrompt), new Date().toISOString());
        conversationHistory = [newConversation, ...conversationHistory.filter((entry) => entry.id !== conversationId)];
        persistedConversationTurns = [];
    }

    try {
        const metadata = buildConversationMetadata(
            conversationId,
            getConversationById(conversationId)?.title || generateConversationTitle(normalizedPrompt),
            getConversationById(conversationId)?.pinned || false,
            new Date().toISOString(),
            libraryDocumentId
        );
        const { data, error } = await supabase
            .from('ai_chat_history')
            .insert({
                user_id: currentUser.id,
                prompt: normalizedPrompt || 'Uploaded attachment',
                response: normalizedResponse || 'No response captured',
                model: metadata
            })
            .select('id, created_at')
            .single();

        if (error) throw error;

        addMessageToConversation(
            conversationId,
            normalizedPrompt || 'Uploaded attachment',
            normalizedResponse || 'No response captured',
            data?.id,
            data?.created_at,
            libraryDocumentId,
            true
        );
    } catch (err) {
        console.warn('Unable to persist Msofi AI conversation history:', err?.message || err);
    }
}

async function updateConversationTurnResponse(turnId, response, libraryDocumentId = activeLibraryDocumentId) {
    const conversation = getConversationById(activeConversationId);
    const turn = conversation?.messages?.find((entry) => entry.id === turnId);
    if (!conversation || !turn) {
        throw new Error('The conversation turn to regenerate is no longer available.');
    }

    const updatedAt = new Date().toISOString();
    if (currentUser?.id) {
        const metadata = buildConversationMetadata(
            conversation.id,
            conversation.title || generateConversationTitle(turn.prompt),
            conversation.pinned || false,
            updatedAt,
            libraryDocumentId
        );
        const { data, error } = await supabase
            .from('ai_chat_history')
            .update({ response, model: metadata })
            .eq('id', turnId)
            .eq('user_id', currentUser.id)
            .select('id')
            .single();
        if (error) throw error;
        if (!data?.id) throw new Error('The regenerated response was not saved to chat history.');
    }

    turn.response = response;
    turn.created_at = updatedAt;
    turn.library_document_id = libraryDocumentId || null;
    conversation.updated_at = updatedAt;
    persistedConversationTurns = conversation.messages.map((entry) => ({ ...entry }));
    renderConversationHistoryList();
    renderPersistedConversationHistory();
}

// Increment local resource counters upon message dispatch success
async function incrementUsage(field) {
    const today = new Date().toISOString().split('T')[0];
    const updatePayload = {};
    updatePayload[field] = currentDailyUsage[field] + 1;
    const userId = await getAuthenticatedUserId();

    if (!userId) {
        return;
    }

    try {
        const { error } = await supabase
            .from('ai_usage')
            .update(updatePayload)
            .eq('user_id', userId)
            .eq('request_date', today);

        if (error) throw error;
        currentDailyUsage[field] = updatePayload[field];
        renderLimitTracker();
    } catch (err) {
        console.error('Usage tally update execution failed:', err.message);
    }
}

// ==========================================
// 3. CONFIGURATION MODE ACTIONS & SAFETY ADVISORIES
// ==========================================
function setupModeSwitcher() {
    const select = document.getElementById('ai-mode-select');
    if (!select || select.dataset.modeSwitcherBound === 'true') return;
    select.dataset.modeSwitcherBound = 'true';
    const modeLabel = document.querySelector('#msofi-mode-toggle span:first-child');
    const imageModeButton = document.getElementById('composer-image-mode-btn');

    select.addEventListener('change', () => {
        const mode = select.value;
        const banner = document.getElementById('ai-disclaimer-banner');
        const selectedOption = select.selectedOptions[0];
        if (modeLabel && selectedOption) modeLabel.textContent = selectedOption.textContent;
        document.querySelectorAll('[data-ai-mode]').forEach((button) => {
            button.setAttribute('aria-checked', String(button.dataset.aiMode === mode));
        });
        if (imageModeButton) {
            const isImageMode = mode === 'image';
            imageModeButton.setAttribute('aria-pressed', String(isImageMode));
            imageModeButton.setAttribute('aria-label', isImageMode ? 'Image analysis mode selected' : 'Switch to image analysis mode');
        }

        if (!banner) return;

        banner.hidden = true;
        banner.innerHTML = '';

        if (mode === 'medical') {
            banner.hidden = false;
            banner.innerHTML = `
                <strong style="color:#000000; text-transform:uppercase; font-size:11px; display:block; margin-bottom:4px;">Medical Information Warning</strong>
                <span style="font-size:12px; color:var(--text-secondary);">Msofi provides educational biological information only. This service is NOT clinical medical advice, diagnostics, or a therapeutic guide. Consult licensed Malawian medical practitioners for treatments.</span>
            `;
        } else if (mode === 'legal') {
            banner.hidden = false;
            banner.innerHTML = `
                <strong style="color:#000000; text-transform:uppercase; font-size:11px; display:block; margin-bottom:4px;">Legal Reference Notice</strong>
                <span style="font-size:12px; color:var(--text-secondary);">Msofi legal search facilitates statute index reading and statutory queries. This tool does not constitute licensed legal advice or legal counsel representation.</span>
            `;
        }
    });

    select.dispatchEvent(new Event('change'));
}

function setupComposerToolsMenu() {
    const trigger = document.getElementById('msofi-tools-menu-btn');
    const menu = document.getElementById('msofi-tools-menu');
    const select = document.getElementById('ai-mode-select');
    if (!trigger || !menu || !select || trigger.dataset.menuBound === 'true') return;

    trigger.dataset.menuBound = 'true';
    const items = Array.from(menu.querySelectorAll('[data-ai-mode]'));
    const syncSelectedMode = () => {
        items.forEach((item) => {
            item.setAttribute('aria-checked', String(item.dataset.aiMode === select.value));
        });
    };
    const closeMenu = (restoreFocus = false) => {
        menu.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus) trigger.focus();
    };

    select.addEventListener('change', syncSelectedMode);
    syncSelectedMode();

    trigger.addEventListener('click', () => {
        menu.hidden = !menu.hidden;
        trigger.setAttribute('aria-expanded', String(!menu.hidden));
        if (!menu.hidden) {
            items.find((item) => item.dataset.aiMode === select.value)?.focus();
        }
    });

    items.forEach((item, index) => {
        item.addEventListener('click', () => {
            select.value = item.dataset.aiMode;
            select.dispatchEvent(new Event('change', { bubbles: true }));
            closeMenu(true);
        });
        item.addEventListener('keydown', (event) => {
            let nextIndex = index;
            if (event.key === 'ArrowDown') nextIndex = (index + 1) % items.length;
            else if (event.key === 'ArrowUp') nextIndex = (index - 1 + items.length) % items.length;
            else if (event.key === 'Home') nextIndex = 0;
            else if (event.key === 'End') nextIndex = items.length - 1;
            else if (event.key === 'Escape') {
                event.preventDefault();
                closeMenu(true);
                return;
            } else {
                return;
            }
            event.preventDefault();
            items[nextIndex]?.focus();
        });
    });

    document.addEventListener('click', (event) => {
        if (!trigger.contains(event.target) && !menu.contains(event.target)) closeMenu();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !menu.hidden) closeMenu(true);
    });
}

window.changeAIMode = () => {
    const select = document.getElementById('ai-mode-select');
    if (select) {
        select.dispatchEvent(new Event('change'));
    }
};

function setupTopbarControls() {
    if (document.body.dataset.msofiTopbarBound === 'true') return;
    document.body.dataset.msofiTopbarBound = 'true';
    const modeButton = document.getElementById('msofi-mode-toggle');
    const modeDropdown = document.getElementById('msofi-mode-dropdown');
    const menuButton = document.getElementById('msofi-topbar-menu-btn');
    const menuPanel = document.getElementById('msofi-topbar-menu');
    const shareBtn = document.getElementById('msofi-share-btn');
    const upgradeBtn = document.getElementById('msofi-topbar-upgrade-btn');
    const select = document.getElementById('ai-mode-select');

    modeButton?.addEventListener('click', () => {
        const isOpen = modeDropdown?.hidden === false;
        if (modeDropdown) modeDropdown.hidden = isOpen;
        modeButton.setAttribute('aria-expanded', String(!isOpen));
    });

    document.addEventListener('click', (event) => {
        if (modeButton && modeDropdown && !modeButton.contains(event.target) && !modeDropdown.contains(event.target)) {
            modeDropdown.hidden = true;
            modeButton.setAttribute('aria-expanded', 'false');
        }
        if (menuButton && menuPanel && !menuButton.contains(event.target) && !menuPanel.contains(event.target)) {
            menuPanel.hidden = true;
            menuButton.setAttribute('aria-expanded', 'false');
        }
    });

    const sidebarToggleBtn = document.getElementById('msofi-sidebar-toggle-btn');
    const sidebarBackdrop = document.getElementById('msofi-sidebar-backdrop');
    const sidebarPanel = document.querySelector('.msofi-sidebar-panel');
    const sidebarCollapseBtn = document.getElementById('sidebar-collapse-btn');
    const isMobileSidebar = () => window.innerWidth <= 1024;
    let closeMobileSidebar = () => {};

    const setSidebarCollapsed = (isCollapsed) => {
        if (!sidebarPanel) return;
        sidebarPanel.classList.toggle('collapsed', isCollapsed);
        if (sidebarCollapseBtn) {
            sidebarCollapseBtn.setAttribute('aria-expanded', String(!isCollapsed));
            sidebarCollapseBtn.setAttribute('aria-label', isCollapsed ? 'Expand sidebar' : 'Collapse sidebar');
            sidebarCollapseBtn.setAttribute('title', isCollapsed ? 'Expand sidebar' : 'Collapse sidebar');
        }
        sidebarToggleBtn?.setAttribute('aria-expanded', String(!isCollapsed));
    };

    const syncSidebarState = (isOpen) => {
        if (!sidebarPanel) return;

        if (isMobileSidebar()) {
            sidebarPanel.classList.remove('collapsed');
            sidebarPanel.classList.toggle('mobile-open', isOpen);
            sidebarPanel.setAttribute('aria-hidden', String(!isOpen));
            sidebarPanel.setAttribute('aria-modal', String(isOpen));
            sidebarPanel.setAttribute('role', 'dialog');
            document.body.classList.toggle('mobile-sidebar-open', isOpen);
            if (isOpen) {
                window.requestAnimationFrame(() => {
                    sidebarPanel.style.display = 'flex';
                    sidebarPanel.style.transform = 'translateX(0)';
                    sidebarPanel.style.opacity = '1';
                    sidebarPanel.style.visibility = 'visible';
                    sidebarPanel.style.pointerEvents = 'auto';
                });
            } else {
                window.requestAnimationFrame(() => {
                    sidebarPanel.style.display = 'none';
                    sidebarPanel.style.transform = 'translateX(-110%)';
                    sidebarPanel.style.opacity = '0';
                    sidebarPanel.style.visibility = 'hidden';
                    sidebarPanel.style.pointerEvents = 'none';
                });
            }
            sidebarToggleBtn?.setAttribute('aria-expanded', String(isOpen));
            return;
        }

        sidebarPanel.classList.remove('mobile-open');
        sidebarPanel.setAttribute('aria-hidden', 'false');
        sidebarPanel.removeAttribute('aria-modal');
        sidebarPanel.removeAttribute('role');
        document.body.classList.remove('mobile-sidebar-open');
        sidebarPanel.style.display = '';
        sidebarPanel.style.transform = '';
        sidebarPanel.style.opacity = '';
        sidebarPanel.style.visibility = '';
        sidebarPanel.style.pointerEvents = '';
        if (isOpen) setSidebarCollapsed(false);
        sidebarToggleBtn?.setAttribute('aria-expanded', String(!sidebarPanel.classList.contains('collapsed')));
    };

    const closeSidebar = () => {
        const focusWasInSidebar = sidebarPanel?.contains(document.activeElement);
        syncSidebarState(false);
        if (sidebarBackdrop) {
            sidebarBackdrop.classList.remove('visible');
            sidebarBackdrop.hidden = true;
        }
        if (focusWasInSidebar) sidebarToggleBtn?.focus();
    };

    closeMobileSidebar = closeSidebar;
    window.closeMsofiMobileSidebar = closeSidebar;

    const openSidebar = () => {
        syncSidebarState(true);
        if (isMobileSidebar() && sidebarBackdrop) {
            sidebarBackdrop.classList.add('visible');
            sidebarBackdrop.hidden = false;
        }
        if (isMobileSidebar()) {
            sidebarPanel?.querySelector('#new-chat-btn')?.focus();
        }
    };

    sidebarToggleBtn?.addEventListener('click', () => {
        if (isMobileSidebar()) {
            if (sidebarPanel?.classList.contains('mobile-open')) closeSidebar();
            else openSidebar();
        } else {
            setSidebarCollapsed(!sidebarPanel?.classList.contains('collapsed'));
        }
    });

    sidebarBackdrop?.addEventListener('click', closeSidebar);

    menuButton?.addEventListener('click', () => {
        if (!menuPanel) return;
        menuPanel.hidden = !menuPanel.hidden;
        menuButton.setAttribute('aria-expanded', String(!menuPanel.hidden));
        if (!menuPanel.hidden) menuPanel.querySelector('[data-menu-action]')?.focus();
    });

    window.addEventListener('resize', () => {
        if (!isMobileSidebar()) {
            closeSidebar();
        } else if (sidebarPanel) {
            setSidebarCollapsed(false);
            sidebarPanel.setAttribute('aria-hidden', 'true');
            sidebarPanel.style.display = 'none';
            sidebarBackdrop?.classList.remove('visible');
            if (sidebarBackdrop) sidebarBackdrop.hidden = true;
            sidebarToggleBtn?.setAttribute('aria-expanded', 'false');
        }
    });

    window.addEventListener('orientationchange', () => {
        window.dispatchEvent(new Event('resize'));
    });

    document.addEventListener('fullscreenchange', () => {
        if (window.innerWidth > 1024) {
            closeSidebar();
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            closeSidebar();
            const menuHadFocus = menuPanel?.contains(document.activeElement);
            if (menuPanel) menuPanel.hidden = true;
            menuButton?.setAttribute('aria-expanded', 'false');
            if (menuHadFocus) menuButton?.focus();
            return;
        }

        if (menuPanel && !menuPanel.hidden && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            const items = Array.from(menuPanel.querySelectorAll('[role="menuitem"]'));
            if (!items.length) return;
            const activeIndex = items.indexOf(document.activeElement);
            let nextIndex = activeIndex;
            if (event.key === 'ArrowDown') nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % items.length;
            else if (event.key === 'ArrowUp') nextIndex = activeIndex < 0 ? items.length - 1 : (activeIndex - 1 + items.length) % items.length;
            else if (event.key === 'Home') nextIndex = 0;
            else if (event.key === 'End') nextIndex = items.length - 1;
            event.preventDefault();
            items[nextIndex]?.focus();
        }
        if (event.key === 'Tab' && isMobileSidebar() && sidebarPanel?.classList.contains('mobile-open')) {
            const focusable = Array.from(sidebarPanel.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'))
                .filter((element) => element.offsetParent !== null);
            if (!focusable.length) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && (document.activeElement === first || !sidebarPanel.contains(document.activeElement))) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        }
    });

    menuPanel?.querySelectorAll('[data-menu-action]').forEach((actionButton) => {
        actionButton.addEventListener('click', async () => {
            const action = actionButton.dataset.menuAction;
            menuPanel.hidden = true;
            menuButton?.setAttribute('aria-expanded', 'false');
            menuButton?.focus();

            if (action === 'profile') {
                openProfileModal('overview');
                return;
            }
            if (action === 'history') {
                const historySection = document.getElementById('conversation-history-section');
                const searchInput = document.getElementById('conversation-search-panel-input');
                historySection?.removeAttribute('hidden');
                openConversationSearchPanel();
                searchInput?.focus();
                searchInput?.select();
                return;
            }
            if (action === 'rename') {
                renameActiveConversation();
                return;
            }
            if (action === 'export') {
                const conversations = conversationHistory.map((conversation) => `${conversation.title}\n${conversation.messages.map((entry) => `${entry.prompt}\n${entry.response}`).join('\n\n')}`).join('\n\n---\n\n');
                const blob = new Blob([conversations || 'No conversations available.'], { type: 'text/plain;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = 'msofi-conversations.txt';
                link.click();
                URL.revokeObjectURL(url);
                showFeedback({ title: 'Conversations exported', body: 'Your chat history was exported as a text file.', tone: 'success' });
                return;
            }
            if (action === 'clear-current') {
                showConfirmation({
                    title: 'Start a new conversation?',
                    body: 'Your current conversation will remain in recent chats.',
                    confirmLabel: 'New chat',
                    onConfirm: () => {
                        startNewConversation();
                    }
                });
                return;
            }
            if (action === 'delete-chat') {
                const conversation = getConversationById(activeConversationId);
                if (!conversation) {
                    showFeedback({ title: 'Nothing to delete', body: 'There is no active conversation to remove.', tone: 'info' });
                    return;
                }

                showConfirmation({
                    title: 'Delete this conversation?',
                    body: 'This will permanently remove this conversation from your chat history. This action cannot be undone.',
                    confirmLabel: 'Delete',
                    onConfirm: async () => {
                        await deleteCurrentConversation();
                    }
                });
                return;
            }
            if (action === 'help') {
                window.location.assign('./support.html');
                return;
            }
            if (action === 'about') {
                showAboutMsofiModal();
                return;
            }
            if (action === 'signout') {
                try {
                    await authAPI.signOut();
                    currentUser = null;
                    userProfile = null;
                    window.location.replace('../index.html');
                } catch (err) {
                    console.error('Failed to sign out:', err?.message || err);
                }
                return;
            }
        });
    });

    shareBtn?.addEventListener('click', async () => {
        const conversation = getConversationById(activeConversationId);
        const messageText = (conversation?.messages || [])
            .map((turn) => [`You: ${turn.prompt}`, `Msofi AI: ${turn.response}`].filter(Boolean).join('\n\n'))
            .filter(Boolean)
            .join('\n\n') || 'Msofi AI workspace';
        try {
            if (navigator.share) {
                await navigator.share({ title: conversation?.title || 'Msofi AI conversation', text: messageText });
            } else {
                await navigator.clipboard.writeText(messageText);
                showFeedback({ title: 'Conversation copied', body: 'The active conversation was copied to your clipboard.', tone: 'success' });
            }
        } catch (err) {
            if (err?.name !== 'AbortError') {
                showFeedback({ title: 'Share failed', body: err?.message || 'Unable to share right now.', tone: 'error' });
            }
        }
    });

    upgradeBtn?.addEventListener('click', () => {
        window.location.href = '../pages/payments.html';
    });

    syncSidebarState(!isMobileSidebar() && !sidebarPanel?.classList.contains('collapsed'));
}

// ==========================================
// 4. CHAT HISTORIES & LIFECYCLES
// ==========================================
function createSquareCroppedImage(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const size = Math.min(img.width, img.height);
                const sx = (img.width - size) / 2;
                const sy = (img.height - size) / 2;
                const canvas = document.createElement('canvas');
                canvas.width = 320;
                canvas.height = 320;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, sx, sy, size, size, 0, 0, 320, 320);
                canvas.toBlob((blob) => {
                    if (!blob) {
                        reject(new Error('Unable to prepare profile image.'));
                        return;
                    }
                    resolve(new File([blob], file.name || 'profile-photo.png', { type: file.type || 'image/png' }));
                }, file.type || 'image/png', 0.92);
            };
            img.onerror = () => reject(new Error('Could not read the selected image.'));
            img.src = reader.result;
        };
        reader.onerror = () => reject(new Error('Could not read the selected image.'));
        reader.readAsDataURL(file);
    });
}

function refreshProfileUI() {
    const sidebarProfileAvatar = document.getElementById('msofi-sidebar-profile-avatar');
    const sidebarProfileName = document.getElementById('msofi-sidebar-profile-name');
    const sidebarProfilePlan = document.getElementById('msofi-sidebar-profile-plan');
    const profilePreview = document.querySelector('.msofi-account-photo-preview');

    const isLoggedIn = Boolean(currentUser?.id);

    if (!isLoggedIn) {
        if (sidebarProfileAvatar) {
            sidebarProfileAvatar.textContent = 'M';
            sidebarProfileAvatar.innerHTML = '';
        }
        if (sidebarProfileName) sidebarProfileName.textContent = 'Abraham Msofi';
        if (sidebarProfilePlan) sidebarProfilePlan.textContent = 'Free';
        return;
    }

    const fullName = userProfile?.full_name || currentUser?.user_metadata?.full_name || currentUser?.email || 'Msofi User';
    const isPremium = ['premium_user', 'super_admin'].includes(userProfile?.role);
    const profilePhoto = userProfile?.profile_photo || currentUser?.user_metadata?.profile_photo || '';

    if (sidebarProfileAvatar) {
        if (profilePhoto) {
            sidebarProfileAvatar.innerHTML = `<img src="${profilePhoto}" alt="Profile" class="msofi-account-avatar-img">`;
        } else {
            const initials = String(fullName).split(/\s+/).slice(0, 2).map((part) => part.charAt(0)).join('').toUpperCase() || 'M';
            sidebarProfileAvatar.textContent = initials;
            sidebarProfileAvatar.innerHTML = initials;
        }
    }

    if (sidebarProfileName) sidebarProfileName.textContent = fullName;
    if (sidebarProfilePlan) sidebarProfilePlan.textContent = isPremium ? 'Pro' : 'Free';

    if (profilePreview) {
        profilePreview.src = profilePhoto || '../assets/Icon.png?v=2';
    }
}

function setMenuState() {
    refreshProfileUI();
}

function setupAccountMenu() {
    if (document.body.dataset.msofiAccountMenuBound === 'true') return;
    document.body.dataset.msofiAccountMenuBound = 'true';
    const sidebarProfileTrigger = document.querySelector('.msofi-sidebar-profile-trigger');

    sidebarProfileTrigger?.addEventListener('click', () => {
        openProfileModal('overview');
    });

    refreshProfileUI();
}

function setupChatLifecycle() {
    const newChatBtn = document.getElementById('new-chat-btn');
    const deleteBtn = document.getElementById('delete-history-btn');

    if (newChatBtn) {
        newChatBtn.addEventListener('click', () => {
            startNewConversation();
        });
    }

    if (deleteBtn) {
        deleteBtn.addEventListener('click', async () => {
            if (!currentUser?.id) {
                const viewport = document.getElementById('messages-viewport');
                viewport.innerHTML = '<p style="text-align:center; font-size:14px; color:var(--text-muted); margin-top:40px;">Workspace memory successfully cleared.</p>';
                activeConversationId = null;
                activeLibraryDocumentId = null;
                pendingLibraryResults = null;
                pendingLibraryQuery = null;
                persistedConversationTurns = [];
                showConversationWelcomeCard();
                return;
            }

            showConfirmation({
                title: 'Clear saved conversation history',
                body: 'This will remove the current chat history from your account workspace.',
                confirmLabel: 'Delete history',
                onConfirm: async () => {
                    const conversation = getConversationById(activeConversationId);
                    if (conversation) {
                        conversation.deleted = true;
                        conversation.updated_at = new Date().toISOString();
                        await persistConversationMetadata(activeConversationId, conversation.title || 'New Conversation', conversation.pinned, true);
                    }

                    activeConversationId = null;
                    activeLibraryDocumentId = null;
                    pendingLibraryResults = null;
                    pendingLibraryQuery = null;
                    persistedConversationTurns = [];
                    showConversationWelcomeCard();
                    renderConversationHistoryList();
                    showFeedback({ title: 'History cleared', body: 'Your saved conversation history has been removed.', tone: 'success' });
                }
            });
            return;

        });
    }
}

function setupSidebarNavigation() {
    if (document.body.dataset.msofiSidebarNavigationBound === 'true') return;
    document.body.dataset.msofiSidebarNavigationBound = 'true';
    const sidebar = document.querySelector('.msofi-sidebar-panel');
    const closeDrawerOnSelection = () => {
        if (window.innerWidth <= 1024) {
            window.closeMsofiMobileSidebar?.();
        }
    };
    const collapseBtn = document.getElementById('sidebar-collapse-btn');
    const navButtons = document.querySelectorAll('[data-sidebar-action]');
    const searchInput = document.getElementById('conversation-search-panel-input');
    const modeSelect = document.getElementById('ai-mode-select');

    if (collapseBtn && sidebar) {
        collapseBtn.addEventListener('click', () => {
            if (window.innerWidth > 1024) {
                const isCollapsed = sidebar.classList.toggle('collapsed');
                collapseBtn.setAttribute('aria-expanded', String(!isCollapsed));
                collapseBtn.setAttribute('aria-label', isCollapsed ? 'Expand sidebar' : 'Collapse sidebar');
                collapseBtn.setAttribute('title', isCollapsed ? 'Expand sidebar' : 'Collapse sidebar');
                document.getElementById('msofi-sidebar-toggle-btn')?.setAttribute('aria-expanded', String(!isCollapsed));
            } else {
                window.closeMsofiMobileSidebar?.();
            }
        });
    }

    document.getElementById('composer-search-btn')?.addEventListener('click', () => {
        const historySection = document.getElementById('conversation-history-section');
        historySection?.removeAttribute('hidden');
        if (window.innerWidth <= 1024 && !sidebar?.classList.contains('mobile-open')) {
            document.getElementById('msofi-sidebar-toggle-btn')?.click();
        }
        openConversationSearchPanel();
    });

    document.getElementById('composer-image-mode-btn')?.addEventListener('click', () => {
        if (!modeSelect) return;
        modeSelect.value = 'image';
        window.changeAIMode();
    });

    navButtons.forEach((button) => {
        button.addEventListener('click', () => {
            const action = button.dataset.sidebarAction;
            if (action === 'search') {
                const historySection = document.getElementById('conversation-history-section');
                historySection?.removeAttribute('hidden');
                openConversationSearchPanel();
                return;
            }

            if (action === 'images') {
                modeSelect.value = 'image';
                window.changeAIMode();
                showFeedback({ title: 'Image analysis ready', body: 'Attach a supported image to ask Msofi AI about its contents.', tone: 'info' });
                closeDrawerOnSelection();
                return;
            }

            if (action === 'library') {
                modeSelect.value = 'general';
                window.changeAIMode();
                showFeedback({ title: 'Library view ready', body: 'Your workspace is prepared to search Msofi AI Library when the prompt is clearly a document request.', tone: 'info' });
                closeDrawerOnSelection();
                return;
            }

            if (action === 'study' || action === 'workspace' || action === 'create') {
                openAcademicPlatformModal(action);
                closeDrawerOnSelection();
                return;
            }

            if (action === 'plugins') {
                showFeedback({ title: 'Plugins workspace', body: 'This workspace is ready for plugin-assisted chat flows.', tone: 'info' });
                closeDrawerOnSelection();
                return;
            }

            if (action === 'projects') {
                modeSelect.value = 'business';
                window.changeAIMode();
                showFeedback({ title: 'Projects mode enabled', body: 'Your conversation context is now aligned for project planning and operations.', tone: 'success' });
                closeDrawerOnSelection();
                return;
            }

            if (action === 'codex') {
                modeSelect.value = 'coding';
                window.changeAIMode();
                showFeedback({ title: 'Codex mode enabled', body: 'Your workspace is now set for coding and debugging support.', tone: 'success' });
                closeDrawerOnSelection();
                return;
            }

            if (action === 'more') {
                if (window.innerWidth > 1024) {
                    sidebar.classList.toggle('collapsed');
                    showFeedback({ title: 'Sidebar refreshed', body: 'The workspace navigation can now expand or collapse smoothly.', tone: 'info' });
                } else {
                    closeDrawerOnSelection();
                }
            }
        });
    });
}

async function platformInvoke(action, body = {}) {
    const { data, error } = await supabase.functions.invoke('msofi-platform', {
        body: { action, ...body }
    });
    if (error) throw new Error(error.message || 'The academic platform request failed.');
    if (!data?.success) throw new Error(data?.error || 'The academic platform request failed.');
    return data;
}

function openAcademicPlatformModal(tab = 'study') {
    const overlay = openModalOverlay('Academic platform opened', 'openAcademicPlatformModal');
    if (!overlay) return;
    overlay.innerHTML = `
        <section class="msofi-platform-modal" role="dialog" aria-modal="true" aria-labelledby="msofi-platform-title">
            <header class="msofi-platform-header">
                <div>
                    <p class="msofi-platform-eyebrow">Msofi AI Academic Workspace</p>
                    <h2 id="msofi-platform-title">Learning, workspace & creation</h2>
                </div>
                <button type="button" class="msofi-platform-close" data-platform-close aria-label="Close">Close</button>
            </header>
            <nav class="msofi-platform-tabs" aria-label="Academic workspace sections">
                <button type="button" data-platform-tab="study" ${tab === 'study' ? 'aria-current="true"' : ''}>Study Mode</button>
                <button type="button" data-platform-tab="workspace" ${tab === 'workspace' ? 'aria-current="true"' : ''}>My Workspace</button>
                <button type="button" data-platform-tab="create" ${tab === 'create' ? 'aria-current="true"' : ''}>Create</button>
            </nav>
            <div class="msofi-platform-content" data-platform-content role="region" aria-live="polite">
                <div class="msofi-platform-loading">Loading…</div>
            </div>
        </section>
    `;
    overlay.onclick = async (event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('[data-platform-close]')) {
            overlay.onclick = null;
            overlay.onsubmit = null;
            hideModalOverlay('Academic platform closed', 'openAcademicPlatformModal');
            return;
        }
        const tabButton = target?.closest('[data-platform-tab]');
        if (tabButton) {
            await renderAcademicPlatformTab(tabButton.dataset.platformTab, overlay);
        }
    };
    overlay.onsubmit = async (event) => {
        event.preventDefault();
        const form = event.target;
        if (!(form instanceof HTMLFormElement)) return;
        const submit = form.querySelector('[type="submit"]');
        if (submit) {
            submit.disabled = true;
            submit.setAttribute('aria-busy', 'true');
        }
        try {
            if (form.dataset.platformStudy === 'true') {
                const result = await platformInvoke('study_generate', {
                    type: form.elements.type?.value,
                    topic: form.elements.topic?.value,
                    level: form.elements.level?.value,
                    count: Number(form.elements.count?.value || 10)
                });
                renderStudySet(result.study_set, overlay);
            } else if (form.dataset.platformWorkspace === 'true') {
                const result = await platformInvoke('note_create', {
                    title: form.elements.title?.value,
                    content: form.elements.content?.value
                });
                showFeedback({ title: 'Note saved', body: result.note.title, tone: 'success' });
                await renderAcademicPlatformTab('workspace', overlay);
            } else if (form.dataset.platformCreate === 'true') {
                const result = await platformInvoke('create_document', {
                    format: form.elements.format?.value,
                    topic: form.elements.topic?.value,
                    audience: form.elements.audience?.value,
                    count: Number(form.elements.count?.value || 8)
                });
                renderGeneratedDocument(result.document, overlay);
            }
        } catch (error) {
            showFeedback({ title: 'Academic workspace unavailable', body: error.message || 'Please try again.', tone: 'error' });
        } finally {
            if (submit) {
                submit.disabled = false;
                submit.removeAttribute('aria-busy');
            }
        }
    };
    renderAcademicPlatformTab(tab, overlay);
}

async function renderAcademicPlatformTab(tab, overlay) {
    const content = overlay.querySelector('[data-platform-content]');
    if (!content) return;
    overlay.querySelectorAll('[data-platform-tab]').forEach((button) => {
        button.setAttribute('aria-current', String(button.dataset.platformTab === tab));
    });
    content.innerHTML = '<div class="msofi-platform-loading">Loading…</div>';
    if (tab === 'study') {
        content.innerHTML = `
            <form class="msofi-platform-form" data-platform-study="true">
                <label>Topic<input name="topic" required placeholder="Human cardiovascular system"></label>
                <label>Learning level<select name="level"><option>Secondary school</option><option>University</option><option>Professional</option></select></label>
                <label>Activity<select name="type"><option value="flashcards">Flashcards</option><option value="quiz">Quiz</option><option value="exam">Practice exam</option><option value="revision_plan">Revision plan</option></select></label>
                <label>Number of items<input name="count" type="number" min="3" max="50" value="10"></label>
                <button type="submit">Generate activity</button>
            </form>
        `;
    } else if (tab === 'workspace') {
        try {
            const [workspace, collections] = await Promise.all([
                platformInvoke('workspace_list'),
                platformInvoke('collection_list')
            ]);
            content.innerHTML = `
                <div class="msofi-platform-grid">
                    <section><h3>Saved documents</h3>${workspace.documents.length
                        ? workspace.documents.map((document) => `<article><strong>${escapeHtml(document.title)}</strong><span>${escapeHtml(document.mime_type)}</span></article>`).join('')
                        : '<p>No saved documents yet.</p>'}</section>
                    <section><h3>Collections</h3>${collections.collections.length
                        ? collections.collections.map((collection) => `<article><strong>${escapeHtml(collection.name)}</strong></article>`).join('')
                        : '<p>No collections yet.</p>'}</section>
                    <section><h3>Personal notes</h3>${workspace.notes.length
                        ? workspace.notes.map((note) => `<article><strong>${escapeHtml(note.title)}</strong><span>${escapeHtml(note.content.slice(0, 180))}</span></article>`).join('')
                        : '<p>No personal notes yet.</p>'}</section>
                    <section><h3>Reading progress</h3>${workspace.progress.length
                        ? workspace.progress.map((progress) => `<article><strong>${escapeHtml(progress.source_document_id)}</strong><span>Page ${progress.page_number} · ${progress.progress_percent}%</span></article>`).join('')
                        : '<p>No reading progress yet.</p>'}</section>
                </div>
                <form class="msofi-platform-form" data-platform-workspace="true">
                    <label>Note title<input name="title" required></label>
                    <label>Note<textarea name="content" required rows="5"></textarea></label>
                    <button type="submit">Save personal note</button>
                </form>
            `;
        } catch (error) {
            content.innerHTML = `<p class="msofi-platform-error">${escapeHtml(error.message || 'Workspace unavailable.')}</p>`;
        }
    } else {
        content.innerHTML = `
            <form class="msofi-platform-form" data-platform-create="true">
                <label>Topic<input name="topic" required placeholder="A practical report about..."></label>
                <label>Audience<input name="audience" value="University students"></label>
                <label>Format<select name="format"><option value="pptx">PowerPoint PPTX</option><option value="docx">Word DOCX</option><option value="pdf">PDF</option></select></label>
                <label>Number of sections<input name="count" type="number" min="3" max="20" value="8"></label>
                <button type="submit">Generate document</button>
            </form>
        `;
    }
}

function renderStudySet(studySet, overlay) {
    const content = overlay.querySelector('[data-platform-content]');
    if (!content) return;
    const data = studySet.content || {};
    const items = data.cards || data.questions || data.topics || [];
    content.innerHTML = `
        <div class="msofi-platform-result">
            <h3>${escapeHtml(studySet.title)}</h3>
            ${items.map((item, index) => `
                <article>
                    <strong>${index + 1}. ${escapeHtml(item.question || item.prompt || item)}</strong>
                    ${item.answer ? `<p>${escapeHtml(item.answer)}</p>` : ''}
                    ${item.explanation ? `<small>${escapeHtml(item.explanation)}</small>` : ''}
                </article>
            `).join('')}
        </div>
    `;
}

function renderGeneratedDocument(document, overlay) {
    const content = overlay.querySelector('[data-platform-content]');
    if (!content) return;
    content.innerHTML = `
        <div class="msofi-platform-result">
            <h3>${escapeHtml(document.title)}</h3>
            <p>Your ${escapeHtml(document.format.toUpperCase())} document is ready.</p>
            <button type="button" data-platform-download="${escapeHtml(document.id)}" data-platform-download-name="${escapeHtml(document.title)}">Download original format</button>
        </div>
    `;
    content.querySelector('[data-platform-download]')?.addEventListener('click', async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
            const { data, error } = await supabase.functions.invoke('msofi-platform', {
                body: { action: 'download_document', document_id: button.dataset.platformDownload }
            });
            if (error) throw error;
            if (!(data instanceof Blob)) throw new Error('The generated file was not returned.');
            const url = URL.createObjectURL(data);
            const link = document.createElement('a');
            link.href = url;
            link.download = `${button.dataset.platformDownloadName || 'Msofi-document'}.${document.format}`;
            link.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } catch (error) {
            showFeedback({ title: 'Download unavailable', body: error.message || 'Please try again.', tone: 'error' });
        } finally {
            button.disabled = false;
        }
    });
}

function openConversationSearchPanel() {
    const panel = document.getElementById('conversation-search-panel');
    const input = document.getElementById('conversation-search-panel-input');
    const results = document.getElementById('conversation-search-results');
    if (!panel || !input || !results) return;

    panel.hidden = false;
    input.value = conversationHistorySearchQuery || '';
    input.focus();
    input.select();
    sidebarSearchActiveIndex = -1;
    renderConversationSearchResults();
}

function closeConversationSearchPanel() {
    const panel = document.getElementById('conversation-search-panel');
    const input = document.getElementById('conversation-search-panel-input');
    if (!panel || !input) return;

    panel.hidden = true;
    conversationHistorySearchQuery = '';
    input.value = '';
    sidebarSearchActiveIndex = -1;
    renderConversationHistoryList();
}

function renderConversationSearchResults() {
    const results = document.getElementById('conversation-search-results');
    const input = document.getElementById('conversation-search-panel-input');
    if (!results || !input) return;

    const query = (input.value || '').trim().toLowerCase();
    conversationHistorySearchQuery = query;

    const items = conversationHistory
        .filter((conversation) => !conversation.deleted)
        .filter((conversation) => {
            if (!query) return false;
            const haystack = `${conversation.title || ''} ${conversation.messages?.map((entry) => `${entry.prompt || ''} ${entry.response || ''}`).join(' ')}`.toLowerCase();
            return haystack.includes(query);
        })
        .sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0))
        .slice(0, 10);

    if (!query) {
        results.innerHTML = '<div class="conversation-search-empty">Recent conversations</div>';
        return;
    }

    if (!items.length) {
        results.innerHTML = '<div class="conversation-search-empty">No matching conversations found.</div>';
        return;
    }

    results.innerHTML = items.map((conversation, index) => `
        <button type="button" class="conversation-search-result ${index === sidebarSearchActiveIndex ? 'is-selected' : ''}" data-action="open-search-result" data-conversation-id="${conversation.id}">
            <span class="conversation-search-result-title">${escapeHtml(conversation.title || 'New Conversation')}</span>
            <span class="conversation-search-result-meta">${escapeHtml((conversation.messages?.length ? `${conversation.messages.length} messages` : 'New conversation'))}</span>
        </button>
    `).join('');

    results.querySelectorAll('[data-action="open-search-result"]').forEach((button) => {
        button.addEventListener('click', () => {
            const conversationId = button.getAttribute('data-conversation-id');
            const conversation = getConversationById(conversationId);
            if (!conversation) return;
            setActiveConversation(conversationId);
            closeConversationSearchPanel();
            closeDrawerOnSelection();
        });
    });
}

function setupConversationHistorySearch() {
    const searchInput = document.getElementById('conversation-search-panel-input');
    const closeBtn = document.getElementById('conversation-search-close-btn');
    const panel = document.getElementById('conversation-search-panel');
    if (!searchInput || !panel || searchInput.dataset.searchBound === 'true') return;
    searchInput.dataset.searchBound = 'true';

    searchInput.addEventListener('input', () => {
        sidebarSearchActiveIndex = -1;
        renderConversationSearchResults();
        renderConversationHistoryList();
    });

    searchInput.addEventListener('keydown', (event) => {
        const results = panel.querySelectorAll('.conversation-search-result');
        if (!results.length) return;

        if (event.key === 'ArrowDown') {
            event.preventDefault();
            sidebarSearchActiveIndex = (sidebarSearchActiveIndex + 1) % results.length;
            results.forEach((button, index) => button.classList.toggle('is-selected', index === sidebarSearchActiveIndex));
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            sidebarSearchActiveIndex = (sidebarSearchActiveIndex - 1 + results.length) % results.length;
            results.forEach((button, index) => button.classList.toggle('is-selected', index === sidebarSearchActiveIndex));
        } else if (event.key === 'Enter') {
            event.preventDefault();
            const selectedButton = results[sidebarSearchActiveIndex] || results[0];
            selectedButton?.click();
        } else if (event.key === 'Escape') {
            closeConversationSearchPanel();
        }
    });

    closeBtn?.addEventListener('click', () => {
        closeConversationSearchPanel();
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !panel.hidden) {
            closeConversationSearchPanel();
        }
    });
}

// ==========================================
// 5. ATTACHMENT PIPELINE UTILITIES
// ==========================================
function setupAttachmentFlow() {
    const fileUploader = document.getElementById('ai-file-uploader');
    const previewBox = document.getElementById('attachment-preview-box');
    const previewName = document.getElementById('attachment-name');
    const previewImage = document.getElementById('attachment-preview-image');
    const cancelBtn = document.getElementById('cancel-attachment-btn');
    const trigger = document.getElementById('attachment-menu-trigger');

    if (!fileUploader || !previewBox || !previewName || !cancelBtn || !trigger || trigger.dataset.attachmentBound === 'true') return;
    trigger.dataset.attachmentBound = 'true';

    const attachmentMenuOptions = [
        { id: 'document', label: 'Upload PDF', accept: 'application/pdf,.pdf', description: 'PDF documents up to 20 MB' },
        { id: 'image', label: 'Upload image', accept: 'image/jpeg,image/png,image/webp,image/gif', description: 'JPEG, PNG, WebP, or GIF up to 20 MB' }
    ];

    let activeMenu = null;

    const closeMenu = (restoreFocus = false) => {
        if (activeMenu) {
            activeMenu.remove();
            activeMenu = null;
        }
        document.removeEventListener('mousedown', handleOutsideClick);
        document.removeEventListener('focusin', handleOutsideClick);
        trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus) trigger.focus();
    };

    const handleOutsideClick = (event) => {
        if (!activeMenu) return;
        if (activeMenu.contains(event.target) || trigger.contains(event.target)) return;
        closeMenu();
    };

    const openMenu = () => {
        closeMenu();

        const rect = trigger.getBoundingClientRect();
        const menu = document.createElement('div');
        menu.id = 'msofi-attachment-menu';
        menu.className = 'msofi-composer-menu msofi-attachment-menu';
        menu.setAttribute('aria-label', 'Add an attachment');
        menu.setAttribute('role', 'menu');
        menu.innerHTML = `
            <p class="msofi-composer-menu-heading">Add an attachment</p>
            ${attachmentMenuOptions.map((option) => `
                <button type="button" role="menuitem" class="msofi-attachment-menu-item" data-attachment-option="${option.id}">
                    <span class="msofi-attachment-menu-icon" aria-hidden="true">
                        <svg viewBox="0 0 24 24"><path d="M7 3h7l5 5v13H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"></path><path d="M14 3v6h6M9 14h6M9 17h6"></path></svg>
                    </span>
                    <span class="msofi-attachment-menu-copy">
                        <span class="msofi-attachment-menu-title">${option.label}</span>
                        <span class="msofi-attachment-menu-description">${option.description}</span>
                    </span>
                </button>
            `).join('')}
        `;

        document.body.appendChild(menu);
        const menuHeight = Math.min(menu.offsetHeight || 420, window.innerHeight - 32);
        menu.style.left = `${Math.max(16, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 16))}px`;
        menu.style.top = `${Math.max(16, rect.top - menuHeight - 10)}px`;

        activeMenu = menu;
        trigger.setAttribute('aria-expanded', 'true');
        document.addEventListener('mousedown', handleOutsideClick);
        document.addEventListener('focusin', handleOutsideClick);
        menu.querySelector('[data-attachment-option]')?.focus();

        menu.querySelectorAll('[data-attachment-option]').forEach((button) => {
            button.addEventListener('click', () => {
                const selectedOption = attachmentMenuOptions.find((entry) => entry.id === button.dataset.attachmentOption);
                if (!selectedOption) return;

                closeMenu();
                fileUploader.accept = selectedOption.accept || '';
                fileUploader.click();
            });
            button.addEventListener('keydown', (event) => {
                const buttons = Array.from(menu.querySelectorAll('[data-attachment-option]'));
                const index = buttons.indexOf(button);
                let nextIndex = index;
                if (event.key === 'ArrowDown') nextIndex = (index + 1) % buttons.length;
                else if (event.key === 'ArrowUp') nextIndex = (index - 1 + buttons.length) % buttons.length;
                else if (event.key === 'Home') nextIndex = 0;
                else if (event.key === 'End') nextIndex = buttons.length - 1;
                else if (event.key === 'Escape') {
                    event.preventDefault();
                    closeMenu(true);
                    return;
                } else {
                    return;
                }
                event.preventDefault();
                buttons[nextIndex]?.focus();
            });
        });
    };

    trigger.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (activeMenu) {
            closeMenu();
            return;
        }
        openMenu();
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && activeMenu) {
            closeMenu(true);
        }
    });

    fileUploader.addEventListener('change', () => {
        const file = fileUploader.files[0];
        if (!file) return;

        const validation = validateFile(file, 'ai_chat_attachment');
        if (!validation.valid) {
            showFeedback({ title: 'Attachment issue', body: validation.error, tone: 'warning' });
            fileUploader.value = '';
            return;
        }

        if (attachedFilePreviewUrl) URL.revokeObjectURL(attachedFilePreviewUrl);
        attachedFileInstance = file;
        attachedFilePreviewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : null;
        previewName.textContent = `${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)`;
        if (previewImage) {
            previewImage.hidden = !attachedFilePreviewUrl;
            previewImage.src = attachedFilePreviewUrl || '';
        }
        previewBox.hidden = false;
        document.getElementById('chat-text-input')?.dispatchEvent(new Event('input', { bubbles: true }));
    });

    cancelBtn.addEventListener('click', () => {
        if (attachedFilePreviewUrl) URL.revokeObjectURL(attachedFilePreviewUrl);
        attachedFilePreviewUrl = null;
        attachedFileInstance = null;
        fileUploader.value = '';
        if (previewImage) {
            previewImage.removeAttribute('src');
            previewImage.hidden = true;
        }
        previewBox.hidden = true;
        document.getElementById('chat-text-input')?.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

// ==========================================
// 6. SPEECH INPUT INTERACTIVE CONTEXTS (ENGLISH ONLY)
// ==========================================
function setupVoiceInput() {
    const voiceBtn = document.getElementById('voice-input-btn');
    const textInput = document.getElementById('chat-text-input');

    if (!voiceBtn || !textInput || voiceBtn.dataset.voiceBound === 'true') return;
    voiceBtn.dataset.voiceBound = 'true';

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
        voiceBtn.style.display = 'none';
        return;
    }

    const recognition = new SpeechRecognition();
    recognition.continuous = false;
    recognition.lang = 'en-US'; // English-only speech model conversion
    recognition.interimResults = false;

    const setListeningState = (isListening) => {
        voiceBtn.classList.toggle('is-listening', isListening);
        voiceBtn.setAttribute('aria-pressed', String(isListening));
        voiceBtn.setAttribute('aria-label', isListening ? 'Stop voice input' : 'Start voice input');
        voiceBtn.setAttribute('title', isListening ? 'Stop voice input' : 'Voice input');
    };

    const syncComposerState = () => {
        const sendButton = document.querySelector('#chat-input-form [data-action="send"]');
        const hasContent = String(textInput.value || '').trim().length > 0;
        if (sendButton) {
            sendButton.disabled = !hasContent && !attachedFileInstance;
        }
    };

    recognition.onstart = () => {
        setListeningState(true);
    };

    recognition.onerror = (event) => {
        setListeningState(false);
        const messages = {
            'not-allowed': 'Microphone access was denied. Allow microphone access in your browser settings to use voice input.',
            'service-not-allowed': 'The browser speech recognition service is not available.',
            'no-speech': 'No speech was detected. Try again when you are ready.'
        };
        if (event.error !== 'aborted') {
            showFeedback({
                title: 'Voice input unavailable',
                body: messages[event.error] || 'Speech recognition could not start. Please try again.',
                tone: 'warning'
            });
        }
    };

    recognition.onend = () => {
        setListeningState(false);
    };

    recognition.onresult = (event) => {
        const transcript = event.results?.[0]?.[0]?.transcript;
        if (!transcript) return;
        textInput.value = [textInput.value.trim(), transcript].filter(Boolean).join(' ');
        textInput.dispatchEvent(new Event('input', { bubbles: true }));
        textInput.focus();
    };

    voiceBtn.addEventListener('click', () => {
        if (voiceBtn.classList.contains('is-listening')) {
            recognition.stop();
            return;
        }
        try {
            recognition.start();
        } catch (error) {
            console.error('Unable to start voice input:', error);
            showFeedback({ title: 'Voice input unavailable', body: error.message || 'Speech recognition could not start.', tone: 'error' });
        }
    });

    textInput.addEventListener('input', syncComposerState);
    textInput.addEventListener('change', syncComposerState);
    syncComposerState();
}

// ==========================================
// 7. MESSAGE CONTEXT PACKAGING & API DISPATCH
// ==========================================
function librarySectionLabel(item) {
    if (Number.isInteger(Number(item?.page_number)) && Number(item.page_number) > 0) {
        return `Page ${Number(item.page_number)}`;
    }
    return Number(item?.section_number) > 0 ? `Section ${Number(item.section_number)}` : 'Document content';
}

function formatBookFileSize(size) {
    const bytes = Number(size);
    if (!Number.isFinite(bytes) || bytes <= 0) return 'File size not listed';
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
        value /= 1024;
        unitIndex += 1;
    }
    return `${value.toFixed(unitIndex ? 1 : 0)} ${units[unitIndex]}`;
}

function getReadableLibraryFormat(item) {
    const mimeType = String(item?.mime_type || '').toLowerCase();
    const fileName = String(item?.file_name || item?.title || '').toLowerCase();
    if (mimeType === 'application/pdf' || fileName.endsWith('.pdf')) return 'PDF';
    if (mimeType.includes('wordprocessingml.document') || fileName.endsWith('.docx')) return 'DOCX';
    if (mimeType === 'application/msword' || fileName.endsWith('.doc')) return 'DOC';
    if (mimeType.includes('presentationml.presentation') || fileName.endsWith('.pptx')) return 'PPTX';
    if (mimeType === 'application/vnd.ms-powerpoint' || fileName.endsWith('.ppt')) return 'PPT';
    if (mimeType.includes('spreadsheetml.sheet') || fileName.endsWith('.xlsx')) return 'XLSX';
    if (mimeType === 'application/vnd.ms-excel' || fileName.endsWith('.xls')) return 'XLS';
    if (mimeType === 'application/epub+zip' || fileName.endsWith('.epub')) return 'EPUB';
    if (mimeType === 'text/csv' || fileName.endsWith('.csv')) return 'CSV';
    if (mimeType === 'text/plain' || fileName.endsWith('.txt')) return 'TXT';
    if (mimeType === 'application/rtf' || fileName.endsWith('.rtf')) return 'RTF';
    if (mimeType === 'application/vnd.oasis.opendocument.text' || fileName.endsWith('.odt')) return 'ODT';
    if (mimeType === 'application/vnd.oasis.opendocument.presentation' || fileName.endsWith('.odp')) return 'ODP';
    if (mimeType === 'application/vnd.oasis.opendocument.spreadsheet' || fileName.endsWith('.ods')) return 'ODS';
    if (mimeType.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(fileName)) return mimeType.split('/')[1]?.replace('jpeg', 'jpg').toUpperCase() || 'IMAGE';
    return 'Document';
}

const libraryThumbnailObjectUrls = new Map();
const libraryThumbnailRequests = new Map();
const libraryDocumentPreviewBlobs = new Map();

function getBookCoverMarkup(item, title) {
    const documentId = escapeHtml(item?.document_id || item?.id || '');
    const format = getReadableLibraryFormat(item);
    return `<div class="msofi-book-cover-skeleton" data-library-thumbnail="${documentId}" data-library-thumbnail-title="${title}" data-library-thumbnail-fallback="${escapeHtml(format)}" role="img" aria-label="Loading ${format} preview for ${title}">
        <span class="msofi-book-format-mark">${escapeHtml(format)}</span>
    </div>`;
}

async function hydrateLibraryThumbnails(root = document) {
    const containers = Array.from(root.querySelectorAll('[data-library-thumbnail]'));
    if (!containers.length) return;

    const loadThumbnail = async (container) => {
        if (container.dataset.thumbnailHydrated === 'true') return;
        const documentId = container.dataset.libraryThumbnail;
        if (!documentId) return;
        container.dataset.thumbnailHydrated = 'true';
        try {
            if (libraryThumbnailObjectUrls.has(documentId)) {
                showThumbnailImage(container, libraryThumbnailObjectUrls.get(documentId));
                return;
            }
            let request = libraryThumbnailRequests.get(documentId);
            if (!request) {
                request = supabase.functions.invoke('msofi-library', {
                    body: { action: 'thumbnail', document_id: documentId }
                }).then(({ data, error }) => {
                    if (error) throw error;
                    if (!(data instanceof Blob) || !data.type.startsWith('image/')) {
                        throw new Error('Thumbnail service returned no supported image.');
                    }
                    return URL.createObjectURL(data);
                }).catch((error) => {
                    libraryThumbnailRequests.delete(documentId);
                    throw error;
                });
                libraryThumbnailRequests.set(documentId, request);
            }
            const objectUrl = await request;
            libraryThumbnailObjectUrls.set(documentId, objectUrl);
            showThumbnailImage(container, objectUrl);
        } catch (error) {
            showThumbnailFallback(container);
            console.warn('Msofi library thumbnail unavailable:', error?.message || error);
        }
    };

    if (!('IntersectionObserver' in window)) {
        await Promise.all(containers.map(loadThumbnail));
        return;
    }

    const observer = new IntersectionObserver((entries) => {
        entries.filter((entry) => entry.isIntersecting).forEach((entry) => {
            observer.unobserve(entry.target);
            loadThumbnail(entry.target);
        });
    }, { rootMargin: '180px' });
    containers.forEach((container) => observer.observe(container));
}

function showThumbnailImage(container, objectUrl) {
    const image = document.createElement('img');
    image.className = 'msofi-book-cover-image';
    image.alt = `First-page preview of ${container.dataset.libraryThumbnailTitle || 'library document'}`;
    image.loading = 'lazy';
    image.addEventListener('error', () => {
        const documentId = container.dataset.libraryThumbnail;
        if (documentId) {
            libraryThumbnailObjectUrls.delete(documentId);
            libraryThumbnailRequests.delete(documentId);
        }
        URL.revokeObjectURL(objectUrl);
        showThumbnailFallback(container);
    }, { once: true });
    image.src = objectUrl;
    container.replaceChildren(image);
}

function showThumbnailFallback(container) {
    const format = container.dataset.libraryThumbnailFallback || 'Document';
    container.classList.add('msofi-book-cover-fallback');
    container.setAttribute('role', 'img');
    container.setAttribute('aria-label', `${format} preview unavailable`);
    container.replaceChildren();
    const formatMark = document.createElement('span');
    formatMark.className = 'msofi-book-format-mark';
    formatMark.textContent = format;
    const fallback = document.createElement('span');
    fallback.className = 'msofi-book-fallback-title';
    fallback.textContent = 'Preview unavailable';
    container.append(formatMark, fallback);
}

function findLibraryPreviewContainer(root, documentId) {
    return Array.from(root.querySelectorAll('[data-library-inline-preview]'))
        .find((container) => container.dataset.libraryInlinePreview === documentId) || null;
}

function parseLibraryCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let index = 0; index < text.length && rows.length < 20; index += 1) {
        const char = text[index];
        if (char === '"' && quoted && text[index + 1] === '"') {
            field += '"';
            index += 1;
        } else if (char === '"') {
            quoted = !quoted;
        } else if (char === ',' && !quoted) {
            row.push(field);
            field = '';
        } else if ((char === '\n' || char === '\r') && !quoted) {
            if (char === '\r' && text[index + 1] === '\n') index += 1;
            row.push(field);
            if (row.some((cell) => cell.trim())) rows.push(row);
            row = [];
            field = '';
        } else {
            field += char;
        }
    }
    row.push(field);
    if (row.some((cell) => cell.trim()) && rows.length < 20) rows.push(row);
    return rows;
}

const libraryThumbnailPreviewFormats = new Set([
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel',
    'application/epub+zip',
    'application/rtf',
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.presentation',
    'application/vnd.oasis.opendocument.spreadsheet'
]);

async function renderAutomaticInlineBookPreview(documentId, documentTitle, mimeType = '', root = document) {
    const container = findLibraryPreviewContainer(root, documentId);
    if (!container) return false;
    if (container.dataset.previewObjectUrl) URL.revokeObjectURL(container.dataset.previewObjectUrl);
    container.dataset.previewObjectUrl = '';
    container.setAttribute('aria-busy', 'true');
    container.innerHTML = '<div class="msofi-book-preview-loading" role="status">Loading document preview…</div>';

    try {
        let data = libraryDocumentPreviewBlobs.get(documentId) || null;
        if (!data && libraryThumbnailPreviewFormats.has(mimeType)) {
            const thumbnail = await supabase.functions.invoke('msofi-library', {
                body: { action: 'thumbnail', document_id: documentId }
            });
            if (!thumbnail.error && thumbnail.data instanceof Blob && thumbnail.data.type.startsWith('image/')) {
                data = thumbnail.data;
            } else if (!['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/msword'].includes(mimeType)) {
                throw new Error(thumbnail.error?.message || 'The document preview image is unavailable.');
            }
        }
        if (!data) {
            const preview = await supabase.functions.invoke('msofi-library', {
                body: { action: 'document', document_id: documentId, download: false }
            });
            if (preview.error) throw new Error(preview.error.message || 'The authorized preview could not be retrieved.');
            if (!(preview.data instanceof Blob)) throw new Error('The preview service returned an invalid file.');
            data = preview.data;
        }
        libraryDocumentPreviewBlobs.set(documentId, data);
        if (!container.isConnected || container.dataset.libraryInlinePreview !== documentId) return false;
        const type = data.type || mimeType || 'application/octet-stream';
        const heading = document.createElement('div');
        heading.className = 'msofi-inline-preview-heading';
        const label = document.createElement('strong');
        label.textContent = `${getReadableLibraryFormat({ mime_type: mimeType })} preview`;
        heading.append(label);
        if (type === 'application/pdf') {
            const controls = document.createElement('div');
            controls.className = 'msofi-inline-preview-controls';
            [
                { label: '−', action: 'zoom', value: '-10', aria: 'Zoom out' },
                { label: 'Previous', action: 'page', value: '-1', aria: 'Previous PDF page' },
                { label: 'Next', action: 'page', value: '1', aria: 'Next PDF page' },
                { label: '+', action: 'zoom', value: '10', aria: 'Zoom in' },
                { label: 'Bookmark', action: 'bookmark', value: '0', aria: 'Bookmark current PDF page' }
            ].forEach((control) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = control.label;
                button.setAttribute('aria-label', control.aria);
                button.dataset.inlinePdfControl = control.action;
                button.dataset.inlinePdfStep = control.value;
                controls.append(button);
            });
            heading.append(controls);
        }
        container.replaceChildren(heading);

        if (type.startsWith('image/')) {
            const url = URL.createObjectURL(data);
            container.dataset.previewObjectUrl = url;
            const image = document.createElement('img');
            image.className = 'msofi-inline-document-image';
            image.src = url;
            image.alt = `First-page preview of ${documentTitle}`;
            container.append(image);
        } else if (type === 'application/pdf') {
            const url = URL.createObjectURL(data);
            container.dataset.previewObjectUrl = url;
            const frame = document.createElement('iframe');
            frame.className = 'msofi-inline-pdf-viewer';
            frame.src = `${url}#page=1&zoom=100`;
            frame.title = `Preview of ${documentTitle}`;
            frame.loading = 'lazy';
            container.append(frame);
        } else if (type === 'text/csv') {
            const rows = parseLibraryCsv((await data.text()).slice(0, 100000));
            const table = document.createElement('table');
            table.className = 'msofi-inline-spreadsheet-preview';
            rows.forEach((row, rowIndex) => {
                const tableRow = document.createElement('tr');
                row.slice(0, 8).forEach((cell) => {
                    const cellElement = document.createElement(rowIndex === 0 ? 'th' : 'td');
                    cellElement.textContent = cell;
                    tableRow.append(cellElement);
                });
                table.append(tableRow);
            });
            container.append(table);
        } else if (type === 'text/plain' || type === 'text/markdown') {
            const excerpt = document.createElement('pre');
            excerpt.className = 'msofi-book-preview-text';
            excerpt.textContent = (await data.text()).slice(0, 200000);
            container.append(excerpt);
        } else {
            throw new Error('No compatible inline viewer is available for this format.');
        }
        container.setAttribute('aria-busy', 'false');
        return true;
    } catch (error) {
        container.setAttribute('aria-busy', 'false');
        container.innerHTML = '<div class="msofi-book-preview-unavailable">A preview is not available for this file. The original download remains available.</div>';
        console.warn('Automatic Msofi book preview failed:', error?.message || error);
        return false;
    }
}

async function openInlineLibraryPreview(card) {
    if (card?.dataset.libraryPreviewAvailable !== 'true') return;
    const documentId = card.dataset.libraryRecommendationId || '';
    const root = card.closest('.ai-message-bubble') || document;
    const container = root.querySelector('[data-library-inline-preview]');
    if (!documentId || !container) return;
    container.hidden = false;
    container.dataset.libraryInlinePreview = documentId;
    root.querySelectorAll('.msofi-book-recommendation[aria-current="true"]').forEach((selected) => {
        selected.removeAttribute('aria-current');
    });
    card.setAttribute('aria-current', 'true');
    activeLibraryDocumentId = documentId;
    await renderAutomaticInlineBookPreview(
        documentId,
        card.dataset.libraryDocumentName || card.dataset.libraryRecommendationTitle || 'Library document',
        card.dataset.libraryDocumentMime || '',
        root
    );
}

function buildBookActions(item, title, fileName) {
    const documentId = escapeHtml(item?.document_id || item?.id || '');
    if (!documentId) return '<p class="msofi-book-unavailable">Secure file actions are unavailable for this item.</p>';
    const mimeType = escapeHtml(item?.mime_type || '');
    const safeFileName = escapeHtml(fileName || title);
    const previewButton = item?.preview_available
        ? `<button type="button" data-library-document-action="preview" data-library-document-id="${documentId}" data-library-document-name="${safeFileName}" data-library-document-mime="${mimeType}" data-library-document-downloadable="${Boolean(item.downloadable)}">Preview</button>`
        : '';
    const downloadButton = item?.downloadable
        ? `<button type="button" data-library-document-action="download" data-library-document-id="${documentId}" data-library-document-name="${safeFileName}" data-library-document-mime="${mimeType}" data-library-document-downloadable="true">Download</button>`
        : '';
    const saveButton = `<button type="button" data-library-document-action="save" data-library-document-id="${documentId}" data-library-document-name="${safeFileName}" data-library-document-mime="${mimeType}" data-library-document-downloadable="false">Save</button>`;
    return `<div class="msofi-library-actions">${previewButton}${downloadButton}${saveButton}</div>`;
}

function buildLibrarySelectionListHtml(results, query, warning = '') {
    if (!Array.isArray(results) || !results.length) {
        return '<div class="msofi-library-results">No matching books with verified library records were found.</div>';
    }

    const cards = results.slice(0, 5).map((item, index) => {
        const title = escapeHtml(item?.title || 'Untitled document');
        const documentId = escapeHtml(item?.document_id || item?.id || '');
        const author = escapeHtml(String(item?.author || '').trim());
        const format = escapeHtml(getReadableLibraryFormat(item));
        const fileName = String(item?.file_name || item?.title || 'Msofi-library-book');
        return `
            <article class="msofi-library-result-card msofi-book-card msofi-book-recommendation" aria-current="${index === 0 && item?.preview_available ? 'true' : 'false'}" data-library-recommendation-id="${documentId}" data-library-recommendation-title="${title}" data-library-document-name="${escapeHtml(fileName)}" data-library-document-mime="${escapeHtml(item?.mime_type || '')}" data-library-preview-available="${Boolean(item?.preview_available)}">
                <div class="msofi-book-cover">${getBookCoverMarkup(item, title)}</div>
                <div class="msofi-book-card-content">
                    <div class="msofi-library-result-title">${title}</div>
                    ${author ? `<div class="msofi-book-byline">${author}</div>` : ''}
                    <div class="msofi-book-meta">
                        <span>${format}</span>
                        ${item?.file_size ? `<span>${escapeHtml(formatBookFileSize(item.file_size))}</span>` : ''}
                    </div>
                    ${buildBookActions(item, title, fileName)}
                </div>
            </article>
        `;
    }).join('');
    const first = results[0] || {};
    const previewId = escapeHtml(first.document_id || first.id || '');
    const preview = `<section class="msofi-inline-book-preview" data-library-inline-preview="${previewId}" aria-label="Selected document preview" aria-live="polite"${first.preview_available ? '' : ' hidden'}><div class="msofi-book-preview-loading" role="status">Loading document preview…</div></section>`;
    return `<div class="msofi-library-results">
        <div class="msofi-library-results-intro">${results.length} ${results.length === 1 ? 'document' : 'documents'} found${query ? ` for “${escapeHtml(query)}”` : ''}. Select a result to preview it.</div>
        ${cards}
        ${preview}
    </div>`;
}

function buildLibrarySelectionResultHtml(item) {
    const title = escapeHtml(item?.title || 'Untitled document');
    const author = escapeHtml(String(item?.author || '').trim());
    const documentId = escapeHtml(item?.id || item?.document_id || '');
    const fileName = String(item?.file_name || item?.title || 'Msofi-library-book');
    const format = escapeHtml(getReadableLibraryFormat(item));

    return `
        <div class="msofi-library-selection">
        <article class="msofi-library-selection-card msofi-book-card msofi-book-recommendation" data-library-recommendation-id="${documentId}" data-library-recommendation-title="${title}" data-library-document-name="${escapeHtml(fileName)}" data-library-document-mime="${escapeHtml(item?.mime_type || '')}" data-library-preview-available="${Boolean(item?.preview_available)}">
            <div class="msofi-book-cover">${getBookCoverMarkup(item, title)}</div>
            <div class="msofi-book-card-content">
                <div class="msofi-library-result-title">${title}</div>
                ${author ? `<div class="msofi-book-byline">${author}</div>` : ''}
                <div class="msofi-book-meta">
                    <span>${format}</span>
                    ${item?.file_size ? `<span>${escapeHtml(formatBookFileSize(item.file_size))}</span>` : ''}
                </div>
                ${buildBookActions(item, title, fileName)}
            </div>
        </article>
        ${item?.preview_available ? `<section class="msofi-inline-book-preview" data-library-inline-preview="${documentId}" aria-label="Selected document preview" aria-live="polite"><div class="msofi-book-preview-loading" role="status">Loading document preview…</div></section>` : ''}
        </div>
    `;
}

function getLibrarySelectionIndex(messageText, results) {
    if (!Array.isArray(results) || !results.length) return -1;
    const text = String(messageText || '').trim().toLowerCase();
    if (/\b(?:next|show me the next|list the next)\b/i.test(text)) {
        const activeIndex = results.findIndex((item) =>
            String(item?.document_id || item?.id || '') === activeLibraryDocumentId
        );
        const nextIndex = activeIndex >= 0 ? (activeIndex + 1) % results.length : 0;
        return nextIndex;
    }
    const numberMatch = text.match(/^\s*(?:(?:please|i want|show|preview|download|open|read|the)\s+)*(?:(?:book|option|result|number|no\.?)\s*#?\s*)?(\d{1,2})(?:\s*(?:st|nd|rd|th))?(?:\s*(?:book|please|for me|to preview|to download))?[.!?]*\s*$/i)
        || text.match(/\b(?:book|option|result|number|no\.?)\s*#?\s*(\d{1,2})\b/i);
    if (numberMatch) {
        const index = Number(numberMatch[1]) - 1;
        return index >= 0 && index < results.length ? index : -1;
    }
    const ordinalMatch = text.match(/\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\b/);
    const ordinals = { first: 0, '1st': 0, second: 1, '2nd': 1, third: 2, '3rd': 2, fourth: 3, '4th': 3, fifth: 4, '5th': 4 };
    if (ordinalMatch) {
        const index = ordinals[ordinalMatch[1]];
        if (index >= 0 && index < results.length) return index;
    }
    const numberWordMatch = text.match(/\b(?:number|option|result|book)\s+(one|two|three|four|five)\b/);
    if (numberWordMatch) {
        const index = { one: 0, two: 1, three: 2, four: 3, five: 4 }[numberWordMatch[1]];
        if (index < results.length) return index;
    }
    const matchingTitles = results
        .map((item, index) => ({ index, title: String(item?.title || '').toLowerCase().trim() }))
        .filter((item) => item.title.length > 3 && text.includes(item.title));
    return matchingTitles.length === 1 ? matchingTitles[0].index : -1;
}

function isExplicitLibrarySearch(messageText) {
    return /\b(?:search (?:the )?library|search for (?:some )?books?|find (?:me )?(?:(?:another|different|a|an|some|more) )?(?:book|textbook|novel)s?|recommend|suggest|show me (?:some |more )?books|list books|another book|different book|look for (?:another )?book|do you have (?:a |any )?books?)\b/i.test(String(messageText || ''));
}

function isBookActionRequest(messageText) {
    return /\b(?:download|preview|read|open)\b/i.test(String(messageText || ''));
}

function isLibrarySelectionRequest(messageText, hasRecommendations = false) {
    const text = String(messageText || '').trim();
    return /\b(?:number|option|result|book)\s*#?\s*\d+\b|\b(?:number|option|result|book)\s+(?:one|two|three|four|five)\b|\b(?:first|second|third|fourth|fifth)\s+(?:book|recommendation|result|option)\b/i.test(text)
        || (hasRecommendations && /^\d+\s*[.!?]*$/.test(text));
}

function renderInlineMarkdown(text) {
    return escapeHtml(text)
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>')
        .replace(/`([^`]+)`/g, '<code class="ai-inline-code">$1</code>')
        .replace(/(https?:\/\/[^\s]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
}

function buildCodeBlockMarkup(code, language = '') {
    const languageLabel = escapeHtml(language || 'Code');
    return `
        <div class="ai-code-block-container">
            <div class="ai-code-block-header">
                <span>${languageLabel}</span>
                <button type="button" class="ai-code-copy-btn" data-code-copy aria-label="Copy code">Copy code</button>
            </div>
            <pre class="ai-code-block"><code>${escapeHtml(code)}</code></pre>
        </div>
    `;
}

function sanitizeAssistantMarkup(markup, allowLibraryActions = false) {
    const template = document.createElement('template');
    template.innerHTML = String(markup || '');

    const allowedTags = new Set([
        'A', 'B', 'BLOCKQUOTE', 'BR', 'BUTTON', 'CODE', 'DIV', 'EM', 'H1', 'H2', 'H3',
        'H4', 'H5', 'H6', 'I', 'LI', 'OL', 'P', 'PRE', 'SMALL', 'SPAN', 'STRONG',
        'SECTION', 'TABLE', 'TBODY', 'TD', 'TH', 'THEAD', 'TR', 'UL', 'IFRAME'
    ]);
    const allowedAttributes = new Set(['class', 'href', 'target', 'rel', 'type', 'role', 'aria-label']);
    if (allowLibraryActions) {
        allowedTags.add('IMG');
        allowedTags.add('ARTICLE');
        [
            'data-library-document-action',
            'data-library-document-id',
            'data-library-document-name',
            'data-library-document-mime',
            'data-library-document-downloadable',
            'data-library-select-book',
            'data-library-select-title',
            'data-library-recommendation-id',
            'data-library-recommendation-title',
            'data-library-preview-available',
            'data-library-thumbnail',
            'data-library-thumbnail-title',
            'data-library-thumbnail-fallback',
            'data-library-related-search',
            'src',
            'alt',
            'loading',
            'disabled',
            'hidden',
            'title',
            'data-library-inline-preview',
            'data-inline-preview-download',
            'data-inline-preview-name',
            'aria-live'
        ]
            .forEach((attribute) => allowedAttributes.add(attribute));
    }

    template.content.querySelectorAll('*').forEach((element) => {
        if (!allowedTags.has(element.tagName)) {
            if (['SCRIPT', 'STYLE', 'OBJECT', 'SVG', 'MATH'].includes(element.tagName)) {
                element.remove();
            } else {
                element.replaceWith(...Array.from(element.childNodes));
            }
            return;
        }

        Array.from(element.attributes).forEach((attribute) => {
            if (!allowedAttributes.has(attribute.name) && !attribute.name.startsWith('aria-')) {
                element.removeAttribute(attribute.name);
            }
        });

        if (element.tagName === 'A') {
            try {
                const link = new URL(element.getAttribute('href') || '', window.location.href);
                if (!['http:', 'https:'].includes(link.protocol)) element.removeAttribute('href');
            } catch {
                element.removeAttribute('href');
            }
            if (element.getAttribute('target') === '_blank') {
                element.setAttribute('rel', 'noopener noreferrer');
            } else {
                element.removeAttribute('target');
            }
        }

        if (element.tagName === 'IMG') {
            try {
                const imageUrl = new URL(element.getAttribute('src') || '', window.location.href);
                if (imageUrl.protocol !== 'https:') element.remove();
            } catch (error) {
                element.remove();
            }
        }
    });

    return template.innerHTML;
}

function buildMarkdownBlocks(text, allowLibraryActions = false) {
    const raw = String(text || '').trim();
    if (!raw) return [];

    if (/<\/?[a-z][\s\S]*>/i.test(raw) && !/^\s*(#{1,6}\s|[-*]\s|\d+\.\s|```|[|].*[|])/.test(raw)) {
        return [{ type: 'html', html: sanitizeAssistantMarkup(raw, allowLibraryActions), text: raw }];
    }

    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    const blocks = [];
    let index = 0;

    while (index < lines.length) {
        const line = lines[index];
        const trimmed = line.trim();

        if (!trimmed) {
            index += 1;
            continue;
        }

        if (/^```/.test(trimmed)) {
            const language = trimmed.slice(3).trim().split(/\s+/)[0] || '';
            const codeLines = [];
            index += 1;
            while (index < lines.length && !/^```/.test(lines[index].trim())) {
                codeLines.push(lines[index]);
                index += 1;
            }
            index += 1;
            const codeText = codeLines.join('\n');
            blocks.push({
                type: 'code',
                html: buildCodeBlockMarkup(codeText, language),
                text: codeText
            });
            continue;
        }

        if (/^#{1,6}\s+/.test(trimmed)) {
            const level = trimmed.match(/^#{1,6}/)[0].length;
            const headingText = trimmed.replace(/^#{1,6}\s+/, '');
            blocks.push({
                type: 'heading',
                html: `<h${level} class="ai-markdown-heading">${renderInlineMarkdown(headingText)}</h${level}>`,
                text: headingText,
                level
            });
            index += 1;
            continue;
        }

        if (/^>\s?/.test(trimmed)) {
            const quoteLines = [];
            while (index < lines.length && /^>\s?/.test(lines[index].trim())) {
                quoteLines.push(lines[index].trim().replace(/^>\s?/, ''));
                index += 1;
            }
            const quoteText = quoteLines.join('\n');
            blocks.push({
                type: 'blockquote',
                html: `<blockquote class="ai-markdown-blockquote">${quoteLines.map(renderInlineMarkdown).join('<br>')}</blockquote>`,
                text: quoteText
            });
            continue;
        }

        if (/^\|/.test(trimmed)) {
            const rows = [];
            while (index < lines.length && /^\|/.test(lines[index].trim())) {
                rows.push(lines[index].trim());
                index += 1;
            }
            if (rows.length >= 2) {
                const tableRows = rows.map((row) => row.split('|').slice(1, -1).map((cell) => cell.trim()));
                const header = tableRows[0];
                const separator = tableRows[1].every((cell) => /^:?-{3,}:?$/.test(cell));
                if (separator) {
                    const bodyRows = tableRows.slice(2).map((cells) => cells.map((cell) => cell));
                    const headerCells = header.map((cell) => cell);
                    blocks.push({
                        type: 'table',
                        html: `<div class="ai-markdown-table-wrap"><table class="ai-markdown-table"><thead><tr>${headerCells.map((cell) => `<th>${renderInlineMarkdown(cell)}</th>`).join('')}</tr></thead><tbody>${bodyRows.map((row) => `<tr>${row.map((cell) => `<td>${renderInlineMarkdown(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`,
                        text: rows.join(' '),
                        rows: bodyRows,
                        header: headerCells
                    });
                    continue;
                }
            }
        }

        const listLines = [];
        while (index < lines.length) {
            const currentLine = lines[index].trim();
            if (!currentLine) break;
            if (!/^(?:[-*]|\d+\.)\s+/.test(currentLine)) break;
            listLines.push(currentLine);
            index += 1;
        }

        if (listLines.length) {
            const ordered = listLines[0].match(/^\d+\./);
            const items = listLines.map((item) => item.replace(/^(?:[-*]|\d+\.)\s+/, ''));
            blocks.push({
                type: 'list',
                html: `<${ordered ? 'ol' : 'ul'} class="ai-markdown-list">${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`,
                text: listLines.join(' '),
                items
            });
            continue;
        }

        const paragraphLines = [];
        while (index < lines.length) {
            const currentLine = lines[index].trim();
            if (!currentLine) break;
            if (/^(#{1,6}\s+|>|```|\||(?:[-*]|\d+\.)\s+)/.test(currentLine)) break;
            paragraphLines.push(currentLine);
            index += 1;
        }

        if (paragraphLines.length) {
            const textBody = paragraphLines.join(' ');
            blocks.push({
                type: 'paragraph',
                html: `<p class="ai-markdown-paragraph">${renderInlineMarkdown(textBody)}</p>`,
                text: textBody
            });
            continue;
        }

        index += 1;
    }

    return blocks;
}

function formatAssistantResponse(text, isCode = false, allowLibraryActions = false) {
    const raw = String(text || '').trim();
    if (!raw) return '';

    if (isCode) {
        return buildCodeBlockMarkup(raw);
    }

    const blocks = buildMarkdownBlocks(raw, allowLibraryActions);
    if (!blocks.length) return '';
    return blocks.map((block) => block.html).join('');
}

function stripMessageMarkup(text) {
    const template = document.createElement('div');
    template.innerHTML = String(text || '');
    return template.textContent || template.innerText || '';
}

function getMessageActionIcon(action) {
    const commonStroke = 'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"';

    if (action === 'edit') {
        return `<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" ${commonStroke}><path d="m14 5 5 5M4 20l4.3-.9L19 8.4a2.1 2.1 0 0 0-3-3L5.3 16.1 4 20Z"></path></svg>`;
    }

    if (action === 'copy') {
        return `<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" ${commonStroke}><rect x="9" y="9" width="11" height="11" rx="2"></rect><path d="M6 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1"></path></svg>`;
    }

    if (action === 'thumbs-up') {
        return `<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" ${commonStroke}><path d="M7 10v10"></path><path d="M7 20h9.5a2 2 0 0 0 2-1.6l1.3-6A2 2 0 0 0 18 9H13l-1-4.2A1.8 1.8 0 0 0 10.2 3H10v7"></path></svg>`;
    }

    if (action === 'thumbs-down') {
        return `<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" ${commonStroke}><path d="M17 14V4"></path><path d="M17 4H7.5a2 2 0 0 0-2 1.6l-1.3 6A2 2 0 0 0 6 14h5l1 4.2A1.8 1.8 0 0 0 13.8 21H14v-7"></path></svg>`;
    }

    if (action === 'regenerate') {
        return `<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" ${commonStroke}><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><path d="M21 3v6h-6"></path></svg>`;
    }

    if (action === 'speak') {
        return `<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" ${commonStroke}><path d="M11 5 6 9H3v6h3l5 4zM15 9a4 4 0 0 1 0 6M18 6a8 8 0 0 1 0 12"></path></svg>`;
    }

    return `<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" ${commonStroke}><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"></path><path d="M12 3v13"></path><path d="M7 11l5-5 5 5"></path></svg>`;
}

function buildMessageToolbarHtml(messageText, sender = 'user') {
    const isAssistant = sender === 'assistant' || sender === 'msofi';
    const plainMessage = isAssistant ? stripMessageMarkup(messageText || '') : String(messageText || '');
    const safeMessageText = escapeHtml(plainMessage).trim();
    const buttons = isAssistant
        ? [
            ['copy', 'Copy response'],
            ['speak', 'Speak response'],
            ['thumbs-up', 'Helpful response'],
            ['thumbs-down', 'Not helpful'],
            ['regenerate', 'Ask again'],
            ['share', 'Share response']
        ]
        : [
            ['copy', 'Copy message'],
            ['edit', 'Edit in composer']
        ];

    return `
        <div class="ai-message-toolbar" role="group" aria-label="Message actions">
            ${buttons.map(([action, label]) => `
                <button class="ai-message-action" type="button" data-message-action="${action}" data-message-text="${safeMessageText}" aria-label="${label}" title="${label}"${action === 'thumbs-up' || action === 'thumbs-down' ? ' aria-pressed="false"' : ''}>
                    <span class="ai-message-action-icon" aria-hidden="true">${getMessageActionIcon(action)}</span>
                </button>
            `).join('')}
        </div>
    `;
}

function isViewportNearBottom(viewport, threshold = SCROLL_BOTTOM_DISTANCE) {
    return viewport.scrollHeight - (viewport.scrollTop + viewport.clientHeight) <= threshold;
}

function hideScrollToBottomButton() {
    if (!scrollToBottomButton) return;
    scrollToBottomButton.classList.remove('visible');
    scrollToBottomButton.setAttribute('hidden', 'hidden');
}

function scheduleScrollToLatest() {
    if (suppressAutoScroll || pendingScrollFrame) return;
    pendingScrollFrame = window.requestAnimationFrame(() => {
        pendingScrollFrame = 0;
        if (!suppressAutoScroll) scrollViewportToBottom();
        updateScrollToBottomButton();
    });
}

function scrollViewportToBottom(force = false, smooth = false) {
    const viewport = document.getElementById('messages-viewport');
    if (!viewport) return;
    if (!force && document.getElementById('welcome-message-card')) return;

    const distanceFromBottom = viewport.scrollHeight - (viewport.scrollTop + viewport.clientHeight);
    if (!force && distanceFromBottom > SCROLL_BOTTOM_DISTANCE) {
        return;
    }

    suppressAutoScroll = false;
    if (smooth) {
        viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' });
    } else {
        viewport.scrollTop = viewport.scrollHeight;
    }

    hideScrollToBottomButton();
}

function updateScrollToBottomButton() {
    if (!scrollToBottomButton) return;
    const viewport = document.getElementById('messages-viewport');
    if (!viewport) return;

    const distanceFromBottom = viewport.scrollHeight - (viewport.scrollTop + viewport.clientHeight);
    const shouldShow = distanceFromBottom > SCROLL_BUTTON_FADE_DISTANCE;
    scrollToBottomButton.classList.toggle('visible', shouldShow);
    if (shouldShow) {
        scrollToBottomButton.removeAttribute('hidden');
    } else {
        scrollToBottomButton.setAttribute('hidden', 'hidden');
    }
}

function createScrollToBottomButton() {
    if (scrollToBottomButton) return;

    scrollToBottomButton = document.getElementById('msofi-scroll-to-bottom-btn');
    if (!scrollToBottomButton) {
        scrollToBottomButton = document.createElement('button');
        scrollToBottomButton.type = 'button';
        scrollToBottomButton.id = 'msofi-scroll-to-bottom-btn';
        scrollToBottomButton.className = 'msofi-scroll-to-bottom-btn';
        scrollToBottomButton.setAttribute('hidden', 'hidden');
        scrollToBottomButton.setAttribute('aria-label', 'Scroll to latest message');
        scrollToBottomButton.textContent = '↓';
        document.querySelector('.msofi-chat-main')?.appendChild(scrollToBottomButton);
    }
    scrollToBottomButton.addEventListener('click', () => {
        scrollViewportToBottom(true, true);
    });
}

function scrollMessagesViewport(force = false) {
    const viewport = document.getElementById('messages-viewport');
    if (!viewport || (!force && suppressAutoScroll)) return;
    scrollViewportToBottom(force);
}

function setupMessageViewportAutoScroll() {
    const viewport = document.getElementById('messages-viewport');
    if (!viewport || viewport.dataset.autoScrollBound === 'true') return;

    viewport.dataset.autoScrollBound = 'true';
    createScrollToBottomButton();
    updateScrollToBottomButton();

    viewport.addEventListener('scroll', () => {
        suppressAutoScroll = !isViewportNearBottom(viewport);
        updateScrollToBottomButton();
    }, { passive: true });

    const composer = document.querySelector('.msofi-composer-panel');
    if (typeof ResizeObserver === 'function') {
        messageResizeObserver = new ResizeObserver(() => {
            if (composer) {
                viewport.parentElement?.style.setProperty('--msofi-composer-height', `${composer.offsetHeight}px`);
            }
            scheduleScrollToLatest();
            updateScrollToBottomButton();
        });
        messageResizeObserver.observe(viewport);
        if (composer) messageResizeObserver.observe(composer);
        Array.from(viewport.children).forEach((child) => messageResizeObserver.observe(child));
    }

    if (typeof MutationObserver === 'function') {
        messageMutationObserver = new MutationObserver((records) => {
            records.forEach((record) => {
                record.addedNodes.forEach((node) => {
                    if (node instanceof Element) {
                        messageResizeObserver?.observe(node);
                        node.querySelectorAll('*').forEach((child) => messageResizeObserver?.observe(child));
                    }
                });
            });
            scheduleScrollToLatest();
        });
        messageMutationObserver.observe(viewport, { childList: true, subtree: true, characterData: true });
    }
}

function appendTypingIndicatorBubble(anchorBubble = null) {
    const viewport = document.getElementById('messages-viewport');
    if (!viewport) return null;

    const welcome = document.getElementById('welcome-message-card');
    if (welcome) welcome.remove();

    const bubble = document.createElement('div');
    bubble.className = 'ai-message-bubble ai-bubble-typing';
    bubble.dataset.role = 'assistant';
    bubble.dataset.messageId = `msg-${Date.now()}-${messageToolbarSequence++}`;
    bubble.innerHTML = `
        <div class="ai-assistant-heading"><img class="ai-assistant-mark" src="../assets/Icon.png?v=2026.12.19.2" alt=""><strong class="ai-bubble-label">Msofi AI</strong></div>
        <div class="ai-response-stream">
            <div class="typing-indicator" role="status" aria-label="Msofi AI is responding" aria-live="polite">
                <span class="typing-dot"></span>
                <span class="typing-dot"></span>
                <span class="typing-dot"></span>
            </div>
        </div>
    `;

    if (anchorBubble && anchorBubble.parentNode === viewport) {
        anchorBubble.insertAdjacentElement('afterend', bubble);
    } else {
        viewport.appendChild(bubble);
    }
    scrollMessagesViewport(true);
    return bubble;
}

function addDeveloperAttribution(bubble) {
    if (!bubble || bubble.dataset.developerAttribution === 'true') return;
    const attribution = document.createElement('div');
    attribution.className = 'ai-message-attribution';
    attribution.innerHTML = '<strong>Msofi AI</strong><span>Developed by Abraham Msofi</span>';
    const streamHost = bubble.querySelector('.ai-response-stream');
    if (streamHost) streamHost.insertAdjacentElement('afterend', attribution);
    else bubble.appendChild(attribution);
    bubble.dataset.developerAttribution = 'true';
}

function renderAssistantResponseBubble(bubble, text, isCode = false, allowLibraryActions = false) {
    if (!bubble) return;

    const streamHost = bubble.querySelector('.ai-response-stream');
    if (!streamHost) return;

    const raw = String(text || '').trim();
    if (!raw) {
        streamHost.innerHTML = '<p class="ai-markdown-paragraph">No response received.</p>';
    } else {
        streamHost.innerHTML = isCode
            ? `<pre class="ai-code-block">${escapeHtml(raw)}</pre>`
            : formatAssistantResponse(raw, false, allowLibraryActions);
    }

    bubble.dataset.messageText = raw;
    addDeveloperAttribution(bubble);
    bubble.querySelectorAll('.ai-message-toolbar').forEach((toolbar) => toolbar.remove());
    bubble.insertAdjacentHTML('beforeend', buildMessageToolbarHtml(raw, 'assistant'));
    bubble.classList.add('stream-complete');
    hydrateLibraryThumbnails(bubble);
    scrollMessagesViewport();
}

function renderAssistantResponseProgress(bubble, text) {
    const streamHost = bubble?.querySelector('.ai-response-stream');
    if (!streamHost) return;
    streamHost.textContent = text;
    bubble.dataset.messageText = text;
    scheduleScrollToLatest();
}

function appendMessageBubble(sender, text, isCode = false, anchorBubble = null, attachment = null, persistedTurnId = null, shouldScroll = true) {
    const viewport = document.getElementById('messages-viewport');
    if (!viewport) return null;

    // Remove welcome card if active
    const welcome = document.getElementById('welcome-message-card');
    if (welcome) welcome.remove();

    const isHtmlMarkup = sender !== 'user' && /<\/?[a-z][\s\S]*>/i.test(text);
    const libraryMarkup = isHtmlMarkup && isLibraryMarkup(String(text), sender);
    const cleanText = sender === 'user'
        ? `<span class="ai-message-body">${escapeHtml(String(text || ''))}</span>`
        : isCode
        ? `<pre class="ai-code-block">${text}</pre>`
        : isHtmlMarkup
            ? sanitizeAssistantMarkup(text, libraryMarkup)
            : `<span class="ai-message-body">${formatAssistantResponse(text)}</span>`;

    const bubble = document.createElement('div');
    bubble.className = sender === 'user' ? 'ai-message-bubble ai-message-bubble-user' : 'ai-message-bubble ai-message-bubble-assistant';
    bubble.dataset.role = sender === 'user' ? 'user' : 'assistant';
    bubble.dataset.messageId = `msg-${Date.now()}-${messageToolbarSequence++}`;
    if (persistedTurnId) bubble.dataset.persistedTurnId = persistedTurnId;
    bubble.dataset.messageText = sender === 'user' ? String(text || '') : stripMessageMarkup(text || '');
    let attachmentMarkup = '';
    if (sender === 'user' && attachment) {
        const previewUrl = attachment.type?.startsWith('image/') ? URL.createObjectURL(attachment) : null;
        if (previewUrl) bubble.dataset.attachmentPreviewUrl = previewUrl;
        attachmentMarkup = `
            <div class="msofi-message-attachment${previewUrl ? ' msofi-message-attachment-image' : ''}">
                ${previewUrl ? `<img src="${escapeHtml(previewUrl)}" alt="${escapeHtml(attachment.name || 'Attached image')}">` : '<span class="msofi-message-attachment-icon" aria-hidden="true">PDF</span>'}
                <span>${escapeHtml(attachment.name || 'Attachment')}</span>
            </div>
        `;
    }

    const senderName = sender === 'user'
        ? '<strong class="ai-bubble-label">You</strong>'
        : '<div class="ai-assistant-heading"><img class="ai-assistant-mark" src="../assets/Icon.png?v=2026.12.19.2" alt=""><strong class="ai-bubble-label">Msofi AI</strong></div>';
    const attribution = sender === 'msofi'
        ? '<div class="ai-message-attribution"><strong>Msofi AI</strong><span>Developed by Abraham Msofi</span></div>'
        : '';
    bubble.innerHTML = `
        ${senderName}
        ${attachmentMarkup}
        ${cleanText}
        ${attribution}
        ${sender === 'system' ? '' : buildMessageToolbarHtml(text, sender)}
    `;

    if (anchorBubble && anchorBubble.parentNode === viewport) {
        anchorBubble.insertAdjacentElement('afterend', bubble);
    } else {
        viewport.appendChild(bubble);
    }

    if (libraryMarkup) hydrateLibraryThumbnails(bubble);
    if (shouldScroll) scrollMessagesViewport(true);
    return bubble;
}

/**
 * Sends authenticated requests to the existing Edge Function and reads Gemini's SSE stream.
 */
async function callMsofiEdgeFunction(messageText, mode, fileUrl, context = {}, requestOptions = {}) {
    let streamedText = '';
    let responseReceived = false;
    try {
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) throw sessionError;
        const accessToken = sessionData?.session?.access_token;
        if (!accessToken) throw new Error('Your session has expired. Sign in again to continue.');

        const response = await fetch(`${ENV.SUPABASE_URL.replace(/\/$/, '')}/functions/v1/msofi-ai`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                apikey: ENV.SUPABASE_ANON_KEY,
                Authorization: `Bearer ${accessToken}`,
                Accept: 'text/event-stream, application/json'
            },
            body: JSON.stringify({
                message: messageText,
                mode,
                file_url: fileUrl,
                file_path: context.filePath || null,
                file_mime_type: context.fileMimeType || null,
                conversation_id: activeConversationId,
                library_document_id: context.libraryDocumentId || null,
                library_document_ids: context.libraryDocumentIds || [],
                conversation: context.conversation || [],
                stream: true
            }),
            signal: requestOptions.signal
        });
        responseReceived = true;
        const responseCorrelationId = response.headers.get('x-correlation-id') || '';
        const getResponseError = (message, data = {}) => {
            const correlationId = data.correlation_id || responseCorrelationId;
            return new Error(correlationId ? `${message} (Reference ID: ${correlationId})` : message);
        };

        const contentType = response.headers.get('content-type') || '';
        if (!response.ok) {
            const responseForBody = response.clone();
            const errorData = await responseForBody.json().catch(() => ({}));
            const upstreamMessage = !Object.keys(errorData).length
                ? await response.clone().text().catch(() => '')
                : '';
            throw getResponseError(
                errorData.error || upstreamMessage || `Msofi AI returned HTTP ${response.status}.`,
                { ...errorData, upstream_status: response.status }
            );
        }

        if (contentType.includes('application/json')) {
            const data = await response.json();
            if (!data || data.success === false || data.error) {
                throw getResponseError(data?.error || 'Msofi AI returned an empty response.', data || {});
            }
            streamedText = String(data.response || data.reply || '');
            requestOptions.onChunk?.(streamedText);
            return { ...data, response: streamedText, stopped: false };
        }

        await readGeminiEventStream(response, (chunk) => {
            streamedText += chunk;
            requestOptions.onChunk?.(streamedText);
        });

        const citationHeader = response.headers.get('x-msofi-citations');
        if (citationHeader) {
            try {
                streamedText += decodeURIComponent(citationHeader);
            } catch (error) {
                console.warn('Unable to decode Msofi AI citation metadata:', error);
            }
        }
        return {
            response: streamedText,
            model_used: response.headers.get('x-msofi-model') || '',
            stopped: false
        };
    } catch (err) {
        if (requestOptions.signal?.aborted || err?.name === 'AbortError') {
            return { response: streamedText, stopped: true };
        }
        if (requestOptions.allowRetry !== false && !streamedText && !responseReceived) {
            console.warn('Msofi cloud connection interrupted. Retrying request once...', err?.message || err);
            return callMsofiEdgeFunction(messageText, mode, fileUrl, context, {
                ...requestOptions,
                allowRetry: false
            });
        }
        throw err;
    }
}

async function performMsofiSubmission(messageText, mode, options = {}) {
    const isPremium = ['premium_user', 'super_admin'].includes(userProfile?.role);
    const currentAttachment = options.attachedFileInstance || attachedFileInstance;

    if (submissionInFlight || (!messageText && !currentAttachment)) return;

    if (mode === 'image' && !currentAttachment) {
        showFeedback({ title: 'Attach an image first', body: 'Image analysis needs a supported image. Use the plus menu to attach one.', tone: 'warning' });
        return;
    }

    if (currentAttachment && !isPremium && currentDailyUsage.pdf_upload_count >= 1) {
        showFeedback({ title: 'Daily limit reached', body: 'Document analysis is limited to 1 execution daily on the free tier. Please upgrade for more access.', tone: 'warning' });
        return;
    }

    submissionInFlight = true;
    if (!options.suppressUserBubble) {
        appendMessageBubble('user', messageText, false, null, currentAttachment);
    }

    let fileUrl = null;
    let uploadedFile = null;
    let typingBubble = null;
    let responseText = '';
    let responseAllowsLibraryActions = false;
    let automaticPreviewBook = null;
    let requestController = null;

    try {
        if (currentAttachment) {
            appendMessageBubble('system', 'Uploading document, secure analysis in progress...');
            uploadedFile = await storageAPI.uploadFile(currentAttachment, 'documents', 'ai_chat_attachment', { fullResponse: true });
            fileUrl = uploadedFile?.publicUrl || null;
            if (!uploadedFile?.path || !fileUrl) {
                throw new Error('The secure attachment upload did not return a usable file reference.');
            }
            await incrementUsage('pdf_upload_count');
            document.getElementById('cancel-attachment-btn').click();
        }

        typingBubble = appendTypingIndicatorBubble(options.afterBubble || null);

        const libraryIntent = detectLibraryIntent(messageText);
        const bookRecommendations = pendingLibraryResults || getBookRecommendationsFromConversation();
        const selectionIndex = getLibrarySelectionIndex(messageText, bookRecommendations);
        const selectedRecommendation = selectionIndex >= 0 ? bookRecommendations[selectionIndex] : null;
        const selectionRequest = isLibrarySelectionRequest(messageText, bookRecommendations.length > 0);
        const listPreviousResults = /\b(?:list|show|repeat|display)\s+(?:them|the (?:books?|results?|recommendations?)|my (?:books?|results?))\b/i.test(messageText)
            || /^\s*(?:list|show)\s+(?:them|results)\s*[.!?]*$/i.test(messageText);
        const refersToSelectedBook = /\b(?:this|that|selected|the)\s+(?:book|one)\b|\b(?:download|preview|open|read)\s+(?:it|this|that|that one)\b/i.test(messageText);
        const selectedDocumentId = options.libraryDocumentId
            || selectedRecommendation?.document_id
            || selectedRecommendation?.id
            || (isBookActionRequest(messageText) && refersToSelectedBook ? activeLibraryDocumentId : null);

        if (listPreviousResults) {
            const state = pendingLibraryResults?.length
                ? { results: pendingLibraryResults, query: pendingLibraryQuery || 'your previous search' }
                : getLibrarySearchStateFromConversation();
            const stateQuery = pendingLibraryQuery || state.query;
            const searchResult = stateQuery
                ? await searchMebvLibrary(stateQuery, { originalQuery: state.originalQuery || stateQuery })
                : null;
            if (searchResult?.ok && searchResult.results?.length) {
                pendingLibraryResults = searchResult.results;
                pendingLibraryQuery = searchResult.query;
                pendingLibraryOriginalQuery = state.originalQuery || searchResult.original_query || searchResult.query;
                responseText = buildLibrarySelectionListHtml(searchResult.results, searchResult.query, searchResult.warning);
                responseAllowsLibraryActions = true;
                if (searchResult.results[0]?.preview_available) {
                    automaticPreviewBook = searchResult.results[0];
                    activeLibraryDocumentId = searchResult.results[0].document_id || searchResult.results[0].id;
                }
            } else if (state.results.length) {
                responseText = buildLibrarySelectionListHtml(state.results, state.query);
                responseAllowsLibraryActions = true;
            } else {
                responseText = searchResult?.ok
                    ? 'I couldn’t find matching records in the current library index. Try another subject, title or author.'
                    : searchResult
                        ? 'The book library could not be searched right now. Please try again shortly.'
                        : 'I don’t have a recent book search in this conversation. Ask me to find a book on a topic, such as “Find biology textbooks.”';
                responseAllowsLibraryActions = true;
            }
        } else if (selectedDocumentId && (options.libraryDocumentId || selectedRecommendation || isBookActionRequest(messageText))) {
            try {
                const selectedBook = await getIndexedBookDetails(selectedDocumentId);
                activeLibraryDocumentId = selectedBook.id;
                responseText = buildLibrarySelectionResultHtml(selectedBook);
                responseAllowsLibraryActions = true;
                if (selectedBook.preview_available) {
                    automaticPreviewBook = selectedBook;
                }
                if (/\bdownload\b/i.test(messageText) && selectedBook.downloadable) {
                    await handleIndexedDocumentAction(
                        selectedBook.id,
                        selectedBook.file_name || selectedBook.title,
                        'download',
                        null,
                        selectedBook.mime_type,
                        selectedBook.downloadable
                    );
                }
            } catch (error) {
                console.error('Msofi book selection failed:', error?.message || error);
                responseText = 'I couldn’t access that book record right now. Please try selecting it again.';
            }
        } else if (selectionRequest) {
            responseText = bookRecommendations.length
                ? `That selection is not in the latest list. Choose a number from 1 to ${bookRecommendations.length}, or type a unique book title.`
                : 'I don’t have a recent book list to select from in this conversation. Search the library first, then choose a result by number or title.';
        } else if (refersToSelectedBook) {
            responseText = 'Please select a book from the recommendations first, or tell me its number or title so I can retrieve the correct library record.';
        } else if (libraryIntent.isLibraryRequest && (!activeLibraryDocumentId || isExplicitLibrarySearch(messageText))) {
            activeLibraryDocumentId = null;
            const searchResult = await searchMebvLibrary(libraryIntent.query, {
                category: libraryIntent.category,
                subject: libraryIntent.subject,
                level: libraryIntent.level,
                alternateQueries: libraryIntent.alternateQueries,
                originalQuery: messageText,
                author: libraryIntent.author
            });

            if (searchResult.ok && searchResult.results?.length) {
                if (searchResult.results.length === 1) {
                    try {
                        const selectedBook = await getIndexedBookDetails(searchResult.results[0].document_id || searchResult.results[0].id);
                        activeLibraryDocumentId = selectedBook.id;
                        pendingLibraryResults = null;
                        pendingLibraryQuery = null;
                        pendingLibraryOriginalQuery = messageText;
                        responseText = buildLibrarySelectionResultHtml(selectedBook, true);
                        responseAllowsLibraryActions = true;
                        if (selectedBook.preview_available) {
                            automaticPreviewBook = selectedBook;
                        }
                    } catch (error) {
                        console.error('Msofi single-book lookup failed:', error?.message || error);
                        responseText = 'I found a matching library item, but could not retrieve its book details right now. Please try the search again.';
                    }
                } else {
                    pendingLibraryResults = searchResult.results;
                    pendingLibraryQuery = libraryIntent.query;
                    pendingLibraryOriginalQuery = messageText;
                    responseText = buildLibrarySelectionListHtml(searchResult.results, libraryIntent.query, searchResult.warning);
                    responseAllowsLibraryActions = true;
                    if (searchResult.results[0]?.preview_available) {
                        automaticPreviewBook = searchResult.results[0];
                        activeLibraryDocumentId = searchResult.results[0].document_id || searchResult.results[0].id;
                    }
                }
            } else if (searchResult.ok) {
                pendingLibraryResults = null;
                pendingLibraryQuery = libraryIntent.query;
                pendingLibraryOriginalQuery = messageText;
                responseText = 'I couldn’t find a matching document in the currently available Msofi AI Library records. More resources may be added as background indexing continues.';
            } else {
                responseText = 'The book library is temporarily unavailable. Please try again shortly.';
            }
        } else {
            requestController = new AbortController();
            activeGenerationController = requestController;
            const stopButton = document.getElementById('msofi-stop-generation-btn');
            if (stopButton) stopButton.hidden = false;

            const regenerationIndex = options.regenerateTurnId
                ? persistedConversationTurns.findIndex((turn) => turn.id === options.regenerateTurnId)
                : -1;
            const turnsForContext = regenerationIndex >= 0
                ? persistedConversationTurns.slice(0, regenerationIndex)
                : persistedConversationTurns;
            const conversation = turnsForContext.slice(-12).flatMap((turn) => [
                { role: 'user', content: String(turn.prompt || '') },
                { role: 'assistant', content: stripMessageMarkup(turn.response || '') }
            ]).filter((entry) => entry.content.trim());

            const data = await callMsofiEdgeFunction(messageText, mode, fileUrl, {
                libraryDocumentId: activeLibraryDocumentId,
                libraryDocumentIds: /\bcompare\b/i.test(messageText)
                    ? (pendingLibraryResults || []).slice(0, 3).map((item) => item.document_id || item.id).filter(Boolean)
                    : [],
                filePath: uploadedFile?.path || null,
                fileMimeType: currentAttachment?.type || null,
                conversation
            }, {
                signal: requestController.signal,
                onChunk: (text) => renderAssistantResponseProgress(typingBubble, text)
            });
            responseText = data.response || data.reply || '';
            if (data.stopped && !responseText.trim()) {
                typingBubble.remove();
                return false;
            }

            const supplementaryIntent = detectSupplementaryBookIntent(messageText);
            if (supplementaryIntent.isEducational && !libraryIntent.isLibraryRequest) {
                const supplementarySearch = await searchMebvLibrary(supplementaryIntent.subject, {
                    category: 'library',
                    subject: supplementaryIntent.subject
                });
                if (supplementarySearch.ok && supplementarySearch.results?.length) {
                    const limitedResults = supplementarySearch.results.slice(0, 3);
                    pendingLibraryResults = limitedResults;
                    pendingLibraryQuery = supplementarySearch.query;
                    responseAllowsLibraryActions = true;
                    responseText += `\n\nWould you like to explore these related books from our library?${buildLibrarySelectionListHtml(limitedResults, supplementarySearch.query, supplementarySearch.warning)}`;
                    try {
                        const primaryBook = await getIndexedBookDetails(limitedResults[0].document_id || limitedResults[0].id);
                        if (primaryBook.preview_available) automaticPreviewBook = primaryBook;
                    } catch (error) {
                        console.error('Unable to prepare the primary library recommendation:', error?.message || error);
                    }
                }
            }

            if (data.conversation_id) {
                activeConversationId = data.conversation_id;
            }
        }

        await incrementUsage('chat_count');

        if (!typingBubble) {
            appendMessageBubble('msofi', responseText, mode === 'coding');
        } else {
            renderAssistantResponseBubble(typingBubble, responseText, mode === 'coding', responseAllowsLibraryActions);
        }

        if (automaticPreviewBook?.id) {
            const responseBubbles = Array.from(document.querySelectorAll('.ai-message-bubble-assistant'));
            const responseBubble = responseBubbles[responseBubbles.length - 1] || document;
            await renderAutomaticInlineBookPreview(
                automaticPreviewBook.id,
                automaticPreviewBook.file_name || automaticPreviewBook.title,
                automaticPreviewBook.mime_type,
                responseBubble
            );
        }

        if (options.regenerateTurnId) {
            try {
                await updateConversationTurnResponse(options.regenerateTurnId, responseText, activeLibraryDocumentId);
            } catch (error) {
                console.error('Unable to save regenerated Msofi AI response:', error);
                showFeedback({
                    title: 'Response generated but not saved',
                    body: error?.message || 'The regenerated response could not update conversation history.',
                    tone: 'error'
                });
                return false;
            }
        } else if (currentUser?.id) {
            await persistCurrentConversationTurn(
                messageText || `Uploaded attachment: ${currentAttachment?.name || 'document'}`,
                responseText,
                activeLibraryDocumentId
            );
        } else {
            ensureActiveConversation();
            addMessageToConversation(
                activeConversationId || createConversationId(),
                messageText || `Uploaded attachment: ${currentAttachment?.name || 'document'}`,
                responseText,
                null,
                new Date().toISOString(),
                activeLibraryDocumentId
            );
            renderConversationHistoryList();
        }
        return true;
    } catch (err) {
        if (requestController?.signal.aborted || err?.name === 'AbortError') {
            if (typingBubble) {
                if (responseText) renderAssistantResponseBubble(typingBubble, responseText, mode === 'coding');
                else typingBubble.remove();
            }
        } else {
            const errorMessage = err?.message || 'An unexpected error occurred.';
            const supplementaryIntent = detectSupplementaryBookIntent(messageText);
            if (supplementaryIntent.isEducational && !detectLibraryIntent(messageText).isLibraryRequest) {
                try {
                    const fallbackSearch = await searchMebvLibrary(supplementaryIntent.subject, {
                        category: 'library',
                        subject: supplementaryIntent.subject
                    });
                    if (fallbackSearch.ok && fallbackSearch.results?.length) {
                        const limitedResults = fallbackSearch.results.slice(0, 3);
                        pendingLibraryResults = limitedResults;
                        pendingLibraryQuery = fallbackSearch.query;
                        responseText = `${errorMessage}\n\nThe related book library is still available:${buildLibrarySelectionListHtml(limitedResults, fallbackSearch.query, fallbackSearch.warning)}`;
                    }
                } catch (fallbackError) {
                    console.error('Supplementary library fallback failed:', fallbackError?.message || fallbackError);
                }
            }
            if (typingBubble) {
                renderAssistantResponseBubble(
                    typingBubble,
                    responseText || `Msofi AI could not complete your request: ${errorMessage}`,
                    mode === 'coding',
                    Boolean(responseText)
                );
            } else {
                appendMessageBubble('msofi', responseText || `Msofi AI could not complete your request: ${errorMessage}`);
            }
        }
        return false;
    } finally {
        if (activeGenerationController === requestController) activeGenerationController = null;
        const stopButton = document.getElementById('msofi-stop-generation-btn');
        if (stopButton) stopButton.hidden = true;
        submissionInFlight = false;
    }
}

function setupMessagingSubmission() {
    const form = document.getElementById('chat-input-form');
    const input = document.getElementById('chat-text-input');
    const viewport = document.getElementById('messages-viewport');
    const stopButton = document.getElementById('msofi-stop-generation-btn');

    if (!form || !input || !viewport) return;
    if (form.dataset.msofiSubmissionBound === 'true') return;

    form.dataset.msofiSubmissionBound = 'true';
    viewport.dataset.msofiViewportBound = 'true';
    stopButton?.addEventListener('click', () => activeGenerationController?.abort());

    const autoResizeTextarea = () => {
        input.style.height = 'auto';
        const currentHeight = input.scrollHeight;
        const nextHeight = Math.min(176, Math.max(44, currentHeight));
        input.style.height = `${nextHeight}px`;
        input.style.overflowY = currentHeight > 176 ? 'auto' : 'hidden';
    };

    const syncComposerState = () => {
        const sendButton = form.querySelector('[data-action="send"]');
        if (sendButton) {
            const isSubmitting = form.dataset.msofiSubmitting === 'true';
            const hasContent = Boolean(String(input.value || '').trim() || attachedFileInstance);
            sendButton.disabled = isSubmitting || !hasContent;
            sendButton.setAttribute('aria-busy', String(isSubmitting));
        }
    };

    input.addEventListener('input', () => {
        autoResizeTextarea();
        syncComposerState();
    });

    input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        if (form.dataset.msofiSubmitting !== 'true' && (String(input.value || '').trim() || attachedFileInstance)) {
            form.requestSubmit();
        }
    });

    viewport.addEventListener('click', async (event) => {
        const target = event.target instanceof Element ? event.target : null;
        const pdfControl = target?.closest('[data-inline-pdf-control]');
        if (pdfControl) {
            const container = pdfControl.closest('[data-library-inline-preview]');
            const frame = container?.querySelector('.msofi-inline-pdf-viewer');
            if (container && frame) {
                const action = pdfControl.dataset.inlinePdfControl;
                const step = Number(pdfControl.dataset.inlinePdfStep || 0);
                if (action !== 'bookmark') {
                    const stateKey = action === 'zoom' ? 'previewZoom' : 'previewPage';
                    const current = Number(container.dataset[stateKey] || (action === 'zoom' ? 100 : 1));
                    const next = action === 'zoom'
                        ? Math.min(200, Math.max(50, current + step))
                        : Math.max(1, current + step);
                    container.dataset[stateKey] = String(next);
                }
                const page = Number(container.dataset.previewPage || 1);
                const zoom = Number(container.dataset.previewZoom || 100);
                frame.src = `${container.dataset.previewObjectUrl}#page=${page}&zoom=${zoom}`;
                if (action === 'page') {
                    platformInvoke('progress_upsert', {
                        source_document_id: container.dataset.libraryInlinePreview,
                        page_number: page,
                        progress_percent: Math.min(100, page * 2)
                    }).catch((error) => console.warn('Unable to save reading progress:', error));
                }
                if (action === 'bookmark') {
                    platformInvoke('bookmark_create', {
                        source_document_id: container.dataset.libraryInlinePreview,
                        page_number: page,
                        label: `Page ${page}`
                    }).then(() => showFeedback({
                        title: 'Bookmark saved',
                        body: `Page ${page} was added to My Workspace.`,
                        tone: 'success'
                    })).catch((error) => showFeedback({
                        title: 'Bookmark unavailable',
                        body: error.message || 'Please try again.',
                        tone: 'error'
                    }));
                }
            }
            return;
        }
        const relatedSearch = target?.closest('[data-library-related-search]');
        if (relatedSearch) {
            event.preventDefault();
            if (submissionInFlight) return;
            input.value = `Find ${relatedSearch.dataset.libraryRelatedSearch}`;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('chat-input-form')?.requestSubmit();
            return;
        }
        const starterPrompt = target?.closest('[data-starter-prompt]');
        if (starterPrompt) {
            input.value = starterPrompt.dataset.starterPrompt || '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
            return;
        }

        const selectBookButton = target?.closest('[data-library-select-book]');
        if (selectBookButton) {
            event.preventDefault();
            if (submissionInFlight) return;
            const form = document.getElementById('chat-input-form');
            const submitButton = form?.querySelector('[data-action="send"]');
            const mode = document.getElementById('ai-mode-select')?.value || 'general';
            if (form) form.dataset.msofiSubmitting = 'true';
            if (submitButton) submitButton.disabled = true;
            try {
                await performMsofiSubmission(
                    `View book: ${selectBookButton.dataset.librarySelectTitle || 'selected book'}`,
                    mode,
                    { libraryDocumentId: selectBookButton.dataset.librarySelectBook }
                );
            } finally {
                if (form) form.dataset.msofiSubmitting = 'false';
                syncComposerState();
            }
            return;
        }

        const inlineDownloadButton = target?.closest('[data-inline-preview-download]');
        if (inlineDownloadButton) {
            event.preventDefault();
            await handleIndexedDocumentAction(
                inlineDownloadButton.dataset.inlinePreviewDownload,
                inlineDownloadButton.dataset.inlinePreviewName,
                'download',
                inlineDownloadButton,
                'application/pdf',
                true
            );
            return;
        }

        const recommendationCard = target?.closest('.msofi-book-recommendation[data-library-preview-available="true"]');
        if (recommendationCard && !target?.closest('[data-library-document-action], a')) {
            event.preventDefault();
            await openInlineLibraryPreview(recommendationCard);
            return;
        }

        const documentButton = target?.closest('[data-library-document-action]');
        if (documentButton) {
            event.preventDefault();
            const card = documentButton.closest('.msofi-book-recommendation');
            if (documentButton.dataset.libraryDocumentAction === 'preview' && card) {
                await openInlineLibraryPreview(card);
                return;
            }
            await handleIndexedDocumentAction(
                documentButton.dataset.libraryDocumentId,
                documentButton.dataset.libraryDocumentName,
                documentButton.dataset.libraryDocumentAction,
                documentButton,
                documentButton.dataset.libraryDocumentMime,
                documentButton.dataset.libraryDocumentDownloadable === 'true'
            );
            return;
        }

        const actionButton = target?.closest('[data-message-action]');
        const codeCopyButton = target?.closest('[data-code-copy]');
        if (codeCopyButton) {
            const code = codeCopyButton.closest('.ai-code-block-container')?.querySelector('pre')?.textContent || '';
            try {
                await navigator.clipboard.writeText(code);
                showFeedback({ title: 'Code copied to clipboard', body: '', tone: 'success' });
            } catch (error) {
                showFeedback({ title: 'Copy failed', body: error?.message || 'Clipboard access was blocked.', tone: 'error' });
            }
            return;
        }
        if (!actionButton) return;

        const bubble = actionButton.closest('.ai-message-bubble');
        const messageText = actionButton.dataset.messageText || bubble?.dataset.messageText || '';
        const action = actionButton.dataset.messageAction;

        if (action === 'copy') {
            try {
                await navigator.clipboard.writeText(messageText);
                showFeedback({ title: 'Copied to clipboard.', body: '', tone: 'success' });
            } catch (err) {
                showFeedback({ title: 'Copy failed', body: err?.message || 'Clipboard access was blocked.', tone: 'error' });
            }
            return;
        }

        if (action === 'thumbs-up' || action === 'thumbs-down') {
            const feedbackValue = action === 'thumbs-up' ? 'positive' : 'negative';
            try {
                const feedbackStore = JSON.parse(localStorage.getItem('msofi-ai-feedback') || '{}');
                feedbackStore[bubble?.dataset.messageId || `message-${Date.now()}`] = feedbackValue;
                localStorage.setItem('msofi-ai-feedback', JSON.stringify(feedbackStore));
                bubble?.querySelectorAll('[data-message-action="thumbs-up"], [data-message-action="thumbs-down"]').forEach((button) => {
                    const selected = button.dataset.messageAction === action;
                    button.classList.toggle('is-selected', selected);
                    button.setAttribute('aria-pressed', String(selected));
                });
                showFeedback({ title: 'Feedback saved on this device', body: 'It is not sent to the Msofi AI service.', tone: 'success' });
            } catch (error) {
                console.error('Unable to save response feedback locally:', error);
                showFeedback({ title: 'Feedback could not be saved', body: error?.message || 'Local storage is unavailable.', tone: 'error' });
            }
            return;
        }

        if (action === 'edit') {
            const input = document.getElementById('chat-text-input');
            if (!input) return;
            if (input.value.trim()) {
                showFeedback({ title: 'Composer is not empty', body: 'Send or clear the current draft before editing this prompt.', tone: 'warning' });
                return;
            }
            input.value = messageText;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
            showFeedback({
                title: 'Prompt loaded into the composer',
                body: 'Sending it will add a new turn; the existing history will remain unchanged.',
                tone: 'info'
            });
            return;
        }

        if (action === 'share') {
            if (navigator.share) {
                try {
                    await navigator.share({ title: 'Msofi AI message', text: messageText });
                } catch (err) {
                    if (err?.name !== 'AbortError') {
                        showFeedback({ title: 'Share failed', body: err?.message || 'Unable to share right now.', tone: 'error' });
                    }
                }
            } else {
                try {
                    await navigator.clipboard.writeText(messageText);
                    showFeedback({ title: 'Message copied for sharing.', body: '', tone: 'success' });
                } catch (err) {
                    showFeedback({ title: 'Copy failed', body: err?.message || 'Clipboard access was blocked.', tone: 'error' });
                }
            }
            return;
        }

        if (action === 'regenerate') {
            let promptBubble = bubble?.dataset.role === 'assistant' ? bubble.previousElementSibling : bubble;
            while (promptBubble && promptBubble.dataset.role !== 'user') {
                promptBubble = promptBubble.previousElementSibling;
            }
            const promptText = promptBubble?.dataset.messageText || messageText || '';
            const turnId = bubble?.dataset.persistedTurnId;
            if (!promptText || !turnId) {
                showFeedback({ title: 'Unable to regenerate', body: 'This response is not linked to a saved conversation turn.', tone: 'warning' });
                return;
            }
            if (bubble.nextElementSibling) {
                showFeedback({ title: 'Regeneration unavailable', body: 'Only the latest response can be regenerated without changing later conversation context.', tone: 'warning' });
                return;
            }

            const originalBubble = bubble;
            originalBubble.remove();
            const regenerated = await performMsofiSubmission(
                promptText,
                document.getElementById('ai-mode-select').value,
                { suppressUserBubble: true, afterBubble: promptBubble, regenerateTurnId: turnId }
            );
            if (!regenerated && !originalBubble.isConnected && promptBubble.isConnected) {
                promptBubble.insertAdjacentElement('afterend', originalBubble);
            }
        }
    });

    form.addEventListener('submit', async (e) => {
        e.preventDefault();

        if (form.dataset.msofiSubmitting === 'true') return;

        const messageText = input.value.trim();
        const mode = document.getElementById('ai-mode-select').value;

        if (!messageText && !attachedFileInstance) return;

        form.dataset.msofiSubmitting = 'true';
        const submitButton = form.querySelector('[data-action="send"]');
        if (submitButton) {
            submitButton.disabled = true;
        }

        const typedMessage = messageText;
        input.value = '';
        input.style.height = '';
        input.style.overflowY = 'hidden';
        if (typeof input.dispatchEvent === 'function') {
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        input.focus();

        try {
            await performMsofiSubmission(typedMessage, mode, { attachedFileInstance });
        } finally {
            form.dataset.msofiSubmitting = 'false';
            syncComposerState();
        }
    });
}