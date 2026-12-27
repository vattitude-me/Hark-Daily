import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'engagement-'));
writeFileSync(join(dir, 'network.js'), readFileSync(new URL('../../web/js/network.js', import.meta.url)));
writeFileSync(join(dir, 'engagement.mjs'), readFileSync(new URL('../../web/js/engagement.js', import.meta.url)));
writeFileSync(join(dir, 'config.mjs'), readFileSync(new URL('../../web/config.js', import.meta.url)));
writeFileSync(
  join(dir, 'storypack.mjs'),
  readFileSync(new URL('../../web/js/storypack.js', import.meta.url), 'utf8')
    .replace("'./api.js'", "'./api.mjs'")
    .replace("'../config.js'", "'./config.mjs'"),
);
writeFileSync(join(dir, 'api.mjs'), `export const SECTIONS = {
  top: { title: 'Top stories' }, top_us: { title: 'Top stories' }, top_in: { title: 'Top stories' },
  markets: { title: 'Markets' }, ai: { title: 'AI' }, tech: { title: 'Tech' },
  politics: { title: 'Politics' }, entertainment: { title: 'Entertainment' },
  science: { title: 'Science' }, sports: { title: 'Sports' },
};
export const voiceName = (v) => v;
export const fmtTime = (s) => String(Math.floor(s || 0));
export const h = (tag, attrs, ...children) => ({ tag, attrs, children });
export const store = { get: (_k, d) => d, set: () => {} };`);

const {
  buildFallbackPoll,
  buildSpeedCheckQuiz,
  computeStreak,
  dismissTopicSkipSuggestion,
  getSavedStories,
  getTopicSkipSuggestion,
  mergeLocalVote,
  missedDayCount,
  recordListenDay,
  recordTopicSkip,
  resolveDeeperPoints,
  toggleSavedStory,
} = await import(join(dir, 'engagement.mjs'));
const { applyDurationBudget, buildBriefing, buildCatchUpBriefing } = await import(join(dir, 'storypack.mjs'));
writeFileSync(
  join(dir, 'player.mjs'),
  readFileSync(new URL('../../web/js/player.js', import.meta.url), 'utf8')
    .replace("'./api.js'", "'./api.mjs'")
    .replace("'./storypack.js'", "'./storypack.mjs'"),
);
const { Player } = await import(join(dir, 'player.mjs'));
const { resolveSupabaseConfig } = await import(join(dir, 'config.mjs'));

function makeMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

test('applyDurationBudget and buildBriefing support short/medium/full presets, stings, and specials', () => {
  const voice = 'vatzy_reference+mina_reference';
  const rows = [];
  for (const sec of ['top', 'markets', 'ai', 'tech', 'politics', 'sports']) {
    for (let r = 1; r <= 3; r += 1) {
      rows.push({
        date: '2026-12-26', section: sec, rank: r, voice,
        title: `${sec} story ${r}`, url: `https://example.com/${sec}/${r}`, source: 'CBC',
        script: '[Vatzy] Lead fact. [Mina] Follow-up detail.', duration: 45,
        audio_path: `stories/2026-12-26/${sec}-${r}-vatzy_reference__mina_reference.mp3`,
        story_format: sec === 'top' && r === 1 ? 'deep_dive' : (sec === 'ai' && r === 1 ? 'pushback_debate' : null),
        deeper: sec === 'top' && r === 1 ? [{ label: 'Why it matters', text: 'Big shift.' }] : null,
      });
    }
  }
  const pod = [
    { hosts: voice, clip_key: 'podcast_ready', text: 'ok', duration: 0, audio_path: 'p/r.mp3' },
    { hosts: voice, clip_key: 'pod_open_ca_1', text: 'open', duration: 10, audio_path: 'p/open.mp3' },
    { hosts: voice, clip_key: 'pod_bridge_ai', text: 'Over in AI.', duration: 4, audio_path: 'p/ai.mp3' },
    { hosts: voice, clip_key: 'pod_weekend_rewind_ca', text: 'rewind', duration: 18, audio_path: 'p/rewind.mp3' },
    { hosts: voice, clip_key: 'pod_closer_special', text: 'special', duration: 12, audio_path: 'p/spec.mp3' },
    { hosts: voice, clip_key: 'pod_close_1', text: 'close', duration: 8, audio_path: 'p/close.mp3' },
  ];

  const shortSlice = applyDurationBudget(rows, 'short');
  assert.ok(shortSlice.length >= 3 && shortSlice.length <= 5);
  const mediumSlice = applyDurationBudget(rows, 'medium');
  assert.ok(mediumSlice.length > shortSlice.length && mediumSlice.length <= 11);

  const bFull = buildBriefing(rows, {}, {
    date: '2026-12-26', voice, mode: 'podcast', podcastClips: pod, edition: 'ca',
    lengthPreset: 'full', stings: true, dailyPoll: { question: 'Q?', options: ['A', 'B', 'C'] },
  });
  assert.equal(bFull.stories[0].story_format, 'deep_dive');
  assert.deepEqual(bFull.stories[0].deeper, [{ label: 'Why it matters', text: 'Big shift.' }]);
  assert.equal(bFull.daily_poll.question, 'Q?');
  assert.ok(bFull.clips[0].sting && bFull.clips[0].id.startsWith('sting-open'));
  assert.ok(bFull.clips.at(-1).sting && bFull.clips.at(-1).id.startsWith('sting-close'));
  const nonGapIds = bFull.clips.filter((c) => !c.gap).map((c) => c.id);
  assert.ok(nonGapIds.indexOf('pod_weekend_rewind_ca') < nonGapIds.indexOf('pod_close_1'));
  assert.ok(nonGapIds.indexOf('pod_closer_special') < nonGapIds.indexOf('pod_close_1'));
  assert.ok(bFull.clips.every((c, i, a) => i === 0 || Math.abs(c.start - a[i - 1].end) < 0.02));

  // Short preset skips bonus/rewind/section stings to stay snappy
  const bShort = buildBriefing(rows, {}, {
    date: '2026-12-26', voice, mode: 'podcast', podcastClips: pod, edition: 'ca',
    lengthPreset: 'short', stings: true,
  });
  assert.ok(bShort.stories.length <= 5);
  assert.ok(!bShort.clips.some((c) => c.id === 'pod_closer_special' || c.id === 'pod_weekend_rewind_ca'));
});

test('buildCatchUpBriefing stitches #1 top stories across recent days', () => {
  const voice = 'vatzy_reference+mina_reference';
  const packs = [
    { date: '2026-12-24', rows: [{ section: 'top', rank: 1, voice, title: 'Day 1', duration: 30, audio_path: 's/d1-aaaa1111.mp3' }] },
    { date: '2026-12-25', rows: [{ section: 'top', rank: 1, voice, title: 'Day 2', duration: 35, audio_path: 's/d2-bbbb2222.mp3' }] },
    { date: '2026-12-26', rows: [{ section: 'top', rank: 1, voice, title: 'Day 3', duration: 40, audio_path: 's/d3-cccc3333.mp3' }] },
  ];
  const b = buildCatchUpBriefing(packs, 'ca');
  assert.equal(b.mode, 'catchup');
  assert.equal(b.stories.length, 3);
  assert.deepEqual(b.stories.map((s) => s.headline), ['Day 1', 'Day 2', 'Day 3']);
  assert.ok(b.clips.every((c, i, a) => i === 0 || Math.abs(c.start - a[i - 1].end) < 0.02));
});

test('streak, missed days, polls, deeper bullets, speed check quiz, bookmarks, and skip hints', () => {
  const ls = makeMemoryStorage();
  recordListenDay(ls, '2026-12-24', 5);
  recordListenDay(ls, '2026-12-25', 6);
  const map = recordListenDay(ls, '2026-12-26', 4);
  const st = computeStreak(map, '2026-12-26');
  assert.equal(st.streak, 3);
  assert.equal(st.listenedToday, true);
  assert.equal(st.weekStories, 15);
  assert.equal(missedDayCount('2026-12-23', '2026-12-26'), 3);

  const brief = {
    stories: [
      { id: '1', key: 'k1', section: 'top', headline: 'Central bank holds rate steady', source: 'CBC News', summary: 'Rates stay unchanged for now. Analysts expect cautious moves ahead.' },
      { id: '2', key: 'k2', section: 'ai', headline: 'OpenAI releases faster audio model', source: 'TechCrunch', story_format: 'pushback_debate', summary: 'Lower latency enables live voice apps.' },
      { id: '3', key: 'k3', section: 'sports', headline: 'Canada advances to semifinals', source: 'TSN', summary: 'Strong second half sealed the win.' },
    ],
  };
  const poll = buildFallbackPoll(brief);
  assert.equal(poll.story_id, '2'); // prefers pushback_debate story
  const v1 = mergeLocalVote(ls, '2026-12-26', 'ca', poll, 0);
  assert.deepEqual(v1.totals, [1, 0, 0]);
  const v2 = mergeLocalVote(ls, '2026-12-26', 'ca', poll, 2);
  assert.deepEqual(v2.totals, [0, 0, 1]);

  assert.deepEqual(resolveDeeperPoints({
    ...brief.stories[0],
    script: '[Vatzy] Central bank holds rate steady. Analysts expect cautious moves ahead.',
  }), []);
  const filteredPts = resolveDeeperPoints({
    script: '[Vatzy] Revolutionaries laid siege to Fort Cumberland in November 1776. [Mina] How close did they come?',
    deeper: [
      { label: 'Echo', text: 'Revolutionaries laid siege to Fort Cumberland in November 1776.' },
      { label: 'Question', text: 'How close did attackers come to capturing Fort Cumberland?' },
      { label: 'Background', text: 'British warships arrived from Halifax carrying reinforcements across the Bay of Fundy.' },
      { label: 'By the numbers', text: 'Loyalist refugees tripled the Maritime population across coastal towns during the 1780s.' },
    ],
  });
  assert.deepEqual(filteredPts.map((p) => p.label), ['Background', 'By the numbers']);
  const quiz = buildSpeedCheckQuiz(brief);
  assert.equal(quiz.length, 3);
  assert.ok(quiz.every((q) => q.options.length === 3 && q.answerIdx >= 0 && q.answerIdx < 3));

  for (let i = 0; i < 35; i += 1) {
    toggleSavedStory(ls, { key: `sk-${i}`, id: `id-${i}`, headline: `Headline ${i}` });
  }
  assert.equal(getSavedStories(ls).length, 30); // capped at 30
  const removed = toggleSavedStory(ls, { key: 'sk-34' });
  assert.equal(removed.saved, false);

  for (let i = 0; i < 5; i += 1) recordTopicSkip(ls, 'sports_us');
  const sug = getTopicSkipSuggestion(ls);
  assert.equal(sug.section, 'sports');
  assert.equal(sug.count, 5);
  dismissTopicSkipSuggestion(ls, 'sports');
  assert.equal(getTopicSkipSuggestion(ls), null);
});

test('config.js honors ?env=prod override without changing default preprod routing', () => {
  const preprod = resolveSupabaseConfig({ hostname: 'localhost', env: {}, search: '' });
  assert.equal(preprod.isPreprod, true);
  const prodOverride = resolveSupabaseConfig({ hostname: 'localhost', env: {}, search: '?env=prod' });
  assert.equal(prodOverride.isPreprod, false);
  assert.equal(prodOverride.url, 'https://oohbmeffdncyzujmeqcz.supabase.co');
});

test('index.html and styles.css wire accessible engagement controls with balanced braces', () => {
  const html = readFileSync(resolve('web/index.html'), 'utf8');
  for (const id of [
    'cleanBookmarkBtn', 'cleanFormatBadge', 'cleanDeeperDetails', 'cleanDeeperList',
    'cleanInlinePoll', 'cleanLengthBar', 'cleanStreakBadge', 'cleanCatchUpPill',
    'allStoriesTabs', 'allStoriesSavedPane', 'allStoriesCatchUpPane', 'caughtUpDialog',
    'speedCheckDetails',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing #${id} in index.html`);
  }
  assert.ok(!html.includes('<dialog class="caught-up-dialog" id="caughtUpDialog" role="dialog"'));
  assert.ok(!html.includes('id="caughtUpDialog" closedby="any" aria-modal'));

  const css = readFileSync(resolve('web/css/styles.css'), 'utf8');
  let balance = 0;
  for (const ch of css) {
    if (ch === '{') balance += 1;
    else if (ch === '}') balance -= 1;
    assert.ok(balance >= 0, 'Premature closing brace in styles.css');
  }
  assert.equal(balance, 0, 'Unbalanced braces in styles.css');
  assert.match(css, /\.clean-deeper-body\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.clean-deeper-details\[open\]\s*\{[^}]*display:\s*flex/);
});

test('editorial obsidian glass redesign tokens, controls, and 48-bar waveform are wired', () => {
  const html = readFileSync(resolve('web/index.html'), 'utf8');
  const css = readFileSync(resolve('web/css/styles.css'), 'utf8');
  const playerJs = readFileSync(resolve('web/js/player.js'), 'utf8');

  assert.ok(html.includes('Fraunces') && html.includes('JetBrains+Mono'), 'index.html must load Fraunces and JetBrains Mono');
  for (const id of [
    'cleanLiveCaption', 'cleanLiveSpeaker', 'cleanLiveVoiceBars',
    'cleanDeeperSection', 'cleanDeeperToggleLabel', 'cleanDeeperCloseBtn',
    'cleanDesktopEditionPill', 'desktopEditionBtn', 'desktopAccountBtn',
    'cleanLengthCycleBtn', 'clearTopicFilterBtn',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing #${id} in index.html`);
  }
  for (const cls of ['.glass-layer-1', '.glass-layer-2', '.glass-sheet', '.glass-rail', '.glass-control', '.glass-play-btn']) {
    assert.ok(css.includes(cls), `Missing ${cls} in styles.css`);
  }
  assert.ok(css.includes('--font-display') && css.includes('--font-mono'), 'styles.css must define display and mono font tokens');

  const heightsMatch = playerJs.match(/setupCleanWaveform\(\)\s*\{[\s\S]*?const heights = \[([^\]]+)\]/);
  assert.ok(heightsMatch, 'setupCleanWaveform heights array must exist');
  const barCount = heightsMatch[1].split(',').filter((n) => n.trim().length > 0).length;
  assert.equal(barCount, 48, 'Waveform scrubber must render 48 acoustic bars');
});

test('closing specials have null section, survive short preset when targeted, never loop back on Next, and expose share metadata', () => {
  const voice = 'vatzy_reference+mina_reference';
  const rows = [
    { date: '2026-12-26', section: 'top', rank: 1, voice, title: 'Top 1', source: 'CBC', duration: 25, audio_path: 's/top-1-11111111.mp3' },
    { date: '2026-12-26', section: 'top', rank: 2, voice, title: 'Top 2', source: 'CBC', duration: 25, audio_path: 's/top-2-22222222.mp3' },
  ];
  const pod = [
    { hosts: voice, clip_key: 'podcast_ready', text: 'ok', duration: 0, audio_path: 'p/r.mp3' },
    { hosts: voice, clip_key: 'pod_open_ca_1', text: 'open', duration: 10, audio_path: 'p/open.mp3' },
    { hosts: voice, clip_key: 'pod_weekend_rewind_ca', text: '[Vatzy] Big week recap.', duration: 20, audio_path: 'p/rewind.mp3' },
    { hosts: voice, clip_key: 'pod_closer_special', text: '[Mina] Wildcard closer detail.', duration: 14, audio_path: 'p/bonus.mp3' },
    { hosts: voice, clip_key: 'pod_close_1', text: 'bye', duration: 8, audio_path: 'p/close.mp3' },
  ];

  const full = buildBriefing(rows, {}, { date: '2026-12-26', voice, mode: 'podcast', podcastClips: pod, edition: 'ca', lengthPreset: 'full', stings: false });
  const rewindCh = full.chapters.find((c) => c.id === 'pod_weekend_rewind_ca');
  const bonusCh = full.chapters.find((c) => c.id === 'pod_closer_special');
  assert.ok(rewindCh && bonusCh);
  assert.equal(rewindCh.section, null);
  assert.equal(bonusCh.section, null);
  assert.equal(rewindCh.audio_path, 'p/rewind.mp3');
  assert.equal(bonusCh.audio_path, 'p/bonus.mp3');

  // Targeted special still appears in 3-min short mode
  const shortTargeted = buildBriefing(rows, {}, {
    date: '2026-12-26', voice, mode: 'podcast', podcastClips: pod, edition: 'ca',
    lengthPreset: 'short', stings: false, targetStory: 'pod_closer_special',
  });
  assert.ok(shortTargeted.chapters.some((c) => c.id === 'pod_closer_special'));

  const audio = Object.assign(new EventTarget(), {
    dataset: {}, src: '', currentTime: 0, duration: 20, paused: true, ended: false, readyState: 4,
    volume: 1, muted: false, playbackRate: 1,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() {},
    removeAttribute() { this.src = ''; },
  });
  const player = new Player({ audio, preloader: audio, el: {} });
  player.briefing = full;
  player.chapters = full.chapters;
  player.clips = full.clips;

  const played = [];
  player.playChapter = (id) => {
    played.push(id);
    const ch = player.chapters.find((c) => c.id === id);
    const clipIdx = player.clips.findIndex((c) => c.id === id);
    player.index = clipIdx;
    audio.currentTime = 0;
    assert.ok(ch);
  };

  // Start at last story ('top-2') -> Rewind -> Bonus -> Sign-off -> stays at Sign-off
  player.playChapter('top-2');
  player.nextChapter();
  assert.equal(played.at(-1), 'pod_weekend_rewind_ca');
  player.nextChapter();
  assert.equal(played.at(-1), 'pod_closer_special');
  player.nextChapter();
  assert.equal(played.at(-1), 'pod_close_1');
  const countAtClose = played.length;
  player.nextChapter();
  assert.equal(played.length, countAtClose, 'Next on Sign-off must not loop back');

  // Prev walks cleanly backward: Sign-off -> Bonus -> Rewind -> top-2
  player.prevChapter();
  assert.equal(played.at(-1), 'pod_closer_special');
  player.prevChapter();
  assert.equal(played.at(-1), 'pod_weekend_rewind_ca');
  player.prevChapter();
  assert.equal(played.at(-1), 'top-2');

  // Special share target exposes clean metadata
  assert.equal(player.storyFor(bonusCh), null);
  const shareMeta = player.shareTargetFor(bonusCh, null);
  assert.equal(shareMeta.isSpecial, true);
  assert.equal(shareMeta.clip_key, 'pod_closer_special');
  assert.equal(shareMeta.section, 'bonus');
  assert.equal(shareMeta.summary, 'Wildcard closer detail.');
});
