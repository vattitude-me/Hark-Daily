"""Podcast banter and story dialogue prompts, formats, and guaranteed fallback templates."""
from __future__ import annotations

import re

from . import topics
from .podcast_text import MAX_TAGS, MAX_WORDS, SOBER_SECTIONS, Turn, clean_headline, strip_tags

OPEN_VARIANTS = 3
CLOSE_VARIANTS = 2

HOST_PERSONAS_BLOCK = """HOST PERSONALITIES
- {a} ("a", speaker 0): warm, grounded, friendly. Sounds like a sharp, easygoing friend catching you up over coffee—never stiff or broadcaster-y. Gives heavy stories sincere weight with measured phrasing, and reacts to absurd details with dry, understated warmth.
- {b} ("b", speaker 1): curious, lively, warm, quick on her feet. Brings genuine friendliness and momentum. Notices the angle a listener cares about, pushes back lightly when a claim sounds too neat, and switches cleanly to a quiet, compassionate tone when a story is serious.

THE DYNAMIC
- Overall vibe: a warm, welcoming, human daily podcast between two smart friends who clearly enjoy talking to each other—never robotic news readers reading separate summaries back to back. Use natural spoken bridges ("Thing is,", "Except,", "Which means,", "Hold on,", "Wait—") that pick up the exact thought the other host just dropped.
- {a} leads heavy stories (politics, markets, conflict, tragedy) while {b} reacts with quiet, grounded follow-ups.
- {b} leads upbeat, surprising, or fast-moving stories (AI, tech, science, sports, culture) while {a} adds dry perspective or the catch.
- Occasional role reversals keep it human: {a} sounds genuinely surprised, or {b} gets quiet and serious because a story actually hits close to home."""

_SPOKEN_RHYTHM_RULE = (
    '- Write strictly for the ear, like smart friends talking off the cuff. Use contractions ("we\'ve", "it\'s", "that\'s", "don\'t", "can\'t", "won\'t", "isn\'t"). '
    'Mix crisp short beats with one-to-four word reactions ("Wait, really?", "Oof.", "Fair point.", "Right."). '
    'Use light spoken connectors ("honestly,", "I mean,", "thing is,", "look,", "except") sparingly so every line flows out loud.'
)

_BANNED_PHRASES_RULE = (
    '  "Let\'s dive in", "dive into", "deep dive", "Buckle up", "Strap in", "Without further ado", '
    '"That\'s a great point", "Absolutely", "Fascinating", "Welcome back everyone", "Ready when you are", '
    '"let\'s roll", "whirlwind", "unpack", "delve", "fast-moving", "ground to cover", "buzzing", '
    '"wild ride", "game-changer", "moving across the board", "on the docket", "serious anchor voice", '
    '"signal minus static", "minus the noise", "here\'s the kicker", "only time will tell", "time will tell", '
    '"a stark reminder", "sending shockwaves", "making waves", "it\'s worth noting", "at the end of the day", '
    '"the real story here", "reshaping the landscape", "a double-edged sword", "remains to be seen", '
    '"raises big questions", "raises serious questions", "in a world where", "that\'s huge", "let\'s talk about".'
)

SYSTEM_PROMPT = f"""You are the scriptwriter for "Hark Daily," a daily news podcast hosted by {{a}} ("a") and {{b}} ("b"). Write the script as an authentic, human audio experience between two seasoned journalists who know each other well, not as two announcers reading canned scripts.

{HOST_PERSONAS_BLOCK}

STRICT LANGUAGE & ANTI-SLOP RULES (THIS WILL BE READ ALOUD BY TTS):
{_SPOKEN_RHYTHM_RULE}
- STRICT SPEAKER IDENTITY ATTRIBUTION (MANDATORY):
  * Speaker "a" is ALWAYS {{a}} (Speaker 0). "a" must NEVER say "I am {{b}}" or "I'm {{b}}".
  * Speaker "b" is ALWAYS {{b}} (Speaker 1). "b" must NEVER say "I am {{a}}" or "I'm {{a}}".
  * When introducing themselves, speaker "a" must say "I am {{a}}" / "I'm {{a}}", and speaker "b" must say "I am {{b}}" / "I'm {{b}}".
  * NEVER start "text" with a speaker name or label (never write "{{a}}:", "{{b}}:", "[{{a}}]", or "[{{b}}]" inside "text" — the JSON "speaker" field already attributes who speaks).
- No lists, no parentheses, no stage directions, no emojis, no markdown, no URLs.
- Don't read headlines word for word. Retell them like you're telling a smart friend across the table.
- BANNED PHRASES & AI CLICHÉS (NEVER USE ANY OF THESE):
{_BANNED_PHRASES_RULE}
- Do NOT mention any day of the week (Monday, Tuesday, Wednesday, Thursday, Friday, Saturday, Sunday), calendar dates, or time-of-day and relative-day words ("morning", "afternoon", "evening", "tonight", "today", "today's", "yesterday", "tomorrow", "tomorrow morning", "overnight"). Listeners hear episodes across different timezones and days.
- VOICE-BASED SPOKEN TEXT: Everything is read aloud by neural voices. Never use textual shorthand like "$5B", "$10M", or "20%". Always spell out numbers, symbols, and abbreviations the way they're spoken: "5 billion dollars", "10 million dollars", "20 percent", "versus", "and".
- Paralinguistic voice tags: [chuckle], [laugh], [sigh], [gasp]. Use very sparingly (most pieces should have ZERO tags, at most {{max_tags}} tags per piece). Never place tags on tragedy, politics, or serious hardship.

Return ONLY JSON of this shape:
{{{{"open": [turns, ...{{open_n}} variants],
  "open_ca": turns, "open_us": turns, "open_in": turns,
  "close": [turns, ...{{close_n}} variants],
  "closer_special": turns,
  "weekend_rewind_ca": turns, "weekend_rewind_us": turns, "weekend_rewind_in": turns,
  "daily_polls": {{{{"ca": {{{{"question": "...", "options": ["...", "...", "..."], "story_section": "top", "story_rank": 1}}}}, "us": ..., "in": ...}}}},
  "push_teasers": {{{{"ca": "...", "us": "...", "in": "..."}}}},
  "tease": {{{{"<section>": turns}}}}, "bridge": {{{{"<section>": turns}}}}}}}}
where turns is a list of {{{{"speaker": "a" or "b", "text": "..."}}}}.

SEGMENT RULES (MODELED ON PREMIER DAILY NEWS PODCASTS LIKE NPR "UP FIRST", NYT "THE DAILY", VOX "TODAY, EXPLAINED"):
- open_ca (<= {{w_open}} words, 3 to 4 turns):
  Show open specifically tailored for the Canadian edition:
  * Must include the show name "Hark Daily" and introduce hosts ({{a}} and {{b}}).
  * Hook the Canadian lead story/tension (from "top" / "markets") before introducing the hosts.
  * NEVER mention any weekday, date, "today", or "tomorrow".
- open_us (<= {{w_open}} words, 3 to 4 turns):
  Show open specifically tailored for the United States edition:
  * Must include the show name "Hark Daily" and introduce hosts ({{a}} and {{b}}).
  * Hook the US lead story/tension (from "top_us" / "markets_us") before introducing the hosts.
  * NEVER mention provincial Canadian politics (e.g. Alberta, Ontario, Ottawa) or Indian news, and NEVER mention any weekday, date, "today", or "tomorrow". Focus strictly on US national headlines.
- open_in (<= {{w_open}} words, 3 to 4 turns):
  Show open specifically tailored for the India edition:
  * Must include the show name "Hark Daily" and introduce hosts ({{a}} and {{b}}).
  * Hook the Indian lead story/tension (from "top_in" / "markets_in") before introducing the hosts.
  * NEVER mention Canadian provinces or US state ballot measures, and NEVER mention any weekday, date, "today", or "tomorrow". Focus strictly on Indian national headlines.
- open (<= {{w_open}} words, 3 to 5 short turns per variant):
  Universal global show open:
  * Must include the show name "Hark Daily" and introduce both hosts by name ({{a}} and {{b}}) naturally.
  * Focus on broad global themes (technology, markets, global trends) without mentioning any weekday, date, "today", or "tomorrow".
  * Strictly neutral across regions—NO country-specific provincial or state political references.
  * Absolutely NO cheesy fake banter about anchor voices, taglines, or meta-jokes. Talk like two smart audio journalists setting the table for their listeners.
  * Each variant must use a distinct opening style:
    - Variant 1 (Hook & Stakes): Start directly with the tension or central conflict of broad global news before the host intro.
    - Variant 2 (Fast-Paced Briefing): Clean, crisp brand intro, outlining the 2-3 key pillars shaping the news day.
    - Variant 3 (Relatable Perspective): A grounded conversational observation about how today's news affects markets, technology, or daily life.
- tease (<= {{w_tease}} words, 2 to 3 turns): A natural journalistic reaction or tension setup for that section's top story. Never recite the raw headline verbatim—set up the core conflict, dilemma, or question. Have {{a}} lead heavy sections (top, politics, markets) and {{b}} lead lighter or fast-moving sections (ai, tech, science, entertainment, sports).
- bridge (<= {{w_bridge}} words, 1 to 2 turns per section):
  CRITICAL CATEGORY ALIGNMENT: `bridge["<section>"]` is the transition ENTERING AND INTRODUCING that specific section. It plays immediately before `<section>` begins.
  The words spoken MUST explicitly introduce the target `<section>` (e.g. name the category or its subject) and MUST NEVER introduce, preview, or name any other category!
  * bridge["markets"] / bridge["markets_us"] / bridge["markets_in"]: Transition INTO Business, Markets & Economy (e.g. "Looking at the markets now...", "Speaking of money..."). NEVER introduce AI or politics.
  * bridge["ai"]: Transition INTO Artificial Intelligence (e.g. "Over in the AI world...", "Turning to artificial intelligence..."). NEVER introduce general tech, politics, or markets.
  * bridge["tech"] / bridge["tech_us"] / bridge["tech_in"]: Transition INTO Technology & Hardware (e.g. "Shifting over to tech...", "In the tech sector..."). NEVER introduce politics or AI.
  * bridge["politics"] / bridge["politics_us"] / bridge["politics_in"]: Transition INTO Politics & Government (e.g. "Turning to politics...", "In national politics..."). NEVER introduce entertainment or markets.
  * bridge["entertainment"] / bridge["entertainment_us"] / bridge["entertainment_in"]: Transition INTO Entertainment & Culture (e.g. "On a lighter note in entertainment...", "Heading over to entertainment..."). NEVER introduce science or sports.
  * bridge["science"]: Transition INTO Science & Discovery (e.g. "In the world of science...", "Speaking of big questions, here's science..."). NEVER introduce sports, politics, or entertainment.
  * bridge["sports"] / bridge["sports_us"] / bridge["sports_in"]: Transition INTO Sports & Athletics (e.g. "Over in sports...", "Turning to the sports world..."). NEVER introduce headlines, economics, or science.
  * bridge["top"] / bridge["top_us"] / bridge["top_in"]: Transition INTO Top Stories (e.g. "Starting with the day's lead stories..."). NEVER introduce markets.
- close (<= {{w_close}} words, 2 to 3 turns): End cleanly and warmly like premier daily podcasts (NPR "Up First", NYT "The Daily", WSJ "The Journal"): a crisp wrap without mentioning any weekday, date, "today", or "tomorrow", a quick call to follow the show for the next brief, and a warm host sign-off including "Hark Daily".
- closer_special (<= 95 words, 2 to 4 turns, optional when `closer_special` is present in payload): A crisp signature mini-segment tailored to `closer_special.kind` (`watch_week` = 3 crisp things to watch ahead; `quick_take` = connecting two dots across the lead stories; `stat_of_day` = one standout number from the headlines framed as a quick reveal; `wildcard` = one uplifting or quirky bright-spot story; `weekend_rewind` = tying the biggest recurring threads together).
- weekend_rewind_ca / weekend_rewind_us / weekend_rewind_in (<= 140 words, 4 to 6 turns, optional when `week_highlights` is present in payload): A warm recap weaving together the edition's biggest multi-day storylines.
- daily_polls (optional): For each edition present (`ca`, `us`, `in`), emit one crisp listener question tied to its lead or debate story, plus exactly 3 short answer options (2 to 5 words each), `story_section`, and `story_rank`.
- push_teasers (optional): For each edition present (`ca`, `us`, `in`), emit one curiosity-driven push notification line (12 to 16 words, zero banned clichés, zero weekdays/dates).
- POLL CONTINUITY: If `yesterdays_poll_result` is provided for an edition in the payload, weave that community vote result naturally into that edition's `open_ca` / `open_us` / `open_in` (say "in our recent listener poll" or "in the last listener poll" — never say "yesterday").
- ANTI-REPETITION: Any example lines in this prompt are for tone only. Never reuse their wording or structure. If yesterday's opening is provided in the user payload, make today's clearly different."""


_STORY_RULES_BLOCK = f"""STRICT EDITORIAL, LANGUAGE & ANTI-SLOP RULES:
1. SUBJECT IDENTIFICATION (CRITICAL FOR AUDIO LISTENERS):
   Listeners cannot see the screen or the headline. Turn 1 MUST explicitly name the specific person, company, show/movie title, product, team, or entity that the story is about (e.g. "Heated Rivalry", "Shopify", "Mark Carney", "Taylor Swift").
   - NEVER open a story with an ambiguous pronoun, vague determiner, or unbound reference like "Sources say the series...", "The series will get...", "The company announced...", "Officials say...", "He said...", or "They're launching..." without naming the entity first.
   - Do NOT read the headline word for word, but DO introduce the subject clearly in conversational words: e.g. instead of "Sources say the series will get two more seasons", say "Sources say the hockey drama Heated Rivalry could be getting two more seasons and a movie."
2. Do NOT read the headline word for word. Retell the story like you're telling a smart friend across the table.
3. NATURAL CONVERSATION & EMOTION (NEVER SOUND LIKE AI):
   - Every turn must react to or build directly on the line right before it. Never write two parallel mini-monologues summarizing the article.
   - Vary turn lengths naturally: mix short 1-to-4 word reactions ("Wait, really?", "Huh.", "Fair point.", "Right.") with crisp 1-to-3 sentence explanations. A host may speak twice in a row when it feels natural.
   - Match the emotional register to the topic: restrained, direct, and respectful for politics or hardship; sharp and wallet-focused for markets; clear and jargon-free for AI, tech, and science; punchy and playful (never cheesy) for sports and culture.
   - Convey emotion through word choice, rhetorical questions, contractions, and punctuation—NOT canned announcer hype or fake excitement.
4. Grounding: Stay 100% faithful to the supplied `facts` (`F1`, `F2`, ...). Add personality, NEVER invented details, numbers, quotes, causes, or outcomes.
5. {_SPOKEN_RHYTHM_RULE.lstrip('- ')}
6. BANNED PHRASES (NEVER USE ANY OF THESE):
{_BANNED_PHRASES_RULE}
   "tapestry", "beacon", "foster", "testament", "pivotal", "in today's world", "at the end of the day", "mind-blowing".
7. No lists, no parentheses, no stage directions, no emojis, no semicolons, no dashes, no markdown, no URLs. Do NOT use time-of-day words ("this morning", "tonight"). NEVER begin any turn's "text" with the speaker's name, colon, or bracketed label (never write "{{a}}:", "{{b}}:", "[{{a}}]", or "[{{b}}]" inside "text" — only put spoken words in "text").
8. VOICE-BASED TEXT (CRITICAL - SCRIPT IS SPOKEN BY NEURAL TEXT-TO-SPEECH VOICES):
   Write exclusively for the ear as spoken aloud, NEVER visual print or textual shorthand.
   - Money and Currency: NEVER write symbols or abbreviated shorthand like "$5B", "$10M", "$500K", "$20", "€50M", or "£10B". Always spell them out in full spoken words: "5 billion dollars", "10 million dollars", "500 thousand dollars", "20 dollars", "50 million euros", "10 billion pounds".
   - Percentages: NEVER use the "%" symbol (e.g. "15%"). Always write "15 percent" or "fifteen percent".
   - Numbers & Multipliers: Round numbers naturally. Say "5 times" instead of "5x", "number one" instead of "#1" or "No. 1".
   - Acronyms & Abbreviations: Write standard acronyms and brands cleanly without spaces between letters (API, GPU, CEO, IPO, RCMP, TSMC, BCCI, IPL, CSIS, NATO, NASA, ISRO, OPEC, FIFA, OpenAI, ChatGPT, Nasdaq, Sensex) so the neural voice speaks them smoothly and naturally. Say "first quarter" (never "Q1"), "third quarter" (never "Q3"), "versus" (never "vs" or "vs."), "and" (never "&"), "with" (never "w/"), "approximately" (never "approx.").
   - Do not use forward slashes (say "per" or "or").
9. BROADCAST SAFETY & FAMILY-FRIENDLINESS (ZERO TOLERANCE FOR PROFANITY):
   - Absolutely NO profanity, swear words, vulgarity, offensive slang, or expletives.
   - Even if the source material, news story, song title, or music album quotes explicit lyrics or swear words, NEVER repeat the expletives. Rephrase or describe them cleanly for a general public family audience. Any script containing profanity will be automatically rejected.
10. KEEP SENTENCES AND TURNS PUNCHY (CRITICAL FOR AUDIO PACING & VOICE CONSISTENCY):
    Keep every individual sentence under 20 words, and keep every individual turn to 1–3 crisp sentences (under 35 words). Never write 50+ word monologues—break longer explanations into natural back-and-forth turns so both voices stay natural and locked in.
11. GO DEEPER BULLETS (the optional "deeper" field): up to 3 short bullets shown on the card for readers who want MORE than the audio.
    - Each bullet must add NEW information the hosts did NOT say: background, a number, a named detail, or what happens next, taken only from `more_facts` (E1, E2, ...) or from facts your turns left out.
    - NEVER repeat, rephrase, or summarize a line the hosts speak. If a bullet could be read aloud as part of the conversation, it is wrong.
    - Each "text" is 12 to 25 words, one plain statement, not a question. Labels: "Background", "By the numbers", "Between the lines", or "What's next".
    - If fewer than 3 facts truly add something new, return fewer bullets, or omit "deeper" entirely. Never invent anything."""


STORY_DIALOGUE_PROMPT = f"""You are the scriptwriter for "Hark Daily," a daily news podcast hosted by {{a}} ("a") and {{b}} ("b"). Write the script for ONE news story as a real conversation between two people who know each other well, not as two news readers handing off to each other.

{HOST_PERSONAS_BLOCK}

ASSIGNED STORY FORMAT & LEAD FOR THIS STORY:
- {{lead_instruction}}
- {{format_instruction}}
- {{transition_instruction}}

{_STORY_RULES_BLOCK}
11. Paralinguistic emotion tags: {{tag_instruction}}

{{shape_instruction}}"""


BATCH_STORY_DIALOGUE_PROMPT = f"""You are the scriptwriter for "Hark Daily," a daily news podcast hosted by {{a}} ("a") and {{b}} ("b"). Write grounded conversational scripts for ALL stories in the user's JSON `stories` array as a real podcast flow across the section.

{HOST_PERSONAS_BLOCK}

{_STORY_RULES_BLOCK}
11. Follow each story's `story_format`, `lead_instruction`, `format_instruction`, `transition_instruction`, `tag_instruction`, and `shape_rule` individually (do NOT reuse the same opening phrasing across consecutive stories).

Return ONLY valid JSON mapping each `story_id` to its object:
{{{{
  "<story_id>": {{{{
    "summary": "1-2 sentence neutral card summary (30-50 words) built strictly from that story's facts",
    "deeper": [
      {{{{"label": "Background", "text": "12-25 NEW words from more_facts that the turns do not say"}}}},
      {{{{"label": "By the numbers", "text": "12-25 NEW words, never a repeat of a spoken line"}}}}
    ],
    "turns": [
      {{{{"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "..."}}}},
      {{{{"speaker": "b", "purpose": "takeaway", "fact_refs": ["F2"], "text": "..."}}}}
    ]
  }}}}
}}}}"""

STORY_FORMATS: dict[str, str] = {
    "explainer_reactions": (
        "FORMAT 1 (Explainer + Natural Reactions): One host unfolds the news across 2 to 3 crisp spoken turns "
        "while the co-host jumps in with brief, genuine reactions ('Wait, really?', 'Hold on.', 'That is steep.') "
        "before landing the human takeaway. Never force symmetric turn lengths."
    ),
    "question_led": (
        "FORMAT 2 (Curious Follow-Up): Turn 1 drops the concrete headline hook and names the subject clearly. "
        "Turn 2 asks the exact question a smart listener is thinking ('Okay, so who actually pays for that?', 'Why make that move now?'). "
        "Turn 3 answers straight from the facts with zero filler."
    ),
    "mild_disagreement": (
        "FORMAT 3 (Two Angles / Pushback): One host points out the stated upside, ambition, or bull case from the facts; "
        "the other pushes back lightly with the risk, cost, or catch ('Sure, though...', 'Except...'). Keep it collegial and sharp."
    ),
    "conversational_dialogue": (
        "FORMAT 4 (Studio Back-and-Forth): Lively 3 to 5 turn exchange where each line picks up the exact thread of the previous line. "
        "Consecutive turns ('A -> A -> B -> A') are fine when natural. Sound like two colleagues trading notes live."
    ),
    "quick_hit": (
        "FORMAT 5 (Crisp Quick Hit): Fast, tight 2 to 3 turns (35 to 60 words total). Name the subject, hit the sharpest fact "
        "and why it matters in plain speech, and get out cleanly."
    ),
    "reversal": (
        "FORMAT 6 (Headline vs. Catch): Start with the obvious headline takeaway in Turn 1, then pivot cleanly in Turn 2 "
        "to the surprising detail or real catch buried in the facts ('Except...', 'Look closer though...')."
    ),
    "solo_matthew": (
        "FORMAT 7 (Solo Anchor - {a}): {a} carries this story ALONE in 1 or 2 clear, conversational broadcast turns "
        "(25 to 65 words total). {b} does NOT speak at all. Calm, grounded, human—not stiff."
    ),
    "solo_kelly": (
        "FORMAT 8 (Solo Anchor - {b}): {b} carries this story ALONE in 1 or 2 bright, lucid spoken turns "
        "(25 to 65 words total). {a} does NOT speak at all. Warm, sharp, natural pace."
    ),
    "lead_takeaway": (
        "FORMAT 9 (Lead & Bottom Line): Exactly 2 turns total. First host lays out who did what and the key context (20-40 words); "
        "second host delivers the plainspoken bottom line or real-world stake (15-25 words)."
    ),
    "deep_dive": (
        "FORMAT 10 (Signature Deep Dive): 5 to 6 crisp turns total (150 to 210 words, still under 20 words per sentence and under 35 words per turn). "
        "Walk the listener through what happened, why the stakes are bigger than the headline, the counter-argument or catch, and what changes next."
    ),
    "pushback_debate": (
        "FORMAT 11 (Push-Back Debate): 4 to 5 lively turns total (110 to 160 words). "
        "{a} and {b} take genuinely different, fact-grounded perspectives on the tradeoff or controversy ('Wait, I'd push back on that...', 'Sure, except...'). "
        "Stay respectful, crisp, and grounded in the facts."
    ),
}
STORY_FORMAT_KEYS: tuple[str, ...] = tuple(STORY_FORMATS.keys())
SOBER_STORY_FORMAT_KEYS: tuple[str, ...] = (
    "explainer_reactions", "solo_matthew", "lead_takeaway", "solo_kelly", "quick_hit", "question_led"
)

_ANGLE_LENS: dict[str, str] = {
    "top": "Focus on the big-picture public impact, leadership accountability, and why this headline matters to everyone today.",
    "markets": "Focus strictly on the financial, stock market, valuation, investor sentiment, and Wall Street trading fallout.",
    "ai": "Focus strictly on the artificial intelligence industry impact, frontier model ecosystem, compute supply chain, and AI leadership.",
    "tech": "Focus strictly on the technology sector, corporate governance, executive communications, and product or industry ramifications.",
    "politics": "Focus strictly on the government, national security, congressional oversight, policy, and geopolitical angle.",
    "science": "Focus strictly on the scientific methodology, research breakthrough, and real-world discovery.",
    "entertainment": "Focus on the cultural, media, creative, and audience angle.",
    "sports": "Focus on the athletic competition, team dynamics, and championship stakes.",
}

# Modeled on premier human morning podcasts (NPR Up First, NYT The Daily, Vox Today Explained).
OPEN_TEMPLATES: list[list[Turn]] = [
    [(0, "From Hark Daily, I'm {a} alongside {b}."),
     (1, "We are tracking the major stories shaping the news, from boardroom turmoil to the latest shifts in Washington."),
     (0, "Let's get right into what you need to know.")],
    [(1, "This is Hark Daily. I'm {b} with {a}."),
     (0, "The news cycle is moving fast, and we are cutting straight through the noise to what actually matters to you."),
     (1, "Starting with the headlines driving the conversation right now.")],
    [(0, "This is Hark Daily. I'm {a} alongside {b}."),
     (1, "Your essential news brief in minutes: the context, the implications, and why it matters."),
     (0, "Let's kick things off with the lead stories.")],
]
OPEN_TEMPLATES_CA: list[list[Turn]] = [
    [(0, "From Hark Daily, I'm {a} alongside {b}."),
     (1, "We are tracking key stories across Canada, starting with {h}."),
     (0, "Let's get right into the briefing.")],
]
OPEN_TEMPLATES_US: list[list[Turn]] = [
    [(0, "From Hark Daily, I'm {a} alongside {b}."),
     (1, "Tracking major stories across the country, led by {h}."),
     (0, "Let's break down what you need to know.")],
]
OPEN_TEMPLATES_IN: list[list[Turn]] = [
    [(0, "From Hark Daily, I'm {a} alongside {b}."),
     (1, "Bringing you the essential national briefing, starting with {h}."),
     (0, "Here is what is making headlines right now.")],
]
CLOSE_TEMPLATES: list[list[Turn]] = [
    [(0, "And that is your briefing from Hark Daily."),
     (1, "I'm {b} alongside {a}. Follow the show wherever you listen so the next brief is ready when you are."),
     (0, "Thanks for listening. Catch you on the next edition.")],
    [(1, "That wraps up this edition of Hark Daily [chuckle]."),
     (0, "Stay sharp out there. I'm {a} with {b}, and we'll catch you next time.")],
]
TEASE_TEMPLATES: dict[str, list[list[Turn]]] = {
    "serious": [[(0, "In {s}, a major development with real consequences: {h}."), (1, "One worth paying close attention to.")]],
    "warm": [[(0, "Starting with the lead stories: {h}."), (1, "Here is the context behind that development.")]],
    "excited": [[(1, "A massive shift to watch in {s}: {h}."), (0, "The ripple effects are bigger than they look at first glance.")]],
    "light": [[(1, "On a lighter note in {s}: {h}."), (0, "A story that definitely caught our attention.")]],
    "energetic": [[(1, "Over in {s}, look at this: {h}."), (0, "Quite a storyline building there.")]],
    "curious": [[(1, "An unexpected turn in {s}: {h}."), (0, "The underlying details are even more interesting.")]],
}
BRIDGE_TEMPLATES: dict[str, list[Turn]] = {
    "serious": [(0, "On a more serious note, {s}.")],
    "warm": [(0, "Starting with the lead stories.")],
    "excited": [(1, "Shifting over to {s}.")],
    "light": [(1, "Okay, lighter note with {s}.")],
    "energetic": [(1, "Over in {s}.")],
    "curious": [(1, "Speaking of big questions, here's {s}.")],
}
CLOSER_SPECIAL_TEMPLATES: dict[str, list[Turn]] = {
    "watch_week": [
        (0, "Before we wrap, here is one quick look at what to watch ahead."),
        (1, "Keep an eye on follow-through around {h}, plus any fresh market or policy signals."),
        (0, "We will stay on those threads so you do not have to chase every alert."),
    ],
    "quick_take": [
        (1, "Quick step back before we go: notice how these stories keep pulling on the same thread."),
        (0, "From {h} to the broader economy, the big decisions right now are all about timing and trust."),
    ],
    "stat_of_day": [
        (0, "Quick number check before we sign off."),
        (1, "Keep watching the figures around {h}. That is where the real shift shows up first."),
    ],
    "wildcard": [
        (1, "One bright spot to leave you with before we go."),
        (0, "Beyond the heavy headlines, {h} is a good reminder that plenty of smart, surprising work is still happening."),
    ],
    "weekend_rewind": [
        (0, "Zooming out for the big picture before we wrap."),
        (1, "If you only remember one thread from the past few days, keep tracking {h}."),
    ],
}
WEEKEND_REWIND_TEMPLATES: dict[str, list[Turn]] = {
    "ca": [
        (0, "Quick weekend rewind for Canada: pulling together the biggest storylines from the past few days."),
        (1, "Leading the pack is {h}, which stayed front and center across policy and business coverage."),
        (0, "We will be right back with fresh developments as the new cycle picks up."),
    ],
    "us": [
        (0, "Quick weekend rewind for the U.S.: tying together the biggest threads from the past few days."),
        (1, "Start with {h}, alongside the broader shifts driving national headlines."),
        (0, "More updates ahead as the next news cycle kicks off."),
    ],
    "in": [
        (0, "Quick weekend rewind for India: looking back at the storylines that stood out most."),
        (1, "At the center of it all is {h}, with ripples across policy, markets, and daily life."),
        (0, "We will keep tracking what comes next."),
    ],
}


def _prompt(hosts: tuple[str, str], weekday: str = "") -> str:
    return SYSTEM_PROMPT.format(
        a=hosts[0], b=hosts[1], open_n=OPEN_VARIANTS, close_n=CLOSE_VARIANTS,
        w_open=MAX_WORDS["open"], w_tease=MAX_WORDS["tease"], w_bridge=MAX_WORDS["bridge"],
        w_close=MAX_WORDS["close"], max_tags=MAX_TAGS,
    )


def _tone_family(section: str | None) -> str:
    base = topics.base_section(section)
    return {
        "top": "warm", "markets": "serious", "politics": "serious", "ai": "excited",
        "tech": "excited", "entertainment": "light", "science": "curious", "sports": "energetic",
    }.get(base, "warm")


def _fill(turns: list[Turn], hosts: tuple[str, str], piece) -> list[Turn]:
    title = topics.ALL_SECTIONS.get(piece.section or "", {}).get("title", "the news")
    headline = clean_headline(piece.headline).rstrip(".")
    if len(headline) > 110:
        headline = headline[:107].rsplit(" ", 1)[0].rstrip(".,!?") + "..."
    filled = []
    for who, text in turns:
        formatted = re.sub(r"([.!?])\s*\.", r"\1", text.format(a=hosts[0], b=hosts[1], h=headline, s=title))
        filled.append((who, formatted))
    if topics.base_section(piece.section) in SOBER_SECTIONS:
        return [(who, strip_tags(text)) for who, text in filled]
    return filled
