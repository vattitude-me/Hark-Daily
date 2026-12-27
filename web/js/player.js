// Audio player: APK-style hero with segmented progress, chapters, lock-screen
// controls and resume.
//
// Two sources are supported:
//   * one file per briefing (briefing.audio_url) — the on-device build;
//   * a playlist of shared daily clips (briefing.clips[]) — the single-source pack,
//     played back to back with the next clip pre-buffered so the joins are seamless.
import { fmtTime, h, store } from './api.js';
import { banterTitle, formatGeneratedPeriod, isSpecialSegmentId, noteTitle, parseDialogueTurns } from './storypack.js';
import { isOffline, isSlow, noteSlow, noteStall, say } from './network.js';

export function splitSentences(text) {
  if (!text) return [];
  const clean = text.trim();
  if (!clean) return [];
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    try {
      const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
      const parts = Array.from(segmenter.segment(clean), (s) => s.segment.trim()).filter(Boolean);
      if (parts.length) return parts;
    } catch { /* fallback below */ }
  }
  const parts = clean.split(/(?<=[.!?]["'”’»)]?)\s+(?=[A-Z0-9"'“‘])/).map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts : [clean];
}

/** Where a briefing's playback position is remembered: each edition has its own timeline. */
export const posKeyFor = (b) => {
  const ed = b?.edition || 'ca';
  return b?.mode && b.mode !== 'full' ? `pos-${b?.date}-${b?.mode}-${ed}` : `pos-${b?.date}-${ed}`;
};

const SECTION_DISPLAY_FALLBACK = {
  top: 'Top stories',
  markets: 'Markets',
  ai: 'AI',
  tech: 'Tech',
  politics: 'Politics',
  entertainment: 'Entertainment',
  science: 'Science',
  sports: 'Sports',
};

/** Decouple backend regional section IDs (e.g. top_us, markets_in) from user-facing display names. */
export function sectionDisplayName(secKey, briefingSections = null) {
  if (!secKey) return '';
  const raw = String(secKey).trim();
  const base = raw.replace(/_(us|in|ca)$/i, '');
  if (Array.isArray(briefingSections)) {
    const hit = briefingSections.find((s) => s.key === raw || s.logicalKey === raw || s.key === base || s.logicalKey === base);
    if (hit?.title) return hit.title;
  }
  const fromMap = SECTION_DISPLAY_FALLBACK[base.toLowerCase()];
  if (fromMap) return fromMap;
  return base.replace(/_/g, ' ');
}

/** High-quality default SVG artwork per category when article images are missing or blocked. */
export function getDefaultCover(section = '') {
  const s = String(section || '').toLowerCase();
  if (s.includes('sport') || s.includes('cricket')) return '/icons/covers/sports.svg';
  if (s.includes('tech')) return '/icons/covers/tech.svg';
  if (s.includes('market')) return '/icons/covers/markets.svg';
  if (s.includes('politi')) return '/icons/covers/politics.svg';
  if (s.includes('entertain')) return '/icons/covers/entertainment.svg';
  if (s.includes('ai')) return '/icons/covers/ai.svg';
  if (s.includes('scien')) return '/icons/covers/science.svg';
  return '/icons/covers/default.svg';
}

/** Validates that external URLs start strictly with http:// or https:// to prevent javascript: and data: URI XSS (SEC-19). */
export function safeExternalUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

/** Resolves relative icon URLs against the current HTTP(S) origin for MediaMetadata & native fetchers. */
export function toAbsoluteArtworkUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/') && typeof window !== 'undefined' && typeof window.location?.origin === 'string' && /^https?:\/\//i.test(window.location.origin)) {
    return `${window.location.origin}${trimmed}`;
  }
  return trimmed;
}

const MP3_VERSIONS = [2.5, null, 2, 1];
const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_SAMPLE_RATES = {
  1: [44100, 48000, 32000, 0],
  2: [22050, 24000, 16000, 0],
  2.5: [11025, 12000, 8000, 0],
};

function parseMp3FrameHeader(buf, offset) {
  if (offset + 4 > buf.length) return null;
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  const b3 = buf[offset + 3];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const verBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (verBits === 1 || layerBits !== 1) return null; // Layer III only
  const version = MP3_VERSIONS[verBits];
  const brIdx = (b2 >> 4) & 0x0f;
  const srIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  const channelMode = (b3 >> 6) & 0x03;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const bitrate = (version === 1 ? MP3_BITRATES_V1_L3[brIdx] : MP3_BITRATES_V2_L3[brIdx]) * 1000;
  const sampleRate = MP3_SAMPLE_RATES[version][srIdx];
  if (!bitrate || !sampleRate) return null;
  const samplesPerFrame = version === 1 ? 1152 : 576;
  const frameLen = Math.floor(((samplesPerFrame / 8) * bitrate) / sampleRate) + padding;
  if (frameLen < 24 || offset + frameLen > buf.length) return null;
  const channels = channelMode === 3 ? 1 : 2;
  return { version, sampleRate, bitrate, channels, samplesPerFrame, frameLen };
}

function isMp3InfoFrame(buf, offset, frameLen) {
  const end = Math.min(buf.length, offset + frameLen);
  for (let i = offset + 4; i + 4 <= end; i += 1) {
    const tag = String.fromCharCode(buf[i], buf[i + 1], buf[i + 2], buf[i + 3]);
    if (tag === 'Xing' || tag === 'Info' || tag === 'VBRI') return true;
  }
  return false;
}

/**
 * Strip ID3v2/ID3v1 tags and Xing/Info/VBRI frames from an MP3 buffer.
 * Returns raw contiguous MPEG Layer III frames plus exact frame-derived duration and CBR check.
 */
export function stripMp3Frames(input) {
  if (!input) return null;
  const u8 = input instanceof Uint8Array
    ? input
    : (input instanceof ArrayBuffer ? new Uint8Array(input) : null);
  if (!u8 || u8.length < 24) return null;
  let start = 0;
  let end = u8.length;
  // Skip leading ID3v2 tag(s)
  while (start + 10 <= end && u8[start] === 0x49 && u8[start + 1] === 0x44 && u8[start + 2] === 0x33) {
    const size = ((u8[start + 6] & 0x7f) << 21)
      | ((u8[start + 7] & 0x7f) << 14)
      | ((u8[start + 8] & 0x7f) << 7)
      | (u8[start + 9] & 0x7f);
    const footer = (u8[start + 5] & 0x10) ? 10 : 0;
    start += 10 + size + footer;
  }
  // Skip trailing ID3v1 tag
  if (end - start >= 128 && u8[end - 128] === 0x54 && u8[end - 127] === 0x41 && u8[end - 126] === 0x47) {
    end -= 128;
  }
  let pos = start;
  let first = null;
  while (pos + 4 <= end) {
    const hdr = parseMp3FrameHeader(u8, pos);
    if (hdr && (pos + hdr.frameLen === end || parseMp3FrameHeader(u8, pos + hdr.frameLen))) {
      first = hdr;
      break;
    }
    pos += 1;
  }
  if (!first) return null;

  let framesStart = pos;
  let framesEnd = pos;
  let frameCount = 0;
  let duration = 0;
  let skippedInfo = false;
  let format = null;
  let isCbr = true;

  while (pos + 4 <= end) {
    const hdr = parseMp3FrameHeader(u8, pos);
    if (!hdr) break;
    if (!skippedInfo && frameCount === 0 && isMp3InfoFrame(u8, pos, hdr.frameLen)) {
      skippedInfo = true;
      pos += hdr.frameLen;
      framesStart = pos;
      framesEnd = pos;
      continue;
    }
    if (!format) {
      format = { version: hdr.version, sampleRate: hdr.sampleRate, channels: hdr.channels, bitrate: hdr.bitrate };
    } else if (
      hdr.version !== format.version
      || hdr.sampleRate !== format.sampleRate
      || hdr.channels !== format.channels
      || hdr.bitrate !== format.bitrate
    ) {
      isCbr = false;
    }
    frameCount += 1;
    duration += hdr.samplesPerFrame / hdr.sampleRate;
    pos += hdr.frameLen;
    framesEnd = pos;
  }
  if (!frameCount || !format) return null;
  return { bytes: u8.subarray(framesStart, framesEnd), format, frameCount, duration, isCbr };
}

/**
 * Stitch ordered `{ clipIdx, buffer }` CBR MP3 buffers into contiguous frame slices
 * with exact cumulative frame offsets. Returns `null` on format mismatch, VBR, or invalid bytes.
 */
export function stitchMp3Buffers(entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const parts = [];
  const offsets = [];
  let format = null;
  let cursor = 0;
  for (const entry of entries) {
    const parsed = stripMp3Frames(entry?.buffer);
    if (!parsed || !parsed.isCbr) return null;
    if (!format) {
      format = parsed.format;
    } else if (
      parsed.format.version !== format.version
      || parsed.format.sampleRate !== format.sampleRate
      || parsed.format.channels !== format.channels
      || parsed.format.bitrate !== format.bitrate
    ) {
      return null;
    }
    parts.push(parsed.bytes);
    const start = cursor;
    cursor += parsed.duration;
    offsets.push({ clipIdx: entry.clipIdx, start, end: cursor, duration: parsed.duration });
  }
  return { parts, format, offsets, totalDuration: cursor };
}

export class Player extends EventTarget {
  constructor({ audio, preloader } = {}) {
    super();
    this.failedImages = new Set();
    // Authoritative single audio element for playback to ensure stable mobile AudioFocus,
    // lock-screen MediaSession ownership, and continuous background play.
    // Secondary element audioB is used strictly as a silent cache preloader.
    const hasDoc = typeof document !== 'undefined';
    this.audio = audio || (hasDoc && document.getElementById('audio')) || (typeof Audio !== 'undefined' ? new Audio() : null);
    this.preloader = preloader || (hasDoc && document.getElementById('audioB')) || (typeof Audio !== 'undefined' ? new Audio() : null);
    this.isPrimed = false;
    this.wakeLock = null;
    this.isTransitioningClip = false;
    this._lastNativeSyncKey = null;
    this._blobCache = new Map();
    this._blobInflight = new Map();
    this._maxBlobCache = 3;
    this._stitched = null;
    this._stitchReady = null;
    this._stitchInflight = null;
    this._stitchAbort = null;
    this._stitchKey = null;
    this._rawClipBytes = new Map();
    this._rawInflight = new Map();
    this._maxStitchBytes = 32 * 1024 * 1024;
    this._resumeOnVisible = false;

    if (this.audio) {
      this.audio.preload = 'auto';
      this.audio.volume = 1.0;
      this.audio.muted = false;
    }
    if (this.preloader) {
      this.preloader.preload = 'auto';
      this.preloader.volume = 0.0;
      this.preloader.muted = true;
    }

    this.clips = null;
    this.index = 0;
    this.hero = hasDoc ? document.getElementById('hero') : null;
    this.heroInView = true;
    this.el = hasDoc ? {
      play: document.getElementById('playBtn'),
      prev: document.getElementById('prevChapter'),
      next: document.getElementById('nextChapter'),
      seg: document.getElementById('segProgress'),
      thumb: document.getElementById('segThumb'),
      cur: document.getElementById('curTime'),
      dur: document.getElementById('durTime'),
      state: document.getElementById('heroState'),
      title: document.getElementById('heroTitle'),
      cover: document.getElementById('heroCover'),
      mini: document.getElementById('miniPlayer'),
      miniTitle: document.getElementById('miniTitle'),
      miniSub: document.getElementById('miniSub'),
      miniBar: document.getElementById('miniBar'),
      miniCover: document.getElementById('miniCover'),
      miniEq: document.getElementById('miniEq'),
    } : {};
    this.briefing = null;
    this.chapters = [];
    this.segments = [];
    this.current = null;
    this.speed = store.get('rate', 1);
    this.bind();
  }

  get activeAudio() {
    return this.audio;
  }

  get audioA() {
    return this.audio;
  }

  get audioB() {
    return this.preloader;
  }

  get standbyAudio() {
    return this.preloader;
  }

  bind() {
    if (typeof document === 'undefined') return;
    const { el } = this;
    if (!el) return;
    el.play?.addEventListener('click', () => this.toggle());
    document.getElementById('miniPlay')?.addEventListener('click', () => this.toggle());
    el.prev?.addEventListener('click', () => this.prevChapter());
    el.next?.addEventListener('click', () => this.nextChapter());
    document.getElementById('miniNext')?.addEventListener('click', () => this.nextChapter());
    document.getElementById('miniPrev')?.addEventListener('click', () => this.prevChapter());
    document.getElementById('back15')?.addEventListener('click', () => this.skip(-15));
    document.getElementById('fwd30')?.addEventListener('click', () => this.skip(30));
    document.getElementById('miniBack')?.addEventListener('click', () => this.skip(-15));

    // Interactive scrubber on floating mini player
    const miniBar = document.getElementById('miniBarWrap') || document.querySelector('.mini-bar');
    if (miniBar) {
      miniBar.addEventListener('click', (e) => {
        e.stopPropagation();
        const r = miniBar.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
        this.seekTo(frac * (this.total || 0));
      });
    }

    // Big Picture tap to play/pause in story reader
    document.getElementById('readerImagePlayBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggle();
    });
    document.getElementById('readerImageWrap')?.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      this.toggle();
    });

    const readerHeroImg = document.getElementById('readerHeroImage');
    if (readerHeroImg) {
      readerHeroImg.addEventListener('error', () => {
        const failed = readerHeroImg.dataset.src;
        if (failed && !failed.startsWith('/icons/covers/')) {
          this.failedImages.add(failed);
        }
        const currentSec = this.currentStory()?.section || this.currentSection || 'top';
        const fallback = getDefaultCover(currentSec);
        readerHeroImg.dataset.src = fallback;
        readerHeroImg.src = fallback;
        if (this.briefing) this.updateMediaSession();
      });
    }

    // Clean Player Controls from Mock
    document.getElementById('cleanPlayBtn')?.addEventListener('click', () => this.toggle());
    document.getElementById('cleanPrevBtn')?.addEventListener('click', () => this.prevChapter());
    document.getElementById('cleanNextBtn')?.addEventListener('click', () => this.nextChapter());
    document.getElementById('playerCoverWrap')?.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      this.toggle();
    });

    const cleanCoverImg = document.getElementById('playerCoverImg');
    if (cleanCoverImg) {
      cleanCoverImg.addEventListener('error', () => {
        const failed = cleanCoverImg.dataset.src || cleanCoverImg.src;
        const fallbackCard = document.getElementById('playerCoverFallback');
        if (failed && !failed.startsWith('/icons/covers/')) {
          this.failedImages.add(failed);
          const currentSec = this.currentStory()?.section || this.currentSection || 'top';
          const fallback = getDefaultCover(currentSec);
          cleanCoverImg.dataset.src = fallback;
          cleanCoverImg.src = fallback;
          cleanCoverImg.classList.remove('hidden');
          fallbackCard?.classList.add('hidden');
          const ambientBackdrop = document.getElementById('ambientStoryBackdrop');
          if (ambientBackdrop && ambientBackdrop.dataset.bg !== fallback) {
            ambientBackdrop.dataset.bg = fallback;
            ambientBackdrop.style.backgroundImage = `url("${fallback}")`;
            ambientBackdrop.classList.add('has-image');
          }
          const heroStage = document.getElementById('editorialHeroStage');
          if (heroStage && heroStage.dataset.bg !== fallback) {
            heroStage.dataset.bg = fallback;
            heroStage.style.backgroundImage = `url("${fallback}")`;
          }
          if (this.briefing) this.updateMediaSession();
        } else {
          // If the SVG fallback itself failed to load, gracefully hide the broken img and reveal gradient orb
          cleanCoverImg.classList.add('hidden');
          fallbackCard?.classList.remove('hidden');
        }
      });
      cleanCoverImg.addEventListener('load', () => {
        cleanCoverImg.classList.remove('hidden');
        document.getElementById('playerCoverFallback')?.classList.add('hidden');
      });
    }

    const rearCoverImg = document.getElementById('rearCoverImg');
    if (rearCoverImg) {
      rearCoverImg.addEventListener('error', () => {
        const failed = rearCoverImg.dataset.src || rearCoverImg.src;
        if (failed && !failed.startsWith('/icons/covers/')) {
          this.failedImages.add(failed);
          const b = this.briefing;
          const story = this.currentStory();
          const currentStoryIdx = story ? b.stories.indexOf(story) : 0;
          const nextStory = b.stories?.[currentStoryIdx + 1];
          const nextSec = nextStory?.section || 'top';
          const fallback = getDefaultCover(nextSec);
          rearCoverImg.dataset.src = fallback;
          rearCoverImg.src = fallback;
        }
      });
    }

    // 40-bar acoustic waveform scrubber
    this.setupCleanWaveform();

    // 3D Stacked cards gesture swipe navigation
    this.setupCardSwipe();

    // Speed pills
    this.renderSpeedPills();

    // Tap or drag the segmented bar to seek.
    if (el?.seg) {
      const seekToEvent = (e) => {
        const r = el.seg.getBoundingClientRect();
        const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
        this.seekTo(f * (this.total || 0));
        el.seg.setAttribute('aria-valuenow', String(Math.round(f * 100)));
      };
      let dragging = false;
      el.seg.addEventListener('pointerdown', (e) => { dragging = true; el.seg.setPointerCapture(e.pointerId); seekToEvent(e); });
      el.seg.addEventListener('pointermove', (e) => { if (dragging) seekToEvent(e); });
      el.seg.addEventListener('pointerup', () => { dragging = false; });
      el.seg.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight') this.skip(10);
        else if (e.key === 'ArrowLeft') this.skip(-10);
        else return;
        e.preventDefault();
      });
    }

    // Setup authoritative playback audio element
    this.setupAudioElement(this.audio);

    // Keep screen awake while playing in foreground and recover cleanly when returning
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          if (this.isPlaying) {
            this.requestWakeLock();
          } else if ((this.wantsPlay || this._resumeOnVisible) && !this.isTransitioningClip && this.audio && !this.audio.error) {
            this._resumeOnVisible = false;
            this.audio.play().catch(() => {
              this.wantsPlay = false;
              this.setPlaying(false);
            });
          }
          if (this.briefing) {
            this.tick();
            this.updateMediaSession();
          }
        }
      });
    }

    // A cover that fails to load hides itself instead of showing a broken icon.
    el.cover?.addEventListener('error', () => el.cover.classList.add('hidden'));
    el.miniCover?.addEventListener('error', () => { el.miniCover.classList.add('hidden'); el.miniEq.classList.remove('hidden'); });

    // Show the floating mini player once the hero scrolls away.
    if (this.hero && typeof IntersectionObserver !== 'undefined') {
      new IntersectionObserver(([entry]) => {
        this.heroInView = entry.isIntersecting;
        this.showMini();
      }, { threshold: 0.05 }).observe(this.hero);
    }

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      const ms = navigator.mediaSession;
      ms.setActionHandler('play', () => { if (!this.isPlaying) this.toggle(); });
      ms.setActionHandler('pause', () => { if (this.isPlaying) this.toggle(); });
      ms.setActionHandler('previoustrack', () => this.prevChapter());
      ms.setActionHandler('nexttrack', () => this.nextChapter());
      try { ms.setActionHandler('seekto', (d) => { this.seekTo(d.seekTime); }); } catch { /* unsupported */ }
      try { ms.setActionHandler('seekbackward', (d) => { this.skip(-(d.seekOffset || 15)); }); } catch { /* unsupported */ }
      try { ms.setActionHandler('seekforward', (d) => { this.skip(d.seekOffset || 30); }); } catch { /* unsupported */ }
    }
  }

  setupAudioElement(audioEl) {
    if (!audioEl) return;
    audioEl.addEventListener('timeupdate', () => {
      this.tick();
    });
    audioEl.addEventListener('loadedmetadata', () => {
      audioEl.playbackRate = this.speed;
      this.tick();
    });
    audioEl.addEventListener('play', () => {
      if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
      this.isTransitioningClip = false;
      this._resumeOnVisible = false;
      audioEl.muted = false;
      if (audioEl.volume < 0.05) audioEl.volume = 1.0;
      this.setPlaying(true);
      this.preloadNext();
      this.startEpisodeStitch();
    });
    audioEl.addEventListener('playing', () => {
      if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
      this.isTransitioningClip = false;
      audioEl.muted = false;
      if (audioEl.volume < 0.05) audioEl.volume = 1.0;
      this.setPlaying(true);
    });
    audioEl.addEventListener('pause', () => {
      if (this.isTransitioningClip) return;
      // A pause caused by a load error is not the listener changing their mind; retries keep their intent.
      if (!audioEl.error) {
        this.wantsPlay = false;
        this.setBuffering(false);
      }
      this.setPlaying(false);
    });
    audioEl.addEventListener('ended', () => {
      this.onEnded();
    });
    audioEl.addEventListener('error', (e) => {
      console.warn('[player] audio error:', e);
      if (this._stitched) {
        this._fallbackFromStitched(this.position, this.wantsPlay !== false);
        return;
      }
      const clip = this.clips?.[this.index];
      if ((clip?.gap || clip?.banter || clip?.note || clip?.sting) && this.clips && this.index + 1 < this.clips.length) {
        console.log('[player] transition audio error, advancing to next clip');
        this.isTransitioningClip = true;
        this.loadClip(this.index + 1, { seek: 0, autoplay: true, forceReload: true });
        return;
      }
      this.retryClip();
    });
    this.watchBuffering(audioEl);
  }

  /**
   * Weak-network handling for the playing clip: mark the visible play buttons as buffering while the
   * clip waits for data. A wait of several seconds marks the link slow, which shows the banner.
   */
  watchBuffering(audioEl) {
    audioEl.addEventListener('play', () => { this.wantsPlay = true; });
    audioEl.addEventListener('waiting', () => this.setBuffering(true));
    audioEl.addEventListener('stalled', () => { if (this.isPlaying && audioEl.readyState < 3) this.setBuffering(true); });
    audioEl.addEventListener('playing', () => {
      // Audio is flowing again: clear buffering and retries. Earlier slow signals expire on their own,
      // since a weak link often plays a few seconds between stalls.
      this.setBuffering(false);
      this.retry = null;
    });
    audioEl.addEventListener('canplay', () => { if (!audioEl.paused) this.setBuffering(false); });
    // 'stalled' can fire while enough is buffered to keep playing, with no 'playing' to follow.
    // Time moving forward clears it.
    let lastTime = 0;
    audioEl.addEventListener('timeupdate', () => {
      const t = audioEl.currentTime;
      if (this.buffering && !audioEl.paused && t > lastTime && audioEl.readyState >= 3) this.setBuffering(false);
      lastTime = t;
    });
    // While a slow link fills the current clip, let the next one wait. Re-check as data arrives.
    audioEl.addEventListener('progress', () => { if (isSlow()) this.preloadNext(); });
  }

  setBuffering(on) {
    if (Boolean(this.buffering) === on) return;
    this.buffering = on;
    if (typeof document !== 'undefined') {
      document.body?.classList.toggle('audio-buffering', on);
      for (const id of ['cleanPlayBtn', 'miniPlay']) {
        const btn = document.getElementById(id);
        if (!btn) continue;
        if (on) btn.setAttribute('aria-busy', 'true');
        else btn.removeAttribute('aria-busy');
      }
    }
    clearTimeout(this._bufferNoticeTimer);
    if (!on) return;
    this._bufferNoticeTimer = setTimeout(() => {
      if (this.buffering && !isOffline()) noteStall();
    }, 6000);
  }

  /**
   * A story clip failed to load: retry with growing delays, resuming where it stopped. Retry state is
   * kept per clip and cleared as soon as audio plays, so earlier failures never count against a new one.
   */
  retryClip() {
    const el = this.audio;
    const idx = this.index;
    if (!el || !this.clips?.[idx]) return;
    const MAX_RETRIES = 3;
    if (!this.retry || this.retry.idx !== idx) {
      // Remember the position once: after a failed reload currentTime reads 0.
      this.retry = { idx, count: 0, at: el.currentTime || 0 };
    }
    const wantsPlay = this.wantsPlay !== false;
    const attempt = () => {
      if (this.index !== idx) return; // the listener moved on
      this.loadClip(idx, { seek: this.retry?.at || 0, autoplay: wantsPlay, forceReload: true });
    };
    clearTimeout(this._retryTimer);

    if (isOffline() && typeof window !== 'undefined') {
      // Waiting for the network does not use up an attempt, and only one wait is ever pending.
      this.setBuffering(true);
      if (!this._onlineWait) {
        this._onlineWait = () => { this._onlineWait = null; attempt(); };
        window.addEventListener('online', this._onlineWait, { once: true });
      }
      return;
    }

    this.retry.count += 1;
    if (this.retry.count > MAX_RETRIES) {
      this.retry = null;
      this.wantsPlay = false;
      this.setBuffering(false);
      this.setPlaying(false);
      say("This clip didn't load on the current connection. Tap play to try again.", { error: true, ms: 6000 });
      return;
    }
    // Always evict any stale prefetched Blob so retry hits the network fresh.
    const failedClip = this.clips[idx];
    if (failedClip?.url) this._evictBlob(failedClip.url);
    noteSlow();
    this.setBuffering(true);
    this._retryTimer = setTimeout(attempt, 1500 * 2 ** (this.retry.count - 1));
  }

  primeAudioChannels() {
    if (this.isPrimed) return;
    this.isPrimed = true;
    if (this.audio) {
      this.audio.volume = 1.0;
      this.audio.muted = false;
    }
    if (this.preloader) {
      this.preloader.volume = 0.0;
      this.preloader.muted = true;
    }
  }

  async requestWakeLock() {
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator && !this.wakeLock) {
      try {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => {
          this.wakeLock = null;
        });
      } catch { /* unsupported or battery saver */ }
    }
  }

  async releaseWakeLock() {
    if (this.wakeLock) {
      try {
        await this.wakeLock.release();
      } catch {}
      this.wakeLock = null;
    }
  }

  get isPlaying() {
    return Boolean(this.audio && !this.audio.paused && !this.audio.ended);
  }

  get isActivePlayback() {
    return Boolean(this.isPlaying || this.isTransitioningClip || this.wantsPlay);
  }

  /**
   * The floating player is docked above the toolbar whenever a briefing is loaded.
   */
  showMini() {
    const show = !!this.briefing;
    this.el.mini?.classList.toggle('show', show);
    this.el.mini?.setAttribute('aria-hidden', show ? 'false' : 'true');
  }

  /** Seconds into the whole briefing (not the current clip). */
  get position() {
    if (this._stitched) {
      return this._stitched.baseTime + ((this.audio && this.audio.currentTime) || 0);
    }
    if (!this.clips) return (this.audio && this.audio.currentTime) || 0;
    return (this.clips[this.index]?.start || 0) + ((this.audio && this.audio.currentTime) || 0);
  }

  /** Total briefing length. */
  get total() {
    if (this._stitched?.isFull) {
      return this._stitched.totalDuration || (this.audio && this.audio.duration) || this.briefing?.duration || 0;
    }
    if (!this.clips) return (this.audio && this.audio.duration) || this.briefing?.duration || 0;
    return this.clips.length ? this.clips[this.clips.length - 1].end : 0;
  }

  clipIndexAt(t) {
    let found = 0;
    for (let i = 0; i < this.clips.length; i += 1) { if (t >= this.clips[i].start - 0.02) found = i; }
    return found;
  }

  _getCachedBlob(remoteUrl) {
    if (!remoteUrl || !this._blobCache?.has(remoteUrl)) return null;
    const blobUrl = this._blobCache.get(remoteUrl);
    // Refresh LRU recency so actively used clips stay pinned ahead of stale entries.
    this._blobCache.delete(remoteUrl);
    this._blobCache.set(remoteUrl, blobUrl);
    return blobUrl;
  }

  _evictBlob(remoteUrl) {
    if (!remoteUrl || !this._blobCache?.has(remoteUrl)) return;
    const blobUrl = this._blobCache.get(remoteUrl);
    this._blobCache.delete(remoteUrl);
    try {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(blobUrl);
      }
    } catch {}
  }

  _clearBlobCache() {
    if (!this._blobCache) return;
    for (const remoteUrl of [...this._blobCache.keys()]) {
      this._evictBlob(remoteUrl);
    }
    if (this._blobInflight) {
      for (const ctrl of this._blobInflight.values()) {
        try { ctrl?.abort?.(); } catch {}
      }
      this._blobInflight.clear();
    }
  }

  prefetchClip(idx) {
    const clip = this.clips?.[idx];
    if (!clip?.url || clip.gap) return null;
    if (!/^https?:\/\//i.test(clip.url)) return null;
    if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
    if (isOffline()) return null;
    if (isSlow() && !this.currentClipBuffered()) return null;
    if (this._blobCache.has(clip.url) || this._blobInflight.has(clip.url)) return null;

    const url = clip.url;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    if (ctrl) this._blobInflight.set(url, ctrl);
    return fetch(url, ctrl ? { signal: ctrl.signal } : undefined)
      .then((res) => (res && res.ok ? res.blob() : null))
      .then((blob) => {
        if (!blob) return null;
        if (this._blobCache.has(url)) return this._blobCache.get(url);
        const blobUrl = URL.createObjectURL(blob);
        this._blobCache.set(url, blobUrl);
        const maxCache = this._maxBlobCache || 3;
        while (this._blobCache.size > maxCache) {
          const activeSrc = this.audio?.src || '';
          const candidate = [...this._blobCache.entries()].find(([, bUrl]) => bUrl !== activeSrc);
          if (!candidate) break;
          this._evictBlob(candidate[0]);
        }
        return blobUrl;
      })
      .catch(() => null)
      .finally(() => {
        this._blobInflight.delete(url);
      });
  }

  _revokeBlobUrl(url) {
    if (!url) return;
    try {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    } catch {}
  }

  _briefingKey(b = this.briefing) {
    return `${b?.date || ''}|${b?.mode || ''}|${b?.edition || ''}|${b?.lengthPreset || 'full'}|${b?.voice?.id || ''}|${this.clips?.length || 0}`;
  }

  _clearStitch() {
    if (this._stitchAbort) {
      try { this._stitchAbort.abort(); } catch {}
    }
    const stitchedUrl = this._stitched?.blobUrl || null;
    const readyUrl = this._stitchReady?.blobUrl || null;
    this._stitched = null;
    this._stitchReady = null;
    this._stitchInflight = null;
    this._stitchAbort = null;
    this._stitchKey = null;
    this._rawClipBytes?.clear?.();
    this._rawInflight?.clear?.();
    if (stitchedUrl) this._revokeBlobUrl(stitchedUrl);
    if (readyUrl && readyUrl !== stitchedUrl) this._revokeBlobUrl(readyUrl);
  }

  _fetchClipBytes(url, signal) {
    if (!url || typeof fetch !== 'function') return Promise.resolve(null);
    if (this._rawClipBytes.has(url)) return Promise.resolve(this._rawClipBytes.get(url));
    if (this._rawInflight.has(url)) return this._rawInflight.get(url);
    const p = fetch(url, signal ? { signal } : undefined)
      .then((res) => (res && res.ok ? res.arrayBuffer() : null))
      .then((buf) => {
        if (buf && buf.byteLength > 0) this._rawClipBytes.set(url, buf);
        return buf && buf.byteLength > 0 ? buf : null;
      })
      .catch(() => null)
      .finally(() => {
        this._rawInflight.delete(url);
      });
    this._rawInflight.set(url, p);
    return p;
  }

  async _buildStitchedRange(startIdx, endIdx, { concurrency = 6, signal } = {}) {
    if (!this.clips || startIdx < 0 || endIdx >= this.clips.length || endIdx < startIdx) return null;
    if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Blob === 'undefined') {
      return null;
    }
    const expectedKey = this._briefingKey();
    const indices = [];
    for (let i = startIdx; i <= endIdx; i += 1) {
      if (!this.clips[i]?.url) return null;
      indices.push(i);
    }
    const results = new Array(indices.length);
    let cursor = 0;
    let totalBytes = 0;
    let failed = false;
    const workerCount = Math.max(1, Math.min(concurrency, indices.length));
    const worker = async () => {
      while (!failed && cursor < indices.length) {
        if (signal?.aborted || this._briefingKey() !== expectedKey) {
          failed = true;
          return;
        }
        const slot = cursor++;
        const clipIdx = indices[slot];
        const buf = await this._fetchClipBytes(this.clips[clipIdx].url, signal);
        if (!buf || signal?.aborted || this._briefingKey() !== expectedKey) {
          failed = true;
          return;
        }
        totalBytes += buf.byteLength;
        if (totalBytes > (this._maxStitchBytes || 32 * 1024 * 1024)) {
          failed = true;
          return;
        }
        results[slot] = { clipIdx, buffer: buf };
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (failed || signal?.aborted || this._briefingKey() !== expectedKey) return null;
    const stitched = stitchMp3Buffers(results);
    if (!stitched) return null;
    const blobUrl = URL.createObjectURL(new Blob(stitched.parts, { type: 'audio/mpeg' }));
    return {
      blobUrl,
      startIdx,
      endIdx,
      offsets: stitched.offsets,
      baseTime: this.clips[startIdx]?.start || 0,
      totalDuration: stitched.totalDuration,
      isFull: startIdx === 0 && endIdx === this.clips.length - 1,
      briefingKey: expectedKey,
    };
  }

  _prepareOpenerStitch() {
    if (!this.clips || this.clips.length < 2) return null;
    if (!this.clips[0]?.sting || !this.clips[1]?.url) return null;
    if (isOffline() || isSlow()) return null;
    if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
    if (this._stitched?.isFull || this._stitchReady?.isFull) return null;
    const expectedKey = this._briefingKey();
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    return this._buildStitchedRange(0, 1, { concurrency: 2, signal: ctrl?.signal })
      .then((stream) => {
        if (!stream) return null;
        if (this._briefingKey() !== expectedKey || this._stitched?.isFull || this._stitchReady?.isFull) {
          this._revokeBlobUrl(stream.blobUrl);
          return null;
        }
        const prevReady = this._stitchReady;
        this._stitchReady = stream;
        if (prevReady && prevReady.blobUrl !== stream.blobUrl && prevReady.blobUrl !== this._stitched?.blobUrl) {
          this._revokeBlobUrl(prevReady.blobUrl);
        }
        return stream;
      })
      .catch(() => null);
  }

  startEpisodeStitch() {
    if (!this.clips || this.clips.length <= 1) return null;
    if (isOffline() || isSlow()) return null;
    if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
    if (this._stitched?.isFull || this._stitchReady?.isFull) return null;
    const expectedKey = this._briefingKey();
    if (this._stitchInflight && this._stitchKey === expectedKey) return this._stitchInflight;

    if (this._stitchAbort) {
      try { this._stitchAbort.abort(); } catch {}
    }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    this._stitchAbort = ctrl;
    this._stitchKey = expectedKey;
    const promise = this._buildStitchedRange(0, this.clips.length - 1, { concurrency: 6, signal: ctrl?.signal })
      .then((stream) => {
        if (!stream) return null;
        if (this._briefingKey() !== expectedKey) {
          this._revokeBlobUrl(stream.blobUrl);
          return null;
        }
        const prevReady = this._stitchReady;
        this._stitchReady = stream;
        this._rawClipBytes?.clear?.();
        if (prevReady && prevReady.blobUrl !== stream.blobUrl && prevReady.blobUrl !== this._stitched?.blobUrl) {
          this._revokeBlobUrl(prevReady.blobUrl);
        }
        return stream;
      })
      .catch(() => null)
      .finally(() => {
        if (this._stitchInflight === promise) {
          this._stitchInflight = null;
          this._stitchAbort = null;
        }
      });
    this._stitchInflight = promise;
    return promise;
  }

  _reconcileFullTimeline(offsets, totalDuration) {
    if (!Array.isArray(offsets) || !this.clips) return;
    const r3 = (n) => Math.round(n * 1000) / 1000;
    const r2 = (n) => Math.round(n * 100) / 100;
    for (const off of offsets) {
      const clip = this.clips[off.clipIdx];
      if (!clip) continue;
      clip.start = r3(off.start);
      clip.end = r3(off.end);
      clip.duration = r3(off.duration);
    }
    const byId = new Map(this.clips.map((c) => [c.id, c]));
    for (const list of [this.chapters, this.briefing?.chapters, this.briefing?.stories]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const match = item && byId.get(item.id);
        if (match) {
          item.start = match.start;
          item.end = match.end;
        }
      }
    }
    if (this.briefing) this.briefing.duration = r2(totalDuration);
    if (this.el?.seg) this.buildSegments();
  }

  _activateStitchedStream(stream, { clipIdx = 0, localSeek = 0, autoplay = true } = {}) {
    const el = this.audio;
    if (!stream || !el) return false;
    const prevStitchedUrl = this._stitched?.blobUrl || null;
    if (this._stitchReady === stream) this._stitchReady = null;
    this._stitched = stream;

    if (stream.isFull) {
      this._reconcileFullTimeline(stream.offsets, stream.totalDuration);
      this._clearBlobCache();
    }

    const entry = stream.offsets.find((o) => o.clipIdx === clipIdx) || stream.offsets[0];
    const target = Math.max(0, Math.min(stream.totalDuration, (entry?.start || 0) + Math.max(0, localSeek)));
    this.index = clipIdx;

    if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
    if (autoplay) {
      this.isTransitioningClip = true;
      this._transitionSafetyTimer = setTimeout(() => {
        this.isTransitioningClip = false;
      }, 5000);
    } else {
      this.isTransitioningClip = false;
    }

    el.dataset.clip = stream.isFull ? 'stitched-full' : 'stitched-opener';
    el.src = stream.blobUrl;
    if (prevStitchedUrl && prevStitchedUrl !== stream.blobUrl) {
      this._revokeBlobUrl(prevStitchedUrl);
    }
    if (target > 0) {
      const applySeek = () => { try { el.currentTime = target; } catch { /* not seekable yet */ } };
      if (el.readyState >= 1) applySeek();
      else el.addEventListener('loadedmetadata', applySeek, { once: true });
    }
    el.playbackRate = this.speed;
    el.volume = 1.0;
    el.muted = false;
    if (autoplay) {
      this.primeAudioChannels();
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }
      const p = el.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
          this.isTransitioningClip = false;
        }).catch((err) => {
          if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
          this.isTransitioningClip = false;
          console.warn('[player] stitched play failed:', err);
          if (err?.name === 'NotAllowedError') {
            this._resumeOnVisible = true;
            this.setPlaying(false);
          } else {
            this._fallbackFromStitched(stream.baseTime + target, true);
          }
        });
      } else {
        if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
        this.isTransitioningClip = false;
      }
    }
    return true;
  }

  _fallbackFromStitched(timelinePos, autoplay = true) {
    const oldBlobUrl = this._stitched?.blobUrl || null;
    const readySame = this._stitchReady?.blobUrl === oldBlobUrl;
    this._stitched = null;
    if (readySame) this._stitchReady = null;
    const idx = this.clips?.length ? this.clipIndexAt(timelinePos) : 0;
    const seek = this.clips?.[idx] ? Math.max(0, timelinePos - (this.clips[idx].start || 0)) : 0;
    this.loadClip(idx, { seek, autoplay, forceReload: true });
    if (oldBlobUrl) this._revokeBlobUrl(oldBlobUrl);
  }

  /** Make clip `i` active, optionally seeking within it, and pre-buffer the next one. */
  loadClip(i, { seek = 0, autoplay = null, forceReload = false } = {}) {
    const play = autoplay === null ? this.isPlaying : autoplay;
    const clip = this.clips?.[i];
    if (!clip) return;
    this.index = i;
    const el = this.audio;
    if (!el) return;

    if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
    if (play) {
      this.isTransitioningClip = true;
      this._transitionSafetyTimer = setTimeout(() => {
        this.isTransitioningClip = false;
      }, 5000);
    } else {
      this.isTransitioningClip = false;
    }

    if (this.preloader && this.preloader.dataset.clip === String(i)) {
      try {
        this.preloader.pause();
        this.preloader.removeAttribute('src');
        delete this.preloader.dataset.clip;
      } catch {}
    }

    const cachedBlobUrl = (!forceReload && this._getCachedBlob(clip.url)) || null;
    const targetSrc = cachedBlobUrl || clip.url;
    const needsLoad = forceReload || el.dataset.clip !== String(i) || !el.src || el.error;
    if (needsLoad) {
      el.dataset.clip = String(i);
      el.src = targetSrc;
      if (forceReload) {
        try { el.load(); } catch {}
      }
    }
    if (seek > 0) {
      const applySeek = () => { try { el.currentTime = seek; } catch { /* not seekable yet */ } };
      if (el.readyState >= 1) applySeek();
      else el.addEventListener('loadedmetadata', applySeek, { once: true });
    }
    el.playbackRate = this.speed;
    el.volume = 1.0;
    el.muted = false;
    if (play) {
      this.primeAudioChannels();
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }
      const p = el.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
          this.isTransitioningClip = false;
        }).catch((err) => {
          if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
          this.isTransitioningClip = false;
          console.warn('[player] loadClip play failed:', err);
          if (cachedBlobUrl && err?.name !== 'NotAllowedError') {
            this._evictBlob(clip.url);
            this.loadClip(i, { seek, autoplay: true, forceReload: true });
            return;
          }
          if ((clip?.gap || clip?.banter || clip?.note || clip?.sting) && this.clips && this.index + 1 < this.clips.length) {
            console.log('[player] transition audio play failed, advancing to next clip');
            this.isTransitioningClip = true;
            this.loadClip(this.index + 1, { seek: 0, autoplay: true, forceReload: true });
            return;
          }
          if (err?.name === 'NotAllowedError') {
            this._resumeOnVisible = true;
            this.setPlaying(false);
          } else {
            this.retryClip();
          }
        });
      } else {
        if (this._transitionSafetyTimer) clearTimeout(this._transitionSafetyTimer);
        this.isTransitioningClip = false;
      }
    }
    this.preloadNext();
  }

  /** True once the playing clip is downloaded to its end (or its length is not known yet). */
  currentClipBuffered() {
    const el = this.audio;
    if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return false;
    const b = el.buffered;
    return b && b.length > 0 && b.end(b.length - 1) >= el.duration - 0.5;
  }

  /** Pre-buffer the following clip silently into cache without churning a second media player. */
  preloadNext() {
    if (!this.clips || !this.isPlaying || this._stitched?.isFull) return;
    let nextIdx = this.index + 1;
    while (nextIdx < this.clips.length && this.clips[nextIdx]?.gap) {
      nextIdx++;
    }
    const next = this.clips[nextIdx];
    if (!next || !next.url) return;

    // On a weak link the next clip would compete with the one playing. Wait until the current clip
    // has fully buffered; the 'progress' listener calls back in.
    if (isSlow() && !this.currentClipBuffered()) return;

    const preloader = this.preloader;
    if (typeof fetch !== 'function' && preloader && !this._blobCache?.has(next.url) && preloader.dataset.clip !== String(nextIdx)) {
      preloader.dataset.clip = String(nextIdx);
      preloader.preload = 'auto';
      preloader.src = next.url;
      try { preloader.load(); } catch {}
    }
    this.prefetchClip(nextIdx);
    if (!isSlow()) {
      let afterIdx = nextIdx + 1;
      while (afterIdx < this.clips.length && this.clips[afterIdx]?.gap) {
        afterIdx++;
      }
      if (afterIdx < this.clips.length) this.prefetchClip(afterIdx);
    }
  }

  /** A clip finished: advance cleanly into the stitched stream or next clip. */
  onEnded() {
    if (this._stitched) {
      if (this._stitched.isFull || !this.clips || this._stitched.endIdx >= this.clips.length - 1) {
        this.isTransitioningClip = false;
        this.wantsPlay = false;
        this.setPlaying(false);
        const posKey = posKeyFor(this.briefing);
        store.set(posKey, 0);
        if (this.el?.state) this.el.state.textContent = 'Finished';
        if (this.el?.title) this.el.title.textContent = "That's today's episode. Have a great day!";
        this.dispatchEvent(new CustomEvent('finished', { detail: { briefing: this.briefing } }));
        return;
      }
      let nextIdx = this._stitched.endIdx + 1;
      if (this._stitchReady && this._stitchReady.startIdx <= nextIdx && nextIdx <= this._stitchReady.endIdx) {
        this._activateStitchedStream(this._stitchReady, { clipIdx: nextIdx, localSeek: 0, autoplay: true });
        this.tick();
        this.syncPositionState();
        return;
      }
      const oldBlobUrl = this._stitched.blobUrl;
      this._stitched = null;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        while (nextIdx < this.clips.length && (this.clips[nextIdx]?.sting || this.clips[nextIdx]?.gap)) {
          nextIdx += 1;
        }
      }
      if (nextIdx < this.clips.length) {
        this.isTransitioningClip = true;
        const nextUrl = this.clips[nextIdx]?.url;
        const hasBlob = Boolean(nextUrl && this._blobCache?.has(nextUrl));
        this.loadClip(nextIdx, { seek: 0, autoplay: true, forceReload: !hasBlob });
        if (oldBlobUrl) this._revokeBlobUrl(oldBlobUrl);
        this.tick();
        this.syncPositionState();
        return;
      }
      if (oldBlobUrl) this._revokeBlobUrl(oldBlobUrl);
    }
    if (this.clips && this.index + 1 < this.clips.length) {
      let nextIdx = this.index + 1;
      if (this._stitchReady && this._stitchReady.startIdx <= nextIdx && nextIdx <= this._stitchReady.endIdx) {
        this._activateStitchedStream(this._stitchReady, { clipIdx: nextIdx, localSeek: 0, autoplay: true });
        this.tick();
        this.syncPositionState();
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        while (nextIdx < this.clips.length && (this.clips[nextIdx]?.sting || this.clips[nextIdx]?.gap)) {
          nextIdx += 1;
        }
      }
      if (nextIdx < this.clips.length) {
        this.isTransitioningClip = true;
        const nextUrl = this.clips[nextIdx]?.url;
        const hasBlob = Boolean(nextUrl && this._blobCache?.has(nextUrl));
        this.loadClip(nextIdx, { seek: 0, autoplay: true, forceReload: !hasBlob });
        this.tick();
        this.syncPositionState();
        return;
      }
    }
    this.isTransitioningClip = false;
    this.wantsPlay = false;
    this.setPlaying(false);
    const posKey = posKeyFor(this.briefing);
    store.set(posKey, 0);
    if (this.el?.state) this.el.state.textContent = 'Finished';
    if (this.el?.title) this.el.title.textContent = "That's today's episode. Have a great day!";
    this.dispatchEvent(new CustomEvent('finished', { detail: { briefing: this.briefing } }));
  }

  load(briefing) {
    if (!briefing) return;
    const prevVoice = this.briefing?.voice?.id || '';
    const nextVoice = briefing.voice?.id || '';
    const sameVoice = !prevVoice || !nextVoice || prevVoice === nextVoice;
    const sameLength = (this.briefing?.lengthPreset || 'full') === (briefing.lengthPreset || 'full');
    const isSameBriefing = Boolean(
      this.briefing &&
      this.briefing.date === briefing.date &&
      this.briefing.mode === briefing.mode &&
      this.briefing.edition === briefing.edition &&
      sameVoice &&
      sameLength
    );
    const curPos = this.position;

    this.briefing = briefing;
    this.chapters = (briefing.chapters || []).filter((c) => c.kind !== 'section');
    this.clips = briefing.clips && briefing.clips.length ? briefing.clips : null;

    if (isSameBriefing && this.clips && this.clips.length) {
      if (this._stitched) {
        if (this._stitched.isFull) {
          this._reconcileFullTimeline(this._stitched.offsets, this._stitched.totalDuration);
        } else {
          this.buildSegments();
        }
        this.tick();
        this.updateMediaSession();
        return;
      }
      // Re-align with current timeline position without tearing down playback or restarting at clip 0
      this.index = this.clipIndexAt(curPos);
      const activeClip = this.clips[this.index];
      if (!this.isPlaying && this.audio && activeClip?.url && this.audio.src !== activeClip.url) {
        const seek = Math.max(0, curPos - (activeClip.start || 0));
        this.loadClip(this.index, { seek, autoplay: false, forceReload: true });
      }
      this.buildSegments();
      this.tick();
      this.updateMediaSession();
      return;
    }

    this.current = null;
    this.index = 0;
    this._lastNativeSyncKey = null;
    this._clearStitch();
    this._clearBlobCache();
    if (typeof document !== 'undefined') {
      const transText = document.getElementById('transcriptText');
      if (transText) {
        if (transText.dataset) delete transText.dataset.storyId;
        transText._renderKey = null;
      }
    }

    if (this.audio) {
      this.audio.pause();
      delete this.audio.dataset.clip;
      this.audio.removeAttribute('src');
    }
    if (this.preloader) {
      this.preloader.pause();
      delete this.preloader.dataset.clip;
      this.preloader.removeAttribute('src');
    }

    this.isTransitioningClip = false;
    // In Rapid Fire mode, default to 1.1x speed; in Full mode, restore listener's standard speed.
    if (briefing.mode === 'rapid') {
      this.speed = 1.1;
    } else {
      this.speed = store.get('rate', 1.0);
    }
    if (this.audio) this.audio.playbackRate = this.speed;
    this.renderSpeedPills();
    this.syncSpeedPills();

    if (this.clips) {
      this.loadClip(0);
      this._prepareOpenerStitch();
    } else if (this.audio) {
      this.audio.src = briefing.audio_url;
    }
    this.buildSegments();
    const posKey = posKeyFor(briefing);
    const saved = store.get(posKey, 0);
    if (saved > 5 && (!briefing.duration || saved < briefing.duration - 5)) this.seekTo(saved);
    this.tick();
    this.updateMediaSession();
  }

  buildSegments() {
    const b = this.briefing;
    const total = Math.max(1, b.duration || 1);
    const ends = this.chapters.map((c, i) => (i + 1 < this.chapters.length ? this.chapters[i + 1].start : b.duration));
    this.segments = this.chapters.map((c, i) => ({ chapter: c, start: c.start, end: ends[i] }));
    const seg = this.el.seg;
    seg.querySelectorAll('.seg').forEach((n) => n.remove());
    for (const s of this.segments) {
      const d = h('div', { class: 'seg', style: `flex-grow:${Math.max(1, s.end - s.start)}` }, h('i'));
      seg.insertBefore(d, this.el.thumb);
    }
  }

  isClosingChapter(ch) {
    if (!ch || ch.kind === 'story') return false;
    if (isSpecialSegmentId(ch.id) || (typeof ch.id === 'string' && (ch.id.startsWith('pod_close') || ch.id === 'outro'))) {
      return true;
    }
    const stories = this.briefing?.stories;
    if (stories?.length && typeof ch.start === 'number') {
      const lastEnd = stories[stories.length - 1].end || 0;
      if (lastEnd > 0 && ch.start >= lastEnd - 0.1) return true;
    }
    return false;
  }

  shareTargetFor(ch, story) {
    if (ch && isSpecialSegmentId(ch.id)) {
      const isRewind = ch.id.startsWith('pod_weekend_rewind');
      const cleanText = String(ch.text || '')
        .replace(/\[[A-Za-z][A-Za-z0-9 &._-]{1,24}\]\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      return {
        id: ch.id,
        clip_key: ch.id,
        isSpecial: true,
        headline: ch.title || banterTitle(ch.id, null, { edition: this.briefing?.edition || 'ca' }),
        summary: cleanText.length > 220 ? `${cleanText.slice(0, 217).replace(/\s+\S*$/, '')}...` : cleanText,
        script: ch.text || '',
        source: isRewind ? 'Weekend Rewind · Vatzy & Mina' : 'Bonus Segment · Vatzy & Mina',
        section: isRewind ? 'rewind' : 'bonus',
        date: this.briefing?.date || null,
        edition: this.briefing?.edition || 'ca',
        start: ch.start,
        end: ch.end,
        duration: Math.max(1, Math.round((ch.end || 0) - (ch.start || 0))),
        audio_path: ch.audio_path || null,
      };
    }
    return story || this.briefing?.stories?.[0] || null;
  }

  storyFor(chapter) {
    if (!chapter || !this.briefing?.stories?.length) return null;
    const stories = this.briefing.stories;
    const direct = stories.find((s) => s.id === chapter.id);
    if (direct) return direct;

    // Special closing segments (Weekend Rewind / Bonus Segment) stand on their own
    // and must never map back to top Story #1.
    if (isSpecialSegmentId(chapter.id)) return null;

    // If chapter has an explicit section (e.g. section bridge banter 'pod_bridge_entertainment'),
    // associate it with the first story of that section
    if (chapter.section) {
      const baseSec = chapter.section.replace(/_(us|in|ca)$/, '');
      const secStory = stories.find((s) => s.section === chapter.section || s.section === baseSec || (s.section || '').replace(/_(us|in|ca)$/, '') === baseSec);
      if (secStory) return secStory;
    }

    // Resolve by timeline timestamp: find the story covering or immediately following this chapter
    const t = typeof chapter.start === 'number' ? chapter.start : this.position;
    const active = stories.find((s) => t >= s.start - 0.05 && t < s.end);
    if (active) return active;

    const next = stories.find((s) => s.start >= t - 0.1);
    if (next) return next;

    const prev = [...stories].reverse().find((s) => s.start <= t + 0.1);
    if (prev) return prev;

    return stories[0] || null;
  }

  currentStory(t = this.position) {
    const ch = this.currentChapter(t);
    if (ch) return this.storyFor(ch);
    const stories = this.briefing?.stories;
    if (!stories?.length) return null;
    const active = stories.find((s) => t >= s.start - 0.05 && t < s.end);
    if (active) return active;
    const next = stories.find((s) => s.start >= t - 0.1);
    if (next) return next;
    return stories[stories.length - 1] || null;
  }

  sectionTitle(chapter) {
    const story = this.storyFor(chapter);
    const secKey = chapter?.section || story?.section;
    return sectionDisplayName(secKey, this.briefing?.sections);
  }

  currentChapter(t = this.position) {
    let found = null;
    for (const c of this.chapters) { if (t >= c.start - 0.05) found = c; }
    return found;
  }

  toggle() {
    if (!this.briefing) return;
    this.isTransitioningClip = false;

    if (this.isPlaying) {
      this.audio.pause();
    } else {
      this.primeAudioChannels();
      this.wantsPlay = true;
      this._resumeOnVisible = false;
      this.startEpisodeStitch();
      if (typeof window !== 'undefined') {
        window.trackEvent?.('play_briefing', {
          mode: this.briefing.mode || 'podcast',
          title: this.briefing.title,
        });
      }
      if (this._stitched && this.audio.src === this._stitched.blobUrl && !this.audio.error) {
        const p = this.audio.play();
        if (p && typeof p.catch === 'function') {
          p.catch((err) => {
            console.warn('[player] stitched resume failed:', err);
            if (err?.name === 'NotAllowedError') {
              this._resumeOnVisible = true;
              this.setPlaying(false);
            } else {
              this._fallbackFromStitched(this.position, true);
            }
          });
        }
        return;
      }
      if (this.clips && this.clips.length) {
        let targetIdx = this.clipIndexAt(this.position);
        const cur = this.audio;
        const curTime = cur ? cur.currentTime : 0;
        const curDur = cur ? (cur.duration || 0) : 0;

        // If the current clip ended or is within 0.2s of its end, advance to the next clip
        if (curDur > 0 && curTime >= curDur - 0.2 && targetIdx + 1 < this.clips.length) {
          targetIdx += 1;
          this.loadClip(targetIdx, { seek: 0, autoplay: true, forceReload: true });
          return;
        }

        if (this._stitchReady && this._stitchReady.startIdx <= targetIdx && targetIdx <= this._stitchReady.endIdx) {
          const localSeek = Math.max(0, this.position - (this.clips[targetIdx]?.start || 0));
          this._activateStitchedStream(this._stitchReady, { clipIdx: targetIdx, localSeek, autoplay: true });
          return;
        }

        // If the opener stitch isn't ready yet, skip the 1.25s sting so Chromium's
        // first user-gesture clip exceeds the 5s MediaSession threshold immediately.
        if (targetIdx === 0 && this.clips[0]?.sting && this.clips[1]) {
          this.loadClip(1, { seek: 0, autoplay: true, forceReload: true });
          return;
        }

        // If target clip is not current or audio doesn't have it loaded or is in error
        if (targetIdx !== this.index || cur.dataset.clip !== String(targetIdx) || !cur.src || cur.error) {
          const seek = Math.max(0, this.position - (this.clips[targetIdx]?.start || 0));
          this.loadClip(targetIdx, { seek, autoplay: true, forceReload: true });
          return;
        }
      }
      const p = this.audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch((err) => {
          console.warn('[player] direct play rejected, force reloading active clip:', err);
          if (this.clips && this.clips.length) {
            const targetIdx = this.clipIndexAt(this.position);
            const seek = Math.max(0, this.position - (this.clips[targetIdx]?.start || 0));
            this.loadClip(targetIdx, { seek, autoplay: true, forceReload: true });
          }
        });
      }
    }
  }

  skip(sec) {
    if (!this.briefing) return;
    this.seekTo(this.position + sec);
  }

  playChapter(id) {
    const ch = this.chapters.find((c) => c.id === id);
    if (!ch) return;
    this.primeAudioChannels();
    if (typeof window !== 'undefined') {
      window.trackEvent?.('play_story', {
        story_id: id,
        title: ch.title,
        section: ch.section,
      });
    }
    this.seekTo(ch.start);
    this.audio.play().catch(() => {});
  }

  seekTo(seconds) {
    if (!this.briefing) return;
    const limit = this.total || this.briefing.duration || 0;
    const t = Math.max(0, Math.min(seconds, limit));
    if (this._stitched) {
      const sStart = this._stitched.baseTime;
      const sEnd = sStart + this._stitched.totalDuration;
      if (t >= sStart - 0.05 && t <= sEnd - 0.05) {
        const local = Math.max(0, Math.min(this._stitched.totalDuration, t - sStart));
        if (this.audio.readyState >= 1) this.audio.currentTime = local;
        else this.audio.addEventListener('loadedmetadata', () => { this.audio.currentTime = local; }, { once: true });
        if (this.clips) this.index = this.clipIndexAt(t);
        this.tick();
        this.syncPositionState();
        return;
      }
      const targetIdx = this.clips ? this.clipIndexAt(t) : 0;
      const localSeek = this.clips?.[targetIdx] ? Math.max(0, t - (this.clips[targetIdx].start || 0)) : 0;
      if (this._stitchReady && this._stitchReady.startIdx <= targetIdx && targetIdx <= this._stitchReady.endIdx) {
        this._activateStitchedStream(this._stitchReady, { clipIdx: targetIdx, localSeek, autoplay: this.isPlaying });
        this.tick();
        this.syncPositionState();
        return;
      }
      const oldBlobUrl = this._stitched.blobUrl;
      this._stitched = null;
      if (this.clips) this.loadClip(targetIdx, { seek: localSeek });
      if (oldBlobUrl) this._revokeBlobUrl(oldBlobUrl);
      this.tick();
      return;
    }
    if (this.clips) {
      const i = this.clipIndexAt(t);
      if (i !== this.index) {
        this.loadClip(i, { seek: t - this.clips[i].start });
      } else {
        const local = t - this.clips[i].start;
        if (this.audio.readyState >= 1) this.audio.currentTime = local;
        else this.audio.addEventListener('loadedmetadata', () => { this.audio.currentTime = local; }, { once: true });
        this.preloadNext();
      }
    } else if (this.audio.readyState >= 1) {
      this.audio.currentTime = t;
    } else {
      this.audio.addEventListener('loadedmetadata', () => { this.audio.currentTime = t; }, { once: true });
    }
    this.tick();
  }

  nextChapter() {
    const ch = this.currentChapter();
    if (ch && this.isClosingChapter(ch)) {
      const i = this.chapters.indexOf(ch);
      if (i >= 0 && i < this.chapters.length - 1) this.playChapter(this.chapters[i + 1].id);
      return;
    }
    const story = this.currentStory();
    const b = this.briefing;
    if (story && b?.stories?.length) {
      if (ch && ch.kind === 'story' && this.position - ch.start < 8) {
        if (typeof window !== 'undefined') window.onManualSkipStory?.(story);
      }
      const idx = b.stories.indexOf(story);
      if (idx >= 0 && idx < b.stories.length - 1) {
        const nextStory = b.stories[idx + 1];
        this.playChapter(nextStory.id);
        return;
      }
    }
    const i = this.chapters.indexOf(ch);
    if (i >= 0 && i < this.chapters.length - 1) this.playChapter(this.chapters[i + 1].id);
  }

  prevChapter() {
    const ch = this.currentChapter();
    if (ch && this.position - ch.start > 3) {
      this.playChapter(ch.id);
      return;
    }
    if (ch && this.isClosingChapter(ch)) {
      const i = this.chapters.indexOf(ch);
      if (i > 0) this.playChapter(this.chapters[i - 1].id);
      else this.seekTo(0);
      return;
    }
    const story = this.currentStory();
    const b = this.briefing;
    if (story && b?.stories?.length) {
      const idx = b.stories.indexOf(story);
      if (idx > 0) {
        const prevStory = b.stories[idx - 1];
        this.playChapter(prevStory.id);
        return;
      }
    }
    const i = this.chapters.indexOf(ch);
    if (i > 0) {
      this.playChapter(this.chapters[i - 1].id);
    } else {
      this.seekTo(0);
    }
  }

  restart() {
    this.seekTo(0);
    if (!this.isPlaying) {
      this.toggle();
    }
    this.tick();
  }

  setupCleanWaveform() {
    const barsWrap = document.getElementById('cleanWaveBars');
    if (!barsWrap) return;
    const heights = [8, 13, 18, 11, 21, 15, 24, 12, 19, 23, 14, 21, 9, 22, 17, 24, 13, 18, 11, 21, 15, 24, 8, 19, 14, 22, 12, 24, 17, 10, 21, 13, 24, 18, 11, 21, 15, 12, 19, 14, 17, 22, 11, 16, 20, 13, 15, 9];
    barsWrap.replaceChildren(...heights.map((h, i) => {
      const s = document.createElement('span');
      s.className = 'clean-wave-bar';
      s.style.height = `${h}px`;
      s.dataset.idx = String(i);
      return s;
    }));

    const seekFromEvent = (e) => {
      const r = barsWrap.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      this.seekTo(frac * (this.total || 0));
      barsWrap.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
    };

    let dragging = false;
    barsWrap.addEventListener('pointerdown', (e) => {
      dragging = true;
      try { barsWrap.setPointerCapture(e.pointerId); } catch {}
      seekFromEvent(e);
    });
    barsWrap.addEventListener('pointermove', (e) => {
      if (dragging) seekFromEvent(e);
    });
    barsWrap.addEventListener('pointerup', (e) => {
      dragging = false;
      try { barsWrap.releasePointerCapture(e.pointerId); } catch {}
    });
    barsWrap.addEventListener('pointercancel', (e) => {
      dragging = false;
      try { barsWrap.releasePointerCapture(e.pointerId); } catch {}
    });
  }

  setupCardSwipe() {
    if (typeof document === 'undefined') return;
    const card = document.getElementById('cleanPlayerCard');
    const rearCard = document.getElementById('cleanCardStackBg');
    const bg2 = document.getElementById('cleanCardStackBg2');
    const deckWrap = document.getElementById('cleanDeckWrap');
    if (!card) return;

    const BASE_FRONT_X = 0;
    const BASE_REAR_X = 10;
    const BASE_REAR_SCALE = 0.95;
    const BASE_REAR_OPACITY = 0.70;
    const BASE_L2_X = 14;
    const BASE_L2_SCALE = 0.90;
    const BASE_L2_OPACITY = 0.30;

    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let isTracking = false;
    let isLockedVertical = false;
    let isLockedHorizontal = false;
    let currentDeltaX = 0;

    const getBaseFrontX = () => (deckWrap?.classList.contains('is-last-card') ? 0 : BASE_FRONT_X);

    const onPointerDown = (e) => {
      // Do not initiate card swipe if clicking buttons, links, scrubber, caption strip, or expanded sheet
      if (e.target.closest('.clean-card-bottom-dock, .clean-cover-actions, .clean-source-link, .clean-deeper-summary, .clean-deeper-body, button, a, [role="slider"], input, select, textarea')) {
        return;
      }
      isTracking = true;
      isLockedVertical = false;
      isLockedHorizontal = false;
      startX = e.clientX ?? (e.touches && e.touches[0]?.clientX) ?? 0;
      startY = e.clientY ?? (e.touches && e.touches[0]?.clientY) ?? 0;
      startTime = Date.now();
      currentDeltaX = 0;
    };

    const onPointerMove = (e) => {
      if (!isTracking || isLockedVertical) return;

      const clientX = e.clientX ?? (e.touches && e.touches[0]?.clientX) ?? 0;
      const clientY = e.clientY ?? (e.touches && e.touches[0]?.clientY) ?? 0;
      const deltaX = clientX - startX;
      const deltaY = clientY - startY;

      if (!isLockedHorizontal) {
        // If vertical movement dominates, lock to vertical scrolling for teleprompter reading
        if (Math.abs(deltaY) > Math.abs(deltaX) && Math.abs(deltaY) > 7) {
          isLockedVertical = true;
          return;
        }
        // If horizontal movement is intentional, lock to horizontal card swipe
        if (Math.abs(deltaX) > Math.abs(deltaY) + 4 && Math.abs(deltaX) > 7) {
          isLockedHorizontal = true;
          card.style.transition = 'none';
          if (rearCard) rearCard.style.transition = 'none';
          if (bg2) bg2.style.transition = 'none';
        } else {
          return;
        }
      }

      if (e.cancelable) {
        e.preventDefault();
      }

      const story = this.currentStory();
      const b = this.briefing;
      const ch = this.currentChapter();
      const chIdx = this.chapters.indexOf(ch);
      const storyIdx = (story && b?.stories) ? b.stories.indexOf(story) : -1;
      const isClosing = Boolean(ch && this.isClosingChapter(ch));
      const canGoNext = isClosing
        ? (chIdx >= 0 && chIdx < this.chapters.length - 1)
        : ((storyIdx >= 0 && storyIdx < b.stories.length - 1) || (chIdx >= 0 && chIdx < this.chapters.length - 1));
      const canGoPrev = isClosing
        ? (chIdx > 0 || this.position - ch.start > 3)
        : (storyIdx > 0 || (story && this.position - (story.start || 0) > 3) || (ch && this.position - ch.start > 3));

      // Rubberband resistance if boundary reached
      let effectiveDeltaX = deltaX;
      if (deltaX < 0 && !canGoNext) {
        effectiveDeltaX = deltaX * 0.22;
      } else if (deltaX > 0 && !canGoPrev) {
        effectiveDeltaX = deltaX * 0.22;
      }
      currentDeltaX = effectiveDeltaX;

      const cardWidth = card.clientWidth || 360;
      const rotation = (effectiveDeltaX / cardWidth) * 9;
      const baseFront = getBaseFrontX();
      card.style.transform = `translateX(${baseFront + effectiveDeltaX}px) rotate(${rotation}deg)`;

      if (effectiveDeltaX < 0 && canGoNext) {
        // Swiping Left: Front card moves out to left, rear card steps IN from the right (+10px -> 0px) and scales up to 1.0!
        const progress = Math.min(1, Math.abs(effectiveDeltaX) / 130);
        if (rearCard) {
          const rX = BASE_REAR_X * (1 - progress);
          const rScale = BASE_REAR_SCALE + (1 - BASE_REAR_SCALE) * progress;
          const rOp = BASE_REAR_OPACITY + (1 - BASE_REAR_OPACITY) * progress;
          rearCard.style.transform = `translateX(${rX}px) scale(${rScale})`;
          rearCard.style.opacity = String(rOp);
        }
        if (bg2) {
          const lX = BASE_L2_X - (BASE_L2_X - BASE_REAR_X) * progress;
          const lScale = BASE_L2_SCALE + (BASE_REAR_SCALE - BASE_L2_SCALE) * progress;
          const lOp = BASE_L2_OPACITY + (BASE_REAR_OPACITY - BASE_L2_OPACITY) * progress;
          bg2.style.transform = `translateX(${lX}px) scale(${lScale})`;
          bg2.style.opacity = String(lOp);
        }
      } else if (effectiveDeltaX > 0 && canGoPrev) {
        // Swiping Right: Front card moves right
        if (rearCard) {
          rearCard.style.opacity = String(Math.max(0.2, BASE_REAR_OPACITY - (effectiveDeltaX / 120) * 0.4));
        }
      }
    };

    const onPointerUp = () => {
      if (!isTracking) return;
      isTracking = false;

      if (!isLockedHorizontal) return;
      isLockedHorizontal = false;

      const elapsed = Date.now() - startTime;
      const velocity = Math.abs(currentDeltaX) / Math.max(elapsed, 1);
      const passedThreshold = Math.abs(currentDeltaX) > 55 || (velocity > 0.32 && Math.abs(currentDeltaX) > 22);

      const story = this.currentStory();
      const b = this.briefing;
      const ch = this.currentChapter();
      const chIdx = this.chapters.indexOf(ch);
      const storyIdx = (story && b?.stories) ? b.stories.indexOf(story) : -1;
      const isClosing = Boolean(ch && this.isClosingChapter(ch));
      const canGoNext = isClosing
        ? (chIdx >= 0 && chIdx < this.chapters.length - 1)
        : ((storyIdx >= 0 && storyIdx < b.stories.length - 1) || (chIdx >= 0 && chIdx < this.chapters.length - 1));
      const canGoPrev = isClosing
        ? (chIdx > 0 || this.position - ch.start > 3)
        : (storyIdx > 0 || (story && this.position - (story.start || 0) > 3) || (ch && this.position - ch.start > 3));

      if (currentDeltaX < -20 && passedThreshold && canGoNext) {
        // Swiped Left -> Animate front card OUT to left, rear card IN to center
        card.style.transition = 'transform 0.24s cubic-bezier(0.2, 0.9, 0.3, 1), opacity 0.22s ease';
        card.style.transform = 'translateX(-120%) rotate(-10deg)';
        card.style.opacity = '0';

        if (rearCard) {
          rearCard.style.transition = 'transform 0.24s cubic-bezier(0.2, 0.9, 0.3, 1), opacity 0.22s ease';
          rearCard.style.transform = 'translateX(0px) scale(1)';
          rearCard.style.opacity = '1';
        }
        if (bg2) {
          bg2.style.transition = 'transform 0.24s cubic-bezier(0.2, 0.9, 0.3, 1), opacity 0.22s ease';
          bg2.style.transform = `translateX(${BASE_REAR_X}px) scale(${BASE_REAR_SCALE})`;
          bg2.style.opacity = String(BASE_REAR_OPACITY);
        }

        setTimeout(() => {
          this.nextChapter();
          // Front card seamlessly takes over at baseFront with full opacity (no popping or reverse jump)
          const baseFront = getBaseFrontX();
          card.style.transition = 'none';
          card.style.transform = `translateX(${baseFront}px)`;
          card.style.opacity = '1';

          // Reset rear card and bg2 to their back stack positions
          if (rearCard) {
            rearCard.style.transition = 'none';
            rearCard.style.transform = `translateX(${BASE_REAR_X}px) scale(${BASE_REAR_SCALE})`;
            rearCard.style.opacity = String(BASE_REAR_OPACITY);
          }
          if (bg2) {
            bg2.style.transition = 'none';
            bg2.style.transform = `translateX(${BASE_L2_X}px) scale(${BASE_L2_SCALE})`;
            bg2.style.opacity = String(BASE_L2_OPACITY);
          }
        }, 240);
      } else if (currentDeltaX > 20 && passedThreshold && canGoPrev) {
        // Swiped Right -> Pull previous story IN from the left, step current story down into rear stack
        // 1. Immediately switch playback to previous story so DOM content updates
        this.prevChapter();

        // 2. Position front card off-screen to the left (where it was previously dealt)
        card.style.transition = 'none';
        card.style.transform = 'translateX(-110%) rotate(-8deg)';
        card.style.opacity = '0.9';

        // 3. Position rear card at center (displaying the story that was just on front)
        if (rearCard) {
          rearCard.style.transition = 'none';
          rearCard.style.transform = 'translateX(0px) scale(1)';
          rearCard.style.opacity = '1';
        }
        if (bg2) {
          bg2.style.transition = 'none';
          bg2.style.transform = `translateX(${BASE_REAR_X}px) scale(${BASE_REAR_SCALE})`;
          bg2.style.opacity = String(BASE_REAR_OPACITY);
        }

        // Force browser reflow to commit initial positions before triggering animation
        void card.offsetWidth;

        // 4. Animate front card gliding in smoothly from the left into center
        const baseFront = getBaseFrontX();
        card.style.transition = 'transform 0.28s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.24s ease';
        card.style.transform = `translateX(${baseFront}px) rotate(0deg)`;
        card.style.opacity = '1';

        // 5. Animate rear card settling back down into its back-stack rest position
        if (rearCard) {
          rearCard.style.transition = 'transform 0.28s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.24s ease';
          rearCard.style.transform = `translateX(${BASE_REAR_X}px) scale(${BASE_REAR_SCALE})`;
          rearCard.style.opacity = String(BASE_REAR_OPACITY);
        }
        if (bg2) {
          bg2.style.transition = 'transform 0.28s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.24s ease';
          bg2.style.transform = `translateX(${BASE_L2_X}px) scale(${BASE_L2_SCALE})`;
          bg2.style.opacity = String(BASE_L2_OPACITY);
        }
      } else {
        // Snap back to active rest position
        const baseFront = getBaseFrontX();
        card.style.transition = 'transform 0.22s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease';
        card.style.transform = `translateX(${baseFront}px)`;
        card.style.opacity = '1';

        if (rearCard) {
          rearCard.style.transition = 'transform 0.22s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease';
          rearCard.style.transform = `translateX(${BASE_REAR_X}px) scale(${BASE_REAR_SCALE})`;
          rearCard.style.opacity = String(BASE_REAR_OPACITY);
        }
        if (bg2) {
          bg2.style.transition = 'transform 0.22s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease';
          bg2.style.transform = `translateX(${BASE_L2_X}px) scale(${BASE_L2_SCALE})`;
          bg2.style.opacity = String(BASE_L2_OPACITY);
        }
      }
    };

    // Attach passive touch and pointer events
    card.addEventListener('touchstart', onPointerDown, { passive: true });
    card.addEventListener('touchmove', onPointerMove, { passive: false });
    card.addEventListener('touchend', onPointerUp, { passive: true });
    card.addEventListener('touchcancel', onPointerUp, { passive: true });
  }

  renderSpeedPills() {
    const box = document.getElementById('speedPills');
    if (!box) return;
    const isRapid = this.briefing?.mode === 'rapid';
    const speeds = isRapid ? [1.0, 1.1, 1.25, 1.5] : [0.8, 1.0, 1.25, 1.5];
    box.replaceChildren(...speeds.map((s) => {
      const b = h('button', {
        type: 'button',
        class: 'seg-opt' + (Math.abs(this.speed - s) < 0.05 ? ' on' : ''),
      }, `${s}x`);
      b.addEventListener?.('click', () => this.setRate(s));
      return b;
    }));
  }

  syncSpeedPills() {
    document.querySelectorAll('#speedPills .seg-opt').forEach((btn) => {
      const val = parseFloat(btn.textContent);
      btn.classList.toggle('on', Math.abs(this.speed - val) < 0.05);
    });
  }

  setRate(rate) {
    this.speed = rate;
    if (this.audio) this.audio.playbackRate = rate;
    if (this.briefing?.mode !== 'rapid') {
      store.set('rate', rate);
    }
    this.syncSpeedPills();
    this.syncPositionState();
    try {
      window.dispatchEvent(new CustomEvent('playbackspeedchange', { detail: { speed: rate } }));
    } catch {}
  }

  setPlaying(on) {
    if (on) {
      this.requestWakeLock();
    } else {
      this.releaseWakeLock();
    }
    document.body.classList.toggle('playing', on);
    if (this.hero) this.hero.classList.toggle('playing-now', on);
    if (this.el?.play) this.el.play.setAttribute('aria-label', on ? 'Pause episode' : 'Play episode');
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = on ? 'playing' : 'paused';
    const liveStatus = document.getElementById('liveStatus');
    if (liveStatus) liveStatus.textContent = on ? 'Playing' : 'Paused';
    if (typeof window !== 'undefined' && window.HarkNative) {
      try { window.HarkNative.setKeepScreenOn?.(on); } catch {}
      this.syncNativePlayback(on);
    }
    if (on) this.updateMediaSession();
    this.dispatchEvent(new CustomEvent('state', { detail: { playing: on } }));
  }

  chapterDisplayMeta(ch) {
    const isIntroOrBanter = Boolean(ch && (
      (typeof ch.id === 'string' && (
        ch.id.startsWith('pod_open') ||
        ch.id.startsWith('pod_tease') ||
        ch.id.startsWith('pod_bridge') ||
        ch.id.startsWith('greeting') ||
        ch.id.startsWith('pod_close') ||
        ch.id.startsWith('pod_weekend_rewind') ||
        ch.id === 'pod_closer_special' ||
        ch.id === 'outro'
      )) || ch.kind === 'note'
    ));
    const edition = this.briefing?.edition || 'ca';
    const hour = new Date().getHours();
    const liveWelcomeTitle = (isIntroOrBanter && ch?.id)
      ? (ch.id.startsWith('pod_open')
          ? banterTitle(ch.id, ch.section, { edition, hour })
          : ch.id.startsWith('greeting')
            ? noteTitle(ch.id, { edition, hour })
            : ch.title)
      : ch?.title;
    return { isIntroOrBanter, liveWelcomeTitle };
  }

  tick() {
    const { el } = this;
    const b = this.briefing;
    if (!b) return;
    const dur = this.total || b.duration || 0;
    const t = this.position;
    if (this._stitched && this.clips?.length) {
      this.index = this.clipIndexAt(t);
    }
    const frac = dur ? Math.min(1, Math.max(0, t / dur)) : 0;
    if (t > 0 && Math.round(t) % 5 === 0) {
      const posKey = posKeyFor(b);
      store.set(posKey, t);
      this.syncPositionState();
    }

    if (typeof document === 'undefined') return;

    // Segments + thumb.
    if (el.seg && typeof el.seg.querySelectorAll === 'function') {
      const segs = el.seg.querySelectorAll('.seg');
      this.segments.forEach((s, i) => {
        const f = s.end > s.start ? Math.min(1, Math.max(0, (t - s.start) / (s.end - s.start))) : 0;
        const fill = segs[i]?.firstChild;
        if (fill) fill.style.width = `${f * 100}%`;
      });
      if (el.thumb) el.thumb.style.left = `${frac * 100}%`;
      el.seg.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
    }

    // Times: elapsed and remaining.
    if (el.cur) el.cur.textContent = fmtTime(t);
    if (el.dur) el.dur.textContent = `-${fmtTime(Math.max(0, dur - t))}`;
    const cleanCur = document.getElementById('cleanCurTime');
    if (cleanCur) cleanCur.textContent = fmtTime(t);
    const cleanDur = document.getElementById('cleanDurTime');
    if (cleanDur) cleanDur.textContent = `-${fmtTime(Math.max(0, dur - t))}`;

    // Update 48 acoustic waveform bars with glowing active head
    const cleanWaveBars = document.querySelectorAll('#cleanWaveBars .clean-wave-bar');
    if (cleanWaveBars.length) {
      const activeCount = Math.round(frac * cleanWaveBars.length);
      const headIdx = Math.min(cleanWaveBars.length - 1, Math.floor(frac * cleanWaveBars.length));
      cleanWaveBars.forEach((bar, idx) => {
        bar.classList.toggle('active', idx < activeCount);
        bar.classList.toggle('head', activeCount > 0 && idx === headIdx);
      });
    }
    const storiesProg = document.getElementById('allStoriesProgressFill');
    if (storiesProg) storiesProg.style.width = `${(frac * 100).toFixed(1)}%`;

    // Hero state + title + cover.
    const ch = this.currentChapter(t);
    const story = this.storyFor(ch);
    const section = this.sectionTitle(ch);
    const { isIntroOrBanter, liveWelcomeTitle } = this.chapterDisplayMeta(ch);
    const started = t >= 0.5;
    if (el.state) {
      el.state.textContent = !started && !this.isPlaying
        ? `Ready · ${b.stories.length} ${b.stories.length === 1 ? 'story' : 'stories'}`
        : (this.isPlaying ? 'Now playing' : 'Paused');
    }
    if (el.title) {
      el.title.textContent = (isIntroOrBanter && liveWelcomeTitle)
        ? liveWelcomeTitle
        : (story?.headline || liveWelcomeTitle || b.stories?.[0]?.headline || b.title);
    }

    // Hero section label & count
    const heroSection = document.getElementById('heroSection');
    if (heroSection) heroSection.textContent = section ? `· ${section}` : '';
    const heroCount = document.getElementById('heroCount');
    if (heroCount) {
      const idx = story ? b.stories.indexOf(story) + 1 : 0;
      heroCount.textContent = idx ? `Story ${idx} of ${b.stories.length}` : (b.stories?.length ? `${b.stories.length} stories` : '');
    }
    const heroArticle = document.getElementById('heroArticle');
    if (heroArticle) {
      const safeUrl = safeExternalUrl(story?.url);
      if (safeUrl) {
        heroArticle.href = safeUrl;
        heroArticle.classList.remove('hidden');
      } else {
        heroArticle.classList.add('hidden');
      }
    }
    const shareTarget = this.shareTargetFor(ch, story);
    const heroShare = document.getElementById('heroShare');
    if (heroShare) {
      if (shareTarget) {
        heroShare.classList.remove('hidden');
        heroShare.onclick = (e) => {
          e.stopPropagation();
          window.openShareModal?.(shareTarget);
        };
      } else {
        heroShare.classList.add('hidden');
      }
    }

    // Sidebar daily progress & live status
    const progVal = document.getElementById('dayProgressVal');
    if (progVal) progVal.textContent = `${fmtTime(t)} / ${fmtTime(dur)}`;
    const progBar = document.getElementById('dayProgressBar');
    if (progBar) progBar.style.width = `${frac * 100}%`;
    const liveStatus = document.getElementById('liveStatus');
    if (liveStatus) liveStatus.textContent = this.isPlaying ? 'Playing' : (t > 0 ? 'Paused' : 'Ready');

    // Synchronized expanded story reader & transcript
    const transBox = document.getElementById('transcript');
    const transText = document.getElementById('transcriptText');
    const transBody = document.getElementById('transcriptBody');

    // Update expanded reader header & footer
    const readerBadge = document.getElementById('readerSectionBadge');
    if (readerBadge) {
      const secKey = story?.section || 'top';
      readerBadge.textContent = (section || sectionDisplayName(story?.section, b.sections) || 'TOP STORIES').toUpperCase();
      readerBadge.className = `badge badge-cat cat-${secKey}`;
    }
    const readerSource = document.getElementById('readerSource');
    if (readerSource) readerSource.textContent = story?.source || 'Daily News';
    const readerCount = document.getElementById('readerStoryCount');
    if (readerCount) {
      const idx = story ? b.stories.indexOf(story) + 1 : 0;
      readerCount.textContent = idx ? `Story ${idx} of ${b.stories.length}` : `${b.stories.length} stories`;
    }
    const readerHeadline = document.getElementById('readerHeadline');
    if (readerHeadline) {
      readerHeadline.textContent = story?.headline || ch?.title || b.title;
    }
    const readerArticleLink = document.getElementById('readerArticleLink');
    if (readerArticleLink) {
      const safeUrl = safeExternalUrl(story?.url);
      if (safeUrl) {
        readerArticleLink.href = safeUrl;
        const srcName = story?.source ? story.source.split('·')[0].trim() : 'original source';
        const span = readerArticleLink.querySelector?.('span');
        if (span) span.textContent = `Full story on ${srcName}`;
        readerArticleLink.classList?.remove?.('hidden');
      } else {
        readerArticleLink.classList?.add?.('hidden');
      }
    }
    const readerShareBtn = document.getElementById('readerShareBtn');
    if (readerShareBtn && story) {
      readerShareBtn.onclick = (e) => {
        e.stopPropagation();
        window.openShareModal?.(story);
      };
    }
    const readerQueueLabel = document.getElementById('readerQueueLabel');
    if (readerQueueLabel) {
      readerQueueLabel.textContent = `All ${b.stories.length} stories`;
    }

    let activeSpeaker = null;
    let activeLineText = '';
    if (transBox && transText && transBody) {
      const text = isIntroOrBanter
        ? (ch?.text || ch?.title || '')
        : (story?.script || story?.summary || story?.headline || ch?.text || ch?.title || b.stories?.[0]?.script || b.stories?.[0]?.summary || '');
      if (text) {
        transBox.classList.remove('hidden');
        const currentId = isIntroOrBanter ? (ch?.id || '') : (story?.id || ch?.id || '');
        const renderKey = `${b.date || ''}|${b.mode || ''}|${b.edition || ''}|${currentId}|${ch?.start ?? ''}-${ch?.end ?? ''}|${text}`;
        if (transText.dataset.storyId !== currentId || transText._renderKey !== renderKey) {
          transText.dataset.storyId = currentId;
          transText._renderKey = renderKey;
          transBody.scrollTop = 0;

          const dialogueTurns = parseDialogueTurns(text);
          if (dialogueTurns && dialogueTurns.length) {
            let cumFractions;
            const chDur = Math.max(0.1, (ch?.end || dur) - (ch?.start || 0));
            if (Array.isArray(story?.marks) && story.marks.length === dialogueTurns.length) {
              // Real millisecond turn timestamps from voice engine (Item T1)
              cumFractions = story.marks.map((m) => ({
                start: Math.max(0, Math.min(1, (Number(m.start) || 0) / chDur)),
                end: Math.max(0, Math.min(1, (Number(m.end) || 0) / chDur)),
              }));
            } else {
              // Pause-weighted teleprompter estimate fallback for legacy stories (Item T2)
              const PAUSE_CHAR_EQUIV = 6.0;
              const weights = dialogueTurns.map((turn) => Math.max(1, turn.text.length + PAUSE_CHAR_EQUIV));
              const totalWeight = weights.reduce((a, b) => a + b, 0);
              let running = 0;
              cumFractions = weights.map((w) => {
                const start = running / totalWeight;
                running += w;
                return { start, end: running / totalWeight };
              });
            }

            transText._storyData = { dialogueTurns, cumFractions };
            transText.replaceChildren(...dialogueTurns.map((turn, idx) => {
              const spkSlug = (turn.speaker || 'host').toLowerCase().replace(/[^a-z0-9]+/g, '-');
              return h('span', {
                class: `w clean-dialogue-turn turn-${spkSlug}`,
                role: 'button',
                tabindex: '0',
                title: `Jump to ${turn.speaker}'s line`,
                dataset: { idx: String(idx), speaker: turn.speaker },
                onclick: (e) => {
                  e.stopPropagation();
                  const chDur = Math.max(1, (ch?.end || dur) - (ch?.start || 0));
                  const targetSec = (ch?.start || 0) + (cumFractions[idx].start * chDur);
                  this.seekTo(targetSec);
                  if (!this.isPlaying) {
                    this.primeAudioChannels();
                    this.audio.play().catch(() => {});
                  }
                },
              },
              h('span', { class: `clean-turn-speaker speaker-${spkSlug}` }, turn.speaker),
              h('span', { class: 'clean-turn-text' }, turn.text + ' '));
            }));
          } else {
            const sentences = splitSentences(text);
            const weights = sentences.map((s) => Math.max(1, s.length));
            const totalWeight = weights.reduce((a, b) => a + b, 0);
            let running = 0;
            const cumFractions = weights.map((w) => {
              const start = running / totalWeight;
              running += w;
              return { start, end: running / totalWeight };
            });

            transText._storyData = { sentences, cumFractions };
            transText.replaceChildren(...sentences.map((s, idx) => h('span', {
              class: 'w',
              role: 'button',
              tabindex: '0',
              title: 'Jump to this sentence',
              dataset: { idx: String(idx) },
              onclick: (e) => {
                e.stopPropagation();
                const chDur = Math.max(1, (ch?.end || dur) - (ch?.start || 0));
                const targetSec = (ch?.start || 0) + (cumFractions[idx].start * chDur);
                this.seekTo(targetSec);
                if (!this.isPlaying) {
                  this.primeAudioChannels();
                  this.audio.play().catch(() => {});
                }
              },
            }, s + ' ')));
          }

          if (!transBody._scrollListenersAttached) {
            transBody._scrollListenersAttached = true;
            const markUserScroll = () => {
              transBody._userScrollUntil = Date.now() + 2800;
            };
            transBody.addEventListener('touchstart', markUserScroll, { passive: true });
            transBody.addEventListener('wheel', markUserScroll, { passive: true });
            transBody.addEventListener('mousedown', markUserScroll, { passive: true });
          }
        }

        const chDur = Math.max(1, (ch?.end || dur) - (ch?.start || 0));
        const chProgress = Math.min(1, Math.max(0, (t - (ch?.start || 0)) / chDur));
        const spans = transText.querySelectorAll('.w');
        const cumFractions = transText._storyData?.cumFractions;
        const dialogueTurns = transText._storyData?.dialogueTurns;

        let activeIdx = 0;
        if (cumFractions && cumFractions.length === spans.length) {
          for (let i = 0; i < cumFractions.length; i++) {
            if (chProgress >= cumFractions[i].start) {
              activeIdx = i;
            }
          }
        } else if (spans.length) {
          activeIdx = Math.min(spans.length - 1, Math.floor(chProgress * spans.length));
        }

        if (dialogueTurns && dialogueTurns[activeIdx]) {
          activeSpeaker = dialogueTurns[activeIdx].speaker;
          activeLineText = dialogueTurns[activeIdx].text || '';
        } else if (transText._storyData?.sentences?.[activeIdx]) {
          activeLineText = transText._storyData.sentences[activeIdx] || '';
        }

        spans.forEach((sp, idx) => {
          sp.classList.toggle('done', idx < activeIdx);
          sp.classList.toggle('now', idx === activeIdx);
        });

        // Auto-scroll transcript container smoothly so the active line stays in view
        const isUserScrolling = transBody._userScrollUntil && Date.now() < transBody._userScrollUntil;
        if (!isUserScrolling && spans.length > 0) {
          const activeSpan = spans[activeIdx];
          if (activeSpan) {
            if (activeIdx === spans.length - 1 || chProgress >= 0.95) {
              if (transBody.scrollTop < transBody.scrollHeight - transBody.clientHeight - 4) {
                transBody.scrollTo({ top: transBody.scrollHeight, behavior: 'smooth' });
              }
            } else {
              const spanRect = activeSpan.getBoundingClientRect();
              const bodyRect = transBody.getBoundingClientRect();
              const relativeTop = spanRect.top - bodyRect.top + transBody.scrollTop;
              const targetScroll = Math.max(0, relativeTop - Math.floor(bodyRect.height * 0.28));
              if (Math.abs(transBody.scrollTop - targetScroll) > 8) {
                transBody.scrollTo({ top: targetScroll, behavior: 'smooth' });
              }
            }
          }
        }
      }
    }

    // Cover image determination:
    // During intro chat, host banter, or outro sign-off, show the category SVG artwork.
    // When a story is playing, show the story's editorial image (or category default SVG fallback).
    let img = null;
    if (isIntroOrBanter) {
      const secKey = (ch?.section || story?.section || this.currentSection || '').replace(/_(us|in|ca)$/, '');
      img = getDefaultCover(secKey);
    } else if (story?.image) {
      img = story.image;
    } else {
      const upNext = this.chapters.find((c) => c.kind === 'story' && c.start >= t - 0.01);
      img = (story || this.storyFor(upNext))?.image || null;
    }

    const currentSec = story?.section || section || this.currentSection || 'top';
    const fallbackCover = getDefaultCover(currentSec);
    const effectiveImg = (img && !this.failedImages.has(img)) ? img : fallbackCover;

    if (effectiveImg && el.cover && el.cover.dataset.src !== effectiveImg) {
      el.cover.dataset.src = effectiveImg;
      el.cover.src = effectiveImg;
      el.cover.classList.remove('hidden');
    } else if (!effectiveImg && el.cover) {
      el.cover.classList.add('hidden');
    }

    // Update Big Picture in the story reader
    const readerImg = document.getElementById('readerHeroImage');
    if (readerImg) {
      if (effectiveImg && readerImg.dataset.src !== effectiveImg) {
        readerImg.dataset.src = effectiveImg;
        readerImg.src = effectiveImg;
      }
    }
    const readerBadgeText = document.getElementById('readerImageBadgeText');
    if (readerBadgeText) {
      if (isIntroOrBanter) {
        readerBadgeText.textContent = this.briefing?.mode === 'podcast' ? 'Voiced by AI Duo · Vatzy & Mina' : 'Daily news intro';
      } else if (story) {
        const idx = b.stories.indexOf(story) + 1;
        readerBadgeText.textContent = idx ? `Now Voicing · Story ${idx} of ${b.stories.length}` : 'Now Voicing';
      } else {
        readerBadgeText.textContent = 'Voiced on Hark Daily';
      }
    }

    // Update Clean Player cover image (showcasing article image in Now Voicing section)
    const cleanCoverImg = document.getElementById('playerCoverImg');
    const cleanCoverFallback = document.getElementById('playerCoverFallback');
    const ambientBackdrop = document.getElementById('ambientStoryBackdrop');
    if (cleanCoverImg) {
      if (cleanCoverImg.dataset.src !== effectiveImg) {
        cleanCoverImg.dataset.src = effectiveImg;
        cleanCoverImg.src = effectiveImg;
      }
      cleanCoverImg.classList.remove('hidden');
      cleanCoverFallback?.classList.add('hidden');
    }
    if (ambientBackdrop) {
      if (ambientBackdrop.dataset.bg !== effectiveImg) {
        ambientBackdrop.dataset.bg = effectiveImg;
        ambientBackdrop.style.backgroundImage = `url("${effectiveImg}")`;
        ambientBackdrop.classList.add('has-image');
      }
    }
    const heroStage = document.getElementById('editorialHeroStage');
    if (heroStage && heroStage.dataset.bg !== effectiveImg) {
      heroStage.dataset.bg = effectiveImg;
      heroStage.style.backgroundImage = `url("${effectiveImg}")`;
    }

    const cleanNowVoicing = document.getElementById('playerCoverBadgeText');
    if (cleanNowVoicing) {
      if (isIntroOrBanter) {
        cleanNowVoicing.textContent = 'AI Duo · Vatzy & Mina';
      } else if (activeSpeaker) {
        cleanNowVoicing.textContent = `AI Duo · ${activeSpeaker}`;
      } else if (this.briefing?.mode === 'podcast') {
        cleanNowVoicing.textContent = 'AI Duo · Vatzy & Mina';
      } else {
        cleanNowVoicing.textContent = 'Now voicing';
      }
    }

    // Sync compact 2-line live caption strip & expanded sheet source title
    const liveSpeakerEl = document.getElementById('cleanLiveSpeaker');
    const liveBarsEl = document.getElementById('cleanLiveVoiceBars');
    const liveCaptionEl = document.getElementById('cleanLiveCaption');
    const deeperSourceEl = document.getElementById('cleanDeeperSource');
    const resolvedSpeaker = activeSpeaker || (isIntroOrBanter ? 'Vatzy & Mina' : 'Hark Daily');
    const isMina = /mina/i.test(resolvedSpeaker);
    if (liveSpeakerEl) {
      liveSpeakerEl.textContent = resolvedSpeaker;
      liveSpeakerEl.classList.toggle('is-mina', isMina);
    }
    if (liveBarsEl) {
      liveBarsEl.classList.toggle('is-mina', isMina);
    }
    if (liveCaptionEl) {
      const fallbackCaption = isIntroOrBanter
        ? String(ch?.text || story?.summary || story?.headline || 'Tap play to listen and read along.')
        : String(story?.summary || ch?.text || story?.headline || 'Tap play to listen and read along.');
      const cleanCaption = (activeLineText || fallbackCaption)
        .replace(/\[[A-Za-z][A-Za-z0-9 &._-]{1,24}\]\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      liveCaptionEl.textContent = cleanCaption || 'Tap play to listen and read along.';
    }
    if (deeperSourceEl) {
      const srcRaw = (!isIntroOrBanter && (story?.source || b.stories?.[0]?.source)) || '';
      deeperSourceEl.textContent = srcRaw ? srcRaw.split('·')[0].trim() : 'Hark Daily';
    }

    // Clean Player Story Metadata & Actions
    const cleanCat = document.getElementById('cleanCatBadge');
    if (cleanCat) {
      let catText = 'TOP STORIES';
      if (isIntroOrBanter) {
        if (ch?.id?.startsWith('pod_open') || ch?.id?.startsWith('greeting')) {
          catText = 'PREVIEW';
        } else if (ch?.id?.startsWith('pod_close') || ch?.id === 'outro') {
          catText = 'SIGN-OFF';
        } else if (ch?.id === 'pod_closer_special') {
          catText = 'BONUS';
        } else if (ch?.id?.startsWith('pod_weekend_rewind')) {
          catText = 'REWIND';
        } else {
          const secKey = ch?.section || story?.section;
          catText = sectionDisplayName(secKey, b.sections) || section || 'UP NEXT';
        }
      } else {
        catText = section || sectionDisplayName(ch?.section || story?.section || b.stories?.[0]?.section, b.sections) || 'TOP STORIES';
      }
      cleanCat.textContent = catText.toUpperCase();
    }
    const cleanFmtBadge = document.getElementById('cleanFormatBadge');
    if (cleanFmtBadge) {
      let badgeLabel = '';
      let badgeCls = '';
      if (isIntroOrBanter && ch?.id?.startsWith('pod_weekend_rewind')) {
        badgeLabel = 'WEEKEND REWIND';
        badgeCls = 'is-rewind';
      } else if (!isIntroOrBanter && story?.story_format === 'deep_dive') {
        badgeLabel = 'DEEP DIVE';
      } else if (!isIntroOrBanter && story?.story_format === 'pushback_debate') {
        badgeLabel = 'DEBATE';
        badgeCls = 'is-debate';
      }
      cleanFmtBadge.textContent = badgeLabel;
      cleanFmtBadge.classList.toggle('hidden', !badgeLabel);
      cleanFmtBadge.classList.toggle('is-debate', badgeCls === 'is-debate');
      cleanFmtBadge.classList.toggle('is-rewind', badgeCls === 'is-rewind');
    }
    const deeperDetails = document.getElementById('cleanDeeperDetails');
    const storyTrackId = story?.key || story?.id || ch?.id || '';
    if (deeperDetails && deeperDetails.dataset.storyKey !== storyTrackId) {
      deeperDetails.dataset.storyKey = storyTrackId;
      deeperDetails.open = false;
    }
    if (typeof window !== 'undefined' && typeof window.syncStoryEngagementUI === 'function') {
      window.syncStoryEngagementUI(story || b.stories?.[0] || null, ch, isIntroOrBanter);
    }
    const cleanSrc = document.getElementById('cleanSourceTitle');
    if (cleanSrc) {
      if (isIntroOrBanter) {
        cleanSrc.textContent = 'Hark Daily';
      } else {
        const srcRaw = story?.source || b.stories?.[0]?.source;
        cleanSrc.textContent = srcRaw ? srcRaw.split('·')[0].trim() : 'Daily News';
      }
    }
    const cleanCounter = document.getElementById('cleanStoryCounter');
    if (cleanCounter) {
      const chIdx = this.chapters.indexOf(ch);
      const isClosing = Boolean(ch && this.isClosingChapter(ch));
      const idx = story ? b.stories.indexOf(story) + 1 : 1;
      const currentStoryIdx = story ? b.stories.indexOf(story) : -1;
      const nextStory = (!isClosing && currentStoryIdx >= 0) ? b.stories?.[currentStoryIdx + 1] : null;
      const nextCh = chIdx >= 0 ? this.chapters[chIdx + 1] : null;
      const deckWrap = document.getElementById('cleanDeckWrap');

      if (isClosing) {
        cleanCounter.textContent = ch.id?.startsWith('pod_weekend_rewind')
          ? 'Rewind'
          : (ch.id === 'pod_closer_special' ? 'Bonus' : 'Sign-off');
        if (deckWrap) deckWrap.classList.toggle('is-last-card', !nextCh);
      } else {
        cleanCounter.textContent = `${idx}/${b.stories?.length || 1}`;
        if (deckWrap) {
          const isLast = !nextStory && !nextCh;
          deckWrap.classList.toggle('is-last-card', Boolean(isLast));
        }
      }

      // Populate Peeking Rear Card Preview (Up Next Story or Closing Special)
      if (nextStory) {
        const rearCoverImg = document.getElementById('rearCoverImg');
        if (rearCoverImg) {
          const nextSec = nextStory.section || 'top';
          const nextImg = (nextStory.image && !this.failedImages.has(nextStory.image))
            ? nextStory.image
            : (nextStory.image_url || getDefaultCover(nextSec));
          if (rearCoverImg.dataset.src !== nextImg) {
            rearCoverImg.dataset.src = nextImg;
            rearCoverImg.src = nextImg;
          }
        }
        // Preload next-next story image in browser cache so rapid successive swipes are instant
        const afterNext = b.stories?.[currentStoryIdx + 2];
        if (afterNext?.image && !this.failedImages.has(afterNext.image)) {
          const prefetch = new Image();
          prefetch.src = afterNext.image;
        }
        const rearCat = document.getElementById('rearCatBadge');
        if (rearCat) {
          rearCat.textContent = (sectionDisplayName(nextStory.section, b.sections) || 'TOP STORIES').toUpperCase();
        }
        const rearSrc = document.getElementById('rearSourceTitle');
        if (rearSrc) {
          const srcRaw = nextStory.source;
          rearSrc.textContent = srcRaw ? srcRaw.split('·')[0].trim() : 'Up Next';
        }
        const rearCounter = document.getElementById('rearStoryCounter');
        if (rearCounter) {
          rearCounter.textContent = `${currentStoryIdx + 2} / ${b.stories?.length || 1}`;
        }
        const rearHeadline = document.getElementById('rearStoryHeadline');
        if (rearHeadline) {
          rearHeadline.textContent = nextStory.headline || 'Next story';
        }
        const rearSnippet = document.getElementById('rearSnippet');
        if (rearSnippet) {
          rearSnippet.textContent = nextStory.summary || nextStory.content?.slice(0, 120) || 'Up next on Hark Daily…';
        }
      } else if (nextCh) {
        const rearCoverImg = document.getElementById('rearCoverImg');
        if (rearCoverImg) {
          const fallback = getDefaultCover('top');
          if (rearCoverImg.dataset.src !== fallback) {
            rearCoverImg.dataset.src = fallback;
            rearCoverImg.src = fallback;
          }
        }
        const isNextRewind = nextCh.id?.startsWith('pod_weekend_rewind');
        const isNextBonus = nextCh.id === 'pod_closer_special';
        const rearCat = document.getElementById('rearCatBadge');
        if (rearCat) rearCat.textContent = isNextRewind ? 'REWIND' : (isNextBonus ? 'BONUS' : 'SIGN-OFF');
        const rearSrc = document.getElementById('rearSourceTitle');
        if (rearSrc) rearSrc.textContent = 'Hark Daily';
        const rearCounter = document.getElementById('rearStoryCounter');
        if (rearCounter) rearCounter.textContent = isNextRewind ? 'Rewind' : (isNextBonus ? 'Bonus' : 'Sign-off');
        const rearHeadline = document.getElementById('rearStoryHeadline');
        if (rearHeadline) rearHeadline.textContent = nextCh.title || 'Up next on Hark Daily';
        const rearSnippet = document.getElementById('rearSnippet');
        if (rearSnippet) {
          const cleanNext = String(nextCh.text || '')
            .replace(/\[[A-Za-z][A-Za-z0-9 &._-]{1,24}\]\s*/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          rearSnippet.textContent = cleanNext ? cleanNext.slice(0, 120) : 'Up next on Hark Daily…';
        }
      }
    }
    const cleanHeadline = document.getElementById('cleanStoryHeadline');
    if (cleanHeadline) {
      cleanHeadline.textContent = (isIntroOrBanter && liveWelcomeTitle)
        ? liveWelcomeTitle
        : (story?.headline || liveWelcomeTitle || b.stories?.[0]?.headline || b.title);
    }
    const genPeriodEl = document.getElementById('cleanGeneratedPeriod');
    if (genPeriodEl) {
      const info = formatGeneratedPeriod(b?.date);
      const staleVal = String(Boolean(info.isStale));
      genPeriodEl.textContent = info.text || '';
      if (genPeriodEl.dataset) genPeriodEl.dataset.stale = staleVal;
      genPeriodEl.setAttribute?.('data-stale', staleVal);
      genPeriodEl.classList.toggle('hidden', !info.text);
    }

    const cleanShare = document.getElementById('cleanShareBtn');
    if (cleanShare && shareTarget) {
      cleanShare.onclick = (e) => {
        e.stopPropagation();
        window.openShareModal?.(shareTarget);
      };
    }

    const cleanReport = document.getElementById('cleanReportBtn');
    if (cleanReport && (story || b.stories?.[0])) {
      cleanReport.onclick = (e) => {
        e.stopPropagation();
        window.openFeedbackModal?.({ story: story || b.stories[0], category: '🎙️ Audio' });
      };
    }

    const cleanSourceLink = document.getElementById('cleanSourceLink');
    const cleanSourceLinkName = document.getElementById('cleanSourceLinkName');
    if (cleanSourceLink) {
      if (isIntroOrBanter) {
        cleanSourceLink.classList.add('hidden');
      } else {
        const sTarget = story || b.stories?.[0];
        const safeUrl = safeExternalUrl(sTarget?.url);
        if (safeUrl) {
          cleanSourceLink.href = safeUrl;
          const srcName = sTarget?.source ? sTarget.source.split('·')[0].trim() : 'original source';
          if (cleanSourceLinkName) cleanSourceLinkName.textContent = 'Read';
          cleanSourceLink.setAttribute?.('aria-label', `Read original story on ${srcName}`);
          cleanSourceLink.classList.remove('hidden');
        } else {
          cleanSourceLink.classList.add('hidden');
        }
      }
    }

    // Floating Mini player docked above toolbar
    if (el.miniTitle) el.miniTitle.textContent = story?.headline || ch?.title || b.stories?.[0]?.headline || b.title;
    if (el.miniSub) el.miniSub.textContent = [section, `${fmtTime(t)} / ${fmtTime(dur)}`].filter(Boolean).join(' · ');
    if (el.miniBar) el.miniBar.style.width = `${frac * 100}%`;
    if (effectiveImg && el.miniCover && el.miniCover.dataset.src !== effectiveImg) {
      el.miniCover.dataset.src = effectiveImg;
      el.miniCover.src = effectiveImg;
      el.miniCover.classList.remove('hidden');
      el.miniEq?.classList.add('hidden');
    } else if (!effectiveImg && el.miniCover) {
      el.miniCover.classList.add('hidden');
      el.miniEq?.classList.remove('hidden');
    }
    this.showMini();

    if (ch && ch.id !== this.current && (t > 0 || this.isPlaying)) {
      this.current = ch.id;
      this.updateMediaSession(ch, story);
      this.dispatchEvent(new CustomEvent('chapter', { detail: ch }));
    }
  }

  buildMediaPayload(ch = null, story = null) {
    const activeCh = ch || this.currentChapter();
    const activeStory = story || (activeCh ? this.storyFor(activeCh) : this.currentStory());
    const { isIntroOrBanter, liveWelcomeTitle } = this.chapterDisplayMeta(activeCh);
    const title = isIntroOrBanter
      ? (liveWelcomeTitle || activeStory?.headline || this.briefing?.title || 'Hark Daily')
      : (activeStory?.headline || activeCh?.title || this.briefing?.title || 'Hark Daily');
    const srcName = (!isIntroOrBanter && activeStory?.source)
      ? activeStory.source.split('·')[0].trim()
      : '';
    const secTitle = this.sectionTitle(activeCh) || '';
    const artist = srcName ? `${srcName} · Hark Daily` : 'Hark Daily';
    const album = secTitle || this.briefing?.title || 'Hark Daily';
    const nativeArtist = srcName
      ? `${srcName} \u2022 Hark Daily`
      : ('Hark Daily \u2022 ' + (secTitle || this.briefing?.title || 'Briefing'));
    const storyImg = safeExternalUrl(activeStory?.image || activeStory?.image_url);
    const validStoryImg = (storyImg && !this.failedImages.has(storyImg)) ? storyImg : null;
    const iconUrl = toAbsoluteArtworkUrl('/icons/icon-512.png');
    const nativeArtworkUrl = validStoryImg || (/^https:\/\//i.test(iconUrl || '') ? iconUrl : null);
    // Omit type on external editorial photos so browsers sniff JPEG/WebP/PNG headers; keep PNG fallback for lock screens.
    const artwork = validStoryImg
      ? [{ src: validStoryImg, sizes: '512x512' }, { src: iconUrl, sizes: '512x512', type: 'image/png' }]
      : [{ src: iconUrl, sizes: '512x512', type: 'image/png' }];
    return { title, artist, album, nativeArtist, nativeArtworkUrl, artwork };
  }

  syncNativePlayback(on, ch = null, story = null) {
    if (typeof window === 'undefined' || !window.HarkNative) return;
    const { title, nativeArtist, nativeArtworkUrl } = this.buildMediaPayload(ch, story);
    const key = `${Boolean(on)}|${title}|${nativeArtist}|${nativeArtworkUrl || ''}`;
    if (this._lastNativeSyncKey === key) return;
    this._lastNativeSyncKey = key;
    try {
      if (typeof window.HarkNative.updatePlaybackMetadata === 'function') {
        window.HarkNative.updatePlaybackMetadata(Boolean(on), title, nativeArtist, nativeArtworkUrl || '');
      } else if (typeof window.HarkNative.notifyPlaybackState === 'function') {
        window.HarkNative.notifyPlaybackState(Boolean(on), title, nativeArtist);
      }
    } catch {}
  }

  updateMediaSession(ch = null, story = null) {
    const payload = this.buildMediaPayload(ch, story);
    if (this.isPlaying) {
      this.syncNativePlayback(true, ch, story);
    }
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: payload.title,
      artist: payload.artist,
      album: payload.album,
      artwork: payload.artwork,
    });
    this.syncPositionState();
  }

  syncPositionState() {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
    try {
      const dur = this.total || this.briefing?.duration || 1;
      const pos = Math.min(dur, Math.max(0, this.position));
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: this.speed,
        position: pos,
      });
    } catch { /* unsupported or rapid seek mismatch */ }
  }
}
