// =====================================================================
// GENIUS MALAWI - REGISTRATION PORTAL JS CONTROLLER
// Location: js/register.js
// Purpose: Orchestrates splash screen dismissal, registration form validation,
//          pre-signup referral code verification, profile updates, and social sign-ups.
// Dependencies: js/supabase.js
// =====================================================================

import { supabase, authAPI, getAuthRedirectPath } from './supabase.js';

document.addEventListener('DOMContentLoaded', async () => {
    dismissSplashLoader();
    setupRegistrationForm();
    setupSSOButtons();
    setupPasswordVisibility();
    preserveReturnDestination();

    try {
        const { data, error } = await supabase.auth.getSession();
        if (error) throw error;
        if (data?.session) window.location.replace(getAuthRedirectPath());
    } catch (error) {
        displayAlert(error.message || 'Unable to verify your sign-in session. Please try again.');
    }
});

// ==========================================
// 1. SPLASH LOAD HANDLER
// ==========================================
function dismissSplashLoader() {
    const splash = document.getElementById('register-splash');
    if (splash) {
        setTimeout(() => {
            splash.classList.add('hidden');
        }, 500);
    }
}

// ==========================================
// 2. HELPER: CENTRAL ALERT BOX
// ==========================================
function displayAlert(message, type = 'error') {
    const alertBox = document.getElementById('register-alert');
    if (!alertBox) return;

    alertBox.textContent = message;
    alertBox.style.display = 'block';

    if (type === 'error') {
        alertBox.style.backgroundColor = 'rgba(226, 28, 38, 0.15)';
        alertBox.style.color = 'var(--heritage-red)';
        alertBox.style.border = '1px solid rgba(226, 28, 38, 0.3)';
    } else {
        alertBox.style.backgroundColor = 'rgba(0, 169, 92, 0.15)';
        alertBox.style.color = 'var(--heritage-green)';
        alertBox.style.border = '1px solid rgba(0, 169, 92, 0.3)';
    }
}

function clearAlert() {
    const alertBox = document.getElementById('register-alert');
    if (alertBox) {
        alertBox.style.display = 'none';
        alertBox.textContent = '';
    }
}

// ==========================================
// 3. REGISTRATION PIPELINE
// ==========================================
function setupRegistrationForm() {
    const form = document.getElementById('register-form');
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearAlert();

        const fullName = document.getElementById('reg-fullname').value.trim();
        const email = document.getElementById('reg-email').value.trim();
        const phone = document.getElementById('reg-phone').value.trim();
        const password = document.getElementById('reg-password').value;
        const referralInput = document.getElementById('reg-referral').value.trim();

        // Client-side validations
        if (password.length < 6) {
            displayAlert('Password must be at least 6 characters in length.');
            return;
        }

        if (phone && (!phone.startsWith('+265') || phone.length < 12)) {
            displayAlert('Phone formatting constraint: Must begin with international country code (+265).');
            return;
        }

        try {
            if (referralInput) {
                const { data: validReferral, error: referralError } = await supabase.rpc(
                    'is_valid_referral_code',
                    { p_code: referralInput.toUpperCase() }
                );
                if (referralError) throw referralError;
                if (!validReferral) {
                    displayAlert('Invalid Referral: The provided referral code does not match any active user.');
                    return;
                }
            }

            const signUpResponse = await authAPI.signUp(email, password, fullName, {
                phone: phone || null,
                referral_code: referralInput ? referralInput.toUpperCase() : null
            });

            if (!signUpResponse?.user) {
                throw new Error('An unexpected registration failure occurred.');
            }

            if (signUpResponse.session) {
                window.location.replace(getAuthRedirectPath());
                return;
            }

            displayAlert('Account created. Check your email to confirm your address, then sign in to continue.', 'success');

        } catch (error) {
            displayAlert(error.message || 'An error occurred during account creation. Please try again.');
        }
    });
}

// ==========================================
// 4. SOCIAL REGISTRATION (SSO) BINDINGS
// ==========================================
function setupSSOButtons() {
    const googleBtn = document.getElementById('sso-reg-google');
    const facebookBtn = document.getElementById('sso-reg-facebook');

    if (googleBtn) {
        googleBtn.addEventListener('click', async () => {
            clearAlert();
            try {
                await authAPI.signInWithGoogle();
            } catch (error) {
                displayAlert(error.message || 'Google signup initialization failed.');
            }
        });
    }

    if (facebookBtn) {
        facebookBtn.addEventListener('click', async () => {
            clearAlert();
            try {
                await authAPI.signInWithFacebook();
            } catch (error) {
                displayAlert(error.message || 'Facebook signup initialization failed.');
            }
        });
    }
}

function setupPasswordVisibility() {
    document.querySelectorAll('[data-password-toggle]').forEach((toggle) => {
        toggle.addEventListener('click', () => {
            const input = document.getElementById(toggle.dataset.passwordToggle);
            if (!(input instanceof HTMLInputElement)) return;
            const showPassword = input.type === 'password';
            input.type = showPassword ? 'text' : 'password';
            toggle.textContent = showPassword ? 'Hide' : 'Show';
            toggle.setAttribute('aria-label', `${showPassword ? 'Hide' : 'Show'} password`);
            toggle.setAttribute('aria-pressed', String(showPassword));
        });
    });
}

function preserveReturnDestination() {
    if (!new URLSearchParams(window.location.search).has('next')) return;
    document.querySelectorAll('[data-preserve-next]').forEach((link) => {
        const target = new URL(link.href, window.location.href);
        target.searchParams.set('next', getAuthRedirectPath());
        link.href = target.toString();
    });
}