// =====================================================================
// GENIUS MALAWI - CENTRAL SUPABASE CLIENT & CORE SDK
// Location: js/supabase.js
// Purpose: Initializes the single, unified Supabase connection securely, 
//          configures authentication routines, enforces file security 
//          validation, and manages central storage.
// Dependencies: js/env.js (Imported directly as an ES Module dependency)
// =====================================================================

import { ENV } from './env.js';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const DEBUG = false;
const debugLog = (...args) => {
    if (DEBUG) console.log(...args);
};

// Retrieve credentials strictly from the imported global configuration object
const SUPABASE_URL = ENV?.SUPABASE_URL;
const SUPABASE_ANON_KEY = ENV?.SUPABASE_ANON_KEY;

// Strict Configuration Guardrail (Prevents connection attempts with undefined or placeholder states)
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    const securityError = 'GENIUS MALAWI Security Exception: The Supabase connection credentials could not be resolved. Ensure "js/env.js" contains valid keys and is imported.';
    console.error(securityError);
    alert(securityError);
    throw new Error(securityError);
}

// 1. Initialize Supabase Client with persistent session handling
export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: true
    }
});

// ==========================================
// 2. SECURITY & FILE VALIDATION RULES
// ==========================================

const EXECUTABLE_BLOCKLIST = [
    'exe', 'bat', 'sh', 'cmd', 'msi', 'bin', 'com', 'vbs', 'scr', 'pif', 'wsf', 'cpl', 'gadget',
    'jar', 'py', 'pl', 'rb', 'msu', 'msp', 'ps1', 'reg'
];

const FILE_LIMITS = {
    avatar: { size: 5 * 1024 * 1024, mime: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'] },
    cover: { size: 10 * 1024 * 1024, mime: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'] },
    marketplace_img: { size: 10 * 1024 * 1024, mime: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'] },
    news_img: { size: 10 * 1024 * 1024, mime: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'] },
    marketplace_vid: { size: 250 * 1024 * 1024, mime: ['video/mp4'] },
    ai_pdf: { size: 50 * 1024 * 1024, mime: ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'] },
    payment_proof: { size: 10 * 1024 * 1024, mime: ['image/jpeg', 'image/jpg', 'image/png', 'application/pdf'] },
    chat_file: { size: 25 * 1024 * 1024, mime: [] }, // Subject to standard blocklist only
    ai_chat_attachment: {
        size: 20 * 1024 * 1024,
        mime: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif']
    }
};

/**
 * Validates files locally prior to network transmission.
 * @param {File} file - The file object to evaluate.
 * @param {string} uploadType - The context category ('avatar', 'cover', 'marketplace_img', etc.).
 * @returns {{valid: boolean, error: string|null}} Validation status and localized message.
 */
export function validateFile(file, uploadType) {
    if (!file || !file.name) {
        return { valid: false, error: 'No file or valid file name was provided for verification.' };
    }

    const nameParts = file.name.split('.');
    if (nameParts.length < 2) {
        return { valid: false, error: 'File validation failed: Missing file extension.' };
    }

    const extension = nameParts.pop().toLowerCase();
    
    // Check strict executable blocklist
    if (EXECUTABLE_BLOCKLIST.includes(extension)) {
        return { valid: false, error: 'Security Violation: Executable and scripting formats are strictly blocked from upload.' };
    }

    const rule = FILE_LIMITS[uploadType];
    if (!rule) {
        return { valid: false, error: 'Unrecognized upload classification rule.' };
    }

    // Check size limitations
    if (file.size > rule.size) {
        const readableSize = (rule.size / (1024 * 1024)).toFixed(0) + 'MB';
        return { valid: false, error: `File size threshold exceeded. Maximum supported size is ${readableSize}.` };
    }

    // Check mime-type boundaries if defined
    if (rule.mime.length > 0 && !rule.mime.includes(file.type)) {
        return { valid: false, error: 'Unsupported file extension or format type.' };
    }

    if (uploadType === 'avatar') {
        const extension = file.name.split('.').pop().toLowerCase();
        if (!['jpg', 'jpeg', 'png', 'webp'].includes(extension) ||
            !['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(file.type)) {
            return { valid: false, error: 'Profile pictures must be JPG, JPEG, PNG, or WebP images.' };
        }
    }

    if (uploadType === 'ai_chat_attachment') {
        const supportedExtensions = {
            'application/pdf': ['pdf'],
            'image/jpeg': ['jpg', 'jpeg'],
            'image/png': ['png'],
            'image/webp': ['webp'],
            'image/gif': ['gif']
        };
        if (!supportedExtensions[file.type]?.includes(extension)) {
            return { valid: false, error: 'Chat attachments must be PDF, JPEG, PNG, WebP, or GIF files with a matching extension.' };
        }
    }

    return { valid: true, error: null };
}

const AUTH_REDIRECT_PATHS = new Set([
    '/',
    '/index.html',
    '/pages/msofi-ai.html',
    '/pages/profile.html',
    '/pages/payments.html',
    '/pages/support.html'
]);

function getAllowedAuthPath(path) {
    try {
        const target = new URL(path || '/', window.location.href);
        if (target.origin !== window.location.origin && window.location.protocol !== 'file:') {
            return '/';
        }

        let targetPath = target.pathname;
        if (window.location.protocol === 'file:' && !AUTH_REDIRECT_PATHS.has(targetPath)) {
            const pagesIndex = targetPath.lastIndexOf('/pages/');
            if (pagesIndex >= 0) {
                targetPath = targetPath.slice(pagesIndex);
            } else if (targetPath.endsWith('/index.html')) {
                targetPath = '/';
            }
        }

        return AUTH_REDIRECT_PATHS.has(targetPath) ? targetPath : '/';
    } catch (error) {
        return '/';
    }
}

export function getAuthRedirectPath() {
    return getAllowedAuthPath(new URLSearchParams(window.location.search).get('next'));
}

export function getAuthRedirectUrl() {
    return new URL(getAuthRedirectPath(), window.location.origin).toString();
}

export function buildLoginUrl(returnPath = '/') {
    const loginPath = window.location.protocol === 'file:'
        ? (window.location.pathname.toLowerCase().includes('/pages/') ? 'login.html' : 'pages/login.html')
        : '/pages/login.html';
    const loginUrl = new URL(loginPath, window.location.href);
    const safePath = getAllowedAuthPath(returnPath);
    if (safePath !== '/') loginUrl.searchParams.set('next', safePath);
    return loginUrl.toString();
}

// ==========================================
// 3. SECURE AUTHENTICATION API WRAPPERS
// ==========================================

export const authAPI = {
    /**
     * Registers a new platform profile using strict email validation.
     */
    async signUp(email, password, fullName, metadata = {}) {
        const { data, error } = await supabase.auth.signUp({
            email,
            password,
            options: {
                emailRedirectTo: getAuthRedirectUrl(),
                data: {
                    full_name: fullName,
                    ...metadata
                }
            }
        });
        if (error) throw error;
        return data;
    },

    /**
     * Signs in an existing profile.
     */
    async signIn(email, password) {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        return data;
    },

    /**
     * Initiates Google social single-sign-on (SSO).
     */
    async signInWithGoogle() {
        const { data, error } = await supabase.auth.signInWithOAuth({
            provider: 'google',
            options: { redirectTo: getAuthRedirectUrl() }
        });
        if (error) throw error;
        return data;
    },

    /**
     * Initiates Facebook social single-sign-on (SSO).
     */
    async signInWithFacebook() {
        const { data, error } = await supabase.auth.signInWithOAuth({
            provider: 'facebook',
            options: { redirectTo: getAuthRedirectUrl() }
        });
        if (error) throw error;
        return data;
    },

    /**
     * Sends a secure 6-digit verification code to the phone number.
     */
    async sendPhoneOTP(phone) {
        const { data, error } = await supabase.auth.signInWithOtp({ phone });
        if (error) throw error;
        return data;
    },

    /**
     * Validates verification code submitted by user.
     */
    async verifyPhoneOTP(phone, token) {
        const { data, error } = await supabase.auth.verifyOtp({
            phone,
            token,
            type: 'sms'
        });
        if (error) throw error;
        return data;
    },

    /**
     * Destroys current session and logs out user profile.
     */
    async signOut() {
        const { error } = await supabase.auth.signOut();
        if (error) throw error;
    },

    /**
     * Evaluates security rules to ensure user has authenticated access.
     */
    async checkSession(redirectOnFailure = true) {
        const { data, error } = await supabase.auth.getSession();
        if (error) throw error;
        const session = data?.session || null;
        if (!session && redirectOnFailure) {
            const returnPath = getAllowedAuthPath(window.location.pathname);
            window.location.replace(buildLoginUrl(returnPath));
        }
        return session;
    },

    redirectToLogin(returnPath = window.location.pathname) {
        window.location.replace(buildLoginUrl(returnPath));
    }
};

// ==========================================
// 4. CENTRALIZED CLOUD STORAGE CONTROLLERS
// ==========================================

function resolveBucketName(bucketName, uploadType) {
    const normalizedBucket = (bucketName || '').toLowerCase();
    const normalizedType = (uploadType || '').toLowerCase();

    if (normalizedBucket === 'marketplace' || normalizedBucket === 'marketplaces' || normalizedBucket === 'products') {
        if (normalizedType === 'avatar') return 'avatars';
        if (normalizedType === 'cover') return 'covers';
        return 'products';
    }

    if (normalizedBucket === 'businesses' || normalizedBucket === 'business') return 'business';
    if (normalizedBucket === 'payments' || normalizedBucket === 'payment') return 'verification';
    if (normalizedBucket === 'avatar') return 'avatars';
    if (normalizedBucket === 'cover') return 'covers';
    if (normalizedBucket === 'news' || normalizedType === 'news_img') return 'news';

    return normalizedBucket;
}

export const storageAPI = {
    /**
     * Securely uploads validated file assets directly to Supabase storage buckets.
     * @param {File} file - Validated file.
     * @param {string} bucketName - Target bucket ('avatars', 'marketplace', 'businesses', 'payments', 'documents').
     * @param {string} uploadType - Rules mapping type.
     * @param {object} options - Optional upload configuration.
     * @param {boolean} options.fullResponse - When true, returns full metadata; otherwise returns the public URL string.
     * @param {function} options.onProgress - Optional progress callback.
     * @returns {Promise<string|object>} Public URL string by default, or metadata object when fullResponse is true.
     */
    async uploadFile(file, bucketName, uploadType, options = {}) {
        const { fullResponse = false, onProgress } = options;

        debugLog('Uploading file...');
        debugLog('Bucket:', bucketName);
        debugLog('Classification:', uploadType);

        // Enforce script-level guardrail before execution
        const validation = validateFile(file, uploadType);
        if (!validation.valid) {
            console.error('Upload validation failed:', validation.error);
            throw new Error(validation.error);
        }

        const session = await authAPI.checkSession(true);
        const fileExt = file.name.split('.').pop();
        const secureFileName = `${session.user.id}/${Date.now()}_${crypto.randomUUID()}.${fileExt}`;
        const resolvedBucketName = resolveBucketName(bucketName, uploadType);
        debugLog('Upload Path:', secureFileName);
        debugLog('Resolved bucket:', resolvedBucketName);

        if (typeof onProgress === 'function') {
            onProgress({ state: 'started', loaded: 0, total: file.size, percent: 0 });
        }

        const { data, error } = await supabase.storage
            .from(resolvedBucketName)
            .upload(secureFileName, file, {
                cacheControl: '3600',
                upsert: false
            });

        if (error) {
            console.error('Upload failed:', error);
            throw error;
        }

        const { data: { publicUrl } } = supabase.storage
            .from(resolvedBucketName)
            .getPublicUrl(data.path);

        if (typeof onProgress === 'function') {
            onProgress({ state: 'completed', loaded: file.size, total: file.size, percent: 100 });
        }

        debugLog('Upload Success');
        debugLog('Upload Path:', data.path);
        debugLog('Upload URL:', publicUrl);
        debugLog('Upload Bucket:', resolvedBucketName);

        const response = { publicUrl, path: data.path, bucket: resolvedBucketName };
        return fullResponse ? response : publicUrl;
    },


    /**
     * Remove a file from storage by bucket and path
     * @param {string} bucketName
     * @param {string} path
     */
    async removeFile(bucketName, path) {
        const resolvedBucketName = resolveBucketName(bucketName);
        if (!path) return;
        const { error } = await supabase.storage.from(resolvedBucketName).remove([path]);
        if (error) throw error;
        return true;
    }
};

const PROFILE_UPDATE_STORAGE_KEY = 'genius_malawi_profile_update';

/**
 * Broadcasts a lightweight profile payload to other windows/tabs.
 * @param {object} payload - Profile fields that changed.
 */
export function publishProfileUpdate(payload = {}) {
    if (typeof window === 'undefined' || !window.localStorage) return;

    const envelope = {
        id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        timestamp: Date.now(),
        payload
    };

    try {
        window.localStorage.setItem(PROFILE_UPDATE_STORAGE_KEY, JSON.stringify(envelope));
        window.dispatchEvent(new CustomEvent('profile-update', { detail: envelope }));
    } catch (err) {
        console.warn('Failed to publish profile update event:', err);
    }
}

/**
 * Subscribes to profile update broadcasts from other tabs or local events.
 * @param {function(object):void} callback
 * @returns {function():void} unsubscribe handler
 */
export function subscribeToProfileUpdates(callback) {
    if (typeof window === 'undefined') return () => {};

    const listener = (event) => {
        let payload = null;
        if (event.type === 'storage' && event.key === PROFILE_UPDATE_STORAGE_KEY && event.newValue) {
            try {
                const envelope = JSON.parse(event.newValue);
                payload = envelope?.payload || null;
            } catch (err) {
                console.warn('Unable to parse profile update storage event payload:', err);
            }
        } else if (event.type === 'profile-update' && event.detail) {
            payload = event.detail.payload || null;
        }

        if (!payload) return;
        callback(payload);
    };

    window.addEventListener('storage', listener);
    window.addEventListener('profile-update', listener);

    return () => {
        window.removeEventListener('storage', listener);
        window.removeEventListener('profile-update', listener);
    };
}
