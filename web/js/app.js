import { api, fmtTime, h, icon, isAdmin, recordError, sb, store, timeAgo, toast, VOICES, voiceFor, voiceName, SECTIONS, DEFAULT_VOICE_ID, EDITIONS, defaultEdition, detectEditionFromIp } from './api.js';
import { initNetwork, isOffline, isSlow, noteOk, noteSlow, timeoutFor } from './network.js';
import { getDefaultCover, Player, posKeyFor, safeExternalUrl } from './player.js';
import { Landing } from './landing.js';
import { WelcomeSheet, DeleteAccountSheet, enablePush, installMode, isIOS, isInstalled, onInstallChange, promptInstall, pushSupported, requestNotificationPermission, wireSheet } from './sheets.js';
import { SourcesPage } from './pages/sources.js';
import { SettingsPage } from './pages/settings.js';
import { AdminPage } from './pages/admin.js';
import { buildBriefing as buildPackBriefing, buildCatchUpBriefing, formatGeneratedPeriod, isSpecialSegmentId, READY_KEY, storyKey, titlesMatch } from './storypack.js';
export { formatGeneratedPeriod };
import { applyPhotoMode } from './design.js';
import {
  buildFallbackPoll,
  buildSpeedCheckQuiz,
  computeStreak,
  dismissTopicSkipSuggestion,
  getListenHistory,
  getSavedStories,
  getStoredPollVote,
  getTopicSkipSuggestion,
  getVoterHash,
  isStorySaved,
  mergeLocalVote,
  missedDayCount,
  recordListenDay,
  recordTopicSkip,
  resolveDeeperPoints,
  toggleSavedStory,
} from './engagement.js';

import { FEATURES, APP_VERSION, GOOGLE_CLIENT_ID, SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '../config.js';

function syncNativeAlertsConfig(edition = null) {
  try {
    if (typeof window === 'undefined' || !window.HarkNative?.setMorningAlertsConfig) return;
    const ed = edition || store.get('edition', null) || defaultEdition();
    window.HarkNative.setMorningAlertsConfig(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, ed);
  } catch { /* ignore native bridge errors */ }
}

// Native Android / Capacitor shell safe-area and status bar initialization
if (typeof window !== 'undefined' && (window.HarkNative || window.Capacitor?.isNativePlatform?.())) {
  document.documentElement.classList.add('native-shell');
  try {
    const top = window.HarkNative?.getSafeAreaTop?.();
    if (typeof top === 'number' && top > 0) {
      document.documentElement.style.setProperty('--safe-area-inset-top', `${top}px`);
    }
    const bottom = window.HarkNative?.getSafeAreaBottom?.();
    if (typeof bottom === 'number' && bottom > 0) {
      document.documentElement.style.setProperty('--safe-area-inset-bottom', `${bottom}px`);
    }
    const curTh = document.documentElement.dataset.theme || localStorage.getItem('mb-theme') || 'light';
    window.HarkNative?.setStatusBarTheme?.(curTh);
  } catch (e) {
    console.warn('[app] error reading native safe areas:', e);
  }
}

const state = {
  briefing: null,
  briefingLoading: true,
  profile: null,
  status: null,
  archiveDates: [],
  reported: new Set(store.get('reported', [])),
  mode: 'podcast',
  edition: store.get('edition', defaultEdition()),
  lengthPreset: store.get('length-preset', 'full'),
  selectedDate: null,
  packContext: null,
  pollResultsCache: {},
  allStoriesTab: 'today',
  activeTopicFilter: null,
};

const $ = (id) => document.getElementById(id);

export function trackEvent(name, params = {}) {
  try {
    if (typeof window !== 'undefined' && typeof window.gtag === 'function') {
      window.gtag('event', name, params);
    }
  } catch { /* ignore analytics errors */ }
}
window.trackEvent = trackEvent;

const player = new Player();
window.player = player;
window.state = state;
window.switchTab = switchTab;
let sourcesPage = null;
let settingsPage = null;
let adminPage = null;
let currentTab = 'today';
const welcome = new WelcomeSheet({
  onDone: async () => { try { state.profile = await api.profile(); } catch { /* keep the old one */ } syncAdminTab(); renderHeader(); },
});

/** The admin tab shows for the admin account. The worker and the database check it again. */
function syncAdminTab() {
  const tab = $('adminTab');
  if (tab) tab.classList.toggle('hidden', !isAdmin(state.profile));
}
window.syncAdminTab = syncAdminTab;

/* ------------------------------------------------------------------ header */
function getBrowserInstallInfo() {
  if (isInstalled() || window.HarkNative) {
    return { installed: true, label: 'Install App', sub: 'Installed ✓', steps: [] };
  }
  const mode = installMode();
  if (mode === 'prompt') {
    return { installed: false, mode: 'prompt', label: 'Install App', sub: 'One-tap install', steps: [] };
  }
  const ua = navigator.userAgent || '';
  if (isIOS()) {
    return {
      installed: false,
      mode: 'sheet',
      label: 'Install App',
      sub: 'Add to Home Screen',
      steps: [
        'Tap <strong>Share</strong> <svg class="inline-icon" aria-hidden="true"><use href="#i-share"/></svg> in the browser toolbar.',
        'Scroll down and tap <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.',
        'Open <strong>Hark Daily</strong> from your Home Screen for full-screen playback and morning notifications.',
      ],
    };
  }
  if (/Android/i.test(ua)) {
    return {
      installed: false,
      mode: 'sheet',
      label: 'Install App',
      sub: 'Add to Home Screen',
      steps: [
        'Tap the browser menu <strong>⋮</strong> in the top-right corner.',
        'Tap <strong>Install app</strong> or <strong>Add to Home screen</strong>.',
        'Open <strong>Hark Daily</strong> from your Home screen.',
      ],
    };
  }
  if (/^((?!chrome|chromium|android|edg).)*safari/i.test(ua)) {
    return {
      installed: false,
      mode: 'sheet',
      label: 'Install App',
      sub: 'Safari · Add to Dock',
      steps: [
        'In the macOS menu bar at the top of your screen, click <strong>File</strong> (or the <strong>Share</strong> button in the Safari toolbar).',
        'Choose <strong>Add to Dock…</strong> and click <strong>Add</strong>.',
        'Launch <strong>Hark Daily</strong> anytime directly from your Mac Dock.',
      ],
    };
  }
  if (/Edg\//i.test(ua) || /Chrome\//i.test(ua)) {
    const browserName = /Edg\//i.test(ua) ? 'Edge' : 'Chrome';
    return {
      installed: false,
      mode: 'sheet',
      label: 'Install App',
      sub: `${browserName} · Install`,
      steps: [
        `Click the <strong>Install Hark Daily</strong> icon on the right side of the ${browserName} address bar (or open the <strong>⋮</strong> menu).`,
        `Choose <strong>Install Hark Daily</strong> (or <strong>Cast, save, and share → Install page as app</strong>).`,
        'Launch <strong>Hark Daily</strong> as a standalone desktop app.',
      ],
    };
  }
  return {
    installed: false,
    mode: 'sheet',
    label: 'Install App',
    sub: 'Add to device',
    steps: [
      'Open your browser menu in the toolbar.',
      'Choose <strong>Install App</strong> or <strong>Add to Home Screen</strong>.',
      'Open <strong>Hark Daily</strong> from your home screen or launcher.',
    ],
  };
}

function syncInstallBtn() {
  $('installBtn')?.classList.toggle('hidden', !installMode());
  updateMenuDrawer();
}

async function install() {
  const info = getBrowserInstallInfo();
  if (info.installed) {
    toast('Hark Daily is already installed on this device ✓');
    return;
  }
  if (installMode() === 'prompt') {
    if (await promptInstall()) {
      toast('Installed. Next time, open Hark Daily from your home screen.');
      updateMenuDrawer();
    }
    return;
  }
  const listEl = $('installStepsList');
  if (listEl && info.steps?.length) {
    listEl.innerHTML = info.steps.map((s) => `<li>${s}</li>`).join('');
  }
  $('menuDrawer')?.classList.add('hidden');
  $('installSheet')?.showModal();
}

function syncThemeIcon() {
  $('themeToggle')?.querySelector('use')?.setAttribute('href', currentTheme() === 'dark' ? '#i-sun' : '#i-moon');
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('mb-theme', theme); } catch { /* ignore */ }
  try { window.HarkNative?.setStatusBarTheme?.(theme); } catch { /* ignore */ }
  syncThemeIcon();
}

function currentTheme() {
  return document.documentElement.dataset.theme || 'light';
}

const WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
/** "12 stories, six minutes. Light drizzle, high 21°." */
function summaryLine(b) {
  const n = b.stories.length;
  const minutes = Math.max(1, Math.round(b.duration / 60));
  const m = WORDS[minutes - 1] || String(minutes);
  let line = `${n === 1 ? '1 story' : `${n} stories`}, ${m} minute${minutes === 1 ? '' : 's'}.`;
  if (b.weather && b.weather.conditions) line += ` ${b.weather.conditions[0].toUpperCase()}${b.weather.conditions.slice(1)}, high ${b.weather.high}°.`;
  return line;
}

export function formatFreshnessDate(dateStr) {
  let d;
  if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const [y, m, day] = dateStr.split('-').map(Number);
    d = new Date(y, m - 1, day);
  } else {
    d = new Date();
  }
  const wd = d.toLocaleDateString('en-US', { weekday: 'short' });
  const mon = d.toLocaleDateString('en-US', { month: 'short' });
  const num = d.getDate();
  const sfx = (num % 10 === 1 && num !== 11) ? 'st'
            : (num % 10 === 2 && num !== 12) ? 'nd'
            : (num % 10 === 3 && num !== 13) ? 'rd'
            : 'th';
  return `${wd} ${mon} ${num}${sfx}`;
}

function renderHeader() {
  const now = new Date();
  const wd = now.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase();
  const mon = now.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();

  // Time-based greeting with user's name
  const hr = now.getHours();
  const baseGreeting = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
  const name = state.profile?.settings?.name || '';
  const greetingEl = $('greeting');
  if (greetingEl) {
    greetingEl.textContent = name.trim() ? `${baseGreeting}, ${name.trim()}` : baseGreeting;
  }
  const lgGreeting = $('lgGreeting');
  if (lgGreeting) lgGreeting.textContent = baseGreeting;

  // Status text chip
  const b = state.briefing;
  const statusChip = $('statusChip');
  const statusText = $('statusText');
  if (statusText) {
    if (b) {
      const minutes = Math.max(1, Math.round((b.duration || 0) / 60));
      const w = b.weather;
      statusText.textContent = w ? `${w.city} ${w.now}° · ${b.stories.length} stories` : `${b.stories.length} stories · ${minutes}m`;
      if (statusChip) statusChip.classList.remove('hidden');
    } else {
      statusText.textContent = 'Curating';
    }
  }

  // Weather chip (safely guarded)
  const wxChip = $('wxChip');
  if (wxChip) {
    const w = b?.weather;
    wxChip.textContent = w ? `${w.city} ${w.now}°` : '';
  }

  // Active narrator chip & preview
  const isPodcast = activeMode() === 'podcast';
  const activeVoiceId = b?.voice?.id || state.profile?.settings?.voice || DEFAULT_VOICE_ID;
  const activeVoice = voiceFor(activeVoiceId);
  const nName = $('narratorName');
  if (nName) nName.textContent = isPodcast && b?.voice?.name ? b.voice.name : activeVoice.name;
  const nDesc = $('narratorDesc');
  if (nDesc) nDesc.textContent = isPodcast ? 'Podcast co-hosts' : (activeVoice.style || activeVoice.desc);
  const narrBy = $('narratedBy');
  if (narrBy) {
    if (isPodcast) {
      narrBy.textContent = `Voiced by ${b?.voice?.name || 'co-hosts'} · Daily podcast discussion`;
    } else if (b?.voice?.isFallback && b?.voice?.requested) {
      narrBy.textContent = `Narrated by ${activeVoice.name} (${voiceName(b.voice.requested)} unrecorded) · ${activeVoice.style || activeVoice.desc}`;
    } else {
      narrBy.textContent = `Narrated by ${activeVoice.name} · ${activeVoice.style || activeVoice.desc}`;
    }
  }
  const heroNarrName = $('heroNarratorName');
  if (heroNarrName) heroNarrName.textContent = b?.voice?.name || activeVoice.name;

  const heroNarrBtn = $('heroNarratorBtn');
  const narrChip = $('narratorChip');
  if (isPodcast) {
    heroNarrBtn?.classList.add('is-podcast-locked');
    heroNarrBtn?.setAttribute('aria-label', `${b?.voice?.name || 'Co-hosts'} (locked in Podcast mode)`);
    heroNarrBtn?.setAttribute('title', 'Podcast mode uses pre-selected co-hosts. Switch to Full Brief to change narrator.');
    narrChip?.classList.add('is-podcast-locked');
    narrChip?.setAttribute('title', 'Podcast mode uses pre-selected co-hosts. Switch to Full Brief to change narrator.');
  } else {
    heroNarrBtn?.classList.remove('is-podcast-locked');
    heroNarrBtn?.setAttribute('aria-label', 'Change narrator');
    heroNarrBtn?.setAttribute('title', 'Change narrator');
    narrChip?.classList.remove('is-podcast-locked');
    narrChip?.setAttribute('title', 'Change narrator');
  }

  // Avatar and Sign In controls for guest vs signed-in
  const isGuest = !state.profile;
  const topbarSignInBtn = $('topbarSignInBtn');
  if (topbarSignInBtn) {
    topbarSignInBtn.classList.toggle('hidden', !isGuest);
  }
  const avatarBtn = $('avatarBtn');
  if (avatarBtn) {
    avatarBtn.classList.toggle('hidden', isGuest);
  }
  const syncLabel = $('syncLabel');
  if (syncLabel) {
    syncLabel.textContent = isGuest ? 'Guest mode' : 'Synced';
  }

  const genInfo = formatGeneratedPeriod(b?.date || state.selectedDate);

  // Move audio briefing date info to hamburger menu drawer
  const menuDate = $('menuDrawerDateText');
  if (menuDate) {
    const day = now.getDate();
    const prefix = genInfo.shortText ? genInfo.shortText.toUpperCase() : 'FRESH TODAY';
    menuDate.textContent = `${prefix} · ${wd} ${day} ${mon}`;
  }

  const genPeriodEl = $('cleanGeneratedPeriod');
  if (genPeriodEl) {
    const staleVal = String(Boolean(genInfo.isStale));
    genPeriodEl.textContent = genInfo.text || '';
    if (genPeriodEl.dataset) genPeriodEl.dataset.stale = staleVal;
    genPeriodEl.setAttribute?.('data-stale', staleVal);
    genPeriodEl.classList.toggle('hidden', !genInfo.text);
  }
  const menuMeta = $('menuDrawerMetaText');
  if (menuMeta) {
    if (b) {
      const minutes = Math.max(1, Math.round((b.duration || 0) / 60));
      menuMeta.textContent = `${b.stories?.length || 0} stories · ${minutes}m · Updated at sunrise`;
    } else {
      menuMeta.textContent = 'Voiced at sunrise · Updated daily';
    }
  }
  const menuTodayVal = $('menuTodayVal');
  if (menuTodayVal && b) {
    const minutes = Math.max(1, Math.round((b.duration || 0) / 60));
    menuTodayVal.textContent = `${b.stories?.length || 0} stories · ${minutes}m`;
  }

  // Avatar initial
  const avInitial = $('avatarInitial');
  if (avInitial) {
    const raw = name || state.profile?.email || '';
    if (raw.trim()) avInitial.textContent = raw.trim()[0].toUpperCase();
  }

  const bTitle = $('briefTitle');
  if (bTitle) {
    bTitle.textContent = isPodcast ? 'Daily News Podcast' : 'Daily News Narration';
  }

  const sub = $('screenSubtitle');
  if (sub) {
    if (isPodcast) {
      const storyCount = b?.stories?.length || 23;
      const mins = Math.max(1, Math.round((b?.duration || 540) / 60));
      sub.textContent = `${storyCount} stories, ${mins} min · Voiced by AI Duo (Vatzy & Mina) · Listen anywhere`;
    } else {
      const baseSummary = b ? summaryLine(b) : 'Your news, read aloud each morning.';
      sub.textContent = b ? `${baseSummary} · Read by ${activeVoice.name}` : baseSummary;
    }
  }

  const tag = $('freshnessTag');
  if (tag) {
    const bDate = b?.date;
    const formatted = formatFreshnessDate(bDate);
    const todayStr = new Date().toLocaleDateString('en-CA');
    const isToday = Boolean(bDate && bDate === todayStr);
    tag.textContent = isToday ? `Fresh today · ${wd} ${now.getDate()} ${mon}` : `Archived · ${formatted}`;
    tag.className = 'freshness-tag' + (isToday ? ' fresh' : ' stale');
    tag.title = isToday ? "Today's new episode" : `Archived episode from ${formatted}`;
  }

  const dateOverline = $('dateOverline');
  if (dateOverline) {
    dateOverline.textContent = '';
    dateOverline.classList.add('hidden');
  }
  updateMenuDrawer();
}

/* ------------------------------------------------------------------ notice */
/** Sleek, compact status bar when today's brief isn't ready or is loading. */
function renderNotice() {
  const box = $('notice');
  if (!box) return;
  if (state.briefingLoading) {
    box.replaceChildren(h('div', { class: 'glass notice-compact loading-card', role: 'status' },
      h('span', { class: 'spinner', 'aria-hidden': 'true' }),
      h('span', { class: 'notice-text' }, "Checking for today’s episode…")));
    return;
  }
  if (!state.briefing) {
    box.replaceChildren(h('div', { class: 'glass notice-compact', role: 'status' },
      h('span', { class: 'notice-badge' }, 'SCHEDULED'),
      h('span', { class: 'notice-text' }, "Today’s episode is recorded daily at sunrise. Check back shortly.")));
    return;
  }
  if (state.briefing.fresh === false) {
    box.replaceChildren(h('div', { class: 'glass notice-compact', role: 'status' },
      h('span', { class: 'notice-badge' }, 'ARCHIVED'),
      h('span', { class: 'notice-text' }, `Playing latest from ${chipLabel(state.briefing.date)} · Today's brief arrives before sunrise`)));
    return;
  }
  if (state.briefing.voice?.isFallback && state.briefing.voice?.requested) {
    const reqName = voiceName(state.briefing.voice.requested);
    box.replaceChildren(h('div', { class: 'glass notice-compact', role: 'status' },
      h('span', { class: 'notice-badge' }, 'VOICE NOTE'),
      h('span', { class: 'notice-text' }, `${reqName} is not yet voiced for ${chipLabel(state.briefing.date)} · Narrated by ${state.briefing.voice.name}`)));
    return;
  }
  box.replaceChildren();
}

/* ------------------------------------------------------------- guest & auth */
let gisRawNonce = null;

export function isNativeOrWebView() {
  if (typeof window === 'undefined') return false;
  if (window.HarkNative?.isNativeShell?.() || window.HarkNative) return true;
  if (window.Capacitor?.isNativePlatform?.() || window.Capacitor) return true;
  const ua = navigator?.userAgent || '';
  if (/;\s*wv\)/i.test(ua) || (ua.includes('Android') && ua.includes('Version/'))) return true;
  return false;
}

function ensureGisLoaded(timeoutMs = 5000) {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
  return new Promise((resolve) => {
    let script = document.querySelector('script[src*="accounts.google.com/gsi/client"]');
    if (!script) {
      script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
    const start = Date.now();
    const timer = setInterval(() => {
      if (window.google?.accounts?.id) {
        clearInterval(timer);
        resolve(window.google.accounts.id);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        resolve(null);
      }
    }, 50);
  });
}

async function setupGoogleIdentityServices() {
  const container = $('googleBtnContainer');
  const fallbackBtn = $('googleBtn');

  // Google Identity Services (GIS) Web SDK is explicitly blocked by Google inside embedded WebViews.
  // In native Android APK / WebViews, preserve the native Chrome Custom Tabs OAuth flow.
  if (isNativeOrWebView()) {
    if (container) {
      container.classList.add('hidden');
      container.innerHTML = '';
    }
    if (fallbackBtn) fallbackBtn.classList.remove('hidden');
    return;
  }

  if (!container) return;

  if (!GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID.includes('your-google-client-id') || GOOGLE_CLIENT_ID.includes('YOUR_CLIENT_ID')) {
    if (container) container.classList.add('hidden');
    if (fallbackBtn) fallbackBtn.classList.remove('hidden');
    return;
  }

  try {
    const gis = await ensureGisLoaded();
    if (!gis || !window.google?.accounts?.id) {
      if (container) container.classList.add('hidden');
      if (fallbackBtn) fallbackBtn.classList.remove('hidden');
      return;
    }

    // Step 4: Cryptographic SHA-256 nonce generator via Web Crypto API
    gisRawNonce = api.generateRawNonce();
    const hashedNonce = await api.hashNonce(gisRawNonce);

    // Step 5: Configure google.accounts.id.initialize with use_fedcm_for_prompt and popup ux_mode
    window.google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      callback: async (response) => {
        const errEl = $('loginError');
        if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
        try {
          if (fallbackBtn) fallbackBtn.disabled = true;
          const lbl = $('googleLabel');
          if (lbl) lbl.textContent = 'Signing in…';
          // Pass original unhashed raw nonce to Supabase signInWithIdToken
          await api.signInWithGoogleIdToken(response.credential, gisRawNonce);
          closeSignIn();
          await enterApp();
        } catch (err) {
          const msg = err?.message || 'Google sign-in failed';
          if (errEl) {
            errEl.textContent = /provider is not enabled|unsupported provider/i.test(msg)
              ? 'Google sign-in is not switched on yet. Use email instead.' : msg;
            errEl.classList.remove('hidden');
          }
          if (fallbackBtn) fallbackBtn.disabled = false;
          const lbl = $('googleLabel');
          if (lbl) lbl.textContent = 'Continue with Google';
          setupGoogleIdentityServices();
        }
      },
      nonce: hashedNonce,
      use_fedcm_for_prompt: true,
      ux_mode: 'popup',
      auto_select: false,
    });

    // Step 6: Render GIS button in container matching UI theme
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark'
      || (!document.documentElement.getAttribute('data-theme') && window.matchMedia?.('(prefers-color-scheme: dark)').matches);

    container.innerHTML = '';
    window.google.accounts.id.renderButton(container, {
      type: 'standard',
      theme: isDark ? 'filled_black' : 'outline',
      size: 'large',
      text: 'continue_with',
      shape: 'pill',
      logo_alignment: 'left',
      width: Math.min(300, container.offsetWidth || 280),
    });

    container.classList.remove('hidden');
    if (fallbackBtn) fallbackBtn.classList.add('hidden');
  } catch (err) {
    console.warn('[GIS] Failed to initialize Google Identity Services:', err);
    if (container) container.classList.add('hidden');
    if (fallbackBtn) fallbackBtn.classList.remove('hidden');
  }
}
window.setupGoogleIdentityServices = setupGoogleIdentityServices;

function openSignIn(reason = 'default') {
  const modal = $('signin');
  if (!modal) return;
  modal.classList.remove('hidden');
  const errEl = $('loginError');
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  const title = $('signinTitle');
  const hint = $('loginHint');
  if (title) {
    title.textContent = reason === 'push'
      ? 'Connect for notifications'
      : reason === 'feedback'
        ? 'Sign in to send feedback'
        : 'Sign in to Hark Daily';
  }
  if (hint) {
    hint.textContent = reason === 'push'
      ? 'Sign in once to get a ping when the new episode is out.'
      : reason === 'feedback'
        ? 'Sign in to share ideas or report issues directly to our team.'
        : 'Sign in to sync your preferences and sources across your devices and the Android app.';
  }
  $('providerStep')?.classList.remove('hidden');
  $('emailForm')?.classList.add('hidden');
  $('sentStep')?.classList.add('hidden');

  if (!isNativeOrWebView()) {
    setupGoogleIdentityServices().then(() => {
      if (GOOGLE_CLIENT_ID && !GOOGLE_CLIENT_ID.includes('YOUR_CLIENT_ID') && !GOOGLE_CLIENT_ID.includes('your-google-client-id')) {
        window.google?.accounts?.id?.prompt?.((notification) => {
          if (notification?.isNotDisplayed?.()) {
            console.info('[GIS] One Tap not displayed:', notification.getNotDisplayedReason?.());
          } else if (notification?.isSkippedMoment?.()) {
            console.info('[GIS] One Tap skipped:', notification.getSkippedReason?.());
          }
        });
      }
    }).catch(() => {});
  } else {
    setupGoogleIdentityServices();
  }
}

export function closeSignIn() {
  const modal = $('signin');
  if (modal) modal.classList.add('hidden');
  const btn = $('googleBtn');
  if (btn) btn.disabled = false;
  const lbl = $('googleLabel');
  if (lbl) lbl.textContent = 'Continue with Google';
}
window.openSignIn = openSignIn;
window.closeSignIn = closeSignIn;

function renderGuestBanner() {
  const banner = $('guestBanner');
  if (!banner) return;
  const isGuest = !state.profile;
  const dismissed = localStorage.getItem('mb-guest-banner-dismissed') === 'true';

  const nativeGranted = window.HarkNative && window.HarkNative.hasNotificationPermission();
  const webGranted = typeof Notification !== 'undefined' && Notification.permission === 'granted';
  const granted = Boolean(nativeGranted || webGranted);

  if (!isGuest || dismissed || granted) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');

  // Push status on banner button
  const pushBtn = $('bannerPushBtn');
  if (pushBtn) {
    const span = pushBtn.querySelector('span');
    if (span) span.textContent = 'Enable notifications';
    pushBtn.classList.remove('glass-btn');
  }

  // Install button visibility
  const installBtn = $('bannerInstallBtn');
  if (installBtn) {
    installBtn.classList.toggle('hidden', Boolean(window.HarkNative) || !installMode());
  }
}

/* -------------------------------------------------------------------- hero */
/** Podcast needs the front-end switch (config.js) and the server flag (app_status) both on. */
function podcastOn() {
  return FEATURES.podcast && state.status?.podcast?.enabled !== false;
}

/** The edition to build: defaults to Podcast when available, falls back to Full. */
function activeMode() {
  if (state.mode === 'rapid') return FEATURES.rapid ? 'rapid' : (podcastOn() ? 'podcast' : 'full');
  return podcastOn() ? 'podcast' : 'full';
}

function syncModePicker() {
  const fullBtn = $('modeFullBtn');
  const rapidBtn = $('modeRapidBtn');
  const podcastBtn = $('modePodcastBtn');
  const hero = $('hero');
  const mode = activeMode();
  const isRapid = mode === 'rapid';

  rapidBtn?.classList.toggle('hidden', !FEATURES.rapid);
  podcastBtn?.classList.toggle('hidden', !podcastOn());
  // A single edition needs no switcher.
  $('briefModeBar')?.classList.toggle('hidden', !FEATURES.rapid && !podcastOn());
  for (const [btn, key] of [[podcastBtn, 'podcast'], [fullBtn, 'full'], [rapidBtn, 'rapid']]) {
    if (!btn) continue;
    btn.classList.toggle('on', mode === key);
    btn.setAttribute('aria-checked', String(mode === key));
  }
  if (hero) {
    hero.classList.toggle('is-rapid', isRapid);
  }

  // Update Clean Player format switcher
  const cleanPodcast = $('cleanFormatPodcast');
  const cleanFull = $('cleanFormatFull');
  if (cleanPodcast) cleanPodcast.classList.toggle('active', mode === 'podcast');
  if (cleanFull) cleanFull.classList.toggle('active', mode !== 'podcast');
  const cleanEst = $('cleanBriefEst');
  if (cleanEst && state.briefing?.duration) {
    cleanEst.textContent = `${Math.round(state.briefing.duration / 60)} min`;
  }
}

function setBriefingMode(mode) {
  if (state.mode === mode) return;
  clearDeepLink();
  state.mode = mode;
  store.set('brief-mode', mode);
  syncModePicker();
  $('podcastVoiceBanner')?.classList.add('hidden');
  trackEvent('select_content', { content_type: 'briefing_mode', item_id: mode });

  if (state.packContext) {
    const { rows, settings, date, notes, fresh, podcastClips } = state.packContext;
    const targetInfo = getTargetStoryInfo();
    const briefing = buildPackBriefing(rows, settings, {
      date,
      voice: resolvePackVoice(rows, podcastClips, settings, targetInfo),
      notes,
      mode: activeMode(),
      podcastClips,
      targetStory: targetInfo.story,
      targetTitle: targetInfo.title,
      targetAudio: targetInfo.audio,
      targetSource: targetInfo.source,
      targetDur: targetInfo.dur,
      targetHash: targetInfo.hash,
      targetImage: targetInfo.image,
      targetScript: targetInfo.script,
      edition: state.edition,
      lengthPreset: state.lengthPreset || 'full',
      stings: true,
      dailyPoll: state.packContext?.dailyPoll || null,
    });
    if (briefing) {
      briefing.fresh = fresh;
      const wasPlaying = player.isPlaying;
      state.briefing = briefing;
      displayBriefing();
      if (wasPlaying) {
        player.audio.play().catch(() => {});
      }
      if (briefing.podcastFallback) toast("Podcast isn't ready today, so here's the full brief.");
      else toast(mode === 'rapid' ? 'Rapid Fire active · Top 5 stories @ 1.1x speed ⚡'
        : mode === 'podcast' ? 'Podcast active · two hosts, same news 🎙️' : 'Full Edition active ☀️');
    }
  }
}
window.setBriefingMode = setBriefingMode;

function syncEditionPicker() {
  const sel = $('editionSelect');
  if (sel) sel.value = state.edition;
  const flag = $('editionFlag');
  if (flag) {
    const ed = EDITIONS[state.edition] || EDITIONS.ca;
    if (ed.flagSvg) {
      flag.innerHTML = ed.flagSvg;
    } else {
      flag.textContent = ed.flag || '🇨🇦';
    }
  }
  const label = $('editionLabel');
  if (label) label.textContent = (EDITIONS[state.edition]?.code || state.edition || 'ca').toUpperCase();
}

export async function setEdition(edition) {
  if (!EDITIONS[edition]) return;
  clearDeepLink();
  const wasPlaying = player.isPlaying;

  // Flush hardware audio decoder & buffer completely
  player.audio.pause();
  player.audio.removeAttribute('src');
  try { player.audio.load(); } catch {}
  player.currentTime = 0;
  player.index = 0;
  if (player.preloader) {
    delete player.preloader.dataset.clip;
    player.preloader.removeAttribute('src');
    try { player.preloader.load(); } catch {}
  }

  state.edition = edition;
  state.activeTopicFilter = null;
  store.set('edition', edition);
  syncNativeAlertsConfig(edition);
  syncEditionPicker();
  updateMenuDrawer();
  trackEvent('select_content', { content_type: 'edition', item_id: edition });

  const { todayStr: today } = getLocalDateInfo();
  const targetDay = state.selectedDate || today;

  state.briefingLoading = true;
  renderNotice();

  const pack = await loadStoryPack(targetDay);
  if (pack) {
    state.briefing = pack;
    state.briefingLoading = false;
    const posKey = posKeyFor(pack);
    store.set(posKey, 0);
    displayBriefing();
    if (wasPlaying) {
      player.loadClip(0, { seek: 0, autoplay: true });
    } else {
      player.loadClip(0, { seek: 0, autoplay: false });
      player.tick();
    }
    const ed = EDITIONS[edition];
    toast(`Switched to ${ed?.name || edition} ${ed?.flag || ''}`);
    return;
  }

  // Fallback to per-edition cache if offline
  const cached = store.get(`last-briefing-${edition}`, null);
  if (cached && (cached.stories?.length || cached.clips?.length)) {
    state.briefing = cached;
    state.briefingLoading = false;
    const posKey = posKeyFor(cached);
    store.set(posKey, 0);
    displayBriefing();
    if (wasPlaying) {
      player.loadClip(0, { seek: 0, autoplay: true });
    } else {
      player.loadClip(0, { seek: 0, autoplay: false });
      player.tick();
    }
    const ed = EDITIONS[edition];
    toast(`Switched to ${ed?.name || edition} ${ed?.flag || ''}`);
    return;
  }

  state.briefingLoading = false;
  renderNotice();
  toast(`No episode available yet for ${EDITIONS[edition]?.name || edition}`, { error: true });
}
window.setEdition = setEdition;

function renderHero() {
  $('hero')?.classList.toggle('hidden', !state.briefing);
  syncModePicker();
  if (!state.briefing && !state.briefingLoading) {
    const headline = $('cleanStoryHeadline');
    if (headline) headline.textContent = "Today's episode isn't ready yet";
    const text = $('transcriptText');
    if (text) text.textContent = 'Pull down or tap to check again.';
    const counter = $('cleanStoryCounter');
    if (counter) counter.textContent = '';
    const dur = $('cleanDurTime');
    if (dur) dur.textContent = '--:--';
    const cur = $('cleanCurTime');
    if (cur) cur.textContent = '0:00';
    const src = $('cleanSourceTitle');
    if (src) src.textContent = 'Hark Daily';
  }
}

function renderPersonas() {
  const row = $('personaRow');
  if (!row) return;
  const isPodcast = activeMode() === 'podcast';
  const activeVoiceId = state.briefing?.voice?.id || state.profile?.settings?.voice || DEFAULT_VOICE_ID;
  const available = new Set(state.briefing?.availableVoices || []);
  const hintEl = $('narratorSheetHint');
  if (hintEl) {
    hintEl.textContent = isPodcast
      ? 'Podcast mode uses pre-selected co-hosts (AI Duo: Vatzy & Mina). Switch to Full Brief on the player to customize your narrator.'
      : 'In Full Brief mode, one narrator reads each story. Pick who you\'d like to hear.';
  }
  row.replaceChildren(...VOICES.map((v) => {
    const on = !isPodcast && v.id === activeVoiceId;
    const isReady = available.size === 0 || available.has(v.id);
    const btn = h('button', {
      type: 'button',
      class: 'persona' + (on ? ' on' : '') + (!isReady ? ' unready' : ''),
      'aria-pressed': String(on),
      dataset: { voice: v.id },
    },
      h('span', { class: 'persona-avatar' }, icon(v.icon || 'mic')),
      h('span', { class: 'persona-text' },
        h('span', { class: 'persona-name' }, v.name),
        h('span', { class: 'persona-desc' }, isPodcast ? `Switch to Full Brief with ${v.name}` : (isReady ? (v.style || v.desc) : 'Pending for today'))
      ),
      isReady ? null : h('span', { class: 'persona-status' }, 'Pending')
    );
    btn.addEventListener('click', async () => {
      if (isPodcast) {
        state.mode = 'full';
        store.set('brief-mode', 'full');
        syncModePicker();
        $('podcastVoiceBanner')?.classList.add('hidden');
      }
      if (v.id === activeVoiceId && !isPodcast) {
        $('narratorSheet')?.close();
        return;
      }
      btn.classList.add('busy');
      try {
        await api.saveSettings({ voice: v.id });
        if (state.profile?.settings) state.profile.settings.voice = v.id;
        toast(`Switching narrator to ${v.name}…`);
        const targetDate = state.briefing?.date || new Date().toLocaleDateString('en-CA');
        const pack = await loadStoryPack(targetDate);
        if (pack) {
          const currentPos = player.position;
          const wasPlaying = player.isPlaying;
          state.briefing = pack;
          displayBriefing();
          player.seekTo(currentPos);
          if (wasPlaying) player.audio.play().catch(() => {});
          if (pack.voice?.id === v.id) {
            toast(`Now playing: read by ${v.name}.`);
          } else {
            toast(`${v.name}'s recording isn't ready for this edition yet. Playing ${pack.voice.name} instead.`, { error: true });
          }
        } else {
          toast(`${v.name}'s recording isn't ready for this edition yet.`, { error: true });
        }
        $('narratorSheet')?.close();
      } catch (err) {
        toast(err.message, { error: true });
      } finally {
        btn.classList.remove('busy');
      }
    });
    return btn;
  }));
}


/* -------------------------------------------------------------- date chips & timezone */
export function getLocalDateInfo(now = new Date()) {
  let tz = '';
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch { /* fallback */ }

  let todayStr;
  try {
    todayStr = tz
      ? new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
      : now.toLocaleDateString('en-CA');
  } catch {
    todayStr = now.toLocaleDateString('en-CA');
  }

  const [ty, tm, td] = todayStr.split('-').map(Number);
  const todayLocal = new Date(ty, tm - 1, td, 12, 0, 0);
  const yestLocal = new Date(ty, tm - 1, td - 1, 12, 0, 0);
  const yesterdayStr = `${yestLocal.getFullYear()}-${String(yestLocal.getMonth() + 1).padStart(2, '0')}-${String(yestLocal.getDate()).padStart(2, '0')}`;

  const fmtShortSub = (dt) => {
    const wd = dt.toLocaleDateString('en-US', { weekday: 'short' });
    const day = dt.getDate();
    const mon = dt.toLocaleDateString('en-US', { month: 'short' });
    return `${wd} ${day} ${mon}`;
  };

  let tzShort = '';
  try {
    const parts = new Intl.DateTimeFormat('en-US', { ...(tz ? { timeZone: tz } : {}), timeZoneName: 'short' }).formatToParts(now);
    tzShort = parts.find((p) => p.type === 'timeZoneName')?.value || '';
  } catch { /* fallback */ }

  const city = tz && tz.includes('/') ? tz.split('/').pop().replace(/_/g, ' ') : '';
  const tzHint = city && tzShort
    ? `Follows your time zone · ${city} (${tzShort})`
    : (city || tzShort ? `Follows your time zone · ${city || tzShort}` : 'Follows your local time zone');

  return {
    todayStr,
    yesterdayStr,
    todaySub: fmtShortSub(todayLocal),
    yesterdaySub: fmtShortSub(yestLocal),
    tzHint,
  };
}

function chipLabel(date) {
  const { todayStr, yesterdayStr } = getLocalDateInfo();
  if (date === todayStr) return 'Today';
  if (date === yesterdayStr) return 'Yesterday';
  return new Date(`${date}T12:00`).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
}

function renderDateChips() {
  const box = $('dateChips');
  const card = $('archiveCard');
  if (!box) return;
  const dates = state.archiveDates;
  const show = dates.length >= 2;
  box.classList.toggle('hidden', !show);
  if (card) card.classList.toggle('hidden', !show);
  box.replaceChildren(...dates.map((d) => {
    const isCur = d === state.briefing?.date;
    const b = h('button', { class: 'dchip' + (isCur ? ' active' : ''), type: 'button' },
      h('span', {}, chipLabel(d)),
      h('small', {}, isCur ? 'Active' : d)
    );
    b.addEventListener('click', () => selectDate(d));
    return b;
  }));
}

async function selectDate(date) {
  try {
    clearDeepLink();
    const { todayStr, yesterdayStr, todaySub, yesterdaySub } = getLocalDateInfo();
    state.selectedDate = date === todayStr ? null : date;
    state.activeTopicFilter = null;
    let pack = await loadStoryPack(date);
    if (!pack && date === yesterdayStr && state.archiveDates?.length) {
      const fallbackPrev = state.archiveDates.find((d) => d < todayStr);
      if (fallbackPrev && fallbackPrev !== date) {
        pack = await loadStoryPack(fallbackPrev);
      }
    }
    if (pack) {
      state.briefing = pack;
      displayBriefing();
      const label = date === todayStr ? `Today (${todaySub})` : (date === yesterdayStr ? `Yesterday (${yesterdaySub})` : date);
      toast(`Switched to ${label}`);
      return true;
    }
    toast("That day's episode isn't available for this region yet.", { error: true });
    return false;
  } catch (err) {
    toast(err.message, { error: true });
    return false;
  }
}

/* ----------------------------------------------------------------- sections */
function audioLen(story) {
  const secs = Math.round((story.end || 0) - (story.start || 0));
  return secs < 60 ? `${secs}s audio` : `${fmtTime(secs)}`;
}

function storyRow(story) {
  const sec = SECTIONS[story.section] || SECTIONS.top;
  const secKey = story.section || 'top';
  const row = h('article', {
    class: `story-row cat-${secKey}`,
    style: `--cat: var(--c-${secKey}, var(--accent));`,
    dataset: { id: story.id },
  });

  const dot = h('button', { class: 'play-dot', type: 'button', 'aria-label': `Play from: ${story.headline}` },
    icon('play', 'i-play'),
    icon('pause', 'i-pause'),
    h('span', { class: 't' }, fmtTime(story.start || 0)));

  dot.addEventListener('click', (e) => {
    e.stopPropagation();
    if (player.current === story.id) {
      player.toggle();
    } else {
      player.playChapter(story.id);
      $('lineupSheet')?.close();
    }
  });
  row.addEventListener('click', () => {
    player.playChapter(story.id);
    $('lineupSheet')?.close();
  });

  const catTile = h('div', { class: `story-tile cat-tile cat-${secKey}` },
    icon(sec.icon || 'globe'),
    h('span', { class: 'eq', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('i'))
  );

  const main = h('div', { class: 'story-main' },
    catTile,
    h('div', { class: 'story-text' },
      h('div', { class: 'story-meta' },
        h('span', { class: `badge badge-cat cat-${secKey}` }, sec.title),
        h('span', { class: 'dur' }, icon('clock'), audioLen(story)),
        story.source ? h('span', {}, '·') : null,
        story.source ? h('span', {}, story.source) : null,
        story.also?.length ? h('span', {}, `· +${story.also.length} source${story.also.length === 1 ? '' : 's'}`) : null,
        h('button', {
          class: 'story-quick-share',
          type: 'button',
          'aria-label': `Share "${story.headline}"`,
          title: 'Share article',
          onclick: (e) => {
            e.stopPropagation();
            openShareModal(story);
          },
        }, icon('share'))
      ),
      h('h3', {}, story.headline),
      story.summary ? h('p', { class: 'story-snippet' }, story.summary) : null
    ),
    story.image ? h('img', {
      class: 'story-thumb', src: story.image, alt: '', loading: 'lazy', decoding: 'async',
      referrerpolicy: 'no-referrer', onerror: (e) => e.target.remove(),
    }) : null,
    dot
  );

  const detail = h('div', { class: 'story-detail hidden' },
    h('p', { class: 'summary' }, story.summary),
    story.also?.length ? h('p', { class: 'also' }, `Also covered by ${story.also.join(', ')}`) : null,
    h('div', { class: 'story-actions' },
      h('button', { class: 'pill-btn sm', type: 'button', onclick: () => player.playChapter(story.id) }, icon('play'), 'Play from here'),
      safeExternalUrl(story.url) ? h('a', { class: 'pill-btn glass-btn sm', href: safeExternalUrl(story.url), target: '_blank', rel: 'noopener noreferrer' }, 'Read article', icon('external')) : null,
      h('button', {
        class: 'pill-btn glass-btn sm story-share-btn',
        type: 'button',
        'aria-label': `Share "${story.headline}"`,
        onclick: (e) => {
          e.stopPropagation();
          openShareModal(story);
        },
      }, icon('share'), 'Share')
    ),
    reportRow(story)
  );

  main.addEventListener('click', () => {
    const isExpanded = row.classList.toggle('expanded');
    detail.classList.toggle('hidden', !isExpanded);
  });
  row.append(main, detail);
  return row;
}

function reportRow(story) {
  const reported = state.reported.has(story.id);
  const btn = h('button', { class: 'report-row', type: 'button' },
    icon('flag'), reported ? 'Reported. Thanks' : 'Report this summary');
  if (!reported) btn.addEventListener('click', (e) => { e.stopPropagation(); openReport(story, btn); });
  return btn;
}

/* ------------------------------------------------------------- story sharing */
export function buildStoryShareUrl(story, date, origin = window.location.origin) {
  if (story?.isSpecial || isSpecialSegmentId(story?.clip_key || story?.id)) {
    const clipSlug = String(story.clip_key || story.id).toLowerCase();
    const effectiveDate = date || story?.date || state.briefing?.date || getLocalDateInfo().todayStr;
    if (effectiveDate) return `${origin}/s/${effectiveDate}/${clipSlug}`;
    return `${origin}/?story=${encodeURIComponent(clipSlug)}`;
  }
  const hash = storyKey(story) || '';
  const baseId = story?.id || 'story';
  const slug = hash ? (baseId.endsWith(`-${hash}`) ? baseId : `${baseId}-${hash}`) : baseId;
  const effectiveDate = date || story?.date || state.briefing?.date || getLocalDateInfo().todayStr;
  if (effectiveDate) return `${origin}/s/${effectiveDate}/${slug}`;
  return `${origin}/?story=${encodeURIComponent(slug)}`;
}

export async function openShareModal(story) {
  if (!story) return;
  const date = story.date || state.briefing?.date || getLocalDateInfo().todayStr;
  const shareUrl = buildStoryShareUrl(story, date);

  const shareData = {
    title: story.headline,
    text: story.headline,
    url: shareUrl,
  };

  if (navigator.share && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) {
    try {
      trackEvent('share', {
        method: 'web_share_api',
        content_type: 'story',
        item_id: story.id,
        item_name: story.headline,
        section: story.section || 'top',
      });
      await navigator.share(shareData);
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }

  trackEvent('share_modal_open', {
    content_type: 'story',
    item_id: story.id,
    item_name: story.headline,
    section: story.section || 'top',
  });

  showShareSheet(story, shareUrl, shareData);
}
window.openShareModal = openShareModal;

function showShareSheet(story, shareUrl, shareData) {
  const sheet = $('shareSheet');
  if (!sheet) return;

  const baseSec = (story.section || 'top').replace(/_(us|in|ca)$/, '');
  const sec = SECTIONS[story.section] || SECTIONS[baseSec] || SECTIONS.top;
  const catEl = $('sharePreviewCat');
  if (catEl) {
    catEl.textContent = story.source || sec.title;
    catEl.className = `badge badge-cat cat-${baseSec}`;
  }

  const durEl = $('sharePreviewDurText');
  if (durEl) durEl.textContent = audioLen(story);

  const titleEl = $('sharePreviewTitle');
  if (titleEl) titleEl.textContent = story.headline;

  const summaryEl = $('sharePreviewSummary');
  if (summaryEl) {
    summaryEl.textContent = String(story.summary || '')
      .replace(/\[[A-Za-z][A-Za-z0-9 &._-]{1,24}\]\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const inputEl = $('shareLinkInput');
  if (inputEl) inputEl.value = shareUrl;

  const copyBtn = $('shareCopyBtn');
  const copyText = $('shareCopyBtnText');
  const doCopy = async () => {
    trackEvent('share', {
      method: 'copy_link',
      content_type: 'story',
      item_id: story.id,
      item_name: story.headline,
      section: story.section || 'top',
    });
    try {
      await navigator.clipboard.writeText(shareUrl);
      if (copyText) copyText.textContent = 'Copied! ✓';
      toast('Story link copied to clipboard!');
      setTimeout(() => { if (copyText) copyText.textContent = 'Copy Link'; }, 2000);
    } catch {
      inputEl?.select();
      document.execCommand('copy');
      if (copyText) copyText.textContent = 'Copied! ✓';
      toast('Story link copied to clipboard!');
      setTimeout(() => { if (copyText) copyText.textContent = 'Copy Link'; }, 2000);
    }
  };

  if (copyBtn) copyBtn.onclick = doCopy;

  const xBtn = $('shareXBtn');
  if (xBtn) {
    xBtn.href = `https://twitter.com/intent/tweet?text=${encodeURIComponent(story.headline)}&url=${encodeURIComponent(shareUrl)}`;
    xBtn.onclick = () => {
      trackEvent('share', {
        method: 'x_twitter',
        content_type: 'story',
        item_id: story.id,
        item_name: story.headline,
        section: story.section || 'top',
      });
    };
  }

  const linkedInBtn = $('shareLinkedInBtn');
  if (linkedInBtn) {
    linkedInBtn.href = `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(shareUrl)}`;
    linkedInBtn.onclick = () => {
      trackEvent('share', {
        method: 'linkedin',
        content_type: 'story',
        item_id: story.id,
        item_name: story.headline,
        section: story.section || 'top',
      });
    };
  }

  const whatsAppBtn = $('shareWhatsAppBtn');
  if (whatsAppBtn) {
    whatsAppBtn.href = `https://api.whatsapp.com/send?text=${encodeURIComponent(`${story.headline}\n${shareUrl}`)}`;
    whatsAppBtn.onclick = () => {
      trackEvent('share', {
        method: 'whatsapp',
        content_type: 'story',
        item_id: story.id,
        item_name: story.headline,
        section: story.section || 'top',
      });
    };
  }

  const nativeBtn = $('shareNativeAction');
  if (nativeBtn) {
    if (navigator.share) {
      nativeBtn.classList.remove('hidden');
      nativeBtn.onclick = async () => {
        trackEvent('share', {
          method: 'web_share_api',
          content_type: 'story',
          item_id: story.id,
          item_name: story.headline,
          section: story.section || 'top',
        });
        try {
          await navigator.share(shareData);
          sheet.close();
        } catch { /* cancelled */ }
      };
    } else {
      nativeBtn.classList.add('hidden');
    }
  }

  navigator.clipboard?.writeText(shareUrl).then(() => {
    toast('Link copied to clipboard! Share it with friends.');
  }).catch(() => {});

  sheet.showModal();
}

export function parseDeepLinkUrl(urlStr) {
  if (!urlStr) return null;
  try {
    const origin = (typeof window !== 'undefined' && window.location?.origin) || 'https://hark.vattitude.ca';
    let cleanUrl = String(urlStr).trim();
    if (cleanUrl.startsWith('me.vattitude.morningbrief://')) {
      cleanUrl = cleanUrl.replace('me.vattitude.morningbrief://', `${origin}/`);
    }
    const u = new URL(cleanUrl, origin);
    const sMatch = u.pathname.match(/^\/s\/(\d{4}-\d{2}-\d{2})\/([^/?#]+)/);
    if (sMatch) {
      const [, pathDate, rawSlug] = sMatch;
      const decodedSlug = decodeURIComponent(rawSlug);
      if (isSpecialSegmentId(decodedSlug)) {
        const lower = decodedSlug.toLowerCase();
        const edMatch = lower.match(/^pod_weekend_rewind_(ca|us|in)$/);
        return {
          story: lower,
          clipKey: lower,
          isSpecial: true,
          edition: edMatch ? edMatch[1] : null,
          title: null,
          audio: null,
          dur: 25,
          source: 'Vatzy & Mina',
          date: pathDate,
          hash: null,
          image: null,
          script: null,
        };
      }
      if (/^[0-9a-f]{8}$/i.test(decodedSlug)) {
        const key = decodedSlug.toLowerCase();
        return {
          story: key,
          title: null,
          audio: null,
          dur: 20,
          source: null,
          date: pathDate,
          hash: key,
          image: null,
          script: null,
        };
      }
      const slugMatch = decodedSlug.match(/^([a-z0-9_]+-\d+)(?:-([0-9a-f]{8}))?$/i);
      return {
        story: slugMatch ? slugMatch[1] : decodedSlug,
        title: null,
        audio: null,
        dur: 20,
        source: null,
        date: pathDate,
        hash: slugMatch && slugMatch[2] ? slugMatch[2].toLowerCase() : null,
        image: null,
        script: null,
      };
    }
    const story = u.searchParams.get('story');
    const title = u.searchParams.get('title') || u.searchParams.get('t');
    const audio = u.searchParams.get('audio') || u.searchParams.get('a');
    const dur = Number.parseInt(u.searchParams.get('dur') || '20', 10);
    const source = u.searchParams.get('src') || u.searchParams.get('source');
    const date = u.searchParams.get('date');
    const image = u.searchParams.get('img') || u.searchParams.get('image');
    const script = u.searchParams.get('script');
    const hashMatch = (audio || story || '').match(/(?:-|^)([0-9a-f]{8})(?:\.mp3)?$/i);
    if (story || date || title || audio) {
      const lowerStory = story ? story.toLowerCase() : null;
      const isSp = isSpecialSegmentId(lowerStory);
      const edMatch = isSp ? lowerStory.match(/^pod_weekend_rewind_(ca|us|in)$/) : null;
      return {
        story: isSp ? lowerStory : story,
        clipKey: isSp ? lowerStory : null,
        isSpecial: isSp,
        edition: edMatch ? edMatch[1] : null,
        title,
        audio,
        dur,
        source,
        date,
        hash: hashMatch ? hashMatch[1].toLowerCase() : null,
        image,
        script,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearDeepLink() {
  state.targetStoryConsumed = true;
  window.__SHARED_STORY__ = null;
  lastDeepLinkedStory = null;
  if (typeof window !== 'undefined' && window.history?.replaceState) {
    try {
      const isDeepLinkUrl = window.location.pathname.startsWith('/s/') ||
        window.location.search.includes('story=') ||
        window.location.search.includes('date=');
      if (isDeepLinkUrl) {
        window.history.replaceState(null, '', '/');
      }
    } catch {}
  }
  const banner = $('sharedStoryBanner');
  if (banner) banner.classList.add('hidden');
}
window.clearDeepLink = clearDeepLink;

function getTargetStoryInfo() {
  if (state.targetStoryConsumed) {
    return {
      story: null, title: null, audio: null, dur: 20, source: null, date: null, hash: null, image: null, script: null,
    };
  }
  if (window.HarkNative?.getPendingDeepLinkUri) {
    try {
      const nativeUri = window.HarkNative.getPendingDeepLinkUri();
      if (nativeUri) {
        const parsed = parseDeepLinkUrl(nativeUri);
        if (parsed) return parsed;
      }
    } catch {}
  }
  if (window.__SHARED_STORY__) {
    const s = window.__SHARED_STORY__;
    const hashMatch = (s.hash || s.key || s.audio || s.slug || s.story || '').match(/(?:-|^)([0-9a-f]{8})(?:\.mp3)?$/i);
    const hash = hashMatch ? hashMatch[1].toLowerCase() : null;
    return {
      notFound: Boolean(s.notFound),
      expired: Boolean(s.expired),
      isSpecial: Boolean(s.isSpecial || isSpecialSegmentId(s.clipKey || s.story)),
      clipKey: s.clipKey || (isSpecialSegmentId(s.story) ? String(s.story).toLowerCase() : null),
      edition: s.edition || null,
      story: s.story || hash || null,
      title: s.title || null,
      audio: s.audio || null,
      dur: Number.parseInt(String(s.dur || '20'), 10),
      source: s.source || null,
      date: s.date || null,
      hash,
      image: s.image || null,
      script: s.script || null,
    };
  }
  const pathMatch = window.location.pathname.match(/^\/s\/(\d{4}-\d{2}-\d{2})\/([^/?#]+)/);
  if (pathMatch) {
    return parseDeepLinkUrl(window.location.href) || {
      story: null, title: null, audio: null, dur: 20, source: null, date: pathMatch[1], hash: null, image: null, script: null,
    };
  }
  const urlParams = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const story = urlParams.get('story') || hashParams.get('story') || null;
  const title = urlParams.get('title') || urlParams.get('t') || hashParams.get('title') || null;
  const audio = urlParams.get('audio') || urlParams.get('a') || hashParams.get('audio') || null;
  const dur = Number.parseInt(urlParams.get('dur') || hashParams.get('dur') || '20', 10);
  const source = urlParams.get('src') || urlParams.get('source') || hashParams.get('src') || null;
  const date = urlParams.get('date') || hashParams.get('date') || null;
  const image = urlParams.get('img') || urlParams.get('image') || hashParams.get('img') || null;
  const script = urlParams.get('script') || hashParams.get('script') || null;
  const hashMatch = (audio || story || '').match(/(?:-|^)([0-9a-f]{8})(?:\.mp3)?$/i);
  return {
    story,
    title,
    audio,
    dur,
    source,
    date,
    hash: hashMatch ? hashMatch[1].toLowerCase() : null,
    image,
    script,
  };
}

/* ------------------------------------------------------------------ shared story error handling */
export function showSharedStoryError(info = {}) {
  const modal = $('sharedStoryNotFoundModal');
  if (!modal) return;

  const titleEl = $('sharedErrorTitle');
  const descEl = $('sharedErrorDesc');
  const metaEl = $('sharedErrorMeta');
  const dateTextEl = $('sharedErrorDateText');

  const { todayStr } = getLocalDateInfo();
  const date = info.date;
  const isPast = Boolean(date && date < todayStr);

  if (titleEl) {
    titleEl.textContent = isPast ? 'Story Link Expired' : 'Story Not Found';
  }

  if (metaEl && dateTextEl) {
    if (date) {
      metaEl.classList.remove('hidden');
      const formatted = formatFreshnessDate(date);
      dateTextEl.textContent = `${formatted} (${date})`;
    } else {
      metaEl.classList.add('hidden');
    }
  }

  if (descEl) {
    if (isPast) {
      const formatted = formatFreshnessDate(date);
      descEl.textContent = `This news story is from ${formatted} (${date}). Hark Daily keeps episodes for a rolling window of recent days, so this audio clip has been archived. Enjoy today's fresh briefing below.`;
    } else {
      descEl.textContent = "We couldn't locate this specific story. It may have been updated in a subsequent edition or the shared link is incomplete. Enjoy today's full episode below.";
    }
  }

  modal.classList.remove('hidden');
}

export function closeSharedStoryError() {
  $('sharedStoryNotFoundModal')?.classList.add('hidden');
  clearDeepLink();
}
window.showSharedStoryError = showSharedStoryError;
window.closeSharedStoryError = closeSharedStoryError;

let lastDeepLinkedStory = null;
export async function handleStoryDeepLink(storyInfo) {
  if (!storyInfo) return;
  const info = typeof storyInfo === 'string' ? { story: storyInfo } : storyInfo;
  const { story: storyId, title, audio, hash, date: targetDate, notFound } = info;

  // If already flagged as notFound or expired on server side, show error immediately
  if (notFound) {
    showSharedStoryError(info);
    return;
  }

  // If a specific target date is requested and differs from currently loaded briefing date,
  // load the target date's pack first so we don't display or match against today's briefing!
  if (targetDate && state.briefing && state.briefing.date !== targetDate) {
    try {
      const pack = await loadStoryPack(targetDate);
      if (pack) {
        state.briefing = pack;
        state.selectedDate = targetDate;
        displayBriefing();
        return;
      }
    } catch (e) {
      console.warn('Failed to switch date for deep link:', e);
    }
  }

  if (!state.briefing?.stories?.length) {
    if (storyId || title || hash || targetDate) {
      showSharedStoryError(info);
    }
    return;
  }

  // 1. Match by unique 8-char story key first (region-agnostic reference key /s/:date/:key)
  let story = hash
    ? state.briefing.stories.find((s) => (s.key && s.key === hash.toLowerCase()) || storyKey(s) === hash.toLowerCase())
    : null;
  // 2. Match by title (resilient against morning/evening batch rank shifts!)
  if (!story && title) story = state.briefing.stories.find((s) => titlesMatch(s.headline, title));
  // 3. Match by exact audio path (handles dropped/archived morning clips)
  if (!story && audio) story = state.briefing.stories.find((s) => s.audio_path === audio);
  // 4. Fallback to ID or key ONLY IF dates match (never match generic rank IDs like top-1 across dates!)
  if (!story && storyId) {
    const isGenericRank = /^[a-z_]+-\d+$/i.test(storyId);
    if (!isGenericRank || !targetDate || state.briefing.date === targetDate) {
      story = state.briefing.stories.find((s) => s.id === storyId || s.key === storyId);
    }
  }

  if (!story && (info.isSpecial || isSpecialSegmentId(storyId) || isSpecialSegmentId(info.clipKey))) {
    const spKey = String(info.clipKey || storyId).toLowerCase();
    const ch = (player.chapters || []).find((c) => c.id === spKey)
      || (state.briefing?.chapters || []).find((c) => c.id === spKey);
    if (ch) {
      const spDur = Math.max(1, Math.round((ch.end || 0) - (ch.start || 0)) || 20);
      const spTitle = ch.title || (spKey.startsWith('pod_weekend_rewind') ? 'Weekend Rewind · Vatzy & Mina' : 'Bonus Segment · Vatzy & Mina');
      document.title = `${spTitle} — Hark Daily`;
      player.seekTo(ch.start || 0);
      player.current = ch.id;
      player.updateMediaSession(ch, null);
      player.tick();
      player.dispatchEvent(new CustomEvent('chapter', { detail: ch }));
      const banner = $('sharedStoryBanner');
      if (banner) {
        const hl = $('sharedStoryHeadline');
        if (hl) hl.textContent = spTitle;
        const sub = $('sharedStorySubtitle');
        if (sub) sub.textContent = `Vatzy & Mina · ~${spDur}s audio · No account required`;
        const playBtn = $('sharedStoryPlayBtn');
        if (playBtn) {
          playBtn.onclick = () => {
            player.playChapter(ch.id);
            banner.classList.add('hidden');
          };
        }
        const browseBtn = $('sharedStoryBrowseBtn');
        if (browseBtn) {
          browseBtn.onclick = () => { banner.classList.add('hidden'); };
        }
        $('sharedStoryCloseBtn')?.addEventListener('click', () => { banner.classList.add('hidden'); });
        banner.classList.remove('hidden');
      }
      state.targetStoryConsumed = true;
      if (typeof window !== 'undefined' && window.history?.replaceState) {
        try {
          const isDeepLinkUrl = window.location.pathname.startsWith('/s/')
            || window.location.search.includes('story=')
            || window.location.search.includes('date=');
          if (isDeepLinkUrl) window.history.replaceState(null, '', '/');
        } catch {}
      }
      return;
    }
  }

  if (!story) {
    if (storyId || title || hash || targetDate) {
      trackEvent('shared_story_not_found', {
        requested_story: storyId || '',
        requested_title: title || '',
        requested_date: targetDate || '',
      });
      showSharedStoryError(info);
    }
    return;
  }

  if (lastDeepLinkedStory !== story.id) {
    lastDeepLinkedStory = story.id;
    trackEvent('shared_story_opened', {
      story_id: story.id,
      story_title: story.headline,
      section: story.section || 'top',
      is_bonus: Boolean(story.isSharedBonus),
      share_param_story: storyId || '',
      share_param_date: new URLSearchParams(window.location.search).get('date') || '',
    });
    trackEvent('view_item', {
      content_type: 'shared_story',
      item_id: story.id,
      item_name: story.headline,
      item_category: story.section || 'top',
    });
  }

  document.title = `${story.headline} — Hark Daily`;
  player.seekTo(story.start || 0);

  const targetChapter = player.chapters.find((c) => c.id === story.id || (story.key && c.key === story.key));
  if (targetChapter) {
    player.current = targetChapter.id;
    player.updateMediaSession(targetChapter, story);
    player.dispatchEvent(new CustomEvent('chapter', { detail: targetChapter }));
  }

  const row = document.querySelector(`.story-row[data-id="${story.id}"]`);
  if (row) {
    row.classList.add('expanded', 'story-shared-target');
    const detail = row.querySelector('.story-detail');
    if (detail) detail.classList.remove('hidden');

    const meta = row.querySelector('.story-meta');
    if (meta && !meta.querySelector('.badge-shared')) {
      const badge = h('span', { class: 'badge badge-cat badge-shared' },
        h('span', { class: 'live-dot', 'aria-hidden': 'true' }),
        story.isSharedBonus ? 'Shared (earlier edition)' : 'Shared with you'
      );
      meta.prepend(badge);
    }

    setTimeout(() => {
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 400);
  }

  const banner = $('sharedStoryBanner');
  if (banner) {
    const hl = $('sharedStoryHeadline');
    if (hl) hl.textContent = story.headline;
    const sub = $('sharedStorySubtitle');
    if (sub) {
      const dur = Math.round(story.end - story.start) || 20;
      sub.textContent = `${story.source || 'The news'} · ~${dur}s audio · ${story.isSharedBonus ? "From today's earlier edition · " : ''}No account required`;
    }
    const playBtn = $('sharedStoryPlayBtn');
    if (playBtn) {
      playBtn.onclick = () => {
        trackEvent('shared_story_play', {
          story_id: story.id,
          story_title: story.headline,
          section: story.section || 'top',
          is_bonus: Boolean(story.isSharedBonus),
        });
        player.playChapter(story.id);
        banner.classList.add('hidden');
      };
    }
    const browseBtn = $('sharedStoryBrowseBtn');
    if (browseBtn) {
      browseBtn.onclick = () => {
        trackEvent('shared_story_browse', {
          story_id: story.id,
          story_title: story.headline,
        });
        banner.classList.add('hidden');
        row?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
    }
    $('sharedStoryCloseBtn')?.addEventListener('click', () => {
      trackEvent('shared_story_dismiss', {
        story_id: story.id,
      });
      banner.classList.add('hidden');
    });
    banner.classList.remove('hidden');
  }

  // Once the shared story has been applied, clean URL and mark consumed
  // so refreshing or navigating doesn't trap the user in this story forever
  state.targetStoryConsumed = true;
  if (typeof window !== 'undefined' && window.history?.replaceState) {
    try {
      const isDeepLinkUrl = window.location.pathname.startsWith('/s/') ||
        window.location.search.includes('story=') ||
        window.location.search.includes('date=');
      if (isDeepLinkUrl) {
        window.history.replaceState(null, '', '/');
      }
    } catch {}
  }
}

export async function handleDeepLinkUrl(urlStr) {
  if (!urlStr) return;
  const info = parseDeepLinkUrl(urlStr);
  if (!info) return;
  state.targetStoryConsumed = false;

  if (info.date && (!state.briefing || state.briefing.date !== info.date)) {
    state.briefingLoading = true;
    renderNotice();
    const pack = await loadStoryPack(info.date);
    state.briefingLoading = false;
    if (pack) {
      state.briefing = pack;
      state.selectedDate = info.date;
      displayBriefing();
    }
  }

  await handleStoryDeepLink(info);

  if (info.hash || info.story) {
    const s = info.hash
      ? state.briefing?.stories?.find((st) => (st.key && st.key === info.hash) || storyKey(st) === info.hash)
      : state.briefing?.stories?.find((st) => st.id === info.story || st.key === info.story);
    if (s) {
      player.seekTo(s.start || 0);
      if (!player.isPlaying) {
        player.play().catch(() => {});
      }
    }
  }

  state.targetStoryConsumed = true;
}
window.handleDeepLinkUrl = handleDeepLinkUrl;

if (typeof window !== 'undefined') {
  if (window.Capacitor?.Plugins?.App) {
    try {
      window.Capacitor.Plugins.App.addListener('appUrlOpen', (event) => {
        if (event?.url) handleDeepLinkUrl(event.url);
      });
    } catch {}
  }
  window.addEventListener('appUrlOpen', (event) => {
    if (event?.detail?.url) handleDeepLinkUrl(event.detail.url);
  });
}

function renderSections() {
  const box = $('sections');
  const b = state.briefing;
  const listHead = $('listHead');
  const storyCount = $('storyCount');

  if (!b) {
    if (listHead) listHead.classList.add('hidden');
    box.replaceChildren(h('div', { class: 'empty' }, h('h3', {}, 'Not published yet'),
      h('p', {}, "Today's brief is recorded once each morning for everyone. Reload in a minute, or set your topics in Sources.")));
    return;
  }

  if (listHead) {
    listHead.classList.remove('hidden');
    if (storyCount) storyCount.textContent = `${b.stories.length}`;
  }

  const currentSection = (() => {
    const ch = player.chapters.find((c) => c.id === player.current);
    return b.stories.find((s) => s.id === ch?.id)?.section;
  })();

  let secNum = 1;
  const blocks = (b.sections || []).flatMap((sec) => {
    const stories = b.stories.filter((s) => s.section === sec.key);
    if (!stories.length) return [];
    const here = currentSection === sec.key;
    const head = h('div', { class: 'section-head' },
      h('span', { class: 'num' }, String(secNum++).padStart(2, '0')),
      h('span', { class: 'overline' }, sec.title),
      h('span', { class: 'count' }, `· ${stories.length} ${stories.length === 1 ? 'story' : 'stories'}`),
      here
        ? h('span', { class: 'here' }, h('span', { class: 'live-dot', 'aria-hidden': 'true' }), player.isPlaying ? 'Playing' : 'Paused')
        : h('button', {
            class: 'play-section', type: 'button',
            'aria-label': `Play ${sec.title}`,
            onclick: () => { player.seekTo(stories[0].start || 0); player.audio.play().catch(() => {}); },
          }, icon('play'), 'Play section')
    );
    const list = h('div', { class: 'section-list' }, ...stories.map(storyRow));
    const block = h('div', { class: 'section-block', dataset: { section: sec.key } }, head, list);
    return [block];
  });

  box.replaceChildren(...blocks);
  syncPlaying();
  followChapter();
  applySearch($('searchInput')?.value);
}

/* ----------------------------------------------------------- search & text size */
let searchDebounceTimer = null;
function trackSearchQuery(q, matchCount) {
  clearTimeout(searchDebounceTimer);
  if (!q || q.length < 2) return;
  searchDebounceTimer = setTimeout(() => {
    trackEvent('search', { search_term: q, matches_found: matchCount });
  }, 800);
}

function applySearch(query) {
  const q = (query || '').trim().toLowerCase();
  const rows = document.querySelectorAll('.story-row');
  let matchCount = 0;
  rows.forEach((row) => {
    const id = row.dataset.id;
    const story = state.briefing?.stories.find((s) => s.id === id);
    if (!story) return;
    const text = `${story.headline} ${story.summary || ''} ${story.source || ''}`.toLowerCase();
    const match = !q || text.includes(q);
    row.classList.toggle('hidden', !match);
    if (match) matchCount++;
  });
  document.querySelectorAll('.section-block').forEach((block) => {
    const visibleStories = block.querySelectorAll('.story-row:not(.hidden)');
    block.classList.toggle('hidden', visibleStories.length === 0);
  });
  let empty = document.getElementById('searchEmptyNotice');
  if (q && matchCount === 0) {
    if (!empty) {
      empty = h('div', { id: 'searchEmptyNotice', class: 'search-empty' },
        h('h3', {}, 'No stories found'),
        h('p', {}, `No stories match "${query}".`)
      );
      $('sections')?.appendChild(empty);
    }
  } else if (empty) {
    empty.remove();
  }
  trackSearchQuery(q, matchCount);
}

function setTextSize(size) {
  document.documentElement.dataset.textSize = size;
  try { localStorage.setItem('mb-text-size', size); } catch { /* ignore */ }
  document.querySelectorAll('#textSize button').forEach((btn) => {
    btn.classList.toggle('on', btn.dataset.size === size);
  });
}

function syncPlaying() {
  const id = player.current;
  document.querySelectorAll('.story-row').forEach((row) => {
    const on = row.dataset.id === id;
    row.classList.toggle('current', on);
    row.classList.toggle('playing-now', on && player.isPlaying);
    const dot = row.querySelector('.play-dot');
    if (!dot) return;
    const label = on && player.isPlaying ? 'Pause' : `Play from: ${row.querySelector('h3')?.textContent || ''}`;
    dot.setAttribute('aria-label', label);
  });
}

/**
 * Reading along: the story being read stays open and in view, unless the listener is
 * scrolling themselves — then we keep our hands off the page for a few seconds.
 */
function followChapter() {
  const id = player.current;
  let row = null;
  document.querySelectorAll('.story-row').forEach((r) => {
    const mine = r.dataset.id === id;
    if (mine) row = r;
    r.querySelector('.story-detail')?.classList.toggle('hidden', !mine);
  });
  if (!id || !row || !player.isPlaying || Date.now() - lastScroll < 8000) return;
  if (player.heroInView) return; // Don't scroll window away from hero card while user is reading along
  window.scrollTo({ top: row.getBoundingClientRect().top + window.scrollY - 96, behavior: 'smooth' });
}

/* ------------------------------------------------------------------ report */
const REPORT_REASONS = [['inaccurate', 'Wrong or misleading'], ['offensive', 'Offensive or harmful'], ['broken', "Doesn't match the article"], ['other', 'Something else']];
let reportStory = null;
let reportReason = null;
/** When the listener last scrolled, so follow-along can stay out of their way. */
let lastScroll = 0;

function openReport(story, btn) {
  reportStory = story;
  reportReason = null;
  const box = $('reportReasons');
  box.replaceChildren(...REPORT_REASONS.map(([key, label]) => {
    const b = h('button', { class: 'chip-btn', type: 'button', 'aria-pressed': 'false' }, label);
    b.addEventListener('click', () => {
      reportReason = key;
      box.querySelectorAll('.chip-btn').forEach((x) => { const on = x === b; x.classList.toggle('active', on); x.setAttribute('aria-pressed', String(on)); });
    });
    return b;
  }));
  $('reportNote').value = '';
  $('reportError').textContent = '';
  $('reportSheet').showModal();
}

async function sendReport() {
  if (!reportReason) { $('reportError').textContent = 'Pick a reason first.'; return; }
  const s = reportStory;
  $('reportSend').disabled = true;
  try {
    await api.report({
      reason: reportReason,
      note: $('reportNote').value.trim().slice(0, 1000) || null,
      headline: s.headline, summary: s.summary, url: s.url, source: s.source,
    });
    state.reported.add(s.id);
    store.set('reported', [...state.reported]);
    $('reportSheet').close();
    toast('Reported. Thanks for flagging it.');
    renderSections();
  } catch (err) {
    $('reportError').textContent = err.message;
  } finally {
    $('reportSend').disabled = false;
  }
}

function resolvePackVoice(rows, podcastClips, settings, targetInfo) {
  const hasVatzyMina = (rows || []).some((r) => r.voice === 'vatzy_reference+mina_reference')
    || (podcastClips || []).some((c) => c.hosts === 'vatzy_reference+mina_reference');
  if (activeMode() === 'podcast' || targetInfo?.script?.includes('[')) {
    return hasVatzyMina ? 'vatzy_reference+mina_reference' : 'matthew_reference+kelly_reference';
  }
  if (settings?.voice === 'matthew_reference+kelly_reference' && hasVatzyMina) {
    return 'vatzy_reference+mina_reference';
  }
  return settings?.voice;
}

/** The day's shared clips assembled for this listener; null when there is no pack at all.
 *
 * Today's pack may not be published yet (the nightly job hasn't run), so for today only we fall
 * back to the most recent one and flag it, rather than showing an empty player.
 * For international editions like India, data naturally stems from the previous day's evening run
 * until the next evening run updates it. */
async function loadStoryPack(day) {
  const today = new Date().toLocaleDateString('en-CA');
  const targetDay = day || today;
  const targetInfo = getTargetStoryInfo();
  const targetEd = targetInfo.edition || state.edition || 'ca';
  try {
    // Try single-GET per-edition CDN manifest in parallel with user settings first.
    const settingsPromise = api.settings();
    const fastPack = typeof api.storyPackFast === 'function'
      ? await api.storyPackFast(targetDay, targetEd).catch(() => null)
      : null;

    let settings;
    let rows;
    let notes;
    let podcastClips;
    let dailyPoll = null;
    if (fastPack && fastPack.rows?.length) {
      ({ settings } = await settingsPromise);
      rows = fastPack.rows;
      notes = fastPack.notes || [];
      podcastClips = podcastOn() ? (fastPack.podcastClips || []) : [];
      dailyPoll = fastPack.dailyPoll || null;
    } else {
      // Fall back to parallel PostgREST queries when CDN pack is missing or stale.
      [{ settings }, rows, notes, podcastClips] = await Promise.all([
        settingsPromise,
        api.storyAudio(targetDay),
        api.voiceNotes(targetDay),
        podcastOn() ? api.podcastClips(targetDay).catch(() => []) : Promise.resolve([])
      ]);
      if (typeof api.dailyPoll === 'function') {
        dailyPoll = await api.dailyPoll(targetDay, targetEd).catch(() => null);
      }
    }

    let date = targetDay;
    let actualRows = rows;
    let actualNotes = notes;
    let actualPodcast = podcastClips;

    // Check whether the queried day actually has stories for the listener's chosen country edition.
    // For example, India edition is voiced in the evening run, so in the morning EST it picks up
    // naturally from the previous day's evening run until today's evening run publishes.
    const hasEditionRows = (rList) => {
      if (!rList || !rList.length) return false;
      if (targetEd === 'in') return rList.some((r) => r.section && r.section.endsWith('_in'));
      if (targetEd === 'us') return rList.some((r) => r.section && r.section.endsWith('_us'));
      return rList.some((r) => r.section === 'top' || (r.section && !r.section.endsWith('_us') && !r.section.endsWith('_in')));
    };

    const sharedRowsFromTargetDay = targetInfo.hash
      ? (rows || []).filter((r) => storyKey(r) === targetInfo.hash)
      : [];

    if ((!actualRows.length || !hasEditionRows(actualRows)) && (targetDay === today || sharedRowsFromTargetDay.length > 0)) {
      const latest = await api.latestStoryDate(targetEd);
      if (latest && latest !== targetDay) {
        date = latest;
        [actualRows, actualNotes, actualPodcast] = await Promise.all([
          api.storyAudio(date),
          api.voiceNotes(date),
          podcastOn() ? api.podcastClips(date).catch(() => []) : Promise.resolve([])
        ]);
        if (sharedRowsFromTargetDay.length > 0) {
          for (const sr of sharedRowsFromTargetDay) {
            if (!actualRows.some((r) => storyKey(r) === storyKey(sr))) {
              actualRows.push(sr);
            }
          }
        }
      }
    }
    if (!actualRows.length) return null;

    const effectiveVoice = resolvePackVoice(actualRows, actualPodcast, settings, targetInfo);
    const briefing = buildPackBriefing(actualRows, settings, {
      date,
      voice: effectiveVoice,
      notes: actualNotes,
      mode: activeMode(),
      podcastClips: actualPodcast,
      targetStory: targetInfo.story,
      targetTitle: targetInfo.title,
      targetAudio: targetInfo.audio,
      targetSource: targetInfo.source,
      targetDur: targetInfo.dur,
      targetHash: targetInfo.hash,
      targetImage: targetInfo.image,
      targetScript: targetInfo.script,
      edition: targetEd,
      lengthPreset: state.lengthPreset || 'full',
      stings: true,
      dailyPoll,
    });
    if (!briefing) return null;
    // A day is playable only once its narrator's clips and framing are all published. Without this
    // a pack that is mid-recording, or being re-recorded, plays two voices inside one brief.
    // For single narrators (e.g. Vatzy), enforce framing notes readiness in voice_notes.
    // For podcast / duo briefings, readiness is governed by podcast_clips and story_audio rows.
    const isPodcast = activeMode() === 'podcast' || briefing.mode === 'podcast';
    const hosts = (briefing.voice?.id || '').split('+').filter(Boolean);
    const hasReadyMarkers = actualNotes.some((n) => n.note_key === READY_KEY);
    if (hasReadyMarkers && !isPodcast && hosts.length <= 1) {
      const voiceId = briefing.voice?.id || '';
      const isReady = actualNotes.some((n) => n.note_key === READY_KEY && n.voice === voiceId);
      if (!isReady) {
        if (targetDay === today) {
          const latest = await api.latestStoryDate(targetEd);
          if (latest && latest !== today) return loadStoryPack(latest);
        }
        return null;
      }
    }
    briefing.fresh = date === today;
    state.packContext = { rows: actualRows, settings, date, notes: actualNotes, fresh: briefing.fresh, podcastClips: actualPodcast, dailyPoll };
    return briefing;
  } catch {
    return null;  // no pack that day, or the story_audio table isn't there yet
  }
}

/* ----------------------------------------------------------------- loading */
/** One honest line under the brief: where it came from, and who read it. */
function setFootnote() {
  const el = $('footnote');
  if (el) el.textContent = '';
}

function dismissSplash() {
  const splash = document.getElementById('appSplash');
  if (splash && !splash.classList.contains('dismissed')) {
    splash.classList.add('dismissed');
    setTimeout(() => {
      try { splash.remove(); } catch {}
    }, 400);
  }
}
window.dismissSplash = dismissSplash;

function displayBriefing() {
  if (state.briefing) {
    try {
      player.load(state.briefing);
    } catch (err) {
      console.warn('[app] player.load caught error:', err);
    }
    try {
      const ed = state.edition || 'ca';
      const cachedData = { ...state.briefing, edition: ed };
      store.set('last-briefing', cachedData);
      store.set(`last-briefing-${ed}`, cachedData);
    } catch { /* ignore storage error */ }
  }
  setFootnote();
  renderHeader();
  renderHero();
  renderNotice();
  renderGuestBanner();
  renderPersonas();
  renderDateChips();
  renderSections();
  renderAllStoriesSheet();
  renderSavedStoriesList();
  renderSkipHint();
  syncDesktopTopbar();
  updateMenuDrawer();
  const storyInfo = getTargetStoryInfo();
  if (storyInfo.story || storyInfo.title || storyInfo.audio || storyInfo.hash || storyInfo.notFound || state.targetDateExpired) {
    if (state.targetDateExpired && !storyInfo.story) {
      showSharedStoryError({ date: state.targetDateExpired, expired: true });
      state.targetDateExpired = null;
    } else {
      handleStoryDeepLink(storyInfo);
    }
  }
  dismissSplash();
}
window.displayBriefing = displayBriefing;
window.updateMenuDrawer = updateMenuDrawer;
window.state = state;

async function loadArchive() {
  try {
    const [{ briefings }, storyDates] = await Promise.all([
      api.archive(),
      api.storyDates().catch(() => []),
    ]);
    state.archiveDates = [...new Set([...briefings.map((b) => b.date), ...storyDates])].sort().reverse();
  } catch { state.archiveDates = []; }
  renderDateChips();
}

/* ------------------------------------------------------------ tab pages */
async function switchTab(tab) {
  if (tab === 'settings') {
    openMenuDrawer();
    return;
  }
  if (tab === 'admin' && !isAdmin(state.profile)) return;
  currentTab = tab;
  trackEvent('screen_view', { screen_name: tab });
  document.querySelectorAll('#tabbar .tab').forEach((t) => {
    const on = t.dataset.tab === tab;
    t.classList.toggle('active', on);
    if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  for (const p of ['today', 'sources', 'admin']) {
    document.getElementById(`page-${p}`)?.classList.toggle('hidden', p !== tab);
  }
  window.scrollTo({ top: 0 });
  if (tab === 'sources' && !sourcesPage) {
    sourcesPage = new SourcesPage({ onDirty: syncSaveBar });
    try { await sourcesPage.load(); } catch (err) { recordError(err, 'sourcesPage.load'); toast("Couldn't load your sources.", { error: true }); }
  }
  if (tab === 'admin' && !adminPage) {
    adminPage = new AdminPage();
    try { await adminPage.load(); } catch (err) { recordError(err, 'adminPage.load'); toast("Couldn't load admin state.", { error: true, ms: 6000 }); }
  }
  // Back on Today the hero card takes over; the floating player returns when it scrolls away.
  if (tab === 'today') player.showMini();
  syncMini();
  syncSaveBar();
}

/** Floating mini-player docked above toolbar whenever a briefing is loaded. */
function syncMini() {
  const show = !!player.briefing;
  const mini = $('miniPlayer');
  if (mini) {
    mini.classList.toggle('show', show);
    mini.setAttribute('aria-hidden', show ? 'false' : 'true');
  }
}

function syncSaveBar() {
  const dirty = currentTab !== 'today' && Boolean(sourcesPage?.isDirty());
  $('saveBar')?.classList.toggle('hidden', !dirty);
  $('auxSaveBtn')?.classList.toggle('hidden', !dirty);
}

async function saveAll() {
  try {
    let storiesChanged = false;
    if (sourcesPage?.isDirty()) {
      await sourcesPage.save();
      storiesChanged = true;
    }
    toast('Saved.');
    if (storiesChanged && state.packContext) {
      if (sourcesPage?.draft?.stories) {
        state.packContext.settings = {
          ...state.packContext.settings,
          stories: sourcesPage.draft.stories,
          section_order: sourcesPage.draft.section_order,
        };
      }
      const { rows, settings, date, notes, fresh, podcastClips } = state.packContext;
      const targetInfo = getTargetStoryInfo();
      const briefing = buildPackBriefing(rows, settings, {
        date,
        voice: resolvePackVoice(rows, podcastClips, settings, targetInfo),
        notes,
        mode: activeMode(),
        podcastClips,
        targetStory: targetInfo.story,
        targetTitle: targetInfo.title,
        targetAudio: targetInfo.audio,
        targetSource: targetInfo.source,
        targetDur: targetInfo.dur,
        targetHash: targetInfo.hash,
        targetImage: targetInfo.image,
        targetScript: targetInfo.script,
        edition: state.edition,
        lengthPreset: state.lengthPreset || 'full',
        stings: true,
        dailyPoll: state.packContext?.dailyPoll || null,
      });
      if (briefing) {
        briefing.fresh = fresh;
        const curStory = player.storyFor(player.currentChapter());
        const curStoryId = curStory?.id;
        const offset = curStory ? Math.max(0, player.position - (curStory.start || 0)) : 0;
        const wasPlaying = !player.audio.paused;
        state.briefing = briefing;
        displayBriefing();
        if (curStoryId) {
          const target = briefing.stories?.find((s) => s.id === curStoryId);
          if (target) {
            player.seekTo((target.start || 0) + offset);
            if (wasPlaying) player.audio.play().catch(() => {});
          } else {
            player.seekTo(0);
          }
        }
      }
    }
  } catch (err) {
    toast(err.message, { error: true });
  }
  syncSaveBar();
}

function discardAll() {
  sourcesPage?.discard();
  syncSaveBar();
  toast('Changes discarded.');
}

/* ----------------------------------------------------------- Clean Player & Hamburger Settings */
let deleteAccountSheet = null;
let pendingMenuEdition = null;
let pendingMenuDate = null;
let initialMenuDate = null;
const PLAYBACK_SPEEDS = [1, 1.15, 1.25, 1.5, 0.9];

const EDITION_SHORT_LABELS = {
  ca: 'Canada',
  us: 'USA',
  in: 'India',
};

function isPushEnabled() {
  if (typeof localStorage !== 'undefined' && localStorage.getItem('hark_morning_alerts_disabled') === 'true') {
    return false;
  }
  if (typeof window !== 'undefined' && window.HarkNative) {
    const hasPerm = Boolean(window.HarkNative.hasNotificationPermission?.());
    const alertsPref = window.HarkNative.isMorningAlertsEnabled ? Boolean(window.HarkNative.isMorningAlertsEnabled()) : true;
    return hasPerm && alertsPref;
  }
  return (
    typeof Notification !== 'undefined'
    && Notification.permission === 'granted'
    && typeof localStorage !== 'undefined'
    && localStorage.getItem('hark_push_registered') === 'true'
  );
}

async function syncWebPushSubscription() {
  if (typeof window === 'undefined' || window.HarkNative) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    try { localStorage.removeItem('hark_push_registered'); } catch {}
    return;
  }
  if (localStorage.getItem('hark_morning_alerts_disabled') === 'true') return;
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager?.getSubscription?.();
    const publicKey = await api.vapidPublicKey().catch(() => '');
    if (!publicKey) return;
    if (!sub || localStorage.getItem('hark_push_registered') !== 'true') {
      await enablePush(publicKey);
    }
    updateMenuDrawer();
  } catch (err) {
    console.warn('[Push] Auto-sync failed:', err);
  }
}

let pushToggleInFlight = false;

async function toggleMorningAlerts() {
  if (pushToggleInFlight) return;
  pushToggleInFlight = true;
  const pushBtn = $('menuPushBtn');
  pushBtn?.setAttribute('aria-busy', 'true');
  try {
    const currentlyOn = isPushEnabled();
    const turnOn = !currentlyOn;

    if (!turnOn) {
      // User is toggling OFF Morning alerts
      try {
        localStorage.setItem('hark_morning_alerts_disabled', 'true');
        localStorage.removeItem('hark_push_registered');
      } catch {}
      if (typeof window !== 'undefined' && window.HarkNative) {
        try { window.HarkNative.setMorningAlertsEnabled?.(false); } catch {}
      } else {
        try {
          if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
            const reg = await navigator.serviceWorker.ready;
            const sub = await reg.pushManager?.getSubscription?.();
            if (sub) {
              await api.pushUnsubscribe(sub.toJSON()).catch(() => {});
              await sub.unsubscribe().catch(() => {});
            }
          }
        } catch (err) {
          console.warn('[Push] Unsubscribe error:', err);
        }
      }
      if (pushBtn) pushBtn.setAttribute('aria-checked', 'false');
      toast('Morning alerts turned off 🔕');
      updateMenuDrawer();
      return;
    }

    // User is toggling ON Morning alerts
    try {
      localStorage.removeItem('hark_morning_alerts_disabled');
    } catch {}

    if (typeof window !== 'undefined' && window.HarkNative) {
      syncNativeAlertsConfig(state.edition);
      if (!window.HarkNative.hasNotificationPermission?.()) {
        try {
          window.HarkNative.requestNotificationPermission?.();
          setTimeout(() => {
            const granted = Boolean(window.HarkNative.hasNotificationPermission?.());
            if (granted) {
              try { localStorage.removeItem('hark_morning_alerts_disabled'); } catch {}
              try { window.HarkNative.setMorningAlertsEnabled?.(true); } catch {}
              $('menuPushBtn')?.setAttribute('aria-checked', 'true');
              toast('Morning alerts enabled! You’ll get a ping when the new episode is out.');
              try { window.HarkNative.postNotification?.('Hark Daily', 'New episode alerts are now enabled.'); } catch (_) {}
            } else {
              try { localStorage.setItem('hark_morning_alerts_disabled', 'true'); } catch {}
              try { window.HarkNative.setMorningAlertsEnabled?.(false); } catch {}
              $('menuPushBtn')?.setAttribute('aria-checked', 'false');
              toast('Notification permission was not granted.', { error: true });
            }
            updateMenuDrawer();
          }, 1200);
        } catch (err) {
          toast(err.message || "Couldn't set up notifications.", { error: true });
        }
        return;
      }
      try { window.HarkNative.setMorningAlertsEnabled?.(true); } catch {}
      pushBtn?.setAttribute('aria-checked', 'true');
      toast('Morning alerts enabled! You’ll get a ping when the new episode is out.');
      updateMenuDrawer();
      return;
    }

    if (!pushSupported()) {
      try {
        localStorage.setItem('hark_morning_alerts_disabled', 'true');
        localStorage.removeItem('hark_push_registered');
      } catch {}
      pushBtn?.setAttribute('aria-checked', 'false');
      const msg = isIOS() && !isInstalled()
        ? 'Add Hark Daily to your Home Screen first to enable morning alerts.'
        : 'Push notifications require HTTPS and a supported browser.';
      toast(msg, { error: true, ms: 5000 });
      updateMenuDrawer();
      return;
    }

    const isDenied = typeof Notification !== 'undefined' && Notification.permission === 'denied';
    if (isDenied) {
      try {
        localStorage.setItem('hark_morning_alerts_disabled', 'true');
        localStorage.removeItem('hark_push_registered');
      } catch {}
      pushBtn?.setAttribute('aria-checked', 'false');
      toast('Notifications are blocked — allow them in browser site settings.', { error: true, ms: 5000 });
      updateMenuDrawer();
      return;
    }

    try {
      const hasGranted = typeof Notification !== 'undefined' && Notification.permission === 'granted';
      if (!hasGranted) {
        const perm = await requestNotificationPermission();
        if (perm !== 'granted') {
          try {
            localStorage.setItem('hark_morning_alerts_disabled', 'true');
            localStorage.removeItem('hark_push_registered');
          } catch {}
          pushBtn?.setAttribute('aria-checked', 'false');
          toast('Notification permission was not granted.', { error: true });
          updateMenuDrawer();
          return;
        }
      }

      const publicKey = await api.vapidPublicKey().catch(() => '');
      if (!publicKey) {
        throw new Error('Morning alerts unavailable — server notification key missing.');
      }
      await enablePush(publicKey);
      pushBtn?.setAttribute('aria-checked', 'true');
      toast('Morning alerts enabled! You will be notified before sunrise 🔔');
    } catch (err) {
      console.error('[Push] Setup error:', err);
      try {
        localStorage.setItem('hark_morning_alerts_disabled', 'true');
        localStorage.removeItem('hark_push_registered');
      } catch {}
      pushBtn?.setAttribute('aria-checked', 'false');
      toast(err.message || "Couldn't enable notifications.", { error: true });
    }
    updateMenuDrawer();
  } finally {
    pushToggleInFlight = false;
    pushBtn?.removeAttribute('aria-busy');
  }
}

function openMenuDrawer() {
  const { todayStr } = getLocalDateInfo();
  pendingMenuEdition = state.edition;
  initialMenuDate = state.selectedDate || todayStr;
  pendingMenuDate = initialMenuDate;
  updateMenuDrawer();
  $('menuDrawer')?.classList.remove('hidden');
  $('mainPlayerCanvas')?.setAttribute('inert', '');
}

function closeMenuDrawer() {
  pendingMenuEdition = null;
  pendingMenuDate = null;
  $('menuDrawer')?.classList.add('hidden');
  $('mainPlayerCanvas')?.removeAttribute('inert');
}

function hasPendingMenuChanges() {
  const { todayStr } = getLocalDateInfo();
  const curDate = state.selectedDate || todayStr;
  const edChanged = Boolean(pendingMenuEdition && pendingMenuEdition !== state.edition);
  const dateChanged = Boolean(pendingMenuDate && pendingMenuDate !== curDate);
  const sessionDateChanged = Boolean(initialMenuDate && curDate !== initialMenuDate);
  return edChanged || dateChanged || sessionDateChanged;
}

function updateMenuDrawer() {
  const { todayStr, yesterdayStr, tzHint } = getLocalDateInfo();
  const activeDate = pendingMenuDate || state.selectedDate || todayStr;

  const dateSelect = $('menuDateSelect');
  const tzEl = $('menuTimezoneText');
  if (tzEl) tzEl.textContent = tzHint;

  if (dateSelect) {
    // Generate dates: use state.archiveDates if available, plus rolling 7 days based on local time
    const dateSet = new Set(state.archiveDates || []);
    dateSet.add(todayStr);
    dateSet.add(yesterdayStr);
    try {
      const todayDate = new Date(`${todayStr}T12:00:00`);
      for (let i = 0; i < 7; i++) {
        const d = new Date(todayDate);
        d.setDate(todayDate.getDate() - i);
        dateSet.add(d.toLocaleDateString('en-CA'));
      }
    } catch {}
    const sortedDates = Array.from(dateSet).sort().reverse();
    if (activeDate && !sortedDates.includes(activeDate)) {
      sortedDates.unshift(activeDate);
    }

    const optionsHtml = sortedDates.map((d) => {
      let label = d;
      try {
        const parsed = new Date(`${d}T12:00:00`);
        const weekday = parsed.toLocaleDateString('en-US', { weekday: 'short' });
        const monthDay = parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        if (d === todayStr) {
          label = `Today — ${weekday}, ${monthDay}`;
        } else if (d === yesterdayStr) {
          label = `Yesterday — ${weekday}, ${monthDay}`;
        } else {
          label = `${weekday}, ${monthDay}`;
        }
      } catch {}
      const selected = d === activeDate ? ' selected' : '';
      return `<option value="${d}"${selected}>${label}</option>`;
    }).join('');

    if (dateSelect.innerHTML !== optionsHtml) {
      dateSelect.innerHTML = optionsHtml;
    }
    dateSelect.value = activeDate;
  }

  // Region Card
  const activeMenuEd = pendingMenuEdition || state.edition;
  const edDirty = Boolean(pendingMenuEdition && pendingMenuEdition !== state.edition);
  document.querySelectorAll('#menuRegionPills .clean-region-pill').forEach((pill) => {
    const on = pill.dataset.edition === activeMenuEd;
    pill.classList.toggle('active', on);
    pill.setAttribute('aria-pressed', String(on));
  });

  const unsavedEl = $('menuRegionUnsaved');
  if (unsavedEl) {
    unsavedEl.classList.toggle('hidden', !edDirty);
  }

  const regionNoteEl = $('menuRegionNote');
  if (regionNoteEl) {
    const fromName = EDITION_SHORT_LABELS[state.edition] || EDITIONS[state.edition]?.name || 'Canada';
    const toName = EDITION_SHORT_LABELS[activeMenuEd] || EDITIONS[activeMenuEd]?.name || 'Canada';
    if (edDirty) {
      regionNoteEl.textContent = `Changing from ${fromName} to ${toName}`;
      regionNoteEl.classList.add('is-dirty');
    } else {
      regionNoteEl.textContent = `Listening to ${toName} edition`;
      regionNoteEl.classList.remove('is-dirty');
    }
  }

  const versionEl = $('cleanDrawerVersion');
  if (versionEl && APP_VERSION) {
    const formattedVer = APP_VERSION.startsWith('v') ? APP_VERSION : `v${APP_VERSION}`;
    versionEl.textContent = `Hark Daily ${formattedVer}`;
  }

  // Settings rows
  const topicsVal = $('menuTopicsVal');
  if (topicsVal) {
    const secCount = (state.briefing?.sections || []).filter((sec) => {
      const stories = (state.briefing?.stories || []).filter(
        (s) => s.section === sec.key || s.section === sec.logicalKey || (s.section && s.section.startsWith(sec.logicalKey))
      );
      return (stories.length || sec.count || 0) > 0;
    }).length || 6;
    topicsVal.textContent = `All ${secCount}`;
  }

  const speedVal = $('menuSpeedVal');
  if (speedVal) {
    const s = Number(player?.speed || 1);
    speedVal.textContent = `${s.toFixed(2).replace(/\.?0+$/, '')}×`;
  }
  updateCleanSpeedDisplay();

  const pushBtn = $('menuPushBtn');
  if (pushBtn) {
    const pushOn = isPushEnabled();
    pushBtn.setAttribute('aria-checked', String(pushOn));
  }

  const installBtn = $('menuInstallBtn');
  const installLabel = $('menuInstallLabel');
  const installVal = $('menuInstallVal');
  if (installBtn) {
    const info = getBrowserInstallInfo();
    installBtn.classList.toggle('hidden', Boolean(info.installed));
    if (installLabel) installLabel.textContent = info.label;
    if (installVal) installVal.textContent = info.sub;
  }

  // Account row & drawer header account button
  const hasAccount = Boolean(state.profile?.id || state.profile?.email);
  const accountVal = $('menuAccountVal');
  const accountEmail = $('menuAccountEmail');
  const accountTray = $('menuAccountTray');
  const accountBtn = $('menuAccountBtn');
  const adminBtn = $('menuAdminBtn');
  const drawerAccountBtn = $('drawerAccountBtn');
  const drawerAccountLabel = $('drawerAccountLabel');

  if (drawerAccountBtn) {
    drawerAccountBtn.classList.toggle('signed-in', hasAccount);
    if (drawerAccountLabel) {
      drawerAccountLabel.textContent = 'Account';
    }
  }
  syncDesktopTopbar();

  if (accountVal) {
    accountVal.textContent = hasAccount ? 'Signed in' : 'Sign in';
  }
  if (accountEmail) {
    accountEmail.textContent = state.profile?.email ? `Signed in as ${state.profile.email}` : '';
  }
  if (!hasAccount && accountTray) {
    accountTray.classList.add('hidden');
    accountBtn?.setAttribute('aria-expanded', 'false');
  }
  if (adminBtn) {
    adminBtn.classList.toggle('hidden', !isAdmin(state.profile));
  }

  // Bottom Footer Bar (Close by default; Discard & Save changes when dirty)
  const isDirty = hasPendingMenuChanges();
  const footerBar = $('menuFooterBar');
  const saveBtn = $('menuSaveBtn');
  const discardBtn = $('menuDiscardBtn');

  if (footerBar) {
    footerBar.classList.toggle('has-changes', isDirty);
  }
  if (saveBtn) {
    saveBtn.classList.toggle('hidden', !isDirty);
  }
  if (discardBtn) {
    discardBtn.textContent = isDirty ? 'Discard' : 'Close';
  }
}

function updateCleanSpeedDisplay() {
  const s = Number(player?.speed || 1);
  const formatted = `${s.toFixed(2).replace(/\.?0+$/, '')}×`;
  const speedVal = $('cleanSpeedVal');
  if (speedVal) {
    speedVal.textContent = formatted;
  }
  const speedBtn = $('cleanSpeedBtn');
  if (speedBtn) {
    speedBtn.setAttribute('aria-label', `Playback speed: ${formatted}`);
    speedBtn.setAttribute('title', `Playback speed: ${formatted} (tap to cycle)`);
  }
  const menuSpeedVal = $('menuSpeedVal');
  if (menuSpeedVal) {
    menuSpeedVal.textContent = formatted;
  }
}

function cyclePlaybackSpeed() {
  const cur = Number(player?.speed || 1);
  const idx = PLAYBACK_SPEEDS.findIndex((s) => Math.abs(s - cur) < 0.04);
  const next = PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length];
  player.setRate(next);
  updateCleanSpeedDisplay();
  updateMenuDrawer();
  toast(`Playback speed: ${next.toFixed(2).replace(/\.?0+$/, '')}×`);
}

async function saveMenuChanges() {
  const { todayStr } = getLocalDateInfo();
  const curDate = state.selectedDate || todayStr;
  const dateDiff = Boolean(pendingMenuDate && pendingMenuDate !== curDate);
  const edDiff = Boolean(pendingMenuEdition && pendingMenuEdition !== state.edition);

  if (dateDiff) {
    state.selectedDate = pendingMenuDate === todayStr ? null : pendingMenuDate;
  }

  if (edDiff) {
    const nextEd = pendingMenuEdition;
    pendingMenuEdition = null;
    await setEdition(nextEd);
  } else if (dateDiff) {
    const nextDate = pendingMenuDate;
    pendingMenuDate = null;
    await selectDate(nextDate);
  }
  closeMenuDrawer();
}

async function discardMenuChanges() {
  if (!hasPendingMenuChanges()) {
    closeMenuDrawer();
    return;
  }
  const { todayStr } = getLocalDateInfo();
  pendingMenuEdition = state.edition;
  const revertDate = initialMenuDate || todayStr;
  pendingMenuDate = revertDate;
  if ((state.selectedDate || todayStr) !== revertDate) {
    await selectDate(revertDate);
  }
  updateMenuDrawer();
  toast('Changes discarded');
  closeMenuDrawer();
}

function openAuxSheet(tab) {
  if (tab === 'settings') {
    openMenuDrawer();
    return;
  }
  const aux = $('auxSheet');
  const title = $('auxTitle');
  if (title) {
    title.textContent = tab === 'sources' ? 'Sources & Topics' : 'Admin Mission Control';
  }
  if (aux) aux.classList.remove('hidden');
  switchTab(tab);
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function syncDesktopTopbar() {
  const nameEl = $('cleanDesktopEditionName');
  const dateEl = $('cleanDesktopEditionDate');
  const accountBtn = $('desktopAccountBtn');
  if (nameEl) {
    const label = EDITION_SHORT_LABELS[state.edition] || EDITIONS[state.edition]?.name || 'Canada';
    nameEl.textContent = `${label} Edition`;
  }
  if (dateEl) {
    const { todayStr, yesterdayStr } = getLocalDateInfo();
    const activeDate = state.selectedDate || state.briefing?.date || todayStr;
    dateEl.textContent = activeDate === todayStr ? 'Today' : (activeDate === yesterdayStr ? 'Yesterday' : activeDate);
  }
  if (accountBtn) {
    const hasAccount = Boolean(state.profile?.id || state.profile?.email);
    accountBtn.classList.toggle('signed-in', hasAccount);
  }
}

function fmtStoryDur(sec) {
  const n = Math.max(1, Math.round(Number(sec) || 20));
  return n < 60 ? `${n}s` : fmtTime(n);
}

function getSectionPillIcon(key) {
  const norm = String(key || '').replace(/_(us|in|ca)$/, '');
  switch (norm) {
    case 'top':
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
    case 'markets':
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></svg>';
    case 'ai':
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M19 3v3M20.5 4.5h-3"/></svg>';
    case 'tech':
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>';
    case 'politics':
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 22h16M2 9l10-7 10 7H2zm4 3v7m4-7v7m4-7v7m4-7v7"/></svg>';
    case 'entertainment':
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="17" x2="22" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/></svg>';
    case 'science':
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 2v7.31L4.35 19.5A2 2 0 0 0 6.09 22h11.82a2 2 0 0 0 1.74-2.5L14 9.31V2h-4z"/><path d="M8.5 2h7M7 16h10"/></svg>';
    case 'sports':
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M6 12c0-3.3 2.7-6 6-6s6 2.7 6 6-2.7 6-6 6-6-2.7-6-6zM4.93 4.93l4.24 4.24M14.83 14.83l4.24 4.24M19.07 4.93l-4.24 4.24M9.17 14.83l-4.24 4.24"/></svg>';
    case 'specials':
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2l2.4 7.4H22l-6 4.6 2.3 7L12 16.5 5.7 21l2.3-7-6-4.6h7.6L12 2z"/></svg>';
    default:
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>';
  }
}

function buildStoryThumbWrap(src, secKey, isCur) {
  const wrap = document.createElement('span');
  wrap.className = 'clean-story-thumb-wrap';
  const fallback = getDefaultCover(secKey || 'top');
  const img = document.createElement('img');
  img.className = 'clean-story-thumb';
  img.alt = '';
  img.loading = 'lazy';
  img.setAttribute('referrerpolicy', 'no-referrer');
  img.src = src || fallback;
  img.addEventListener('error', () => {
    if (img.src !== fallback && !img.dataset.fallbackApplied) {
      img.dataset.fallbackApplied = '1';
      img.src = fallback;
    }
  });
  wrap.appendChild(img);
  if (isCur) {
    const overlay = document.createElement('span');
    overlay.className = 'clean-story-thumb-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = player.isPlaying
      ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="3.5" height="14" rx="1"/><rect x="14" y="5" width="3.5" height="14" rx="1"/></svg>'
      : '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
    wrap.appendChild(overlay);
  }
  return wrap;
}

function renderAllStoriesSheet() {
  const b = state.briefing;
  if (!b) return;

  const countBadge = $('openAllStoriesLabel');
  if (countBadge) countBadge.textContent = `All ${b.stories.length}`;

  const curStory = player.currentStory?.() || b.stories.find((s) => s.id === player.current) || null;
  const activeStoryIdx = curStory ? b.stories.indexOf(curStory) + 1 : 0;
  let totalTodayCount = b.stories.length;
  if (Array.isArray(state.packContext?.rows) && state.packContext.rows.length) {
    const activeVoice = b.voice?.id || '';
    const uniqueDayKeys = new Set(
      state.packContext.rows
        .filter((r) => !activeVoice || !r.voice || r.voice === activeVoice)
        .map((r) => `${r.section || 'top'}:${r.rank ?? r.title ?? ''}`)
    );
    if (uniqueDayKeys.size > totalTodayCount) totalTodayCount = uniqueDayKeys.size;
  }

  const sub = $('allStoriesSub');
  if (sub) {
    sub.textContent = activeStoryIdx > 0
      ? `${totalTodayCount} stories today · Story ${activeStoryIdx} of ${b.stories.length}`
      : `${b.stories.length} stories today · tap to start listening`;
  }

  const progFill = $('allStoriesProgressFill');
  if (progFill) {
    const dur = player.total || b.duration || 0;
    const frac = dur > 0 ? Math.min(1, Math.max(0, (player.position || 0) / dur)) : 0;
    progFill.style.width = `${(frac * 100).toFixed(1)}%`;
  }

  // Group stories by section order (preserving fallback group for unmatched sections)
  const grouped = [];
  const usedIds = new Set();
  for (const sec of (b.sections || [])) {
    const filterKey = sec.logicalKey || sec.key;
    const secStories = b.stories.filter((s) => (
      !usedIds.has(s.id) && (s.section === sec.key || s.section === sec.logicalKey || (s.section && filterKey && s.section.startsWith(filterKey)))
    ));
    if (!secStories.length) continue;
    secStories.forEach((s) => usedIds.add(s.id));
    grouped.push({ key: filterKey, title: sec.title || filterKey, stories: secStories });
  }
  const leftoverStories = b.stories.filter((s) => !usedIds.has(s.id));
  if (leftoverStories.length) {
    grouped.push({ key: 'more', title: 'More stories', stories: leftoverStories });
  }

  // Single-row horizontally scrollable section filter pills
  const grid = $('cleanTopicGrid');
  if (grid) {
    const allPill = document.createElement('button');
    allPill.type = 'button';
    allPill.id = 'clearTopicFilterBtn';
    allPill.dataset.topic = 'all';
    const isAll = !state.activeTopicFilter;
    allPill.className = `clean-topic-pill${isAll ? ' is-selected' : ''}`;
    allPill.setAttribute('aria-pressed', String(isAll));
    allPill.textContent = 'All sections';
    allPill.addEventListener('click', () => {
      state.activeTopicFilter = null;
      renderAllStoriesSheet();
    });

    const sectionPills = grouped.map((grp) => {
      const isFiltered = state.activeTopicFilter === grp.key;
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.dataset.topic = grp.key;
      pill.className = `clean-topic-pill${isFiltered ? ' is-selected' : ''}`;
      pill.setAttribute('aria-pressed', String(isFiltered));
      pill.innerHTML = `<span class="clean-topic-pill-icon">${getSectionPillIcon(grp.key)}</span><span>${escapeHtml(grp.title)}</span><span class="clean-topic-pill-count">${grp.stories.length}</span>`;
      pill.addEventListener('click', () => {
        state.activeTopicFilter = (state.activeTopicFilter === grp.key) ? null : grp.key;
        renderAllStoriesSheet();
      });
      return pill;
    });

    grid.replaceChildren(allPill, ...sectionPills);
  }

  // Section-grouped story feed with rounded thumbnails
  const list = $('cleanStoriesList');
  if (list) {
    const activeFilter = state.activeTopicFilter;
    const visibleGroups = activeFilter ? grouped.filter((g) => g.key === activeFilter) : grouped;

    const groupNodes = visibleGroups.map((grp) => {
      const secWrap = document.createElement('section');
      secWrap.className = 'clean-section-group';
      secWrap.dataset.section = grp.key;

      const head = document.createElement('div');
      head.className = 'clean-section-group-head';
      const titleWrap = document.createElement('div');
      titleWrap.className = 'clean-section-group-title-wrap';
      titleWrap.innerHTML = `<span class="clean-section-group-icon">${getSectionPillIcon(grp.key)}</span><span class="clean-section-group-title">${escapeHtml(grp.title)}</span><span class="clean-section-group-count">${grp.stories.length}</span>`;

      const playSecBtn = document.createElement('button');
      playSecBtn.type = 'button';
      playSecBtn.className = 'clean-play-section-btn';
      playSecBtn.textContent = 'Play section';
      playSecBtn.addEventListener('click', () => {
        if (grp.stories[0]) {
          player.playChapter(grp.stories[0].id);
          $('allStoriesSheet')?.classList.add('hidden');
        }
      });
      head.append(titleWrap, playSecBtn);

      const itemsWrap = document.createElement('div');
      itemsWrap.className = 'clean-section-group-items';
      for (const story of grp.stories) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'clean-story-item';
        item.dataset.storyId = story.id;
        const isCur = player.current === story.id;
        if (isCur) item.classList.add('current');

        const thumbSrc = (story.image && !player.failedImages?.has(story.image))
          ? story.image
          : (story.image_url || getDefaultCover(story.section));
        const thumbWrap = buildStoryThumbWrap(thumbSrc, story.section, isCur);

        const textWrap = document.createElement('div');
        textWrap.className = 'clean-story-item-text';
        const safeTitle = escapeHtml(story.headline || story.title || 'Untitled');
        const safeSrc = escapeHtml(story.source ? story.source.split('·')[0].trim() : 'Daily News');
        const safeDur = escapeHtml(fmtStoryDur(story.duration || 20));
        const subHtml = isCur
          ? `<span class="clean-now-playing-label">Now playing</span><span aria-hidden="true">·</span><span>${safeSrc}</span><span aria-hidden="true">·</span><span class="clean-story-dur">${safeDur}</span>`
          : `<span>${safeSrc}</span><span aria-hidden="true">·</span><span class="clean-story-dur">${safeDur}</span>`;
        textWrap.innerHTML = `<div class="clean-story-item-title">${safeTitle}</div><div class="clean-story-item-sub">${subHtml}</div>`;

        item.append(thumbWrap, textWrap);
        item.addEventListener('click', () => {
          player.playChapter(story.id);
          $('allStoriesSheet')?.classList.add('hidden');
        });
        itemsWrap.appendChild(item);
      }

      secWrap.append(head, itemsWrap);
      return secWrap;
    });

    const specialChapters = activeFilter ? [] : (b.chapters || []).filter((c) => isSpecialSegmentId(c.id));
    if (specialChapters.length) {
      const secWrap = document.createElement('section');
      secWrap.className = 'clean-section-group';
      secWrap.dataset.section = 'specials';

      const head = document.createElement('div');
      head.className = 'clean-section-group-head';
      const titleWrap = document.createElement('div');
      titleWrap.className = 'clean-section-group-title-wrap';
      titleWrap.innerHTML = `<span class="clean-section-group-icon">${getSectionPillIcon('specials')}</span><span class="clean-section-group-title">Specials</span><span class="clean-section-group-count">${specialChapters.length}</span>`;

      const playSecBtn = document.createElement('button');
      playSecBtn.type = 'button';
      playSecBtn.className = 'clean-play-section-btn';
      playSecBtn.textContent = 'Play section';
      playSecBtn.addEventListener('click', () => {
        player.playChapter(specialChapters[0].id);
        $('allStoriesSheet')?.classList.add('hidden');
      });
      head.append(titleWrap, playSecBtn);

      const itemsWrap = document.createElement('div');
      itemsWrap.className = 'clean-section-group-items';
      for (const ch of specialChapters) {
        const wrap = document.createElement('div');
        wrap.className = 'clean-story-row-wrap';
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'clean-story-item';
        item.dataset.storyId = ch.id;
        const isCur = player.current === ch.id;
        if (isCur) item.classList.add('current');
        const isRewind = ch.id.startsWith('pod_weekend_rewind');
        const dur = Math.max(1, Math.round((ch.end || 0) - (ch.start || 0)));

        const thumbWrap = buildStoryThumbWrap(getDefaultCover('top'), 'top', isCur);
        const textWrap = document.createElement('div');
        textWrap.className = 'clean-story-item-text';
        const safeDur = escapeHtml(fmtStoryDur(dur));
        const subHtml = isCur
          ? `<span class="clean-now-playing-label">Now playing</span><span aria-hidden="true">·</span><span>Vatzy &amp; Mina</span><span aria-hidden="true">·</span><span class="clean-story-dur">${safeDur}</span>`
          : `<span>${isRewind ? 'REWIND' : 'BONUS'}</span><span aria-hidden="true">·</span><span>Vatzy &amp; Mina</span><span aria-hidden="true">·</span><span class="clean-story-dur">${safeDur}</span>`;
        textWrap.innerHTML = `<div class="clean-story-item-title">${escapeHtml(ch.title || (isRewind ? 'Weekend Rewind' : 'Bonus Segment'))}</div><div class="clean-story-item-sub">${subHtml}</div>`;
        item.append(thumbWrap, textWrap);
        item.addEventListener('click', () => {
          player.playChapter(ch.id);
          $('allStoriesSheet')?.classList.add('hidden');
        });

        const shareBtn = document.createElement('button');
        shareBtn.type = 'button';
        shareBtn.className = 'clean-story-share-btn';
        shareBtn.setAttribute('aria-label', `Share ${ch.title || (isRewind ? 'Weekend Rewind' : 'Bonus Segment')}`);
        shareBtn.title = isRewind ? 'Share Weekend Rewind' : 'Share Bonus Segment';
        shareBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4M8 8l4-4 4 4M5 12v7h14v-7"/></svg>';
        shareBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openShareModal(player.shareTargetFor(ch, null));
        });
        wrap.append(item, shareBtn);
        itemsWrap.appendChild(wrap);
      }

      secWrap.append(head, itemsWrap);
      groupNodes.push(secWrap);
    }

    list.replaceChildren(...groupNodes);
    const curQuery = $('cleanStoriesSearch')?.value || '';
    if (curQuery.trim()) filterAllStoriesList(curQuery);
  }
}

function filterAllStoriesList(q) {
  const query = (q || '').toLowerCase().trim();
  const list = $('cleanStoriesList');
  if (!list) return;
  let visibleTotal = 0;
  list.querySelectorAll('.clean-section-group').forEach((grp) => {
    let groupVisible = 0;
    grp.querySelectorAll('.clean-section-group-items > .clean-story-item, .clean-section-group-items > .clean-story-row-wrap').forEach((el) => {
      const match = query.length === 0 || el.textContent.toLowerCase().includes(query);
      el.classList.toggle('hidden', !match);
      if (match) groupVisible += 1;
    });
    grp.classList.toggle('hidden', groupVisible === 0);
    visibleTotal += groupVisible;
  });
  let emptyEl = list.querySelector('.clean-stories-empty');
  if (query.length > 0 && visibleTotal === 0) {
    if (!emptyEl) {
      emptyEl = document.createElement('div');
      emptyEl.className = 'clean-stories-empty';
      emptyEl.textContent = 'No stories match your search.';
      list.appendChild(emptyEl);
    }
  } else if (emptyEl) {
    emptyEl.remove();
  }
}

function openAllStoriesSheet() {
  renderAllStoriesSheet();
  syncAllStoriesTabs(state.allStoriesTab || 'today');
  renderSavedStoriesList();
  renderSkipHint();
  $('allStoriesSheet')?.classList.remove('hidden');
}

/* ------------------------------------------------------ engagement waves 1-3 */
function _localStore() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

function syncLengthPills() {
  const cur = state.lengthPreset || 'full';
  document.querySelectorAll('#cleanLengthBar .clean-length-pill').forEach((btn) => {
    const on = btn.dataset.length === cur;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', String(on));
  });
  const cycleBtn = $('cleanLengthCycleBtn');
  if (cycleBtn) {
    cycleBtn.textContent = cur === 'short' ? '3 min' : (cur === 'medium' ? '8 min' : 'Full');
  }
}

function setLengthPreset(preset) {
  const next = ['short', 'medium', 'full'].includes(preset) ? preset : 'full';
  if (state.lengthPreset === next) return;
  state.lengthPreset = next;
  store.set('length-preset', next);
  syncLengthPills();
  if (!state.packContext) return;
  const { rows, settings, date, notes, fresh, podcastClips, dailyPoll } = state.packContext;
  const targetInfo = getTargetStoryInfo();
  const briefing = buildPackBriefing(rows, settings, {
    date,
    voice: resolvePackVoice(rows, podcastClips, settings, targetInfo),
    notes,
    mode: activeMode(),
    podcastClips,
    targetStory: targetInfo.story,
    targetTitle: targetInfo.title,
    targetAudio: targetInfo.audio,
    targetSource: targetInfo.source,
    targetDur: targetInfo.dur,
    targetHash: targetInfo.hash,
    targetImage: targetInfo.image,
    targetScript: targetInfo.script,
    edition: state.edition,
    lengthPreset: next,
    stings: true,
    dailyPoll: dailyPoll || null,
  });
  if (!briefing) return;
  briefing.fresh = fresh;
  const wasPlaying = player.isPlaying;
  state.briefing = briefing;
  displayBriefing();
  if (wasPlaying) player.audio.play().catch(() => {});
  const label = next === 'short' ? '3 min' : next === 'medium' ? '8 min' : 'Full';
  toast(`${label} briefing ready (${briefing.stories.length} stories)`);
}

function renderStreakAndCatchUp() {
  const ls = _localStore();
  const today = new Date().toLocaleDateString('en-CA');
  const info = computeStreak(getListenHistory(ls), today);
  const badge = $('cleanStreakBadge');
  if (badge) {
    if (info.streak >= 1) {
      badge.textContent = `${info.streak}d streak`;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }
  const catchUpBtn = $('cleanCatchUpPill');
  if (catchUpBtn) {
    const gap = info.lastDate ? missedDayCount(info.lastDate, today) : 0;
    catchUpBtn.classList.toggle('hidden', gap < 2);
    if (gap >= 2) catchUpBtn.textContent = `Missed ${gap}d · 2-min catch-up`;
  }
  const savedCount = $('savedStoriesCount');
  if (savedCount) {
    const n = getSavedStories(ls).length;
    savedCount.textContent = String(n);
    savedCount.classList.toggle('is-zero', n === 0);
  }
}

function renderPollInto(container, poll, { date, edition } = {}) {
  if (!container) return;
  if (!poll || !Array.isArray(poll.options) || !poll.options.length) {
    container.classList.add('hidden');
    container.replaceChildren();
    return;
  }
  const ls = _localStore();
  const key = `${date || ''}:${edition || 'ca'}`;
  const stored = getStoredPollVote(ls, date, edition);
  const remote = state.pollResultsCache[key] || null;
  const totals = (remote && Array.isArray(remote.totals) && remote.totals.length === poll.options.length)
    ? remote.totals
    : (stored?.totals || null);
  const totalVotes = totals ? totals.reduce((a, b) => a + (Number(b) || 0), 0) : 0;
  const pickedIdx = stored ? stored.optionIdx : -1;

  const optsWrap = h('div', { class: 'clean-poll-options' });
  poll.options.forEach((optText, idx) => {
    const count = totals ? (Number(totals[idx]) || 0) : 0;
    const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
    const bar = h('span', { class: 'clean-poll-bar' });
    if (pickedIdx >= 0 || totalVotes > 0) bar.style.setProperty('--pct', `${pct}%`);
    const btn = h('button', {
      type: 'button',
      class: `clean-poll-opt${pickedIdx === idx ? ' is-picked' : ''}`,
      'aria-pressed': String(pickedIdx === idx),
      onclick: async (e) => {
        e.stopPropagation();
        const voterHash = getVoterHash(ls);
        const optimistic = mergeLocalVote(ls, date, edition, poll, idx);
        state.pollResultsCache[key] = optimistic;
        renderPollInto(container, poll, { date, edition });
        if (typeof api.voteDailyPoll === 'function' && date) {
          const remoteRes = await api.voteDailyPoll(date, edition || 'ca', voterHash, idx);
          if (remoteRes && Array.isArray(remoteRes.totals)) {
            const synced = mergeLocalVote(ls, date, edition, poll, idx, remoteRes);
            state.pollResultsCache[key] = synced;
            renderPollInto(container, poll, { date, edition });
          }
        }
        toast('Vote counted — check tomorrow’s opener!');
      },
    },
      bar,
      h('span', { class: 'clean-poll-label' }, String(optText)),
      (pickedIdx >= 0 || totalVotes > 0) ? h('span', { class: 'clean-poll-pct' }, `${pct}%`) : null,
    );
    optsWrap.appendChild(btn);
  });

  const metaText = totalVotes > 0
    ? `${totalVotes} vote${totalVotes === 1 ? '' : 's'} · Results woven into tomorrow’s opener`
    : '1-tap anonymous poll · Results shared in tomorrow’s opener';
  container.replaceChildren(
    h('div', { class: 'clean-poll-kicker' }, 'Daily listener poll'),
    h('p', { class: 'clean-poll-q' }, String(poll.question || '')),
    optsWrap,
    h('div', { class: 'clean-poll-meta' }, metaText),
  );
  container.classList.remove('hidden');
}

function getActivePoll() {
  return state.briefing?.daily_poll || buildFallbackPoll(state.briefing);
}

let lastEngStorySig = '';
window.syncStoryEngagementUI = (story, ch, isIntroOrBanter) => {
  const ls = _localStore();
  const key = story?.key || story?.id || '';
  const active = Boolean(story && !isIntroOrBanter);
  const bmBtn = $('cleanBookmarkBtn');
  if (bmBtn) {
    const saved = Boolean(key && isStorySaved(ls, key));
    bmBtn.classList.toggle('is-saved', saved);
    bmBtn.setAttribute('aria-pressed', String(saved));
    bmBtn.setAttribute('aria-label', saved ? 'Remove saved story' : 'Save story');
    bmBtn.disabled = !active;
  }
  const pts = active ? resolveDeeperPoints(story) : [];
  const poll = active ? getActivePoll() : null;
  const bStories = state.briefing?.stories || [];
  const isFeatured = Boolean(active && (
    story.story_format === 'pushback_debate'
    || (poll?.story_id && poll.story_id === story.id)
    || (poll?.story_section && poll.story_section === story.section && Number(poll.story_rank || 1) === Number(story.rank || 1))
    || (bStories.length && story === bStories[bStories.length - 1])
  ));
  const showPoll = Boolean(isFeatured && poll);
  const inlinePoll = $('cleanInlinePoll');
  if (inlinePoll) {
    if (showPoll) {
      renderPollInto(inlinePoll, poll, { date: state.briefing?.date, edition: state.edition });
    } else {
      inlinePoll.classList.add('hidden');
    }
  }
  const deeperWrap = $('cleanDeeperDetails');
  const deeperSection = $('cleanDeeperSection');
  const deeperList = $('cleanDeeperList');
  if (deeperWrap && deeperList) {
    deeperWrap.classList.remove('hidden');
    const hasDeeper = active && pts.length > 0;
    if (deeperSection) deeperSection.classList.toggle('hidden', !hasDeeper);
    deeperList.classList.toggle('hidden', !hasDeeper);
    const collapsedLabel = hasDeeper && showPoll
      ? 'Deeper · Poll'
      : (hasDeeper ? 'Deeper' : (showPoll ? 'Poll' : 'Transcript'));
    deeperWrap.dataset.collapsedLabel = collapsedLabel;
    const toggleLabel = $('cleanDeeperToggleLabel');
    if (toggleLabel) {
      toggleLabel.textContent = deeperWrap.open ? 'Hide' : collapsedLabel;
    }
    const sig = active ? `${key}|${pts.map((pt) => `${pt.label}:${pt.text}`).join('|')}` : '';
    if (active && lastEngStorySig !== sig) {
      lastEngStorySig = sig;
      deeperList.replaceChildren(...pts.map((pt) => h('li', {}, h('strong', {}, `${pt.label}:`), ` ${pt.text}`)));
    } else if (!active) {
      lastEngStorySig = '';
      deeperList.replaceChildren();
    }
  }
};

window.onManualSkipStory = (story) => {
  if (!story?.section) return;
  recordTopicSkip(_localStore(), story.section);
};

function renderSkipHint() {
  const hint = $('cleanSkipHint');
  if (!hint) return;
  const sug = getTopicSkipSuggestion(_localStore());
  if (!sug) {
    hint.classList.add('hidden');
    hint.replaceChildren();
    return;
  }
  hint.replaceChildren(
    h('span', {}, `Skipped ${sug.label} ${sug.count}× — want fewer ${sug.label} stories in Sources?`),
    h('button', {
      type: 'button',
      onclick: () => {
        dismissTopicSkipSuggestion(_localStore(), sug.section);
        hint.classList.add('hidden');
      },
    }, 'Dismiss'),
  );
  hint.classList.remove('hidden');
}

function syncAllStoriesTabs(tab) {
  const next = ['today', 'saved', 'catchup'].includes(tab) ? tab : 'today';
  state.allStoriesTab = next;
  document.querySelectorAll('#allStoriesTabs .clean-sheet-tab').forEach((btn) => {
    const on = btn.dataset.sheetTab === next;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  $('allStoriesTodayPane')?.classList.toggle('hidden', next !== 'today');
  $('allStoriesSavedPane')?.classList.toggle('hidden', next !== 'saved');
  $('allStoriesCatchUpPane')?.classList.toggle('hidden', next !== 'catchup');
}

function renderSavedStoriesList() {
  const ls = _localStore();
  const list = $('cleanSavedList');
  const countEl = $('savedStoriesCount');
  const items = getSavedStories(ls);
  if (countEl) {
    countEl.textContent = String(items.length);
    countEl.classList.toggle('is-zero', items.length === 0);
  }
  if (!list) return;
  if (!items.length) {
    list.replaceChildren(h('div', { class: 'clean-saved-empty' }, 'No saved stories yet. Tap the bookmark icon on any card to save it here.'));
    return;
  }
  list.replaceChildren(...items.map((item) => {
    const safeUrl = safeExternalUrl(item.url);
    return h('div', { class: 'clean-saved-item' },
      h('div', { class: 'clean-saved-item-main' },
        h('div', { class: 'clean-saved-item-title' }, item.headline),
        h('div', { class: 'clean-saved-item-meta' }, [item.source ? item.source.split('·')[0].trim() : '', item.date].filter(Boolean).join(' · ')),
      ),
      h('div', { class: 'clean-saved-item-actions' },
        safeUrl ? h('a', { class: 'clean-catchup-pill', href: safeUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Read') : null,
        h('button', {
          type: 'button',
          class: 'clean-catchup-pill',
          'aria-label': `Remove ${item.headline}`,
          onclick: () => {
            toggleSavedStory(ls, item);
            renderSavedStoriesList();
            if (window.syncStoryEngagementUI) {
              window.syncStoryEngagementUI(player.currentStory?.() || null, player.currentChapter?.() || null, false);
            }
          },
        }, 'Remove'),
      ),
    );
  }));
}

async function loadCatchUpBriefing() {
  toast('Building your 2-min catch-up…');
  const ed = state.edition || 'ca';
  try {
    const dates = await api.storyDates(ed);
    const targetDates = (dates || []).slice(0, 5);
    const packs = await Promise.all(targetDates.map(async (d) => {
      const fast = typeof api.storyPackFast === 'function' ? await api.storyPackFast(d, ed).catch(() => null) : null;
      if (fast?.rows?.length) return { date: d, rows: fast.rows };
      const rows = await api.storyAudio(d).catch(() => []);
      return { date: d, rows };
    }));
    const catchUp = buildCatchUpBriefing(packs, ed);
    if (!catchUp) {
      toast('Not enough recent episodes for a catch-up yet.');
      return;
    }
    state.briefing = catchUp;
    state.activeTopicFilter = null;
    $('allStoriesSheet')?.classList.add('hidden');
    displayBriefing();
    player.loadClip(0, { seek: 0, autoplay: true });
    toast(`2-Min Catch-Up ready (${catchUp.stories.length} top stories)`);
  } catch {
    toast("Couldn't build catch-up right now.", { error: true });
  }
}

function renderSpeedCheckQuiz() {
  const body = $('speedCheckBody');
  const details = $('speedCheckDetails');
  if (!body || !details) return;
  const quiz = buildSpeedCheckQuiz(state.briefing);
  details.open = false;
  if (!quiz.length) {
    details.classList.add('hidden');
    body.replaceChildren();
    return;
  }
  details.classList.remove('hidden');
  body.replaceChildren(...quiz.map((q, qIdx) => {
    const optsWrap = h('div', { class: 'speed-check-opts' });
    q.options.forEach((opt, oIdx) => {
      const btn = h('button', {
        type: 'button',
        class: 'speed-check-opt',
        onclick: () => {
          optsWrap.querySelectorAll('.speed-check-opt').forEach((b, bIdx) => {
            b.disabled = true;
            if (bIdx === q.answerIdx) b.classList.add('is-right');
            else if (bIdx === oIdx && oIdx !== q.answerIdx) b.classList.add('is-wrong');
          });
        },
      }, opt);
      optsWrap.appendChild(btn);
    });
    return h('div', { class: 'speed-check-q' }, h('p', {}, `${qIdx + 1}. ${q.question}`), optsWrap);
  }));
}

function openCaughtUpDialog() {
  const dlg = $('caughtUpDialog');
  if (!dlg) return;
  const ls = _localStore();
  const today = new Date().toLocaleDateString('en-CA');
  recordListenDay(ls, today, state.briefing?.stories?.length || 0);
  renderStreakAndCatchUp();
  const info = computeStreak(getListenHistory(ls), today);
  const sub = $('caughtUpSub');
  if (sub) {
    sub.textContent = info.streak >= 2
      ? `${info.streak}-day streak! You finished all ${state.briefing?.stories?.length || 0} stories.`
      : `You finished today's ${state.briefing?.stories?.length || 0}-story briefing.`;
  }
  const poll = getActivePoll();
  renderPollInto($('caughtUpPollCard'), poll, { date: state.briefing?.date, edition: state.edition });
  renderSpeedCheckQuiz();
  if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
}

function wireDialogLightDismiss(dialog) {
  if (!dialog || ('closedBy' in HTMLDialogElement.prototype)) return;
  const outside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
  dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e)) dialog.close(); });
}

function initEngagementUI() {
  syncLengthPills();
  renderStreakAndCatchUp();
  document.querySelectorAll('#cleanLengthBar .clean-length-pill').forEach((btn) => {
    btn.addEventListener('click', () => setLengthPreset(btn.dataset.length));
  });
  $('cleanLengthCycleBtn')?.addEventListener('click', () => {
    const order = ['short', 'medium', 'full'];
    const idx = order.indexOf(state.lengthPreset || 'full');
    setLengthPreset(order[(idx + 1) % order.length]);
  });
  const deeperDetails = $('cleanDeeperDetails');
  if (deeperDetails) {
    deeperDetails.addEventListener('toggle', () => {
      const toggleLabel = $('cleanDeeperToggleLabel');
      if (toggleLabel) {
        toggleLabel.textContent = deeperDetails.open ? 'Hide' : (deeperDetails.dataset.collapsedLabel || 'Deeper');
      }
    });
  }
  $('cleanDeeperCloseBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const d = $('cleanDeeperDetails');
    if (d) d.open = false;
  });
  $('cleanBookmarkBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const story = player.currentStory?.();
    if (!story) return;
    const { saved } = toggleSavedStory(_localStore(), story);
    window.syncStoryEngagementUI?.(story, player.currentChapter?.(), false);
    renderStreakAndCatchUp();
    toast(saved ? 'Saved story for later' : 'Removed from saved');
  });
  $('cleanCatchUpPill')?.addEventListener('click', loadCatchUpBriefing);
  $('startCatchUpBtn')?.addEventListener('click', loadCatchUpBriefing);
  document.querySelectorAll('#allStoriesTabs .clean-sheet-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      syncAllStoriesTabs(btn.dataset.sheetTab);
      if (btn.dataset.sheetTab === 'saved') renderSavedStoriesList();
    });
  });
  $('caughtUpShareBtn')?.addEventListener('click', () => {
    const s = state.briefing?.stories?.[0];
    if (s) window.openShareModal?.(s);
  });
  $('caughtUpReplayBtn')?.addEventListener('click', () => {
    $('caughtUpDialog')?.close?.();
    player.restart();
    player.audio.play().catch(() => {});
  });
  const caughtUpDlg = $('caughtUpDialog');
  if (caughtUpDlg) {
    caughtUpDlg.addEventListener('close', () => { caughtUpDlg.returnValue = ''; });
    wireDialogLightDismiss(caughtUpDlg);
  }
  player.addEventListener('finished', openCaughtUpDialog);
  let listenRecorded = false;
  player.audio?.addEventListener('timeupdate', () => {
    if (listenRecorded || !player.isPlaying) return;
    if (player.position >= 45) {
      listenRecorded = true;
      recordListenDay(_localStore(), new Date().toLocaleDateString('en-CA'), 0);
      renderStreakAndCatchUp();
    }
  });
}

/* ------------------------------------------------------------------ account modal & sign out */
async function performSignOut() {
  closeAccountModal();
  closeMenuDrawer();

  try {
    if (typeof api !== 'undefined' && api?.signOut) {
      await api.signOut();
    } else if (typeof sb !== 'undefined' && sb?.auth?.signOut) {
      await sb.auth.signOut();
    }
  } catch (err) {
    console.warn('[Auth] Remote signOut call error:', err);
  }

  // Clear local app profile
  state.profile = null;

  // Clear residual Supabase tokens in localStorage so session does not re-hydrate
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && (key.startsWith('sb-') || key.includes('auth-token') || key === 'supabase.auth.token')) {
        localStorage.removeItem(key);
      }
    }
  } catch (storageErr) {
    console.warn('[Auth] localStorage cleanup error:', storageErr);
  }

  syncAdminTab();
  renderHeader();
  renderGuestBanner();
  updateMenuDrawer();
  toast('Signed out cleanly. Continuing in guest mode.');
}

function openAccountModal() {
  const hasAccount = Boolean(state.profile?.id || state.profile?.email);
  if (!hasAccount) {
    closeAccountModal();
    openSignIn('menu');
    return;
  }
  const modal = $('accountModal');
  if (!modal) return;
  const emailEl = $('accountModalEmail');
  if (emailEl) {
    emailEl.textContent = state.profile?.email ? `Signed in as ${state.profile.email}` : 'Signed in';
  }
  const adminBtn = $('accountModalAdminBtn');
  if (adminBtn) {
    adminBtn.classList.toggle('hidden', !isAdmin(state.profile));
  }
  modal.classList.remove('hidden');
}

function closeAccountModal() {
  $('accountModal')?.classList.add('hidden');
}

/* ------------------------------------------------------------------ feedback modal & anti-bot */
function getFeedbackEndpoint() {
  const origin = window.location?.origin || '';
  const isLocalHost = origin.startsWith('http://localhost') || origin.startsWith('capacitor://');
  return isLocalHost ? 'https://hark.vattitude.ca/api/feedback' : '/api/feedback';
}
let feedbackOpenedAt = 0;
let feedbackCategory = 'Idea';
let feedbackStoryContext = null;
let pendingFeedbackContext = null;

const FEEDBACK_CATEGORIES = {
  Audio: {
    placeholder: 'Tell us what you heard, such as a name said wrong...',
    embedColor: 0xF59E0B
  },
  'Wrong info': {
    placeholder: 'Tell us what was incorrect or outdated in this summary...',
    embedColor: 0xEF4444
  },
  Bug: {
    placeholder: "Describe what went wrong or didn't work as expected...",
    embedColor: 0xEC4899
  },
  Idea: {
    placeholder: 'What feature or improvement would you like to see?',
    embedColor: 0x3B82F6
  }
};

function selectFeedbackCategory(cat = 'Idea') {
  if (!FEEDBACK_CATEGORIES[cat]) cat = 'Idea';
  feedbackCategory = cat;

  document.querySelectorAll('#feedbackCategories .feedback-cat-tile').forEach((tile) => {
    const isTarget = tile.dataset.cat === cat;
    tile.classList.toggle('active', isTarget);
    tile.setAttribute('aria-checked', String(isTarget));
  });

  const msgInput = $('feedbackMessage');
  if (msgInput) {
    msgInput.placeholder = FEEDBACK_CATEGORIES[cat].placeholder;
  }
}
window.selectFeedbackCategory = selectFeedbackCategory;

function openFeedbackModal(context = null) {
  // Post-login restriction: prompt sign in for anonymous visitors to eliminate bots
  const hasAccount = Boolean(state.profile?.id || state.profile?.email);
  if (!hasAccount) {
    pendingFeedbackContext = context || { general: true };
    closeFeedbackModal();
    $('menuDrawer')?.classList.add('hidden');
    openSignIn('feedback');
    toast('Please sign in to send feedback');
    return;
  }

  const modal = $('feedbackModal');
  if (!modal) return;
  feedbackOpenedAt = Date.now();

  feedbackStoryContext = context?.story || null;
  const initialCat = context?.category || (feedbackStoryContext ? 'Audio' : 'Idea');
  selectFeedbackCategory(initialCat);

  const subEl = $('feedbackSub');
  const contextEl = $('feedbackStoryContext');
  const headlineEl = $('feedbackStoryContextHeadline');
  const metaLineEl = $('feedbackStoryMetaLine');
  const thumbEl = $('feedbackStoryThumb');
  const idEl = $('feedbackStoryContextId');

  if (feedbackStoryContext && contextEl) {
    contextEl.classList.remove('hidden');
    if (headlineEl) {
      headlineEl.textContent = feedbackStoryContext.headline || feedbackStoryContext.title || 'Selected Article';
    }
    if (idEl) {
      idEl.textContent = feedbackStoryContext.id ? `ID: ${feedbackStoryContext.id}` : '';
    }
    if (metaLineEl) {
      const curPos = typeof player?.position === 'number' ? fmtTime(player.position) : '0:00';
      metaLineEl.textContent = `ABOUT THIS STORY · AT ${curPos}`;
    }
    if (thumbEl) {
      const imgUrl = feedbackStoryContext.image || feedbackStoryContext.image_url || feedbackStoryContext.cover_url || '';
      if (imgUrl) {
        thumbEl.src = imgUrl;
        thumbEl.style.display = 'block';
      } else {
        thumbEl.style.display = 'block';
        thumbEl.removeAttribute('src');
      }
    }
    if (subEl) subEl.textContent = 'Help us make Hark better';
  } else {
    contextEl?.classList.add('hidden');
    if (subEl) subEl.textContent = 'Help us make Hark better';
  }

  // Reply by email state
  const replySwitch = $('feedbackReplySwitch');
  if (replySwitch) {
    replySwitch.classList.add('on');
    replySwitch.setAttribute('aria-checked', 'true');
  }
  const replyEmailEl = $('feedbackReplyEmail');
  if (replyEmailEl) {
    replyEmailEl.textContent = state.profile?.email ? `to ${state.profile.email}` : '';
  }

  // Clear message and counters
  const msgInput = $('feedbackMessage');
  if (msgInput) {
    msgInput.value = '';
  }
  const counter = $('feedbackCharCount');
  if (counter) counter.textContent = '0/1000';

  // Clear honeypot
  const hp = $('feedbackHpWebsite');
  if (hp) hp.value = '';

  // Clear status banner
  const statusEl = $('feedbackStatus');
  if (statusEl) {
    statusEl.textContent = '';
    statusEl.className = 'feedback-status hidden';
  }

  const submitBtn = $('feedbackSubmitBtn');
  if (submitBtn) submitBtn.disabled = false;
  const submitText = $('feedbackSubmitText');
  if (submitText) submitText.textContent = 'Send feedback';

  modal.classList.remove('hidden');
  msgInput?.focus();
}
window.openFeedbackModal = openFeedbackModal;

function closeFeedbackModal() {
  $('feedbackModal')?.classList.add('hidden');
}

function showFeedbackStatus(msg, type = 'error') {
  const statusEl = $('feedbackStatus');
  if (!statusEl) return;
  statusEl.textContent = msg;
  statusEl.className = `feedback-status ${type}`;
  statusEl.classList.remove('hidden');
}

async function handleFeedbackSubmit(e) {
  e.preventDefault();

  // 1. Honeypot check (bots auto-fill hidden input)
  const hpValue = $('feedbackHpWebsite')?.value?.trim();
  if (hpValue) {
    // Fake success response to misdirect bot without executing webhook
    closeFeedbackModal();
    toast('Feedback received! Thank you for helping us make Hark better ❤️');
    return;
  }

  // 2. Speed-trap check (submitted too fast, < 2.0s)
  const duration = Date.now() - feedbackOpenedAt;
  if (duration < 2000) {
    showFeedbackStatus('Please take a moment to write your feedback.', 'error');
    return;
  }

  // 3. Rate limiting / Cooldown (minimum 60s cooldown between submissions)
  const lastSent = Number(localStorage.getItem('hark_feedback_last_sent') || 0);
  const now = Date.now();
  if (now - lastSent < 60000) {
    const waitSec = Math.ceil((60000 - (now - lastSent)) / 1000);
    showFeedbackStatus(`Please wait ${waitSec}s before sending another message.`, 'error');
    return;
  }

  // 4. Message length validation
  const message = $('feedbackMessage')?.value?.trim() || '';
  if (message.length < 5) {
    showFeedbackStatus('Please enter at least 5 characters for your message.', 'error');
    return;
  }

  // 5. Reply by email preference
  const isReplyOn = $('feedbackReplySwitch')?.classList.contains('on') ?? true;
  const userEmail = state.profile?.email || 'Authenticated User';
  const replyField = isReplyOn ? `Yes (${userEmail})` : 'No (reply not requested)';

  // 6. Sanitize Discord mentions
  const safeMessage = message.replace(/@(everyone|here)/gi, '@\u200b$1');

  // 7. Prepare Discord Rich Embed
  const submitBtn = $('feedbackSubmitBtn');
  const submitText = $('feedbackSubmitText');
  if (submitBtn) submitBtn.disabled = true;
  if (submitText) submitText.textContent = 'Sending...';

  const editionName = EDITIONS[state.edition]?.name || state.edition || 'Canada';
  const appVer = window.__APP_VERSION__ || 'Hark Daily v1.0.24';
  const payload = {
    category: feedbackCategory,
    message: safeMessage,
    reply_requested: isReplyOn,
    email: userEmail,
    edition: editionName,
    app_version: appVer,
    website: hpValue || '',
    story: feedbackStoryContext ? {
      id: feedbackStoryContext.id,
      headline: feedbackStoryContext.headline || feedbackStoryContext.title,
      source: feedbackStoryContext.source_name || feedbackStoryContext.source,
      section: feedbackStoryContext.section,
      position: typeof player?.position === 'number' ? `${fmtTime(player.position)} / ${fmtTime(player.duration || 0)}` : null
    } : null
  };

  try {
    const session = await api.session?.();
    const token = session?.access_token || '';
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await fetch(getFeedbackEndpoint(), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      throw new Error(`Server returned HTTP ${res.status}`);
    }

    localStorage.setItem('hark_feedback_last_sent', String(Date.now()));
    closeFeedbackModal();
    toast('Feedback received! Thank you for helping us make Hark better ❤️');
  } catch (err) {
    console.error('[Feedback] Webhook dispatch error:', err);
    showFeedbackStatus('Could not send feedback. Please try again later.', 'error');
    if (submitBtn) submitBtn.disabled = false;
    if (submitText) submitText.textContent = 'Send feedback';
  }
}

window.openAccountModal = openAccountModal;
window.closeAccountModal = closeAccountModal;
window.openFeedbackModal = openFeedbackModal;
window.closeFeedbackModal = closeFeedbackModal;
window.handleFeedbackSubmit = handleFeedbackSubmit;
window.performSignOut = performSignOut;
window.toggleMorningAlerts = toggleMorningAlerts;
window.isPushEnabled = isPushEnabled;

/* ------------------------------------------------------------------ events */
function bindEvents() {
  // Clean Player bindings
  deleteAccountSheet = new DeleteAccountSheet();

  $('cleanFormatPodcast')?.addEventListener('click', () => setBriefingMode('podcast'));
  $('cleanFormatFull')?.addEventListener('click', () => setBriefingMode('full'));

  $('openMenuBtn')?.addEventListener('click', openMenuDrawer);
  $('closeMenuBtn')?.addEventListener('click', closeMenuDrawer);
  $('menuDrawer')?.addEventListener('click', (e) => {
    if (e.target === $('menuDrawer')) {
      closeMenuDrawer();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('sharedStoryNotFoundModal')?.classList.contains('hidden')) {
        closeSharedStoryError();
        return;
      }
      if (!$('feedbackModal')?.classList.contains('hidden')) {
        closeFeedbackModal();
        return;
      }
      if (!$('accountModal')?.classList.contains('hidden')) {
        closeAccountModal();
        return;
      }
      if (!$('menuDrawer')?.classList.contains('hidden')) {
        closeMenuDrawer();
      }
    }
  });

  // Shared Story Not Found / Expired Modal Handlers
  $('sharedErrorCloseBtn')?.addEventListener('click', closeSharedStoryError);
  $('sharedErrorBrowseBtn')?.addEventListener('click', () => {
    closeSharedStoryError();
    openAllStoriesSheet();
  });
  $('sharedErrorListenTodayBtn')?.addEventListener('click', () => {
    closeSharedStoryError();
    if (player && !player.isPlaying) {
      player.play().catch(() => {});
    }
  });
  $('sharedStoryNotFoundModal')?.addEventListener('click', (e) => {
    if (e.target === $('sharedStoryNotFoundModal')) closeSharedStoryError();
  });

  // Header Account Button in Menu Drawer
  $('drawerAccountBtn')?.addEventListener('click', () => {
    const hasAccount = Boolean(state.profile?.id || state.profile?.email);
    if (!hasAccount) {
      closeMenuDrawer();
      openSignIn('menu');
    } else {
      openAccountModal();
    }
  });

  // Account Modal Dialog Handlers
  $('accountModalCloseBtn')?.addEventListener('click', closeAccountModal);
  $('accountModal')?.addEventListener('click', (e) => {
    if (e.target === $('accountModal')) closeAccountModal();
  });
  $('accountModalAdminBtn')?.addEventListener('click', () => {
    closeAccountModal();
    closeMenuDrawer();
    openAuxSheet('admin');
  });
  $('accountModalSignOutBtn')?.addEventListener('click', performSignOut);
  $('accountModalDeleteBtn')?.addEventListener('click', () => {
    closeAccountModal();
    closeMenuDrawer();
    if (deleteAccountSheet) {
      deleteAccountSheet.open(state.profile?.email);
    }
  });

  // Feedback Action Button & Modal Handlers
  $('drawerFeedbackBtn')?.addEventListener('click', () => openFeedbackModal());
  $('feedbackCloseBtn')?.addEventListener('click', closeFeedbackModal);
  $('feedbackCancelBtn')?.addEventListener('click', closeFeedbackModal);
  $('feedbackModal')?.addEventListener('click', (e) => {
    if (e.target === $('feedbackModal')) closeFeedbackModal();
  });
  $('feedbackForm')?.addEventListener('submit', handleFeedbackSubmit);
  $('feedbackMessage')?.addEventListener('input', (e) => {
    const counter = $('feedbackCharCount');
    if (counter) counter.textContent = `${e.target.value.length}/1000`;
  });
  document.querySelectorAll('#feedbackCategories .feedback-cat-tile').forEach((tile) => {
    tile.addEventListener('click', () => {
      selectFeedbackCategory(tile.dataset.cat || 'Idea');
    });
  });
  $('feedbackReplySwitch')?.addEventListener('click', () => {
    const sw = $('feedbackReplySwitch');
    if (!sw) return;
    const isOn = sw.classList.toggle('on');
    sw.setAttribute('aria-checked', String(isOn));
  });

  // NEWS FROM: Multi-day date selector dropdown
  $('menuDateSelect')?.addEventListener('change', async (e) => {
    const chosenDate = e.target.value;
    if (chosenDate) {
      pendingMenuDate = chosenDate;
      updateMenuDrawer();
      await selectDate(chosenDate);
      updateMenuDrawer();
    }
  });

  // Region pill buttons (requires Save / Discard)
  document.querySelectorAll('#menuRegionPills .clean-region-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      const ed = pill.dataset.edition;
      if (ed && EDITIONS[ed]) {
        pendingMenuEdition = ed;
        updateMenuDrawer();
      }
    });
  });

  // Homepage Scrubber Controls: Restart and Playback Speed
  $('cleanRestartBtn')?.addEventListener('click', () => {
    player?.restart();
    toast('Restarted episode from start ↺');
  });
  $('cleanSpeedBtn')?.addEventListener('click', cyclePlaybackSpeed);
  window.addEventListener('playbackspeedchange', updateCleanSpeedDisplay);
  updateCleanSpeedDisplay();

  // Floating report story / audio issue button on news player card
  $('cleanReportBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const curStory = player?.currentStory?.() || state.briefing?.stories?.[0];
    openFeedbackModal({ story: curStory, category: 'Audio' });
  });

  // Drawer version reload / check for updates button
  $('cleanDrawerVersionBtn')?.addEventListener('click', async function() {
    this.classList.add('is-checking');
    const span = this.querySelector('span');
    if (span) span.textContent = 'Checking…';
    toast('Checking for app updates…');
    if ('serviceWorker' in navigator) {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) {
          await reg.update();
          if (reg.waiting) {
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          }
        }
      } catch {}
    }
    setTimeout(() => {
      window.location.reload();
    }, 450);
  });

  // Settings & Actions rows
  $('menuTopicsBtn')?.addEventListener('click', () => {
    closeMenuDrawer();
    openAllStoriesSheet();
  });
  $('menuSourcesBtn')?.addEventListener('click', () => {
    closeMenuDrawer();
    openAuxSheet('sources');
  });
  $('menuSpeedBtn')?.addEventListener('click', cyclePlaybackSpeed);
  $('menuRestartBtn')?.addEventListener('click', () => {
    closeMenuDrawer();
    player?.restart();
    toast('Restarted episode from start ↺');
  });
  $('menuPushBtn')?.addEventListener('click', toggleMorningAlerts);
  $('menuInstallBtn')?.addEventListener('click', install);
  $('menuAccountBtn')?.addEventListener('click', () => {
    const hasAccount = Boolean(state.profile?.id || state.profile?.email);
    if (!hasAccount) {
      closeMenuDrawer();
      openSignIn('menu');
      return;
    }
    const tray = $('menuAccountTray');
    const btn = $('menuAccountBtn');
    if (tray) {
      const hidden = tray.classList.toggle('hidden');
      btn?.setAttribute('aria-expanded', String(!hidden));
    }
  });
  $('menuAdminBtn')?.addEventListener('click', () => {
    closeMenuDrawer();
    openAuxSheet('admin');
  });
  $('menuDeleteAccountBtn')?.addEventListener('click', () => {
    closeMenuDrawer();
    if (deleteAccountSheet) deleteAccountSheet.open(state.profile?.email);
  });
  $('menuAuthBtn')?.addEventListener('click', () => {
    if (state.profile) {
      performSignOut();
    } else {
      closeMenuDrawer();
      openSignIn('menu');
    }
  });
  $('menuSaveBtn')?.addEventListener('click', saveMenuChanges);
  $('menuDiscardBtn')?.addEventListener('click', discardMenuChanges);

  // All Stories Sheet & Desktop Topbar bindings
  $('openAllStoriesBtn')?.addEventListener('click', openAllStoriesSheet);
  $('closeAllStoriesBtn')?.addEventListener('click', () => $('allStoriesSheet')?.classList.add('hidden'));
  $('allStoriesSheet')?.addEventListener('click', (e) => {
    if (e.target === $('allStoriesSheet')) $('allStoriesSheet')?.classList.add('hidden');
  });
  $('toggleStoriesSearchBtn')?.addEventListener('click', () => {
    const wrap = $('cleanStoriesSearchWrap');
    const btn = $('toggleStoriesSearchBtn');
    const input = $('cleanStoriesSearch');
    if (!wrap || !btn) return;
    const willOpen = wrap.classList.contains('hidden');
    wrap.classList.toggle('hidden', !willOpen);
    btn.classList.toggle('is-open', willOpen);
    btn.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) {
      input?.focus();
    } else if (input) {
      input.value = '';
      filterAllStoriesList('');
    }
  });
  $('clearTopicFilterBtn')?.addEventListener('click', () => {
    state.activeTopicFilter = null;
    renderAllStoriesSheet();
  });
  $('desktopEditionBtn')?.addEventListener('click', openMenuDrawer);
  $('desktopAccountBtn')?.addEventListener('click', () => {
    const hasAccount = Boolean(state.profile?.id || state.profile?.email);
    if (!hasAccount) {
      openSignIn('menu');
    } else {
      openAccountModal();
    }
  });
  $('cleanStoriesSearch')?.addEventListener('input', (e) => filterAllStoriesList(e.target.value));

  // Aux Sheet bindings
  $('closeAuxBtn')?.addEventListener('click', () => {
    $('auxSheet')?.classList.add('hidden');
    switchTab('today');
  });
  $('auxSheet')?.addEventListener('click', (e) => {
    if (e.target === $('auxSheet')) {
      $('auxSheet')?.classList.add('hidden');
      switchTab('today');
    }
  });
  document.querySelectorAll('#tabbar .tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));
  $('saveBtn').addEventListener('click', saveAll);
  $('auxSaveBtn')?.addEventListener('click', saveAll);
  $('discardBtn').addEventListener('click', discardAll);
  wireSheet($('confirmDialog'));
  $('miniPlayer').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    switchTab('today');
  });
  $('installBtn')?.addEventListener('click', install);
  wireSheet($('installSheet'));
  onInstallChange(() => { syncInstallBtn(); renderGuestBanner(); });
  $('topbarSignInBtn')?.addEventListener('click', () => openSignIn('topbar'));
  $('bannerCloseBtn')?.addEventListener('click', () => {
    localStorage.setItem('mb-guest-banner-dismissed', 'true');
    $('guestBanner')?.classList.add('hidden');
  });
  $('bannerSignInBtn')?.addEventListener('click', () => openSignIn('banner'));
  $('bannerInstallBtn')?.addEventListener('click', install);
  $('bannerPushBtn')?.addEventListener('click', bannerSetupPush);
  bindSignInModal();
  $('themeToggle')?.addEventListener('click', () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark'));
  document.addEventListener('mb-theme', syncThemeIcon);
  $('reportSend')?.addEventListener('click', sendReport);
  wireSheet($('reportSheet'));
  const shareSheet = $('shareSheet');
  if (shareSheet) wireSheet(shareSheet);

  // Lineup sheet modal
  const openLineup = () => {
    const sheet = $('lineupSheet');
    if (sheet) {
      if (typeof sheet.showModal === 'function') sheet.showModal();
      else sheet.classList.remove('hidden');
    }
  };
  window.openLineup = openLineup;
  $('openLineupBtn')?.addEventListener('click', openLineup);
  $('readerQueueBtn')?.addEventListener('click', openLineup);
  const lineupSheet = $('lineupSheet');
  if (lineupSheet) wireSheet(lineupSheet);
  $('lineupSearchInput')?.addEventListener('input', (e) => applySearch(e.target.value));

  // Search input & keyboard shortcut
  $('searchInput')?.addEventListener('input', (e) => applySearch(e.target.value));

  // Text size toggles
  document.querySelectorAll('#textSize button').forEach((btn) => {
    btn.addEventListener('click', () => setTextSize(btn.dataset.size));
  });

  // Action buttons
  $('editionSelect')?.addEventListener('change', (e) => setEdition(e.target.value));
  $('modeFullBtn')?.addEventListener('click', () => setBriefingMode('full'));
  $('modeRapidBtn')?.addEventListener('click', () => setBriefingMode('rapid'));
  $('modePodcastBtn')?.addEventListener('click', () => setBriefingMode('podcast'));
  $('reorderBtn')?.addEventListener('click', () => switchTab('sources'));
  $('playAllBtn')?.addEventListener('click', () => {
    player.seekTo(0);
    player.audio.play().catch(() => {});
  });
  const narrSheet = $('narratorSheet');
  if (narrSheet) wireSheet(narrSheet);
  const showPodcastVoiceBanner = () => {
    const banner = $('podcastVoiceBanner');
    if (!banner) return;
    banner.classList.remove('hidden');
    banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const openNarratorSheet = () => {
    if (activeMode() === 'podcast') {
      showPodcastVoiceBanner();
      return;
    }
    $('podcastVoiceBanner')?.classList.add('hidden');
    renderPersonas();
    narrSheet?.showModal();
  };
  $('narratorChip')?.addEventListener('click', openNarratorSheet);
  $('heroNarratorBtn')?.addEventListener('click', openNarratorSheet);

  $('bannerSwitchFullBtn')?.addEventListener('click', () => {
    $('podcastVoiceBanner')?.classList.add('hidden');
    setBriefingMode('full');
    renderPersonas();
    narrSheet?.showModal();
  });
  $('bannerDismissVoiceBtn')?.addEventListener('click', () => {
    $('podcastVoiceBanner')?.classList.add('hidden');
  });
  $('bannerCloseVoiceBtn')?.addEventListener('click', () => {
    $('podcastVoiceBanner')?.classList.add('hidden');
  });
  $('avatarBtn')?.addEventListener('click', () => switchTab('settings'));

  // Transcript full text / compact view toggle
  const transBox = $('transcript');
  const transExpandBtn = $('transcriptExpandBtn');
  const transExpandLabel = $('transcriptExpandLabel');
  transExpandBtn?.addEventListener('click', () => {
    const isExpanded = transBox?.classList.toggle('expanded');
    transExpandBtn.setAttribute('aria-expanded', String(!!isExpanded));
    if (transExpandLabel) transExpandLabel.textContent = isExpanded ? 'Compact' : 'Full text';
  });

  player.addEventListener('chapter', syncPlaying);
  player.addEventListener('chapter', followChapter);
  player.addEventListener('chapter', syncMini);
  player.addEventListener('chapter', renderAllStoriesSheet);
  player.addEventListener('state', syncPlaying);
  player.addEventListener('state', syncMini);
  player.addEventListener('state', renderAllStoriesSheet);
  // Follow-along stands down for a moment whenever the listener scrolls the page.
  const noteScroll = () => { lastScroll = Date.now(); };
  for (const ev of ['scroll', 'wheel', 'touchstart']) window.addEventListener(ev, noteScroll, { passive: true });

  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select, dialog[open]') || e.metaKey || e.ctrlKey) return;
    if (e.key === '/') {
      e.preventDefault();
      $('searchInput')?.focus();
      return;
    }
    if (e.key === ' ' || e.key === 'k') { e.preventDefault(); player.toggle(); }
    else if (e.key === 'ArrowRight') player.nextChapter();
    else if (e.key === 'ArrowLeft') player.prevChapter();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') renderHeader();
  });

  // Track clicks on external attribution & creator links (e.g. vattitude.ca in footers and legal sections)
  document.addEventListener('click', (e) => {
    const link = e.target.closest('a');
    if (!link) return;
    const href = link.getAttribute('href') || link.href || '';
    if ((href.includes('vattitude.ca') || href.includes('vattitude.me')) && !href.includes('hark.vattitude.ca')) {
      trackEvent('click_vattitude_footer', {
        link_url: href,
        link_text: (link.textContent || '').trim(),
        location: window.location.pathname || '/',
      });
      trackEvent('click', {
        link_url: href,
        link_domain: 'vattitude.ca',
        outbound: true,
      });
    }
  });
}

/* ----------------------------------------------------------------- sign in modal */
function dismissGuestBannerSoon() {
  localStorage.setItem('mb-guest-banner-dismissed', 'true');
  const pushBtn = $('bannerPushBtn');
  if (pushBtn) {
    const span = pushBtn.querySelector('span');
    if (span) span.textContent = 'Notifications enabled ✓';
    pushBtn.classList.add('glass-btn');
  }
  setTimeout(() => {
    const banner = $('guestBanner');
    if (banner && !banner.classList.contains('hidden')) {
      banner.style.transition = 'opacity 0.4s ease, transform 0.4s ease';
      banner.style.opacity = '0';
      banner.style.transform = 'translateY(-8px)';
      setTimeout(() => {
        banner.classList.add('hidden');
        banner.style.removeProperty('transition');
        banner.style.removeProperty('opacity');
        banner.style.removeProperty('transform');
      }, 400);
    }
  }, 2200);
}

async function bannerSetupPush() {
  if (window.HarkNative) {
    syncNativeAlertsConfig(state.edition);
    if (window.HarkNative.hasNotificationPermission()) {
      try { window.HarkNative.setMorningAlertsEnabled?.(true); } catch {}
      toast('Notifications are already active on this device.');
      dismissGuestBannerSoon();
      return;
    }
    try {
      const perm = await requestNotificationPermission();
      if (perm === 'granted' || window.HarkNative.hasNotificationPermission()) {
        try { window.HarkNative.setMorningAlertsEnabled?.(true); } catch {}
        toast('Notifications enabled! You’ll get a ping when the new episode is out.');
        try {
          window.HarkNative.postNotification('Hark Daily', 'New episode alerts are now enabled.');
        } catch (_) {}
        dismissGuestBannerSoon();
      } else {
        toast('Notification permission was not granted.', { error: true });
      }
    } catch (err) {
      toast(err.message || "Couldn't set up notifications.", { error: true });
    }
    return;
  }

  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    await syncWebPushSubscription();
    toast(isPushEnabled() ? 'Notifications are already active on this device.' : 'Permission granted — tap Morning alerts in the menu to register.');
    dismissGuestBannerSoon();
    return;
  }
  try {
    const perm = await requestNotificationPermission();
    if (perm === 'granted') {
      const publicKey = await api.vapidPublicKey().catch(() => '');
      if (!publicKey) {
        throw new Error('Morning alerts could not be registered — notification key unavailable.');
      }
      await enablePush(publicKey);
      try { localStorage.removeItem('hark_morning_alerts_disabled'); } catch {}
      updateMenuDrawer();
      toast('Notifications active! You will be notified when the new episode is ready.');
      dismissGuestBannerSoon();
    } else {
      toast(perm === 'denied' ? 'Notifications are blocked in browser settings.' : 'Permission was not granted.', { error: true });
    }
  } catch (err) {
    toast(err.message || "Couldn't set up notifications.", { error: true });
  }
}

function bindSignInModal() {
  const modal = $('signin');
  if (!modal) return;
  $('signinClose')?.addEventListener('click', closeSignIn);
  modal.addEventListener('click', (e) => { if (e.target.id === 'signin') closeSignIn(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeSignIn(); });

  const busy = (btn, on, label) => { if (btn) { btn.disabled = on; btn.textContent = label; } };
  const showErr = (msg) => {
    const errEl = $('loginError');
    if (errEl) {
      errEl.textContent = msg || '';
      errEl.classList.toggle('hidden', !msg);
    }
  };

  setupGoogleIdentityServices();

  $('googleBtn')?.addEventListener('click', async () => {
    showErr();
    const btn = $('googleBtn');
    const lbl = $('googleLabel');
    if (btn) btn.disabled = true;
    if (lbl) lbl.textContent = 'Opening Google…';
    try {
      await api.signInWithGoogle();
    } catch (ex) {
      showErr(/provider is not enabled|unsupported provider/i.test(ex.message)
        ? 'Google sign-in is not switched on yet. Use email instead.' : ex.message);
      if (btn) btn.disabled = false;
      if (lbl) lbl.textContent = 'Continue with Google';
    }
  });

  // If the user launched Chrome Custom Tabs or switched apps and returned without completing auth,
  // ensure the Google button is re-enabled so they aren't stuck on "Opening Google…".
  window.addEventListener('focus', () => {
    if (!state.profile) {
      const btn = $('googleBtn');
      const lbl = $('googleLabel');
      if (btn && btn.disabled) {
        btn.disabled = false;
        if (lbl) lbl.textContent = 'Continue with Google';
      }
    }
  });

  $('useEmail')?.addEventListener('click', () => {
    showErr();
    $('providerStep')?.classList.add('hidden');
    $('emailForm')?.classList.remove('hidden');
    $('loginEmail')?.focus();
  });

  let waitingEmail = '';
  let waitTimer = null;

  $('emailForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    showErr();
    waitingEmail = $('loginEmail')?.value.trim().toLowerCase() || '';
    const btn = $('sendCodeBtn');
    busy(btn, true, 'Sending…');
    try {
      await api.sendCode(waitingEmail);
      $('emailForm')?.classList.add('hidden');
      $('sentStep')?.classList.remove('hidden');
      $('codeForm')?.classList.add('hidden');
      $('signinTitle').textContent = 'Check your email';
      $('loginHint').textContent = `We sent a sign-in link to ${waitingEmail}. Open it on this device to sign in.`;

      clearInterval(waitTimer);
      waitTimer = setInterval(async () => {
        if (await api.session()) {
          clearInterval(waitTimer);
          closeSignIn();
          await enterApp();
        }
      }, 3000);
    } catch (ex) {
      showErr(ex.message);
    } finally {
      busy(btn, false, 'Email me a sign-in link');
    }
  });

  $('resendBtn')?.addEventListener('click', async () => {
    showErr();
    try {
      await api.sendCode(waitingEmail);
      toast('Sent a new link. Please check your inbox.');
    } catch (ex) {
      showErr(ex.message);
    }
  });

  $('showCode')?.addEventListener('click', () => {
    const cf = $('codeForm');
    if (cf) {
      cf.classList.toggle('hidden');
      if (!cf.classList.contains('hidden')) $('loginCode')?.focus();
    }
  });

  $('codeForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    showErr();
    const code = $('loginCode')?.value.trim();
    if (!code) return;
    const btn = $('verifyBtn');
    busy(btn, true, 'Signing in…');
    try {
      await api.verifyCode(waitingEmail, code);
      clearInterval(waitTimer);
      closeSignIn();
      await enterApp();
    } catch (ex) {
      showErr(/expired|invalid/i.test(ex.message) ? 'That code is wrong or has expired.' : ex.message);
    } finally {
      busy(btn, false, 'Sign in with code');
    }
  });

  $('changeEmail')?.addEventListener('click', () => {
    clearInterval(waitTimer);
    showErr();
    $('sentStep')?.classList.add('hidden');
    $('emailForm')?.classList.remove('hidden');
    $('signinTitle').textContent = 'Sign in to Hark Daily';
  });
}

/* ----------------------------------------------------------------- landing */
let landing = null;
let started = false;

async function showLanding() {
  document.body.classList.remove('booting');
  document.body.classList.add('signed-out');
  $('login')?.classList.remove('hidden');
  if (!landing) landing = new Landing({ onSignedIn: enterApp });
  await landing.show();
}

async function enterApp() {
  landing?.stop();
  document.body.classList.remove('booting', 'signed-out');
  $('login')?.classList.add('hidden');
  closeSignIn();
  if (typeof window !== 'undefined' && window.location?.hash?.includes('access_token')) {
    window.history?.replaceState?.(null, '', window.location.pathname);
  }
  if (started) {
    try {
      state.profile = await api.profile();
      const guest = store.get('guest-settings', null);
      if (guest && state.profile) {
        await api.saveSettings(guest);
        store.set('guest-settings', null);
      }
    } catch { /* guest */ }
    syncAdminTab();
    renderHeader();
    renderGuestBanner();
    if (pendingFeedbackContext) {
      const ctx = pendingFeedbackContext;
      pendingFeedbackContext = null;
      setTimeout(() => {
        openFeedbackModal(ctx.general ? null : ctx);
      }, 350);
    }
    return;
  }
  started = true;
  await start();
  syncNativeAlertsConfig(state.edition);
  syncWebPushSubscription();
  if (pendingFeedbackContext) {
    const ctx = pendingFeedbackContext;
    pendingFeedbackContext = null;
    setTimeout(() => {
      openFeedbackModal(ctx.general ? null : ctx);
    }, 350);
  }
  const voice = store.get('pending-voice', null);
  if (voice && !state.profile?.settings?.voice) {
    try { await api.saveSettings({ voice }); state.profile = await api.profile(); } catch { /* keep default */ }
  }
  store.set('pending-voice', null);
  syncAdminTab();
  const st = state.profile?.settings || {};
  if (state.profile && !st.onboarded) welcome.open(state.status);
  else if (state.profile && !st.push_offered && pushSupported() && (window.HarkNative ? !window.HarkNative.hasNotificationPermission() : (typeof Notification !== 'undefined' && Notification.permission === 'default'))) welcome.open(state.status);
}
window.enterApp = enterApp;

/* -------------------------------------------------------------------- boot */
async function start() {
  document.body.classList.remove('booting', 'signed-out');
  const { todayStr: today } = getLocalDateInfo();
  const urlParams = new URLSearchParams(window.location.search);
  const targetInfo = getTargetStoryInfo();
  const explicitDate = targetInfo.date || urlParams.get('date') || null;
  const targetDate = explicitDate || today;
  state.selectedDate = explicitDate;

  // 1. Instant optimistic paint from cached briefing (0 ms!)
  if (!state.briefing) {
    const curEd = state.edition || 'ca';
    const cached = store.get(`last-briefing-${curEd}`, null) || store.get('last-briefing', null);
    const canUseCache = cached && (!(targetInfo.date || urlParams.get('date')) || cached.date === targetDate)
      && (cached.edition === (targetInfo.edition || curEd))
      && (!targetInfo.hash || cached.stories?.some((s) => (s.key && s.key === targetInfo.hash) || storyKey(s) === targetInfo.hash))
      && (!targetInfo.title || cached.stories?.some((s) => titlesMatch(s.headline, targetInfo.title)))
      && (!targetInfo.story || cached.stories?.some((s) => s.id === targetInfo.story || s.key === targetInfo.story) || cached.chapters?.some((c) => c.id === targetInfo.story));
    if (canUseCache && (cached.stories?.length || cached.clips?.length)) {
      state.briefing = cached;
      state.briefingLoading = false;
      displayBriefing();
    } else {
      state.briefingLoading = true;
      renderNotice();
      renderGuestBanner();
      $('sections').replaceChildren(...Array.from({ length: 3 }, () => h('div', { class: 'skeleton' })));
    }
  }

  try {
    // Budgets stretch on a weak connection so a slow download is not dropped half way.
    // Only a timeout that actually wins counts as a slow signal; a request that finished in time must not.
    const withTimeout = (promise, ms, fallback = null) => {
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => { noteSlow(); resolve(fallback); }, timeoutFor(ms));
      });
      return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    };

    // 2. Fetch status, profile, AND requested date's pack in parallel with fail-safe timeouts
    const [status, profile, freshBriefing] = await Promise.all([
      withTimeout(api.status().catch(() => ({})), 3500, {}),
      withTimeout(api.profile().catch(() => null), 3500, null),
      withTimeout(loadStoryPack(targetDate), 8000, null)
    ]);
    state.status = status;
    state.profile = profile;
    syncAdminTab();
    applyPhotoMode(profile?.settings?.color_photos);
    renderHeader();
    renderGuestBanner();
    renderPersonas();

    // 3. Fallback to today / latest date if target date is not ready
    let briefing = freshBriefing;
    if (!briefing && targetDate !== today) {
      if (targetDate) {
        state.targetDateExpired = targetDate;
      }
      briefing = await withTimeout(loadStoryPack(today), 6000, null);
    }
    if (!briefing) {
      const latest = await withTimeout(api.latestStoryDate(state.edition), 4000, null);
      if (latest && latest !== today) {
        briefing = await withTimeout(loadStoryPack(latest), 6000, null);
      }
    }

    state.briefingLoading = false;
    if (briefing) {
      state.briefing = briefing;
      if (state.briefing?.podcastFallback) toast("Podcast isn't ready today, so here's the full brief.");
      noteOk();
      displayBriefing();
    } else {
      // Fallback: If no briefing could be loaded from network, seamlessly display the latest cached briefing
      const curEd = state.edition || 'ca';
      const cached = store.get(`last-briefing-${curEd}`, null) || store.get('last-briefing', null);
      if (cached && (cached.stories?.length || cached.clips?.length)) {
        state.briefing = cached;
        displayBriefing();
        toast('Showing your saved episode.', { ms: 3000 });
      } else {
        renderHeader();
        renderNotice();
        renderGuestBanner();
        renderHero();
        renderSections();
        const weak = isOffline() ? "You're offline, and there's no saved episode yet. Pull down to retry when you're back online."
          : isSlow() ? "The connection is too slow to load today's episode. Pull down to try again."
          : "Couldn't reach Hark Daily. Pull down to retry.";
        toast(weak, { error: true, ms: 6000 });
      }
    }

    // 4. Defer archive loading to background idle time (non-blocking!)
    if ('requestIdleCallback' in window) {
      requestIdleCallback(() => loadArchive().catch(() => {}));
    } else {
      setTimeout(() => loadArchive().catch(() => {}), 150);
    }
  } catch (err) {
    state.briefingLoading = false;
    recordError(err, 'loadBriefing');
    const curEd = state.edition || 'ca';
    const cached = store.get(`last-briefing-${curEd}`, null) || store.get('last-briefing', null);
    if (cached && (cached.edition === curEd) && (cached.audio_url?.startsWith('http') || cached.stories?.length)) {
      state.briefing = cached;
      displayBriefing();
      toast('Offline mode active. Showing your saved episode.', { error: true, ms: 5000 });
    } else {
      renderHeader();
      renderNotice();
      renderGuestBanner();
      renderHero();
      renderSections();
      toast("Couldn't reach Hark Daily. Please try again shortly.", { error: true, ms: 5000 });
    }
  } finally {
    document.body.classList.remove('booting', 'signed-out');
    dismissSplash();
  }
}

function initConsentPopup() {
  const popup = $('consentPopup');
  if (!popup) return;

  const current = (() => {
    try { return localStorage.getItem('hark-consent'); } catch (e) { return null; }
  })();

  // If already decided, don't show popup
  if (current === 'granted' || current === 'denied') return;

  // Gently reveal after a short delay so page paint is instantaneous
  setTimeout(() => {
    popup.classList.remove('hidden');
    requestAnimationFrame(() => popup.classList.add('show'));
  }, 1200);

  $('consentAccept')?.addEventListener('click', () => {
    try { localStorage.setItem('hark-consent', 'granted'); } catch (e) {}
    window.gtag?.('consent', 'update', { 'analytics_storage': 'granted' });
    popup.classList.remove('show');
    setTimeout(() => popup.classList.add('hidden'), 350);
    toast('Analytics cookies accepted ✓');
  });

  $('consentReject')?.addEventListener('click', () => {
    try { localStorage.setItem('hark-consent', 'denied'); } catch (e) {}
    window.gtag?.('consent', 'update', { 'analytics_storage': 'denied' });
    popup.classList.remove('show');
    setTimeout(() => popup.classList.add('hidden'), 350);
    toast('Analytics cookies rejected');
  });
}

export async function handleNativeAuthCallback(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return;
  const resetBtn = () => {
    const btn = $('googleBtn');
    const lbl = $('googleLabel');
    if (btn) btn.disabled = false;
    if (lbl) lbl.textContent = 'Continue with Google';
  };
  try {
    let search = '';
    let hash = '';
    const qIdx = rawUrl.indexOf('?');
    const hIdx = rawUrl.indexOf('#');
    if (qIdx !== -1) {
      search = hIdx !== -1 && hIdx > qIdx ? rawUrl.slice(qIdx + 1, hIdx) : rawUrl.slice(qIdx + 1);
    }
    if (hIdx !== -1) {
      hash = rawUrl.slice(hIdx + 1);
    }

    const params = new URLSearchParams(search);
    const hashParams = new URLSearchParams(hash);

    const errorDesc = params.get('error_description') || hashParams.get('error_description')
      || params.get('error') || hashParams.get('error');
    if (errorDesc) {
      resetBtn();
      toast(errorDesc, { error: true });
      return;
    }

    const code = params.get('code') || hashParams.get('code');
    if (code) {
      toast('Signing you in…');
      const { data, error } = await sb.auth.exchangeCodeForSession(code);
      if (error) {
        console.error('exchangeCodeForSession error:', error);
        resetBtn();
        toast(error.message || 'Authentication failed. Please try again.', { error: true });
        return;
      }
      if (data?.session) {
        toast('Signed in successfully! 👋');
        closeSignIn();
        $('menuDrawer')?.classList.add('hidden');
        setTimeout(enterApp, 0);
        return;
      }
    }

    const accessToken = hashParams.get('access_token') || params.get('access_token');
    const refreshToken = hashParams.get('refresh_token') || params.get('refresh_token');
    if (accessToken && refreshToken) {
      toast('Signing you in…');
      const { data, error } = await sb.auth.setSession({
        access_token: accessToken,
        refresh_token: refreshToken,
      });
      if (error) {
        console.error('setSession error:', error);
        resetBtn();
        toast(error.message || 'Authentication failed. Please try again.', { error: true });
        return;
      }
      if (data?.session) {
        toast('Signed in successfully! 👋');
        closeSignIn();
        $('menuDrawer')?.classList.add('hidden');
        setTimeout(enterApp, 0);
        return;
      }
    }
  } catch (err) {
    console.error('handleNativeAuthCallback error:', err);
    resetBtn();
    toast(err.message || 'Authentication failed.', { error: true });
  }
}
window.handleNativeAuthCallback = handleNativeAuthCallback;

export async function handleNativeGoogleIdToken(idToken) {
  const btn = $('googleBtn');
  const lbl = $('googleLabel');
  try {
    const data = await api.signInWithGoogleIdToken(idToken);
    if (data?.session || data?.user) {
      toast('Signed in with Google! 👋');
      closeSignIn();
      $('menuDrawer')?.classList.add('hidden');
      setTimeout(enterApp, 0);
      return;
    }
    closeSignIn();
    setTimeout(enterApp, 0);
  } catch (err) {
    console.error('handleNativeGoogleIdToken error:', err);
    if (btn) btn.disabled = false;
    if (lbl) lbl.textContent = 'Continue with Google';
    toast(err.message || 'Google sign-in failed.', { error: true });
  }
}
window.handleNativeGoogleIdToken = handleNativeGoogleIdToken;

export function handleNativeAuthCanceled() {
  const btn = $('googleBtn');
  const lbl = $('googleLabel');
  if (btn) btn.disabled = false;
  if (lbl) lbl.textContent = 'Continue with Google';
}
window.handleNativeAuthCanceled = handleNativeAuthCanceled;

export async function handleNativeAuthError(statusCode, errMsg) {
  const btn = $('googleBtn');
  const lbl = $('googleLabel');
  console.warn('Native Google Sign-In error:', statusCode, errMsg);

  // If code 10 (DEVELOPER_ERROR: keystore SHA-1 not linked in Google Console) or Play Services error,
  // fall back gracefully to the external Chrome Custom Tab OAuth so user is never blocked!
  if (statusCode === 10 || statusCode === 12500 || (errMsg && /code 10|developer_error/i.test(errMsg))) {
    try {
      if (lbl) lbl.textContent = 'Opening sign-in…';
      await api.fallbackToExternalOAuth();
      return;
    } catch (fallbackErr) {
      console.error('Fallback OAuth error:', fallbackErr);
    }
  }

  if (btn) btn.disabled = false;
  if (lbl) lbl.textContent = 'Continue with Google';
  toast(errMsg || 'Sign-in was not completed.', { error: true });
}
window.handleNativeAuthError = handleNativeAuthError;

/* -------------------------------------------------------- dynamic viewport */
function syncViewportHeight() {
  const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  if (vh && vh > 0) {
    document.documentElement.style.setProperty('--app-height', `${Math.round(vh)}px`);
  }
}
window.addEventListener('resize', syncViewportHeight, { passive: true });
window.addEventListener('orientationchange', syncViewportHeight, { passive: true });
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncViewportHeight, { passive: true });
}
syncViewportHeight();

/* -------------------------------------------------------- pull to refresh */
export async function refreshBriefing() {
  const { todayStr: today } = getLocalDateInfo();
  const targetDate = state.selectedDate || today;

  try {
    const withTimeout = (promise, ms, fallback = null) =>
      Promise.race([
        promise,
        new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
      ]);

    const [status, profile, freshBriefing] = await Promise.all([
      api.status().catch(() => ({})),
      api.profile().catch(() => null),
      withTimeout(loadStoryPack(targetDate), 8000, null)
    ]);
    if (status) state.status = status;
    if (profile) state.profile = profile;

    let briefing = freshBriefing;
    if (!briefing && targetDate !== today) {
      briefing = await withTimeout(loadStoryPack(today), 6000, null);
    }
    if (!briefing) {
      const latest = await withTimeout(api.latestStoryDate(state.edition), 4000, null);
      if (latest && latest !== today) {
        briefing = await withTimeout(loadStoryPack(latest), 6000, null);
      }
    }

    if (briefing) {
      state.briefing = briefing;
      displayBriefing();
      return { success: true, count: briefing.stories?.length || 0 };
    }
    const curEd = state.edition || 'ca';
    const cached = store.get(`last-briefing-${curEd}`, null) || store.get('last-briefing', null);
    if (cached && (cached.stories?.length || cached.clips?.length)) {
      state.briefing = cached;
      displayBriefing();
      return { success: true, count: cached.stories?.length || 0 };
    }
    renderHero();
    renderSections();
    return { success: true, count: 0 };
  } catch (err) {
    console.warn('refreshBriefing error:', err);
    throw err;
  }
}
window.refreshBriefing = refreshBriefing;

function initPullToRefresh() {
  const shell = document.getElementById('cleanShell');
  const pullEl = document.getElementById('cleanPullRefresh');
  const iconEl = document.getElementById('cleanPullIcon');
  const spinnerEl = document.getElementById('cleanPullSpinner');
  const checkEl = document.getElementById('cleanPullCheck');
  const textEl = document.getElementById('cleanPullText');
  const teleprompter = document.getElementById('transcriptBody');
  const deeperBody = document.querySelector('#cleanDeeperDetails .clean-deeper-body');

  if (!shell || !pullEl) return;

  let startY = 0;
  let startX = 0;
  let isTracking = false;
  let isRefreshing = false;
  let currentPull = 0;
  const PULL_THRESHOLD = 54;
  const MAX_PULL = 80;

  function resetPullUI() {
    pullEl.classList.remove('active');
    pullEl.classList.add('settled');
    pullEl.style.opacity = '0';
    pullEl.style.transform = 'translateY(-48px)';
    if (iconEl) iconEl.style.transform = 'rotate(0deg)';
    setTimeout(() => {
      if (!isRefreshing) {
        if (iconEl) iconEl.classList.remove('hidden');
        if (spinnerEl) spinnerEl.classList.add('hidden');
        if (checkEl) checkEl.classList.add('hidden');
        if (textEl) textEl.textContent = 'Pull to refresh';
      }
    }, 250);
  }

  shell.addEventListener('touchstart', (e) => {
    if (isRefreshing || e.touches.length !== 1) return;

    // Do not trigger if modal/drawer/sheet is open
    const menuOpen = !document.getElementById('menuDrawer')?.classList.contains('hidden');
    const storiesOpen = !document.getElementById('allStoriesSheet')?.classList.contains('hidden');
    if (menuOpen || storiesOpen) return;

    // If touching inside teleprompter or open Go Deeper drawer, only allow pull if scrolled to top
    if ((teleprompter && teleprompter.contains(e.target) && teleprompter.scrollTop > 2)
      || (deeperBody && deeperBody.contains(e.target) && deeperBody.scrollTop > 2)) {
      return;
    }

    startY = e.touches[0].clientY;
    startX = e.touches[0].clientX;
    isTracking = true;
    currentPull = 0;
  }, { passive: true });

  shell.addEventListener('touchmove', (e) => {
    if (!isTracking || isRefreshing || e.touches.length !== 1) return;

    const currentY = e.touches[0].clientY;
    const currentX = e.touches[0].clientX;
    const deltaY = currentY - startY;
    const deltaX = currentX - startX;

    // Ignore upward drag or dominant horizontal swipe
    if (deltaY <= 0 || Math.abs(deltaX) > Math.abs(deltaY)) {
      return;
    }

    // If teleprompter or open Go Deeper drawer has scrolled down, ignore
    if ((teleprompter && teleprompter.contains(e.target) && teleprompter.scrollTop > 2)
      || (deeperBody && deeperBody.contains(e.target) && deeperBody.scrollTop > 2)) {
      isTracking = false;
      return;
    }

    currentPull = Math.min(MAX_PULL, Math.pow(deltaY, 0.82));

    if (currentPull > 8) {
      if (e.cancelable) e.preventDefault();
      pullEl.classList.add('active');
      pullEl.classList.remove('settled');
      pullEl.style.opacity = `${Math.min(1, currentPull / 32)}`;
      pullEl.style.transform = `translateY(${currentPull}px)`;

      const progress = Math.min(1, currentPull / PULL_THRESHOLD);
      if (iconEl) iconEl.style.transform = `rotate(${progress * 180}deg)`;

      if (currentPull >= PULL_THRESHOLD) {
        if (textEl && textEl.textContent !== 'Release to refresh') {
          textEl.textContent = 'Release to refresh';
          try { navigator.vibrate?.(10); } catch {}
        }
      } else {
        if (textEl && textEl.textContent !== 'Pull to refresh') {
          textEl.textContent = 'Pull to refresh';
        }
      }
    }
  }, { passive: false });

  async function handleEnd() {
    if (!isTracking || isRefreshing) return;
    isTracking = false;

    if (currentPull >= PULL_THRESHOLD) {
      isRefreshing = true;
      pullEl.classList.remove('active');
      pullEl.classList.add('settled');
      pullEl.style.opacity = '1';
      pullEl.style.transform = 'translateY(52px)';

      if (iconEl) iconEl.classList.add('hidden');
      if (spinnerEl) spinnerEl.classList.remove('hidden');
      if (textEl) textEl.textContent = 'Checking for updates…';

      try {
        let updateAvailable = false;

        // Check for Service Worker update in parallel with story refresh
        const swCheckPromise = (async () => {
          if ('serviceWorker' in navigator) {
            try {
              const reg = await navigator.serviceWorker.getRegistration();
              if (reg) {
                await reg.update();
                if (reg.waiting || reg.installing) {
                  updateAvailable = true;
                  reg.waiting?.postMessage?.({ type: 'SKIP_WAITING' });
                }
              }
            } catch {}
          }
        })();

        await Promise.allSettled([refreshBriefing(), swCheckPromise]);
        try { navigator.vibrate?.(15); } catch {}
        if (spinnerEl) spinnerEl.classList.add('hidden');
        if (checkEl) checkEl.classList.remove('hidden');

        if (updateAvailable) {
          if (textEl) textEl.textContent = 'Updated app!';
          if (!window.player?.isActivePlayback) {
            setTimeout(() => {
              window.location.reload();
            }, 350);
            return;
          } else {
            toast('New app design ready · Refreshing after playback');
          }
        } else {
          if (textEl) textEl.textContent = 'Up to date';
        }
      } catch (err) {
        console.warn('Pull refresh error:', err);
        if (textEl) textEl.textContent = 'Refresh failed';
      }

      setTimeout(() => {
        isRefreshing = false;
        resetPullUI();
      }, 650);
    } else {
      resetPullUI();
    }
  }

  shell.addEventListener('touchend', handleEnd, { passive: true });
  shell.addEventListener('touchcancel', handleEnd, { passive: true });
}

async function checkAppUpdate(silent = true) {
  if (!('serviceWorker' in navigator)) return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return false;
    await reg.update();
    if (reg.waiting || reg.installing) {
      reg.waiting?.postMessage?.({ type: 'SKIP_WAITING' });
      if (!silent && !window.player?.isActivePlayback) {
        window.location.reload();
      }
      return true;
    }
  } catch (err) {
    console.warn('[SW] checkAppUpdate failed:', err);
  }
  return false;
}

function initAppLifecycle() {
  const onAppForeground = () => {
    checkAppUpdate(true);
    if (!state.selectedDate && state.briefing?.date && state.briefing.date !== getLocalDateInfo().todayStr && !player.isPlaying) {
      refreshBriefing().catch(() => {});
    }
  };

  // 1. Capacitor native app resume
  if (window.Capacitor?.Plugins?.App) {
    try {
      window.Capacitor.Plugins.App.addListener('appStateChange', (appState) => {
        if (appState?.isActive) {
          onAppForeground();
        }
      });
    } catch {}
  }

  // 2. Web visibilitychange (PWA & browser)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      onAppForeground();
    }
  });
}

async function init() {
  window.__harkBooted = true; // lets the boot splash in index.html know the app script is running
  window.addEventListener('error', (e) => { recordError(e.error || e.message, 'window.onerror'); });
  window.addEventListener('unhandledrejection', (e) => { recordError(e.reason, 'window.unhandledrejection'); });
  syncThemeIcon();
  if (typeof matchMedia === 'function') {
    try {
      matchMedia('(prefers-color-scheme: dark)')?.addEventListener?.('change', syncThemeIcon);
    } catch {}
  }
  setTextSize(localStorage.getItem('mb-text-size') || 'md');
  initNetwork(toast);
  bindEvents();
  initAppLifecycle();
  syncInstallBtn();
  syncAdminTab();
  syncEditionPicker();
  const drawerVer = $('cleanDrawerVersion');
  if (drawerVer && APP_VERSION) {
    const formattedVer = APP_VERSION.startsWith('v') ? APP_VERSION : `v${APP_VERSION}`;
    drawerVer.textContent = `Hark Daily ${formattedVer}`;
  }

  if (window.HarkNative?.getPendingAuthUri) {
    try {
      const pending = window.HarkNative.getPendingAuthUri();
      if (pending) {
        handleNativeAuthCallback(pending);
      }
    } catch (e) {
      console.warn('Failed to retrieve pending auth uri:', e);
    }
  }
  if (!store.get('edition', null)) {
    detectEditionFromIp().then((ipEd) => {
      if (ipEd && ipEd !== state.edition && !store.get('edition', null)) {
        setEdition(ipEd);
      }
    }).catch(() => {});
  }
  initConsentPopup();
  initPullToRefresh();
  initEngagementUI();
  renderHeader();
  renderNotice();
  renderGuestBanner();
  renderPersonas();
  if ('serviceWorker' in navigator) {
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!refreshing) {
        refreshing = true;
        // Cleanly reload to activate the latest shell if not actively playing
        if (!window.player?.isActivePlayback) {
          window.location.reload();
        }
      }
    });
    navigator.serviceWorker.register('/sw.js').then((reg) => {
      reg.update().catch(() => {});
    }).catch(() => {});
  }
  sb.auth.onAuthStateChange(async (event, session) => {
    if (event === 'SIGNED_OUT') {
      started = false;
      state.profile = null;
      syncAdminTab();
      renderHeader();
      renderGuestBanner();
      updateMenuDrawer();
      toast('Signed out. Continuing in guest mode.');
    } else if (session && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION')) {
      closeSignIn();
      setTimeout(enterApp, 0);
    }
  });
  try {
    const withTimeout = (promise, ms, fallback = null) =>
      Promise.race([
        promise,
        new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
      ]);
    const sessionTask = withTimeout(api.session(), 3000, null).catch(() => null);
    await enterApp();
    await sessionTask;
  } catch (err) {
    recordError(err, 'app.init');
    await enterApp();
  } finally {
    document.body.classList.remove('booting', 'signed-out');
    dismissSplash();
  }
}

window.initApp = init;

const isNodeEnv = typeof process !== 'undefined' && Boolean(process?.versions?.node);
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !isNodeEnv) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => init());
  } else {
    init();
  }
}
