// Engagement helpers for Waves 1-3: duration mood presets, daily streaks, missed-day catch-up,
// community polls, Go Deeper context bullets, Speed Check quiz, saved stories, and topic skip affinity.

export const LENGTH_PRESETS = {
  short: { id: 'short', label: '3 min', targetSec: 210, maxStories: 5 },
  medium: { id: 'medium', label: '8 min', targetSec: 480, maxStories: 11 },
  full: { id: 'full', label: 'Full', targetSec: Infinity, maxStories: Infinity },
};

const LISTEN_KEY = 'hark-listen-history';
const SAVED_KEY = 'hark-saved-stories';
const SKIP_KEY = 'hark-topic-skips';
const VOTER_KEY = 'hark-poll-voter';
const POLL_CACHE_PREFIX = 'hark-poll-vote-';
const MAX_SAVED_DEFAULT = 30;
const SKIP_THRESHOLD = 5;

function readJson(storage, key, fallback) {
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJson(storage, key, value) {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

function isoToDayNumber(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(isoDate))) return null;
  const [y, m, d] = String(isoDate).split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

/**
 * Record listening activity for `dateStr` (YYYY-MM-DD) and return updated history map.
 * Map shape: `{ "YYYY-MM-DD": { stories: number, at: number } }`.
 */
export function recordListenDay(storage, dateStr, storyCountDelta = 0) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return {};
  const history = readJson(storage, LISTEN_KEY, {});
  const map = history && typeof history === 'object' && !Array.isArray(history) ? { ...history } : {};
  const prev = map[dateStr] && typeof map[dateStr] === 'object' ? map[dateStr] : { stories: 0, at: 0 };
  map[dateStr] = {
    stories: Math.max(0, Number(prev.stories || 0) + Math.max(0, Number(storyCountDelta || 0))),
    at: Date.now(),
  };
  // Retain up to 90 days of local listening history.
  const keys = Object.keys(map).sort();
  if (keys.length > 90) {
    for (const oldKey of keys.slice(0, keys.length - 90)) delete map[oldKey];
  }
  writeJson(storage, LISTEN_KEY, map);
  return map;
}

export function getListenHistory(storage) {
  const raw = readJson(storage, LISTEN_KEY, {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/**
 * Compute consecutive daily streak ending at `todayStr` (or yesterday so an early-morning
 * open before hitting play still reflects an active streak).
 */
export function computeStreak(daysMap, todayStr) {
  const map = daysMap && typeof daysMap === 'object' ? daysMap : {};
  const todayNum = isoToDayNumber(todayStr);
  const validDates = Object.keys(map).filter((k) => isoToDayNumber(k) !== null).sort();
  if (todayNum === null || !validDates.length) {
    return { streak: 0, totalDays: validDates.length, listenedToday: false, weekStories: 0, lastDate: validDates.at(-1) || null };
  }
  const dayNums = new Set(validDates.map((d) => isoToDayNumber(d)));
  const listenedToday = dayNums.has(todayNum);
  let cursor = listenedToday ? todayNum : (dayNums.has(todayNum - 1) ? todayNum - 1 : null);
  let streak = 0;
  if (cursor !== null) {
    while (dayNums.has(cursor)) {
      streak += 1;
      cursor -= 1;
    }
  }
  let weekStories = 0;
  for (const d of validDates) {
    const n = isoToDayNumber(d);
    if (n !== null && todayNum - n >= 0 && todayNum - n < 7) {
      weekStories += Math.max(0, Number(map[d]?.stories || 0));
    }
  }
  return {
    streak,
    totalDays: validDates.length,
    listenedToday,
    weekStories,
    lastDate: validDates.at(-1) || null,
  };
}

/**
 * Number of days elapsed between `lastActiveDate` and `todayStr`.
 * Returns 0 when unknown or same day.
 */
export function missedDayCount(lastActiveDate, todayStr) {
  const lastNum = isoToDayNumber(lastActiveDate);
  const todayNum = isoToDayNumber(todayStr);
  if (lastNum === null || todayNum === null) return 0;
  return Math.max(0, todayNum - lastNum);
}

/**
 * Stable anonymous device token used to deduplicate daily poll votes without requiring login.
 */
export function getVoterHash(storage) {
  if (storage) {
    try {
      const existing = storage.getItem(VOTER_KEY);
      if (existing && existing.length >= 12) return existing;
    } catch {}
  }
  let token = '';
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      token = `v_${crypto.randomUUID().replace(/-/g, '')}`;
    }
  } catch {}
  if (!token) {
    token = `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
  }
  if (storage) {
    try { storage.setItem(VOTER_KEY, token); } catch {}
  }
  return token;
}

/**
 * Derive a clean 3-option daily poll from the briefing's debate or #1 top story
 * whenever `briefing.daily_poll` is missing (e.g. before SQL migration or on archived packs).
 */
export function buildFallbackPoll(briefing) {
  const stories = Array.isArray(briefing?.stories) ? briefing.stories : [];
  if (!stories.length) return null;
  const target = stories.find((s) => s.story_format === 'pushback_debate')
    || stories.find((s) => (s.section || '').startsWith('top'))
    || stories[0];
  const rawTitle = String(target.headline || target.title || 'today’s lead story').trim();
  const short = rawTitle.length <= 78 ? rawTitle : `${rawTitle.slice(0, 75).replace(/\s+\S*$/, '').replace(/[.,:;!?]+$/, '')}...`;
  return {
    question: `What’s your take on: ${short}?`,
    options: ['Big deal', 'Overblown', 'Wait & see'],
    story_section: target.section || 'top',
    story_rank: target.rank || 1,
    story_id: target.id || null,
  };
}

export function getStoredPollVote(storage, date, edition) {
  if (!storage || !date) return null;
  const data = readJson(storage, `${POLL_CACHE_PREFIX}${date}:${edition || 'ca'}`, null);
  return (data && typeof data.optionIdx === 'number') ? data : null;
}

/**
 * Record an optimistic/local poll vote and return `{ totals, total, optionIdx }`.
 */
export function mergeLocalVote(storage, date, edition, poll, optionIdx, remoteResults = null) {
  const optCount = Math.max(2, Array.isArray(poll?.options) ? poll.options.length : 3);
  const clamped = Math.max(0, Math.min(optCount - 1, Number(optionIdx)));
  const prevVote = getStoredPollVote(storage, date, edition);
  let totals;
  if (remoteResults && Array.isArray(remoteResults.totals) && remoteResults.totals.length === optCount) {
    totals = remoteResults.totals.map((n) => Math.max(0, Number(n) || 0));
  } else {
    totals = Array(optCount).fill(0);
    if (prevVote && Array.isArray(prevVote.totals) && prevVote.totals.length === optCount) {
      totals = prevVote.totals.map((n) => Math.max(0, Number(n) || 0));
      if (prevVote.optionIdx >= 0 && prevVote.optionIdx < optCount && totals[prevVote.optionIdx] > 0) {
        totals[prevVote.optionIdx] -= 1;
      }
    }
    totals[clamped] += 1;
  }
  const total = totals.reduce((a, b) => a + b, 0);
  writeJson(storage, `${POLL_CACHE_PREFIX}${date}:${edition || 'ca'}`, {
    optionIdx: clamped,
    totals,
    total,
    at: Date.now(),
  });
  return { totals, total, optionIdx: clamped };
}

const DEEPER_STOP = new Set([
  'this', 'that', 'with', 'from', 'have', 'has', 'were', 'been', 'will', 'would', 'could', 'their',
  'there', 'which', 'about', 'after', 'before', 'into', 'over', 'than', 'then', 'they', 'them',
  'also', 'just', 'more', 'some', 'what', 'when', 'while', 'your', 'said', 'says',
]);

function deeperContentTokens(text) {
  const words = String(text || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  const out = new Set();
  for (const w of words) {
    if (w.length >= 4 && !DEEPER_STOP.has(w)) out.add(w);
  }
  return out;
}

function deeperOverlapRatio(text, refTokens) {
  if (!refTokens || !refTokens.size) return 0;
  const tokens = deeperContentTokens(text);
  if (!tokens.size) return 0;
  let shared = 0;
  for (const t of tokens) {
    if (refTokens.has(t)) shared += 1;
  }
  return shared / tokens.size;
}

/**
 * Resolve up to 3 genuinely NEW "Go Deeper" context bullets for a story card.
 * Only uses server-authored `story.deeper`, dropping questions, duplicates, and anything
 * that echoes what the hosts already spoke in `story.script`. Returns `[]` when empty.
 */
export function resolveDeeperPoints(story) {
  if (!story || !Array.isArray(story.deeper) || !story.deeper.length) return [];
  const spokenPlain = String(story.script || '')
    .replace(/\[[A-Za-z][A-Za-z0-9 &._-]{1,24}\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const spokenNorm = spokenPlain.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const spokenTokens = deeperContentTokens(spokenPlain);
  const out = [];
  const seenTokens = [];
  for (const item of story.deeper) {
    if (!item || !item.label || !item.text) continue;
    const label = String(item.label).trim();
    const text = String(item.text).trim();
    if (!label || !text || text.split(/\s+/).length < 4 || text.endsWith('?')) continue;
    if (spokenTokens.size > 0) {
      const bulletNorm = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (bulletNorm && spokenNorm.includes(bulletNorm)) continue;
      if (deeperOverlapRatio(text, spokenTokens) > 0.55) continue;
    }
    if (seenTokens.some((prev) => deeperOverlapRatio(text, prev) > 0.55)) continue;
    seenTokens.push(deeperContentTokens(text));
    out.push({ label, text });
    if (out.length >= 3) break;
  }
  return out;
}

const SECTION_LABELS = {
  top: 'Top Stories',
  markets: 'Markets',
  ai: 'AI',
  tech: 'Tech',
  politics: 'Politics',
  entertainment: 'Entertainment',
  science: 'Science',
  sports: 'Sports',
};

function shortSectionLabel(sec) {
  const base = String(sec || 'top').replace(/_(us|in|ca)$/, '');
  return SECTION_LABELS[base] || (base.charAt(0).toUpperCase() + base.slice(1));
}

/**
 * Build up to 3 quick multiple-choice Speed Check recall questions from the briefing's stories.
 */
export function buildSpeedCheckQuiz(briefing) {
  const stories = Array.isArray(briefing?.stories) ? briefing.stories.filter((s) => s.headline && s.source) : [];
  if (stories.length < 2) return [];
  const uniqueSources = [...new Set(stories.map((s) => String(s.source).split('·')[0].trim()).filter(Boolean))];
  const quiz = [];

  // Pick up to 3 distinct stories across the briefing.
  const picks = [];
  const step = Math.max(1, Math.floor(stories.length / 3));
  for (let i = 0; i < stories.length && picks.length < 3; i += step) {
    picks.push(stories[i]);
  }

  for (let i = 0; i < picks.length; i += 1) {
    const s = picks[i];
    const headlineShort = s.headline.length > 82 ? `${s.headline.slice(0, 79).replace(/\s+\S*$/, '')}...` : s.headline;
    if (i % 2 === 0 && uniqueSources.length >= 2) {
      const correct = String(s.source).split('·')[0].trim();
      const distractors = uniqueSources.filter((src) => src !== correct);
      // Add generic reputable fallbacks only when briefing has fewer than 3 outlets.
      for (const fallback of ['CBC News', 'Reuters', 'TechCrunch', 'Associated Press']) {
        if (distractors.length >= 2) break;
        if (fallback !== correct && !distractors.includes(fallback)) distractors.push(fallback);
      }
      const options = [correct, distractors[0], distractors[1]].sort((a, b) => a.localeCompare(b));
      quiz.push({
        question: `Which outlet reported: “${headlineShort}”?`,
        options,
        answerIdx: options.indexOf(correct),
      });
    } else {
      const correct = shortSectionLabel(s.section);
      const pool = Object.values(SECTION_LABELS).filter((lbl) => lbl !== correct);
      const options = [correct, pool[i % pool.length], pool[(i + 3) % pool.length]].sort((a, b) => a.localeCompare(b));
      quiz.push({
        question: `Which beat covered: “${headlineShort}”?`,
        options,
        answerIdx: options.indexOf(correct),
      });
    }
  }
  return quiz;
}

export function getSavedStories(storage) {
  const list = readJson(storage, SAVED_KEY, []);
  return Array.isArray(list) ? list : [];
}

export function isStorySaved(storage, key) {
  if (!key) return false;
  return getSavedStories(storage).some((item) => item && (item.key === key || item.id === key));
}

export function toggleSavedStory(storage, story, maxItems = MAX_SAVED_DEFAULT) {
  const key = story?.key || story?.id;
  if (!key) return { saved: false, items: getSavedStories(storage) };
  const items = getSavedStories(storage);
  const existingIdx = items.findIndex((item) => item && (item.key === key || item.id === key));
  let saved = false;
  if (existingIdx >= 0) {
    items.splice(existingIdx, 1);
    saved = false;
  } else {
    items.unshift({
      key,
      id: story.id || key,
      date: story.date || '',
      section: story.section || 'top',
      headline: story.headline || story.title || 'Saved Story',
      summary: story.summary || '',
      source: story.source || '',
      url: story.url || null,
      image: story.image || null,
      audio_path: story.audio_path || null,
      script: story.script || '',
      deeper: story.deeper || null,
      savedAt: Date.now(),
    });
    if (items.length > maxItems) items.length = maxItems;
    saved = true;
  }
  writeJson(storage, SAVED_KEY, items);
  return { saved, items };
}

export function recordTopicSkip(storage, sectionKey) {
  if (!sectionKey) return {};
  const base = String(sectionKey).replace(/_(us|in|ca)$/, '');
  if (!base || base === 'top') return readJson(storage, SKIP_KEY, {});
  const skips = readJson(storage, SKIP_KEY, {});
  const map = skips && typeof skips === 'object' && !Array.isArray(skips) ? { ...skips } : {};
  map[base] = (Number(map[base]) || 0) + 1;
  writeJson(storage, SKIP_KEY, map);
  return map;
}

export function getTopicSkipSuggestion(storage, threshold = SKIP_THRESHOLD) {
  const skips = readJson(storage, SKIP_KEY, {});
  if (!skips || typeof skips !== 'object') return null;
  let top = null;
  for (const [sec, count] of Object.entries(skips)) {
    const n = Number(count) || 0;
    if (n >= threshold && (!top || n > top.count)) {
      top = { section: sec, label: shortSectionLabel(sec), count: n };
    }
  }
  return top;
}

export function dismissTopicSkipSuggestion(storage, sectionKey) {
  const base = String(sectionKey || '').replace(/_(us|in|ca)$/, '');
  const skips = readJson(storage, SKIP_KEY, {});
  if (!skips || typeof skips !== 'object' || !(base in skips)) return;
  delete skips[base];
  writeJson(storage, SKIP_KEY, skips);
}
