// =====================================================================
// GENIUS MALAWI - MAIN APP CORE CONTROLLER
// Location: js/app.js
// Purpose: Synchronizes authentication, homepage navigation, accessibility,
//          responsive state, and the secure Super Admin access sequence.
// Dependencies: js/supabase.js
// =====================================================================

import { supabase, authAPI, buildLoginUrl } from './supabase.js';

document.addEventListener('DOMContentLoaded', async () => {
    // 1. Initial State Sync
    dismissSplashScreen();
    await synchronizeUserAuthState();
    initializeAccessibilityPreferences();
    initializeResponsiveState();
    
    // 2. Event Registrations
    setupHomepageNavigation();
    setupAdminConsoleTrigger();
    setupAccessibilityToggles();
    setupResponsiveListeners();
});

// ==========================================
// 1. SPLASH SCREEN TRANSITIONS
// ==========================================
function dismissSplashScreen() {
    const splash = document.getElementById('global-splash');
    if (splash) {
        // Smooth luxury fade-out sequence
        setTimeout(() => {
            splash.classList.add('hidden');
        }, 800); 
    }
}
function syncModalBodyLock() {
    const visibleModal = document.querySelector('.splash-screen:not(.hidden)');
    document.body.classList.toggle('modal-open', !!visibleModal);
}

function initializeResponsiveState() {
    const width = window.innerWidth;
    const height = window.innerHeight;
    const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
    const isLandscape = width >= height;
    const isFoldable = width >= 700 && width <= 1100 && height >= 600 && height <= 1100 && coarsePointer;

    let device = 'desktop';
    if (width < 480 || (coarsePointer && width < 900)) {
        device = 'mobile';
    } else if (width < 900) {
        device = 'tablet';
    } else if (width < 1280) {
        device = 'laptop';
    } else if (width < 1800) {
        device = 'desktop';
    } else {
        device = 'large-monitor';
    }

    document.documentElement.setAttribute('data-device', isFoldable ? 'foldable' : device);
    document.documentElement.setAttribute('data-orientation', isLandscape ? 'landscape' : 'portrait');
    document.documentElement.setAttribute('data-viewport-width', String(width));
    document.documentElement.setAttribute('data-viewport-height', String(height));
}

function setupResponsiveListeners() {
    const onViewportChange = () => initializeResponsiveState();

    window.addEventListener('resize', onViewportChange);
    window.addEventListener('orientationchange', onViewportChange);

    const orientationQuery = window.matchMedia('(orientation: landscape)');
    if (typeof orientationQuery.addEventListener === 'function') {
        orientationQuery.addEventListener('change', onViewportChange);
    } else if (typeof orientationQuery.addListener === 'function') {
        orientationQuery.addListener(onViewportChange);
    }
}
function setupHomepageNavigation() {
    const menuToggle = document.getElementById('home-menu-toggle');
    const navigation = document.getElementById('home-navigation');

    if (menuToggle && navigation) {
        menuToggle.addEventListener('click', () => {
            const isExpanded = menuToggle.getAttribute('aria-expanded') === 'true';
            menuToggle.setAttribute('aria-expanded', String(!isExpanded));
            navigation.classList.toggle('is-open', !isExpanded);
        });

        navigation.addEventListener('click', (event) => {
            if (event.target instanceof Element && event.target.closest('a')) {
                menuToggle.setAttribute('aria-expanded', 'false');
                navigation.classList.remove('is-open');
            }
        });
    }

    document.querySelectorAll('a[href*="pages/msofi-ai.html"]').forEach((link) => {
        link.addEventListener('click', async (event) => {
            event.preventDefault();
            const target = new URL(link.href, window.location.href);
            try {
                const session = await authAPI.checkSession(false);
                window.location.assign(session ? target.href : buildLoginUrl(target.pathname));
            } catch (error) {
                console.error('Unable to verify the Msofi AI session:', error);
                window.location.assign(buildLoginUrl(target.pathname));
            }
        });
    });
}

// ==========================================
// 2. AUTHENTICATION & PROFILE NAVBAR MANAGEMENT
// ==========================================
async function synchronizeUserAuthState() {
    const navAuthContainer = document.getElementById('nav-auth-container');
    if (!navAuthContainer) return;

    try {
        const { data, error } = await supabase.auth.getSession();
        if (error) throw error;
        
        const session = data ? data.session : null;

        if (session && session.user) {
            // Retrieve actual user Profile info
            const { data: profile, error: profileErr } = await supabase
                .from('profiles')
                .select('full_name, role')
                .eq('id', session.user.id)
                .single();

            if (profileErr) throw profileErr;

            if (profile) {
                const profileRole = typeof profile.role === 'string' ? profile.role : '';
                const fullName = typeof profile.full_name === 'string' ? profile.full_name : 'User';
                
                const isPremium = profileRole === 'premium_user' || profileRole === 'super_admin';
                const premiumBadge = isPremium 
                    ? `<span class="badge badge-premium" style="margin-left:8px;">PREMIUM</span>`
                    : '';

                // Inject signed-in navigation controls safely
                navAuthContainer.innerHTML = `
                    <div style="display:flex; align-items:center; gap:16px;">
                        <span style="font-size:14px; font-weight:500;">
                            Welcome, <span class="gold-text-gradient" style="font-weight:700;">${fullName}</span>${premiumBadge}
                        </span>
                        <a href="pages/profile.html" class="btn-secondary" style="padding: 8px 16px; font-size:12px;">My Account</a>
                        <button id="auth-signout-btn" class="btn-primary" style="padding: 8px 16px; font-size:12px; background:var(--heritage-red); color:#fff; box-shadow:none;">Sign Out</button>
                    </div>
                `;

                const signOutBtn = document.getElementById('auth-signout-btn');
                if (signOutBtn) {
                    signOutBtn.addEventListener('click', async () => {
                        try {
                            await authAPI.signOut();
                            window.location.reload();
                        } catch (signOutErr) {
                            console.error('Sign out error:', signOutErr.message);
                        }
                    });
                }
            }
        }
    } catch (err) {
        console.error('Error synchronizing active user auth profile:', err.message);
    }
}
// ==========================================
// 3. ACCESSIBILITY ARCHITECTURE CONTEXTS
// ==========================================
function initializeAccessibilityPreferences() {
    let currentContrast = 'false';
    let currentFontSize = 'medium';

    try {
        if (typeof localStorage !== 'undefined') {
            currentContrast = localStorage.getItem('access-high-contrast') || 'false';
            currentFontSize = localStorage.getItem('access-font-size') || 'medium';
        }
    } catch (storageErr) {
        console.warn('Storage warning: LocalStorage is inaccessible.', storageErr.message);
    }

    if (currentContrast === 'true') {
        document.documentElement.setAttribute('data-accessibility', 'high-contrast');
    } else {
        document.documentElement.removeAttribute('data-accessibility');
    }
    
    if (typeof currentFontSize === 'string') {
        document.documentElement.setAttribute('data-font-size', currentFontSize);
    }
}

function setupAccessibilityToggles() {
    const contrastToggle = document.getElementById('contrast-toggle');
    const fontToggle = document.getElementById('font-toggle');

    if (contrastToggle) {
        contrastToggle.addEventListener('click', () => {
            const currentAccessibility = document.documentElement.getAttribute('data-accessibility');
            const isContrast = typeof currentAccessibility === 'string' && currentAccessibility === 'high-contrast';
            
            try {
                if (isContrast) {
                    document.documentElement.removeAttribute('data-accessibility');
                    if (typeof localStorage !== 'undefined') {
                        localStorage.setItem('access-high-contrast', 'false');
                    }
                } else {
                    document.documentElement.setAttribute('data-accessibility', 'high-contrast');
                    if (typeof localStorage !== 'undefined') {
                        localStorage.setItem('access-high-contrast', 'true');
                    }
                }
            } catch (storageErr) {
                console.warn('Unable to write accessibility states to storage.', storageErr.message);
            }
        });
    }

    if (fontToggle) {
        const sizes = ['medium', 'large', 'xlarge'];
        fontToggle.addEventListener('click', () => {
            const currentAttr = document.documentElement.getAttribute('data-font-size');
            const current = typeof currentAttr === 'string' ? currentAttr : 'medium';
            
            const currentIndex = sizes.indexOf(current);
            const nextIndex = currentIndex !== -1 ? (currentIndex + 1) % sizes.length : 0;
            const nextSize = sizes[nextIndex];

            document.documentElement.setAttribute('data-font-size', nextSize);
            
            try {
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem('access-font-size', nextSize);
                }
            } catch (storageErr) {
                console.warn('Unable to write font preference states to storage.', storageErr.message);
            }
        });
    }
}

// 4. HIDDEN SECURE SUPER ADMIN LISTENER (CTRL + SHIFT + A FOR 10 SECS)
// ==========================================
function setupAdminConsoleTrigger() {
    let adminTimer = null;
    const activeKeys = new Set();
    const modal = document.getElementById('admin-login-modal');
    const closeModal = document.getElementById('close-admin-modal');
    const adminForm = document.getElementById('admin-auth-form');
    const openAdminBtn = document.getElementById('open-admin-modal-btn');

    if (!modal) return;

    const showAdminModal = () => {
        modal.classList.remove('hidden');
        syncModalBodyLock();
        const adminEmailInput = document.getElementById('admin-email');
        if (adminEmailInput) {
            adminEmailInput.focus();
        }
    };

    const hideAdminModal = () => {
        modal.classList.add('hidden');
        syncModalBodyLock();
        if (adminForm) {
            adminForm.reset();
        }
    };

    // Listeners tracking keys
    window.addEventListener('keydown', (e) => {
        if (e && typeof e.key === 'string') {
            const keyLower = e.key.toLowerCase();
            activeKeys.add(keyLower);
            
            if (activeKeys.has('control') && activeKeys.has('shift') && activeKeys.has('a')) {
                if (!adminTimer) {
                    adminTimer = setTimeout(() => {
                        showAdminModal();
                    }, 10000); // Strict 10,000 milliseconds hold threshold
                }
            }
        }
    });

    window.addEventListener('keyup', (e) => {
        if (e && typeof e.key === 'string') {
            const keyLower = e.key.toLowerCase();
            activeKeys.delete(keyLower);
            
            // Interrupt sequence if keys are released early
            if (!(activeKeys.has('control') && activeKeys.has('shift') && activeKeys.has('a'))) {
                if (adminTimer) {
                    clearTimeout(adminTimer);
                    adminTimer = null;
                }
            }
        }
    });

    if (openAdminBtn) {
        openAdminBtn.addEventListener('click', showAdminModal);
    }

    if (closeModal) {
        closeModal.addEventListener('click', hideAdminModal);
    }

    if (adminForm) {
        adminForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            
            const emailEl = document.getElementById('admin-email');
            const passwordEl = document.getElementById('admin-password');
            
            if (!emailEl || !passwordEl) {
                alert('Secure Terminal Error: Form structures are missing from workspace.');
                return;
            }

            const rawEmail = emailEl.value;
            const rawPassword = passwordEl.value;

            if (typeof rawEmail !== 'string' || typeof rawPassword !== 'string') {
                alert('Secure Terminal Error: Field variables are invalid.');
                return;
            }

            const email = rawEmail.trim();
            const password = rawPassword;

            if (email.length === 0 || password.length === 0) {
                alert('Secure Terminal Error: Missing required credentials.');
                return;
            }

            try {
                const { data, error } = await supabase.auth.signInWithPassword({ email, password });
                if (error) throw error;

                if (data && data.user) {
                    // Validate admin authorization claim
                    const { data: profile, error: profileErr } = await supabase
                        .from('profiles')
                        .select('role')
                        .eq('id', data.user.id)
                        .single();

                    if (profileErr) throw profileErr;

                    if (!profile || profile.role !== 'super_admin') {
                        await authAPI.signOut();
                        throw new Error('Access Denied: You do not possess Super Admin privileges.');
                    }

                    // Redirect directly to the secure dashboard
                    window.location.href = 'admin/dashboard.html';
                }
            } catch (err) {
                alert(err.message);
            }
        });
    }
}
