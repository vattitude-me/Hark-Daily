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
const { Player } = await import(join(dir, 'player.mjs'));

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
