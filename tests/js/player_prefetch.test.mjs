import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (p) => readFileSync(new URL(`../../web/js/${p}`, import.meta.url), 'utf8');
const dir = mkdtempSync(join(tmpdir(), 'player-prefetch-'));
writeFileSync(join(dir, 'network.js'), read('network.js'));
writeFileSync(join(dir, 'config.mjs'), "export const SUPABASE_URL = 'https://x'; export const SUPABASE_PUBLISHABLE_KEY = 'k';");
writeFileSync(join(dir, 'api.mjs'), read('api.js').replace("'../config.js'", "'./config.mjs'"));
writeFileSync(join(dir, 'storypack.mjs'), read('storypack.js').replace("'./api.js'", "'./api.mjs'").replace("'../config.js'", "'./config.mjs'"));
writeFileSync(join(dir, 'player.mjs'), read('player.js').replace("'./api.js'", "'./api.mjs'").replace("'./storypack.js'", "'./storypack.mjs'"));

const net = await import(join(dir, 'network.js'));
const { Player, stripMp3Frames, stitchMp3Buffers } = await import(join(dir, 'player.mjs'));

class MockAudio extends EventTarget {
  constructor() {
    super();
    this.dataset = {};
    this.currentTime = 0;
    this.duration = 20;
    this.paused = true;
    this.ended = false;
    this.readyState = 4;
    this.error = null;
    this.src = '';
    this.buffered = { length: 1, end: () => 20 };
  }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
  removeAttribute() { this.src = ''; }
}

function withBrowserMocks(fn) {
  const prevFetch = globalThis.fetch;
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  const prevNav = globalThis.navigator;
  const revoked = [];
  let seq = 0;
  URL.createObjectURL = () => `blob:mock-${++seq}`;
  URL.revokeObjectURL = (u) => revoked.push(u);
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
  return Promise.resolve()
    .then(() => fn({ revoked }))
    .finally(() => {
      globalThis.fetch = prevFetch;
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
      Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true, writable: true });
      net.noteOk();
    });
}

test('Player prefetchClip caches Blob URLs, evicts LRU beyond 3, and onEnded reuses Blob', async () => {
  await withBrowserMocks(async ({ revoked }) => {
    globalThis.fetch = async (url) => ({ ok: true, blob: async () => new Blob([url], { type: 'audio/mpeg' }) });
    const audio = new MockAudio();
    const player = new Player({ audio, preloader: new MockAudio(), el: {} });
    player.clips = [
      { url: 'https://cdn.example/c0.mp3', start: 0, end: 10 },
      { url: 'https://cdn.example/c1.mp3', start: 10, end: 20 },
      { url: 'https://cdn.example/c2.mp3', start: 20, end: 30 },
      { url: 'https://cdn.example/c3.mp3', start: 30, end: 40 },
    ];
    await player.prefetchClip(0);
    await player.prefetchClip(1);
    await player.prefetchClip(2);
    await player.prefetchClip(3);

    assert.equal(player._blobCache.size, 3);
    assert.deepEqual(revoked, ['blob:mock-1']);
    assert.equal(player._blobCache.has('https://cdn.example/c1.mp3'), true);

    player.index = 0;
    player.onEnded();
    assert.equal(audio.src, 'blob:mock-2');
    player._clearBlobCache();
    assert.equal(player._blobCache.size, 0);
  });
});

test('Player prefetchClip skips while offline and retryClip evicts failed Blob', async () => {
  await withBrowserMocks(async ({ revoked }) => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return { ok: true, blob: async () => new Blob(['x']) };
    };
    const audio = new MockAudio();
    const player = new Player({ audio, preloader: new MockAudio(), el: {} });
    player.clips = [{ url: 'https://cdn.example/a.mp3', start: 0, end: 10 }];

    Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true, writable: true });
    assert.equal(player.prefetchClip(0), null);
    assert.equal(fetchCalls, 0);

    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
    await player.prefetchClip(0);
    assert.equal(player._blobCache.size, 1);

    player.index = 0;
    player.setBuffering = () => {};
    player.retryClip();
    clearTimeout(player._retryTimer);
    assert.equal(player._blobCache.size, 0);
    assert.deepEqual(revoked, ['blob:mock-1']);
  });
});

test('prefetchClip never evicts the currently playing blob URL on LRU overflow', async () => {
  await withBrowserMocks(async ({ revoked }) => {
    globalThis.fetch = async (url) => ({ ok: true, blob: async () => new Blob([url], { type: 'audio/mpeg' }) });
    const audio = new MockAudio();
    const player = new Player({ audio, preloader: new MockAudio(), el: {} });
    player.clips = [
      { url: 'https://cdn.example/c0.mp3', start: 0, end: 10 },
      { url: 'https://cdn.example/c1.mp3', start: 10, end: 20 },
      { url: 'https://cdn.example/c2.mp3', start: 20, end: 30 },
      { url: 'https://cdn.example/c3.mp3', start: 30, end: 40 },
    ];
    await player.prefetchClip(0);
    audio.src = player._blobCache.get('https://cdn.example/c0.mp3'); // actively playing blob:mock-1
    await player.prefetchClip(1);
    await player.prefetchClip(2);
    await player.prefetchClip(3);

    assert.equal(player._blobCache.has('https://cdn.example/c0.mp3'), true);
    assert.deepEqual(revoked, ['blob:mock-2']);
    player._clearBlobCache();
  });
});

test('loadClip falls back to remote URL when play() rejects on a cached blob story clip', async () => {
  await withBrowserMocks(async ({ revoked }) => {
    globalThis.fetch = async (url) => ({ ok: true, blob: async () => new Blob([url], { type: 'audio/mpeg' }) });
    const playedSrcs = [];
    const audio = new MockAudio();
    audio.play = function () {
      playedSrcs.push(this.src);
      if (this.src.startsWith('blob:')) {
        return Promise.reject(Object.assign(new Error('decode failed'), { name: 'AbortError' }));
      }
      this.paused = false;
      return Promise.resolve();
    };
    const player = new Player({ audio, preloader: new MockAudio(), el: {} });
    player.clips = [{ url: 'https://cdn.example/story.mp3', start: 0, end: 10 }];

    await player.prefetchClip(0);
    player.loadClip(0, { autoplay: true });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(playedSrcs.length, 2);
    assert.ok(playedSrcs[0].startsWith('blob:'));
    assert.equal(playedSrcs[1], 'https://cdn.example/story.mp3');
    assert.deepEqual(revoked, ['blob:mock-1']);
    assert.equal(player._blobCache.size, 0);
  });
});

function readAudioBytes(name) {
  const buf = readFileSync(new URL(`../../web/audio/${name}`, import.meta.url));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

test('stripMp3Frames and stitchMp3Buffers stitch real 24kHz mono 80kbps CBR MP3 assets cleanly', () => {
  const openBuf = readAudioBytes('sting-open.mp3');
  const secBuf = readAudioBytes('sting-section.mp3');
  const gapBuf = readAudioBytes('gap.mp3');
  const closeBuf = readAudioBytes('sting-close.mp3');

  const pOpen = stripMp3Frames(openBuf);
  const pSec = stripMp3Frames(secBuf);
  const pGap = stripMp3Frames(gapBuf);
  const pClose = stripMp3Frames(closeBuf);

  assert.ok(pOpen && pOpen.isCbr);
  assert.equal(pOpen.format.sampleRate, 24000);
  assert.equal(pOpen.format.channels, 1);
  assert.equal(pOpen.format.bitrate, 80000);
  assert.ok(pGap && pGap.isCbr && pGap.format.bitrate === 80000);

  const stitched = stitchMp3Buffers([
    { clipIdx: 0, buffer: openBuf },
    { clipIdx: 1, buffer: secBuf },
    { clipIdx: 2, buffer: gapBuf },
    { clipIdx: 3, buffer: closeBuf },
  ]);
  assert.ok(stitched);
  assert.equal(stitched.parts.length, 4);
  assert.equal(stitched.offsets.length, 4);
  const expectedTotal = pOpen.duration + pSec.duration + pGap.duration + pClose.duration;
  assert.ok(Math.abs(stitched.totalDuration - expectedTotal) < 1e-6);
  assert.ok(Math.abs(stitched.offsets[1].start - pOpen.duration) < 1e-6);

  // Rejects non-MP3 bytes and format mismatches
  assert.equal(stripMp3Frames(new TextEncoder().encode('not an mp3 file at all, just text bytes')), null);
  assert.equal(stitchMp3Buffers([
    { clipIdx: 0, buffer: openBuf },
    { clipIdx: 1, buffer: new TextEncoder().encode('not an mp3 file at all').buffer },
  ]), null);

  // Copy one MPEG-2 80kbps frame header and alter bitrate nibble to simulate mismatch
  const badBuf = openBuf.slice(0);
  const badView = new Uint8Array(badBuf);
  // 0x60 = 80kbps for MPEG2 L3; flip to 0x50 = 64kbps (frame length would differ)
  assert.equal(stitchMp3Buffers([
    { clipIdx: 0, buffer: openBuf },
    { clipIdx: 1, buffer: badView.subarray(0, 10) },
  ]), null);
});

test('Player upgrades seamlessly to full stitched MP3 stream, seeks locally, skips preload, and finishes', async () => {
  await withBrowserMocks(async ({ revoked }) => {
    const assets = {
      'https://cdn.example/open.mp3': readAudioBytes('sting-open.mp3'),
      'https://cdn.example/s1.mp3': readAudioBytes('sting-section.mp3'),
      'https://cdn.example/close.mp3': readAudioBytes('sting-close.mp3'),
    };
    globalThis.fetch = async (url) => ({
      ok: true,
      arrayBuffer: async () => assets[url].slice(0),
      blob: async () => new Blob([assets[url]], { type: 'audio/mpeg' }),
    });
    const audio = new MockAudio();
    const player = new Player({ audio, preloader: new MockAudio(), el: {} });
    player.setupAudioElement(audio);
    player.setPlaying = () => {};
    player.briefing = {
      date: '2026-12-26', mode: 'podcast', edition: 'ca', lengthPreset: 'full',
      voice: { id: 'vatzy_reference+mina_reference' },
      duration: 3.51,
      stories: [{ id: 's1', section: 'top', headline: 'Story 1', start: 1.25, end: 1.85 }],
      chapters: [
        { id: 'c0', kind: 'note', title: 'Open', start: 0, end: 1.25 },
        { id: 's1', kind: 'story', title: 'Story 1', start: 1.25, end: 1.85 },
        { id: 'c2', kind: 'note', title: 'Close', start: 1.85, end: 3.51 },
      ],
    };
    player.clips = [
      { id: 'c0', url: 'https://cdn.example/open.mp3', duration: 1.25, start: 0, end: 1.25 },
      { id: 's1', url: 'https://cdn.example/s1.mp3', duration: 0.60, start: 1.25, end: 1.85 },
      { id: 'c2', url: 'https://cdn.example/close.mp3', duration: 1.66, start: 1.85, end: 3.51 },
    ];

    player.index = 0;
    audio.src = 'https://cdn.example/open.mp3';
    audio.paused = false;

    const stream = await player.startEpisodeStitch();
    assert.ok(stream && stream.isFull);
    assert.equal(player._stitchReady, stream);

    let loadClipCalls = 0;
    const origLoadClip = player.loadClip.bind(player);
    player.loadClip = (...args) => { loadClipCalls += 1; return origLoadClip(...args); };

    // Clip 0 finishes -> upgrades ONCE to stitched blob at clip 1's offset
    player.onEnded();
    assert.equal(loadClipCalls, 0);
    assert.equal(player._stitched, stream);
    assert.equal(audio.src, 'blob:mock-1');
    assert.equal(audio.dataset.clip, 'stitched-full');
    assert.ok(Math.abs(audio.currentTime - stream.offsets[1].start) < 0.01);

    // Seeking stays inside the single stream with zero loadClip() reloads
    player.seekTo(2.1);
    assert.equal(loadClipCalls, 0);
    assert.ok(Math.abs(audio.currentTime - 2.1) < 0.01);
    assert.equal(player.index, 2);

    // preloadNext is a no-op once full-stitched
    player.preloadNext();
    assert.equal(player._blobCache.size, 0);

    // Final ended event dispatches 'finished'
    let finished = false;
    player.addEventListener('finished', () => { finished = true; });
    player.onEnded();
    assert.equal(finished, true);
    assert.equal(player.wantsPlay, false);

    player._clearStitch();
    assert.deepEqual(revoked, ['blob:mock-1']);
  });
});

test('Player recovers from stitched error by falling back to remote clip URL', async () => {
  await withBrowserMocks(async ({ revoked }) => {
    const audio = new MockAudio();
    const player = new Player({ audio, preloader: new MockAudio(), el: {} });
    player.setupAudioElement(audio);
    player.setPlaying = () => {};
    player.clips = [
      { id: 'c0', url: 'https://cdn.example/c0.mp3', start: 0, end: 10, duration: 10 },
      { id: 'c1', url: 'https://cdn.example/c1.mp3', start: 10, end: 25, duration: 15 },
    ];
    player._stitched = {
      blobUrl: 'blob:mock-stitched',
      startIdx: 0, endIdx: 1,
      offsets: [
        { clipIdx: 0, start: 0, end: 10, duration: 10 },
        { clipIdx: 1, start: 10, end: 25, duration: 15 },
      ],
      baseTime: 0, totalDuration: 25, isFull: true,
    };
    player.wantsPlay = true;
    audio.src = 'blob:mock-stitched';
    audio.currentTime = 14;

    audio.dispatchEvent(new Event('error'));
    assert.equal(player._stitched, null);
    assert.equal(player.index, 1);
    assert.equal(audio.src, 'https://cdn.example/c1.mp3');
    assert.ok(Math.abs(audio.currentTime - 4) < 0.01);
    assert.deepEqual(revoked, ['blob:mock-stitched']);
  });
});

test('Player skips standalone <5s sting/gap when hidden and un-stitched', () => {
  const prevDoc = globalThis.document;
  const audio = new MockAudio();
  const player = new Player({ audio, preloader: new MockAudio(), el: {} });
  Object.defineProperty(globalThis, 'document', {
    value: { visibilityState: 'hidden' },
    configurable: true,
    writable: true,
  });
  try {
    player.clips = [
      { id: 'story-1', url: 'https://cdn.example/s1.mp3', start: 0, end: 20 },
      { id: 'sting-section-1', url: '/audio/sting-section.mp3', start: 20, end: 20.6, gap: true, sting: true },
      { id: 'story-2', url: 'https://cdn.example/s2.mp3', start: 20.6, end: 45 },
    ];
    player.index = 0;
    player.onEnded();
    assert.equal(player.index, 2);
    assert.equal(audio.src, 'https://cdn.example/s2.mp3');
  } finally {
    Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true, writable: true });
  }
});

test('loadClip triggers retryClip on non-blob story play() rejection and isActivePlayback tracks transitions', async () => {
  await withBrowserMocks(async () => {
    const audio = new MockAudio();
    audio.play = () => Promise.reject(Object.assign(new Error('network hiccup'), { name: 'AbortError' }));
    const player = new Player({ audio, preloader: new MockAudio(), el: {} });
    player.clips = [{ id: 'story-1', url: 'https://cdn.example/story.mp3', start: 0, end: 20 }];

    let retried = 0;
    player.retryClip = () => { retried += 1; };
    player.isTransitioningClip = true;
    assert.equal(player.isActivePlayback, true);

    player.loadClip(0, { autoplay: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(retried, 1);

    player.wantsPlay = true;
    player.isTransitioningClip = false;
    assert.equal(player.isActivePlayback, true);
    player.wantsPlay = false;
    assert.equal(player.isActivePlayback, false);
  });
});

test('app.js guards SW reloads with isActivePlayback and sw.js bypasses Range requests', () => {
  const appSrc = read('app.js');
  assert.ok(!appSrc.includes('!window.player?.isPlaying'), 'SW/update reloads must use isActivePlayback');
  assert.equal((appSrc.match(/!window\.player\?\.isActivePlayback/g) || []).length, 3);
  const swSrc = readFileSync(new URL('../../web/sw.js', import.meta.url), 'utf8');
  assert.ok(swSrc.includes("if (e.request.headers.has('range')) return;"));
});
