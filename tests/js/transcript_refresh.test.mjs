import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'transcript-refresh-'));

function createMockElement(tag = 'div', id = '') {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    _text: '',
    children: [],
    src: '',
    href: '',
    scrollTop: 0,
    scrollHeight: 200,
    clientHeight: 200,
    style: {},
    dataset: {},
    get className() {
      return [...classes].join(' ');
    },
    set className(val) {
      classes.clear();
      for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c);
    },
    get textContent() {
      if (this.children.length) {
        return this.children.map((c) => (typeof c === 'string' ? c : c.textContent || '')).join('');
      }
      return this._text;
    },
    set textContent(val) {
      this.children = [];
      this._text = String(val ?? '');
    },
    classList: {
      toggle: (cls, force) => {
        const shouldAdd = force === undefined ? !classes.has(cls) : Boolean(force);
        if (shouldAdd) classes.add(cls);
        else classes.delete(cls);
        return shouldAdd;
      },
      add: (...clsList) => clsList.forEach((c) => classes.add(c)),
      remove: (...clsList) => clsList.forEach((c) => classes.delete(c)),
      contains: (cls) => classes.has(cls),
    },
    setAttribute: () => {},
    removeAttribute: (attr) => {
      if (attr === 'src') el.src = '';
    },
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 320, height: 200 }),
    scrollTo: () => {},
    replaceChildren: (...nodes) => {
      el._text = '';
      el.children = nodes.flat().map((n) => (typeof n === 'string' ? { textContent: n, classList: { toggle: () => {}, contains: () => false } } : n));
    },
    insertBefore: (node) => {
      el.children.push(node);
    },
    querySelectorAll: (selector) => {
      if (selector === '.w') {
        return el.children.filter((c) => c?.classList?.contains?.('w'));
      }
      return [];
    },
    querySelector: () => null,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: (ev) => {
      for (const fn of listeners.get(ev.type) || []) fn(ev);
      return true;
    },
  };
  return el;
}

function mockH(tag, attrs = {}, ...children) {
  const el = createMockElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
  }
  const flat = children.flat().filter((c) => c != null && c !== false);
  if (flat.length) {
    el.replaceChildren(...flat);
  }
  return el;
}

writeFileSync(join(dir, 'network.js'), readFileSync(new URL('../../web/js/network.js', import.meta.url)));
writeFileSync(
  join(dir, 'storypack.mjs'),
  readFileSync(new URL('../../web/js/storypack.js', import.meta.url), 'utf8')
    .replace("'./api.js'", "'./api.mjs'")
    .replace("'../config.js'", "'./config.mjs'"),
);
writeFileSync(
  join(dir, 'api.mjs'),
  `export const SECTIONS = { top: { title: 'Top stories' } };
  export const voiceName = (v) => v;
  export const fmtTime = (s) => String(Math.floor(s || 0));
  export const store = { get: (k, def) => (def !== undefined ? def : null), set: () => {} };
  export function h(tag, attrs = {}, ...children) {
    return globalThis.__mockH(tag, attrs, ...children);
  }`,
);
writeFileSync(
  join(dir, 'config.mjs'),
  "export const SUPABASE_URL = 'https://x'; export const SUPABASE_PUBLISHABLE_KEY = 'k'; export const FEATURES = { podcast: true, rapid: false };",
);
writeFileSync(
  join(dir, 'player.mjs'),
  readFileSync(new URL('../../web/js/player.js', import.meta.url), 'utf8')
    .replace("'./api.js'", "'./api.mjs'")
    .replace("'./storypack.js'", "'./storypack.mjs'"),
);

const { Player } = await import(join(dir, 'player.mjs'));

function createFakeAudio() {
  const listeners = new Map();
  return {
    paused: true,
    ended: false,
    currentTime: 0,
    duration: 25,
    playbackRate: 1,
    volume: 1,
    muted: false,
    readyState: 4,
    dataset: {},
    src: '',
    load: () => {},
    pause: function () { this.paused = true; },
    play: async function () { this.paused = false; },
    removeAttribute: function (attr) { if (attr === 'src') this.src = ''; },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
}

function setupEnv(t) {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevMediaMetadata = Object.getOwnPropertyDescriptor(globalThis, 'MediaMetadata');
  const prevMockH = globalThis.__mockH;

  globalThis.__mockH = mockH;
  const elements = new Map();
  const doc = {
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, createMockElement('div', id));
      return elements.get(id);
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: (tag) => createMockElement(tag),
    addEventListener: () => {},
    body: { classList: { toggle: () => {} } },
    visibilityState: 'visible',
  };

  class MockMediaMetadata {
    constructor(init) {
      Object.assign(this, init);
    }
  }

  const mediaSessionState = {
    metadata: null,
    playbackState: 'none',
    setActionHandler: () => {},
    setPositionState: () => {},
  };

  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'MediaMetadata', { value: MockMediaMetadata, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: { mediaSession: mediaSessionState }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { location: { origin: 'https://hark.vattitude.ca' }, trackEvent: () => {} },
    configurable: true,
    writable: true,
  });

  t.after(() => {
    globalThis.__mockH = prevMockH;
    const restore = (key, desc) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    };
    restore('window', prevWindow);
    restore('document', prevDocument);
    restore('navigator', prevNavigator);
    restore('MediaMetadata', prevMediaMetadata);
  });

  return { doc, elements };
}

function makePodcastBriefing(date, openText, openAudioUrl) {
  return {
    date,
    title: 'Your briefing · Podcast',
    mode: 'podcast',
    edition: 'ca',
    duration: 32,
    sections: [{ key: 'top', title: 'Top stories', count: 1 }],
    stories: [
      {
        id: 'top-1',
        section: 'top',
        source: 'CBC News · Top stories',
        headline: `Lead story on ${date}`,
        script: `[Matthew] Story text for ${date}.`,
        start: 12,
        end: 32,
      },
    ],
    chapters: [
      { id: 'pod_open_ca_1', kind: 'note', title: 'Good morning · Canada Briefing', text: openText, start: 0, end: 12 },
      { id: 'top-1', kind: 'story', title: `Lead story on ${date}`, start: 12, end: 32, section: 'top' },
    ],
    clips: [
      { id: 'pod_open_ca_1', url: openAudioUrl, duration: 12, start: 0, end: 12, note: true, banter: true },
      { id: 'top-1', url: `https://cdn/${date}/top1.mp3`, duration: 20, start: 12, end: 32, section: 'top' },
    ],
  };
}

test('Optimistic yesterday cache followed by today briefing immediately updates intro transcript text', (t) => {
  const { doc } = setupEnv(t);
  const player = new Player({ audio: createFakeAudio(), preloader: createFakeAudio() });

  const yesterday = makePodcastBriefing(
    '2026-11-30',
    '[Matthew] Yesterday Russian orbit intro.\n[Kelly] Yesterday second line.',
    'https://cdn/2026-11-30/pod_open_ca_1.mp3',
  );
  player.load(yesterday);

  const transText = doc.getElementById('transcriptText');
  assert.ok(transText.textContent.includes('Yesterday Russian orbit intro.'), 'initial cached intro renders');
  assert.equal(player.audio.src, 'https://cdn/2026-11-30/pod_open_ca_1.mp3');

  const today = makePodcastBriefing(
    '2026-12-01',
    '[Matthew] Air Canada surveillance pricing intro.\n[Kelly] Today second line.',
    'https://cdn/2026-12-01/pod_open_ca_1.mp3',
  );
  player.load(today);

  assert.ok(
    transText.textContent.includes('Air Canada surveillance pricing intro.'),
    `expected today intro transcript immediately after load(), got: ${transText.textContent}`,
  );
  assert.ok(
    !transText.textContent.includes('Yesterday Russian orbit intro.'),
    'yesterday intro text must be completely replaced',
  );
  assert.equal(player.audio.src, 'https://cdn/2026-12-01/pod_open_ca_1.mp3');
});

test('Same-day pull-to-refresh updates regenerated intro transcript text and paused clip URL', (t) => {
  const { doc } = setupEnv(t);
  const player = new Player({ audio: createFakeAudio(), preloader: createFakeAudio() });

  const v1 = makePodcastBriefing(
    '2026-12-01',
    '[Matthew] Initial intro text v1.\n[Kelly] Second line v1.',
    'https://cdn/2026-12-01/pod_open_ca_1-v1.mp3',
  );
  player.load(v1);
  const transText = doc.getElementById('transcriptText');
  assert.ok(transText.textContent.includes('Initial intro text v1.'));
  assert.equal(player.audio.src, 'https://cdn/2026-12-01/pod_open_ca_1-v1.mp3');

  const v2 = makePodcastBriefing(
    '2026-12-01',
    '[Matthew] Regenerated intro text v2.\n[Kelly] Second line v2.',
    'https://cdn/2026-12-01/pod_open_ca_1-v2.mp3',
  );
  player.load(v2);

  assert.ok(
    transText.textContent.includes('Regenerated intro text v2.'),
    `expected updated transcript on same-day reload, got: ${transText.textContent}`,
  );
  assert.ok(!transText.textContent.includes('Initial intro text v1.'));
  assert.equal(player.audio.src, 'https://cdn/2026-12-01/pod_open_ca_1-v2.mp3');
});

test('app.js avoids pinning today into selectedDate and refreshes stale briefings on foreground resume', () => {
  const appSrc = readFileSync(new URL('../../web/js/app.js', import.meta.url), 'utf8');

  assert.match(
    appSrc,
    /const explicitDate = targetInfo\.date \|\| urlParams\.get\('date'\) \|\| null;\s*const targetDate = explicitDate \|\| today;\s*state\.selectedDate = explicitDate;/,
    'start() must only pin state.selectedDate when an explicit date parameter was requested',
  );
  assert.match(
    appSrc,
    /state\.selectedDate = date === todayStr \? null : date;/,
    'selectDate() must unpin state.selectedDate when Today is selected',
  );
  assert.match(
    appSrc,
    /state\.selectedDate = pendingMenuDate === todayStr \? null : pendingMenuDate;/,
    'saveMenuChanges() must unpin state.selectedDate when Today is saved',
  );
  assert.match(
    appSrc,
    /if \(!state\.selectedDate && state\.briefing\?\.date && state\.briefing\.date !== getLocalDateInfo\(\)\.todayStr && !player\.isPlaying\)\s*\{\s*refreshBriefing\(\)\.catch\(\(\) => \{\}\);\s*\}/,
    'initAppLifecycle() must refresh previous-day briefings when resuming on a new day',
  );
});
