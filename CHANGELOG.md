# Changelog

All notable changes to the **Morning Brief** project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

---

## [1.0.36] - 2026-12-27

### Fixed
- **Full-bleed top hero stage (`web/index.html`, `web/css/styles.css`, `web/js/player.js`)**: Expanded the crisp story hero image via `.editorial-hero-stage` (`top: 0`, `height: 57dvh` mobile / `58vh` desktop) down to the metadata row with a smooth bottom alpha mask dissolving into the dark blurred color-bleed backdrop (`#ambientStoryBackdrop`).
- **Decoupled section IDs from display labels (`web/js/player.js`, `web/js/app.js`)**: Added `sectionDisplayName()` so backend regional section IDs (`top_us`, `markets_in`, `politics_us`, etc.) always render as clean human labels (`TOP STORIES`, `MARKETS`, `POLITICS`, etc.) on `#cleanCatBadge`, `#rearCatBadge`, `#readerSectionBadge`, and section headers.

---

## [1.0.35] - 2026-12-27

### Changed
- **Top-half uncropped hero image over dark blurred color bleed (`web/css/styles.css`)**: Framed `#playerCoverImg` cleanly inside the top ~50% of the stage with `object-fit: contain` (preventing horizontal/vertical cropping across landscape, square, and portrait news photos) and turned `#ambientStoryBackdrop` + scrims into a soft dark blurred color bleed across the background and lower section.

---

## [1.0.34] - 2026-12-27

### Removed
- **Duplicate desktop Edition button (`web/index.html`, `web/js/app.js`)**: Removed `#desktopEditionBtn` from the desktop topbar since the hamburger menu button (`#openMenuBtn`) opens the same settings/edition drawer.

---

## [1.0.33] - 2026-12-27

### Changed
- **Obsidian glass editorial redesign (`web/index.html`, `web/css/styles.css`, `web/js/player.js`, `web/js/app.js`)**:
  - Replaced the card-deck backdrop with a full-bleed editorial photography canvas (`#ambientStoryBackdrop`) layered with top/bottom obsidian scrims and a subtle bottom amber glow.
  - Added `Fraunces` display typography (`--font-display`) for headlines and sheet titles plus `JetBrains Mono` (`--font-mono`, `tabular-nums`) for timestamps, story counters, queue indices, playback speed, and version metadata.
  - Added six calibrated obsidian glass surface classes (`.glass-layer-1`, `.glass-layer-2`, `.glass-sheet`, `.glass-rail`, `.glass-control`, `.glass-play-btn`) with specular highlights and reduced-motion-safe voice bars (amber for Vatzy, sky blue for Mina).
  - Replaced the inline teleprompter area with a compact 2-line live caption strip (`#cleanLiveCaption`) that expands upward into a scrollable glass sheet holding the full interactive AI Duo transcript, **Go deeper** bullets, and **Daily listener poll**.
  - Streamlined the bottom player into a compact 2-row `.glass-layer-1` dock featuring a 48-bar glowing amber waveform scrubber, responsive length switcher (`3 min` / `8 min` / `Full` on wide screens, cycle pill on narrow screens), centered transport controls, and `1×` speed pill.
  - Added a persistent desktop split-stage right queue rail (`>= 1024px`, `380px` / `xl: 410px`) and refreshed **Jump to a section** sheet with collapsible search toggle, episode progress hairline bar, underline tabs (**Today** / **Saved** / **Catch-Up**), single-row scrollable section filter pills (`All sections` + per-section counts), section-grouped story rows with rounded thumbnails and **Play section** buttons, active `Now playing` elevation, and preserved **Rewind** and **Bonus** sharing.
  - Refreshed the Settings drawer, Account modal, Feedback modal, Caught-Up dialog, and Toast notifications with obsidian glass styling, amber toggles/tabs, emerald sync banner, and rose danger styling.

---

## [1.0.32] - 2026-12-26

### Added
- **Shareable Weekend Rewind & Bonus Segments (`web/js/storypack.js`, `web/js/player.js`, `web/js/app.js`, `web/api/share.js`, `web/css/styles.css`)**:
  - Added share link support (`/s/:date/pod_weekend_rewind_{ca,us,in}` and `/s/:date/pod_closer_special`) with OpenGraph previews backed by `podcast_clips` in `/api/share`.
  - Added `player.shareTargetFor()` so the main card Share button (and hero Share button) shares the active Weekend Rewind or Bonus Segment directly.
  - Listed special closing segments with dedicated Play and Share buttons at the bottom of the **All Stories** sheet (`#cleanStoriesList`), and supported deep-linking straight to them even when `3 min` mode is active.

### Fixed
- **Bonus Segment / Weekend Rewind Next-button loop-back (`web/js/storypack.js`, `web/js/player.js`)**:
  - Removed `section: 'top'` tagging from closing specials (`pod_weekend_rewind_*` and `pod_closer_special`) and guarded `storyFor()`, `nextChapter()`, `prevChapter()`, `setupCardSwipe()`, and the card counter/rear preview with `isClosingChapter()` / `isSpecialSegmentId()` so **Next** advances cleanly (`Last Story → Weekend Rewind → Bonus Segment → Sign-off`) instead of looping back to Story #2.

---

## [1.0.31] - 2026-12-26

### Fixed
- **Continuous background playback in Chrome Android & PWAs (`web/js/player.js`, `web/js/storypack.js`, `web/audio/gap.mp3`)**:
  - Added client-side CBR MP3 frame stripping (`stripMp3Frames`) and concatenation (`stitchMp3Buffers`) so episodes stream from a single continuous `audio/mpeg` Blob with exact frame-derived chapter/story offsets and zero mid-episode `<audio>` `src` swaps (keeping Android `AudioFocus` and `MediaSession` alive even when background JS is throttled).
  - Pre-stitched the `sting-open` + `pod_open` opener (`> 5s`) ahead of playback and skipped standalone `< 5s` stings/gaps when transitioning un-stitched while hidden so Chromium never drops persistent `MediaSession` ownership on short clips.
  - Re-encoded `web/audio/gap.mp3` to `24000 Hz` mono `80 kbps` CBR to match all story, banter, and sting assets, and aligned `STING_CLIPS` durations (`1.25s`, `0.60s`, `1.66s`) to actual file lengths.
  - Fixed silent story-clip `play().catch()` failures (now retries via `retryClip()` or flags resume on foreground for `NotAllowedError`), avoided redundant `el.load()` on normal transitions, removed duplicate muted `#audioB` downloads when `fetch` is available, added `visibilitychange` resume handling, and added automatic fallback to per-clip remote streaming on any stitched playback error.
- **Service Worker reload & Range guards (`web/js/app.js`, `web/sw.js`)**:
  - Guarded Service Worker `controllerchange` and update reloads with `player.isActivePlayback` (covers `isTransitioningClip` and `wantsPlay`, not just `isPlaying`) so updates never reload the PWA mid-transition.
  - Bypassed Service Worker cache interception when `Range:` headers are present so `<audio>` requests to `/audio/*.mp3` never receive a non-206 cached response.

---

## [1.0.30] - 2026-12-26

### Fixed
- **Go Deeper now shows only genuinely new context (`app/podcast_dialogue.py`, `app/podcast_prompts.py`, `web/js/engagement.js`, `web/js/app.js`)**:
  - Removed the script/summary sentence-splitting fallback from `resolveDeeperPoints()` so cards never echo spoken lines under "Why it matters / Key context / The takeaway".
  - Added server- and client-side anti-echo filtering (overlap threshold `0.55`, question rejection, near-duplicate pruning) and captured extra article sentences (`E1..E8`) as `more_facts` in `build_story_brief()`.
  - Updated `window.syncStoryEngagementUI()` to hide `#cleanDeeperDetails` when neither new bullets nor a daily poll exist, show `Go deeper · Poll` or `Daily listener poll` when applicable, and re-render cleanly when refreshed packs add `deeper` data.
- **Prevented card clipping when Go Deeper is expanded (`web/css/styles.css`, `web/js/app.js`)**:
  - Converted `.clean-deeper-details[open]` into a bounded flex column with scrollable `.clean-deeper-body` (`overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y`) and collapsed `.clean-teleprompter` while open so bullets and the daily listener poll remain fully readable and tappable.
  - Restricted `::details-content` `overflow: clip` transition rules to `.speed-check-details` so they do not clip `.clean-deeper-body`, and guarded pull-to-refresh when scrolling inside `.clean-deeper-body`.

### Added
- **Zero-TTS Go Deeper backfill command (`app/deeper.py`, `app/__main__.py`)**: Added `python -m app pack --deeper-only` to fetch source articles, generate new background bullets via the LLM writer, patch `story_audio.deeper`, and republish CDN manifests without re-voicing audio.

---

## [1.0.29] - 2026-12-26

### Added
- **Wave 1 — Dynamic Show Structure & Sound Design (`app/audio.py`, `app/podcast_prompts.py`, `app/podcast_dialogue.py`, `app/podcast.py`, `web/audio/`)**:
  - Added 3 synthesized studio audio stings (`sting-open.mp3`, `sting-section.mp3`, `sting-close.mp3`) generated by `scripts/generate_audio_stings.py`.
  - Added `deep_dive` (signature #1 lead unpacking) and `pushback_debate` (respectful host disagreement) story formats, rotating day-of-week closing segments (`watch_week`, `quick_take`, `stat_of_day`, `wildcard`, `weekend_rewind`), and weekend multi-day rewind specials.
  - Added multi-day story memory (`fetch_recent_headlines` + `_find_prior_coverage`) so hosts naturally follow up on developing stories.
  - Added `3 min` / `8 min` / `Full` duration mood picker pills (`#cleanLengthBar`) and curiosity-driven edition push teasers (`push_teasers`).
- **Wave 2 — Daily Return Loops (`supabase/schema.sql`, `web/js/engagement.js`, `web/index.html`, `web/js/app.js`)**:
  - Added anonymous 1-tap daily community polls (`daily_polls`, `poll_votes`, `get_daily_poll_results`, `vote_daily_poll` RPCs) with live percentage bars and opener poll-result continuity.
  - Added episode-complete `<dialog id="caughtUpDialog">` with streak summary, daily poll, and optional 3-question Speed Check recall quiz.
  - Added quiet daily listening streak badge and missed-day **2-Min Catch-Up** builder (`buildCatchUpBriefing`).
- **Wave 3 — Deep Card Utility (`web/js/engagement.js`, `web/js/app.js`, `web/js/player.js`)**:
  - Added pre-generated **Go Deeper** 3-bullet context drawer (`<details id="cleanDeeperDetails">`, with grounded script fallback) and `story_audio.deeper` / `story_audio.story_format` optional columns.
  - Added story bookmarking (`#cleanBookmarkBtn` + `Saved` tab in All Stories sheet) and gentle skip-based topic affinity hints.
  - Added `?env=prod` read-only override in `web/config.js` so local and preview testing can read live packs cleanly while keeping default pre-prod routing intact.

---

## [1.0.28] - 2026-12-26

### Fixed
- **Active host selection when multiple duo runs coexist (`web/js/storypack.js`, `web/js/app.js`, `web/js/player.js`)**: Fixed `buildBriefing()` and `planPodcast()` picking the first/alphabetically earliest `podcast_ready` host pair (`matthew_reference+kelly_reference`) instead of `vatzy_reference+mina_reference`, upgraded legacy `matthew_reference+kelly_reference` profiles when Vatzy & Mina audio is present, kept archive fallback intact when only legacy audio exists, and included `voice.id` in `Player.load()`'s same-briefing check so cached morning audio resets cleanly on voice switch.
- **Showcase CDN manifest filtering (`app/showcase.py`)**: Filtered `showcase/pack*.json` manifests to the active configured `story_voices` / `podcast_hosts` when present so retired host rows do not bloat or shadow the current day's pack.

---

## [1.0.27] - 2026-12-26

### Added
- **Qwen3-TTS MLX voice engine (`voice_service/turbo_voice/qwen_mlx.py`)**: Native Apple Silicon batched ICL cloning (`Qwen3-TTS-12Hz-1.7B-Base-8bit`, `mlx-whisper` reference transcription, 24-word ICL span cap, and automatic cosine-similarity speaker-drift guard with locked retry).
- **Studio voice enrollment (`voice_service/scripts/prepare_voice.py`)**: Mobile EQ, denoising, de-click, interior pause tightening with 15 ms raised-cosine crossfades, and 2-pass `-16 LUFS` normalization, plus optional `styles/*_sober.wav` register routing in `/synthesize`.
- **Per-edition showcase manifests & fast boot (`app/showcase.py`, `web/js/api.js`, `web/js/player.js`)**: Publishes `showcase/pack-{ca,us,in}.json` and `showcase/dates.json`, removes the 2.2s splash freeze, and adds LRU Blob URL audio prefetching.

### Changed
- **Hosts renamed to Vatzy & Mina** (`vatzy_reference+mina_reference`) across backend, scripts, web UI, docs, and OG metadata (preserving legacy `matthew_reference+kelly_reference` fallback for archived packs).
- **Pipeline speed & quality**: Default `AGY_MODEL` switched to `gemini-helium-low` with `AGY_CONCURRENCY=4`, disabled dead `pod_tease_*` clips by default, swapped broken feeds (`top_us` NPR, `markets_us` CNBC Markets, `sports_in` Indian Express), expanded news lexicon to v2.0.0 with Qwen-native acronym joining and `Poilievre` fixup, upgraded `v4` warm conversational prompts, added `-62 dBFS` studio room-tone turn stitching, and mastered clips to `-16 LUFS` / `80 kbps` MP3.
- Switched India edition Top stories (`top_in`) from The Hindu to DD News (`ddindia.co.in` India feed with Top Stories fallback), with RSS `content:encoded` body extraction and WordPress footer stripping.
- Rebranded as a daily news podcast. Tagline: "The day's news, in conversation." Updated the web app copy, store listing, README banner, notifications and docs.
- Removed C-3PO from the narrator list, the default voice and the voice service. Old C-3PO packs still play.

### Fixed
- **Continuous playback hardening (`web/js/player.js`)**: Protected the actively playing `blob:` URL from LRU eviction, added automatic fallback to the direct HTTPS URL when a cached `blob:` story clip fails `play()`, skipped redundant `#audioB` double-downloads when cached in memory, and enforced unmuted output (`muted = false`, nonzero volume) across `play`/`playing` transitions.
- Kept personal voice reference recordings (`vatzy_reference.*`, `mina_reference.*`, `vatsan_reference.*`, `styles/`, `backups/`, `*.txt`) strictly local via `.gitignore`.

---

## [1.0.26] - 2026-12-01

### Fixed
- Fixed stale yesterday intro/story transcript text persisting over today's audio on optimistic cache hydration, pull-to-refresh, and overnight app resume (`web/js/player.js`, `web/js/app.js`).

---

## [1.0.25] - 2026-11-17

### Added
- **Pre-prod environment**: isolated Supabase project for testing voice and script changes. `scripts/preprod_run.sh` runs the web UI, checks and packs against Pre-prod only and refuses to run against the production project. `ENV_FILE` selects an alternate dotenv file. The web client and feedback API target Pre-prod on localhost, `*.vercel.app`, `dev.*` and `preprod.*` hosts and on Vercel preview/development deployments. Production is unchanged.

### Changed
- Default Antigravity CLI model is now `gemini-4-hydrogen-low` for prod and Pre-prod, and the morning pack script pins it.
- `agy` lookup also checks `~/.local/bin/agy`.

---

## [1.0.22] - 2026-11-10

### Added
- **Regional Markets Section**:
  - Introduced dedicated regional Markets category covering the Toronto Stock Exchange (TSX) for Canada (`markets`), S&P 500 and Nasdaq for the US (`markets_us`), and Sensex / Nifty for India (`markets_in`).
  - Automatically migrates existing user preference configurations to default to 3 market stories sequenced directly following Top Stories (`top`, `markets`, `ai`, `tech`, `politics`, `entertainment`, `science`, `sports`).
  - Designed dedicated SVG cover artwork for Markets (`web/icons/covers/markets.svg`).
  - Added 7-day retention dropdown (`menuDateSelect`) with localized human-friendly date labels.
- **Support & Anti-Spam Feedback Integration**:
  - Added direct **"Buy a coffee / Support Hark"** external link to `https://buymeacoffee.com/vattitude`.
  - Added in-app **Feedback Modal** posting directly to a secure Discord webhook with anti-spam / anti-bot defenses:
    - Hidden honeypot trap input (`website`).
    - Dynamic client-side math challenge.
    - Rate-limiting via local storage timestamps.
    - Sanitization of `@everyone` and `@here` Discord mention exploits.
- **Error Handling & Rolling Archive Architecture**:
  - Standalone branded 404 page (`web/404.html`) with dark glassmorphic styling, rolling archive active badge, and direct "Listen to Today's Briefing" CTA button.
  - In-app `#sharedStoryNotFoundModal` dialog displayed when opening expired or non-existent story links (`/s/:date/:slug`), giving clear archive context with calendar metadata.
  - Serverless OpenGraph social cards (`web/api/share.js`) now display "Story Expired" cards on WhatsApp, iMessage, and X instead of broken previews.
  - Precached `/404.html` in Service Worker shell cache (`hark-daily-v95`).
- **Story Regeneration CLI Tool**:
  - Added `scripts/regen_story.py` for surgical single-story and category re-synthesis without rebuilding full daily packs.
- **Broadcast Profanity Filter**:
  - Integrated zero-tolerance broadcast profanity filter across prompt templates, script validation, and the TTS engine.

### Changed
- **Podcast Scriptwriting & Multi-Angle Duo Engine**:
  - Matthew & Kelly dual-host scriptwriting upgraded with dynamic format rotation, brand intro hooks, natural banter within budget, and a strict 20-word limit per turn.
  - Multi-angle lens diversification (e.g. Host 1 focuses on company impact, Host 2 analyzes market/industry implications) preventing repetitive reporting.
  - De-duplication and anti-saturation checks ensuring successive stories do not repeat identical topics or robotic transition phrases ("Staying with Nvidia for a moment").
  - Ban on robotic boilerplate turns, metadata leaks ("Date: November 9, 2026"), and artificial narrator filler.
  - Cascading LLM inference hierarchy: Antigravity CLI -> Groq -> Gemini fallback with resilient retry handling.
- **Hamburger Drawer & Navigation Redesign**:
  - Placed dedicated Account button on the top-right header inside the drawer for immediate access.
  - Combined Playback Speed and Restart Briefing into a clean, unified split row (`.clean-menu-row-split`).
  - Implemented clean Sign Out flow across Web and Native, reliably purging Supabase session state and localStorage.
  - Two-way Morning Alerts toggle with persistent user preference storage (`hark_morning_alerts_disabled`).
- **Audio Synthesis & Stitching Enhancements**:
  - Implemented sentence splitting with seamless zero-crossing joint-free stitching to eliminate audio clicks and boundary distortion.
  - Added Metal Performance Shaders (MPS) cache purge (`torch.mps.empty_cache()`) and forced garbage collection (`gc.collect()`) after synthesis to eliminate VRAM growth on Apple Silicon.
  - Added natural phonetic pronunciations in `data/lexicon.json` (e.g., "en-VID-ee-uh" for Nvidia) and expanded currency/financial shorthand.
- **Schedule Streamlining**:
  - Paused evening synthesis batch to focus compute and pipeline execution on the unified morning drop (~6:00 AM EDT).
- **App Version & Cache Bumps**:
  - Synchronized app version to `1.0.22` across `package.json`, `android/app/build.gradle` (code `10022`), `web/config.js`, and `web/index.html`.
  - Bumped Service Worker shell cache to `hark-daily-v95` and script query string to `?v=86`.

---

## [1.0.21] - 2026-11-06

### Added
- **Native Android Google Play Services Sign-In**:
  - Integrated `com.google.android.gms:play-services-auth` in `MainActivity.java` to launch the native Android system Google account chooser directly from the device.
  - Native layer retrieves the Google ID Token (`idToken`) and dispatches it directly to the WebView (`window.handleNativeGoogleIdToken`), completing authentication with `sb.auth.signInWithIdToken()`.
  - Eliminates the Chrome Custom Tabs redirect through Supabase's auth servers on Android, removing the `oohbmeffdncyzujmeqcz.supabase.co` text from the Google Sign-in screen.
  - Added resilient fallback (`api.fallbackToExternalOAuth`) in case of Google Cloud Console developer error (e.g. Code 10 / unlinked SHA-1) so users are never blocked from signing in.

### Changed
- **Streamlined Friction-Free Sign-In Modal**:
  - Removed "Continue with email", email text input, magic link polling, and OTP code entry forms from `web/index.html` to eliminate mobile magic link failures and in-app browser redirection issues.
  - Simplified the sign-in dialog to a single-action, 1-tap **"Continue with Google"** prompt across Web and Android APK.
- **App Version & Cache Bumps**:
  - Bumped version to `1.0.21` across `web/config.js`, `web/index.html`, `package.json`, and `android/app/build.gradle` (code `10021`).
  - Bumped Service Worker cache identifier to `hark-daily-v89` in `web/sw.js` and script query string to `?v=80`.

---

## [1.0.20] - 2026-11-06

### Changed
- **Synchronized Hamburger Drawer Version & App Release Versioning**:
  - Bound the hamburger drawer version indicator (`cleanDrawerVersion`) dynamically to canonical `APP_VERSION` from `web/config.js` both on early app boot (`init()`) and during drawer state changes (`updateMenuDrawer()`), normalizing prefix formatting (`vX.Y.Z`).
  - Updated fallback static HTML markup in `web/index.html` to `Hark Daily v1.0.20`.
  - Updated canonical app release configuration in `web/config.js` to `v1.0.20`.
  - Bumped service worker cache identifier in `web/sw.js` to `hark-daily-v88` ensuring PWA and Android APK clients discard stale shell assets and immediately acquire updated configurations on refresh.
  - Bumped script cache-buster in `web/index.html` to `?v=79`.
  - Incremented version metadata in `package.json` to `1.0.20` and in `android/app/build.gradle` to `1.0.20` (code `10020`).
  - Added unit test in `tests/js/podcast.test.mjs` verifying strict synchronization between `config.js`, `index.html`, and `package.json`.
- **Unified Cross-Platform Documentation & Legacy Asset Archival**:
  - Consolidated `README.md` to document the unified **Capacitor** cross-platform architecture merging Web PWA, Android Smart Native Shell, and iOS Smart Native Shell with synchronized build workflows.
  - Archived pre-Capacitor blueprints, legacy HTML mockups, promo audio experiments, and unused screenshot variants into the versioned archive folder `docs/archive/v1.0/`.

---

## [1.0.19] - 2026-11-06

### Fixed
- **Uninitialized / Hung "Loading today's briefing…" Player State**:
  - Fixed a critical readiness rejection bug in `loadStoryPack()` where podcast duo briefings (`matthew_reference+kelly_reference`) were checked against single-narrator framing notes in `voice_notes` and falsely rejected as `null`. Readiness for podcast briefings is now accurately decoupled from single-narrator markers.
  - Added fail-safe fallback in `start()`: if network retrieval fails or returns `null` (e.g. offline or generation in progress), the app seamlessly falls back to the most recent cached briefing and invokes `displayBriefing()` instead of exiting with an unpopulated DOM.
  - Added 8-second network timeouts (`withTimeout`) to `start()` and `refreshBriefing()` to prevent slow cellular network handoffs or stalled PostgREST queries from freezing the app indefinitely.
  - Guarded `player.load()` in `displayBriefing()` with `try/catch` so transport and story sections render reliably even if audio initialization encounters an error.
  - Updated `renderHero()` so that if no briefing can be loaded, the player headline updates away from the static "Loading today's briefing…" placeholder to an actionable empty/retry state.
  - Added unit test coverage in `tests/js/podcast.test.mjs` verifying podcast mode readiness isolation from single-narrator notes.

---

## [1.0.18] - 2026-11-06

### Fixed
- **Android APK Post-Login Sign-In Modal Dismissal**:
  - Fixed a critical bug in `handleNativeAuthCallback` where the returned OAuth intent attempted to hide a non-existent element ID (`loginModal`) rather than `signin` (`closeSignIn()`), causing the "Sign in to Hark Daily" modal dialog to remain stuck on screen over the player after authentication.
  - Added explicit `closeSignIn()` invocation in `enterApp()` and `sb.auth.onAuthStateChange` to guarantee immediate modal closure whenever a session is active.
- **Android APK Google Auth Button State Recovery**:
  - Hardened `closeSignIn()` across `app.js` and `landing.js` to restore `googleBtn.disabled = false` and reset label to "Continue with Google".
  - Added window `focus` event listener so that if a user opens Chrome Custom Tabs and subsequently dismisses or cancels it (by tapping 'X' or back), the Google button automatically re-enables and resets from "Opening Google…".
  - Handled auth callback error states to safely restore button interactivity and display informative toast feedback.
- **Node Test Environment Resilience**:
  - Added defensive `typeof window !== 'undefined'` and `window.location?.hash` checks in `enterApp()` to guard hash cleanups against ReferenceErrors in headless test runs.
  - Added unit test suite in `tests/js/podcast.test.mjs` verifying clean modal dismissal, session exchange, and button state reset upon native auth callback.

---

## [1.0.17] - 2026-11-05

### Fixed
- **Shared Story Deep Link Session Locking**:
  - Implemented `clearDeepLink()` with `history.replaceState` and `state.targetStoryConsumed` flag so that shared links apply on initial load but do not trap the session.
  - Switching editions, clicking date chips (e.g. "Today"), or refreshing cleanly loads the requested briefing without re-injecting or locking back onto the shared clip.
- **Onboarding Sheet Streamlining**:
  - Removed obsolete `welcomeName` step ("What should we call you?") that was not used in audio briefings or stored in settings, eliminating repeat onboarding prompts triggered by `!st.name`.
  - Removed legacy "Full Brief" mode chooser from the welcome dialog, streamlining onboarding to a single-card briefing readiness and morning notification setup.

---

## [1.0.16] - 2026-11-05

### Fixed
- **Google Identity Services (GIS) WebView & Android APK Isolation**:
  - Detected Android WebView and native Capacitor/HarkNative environments (`isNativeOrWebView`) to avoid loading Web GIS in WebViews where Google blocks requests at `https://accounts.google.com/gsi/transform`.
  - Separated `googleBtnContainer` and `googleBtn` in HTML so the native fallback button is never destroyed from DOM, preserving event listeners.
  - Ensured native APK uses Chrome Custom Tabs OAuth flow (`window.HarkNative.openAuthUrl`) while Web and PWA continue to use branded GIS and ID tokens.

---

## [1.0.15] - 2026-11-05

### Added
- **Google Identity Services (GIS) Sign-In & One Tap**:
  - Replaced legacy OAuth full-page redirect through Supabase with Google Identity Services (GIS) and `supabase.auth.signInWithIdToken`.
  - Added cryptographic SHA-256 raw/hashed nonce generator using Web Crypto API (`crypto.subtle.digest`) for secure token verification.
  - Rendered native Google Sign-In button container matching light/dark theme with `use_fedcm_for_prompt: true` and `ux_mode: 'popup'` for smooth mobile and desktop PWA experience.
  - Activated Google Web Client ID for branded Hark Daily sign-in without external URL redirects.

---

## [1.0.14] - 2026-11-05

### Fixed
- **TTS Sampling Temperature & Pronunciation Lexicon**:
  - Calibrated default Chatterbox-Turbo voice synthesis temperature from `0.92` to `0.87` for stability while retaining lively cadence.
  - Added phonetic normalization dictionary for Canadian political and regional proper nouns (e.g., Carney -> Car-nee, Poilievre -> Pwal-ee-ev, Trudeau -> Troo-doh, Saskatchewan -> Suh-skatch-uh-wun).

---

## [1.0.10] - 2026-11-03

### Added
- **Modern Admin Mission Control & Operations Console**:
  - Re-architected outdated monolithic admin page into a high-signal, tabbed Mission Control console:
    - **📡 Overview & Telemetry**: High-level glassmorphic KPI cards for live broadcast health, active editions (CA, US, IN), two-host synthesis engine (Matthew & Kelly), and automated batch schedules (05:00 Morning & 18:00 Evening EDT).
    - **📋 Daily Run Reports**: High-signal breakdown for morning and evening pipeline executions, tracking story counts, duration, LLM writer breakdown, and narrator readiness. Includes single-click **"Copy Executive Run Report"** formatted for instant sharing via WhatsApp or Email.
    - **🎙️ Broadcast & Editions Matrix**: Deep-dive audio inspector for Canada, United States, and India editions covering all 7 categories (`top`, `ai`, `tech`, `politics`, `entertainment`, `science`, `sports`), plus podcast banter clips (cold open, topic teasers, category handoffs, sign-off) with an in-line **interactive audio audition previewer**.
    - **⚡ Production Operations & Safe Rebuild**: Multi-tier rebuild controls with live-listener protection warnings, granular edition targets (All, CA, US, IN), and selective scopes (`framing only`, `incremental missing`, `full force re-record`).
    - **🛠️ Diagnostics**: Real-time client and network exception tracking with single-click clipboard export and log clearing.
  - **Strict Security Gatekeeping**: Gated to authorized Hark administrators (`is_admin = true`), rendering an unauthorized shield screen and suppressing telemetry queries for unauthenticated callers.
  - **Automated Unit Tests**: Added unit tests in `tests/js/admin.test.mjs` verifying security gatekeeping, executive report generation, edition coverage, duration formatting, and tab state management.

---

## [1.0.9] - 2026-11-03

### Fixed
- **Seamless Continuous Playback at Category Boundaries**:
  - Hardened clip transition lock (`isTransitioningClip`) in `player.js`: preserved lock across audio `src` changes and `el.load()`, ignoring transient browser `pause` events during automated transitions so mobile Safari, Android Chrome, and background WebViews never drop audio focus or release wake locks.
  - Eliminated redundant zero-seeks: omitted `currentTime = 0` seeks on freshly loaded clips (`if (seek > 0)`), preventing WebKit/Blink decode buffer flush and seek pipeline stalls.
  - Preloader socket isolation: automatically detached and paused secondary preloader `#audioB` when `#audio` loads the clip `#audioB` was pre-buffering, preventing Range-request socket contention on the exact same audio stream.
  - Fail-safe auto-advance: if an intermediate section bridge or banter clip fails to decode or rejects `play()`, the player immediately recovers and auto-advances to the category's first story rather than halting playback.
  - Streamlined non-podcast queue: ensured breaths only occur between played stories, preventing unnecessary gaps between section introductions and their stories.
  - Added comprehensive automated unit test coverage for transition locking, pause rejection, and fail-safe recovery in `tests/js/podcast.test.mjs`.

### Changed
- **Default Category Story Counts (5 for Top Stories, 3 for Other Categories)**:
  - Configured default briefing story counts to **5 for Top stories** and **3 for other categories** (AI, Tech, Politics, Entertainment, Science, Sports), delivering a tightly curated, high-freshness ~9-minute brief (23 stories).
  - Maintained category ceilings at **5 stories per section** (`MAX_PER_SECTION = 5`), enabling listeners to dial up any topic to 4 or 5 via the Sources customizer if they want to hear more.
  - Implemented automatic settings migration for existing listeners so reloads cleanly adopt the 5/3 default while preserving explicit user customizations.

## [1.0.7] - 2026-11-02

### Added
- **Pull-Down-to-Refresh Gesture in Web PWA**:
  - Implemented tactile pull-down-to-refresh on mobile web and installed PWA with rubber-band damping curve, rotating arrow indicator, and haptic feedback.
  - Pulling down triggers `refreshBriefing()`, querying the latest story pack and metadata in the background while preserving uninterrupted audio playback.
  - Seamlessly re-aligns story timeline and updates headlines, teleprompter, and section counts.

### Changed
- **Topic Selector ("Jump to a topic") UX Overhaul**:
  - Expanded the bottom sheet from a cramped ~580px half-height container to a generous full-comfort mobile sheet (`height: min(840px, calc(var(--app-height, 100dvh) - 36px))`).
  - Redesigned topic buttons from bulky 108px tiles into compact, sleek horizontal cards (52px), ensuring all 7 regional and global topics (Top stories, AI, Tech, Politics, Entertainment, Science, Sports) are immediately visible without hidden overflow.
  - Added dedicated, distinctive SVG category icons for every section (star, neural spark, chip, capitol, clapperboard, beaker, trophy).
  - Eliminated nested scroll traps: the stories list now expands dynamically (`flex: 1 1 0px; min-height: 0; overflow-y: auto;`) with ample room to browse all 35 stories.
- **Updated Documentation & App Screenshots**:
  - Captured fresh 2880 x 1920 Retina desktop view of the Clean Player UI with ambient aurora glow.
  - Added modern Android application screenshots showcasing active playback with dual-host read-along, story cards feed, and topic management.
  - Added mobile topic selector sheet preview showcasing all 7 sections.

### Fixed
- **Fixed Bottom Player Bar Pinned to Viewport**:
  - Resolved rare Android PWA layout bug where dynamic navigation bar shifts or `100dvh` viewport calculations pushed the bottom player bar below the visible screen.
  - Added continuous `--app-height` viewport tracking in JS using `visualViewport.height` to guarantee full-screen containment on any screen resize, keyboard toggle, or orientation change.
  - Re-anchored `.clean-card-bottom-dock` with `position: sticky; bottom: 0; flex-shrink: 0; margin-top: auto;`, locking playback controls and the 40-bar acoustic waveform firmly in view.
  - Set `.clean-teleprompter` to `flex: 1 1 0px; min-height: 0;` and `.clean-cover-wrap` to `min-height: 80px; flex: 0 1 auto;`, allowing middle content to absorb viewport shifts while keeping the player dock completely invariant.
  - Added standalone display mode bottom clearance padding (`max(16px, env(safe-area-inset-bottom, 16px))`) above Android gesture navigation pills.
  - Bumped Service Worker cache to `hark-daily-v74` and client script to `v=65`.

## [1.0.6] - 2026-11-02

### Added
- **Version Display in Hamburger Menu**:
  - Added clean version indicator (`Hark Daily v1.0.6`) at the bottom of the hamburger menu drawer in `.clean-drawer-legal`, right alongside Terms of Use and Privacy Policy.
  - Linked `APP_VERSION` dynamically from `config.js` into drawer and settings.

### Changed
- **Natural Spoken Expressions & Elimination of Canned Reflex Sounds in Speech Notes**:
  - Eliminated the mandatory instruction that forced a canned reaction tag (`[laugh]`, `[sigh]`, `[chuckle]`) at the start of the second speaker's turn immediately after the headline.
  - Emotion tags are now strictly optional and used very sparingly (at most 1 per story, with >80% of stories having zero tags), reserved only for genuinely amusing or quirky stories in natural spots (mid-sentence or closing takeaway).
  - Added automatic sanitization in `validate_story_dialogue` to strip any canned leading tag at the start of Turn 2 so speakers respond naturally with their words.
  - Added keyword sensitivity (`SOBER_KEYWORDS`) automatically suppressing reaction sounds on serious, legal, layoff, or tragedy topics.
  - Removed canned opening chuckle/laugh from `TEASE_TEMPLATES`.
  - Stripped bracketed emotion tag artifacts from the teleprompter text in `storypack.js` so written scripts render clean, readable sentences.
  - Bumped Service Worker cache to `hark-daily-v73` and client script to `v=64`.

## [1.0.5] - 2026-11-02

### Reverted
- **Reverted Acoustic Separator Pause & Restored Pure Continuous Audio**:
  - Reverted the artificial acoustic separator pause beep (`separator.mp3`) and restored the proven, continuous audio playback architecture from commit `9527bb8`.
  - In podcast mode, restored `if (isPodcast) return;` inside `breath()` so zero artificial gap clips are injected into the playback queue.
  - Reverted `isGap` branching, artificial loading states, and transcript end dividers in `player.js` and `styles.css`.
  - Bumped Service Worker cache to `hark-daily-v72` and client script to `v=63` to completely purge stale client caches and ensure immediate continuous playback in PWA and mobile browsers.

## [1.0.4] - 2026-11-02

### Fixed
- **Seamless Continuous Playback at Section Boundaries**:
  - Eliminated duplicate `separator.mp3` clips sandwiching host section bridge clips (`"Here are the Top stories"`, `"Moving over to AI"`): acoustic separators now only play after a story has finished, never between opening banter and never between a section bridge and the story it introduces.
  - Hardened clip transition lifecycle in `player.js`: preserved `isTransitioningClip = true` across `audio.src` changes and `audio.load()`, ignoring the browser's intermediate `pause` events so mobile Chrome and Android foreground services never drop into a paused state during clip swaps.
  - Prevented preloader URL contention: updated `preloadNext()` to skip `gap` clips and pre-buffer the upcoming real story MP3 on `#audioB`, eliminating lock contention with `#audio` on `separator.mp3`.
  - Added fail-safe auto-skip: if a `gap` separator clip ever errors or fails `play()`, the player automatically advances to the story clip rather than stalling the briefing.
  - Service Worker static audio cache: served `/audio/separator.mp3` and `/audio/gap.mp3` directly from the SW `SHELL` cache rather than bypassing SW on `.mp3`.
  - Cleaned up transcript dividers: omitted `• End of story` badges on host bridge and intro clips.
  - Bumped web app shell cache to `hark-daily-v71` and app script to `v=62`.

## [1.0.3] - 2026-10-29

### Fixed
- **Continuous background audio playback when minimizing**:
  - Integrated active `android.media.session.MediaSession` and `Notification.MediaStyle` transport controls (Play/Pause, Next, Previous) in `HarkMediaService` to satisfy Android 14+ background audio policies.
  - Added a 3-second shutdown debounce on `handlePlaybackState(false)` in `MainActivity` so sequential clip transitions (which momentarily fire HTML5 `pause` events) never destroy the foreground service or trigger Android's `HardeningEnforcer` audio focus denial.
  - Added transition race guard (`isTransitioningClip`) in `player.js` across sequential audio chapters.
- **Android top bar safe area and status bar overlap**:
  - Added dynamic window inset detection in `MainActivity` querying `WindowInsetsCompat.Type.statusBars()` and `displayCutout()` and injecting `--safe-area-inset-top` directly to the WebView.
  - Exposed `HarkNative.getSafeAreaTop()` and `getSafeAreaBottom()` for instant synchronous layout on cold boot.
  - Ensured edge-to-edge transparent background behind status bar icons with no black letterboxing and no overlapping icons.
- **Player headline squeezing and story card layout**:
  - Switched player card top area to CSS grid with dedicated `actions` row (`art`, `heading`, `actions`), guaranteeing narrator and Share buttons wrap below headlines and never truncate titles.
  - Refined story list card layout to give headlines and summaries full width on mobile while neatly positioning thumbnails and action dots.

## [1.0.2] - 2026-10-29

### Fixed
- **Android top bar overlapping the status bar** (regression from 1.0.1): Capacitor's `SystemBars` already manages insets and hands them to the page through `env(safe-area-inset-top)` and `--safe-area-inset-top`. Removed our own native inset code so there is exactly one source, and the topbar uses whichever the WebView provides.
- **Headline squeezed on phones**: story cards hide the redundant category tile and stack thumbnail and play button on the right, so the title uses the full left column. The player card's narrator/Share row now wraps below the title instead of squeezing it.

## [1.0.1] - 2026-10-29

### Fixed
- **Android oversized top bar**: system-bar insets were applied three times (theme, layout, and a native listener) plus once more by CSS. Now applied once by the native layout, and the web topbar skips `env(safe-area-inset-*)` inside the native shell (`.native-shell`).
- **Notice banner layout**: badge now stacks above the title, and action buttons share the row evenly instead of wrapping unevenly.

## [1.0.0] - 2026-10-29

### Added
- **Smart Native Android Hybrid Shell (Capacitor 8 + PWA Architecture)**:
  - Revamped Android build to smart native shell connecting to live production PWA with zero-latency updates and bundled offline fallback.
  - Seamless background audio playback via `HarkMediaService` (Android foreground service with `mediaPlayback` type and partial wake lock).
  - Teleprompter / Read-Along hardware wake lock (`FLAG_KEEP_SCREEN_ON`) via native `HarkNative` bridge to keep display awake during audio reading.
  - Full native Android notification integration via `POST_NOTIFICATIONS` runtime permission and `NotificationManagerCompat` on `hark_daily_briefing` channel.
  - Native notification bridge handles banner prompt, Settings toggle, and test dispatch directly in Android without failing or requiring desktop Web Push VAPID in WebView.

### Changed
- **Branding, App Icon & Artifact Renaming**:
  - Official release APK renamed from `morning-brief-*` to `hark-daily-1.0.0.apk` and Play Store bundle to `hark-daily-1.0.0.aab`.
  - Replaced generic Android robot icon across all densities and Android 7+ / 8+ adaptive launchers with official Hark Daily logo (`ic_launcher`, `ic_launcher_round`, `ic_launcher_foreground`).
  - Darkened launcher background to `#0B1019` and updated all 11 splash screens across all screen densities.
- **Android Status Bar & Safe Area Inset Fix**:
  - Fixed topbar overlap with Android status bar icons (clock, LTE, battery).
  - Configured native window insets in `MainActivity` with `#0D0D0D` status bar color, light status bar icons, and `fitsSystemWindows="true"` layout padding.
  - Updated mobile topbar CSS to strictly respect `env(safe-area-inset-top, 0px)`.

---

## [0.1.70] - 2026-10-29

### Added
- **Multi-Country Editions (Canada, United States, India)**:
  - Added dedicated feeds for the **United States (`us`)** (The New York Times, NPR Politics, Variety, CBS Sports) and **India (`in`)** (The Hindu, The Indian Express Politics & Entertainment, ESPNcricinfo) alongside **Canada (`ca`)** (CBC News, BetaKit).
  - Implemented shared global technology and science sections (`ai`, `tech`, `science`) voiced once and reused across all country editions.
  - Added `--edition` CLI flag (`ca`, `us`, `in`, or combinations like `ca,us`) to `python -m app pack`.
  - Added two-tier batch scheduling: morning batch (~6:00 AM EDT) renders Canada & US editions; evening batch (~6:00 PM EDT / 3:30 AM IST) renders India editions for their morning commute while reusing today's global tech and science audio.
  - Zero database schema migration: country editions are indexed cleanly under `story_audio` composite keys (`top_us`, `top_in`, etc.) preserving 100% backward compatibility.
- **Client Edition Switcher & Auto-Detection**:
  - Web and Android clients automatically detect user country edition from timezone (`Asia/Kolkata` -> `in`, US zones -> `us`, Canadian zones -> `ca`).
  - Added sleek, responsive flag-code chip (`🇨🇦 CA ▾`, `🇺🇸 US ▾`, `🇮🇳 IN ▾`) in topbar and Settings sheet with instantaneous 0ms audio switching.
  - Implemented resilient fallback: missing regional clips cleanly fallback to base section audio without playback interruption.
- **Story Sharing & Deep-Linking Router**:
  - Added 1-click native Web Share and clipboard sharing triggers on every story card.
  - Supported URL deep-linking: `?story={section}-{rank}&date={YYYY-MM-DD}`.
  - Built-in lineup expansion guarantees shared links load and play the exact targeted story even if it exceeds the user's default story count.
- **Privacy-Respecting Analytics & Cookie Consent**:
  - Integrated Google Analytics 4 (`G-8LV7D5TDT2`) with lightweight, non-intrusive consent banner (Accept / Reject).
  - Custom event telemetry for story sharing (`share`), shared link opens (`shared_link_open`), edition switching (`select_content`), and outbound footer links.
  - Added `sitemap.xml` and `robots.txt` for search engine discovery.

### Changed
- **Time-Neutral 24-Hour Listening**:
  - Neutralized all broadcast scripts, podcast banter prompts, and outro framing to remove morning-locked phrasing (*"Good morning"*, *"morning coffee"*, *"morning brief"*, *"see you tomorrow morning"*).
  - Outro note and banter title updated to *"Welcome · Today's preview"* and *"That's today's brief · Signing off"*.
- **Topbar Responsive Layout Fix**:
  - Prevented greeting / wishes text from collapsing by applying `flex-shrink: 0;` on desktop and flexible truncation on mobile.
  - Redesigned edition chip to compact 56px pill on mobile and 83px on desktop, preventing header crowding across all viewports from 360px to 4K.
  - Bumped PWA service worker cache to `hark-daily-v33`.

---

## [0.1.69] - 2026-10-28

### Added
- **Podcast Mode Intro Clean Titles & Logo Artwork**:
  - Replaced the full spoken speech text in the player title with a clean broadcast title message (e.g. `Good morning · Today's preview`, `Coming up · Top stories`, `Up next · Tech`, and `That's today's briefing · Signing off`).
  - The bottom Read-Along / subtitle section continues to present the full sentence-by-sentence spoken speech transcript.
  - During opening chat, teasers, and outro sign-off, the player displays the official Hark Daily podcast artwork (`/icons/icon-512.png` on Web, `R.drawable.ic_hark_logo` on Android) instead of the first article's thumbnail.
- **Lively Conversational Banter & Natural Pauses**:
  - Upgraded podcast banter AI prompt and built-in templates to introduce lively interjections, conversational cadence, beats (`...`), and expressive neural voice tags (`[chuckle]`, `[laugh]`, `[sigh]`, `[gasp]`).
  - Added natural 0.35s inter-turn breathing pauses (`[[pause:0.35]]`) between alternating speakers in `app/podcast.py`.
  - Fixed multi-host narrator badge formatting to cleanly render `Matthew & Kelly` instead of `Matthew Reference+Kelly`.
- **Direct Home Page Access (Guest Mode / Zero Forced Login)**:
  - Web visitors land directly on Today's Brief (`page-today`) with immediate access to play the full briefing without requiring an account.
  - Added guest preference storage in `localStorage` (`mb-guest-settings`) that automatically migrates to profile upon sign-in.
  - Added sleek, dismissible **Guest Action Banner** on Today's screen offering one-tap notifications, PWA installation, and optional sign-in.
  - Added clean topbar "Sign in" pill button and Settings "Sign in to Hark Daily" entry point for guests.

### Changed
- **Streamlined Landing & Preview Experience**:
  - Removed artificial 2-story audio gate (`PREVIEW_STORIES = Infinity`) in `web/js/landing.js`.
  - Replaced confusing "Keep listening" dialog button with honest "Go to Today's Brief →" CTA.
  - Updated narrator roster to reflect active voices: C-3PO, Matthew, and Kelly.
  - Bumped PWA service worker cache to `hark-daily-v21`.

---

## [0.1.68] - 2026-10-28

### Fixed
- **Web PWA Public Storage Fallback & Multi-Host Ready Check**:
  - Implemented CDN public storage fallback in `web/js/api.js` (`publicPack`) matching Android's `Supabase.kt`. Web now automatically falls back to fetching `showcase/pack-$date.json` or `showcase/pack.json` from Supabase Storage CDN if PostgREST queries fail or tables lack anon read permissions.
  - Fixed multi-host ready check in `web/js/app.js` (`loadStoryPack`): handles concatenated host voice IDs in Podcast mode (e.g. `matthew_reference+kelly_reference`) by splitting hosts and validating each narrator against `pack_ready` notes.
  - Added older news fallback in `web/js/app.js`: if today's pack is unavailable or mid-recording, the web app automatically falls back to `latestStoryDate` instead of rendering "Not published yet".
  - Fixed story count reload in Android (`AppViewModel.kt`): added `force = true` reload when story counts or briefing editions change, preventing ExoPlayer from continuing to play previous queued media items.
- Bumped PWA service worker cache to `hark-daily-v20` and Android version to `0.1.68` (`168`).

---

## [0.1.67] - 2026-10-28

### Fixed
- **Atomic Media Loading & Playlist Synchronization on Story Count Changes**:
  - Replaced separate asynchronous `load()` and `seekGlobal()` calls in Android with atomic `c.setMediaItems(items, startIndex, startPositionMs)`. This eliminates race conditions where ExoPlayer evaluated seek indices against the old timeline before Binder IPC delivered the new timeline, which previously caused the voice to read an unrelated story from the old lineup while displaying a different card on screen.
  - Synchronized `nowPlaying` and `briefing` state flows across `doFetchPack()`, `load()`, and `setBriefingMode()`, ensuring the floating MiniPlayer and the broadsheet card view always reference the exact same story lineup and timeline timestamps.
  - Enhanced Web PWA `saveAll()` to retain active story ID and seek cleanly to the target story upon lineup updates.

### Infrastructure
- **Full GCP Infrastructure Decommission & Mac Local Automation**:
  - Permanently turned off and deleted all Google Cloud Platform components (Compute Engine VM `morning-brief-voice`, attached 60GB disk, firewall rules, Cloud Run jobs `morning-brief-pack` and `morning-brief-report`, Cloud Scheduler jobs, and Artifact Registry repository `voice-service`). Zero GCP cost or cloud stockouts.
  - Configured local Mac M3 Pro as primary daily briefing runner with `scripts/morning_pack_mac.sh` and LaunchAgent `me.vattitude.harkdaily.morning` scheduled at 06:00 AM daily, running Apple Silicon MPS Chatterbox-Turbo with `caffeinate -i -s -m`.
- Bumped PWA service worker cache to `hark-daily-v19` and Android version to `0.1.67` (`167`).

---

## [0.1.66] - 2026-10-28

### Fixed
- **Audio Queue & Lineup Desynchronization on Story Count Changes**:
  - `Briefing.mediaId` now incorporates a cryptographic fingerprint of the card lineup and voice (`$version-$hash`), ensuring ExoPlayer detects when story counts, section order, or narrators change.
  - Previously, `Briefing.mediaId` was static (`$date-$mode@$version`), causing ExoPlayer to ignore lineup changes and continue playing stale audio clips (e.g. reading removed Politics stories while highlighting unrelated Tech stories on screen).
  - Added double verification in `load()` checking both `mediaId` and `mediaItemCount` mismatch.
  - Seamless resume: if the currently playing story remains in the modified lineup, playback seamlessly resumes at the exact second; if the story was removed by the user, playback cleanly resets and stops.
  - Web PWA: updated `saveAll()` to immediately rebuild and reload `state.briefing` upon saving topic/source changes.
- Bumped PWA service worker cache to `hark-daily-v18` and Android version to `0.1.66` (`166`).

---

## [0.1.65] - 2026-10-27

### Added
- **Default Podcast Edition**: Made Podcast Edition the default playback mode across both Web (`app.js`, `sheets.js`) and Android (`Prefs.kt`, `AppViewModel.kt`), automatically falling back to the Full Brief when podcast banter is unavailable.
- **Alternating Host Voices in Podcast Mode**: News stories are now co-anchored and alternated between both hosts (Matthew & Kelly) across the entire briefing instead of a single voice reading all stories. The narrator credit displays both co-hosts ("Matthew & Kelly").
- **Em-dash and En-dash Normalization**: Stripped em-dashes (`—`) and en-dashes (`–`) across podcast dialogue generation, story pack synthesis, and the `voice_service` pipeline, converting them to natural comma pauses to prevent Chatterbox from speeding through hyphens.
- Bumped PWA service worker cache to `hark-daily-v17` and Android version to `0.1.65` (`165`).

---

## [0.1.64] - 2026-10-27

### Added
- **Podcast Mode for Android**: Full client parity with web for two-host conversational podcast mode (`PODCAST_HOSTS`, default Matthew & Kelly).
  - Fetches and stitches daily podcast banter (`podcast_clips`) dynamically matching listener topic preferences within the 90-second banter budget.
  - Added "Podcast Edition" pill selector on `TodayScreen` and dedicated row in `SettingsScreen` with violet badge and microphone iconography.
  - Seamless fallback handling: if banter is not yet published for the day or fails, automatically falls back to the Standard Edition and displays an unobtrusive status note.
  - Unit test coverage in `StoryPackTest.kt` verifying timeline assembly, teaser/bridge budget enforcement, and fallback behavior.
- Bumped PWA service worker cache to `hark-daily-v16`.

---

## [0.1.63] - 2026-10-27

### Added
- **Chatterbox voice tags in podcast banter**: hosts can now `[laugh]`, `[chuckle]`, `[sigh]`, `[gasp]` and so on, performed natively by the voice. Tags are whitelisted, capped at 2 per piece, stripped from the Top stories and Politics banter, and removed from captions. Any other bracketed text rejects the piece.

- `python -m app pack --podcast-only [--force]`: writes and voices the banter for the stories already published today, without fetching news or re-voicing stories. Supabase SQL for the new table is also in `supabase/podcast_clips.sql`.

---

## [0.1.62] - 2026-10-27

### Added
- **Podcast mode (web, feature-flagged)**: two configurable hosts (`PODCAST_HOSTS`, default Matthew and Kelly) chat around the day's news. Banter is written once a day by the existing Gemini/Groq chain with validated output and a built-in template fallback ([`app/podcast.py`](app/podcast.py)), voiced per host, and assembled client-side to match each listener's categories within a 90 s banter budget.
- Kill switches on both sides: `PODCAST_ENABLED` (server, off by default, published via `app_status`) and `FEATURES.podcast` (`web/config.js`). Any failure leaves the Full Brief untouched.
- `podcast_clips` table in `supabase/schema.sql` (run it before enabling the flag).

### Changed
- Rapid Fire is hidden (`FEATURES.rapid = false`), not removed. Android parity is next.
- Bumped PWA cache to `hark-daily-v15`.

---

## [0.1.61] - 2026-10-27

### Added
- **Modular Voice Lineup (C-3PO Flagship, Matthew & Kelly)**:
  - Rotated the active narrator lineup to permanent flagship anchor C-3PO (`c3po_reference`) alongside modular neural narrators Matthew (`matthew_reference`) and Kelly (`kelly_reference`).
  - Added dynamic voice architecture across Android (`Voices.kt`, `SettingsScreen.kt`) and Web (`api.js`): any present or future voice ID is dynamically formatted with clean title-casing and default avatars without client regressions.
  - Added vibrant visual gradients for Matthew (royal blue) and Kelly (rose) in Android Settings.
- **Section Starvation Protection & ScienceDaily Feed**:
  - Implemented 3-tier recency backfill in `app/topics.py` (`top_n()`) with pool expansion to 20 stories to guarantee full 5-story sections during multi-run editions.
  - Added ScienceDaily source with automated fallback to CBC Science.
  - Added same-day unexpired story backfill and rank-shifted audio reuse (`existing_by_url`) in `app/storypack.py`.
- **Cache & API Updates**:
  - Bumped PWA service worker offline cache to `hark-daily-v14`.
  - Updated API documentation and client integration guides in `API_DOCUMENTATION.md` and `docs/TECHNICAL.md`.

---

## [0.1.60] - 2026-10-25

### Fixed
- **Dynamic Version Display in Settings**:
  - Replaced hardcoded version string (`v0.1.47`) in `SettingsScreen.kt` with dynamic `BuildConfig.VERSION_NAME`, ensuring the settings footer always reflects the true build version.
  - Added memory rule in `.agents/rules/commit-and-version.md` to guarantee UI components always bind dynamically to `BuildConfig.VERSION_NAME`.

---

## [0.1.59] - 2026-10-25

### Fixed
- **Clean Card Summary Display (No Duplicate Headline or Banter on Screen)**:
  - Fixed story cards in Android and Web displaying the repeated headline and conversational filler in the card body text. The headline and filler remain exclusively in the voiced audio narration, while visual cards now display the clean, readable article summary.
  - Added `stripHeadlineAndFiller` across Android (`StoryPack.kt`, `Briefing.kt`) and Web (`storypack.js`), ensuring even existing briefings instantly render clean body text without app-level duplication.
- **Stripped Editorial Lead-in Prefixes (BetaKit "The news:")**:
  - Filtered out publication section labels (`"The news:"`, `"From the source:"`, `"Why it matters:"`, `"The big picture:"`, etc.) in `app/summarizer.py` so they are never voiced or shown in card summaries.
  - Bumped PWA service worker cache to `hark-daily-v13`.

---

## [0.1.58] - 2026-10-25

### Added
- **Broadcast Headline Narration & Podcast Banter Fillers**:
  - Upgraded story scripts to naturally read `[Headline] + [Podcast Banter Filler] + [Body Summary]`, delivering a polished podcast/radio listening experience for eyes-free listeners.
  - Added rotating friendly conversational connectors across stories (`"Here are the details:"`, `"Here's what you need to know:"`, `"Taking a closer look:"`, `"Here's what's happening:"`, `"According to the reporting:"`, `"In the details:"`, `"Behind the headline:"`).
- **60% Word-Overlap Deduplication Filter**:
  - Implemented automatic token overlap analysis in `app/summarizer.py`: when article lead sentences repeat the headline verbatim ($\ge 60\%$ word overlap), sentence 1 is dropped, advancing the narrator directly to rich background details.
- **Option A Editorial Hero Card Layout (Android & Web)**:
  - **Hero Lead Card**: Currently playing / active stories expand to feature a prominent full-width 16:9 editorial hero banner image (`height: 180dp`, `RoundedCornerShape(16.dp)`) with subtle border and crisp typography.
  - **Enlarged Secondary Thumbnails**: Secondary story cards now feature generous, prominent 72×72dp thumbnails with rounded corners (12dp).
  - **Mini Player / Hero Art**: Enlarged playback artwork box from 48dp to 56dp with 14dp rounded corners.
  - **Mobile Web Imagery Restored**: Removed `.story-thumb { display: none; }` on phone viewports (`@media (max-width: 600px)`), enabling rich photography across mobile web.

---

## [0.1.57] - 2026-10-24

### Added
- **Permanent Static Voice Notes Library & VM Pre-Closure Guard**:
  - Voice transitions and greetings (11 notes per voice: 3 greetings, 7 section intros, 1 outro) are now permanently stored under `notes/static/{note_key}-{voice}.mp3` and indexed under sentinel date `2000-01-01`.
  - Added `ensure_static_notes()` pre-closure verification: when daily generation runs or a new voice is added, any missing static notes are automatically synthesized using the active GPU VM session before VM shutdown.
  - Subsequent runs reuse existing static notes instantly with 0 GPU synthesis time and zero storage audio duplication.
  - Hardened `prune_older()` to protect `STATIC_DATE` rows and guarantee audio files under `notes/static/` are permanent and never deleted.
  - Backfilled and verified all 44 static notes across C-3PO, Alice, Mike, and Jerry in Supabase storage and database.
- **Documentation & Legal Updates**:
  - Completely updated `README.md` to showcase the new multi-provider architecture (CBC News, TechCrunch, BetaKit), flagship voice lineup (C-3PO & Alice), Android pull-down-to-refresh, and dual listening modes (Full & Rapid).
  - Refreshed high-resolution desktop and mobile UI screenshots in `docs/screenshots/`.
  - Updated `web/privacy.html` and `web/terms.html` to reflect modern multi-provider news sourcing, shared cloud audio privacy guarantees, and publisher attribution.

---

## [0.1.56] - 2026-10-24

### Added
- **Android Pull-Down-to-Refresh Gesture**:
  - Implemented pull-down-to-refresh on `TodayScreen` using Compose Material3's `PullToRefreshBox` with customized brand indicator styling (`t.cardBg`, `t.ink`).
  - Added `isRefreshing` state flow and updated `refreshPack()` in `AppViewModel` to trigger background story and audio re-fetch while retaining current briefing state.
  - Bumped Android app version to `0.1.56` (`156`).

---

## [0.1.55] - 2026-10-24

### Changed
- **Configured Canadian Tech via BetaKit**:
  - Set `tech` section source to BetaKit (`https://betakit.com/feed/`) in `app/topics.py`.
  - Bumped PWA service worker cache to `hark-daily-v11` and Android version to `0.1.55` (`155`).

---

## [0.1.54] - 2026-10-24

### Changed
- **Provider-Agnostic Topics Architecture (`app/topics.py`)**:
  - Removed vendor-specific file naming: renamed `app/cbc.py` to generic `app/topics.py` and completely deleted deprecated `app/guardian.py`.
  - Configured multi-provider briefing topics:
    - CBC News: Top Stories, Politics, Entertainment, Science, Sports.
    - TechCrunch: AI category (`techcrunch.com/category/artificial-intelligence/feed/`) and Tech (`techcrunch.com/feed/`).
  - Updated all imports, test harnesses (`tests/test_topics.py`), Android/Web references, and documentation.
  - Bumped PWA service worker cache to `hark-daily-v10` and Android version to `0.1.54` (`154`).

---

## [0.1.53] - 2026-10-24

### Changed
- **Web & Android UI Voice Synchronization (C-3PO Default, Alice Alternate)**:
  - Updated Web PWA voice selectors in `web/js/api.js` (`BUILTIN_VOICES`) to offer active voices: C-3PO (`c3po_reference`) as flagship default and Alice (`her_reference`) as alternate. Bumped PWA service worker cache to `hark-daily-v9`.
  - Updated Android app (`PACK_VOICES` in `Voices.kt`) to align with C-3PO first and Alice second. `SettingsScreen` and `packVoice()` automatically default to C-3PO and gracefully discard obsolete narrator selections.
  - Updated Android unit test suite (`SettingsTest.kt`) to assert active 2-voice configuration and fallback behaviors.
- **Robust Error Handling for Removed / Absent GCP Components**:
  - Enhanced `app/gce.py` with immediate fail-fast error detection for removed or decommissioned GCP VM resources (`HTTP 404` or `403`), eliminating previous 180s timeout polling loops.
  - Hardened `stop_vm_verified()` to confirm VM shutdown immediately when the instance does not exist (404), avoiding spurious retry loops or false billing alerts for deleted VMs.
  - Converted unhandled `RuntimeError` on missing `VOICE_SERVICE_URL` to structured `VoiceServiceDown` with actionable configuration guidance.
  - Added `scripts/teardown-gce.sh` for one-command teardown of GCE GPU VMs and persistent disks to completely eliminate recurring GCP costs when desired.
  - Added unit test suite in `tests/test_safety_guards.py` covering GCE 404/403 fail-fast handling, immediate deletion verification, and missing voice URL guards.

---

## [0.1.52] - 2026-10-24

### Changed
- **GCP Cost Optimization & Streamlined Voice Pair (C-3PO Main, Alice Alternate)**:
  - Focused active voice synthesis on C-3PO (`c3po_reference`) as default/main and Alice (`her_reference`) as alternate, halving daily L4 GPU synthesis time from ~26m to ~13m.
  - Updated Cloud Run jobs (`morning-brief-pack`, `morning-brief-report`) live in GCP with `STORY_VOICES=c3po_reference,her_reference` and `STORY_VOICE=c3po_reference`.
  - Pruned 6 dangling untagged container builds from Artifact Registry to reclaim storage space.
  - Adjusted GCE deployment script boot disk size from 60 GB to 40 GB.

---

## [0.1.51] - 2026-10-24

### Changed
- **Renamed Story Pack Module to Reflect CBC & Multi-Provider Architecture**:
  - Renamed `app/guardian.py` to `app/cbc.py` and `tests/test_guardian_sections.py` to `tests/test_cbc_sections.py`.
  - Maintained backward compatibility stub in `app/guardian.py` forwarding all symbols to `app.cbc`.
  - Updated all internal imports, pipeline references, and documentation across Android, Web (`sw.js` cache bumped to `hark-daily-v8`), and tests.

---

## [0.1.50] - 2026-10-24

### Changed
- **Multi-Provider Story Pack & Media Player Filtering**:
  - Transitioned story pack sections to specialized sources: CBC News for Top stories, Politics, Entertainment, Science, and Sports; TechCrunch for AI; and BetaKit for Canadian Tech.
  - Hardened feed parsing in `app/guardian.py` to automatically skip video/audio player stubs (`/player/play/`) in favor of full reporting articles.
  - Added unit test coverage for section provider mappings and media player stub exclusion.

---

## [0.1.49] - 2026-10-22

### Changed
- **Instant Briefing Loading, Screen-Awake Playback & Resilient Cloud Sync**:
  - **Screen Awake During Active Playback & Builds**:
    - Added `FLAG_KEEP_SCREEN_ON` in `MainActivity` whenever the main audio player, onboarding demo, voice preview, or briefing build worker is active, preventing device sleep interruptions.
  - **Single-Fetch Full & Rapid Editions (`StoryPack.fetchBoth`)**:
    - Refactored `StoryPack` to fetch the day's shared `story_audio` and `voice_notes` rows once and assemble both Full and Rapid Fire editions in a single round-trip, with automatic fallback to the latest available briefing date if today's pack is still generating.
    - Persisted `briefingMode` (`full` vs `rapid`) in `Prefs` across app restarts and fixed `TodayScreen` empty-state flicker during initial load.
  - **Public / Guest Access & Resilient Supabase Fallbacks**:
    - Granted `anon` read access to `story_audio` and `voice_notes` in `supabase/schema.sql` and published full guest pack manifests (`showcase/pack.json`) in `app/storypack.py`.
    - Hardened `Supabase.storyAudio()` and `Supabase.voiceNotes()` to seamlessly fall back to public anon queries and showcase storage manifests when an auth token expires or a user is browsing as a guest.
    - Added unit tests in `StoryPackTest.kt` verifying Full and Rapid pack assembly, section ordering, and showcase fallback parsing.

---

## [0.1.48] - 2026-10-22

### Changed
- **C-3PO Flagship Voice, Streamlined Onboarding & Instant Guest Playback**:
  - **C-3PO Front & Center**:
    - Featured C-3PO as the flagship narrator on the Onboarding Welcome screen (*"Today's brief, narrated by C-3PO"* and *"Voiced by C-3PO & more — Your daily news delivered with protocol precision"*).
    - Bundled authentic, high-fidelity C-3PO audio sample directly into the app (`sample_brief.mp3`), letting new users hear C-3PO narrate today's news before signing up.
    - Updated default app narrator voice to `c3po_reference` (C-3PO).
  - **Frictionless 2-Step Onboarding**:
    - Removed mandatory/suggested Google Sign-in step from the onboarding flow entirely. Onboarding now cleanly flows: Welcome (sample C-3PO brief) → Topics selection → Today's live news.
    - Google Account sign-in remains easily accessible within the Settings tab for cloud synchronization and cross-device preferences.
    - Removed premature Edition selector (Full Brief vs. Rapid Fire) from the welcome screen, eliminating cognitive friction for first-time listeners.
  - **Guest Listener Cold-Start & Instant News Loading**:
    - Resolved the *"Today's brief isn't ready yet"* issue encountered by guest users who skipped sign-in. Root cause: Supabase `story_audio` table RLS requires authenticated sessions, returning HTTP 401 for unauthenticated clients.
    - Added `StoryPack.fetchShowcase(voice)` to fetch publicly hosted daily briefing packs (`showcase/sample-${voice}.json`) from Supabase Storage without requiring authentication.
    - `AppViewModel.fetchPack()` now automatically falls back to showcase briefings whenever unauthenticated or when live packs are unavailable, ensuring new and guest users immediately receive and hear today's live news without delays.

---

## [0.1.47] - 2026-10-22

### Changed
- **Audio Follow-Along, MiniPlayer & Editorial Polish**:
  - **Auto-Expand & Smooth Story Follow-Along**:
    - Active playing story now automatically expands to display complete summary, external article link, source citations, and report action, collapsing previously read stories.
    - Added smooth animated follow-along scroll that brings the current story into focus without interrupting recent user scroll gestures.
  - **MiniPlayer Bottom Toolbar Integration**:
    - Fixed date string parsing in briefing media IDs (`substringBefore('@').removeSuffix("-full").removeSuffix("-rapid")`) ensuring `nowPlaying` and player state remain in sync across all playback modes.
    - Floating MiniPlayer now reliably appears above the bottom tab bar whenever the hero player is scrolled out of view on the Today tab or when browsing Sources and Settings tabs.
    - Integrated play/pause transport button and next story button (`|>`) directly into the MiniPlayer with smooth return-to-hero interaction on card tap.
  - **Sources Screen Broadsheet Redesign**:
    - Added **Daily Edition Profile** glass card highlighting total selected stories and calculated audio duration (`~X min audio`).
    - Added category avatar tiles (38dp rounded) with topic-specific iconography (Globe, SmartToy, Computer, AccountBalance, Theaters, Science, SportsSoccer, LocationCity) and category color tints.
    - Replaced disconnected chevron arrows with a unified solid pill capsule for reordering topics and adjusting story counts.
  - **Settings Screen Broadsheet Overhaul**:
    - Added dedicated **Edition Selector** card (Standard Edition vs ⚡ Rapid Fire Edition with 1.1x speed indicator).
    - Redesigned **Narrator Voice Selector** with custom gradient avatar badges (Alice in warm amber, Mike in royal blue, Jerry in emerald green, C-3PO in golden droid brass), active selection glow, checkmarks, and animated audio equalizer previews.
    - Added broadsheet Hark Daily footer with version indicator and legal links.
  - **Onboarding Audio Robustness**:
    - Integrated `DisposableEffect` and navigation hooks to immediately halt demo audio playback when advancing steps, navigating back, skipping, or completing onboarding.
    - Dynamic demo playback speed respects Rapid Fire mode (1.1x speed).
    - Bundled crisp, low-latency sample brief audio asset.

---

## [0.1.46] - 2026-10-22

### Changed
- **Android App Store Readiness & Design Overhaul**:
  - **App Identity & High-Res Icons**:
    - Renamed application to **Hark Daily** across all Android system resources.
    - Generated complete adaptive and mipmap icon suites across all densities (`mdpi`, `hdpi`, `xhdpi`, `xxhdpi`, `xxxhdpi`) matching the web PWA's obsidian and dawn horizon artwork (`ic_launcher.png`, `ic_launcher_round.png`).
  - **Onboarding Experience Overhaul**:
    - Branded with 80dp glowing Hark Daily app mark and updated tagline: *"The news you hear, not just read."*
    - Added **Preferred Edition Selector** directly into onboarding (Full Brief ~10m vs. ⚡ Rapid Fire @ 1.1x).
    - Upgraded sample brief player with jewel amber play button and progress track.
    - Added category-colored accent dots to topic selection rows and introduced "Skip for now" to support guest listening without blocking setup.
  - **Screen Layout & Viewport Optimization**:
    - Replaced the oversized notice banner with a compact 36dp pill (`Showing latest brief` with inline actions).
    - Reduced hero deck height by >150dp: streamlined 32dp edition selector that prevents line wrapping, 48dp audio art tile, and a collapsible Read-Along visor.
    - Story cards now sit comfortably above the fold on all standard mobile screens without getting buried.
  - **Story Card Refinement**:
    - Added a 2-line summary preview when cards are collapsed, mirroring the PWA `.story-snippet` for quick skimming.
    - Added category-tinted play tiles (38dp) with category color accent and play/soundwave indicator.
    - Eliminated duplicate section title labels within card headers.
    - Full drawer expansion reveals complete summary, source attributions, external article link, and report button.
  - **Public Briefing Access**:
    - Fixed public briefing queries (`storyAudio`, `latestStoryDate`, `voiceNotes`) to allow unauthenticated/guest listeners to stream public daily packs without authentication errors.

---

## [0.1.45] - 2026-10-22

### Changed
- **Android App UI & Feature Parity with Hark Daily PWA Overhaul**:
  - **Acoustic Studio Deck Hero**:
    - Replaced the legacy player card with an elevated Hi-Fi Acoustic Studio Deck featuring an amber sunburst top horizon bar (3.5dp), ambient warm glow during playback, tactile jewel amber play button, and recessed console deck (`#0B0F17` in dark mode).
    - Integrated Read-Along Teleprompter Visor directly beneath the console deck with live narrator text tracking and full text expand/collapse.
    - Updated app header branding to "Hark Daily" with tagline "The news you hear, not just read."
  - **⚡ Rapid Fire Mode on Android**:
    - Added instant switcher between **Full Brief** (~10 min) and **⚡ Rapid Fire** (Top 5 stories @ 1.1x speed).
    - Rapid Fire curates the top 5 stories of the day, sets playback speed automatically to 1.1x, and updates transport speed pills with `1.1x` option.
  - **Editorial Broadsheet Story Cards**:
    - Distinct story cards with 4dp category colored left spine (`t.categoryColor(card.section)`).
    - Amber accent border and ambient shadow when story is playing.
    - Upgraded progress bar and scrubbers with warm amber track fill and jewel thumb.
    - Bottom MiniPlayer and TabBar updated with Hark Daily amber accent highlights and tactile jewel play button.

---

## [0.1.44] - 2026-10-19

### Changed
- **UI Design Overhaul: Acoustic Studio Deck vs. Editorial Broadsheet**:
  - **News Player (`.hero`)**: Redesigned as an elevated Hi-Fi Acoustic Studio Deck featuring an amber sunburst top horizon bar (`border-top: 3.5px solid var(--accent)`), ambient radial warmth, a tactile jewel sunburst play button, seamless recessed waveform deck, and a teleprompter-styled Read Along prompter.
  - **Dark Mode Separation**: Solved dark mode sameness by styling the player as a deep obsidian console (`#131926` to `#0c1018`) with amber glow, while news articles elevate to crisp slate tiles (`#141c2c`) with `#f8fafc` typography.
  - **Editorial News Cards (`.story-row`)**: Introduced vibrant 4px category accent spines (`border-left: 4px solid var(--cat)`), interactive hover elevation, and vivid amber edge-glow during playback.
  - **Duplicate Text & Read-Along Polish**:
    - Eliminated duplicate section text in the player kicker (no more `[PAUSED · TOP STORIES] · TOP STORIES`).
    - Fixed duplicate snippet text when expanding story details (snippet cleanly yields to the full summary drawer).
    - Replaced clunky orange focus boxes in Read-Along with word-level amber typography glow and crisp contrast tracking.
  - Service worker cache bumped to `hark-daily-v7`.

---

## [0.1.43] - 2026-10-19

### Changed
- **⚡ Rapid Fire Rethink (Top 5 Stories @ 1.1x speed)**:
  - Curates all 5 top stories of the day from the Top Stories section (rather than 1 clip per section).
  - Automatically speeds up audio narration to **1.1x** in Rapid Fire mode for a punchy, brisk headline delivery.
  - Dynamic transport speed pills automatically display and highlight the `1.1x` option when in Rapid Fire mode, while preserving standard speed settings for Full Edition.
  - Mode-specific playback position memory prevents position collisions between Full Edition and Rapid Fire.
  - Service worker cache bumped to `hark-daily-v6`.

---

## [0.1.42] - 2026-10-19

### Added
- **⚡ Rapid Fire Mode (90-second speed run)**:
  - Instant client-side edition switching between **Full Brief** (~10 min) and **Rapid Fire** (⚡ 90s) with zero server generation or GPU cost.
  - Curates top-ranked story clips across the listener's first four active sections without intro delays.
  - Tactile segmented edition switcher on the home screen hero player card with real-time lineup and duration updates.
  - Preferred edition selector integrated into the first-run onboarding Welcome Sheet.
- **Continuous Lock-Screen Audio (Android PWA & iOS Safari)**:
  - Refactored audio playback engine to use a single persistent in-DOM `<audio>` element, preventing Android Chrome and iOS WebKit background audio focus revocation when advancing chapters.
  - Headless background clip preloading into HTTP cache for seamless, gapless track transitions.
  - Added `navigator.mediaSession.setPositionState` synchronization for accurate lock-screen scrubbers across multi-clip briefings.

### Changed
- **Default Appearance to Light Mode**:
  - Application theme now defaults to clean, warm paper Light Mode across the web app, landing page, and legal pages.
  - Service worker cache bumped to `hark-daily-v5`.

---

## [0.1.41] - 2026-10-18

### Added
- **GPU Cost Safeguards & Verified Shutdown**:
  - Automatic verified VM shutdown on every exit path, even if the VM was already running before the session.
  - Hypervisor-level 90-minute `max-run-duration` with `instance-termination-action=STOP` on GCP.
  - Multi-attempt verified stopping with Compute Engine status polling.
- **Pipeline Resilience & Narrator Isolation**:
  - Per-narrator error isolation in `storypack.build`: completed narrators are preserved and published even if another narrator fails.
  - Internal `--deadline` parameter stops scheduling new clips cleanly before container timeouts occur.
  - Automatic retry for transient 429/502/503/504/520–524 HTTP errors in Supabase storage and database calls.
  - Cross-process distributed lease locking (`public.pack_lease`) prevents conflicting runs from hitting the GPU simultaneously.
- **Performance Optimizations**:
  - Pipelined clip uploads: audio uploads to Supabase Storage asynchronously in background threads while the next clip synthesizes.
  - Framing notes carry-over: reuses identical greetings and section intros from the previous day via Storage copy without re-voicing (saving 44 clips / ~8 min).
- **Automation & Scheduling**:
  - Cloud Run `morning-brief-pack` job configured with 60m timeout, 50m deadline, and 0 retries to prevent runaway billing.
  - Added secondary safety-net job `morning-brief-report` at 06:15 AM to verify completeness, retry missing narrators, and alert admins.
  - Persistent VAPID keys passed to Cloud Run containers, eliminating ephemeral key churn and 403 push notification errors.
  - Thread-safe voice conditioning in Chatterbox-Turbo TTS engine.

---

## [0.1.40] - 2026-10-18

### Changed
- **C-3PO is the default narrator** for the landing preview and for new accounts (`DEFAULT_VOICE_ID`). The voice a visitor hears first carries into their account. Web service worker cache is now `morning-brief-v45`.

---

## [0.1.39] - 2026-10-18

### Changed
- **Web onboarding no longer forces sign-in**: "Start your brief" plays today's top 2 stories in the chosen narrator, with voice chips (Alice, Mike, Jerry, C-3PO). A "Keep listening" prompt follows, and the chosen voice carries into the new account.
- The pack publishes a landing sample per narrator (`showcase/sample-<voice>.json`), top 2 stories only. The checked-in `web/sample` bundle is removed.
- Web service worker cache bumped to `morning-brief-v44`.

---

## [0.1.35] - 2026-10-10

### Added
- **4 Distinct Neural Narrators**: Added full support and pre-rendered story packs for:
  - 🤖 **C-3PO** (`c3po_reference`) — Polite, precise protocol droid voice style.
  - 🎙️ **Jerry** (`jerry_reference`) — Observational wit and dynamic commentary.
  - 📻 **Alice** (`her_reference`) — Warm British newsreader.
  - 🎙️ **Mike** (`him_reference`) — Crisp American morning news anchor.
- **Anytime-of-Day Greetings**: Dynamic time-based greetings (`Good morning`, `Good afternoon`, `Good evening`) pre-voiced for every narrator to support morning, midday, and evening listening.
- **Transparent Web Fallback & Availability Indicators**:
  - Web client tracks `availableVoices` per briefing date.
  - Narrator picker sheet displays `Pending` badges for voices that haven't yet rendered for a given day.
  - Player honestly notifies listeners if an unrecorded voice was requested and fell back to an active narrator.
- **Automated GCE GPU Lifecycle**: Worker automatically starts the NVIDIA L4 GPU VM (`morning-brief-voice`) on GCE, renders story audio, and unconditionally halts the VM to prevent idle compute costs.
- **Voice Studio & Audio Tooling**: Added 24kHz audio formatter and reference audio synchronizer (`scripts/sync-voices-to-gce.sh`).

### Fixed
- **Android App**:
  - Gated the "your last brief couldn't be made" error banner exclusively to admin accounts.
  - Gracefully fallback to any pre-existing cached briefing for standard listeners.
  - Added auto-timeout dismiss behavior for transient error banners.
- **Cloud Run Batch Worker**:
  - Configured `STORY_VOICES` environment variable explicitly across Google Cloud Run and Cloud Scheduler to voice all 4 narrators every morning at 05:00 AM.
  - Fixed audio generation pipeline to prevent dropping voices during scheduled runs.

---

## [0.1.34] - 2026-10-10

### Added
- **PWA v2 UI Redesign**: Modern frosted-glass aesthetic with compact mobile headers, continuous scrub bars, and circular button invariants.
- **Integrated Read-Along Mode**: Live transcript auto-scrolling with synchronized chapter and story card highlights.
- **Compact Narrator Switcher**: Bottom sheet drawer for rapid 1-tap switching between voice personas.

### Fixed
- **Read-Along Truncation**: Fixed transcript clipping and scroll sync across iOS Safari, iPadOS, and Android Chrome.
- **Player Geometry**: Resolved squished play/pause button states on narrow mobile viewports.

---

## [0.1.33] - 2026-10-09

### Added
- **Spoken Outro Sign-off**: Added a polite closing note (`outro`) after the final story so briefings do not terminate abruptly.
- **Freshness & Archive Indicators**: Added visual pills distinguishing today's sunrise edition from older archived editions.

### Fixed
- **Pack Completeness Gate**: PWA and Android clients strictly enforce `pack_ready` marker verification before playing, preventing partial or mixed-voice briefings mid-render.

---

## [0.1.30 - 0.1.32] - 2026-10-08

### Added
- **Single-Source Guardian Shared Story Pack**: Switched primary daily briefing generation to The Guardian's 7 official editorial categories (`top`, `ai`, `tech`, `politics`, `entertainment`, `science`, `sports`).
- **Extractive Algorithmic Summarizer**: Integrated `trafilatura` article extraction with TF-based lead-paragraph summarization, eliminating LLM hallucinations and rate limits for daily news.
- **0.8s Breath Intervals**: Inserted natural silent audio pauses (`gap.mp3`) between stories and chapter intros to prevent abrupt sentence collisions.
- **Admin Audio Dashboard**: Added real-time monitoring and rebuild controls for published audio packs.

---

## [0.1.18 - 0.1.25] - 2026-10-06

### Added
- **3-Step Welcome Onboarding**: Streamlined first-run experience for topic selection and voice preference.
- **Story Photos Toggle**: Added support for high-resolution color lead photography on story cards.
- **Multi-Provider AI Fallback**: Added support for Bring-Your-Own-Key (BYOK) AI summaries via Google Gemini (Gemini 2.5/3 Flash), Groq, and OpenRouter for custom RSS sources.
- **Cloud Run Deployment**: Containerized batch worker deployed to Google Cloud Run with Cloud Scheduler triggers.

---

## [0.1.0 - 0.1.17] - 2026-10-01

### Added
- **Initial Native Android App**: Jetpack Compose application with Android Media3 background playback, lock-screen controls, and notification integration.
- **Web Progressive Web App (PWA)**: Desktop and mobile PWA with offline caching and responsive light/dark themes.
- **Supabase Backend**: User authentication (Google OAuth & magic links), profile settings sync, and Storage bucket for audio clips.
- **Account Management**: Self-service account deletion cascading through all user data and audio links.
