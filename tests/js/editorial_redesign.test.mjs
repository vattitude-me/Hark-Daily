import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';

const readNet = () => readFileSync(new URL('../../web/js/network.js', import.meta.url));

test('Static HTML/JS/CSS field-mapping audit covers all referenced DOM IDs and new Jump to a section selectors', () => {
  const html = readFileSync(resolve('web/index.html'), 'utf8');
  const css = readFileSync(resolve('web/css/styles.css'), 'utf8');
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

  // Verify every active redesign, player, and Jump to a section DOM ID exists in web/index.html
  const requiredIds = [
    'appCanvas', 'ambientStoryBackdrop', 'editorialHeroStage', 'cleanShell', 'cleanTopbar',
    'openMenuBtn', 'openAllStoriesBtn', 'openAllStoriesLabel',
    'cleanDesktopEditionPill', 'cleanDesktopEditionName', 'cleanDesktopEditionDate',
    'desktopAccountBtn',
    'cleanDeckWrap', 'cleanCardStackBg', 'cleanCardStackBg2', 'cleanPlayerCard',
    'playerCoverWrap', 'playerCoverImg', 'playerCoverFallback', 'playerNowVoicingBadge', 'playerCoverBadgeText',
    'cleanCatBadge', 'cleanFormatBadge', 'cleanSourceTitle', 'cleanSourceLink', 'cleanSourceLinkName', 'cleanStoryCounter',
    'cleanBookmarkBtn', 'cleanReportBtn', 'cleanShareBtn', 'cleanStoryHeadline',
    'cleanDeeperDetails', 'cleanLiveVoiceBars', 'cleanLiveSpeaker', 'cleanLiveCaption',
    'cleanDeeperToggleLabel', 'cleanDeeperSource', 'cleanDeeperCloseBtn',
    'transcriptBody', 'transcriptText', 'cleanDeeperSection', 'cleanDeeperList', 'cleanInlinePoll',
    'cleanCurTime', 'cleanDurTime', 'cleanWaveformWrap', 'cleanWaveBars', 'cleanScrubberRow',
    'cleanLengthBar', 'cleanLengthCycleBtn', 'cleanRestartBtn', 'cleanPrevBtn', 'cleanPlayBtn', 'cleanNextBtn',
    'cleanSpeedBtn', 'cleanSpeedVal', 'cleanGeneratedPeriod', 'cleanStreakBadge', 'cleanCatchUpPill',
    'allStoriesSheet', 'allStoriesSub', 'toggleStoriesSearchBtn', 'closeAllStoriesBtn',
    'allStoriesProgressFill', 'cleanStoriesSearchWrap', 'cleanStoriesSearch',
    'allStoriesTabs', 'savedStoriesCount', 'allStoriesTodayPane', 'allStoriesSavedPane', 'allStoriesCatchUpPane',
    'cleanTopicGrid', 'clearTopicFilterBtn', 'cleanSkipHint', 'cleanStoriesList', 'cleanSavedList', 'startCatchUpBtn',
  ];
  const missing = requiredIds.filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], `Required redesign DOM IDs missing from web/index.html: ${missing.join(', ')}`);

  // Exact neutral placeholder contracts
  assert.ok(html.includes('<span id="cleanCurTime">0:00</span>'));
  assert.ok(html.includes('<span id="cleanDurTime">--:--</span>'));
  assert.ok(html.includes('Jump to a section'));
  assert.ok(html.includes('id="toggleStoriesSearchBtn"'));
  assert.ok(html.includes('id="allStoriesProgressFill"'));
  assert.ok(html.includes('id="cleanStoriesSearchWrap"'));
  assert.ok(!html.includes('id="desktopEditionBtn"'), 'Redundant desktop Edition button must be removed');
  assert.ok(html.includes('id="clearTopicFilterBtn"'));

  // Balanced CSS braces + new Jump to a section selectors + legacy specificity overrides
  let balance = 0;
  for (const ch of css) {
    if (ch === '{') balance += 1;
    else if (ch === '}') balance -= 1;
    assert.ok(balance >= 0, 'Premature closing brace in styles.css');
  }
  assert.equal(balance, 0, 'Unbalanced braces in styles.css');

  for (const selector of [
    '.clean-stories-progress-fill',
    '.clean-topic-pill',
    '.clean-section-group',
    '.clean-play-section-btn',
    '.clean-story-thumb',
    '.clean-now-playing-label',
    '.clean-play-circle.glass-play-btn .clean-play-icon',
    '.clean-cover-share-btn.clean-cover-action-btn.is-saved svg',
    '.clean-scrubber-btn.clean-speed-btn',
  ]) {
    assert.ok(css.includes(selector), `Missing required CSS selector: ${selector}`);
  }
  assert.match(css, /\.ambient-story-backdrop\.has-image\s*\{[^}]*filter:\s*blur\(/, 'Ambient backdrop must apply blurred color bleed');
  assert.match(css, /\.editorial-hero-stage\s*\{[^}]*height:\s*57dvh/, 'Hero stage must span top region down to metadata row');
  assert.match(css, /\.editorial-hero-stage\s*\{[^}]*mask-image:/, 'Hero stage must dissolve smoothly into blurred lower backdrop');
});

test('Player.tick() and setupCleanWaveform() map story fields, dialogue turns, Mina highlight, progress bar, and specials accurately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'editorial-player-'));
  writeFileSync(join(dir, 'network.js'), readNet());
  writeFileSync(join(dir, 'config.mjs'), "export const SUPABASE_URL = 'https://x'; export const SUPABASE_PUBLISHABLE_KEY = 'k';");
  writeFileSync(join(dir, 'api.mjs'), readFileSync(resolve('web/js/api.js'), 'utf8').replace("'../config.js'", "'./config.mjs'"));
  writeFileSync(join(dir, 'storypack.mjs'), readFileSync(resolve('web/js/storypack.js'), 'utf8').replace("'./api.js'", "'./api.mjs'").replace("'../config.js'", "'./config.mjs'"));
  writeFileSync(join(dir, 'player.mjs'), readFileSync(resolve('web/js/player.js'), 'utf8').replace("'./api.js'", "'./api.mjs'").replace("'./storypack.js'", "'./storypack.mjs'"));
  const { Player, sectionDisplayName } = await import(join(dir, 'player.mjs'));

  class MockClassList {
    constructor() { this.set = new Set(); }
    add(...cls) { cls.forEach((c) => this.set.add(c)); }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); }
    toggle(c, force) {
      const next = force === undefined ? !this.set.has(c) : Boolean(force);
      if (next) this.set.add(c); else this.set.delete(c);
      return next;
    }
    contains(c) { return this.set.has(c); }
  }

  class MockEl {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.textContent = '';
      this.className = '';
      this.dataset = {};
      this.style = { setProperty(k, v) { this[k] = v; } };
      this.attributes = {};
      this.children = [];
      this.classList = new MockClassList();
      this.scrollTop = 0;
      this.scrollHeight = 100;
      this.clientHeight = 100;
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k]; }
    replaceChildren(...kids) { this.children = kids.filter(Boolean); }
    appendChild(child) { this.children.push(child); return child; }
    append(...kids) { this.children.push(...kids.filter(Boolean)); }
    addEventListener() {}
    querySelectorAll(sel) {
      if (sel === '.w') return this.children;
      return [];
    }
    scrollTo() {}
    getBoundingClientRect() { return { top: 0, left: 0, width: 320, height: 100 }; }
  }

  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, new MockEl());
    return els.get(id);
  };
  for (const id of [
    'cleanWaveBars', 'allStoriesProgressFill', 'cleanCurTime', 'cleanDurTime',
    'transcript', 'transcriptText', 'transcriptBody', 'playerCoverImg',
    'playerCoverFallback', 'ambientStoryBackdrop', 'editorialHeroStage', 'playerCoverBadgeText',
    'cleanLiveSpeaker', 'cleanLiveVoiceBars', 'cleanLiveCaption', 'cleanDeeperSource',
    'cleanCatBadge', 'cleanFormatBadge', 'cleanDeeperDetails', 'cleanSourceTitle',
    'cleanStoryCounter', 'cleanDeckWrap', 'cleanStoryHeadline', 'cleanGeneratedPeriod',
    'cleanShareBtn', 'cleanReportBtn', 'cleanSourceLink', 'cleanSourceLinkName',
    'rearCoverImg', 'rearCatBadge', 'rearSourceTitle', 'rearStoryCounter',
    'rearStoryHeadline', 'rearSnippet',
  ]) {
    getEl(id);
  }

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNode = globalThis.Node;
  globalThis.Node = MockEl;
  globalThis.document = {
    body: new MockEl('body'),
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    getElementById: (id) => els.get(id) || null,
    querySelector: () => null,
    createElement: (tag) => new MockEl(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    querySelectorAll: (sel) => (sel === '#cleanWaveBars .clean-wave-bar' ? getEl('cleanWaveBars').children : []),
  };
  globalThis.window = { HarkNative: null, addEventListener() {}, removeEventListener() {} };

  try {
    const audio = Object.assign(new EventTarget(), {
      dataset: {}, src: '', currentTime: 0, duration: 100, paused: false, ended: false, readyState: 4,
      volume: 1, muted: false, playbackRate: 1,
      play() { this.paused = false; return Promise.resolve(); },
      pause() { this.paused = true; },
      load() {},
      removeAttribute() { this.src = ''; },
    });

    const player = new Player({ audio, preloader: audio, el: {} });
    const stories = [
      {
        id: 'top-1',
        section: 'top_us',
        headline: 'India boosts domestic chilli cultivation',
        source: 'DD News · Morning',
        url: 'https://ddnews.gov.in/story-1',
        image: 'https://cdn.example.com/chilli.jpg',
        script: '[Vatzy] Here is the big agricultural push today.\n[Mina] And growers say margins are already climbing.',
        marks: [
          { start: 0, end: 20 },
          { start: 20, end: 44 },
        ],
        start: 0,
        end: 44,
        duration: 44,
      },
      {
        id: 'markets-1',
        section: 'markets_in',
        headline: 'Markets rally on easing inflation outlook',
        source: 'Reuters',
        url: 'https://reuters.com/story-2',
        image: 'https://cdn.example.com/markets.jpg',
        script: '[Vatzy] Stocks climbed sharply at the open.',
        start: 44,
        end: 80,
        duration: 36,
      },
    ];
    const chapters = [
      { id: 'top-1', kind: 'story', section: 'top_us', title: stories[0].headline, start: 0, end: 44 },
      { id: 'markets-1', kind: 'story', section: 'markets_in', title: stories[1].headline, start: 44, end: 80 },
      { id: 'pod_weekend_rewind_ca', kind: 'note', section: null, title: 'Weekend Rewind', text: '[Vatzy] Quick look back at the week.', audio_path: 'p/rewind.mp3', start: 80, end: 100 },
    ];
    player.briefing = {
      date: '2026-12-27',
      edition: 'us',
      mode: 'podcast',
      title: 'Hark Daily',
      duration: 100,
      stories,
      sections: [
        { key: 'top_us', logicalKey: 'top', title: 'Top stories' },
        { key: 'markets_in', logicalKey: 'markets', title: 'Markets' },
      ],
      chapters,
    };
    player.chapters = chapters;
    player.clips = chapters.map((c) => ({ ...c, url: `https://x/${c.id}.mp3` }));

    player.setupCleanWaveform();
    assert.equal(getEl('cleanWaveBars').children.length, 48, 'setupCleanWaveform must create 48 bars');

    // 1. Vatzy's turn inside Story 1
    player.index = 0;
    audio.currentTime = 10;
    player.tick();

    assert.equal(getEl('cleanStoryHeadline').textContent, stories[0].headline);
    assert.equal(getEl('cleanCatBadge').textContent, 'TOP STORIES');
    assert.ok(!getEl('cleanCatBadge').textContent.includes('_'), 'Category badge must never expose raw underscores');
    assert.equal(getEl('rearCatBadge').textContent, 'MARKETS');
    assert.ok(!getEl('rearCatBadge').textContent.includes('_'), 'Rear category badge must never expose raw underscores');
    assert.equal(sectionDisplayName('politics_us'), 'Politics');
    assert.equal(sectionDisplayName('sports_in'), 'Sports');
    assert.equal(getEl('cleanSourceTitle').textContent, 'DD News');
    assert.equal(getEl('cleanSourceLink').href, 'https://ddnews.gov.in/story-1');
    assert.equal(getEl('cleanSourceLinkName').textContent, 'Read');
    assert.equal(getEl('cleanStoryCounter').textContent, '1/2');
    assert.equal(getEl('cleanLiveSpeaker').textContent, 'Vatzy');
    assert.equal(getEl('cleanLiveVoiceBars').classList.contains('is-mina'), false);
    assert.ok(getEl('cleanLiveCaption').textContent.includes('big agricultural push'));
    assert.ok(!getEl('cleanLiveCaption').textContent.includes('[Vatzy]'));
    assert.equal(getEl('cleanDeeperSource').textContent, 'DD News');
    assert.ok(getEl('ambientStoryBackdrop').style.backgroundImage.includes('chilli.jpg'));
    assert.ok(getEl('editorialHeroStage').style.backgroundImage.includes('chilli.jpg'));
    assert.equal(getEl('allStoriesProgressFill').style.width, '10.0%');
    assert.ok(getEl('cleanWaveBars').children.some((b) => b.classList.contains('active')));
    assert.ok(getEl('cleanWaveBars').children.some((b) => b.classList.contains('head')));

    // 2. Mina's turn inside Story 1
    audio.currentTime = 28;
    player.tick();
    assert.equal(getEl('cleanLiveSpeaker').textContent, 'Mina');
    assert.equal(getEl('cleanLiveVoiceBars').classList.contains('is-mina'), true);
    assert.ok(getEl('cleanLiveCaption').textContent.includes('margins are already climbing'));
    assert.equal(getEl('allStoriesProgressFill').style.width, '28.0%');

    // 3. Weekend Rewind closing special
    player.index = 2;
    audio.currentTime = 5;
    player.tick();
    assert.equal(getEl('cleanCatBadge').textContent, 'REWIND');
    assert.equal(getEl('cleanStoryCounter').textContent, 'Rewind');
    const shareTarget = player.shareTargetFor(chapters[2], null);
    assert.equal(shareTarget.id, 'pod_weekend_rewind_ca');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.Node = prevNode;
  }
});
