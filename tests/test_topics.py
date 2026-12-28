from __future__ import annotations

from app.fetcher import Item
from app.topics import ALL_SECTIONS, PROVIDER, SECTIONS, fallback_source_for, feed_url, source_for, top_n


def test_top_n_skips_media_player_stubs():
    items = [
        Item(title="Watch live stream", url="https://www.cbc.ca/player/play/123", source_id=1, source_name="CBC", section="sports"),
        Item(title="Real sports story", url="https://www.cbc.ca/sports/story-456", source_id=1, source_name="CBC", section="sports"),
    ]
    picked = top_n(items, n=1)
    assert len(picked) == 1
    assert picked[0].title == "Real sports story"


def test_every_section_names_its_own_provider_and_feed():
    for key, section in SECTIONS.items():
        assert section["title"], key
        assert section["provider"], key
        assert section["feed"].startswith("https://"), key


def test_sections_do_not_all_come_from_one_provider():
    providers = {section["provider"] for section in SECTIONS.values()}
    assert len(providers) > 1


def test_source_for_uses_the_sections_own_provider():
    for key, section in SECTIONS.items():
        source = source_for(key)
        assert source["name"] == f"{section['provider']} · {section['title']}"
        assert source["url"] == section["feed"]
        assert source["section"] == key


def test_feed_url_matches_the_section_map():
    for key, section in SECTIONS.items():
        assert feed_url(key) == section["feed"]


def test_pack_label_is_not_a_single_outlet():
    assert PROVIDER != "The Guardian"


def test_headline_overlap_and_deduplication():
    from app.summarizer import headline_overlap, summarize

    headline = "Ottawa announces new $5,000 EV rebate program for Canadian car buyers"
    dup_lead = "The federal government in Ottawa announced a new $5,000 electric vehicle rebate program for Canadian car buyers on Friday."
    fresh_body = "The initiative aims to accelerate zero-emission adoption ahead of 2035 targets. Dealerships will apply the discount directly at point of sale."
    article = f"{dup_lead}\n\n{fresh_body}"

    # Overlap should be >= 0.60
    assert headline_overlap(headline, dup_lead) >= 0.60

    # Summarize with title should skip the duplicate lead sentence
    summary = summarize(article, title=headline, max_words=60)
    assert "The initiative aims to accelerate" in summary
    assert "The federal government in Ottawa announced" not in summary


def test_script_for_includes_headline_and_rotating_connector():
    from app.summarizer import CONNECTORS
    from app.topics import script_for

    item1 = Item(
        title="Bank of Canada holds benchmark interest rate",
        url="https://example.com/story-1",
        text="The central bank kept its key overnight rate at 2.5 per cent amid steady economic signals.",
        source_id=1,
        source_name="CBC",
        section="top",
    )
    script1 = script_for(item1, rank=1)
    assert script1.startswith("Bank of Canada holds benchmark interest rate.")
    assert CONNECTORS[0] in script1
    assert "2.5 per cent" in script1

    item2 = Item(
        title="Tech stocks surge following breakthrough chip earnings",
        url="https://example.com/story-2",
        text="Major semiconductor firms saw double-digit growth as enterprise AI demand hit new records.",
        source_id=2,
        source_name="TechCrunch",
        section="ai",
    )
    script2 = script_for(item2, rank=2)
    assert script2.startswith("Tech stocks surge following breakthrough chip earnings.")
    assert CONNECTORS[1] in script2


def test_clean_sentence_strips_editorial_label_prefixes():
    from app.summarizer import clean_sentence, split_sentences, strip_headline_and_filler

    raw_para = "The news: On Thursday, the CSCA announced that Tara June Misra had stepped into the executive director role."
    cleaned = clean_sentence(raw_para)
    assert cleaned.startswith("On Thursday, the CSCA announced")
    assert "The news:" not in cleaned

    sents = split_sentences(raw_para)
    assert sents[0].startswith("On Thursday, the CSCA announced")

    title = "Canadian Startup Capital Association names new interim executive director"
    script = (
        "Canadian Startup Capital Association names new interim executive director. "
        "Taking a closer look: The news: On Thursday, the CSCA announced that Tara June Misra "
        "had stepped into the executive director role."
    )
    clean = strip_headline_and_filler(title, script)
    assert clean.startswith("On Thursday, the CSCA announced")
    assert "Canadian Startup Capital" not in clean
    assert "Taking a closer look:" not in clean
    assert "The news:" not in clean

    script_with_period = (
        "Canadian Startup Capital Association names new interim executive director. "
        "Here are the details. On Thursday, the CSCA announced that Tara June Misra "
        "had stepped into the executive director role."
    )
    clean_period = strip_headline_and_filler(title, script_with_period)
    assert clean_period.startswith("On Thursday, the CSCA announced")
    assert "Here are the details" not in clean_period


def test_top_n_backfills_when_fresh_count_is_low():
    from datetime import datetime, timedelta, timezone

    now = datetime.now(timezone.utc)
    fresh_item = Item(title="Fresh story", url="https://example.com/fresh", source_id=1,
                      source_name="Science", section="science", published=now - timedelta(hours=5))
    old_item1 = Item(title="Old story 1", url="https://example.com/old1", source_id=1,
                     source_name="Science", section="science", published=now - timedelta(hours=55))
    old_item2 = Item(title="Old story 2", url="https://example.com/old2", source_id=1,
                     source_name="Science", section="science", published=now - timedelta(hours=65))

    picked = top_n([fresh_item, old_item1, old_item2], n=3)
    assert len(picked) == 3
    assert picked[0].title == "Fresh story"
    assert picked[1].title == "Old story 1"
    assert picked[2].title == "Old story 2"


def test_science_section_uses_sciencedaily_with_fallback():
    assert SECTIONS["science"]["provider"] == "ScienceDaily"
    assert "sciencedaily.com" in SECTIONS["science"]["feed"]
    assert SECTIONS["science"]["fallback_provider"] == "CBC News"
    assert "cbc.ca" in SECTIONS["science"]["fallback_feed"]


def test_clean_sentence_strips_markdown_bullets():
    from app.summarizer import clean_sentence

    raw = "- Regular exercise does more than strengthen the heart. New research reveals it."
    cleaned = clean_sentence(raw)
    assert cleaned.startswith("Regular exercise does more than")
    assert not cleaned.startswith("-")


def test_edition_sections_mapping():
    from app.topics import ALL_SECTIONS, EDITION_SECTIONS, sections_for_editions

    for ed in ("ca", "us", "in"):
        assert ed in EDITION_SECTIONS
        sections = EDITION_SECTIONS[ed]
        assert len(sections) == 8
        assert "ai" in sections
        assert "science" in sections
        assert any("markets" in s for s in sections)
        for s in sections:
            assert s in ALL_SECTIONS
            assert ALL_SECTIONS[s]["feed"].startswith("https://")

    # Canada has CBC Business (markets), US has CNBC (markets_us), India has ET Markets (markets_in)
    assert EDITION_SECTIONS["ca"] == ["top", "markets", "ai", "tech", "politics", "entertainment", "science", "sports"]
    assert EDITION_SECTIONS["us"] == ["top_us", "markets_us", "ai", "tech_us", "politics_us", "entertainment_us", "science", "sports_us"]
    assert EDITION_SECTIONS["in"] == ["top_in", "markets_in", "ai", "tech_in", "politics_in", "entertainment_in", "science", "sports_in"]

    # US + CA combined shares ai & science, with separate top, markets, tech, politics, entertainment, sports (total 14 sections)
    ca_us = sections_for_editions("ca,us")
    assert len(ca_us) == 14
    assert "top" in ca_us
    assert "top_us" in ca_us
    assert "markets" in ca_us
    assert "markets_us" in ca_us
    assert "tech" in ca_us
    assert "tech_us" in ca_us
    assert ca_us.count("ai") == 1
    assert ca_us.count("science") == 1


def test_pick_unique_caps_same_topic_cluster_when_alternatives_exist():
    from app.topics import pick_unique

    candidates = [
        Item(title="Is Jensen Huang too Powerful to Be Punished by Nvidia?", summary="Nvidia board probes Chinese spy allegations.", url="https://nytimes.com/1", source_id=1, source_name="NYT", section="top_us"),
        Item(title="Nvidia’s Stock Price Set to Drop After Investigation Into CEO Jensen Huang", summary="Jensen Huang admitted relationship with suspected Chinese spy.", url="https://nytimes.com/2", source_id=1, source_name="NYT", section="top_us"),
        Item(title="China Rejects Espionage Claims Involving Nvidia C.E.O. Jensen Huang", summary="Beijing denies spy claims.", url="https://nytimes.com/3", source_id=1, source_name="NYT", section="top_us"),
        Item(title="Nvidia C.E.O. Admits Relationship With Suspected Chinese Spy", summary="Jensen Huang faces board probe.", url="https://nytimes.com/4", source_id=1, source_name="NYT", section="top_us"),
        Item(title="Congress Returns to a Reordered Washington With a Hazy Agenda", url="https://nytimes.com/5", source_id=1, source_name="NYT", section="top_us"),
        Item(title="Federal Reserve Weighs Next Interest Rate Move Amid Inflation Data", url="https://nytimes.com/6", source_id=1, source_name="NYT", section="top_us"),
        Item(title="Supreme Court Hears Major Environmental Regulation Challenge", url="https://nytimes.com/7", source_id=1, source_name="NYT", section="top_us"),
    ]
    res = pick_unique({"top_us": candidates}, per_section=5)
    picked_titles = [it.title for it in res["top_us"]]
    assert len(picked_titles) == 5
    nvidia_count = sum(1 for t in picked_titles if "nvidia" in t.lower())
    assert nvidia_count == 2
    assert "Congress Returns to a Reordered Washington With a Hazy Agenda" in picked_titles
    assert "Federal Reserve Weighs Next Interest Rate Move Amid Inflation Data" in picked_titles
    assert "Supreme Court Hears Major Environmental Regulation Challenge" in picked_titles


def test_pick_unique_deduplicates_cross_section_stories():
    from app.topics import pick_unique

    ai_candidates = [
        Item(
            title="OpenAI acquires Odessia, travel startup created by Sonder founder",
            summary="OpenAI has acquired Odessia, a stealth travel startup founded by Francis Davidson, co-founder of hospitality firm Sonder.",
            url="https://techcrunch.com/2026/11/10/openai-acquires-odessia-travel-startup-created-by-sonder-founder/",
            source_id=1,
            source_name="TechCrunch · AI",
            section="ai",
        ),
        Item(
            title="Google DeepMind announces next-generation AlphaFold 3 capabilities",
            summary="DeepMind researchers reveal molecular biology model updates.",
            url="https://techcrunch.com/2026/11/10/deepmind-alphafold-3/",
            source_id=1,
            source_name="TechCrunch · AI",
            section="ai",
        ),
    ]

    tech_candidates = [
        Item(
            title="OpenAI acquires Sonder co-founder’s new travel tech company Odessia",
            summary="OpenAI has acquired Odessia, a travel technology startup co-founded by Francis Davidson, the former CEO of Sonder.",
            url="https://betakit.com/openai-acquires-sonder-co-founders-new-travel-tech-company-odessia/",
            source_id=2,
            source_name="BetaKit · Tech",
            section="tech",
        ),
        Item(
            title="Tenstorrent raises $693M CAD to challenge Nvidia in AI hardware",
            summary="Toronto-based semiconductor firm Tenstorrent closes massive Series D round.",
            url="https://betakit.com/tenstorrent-raises-series-d/",
            source_id=2,
            source_name="BetaKit · Tech",
            section="tech",
        ),
    ]

    res = pick_unique({"ai": ai_candidates, "tech": tech_candidates}, per_section=1)
    assert len(res["ai"]) == 1
    assert "OpenAI acquires Odessia" in res["ai"][0].title
    # Tech section must drop the duplicate Odessia story and advance to Tenstorrent
    assert len(res["tech"]) == 1
    assert "Tenstorrent raises" in res["tech"][0].title
    assert "Odessia" not in res["tech"][0].title


def test_india_top_stories_uses_dd_news_with_fallback():
    top_in = ALL_SECTIONS["top_in"]
    assert top_in["provider"] == "DD News"
    assert top_in["feed"] == "https://ddindia.co.in/category/india/feed/"
    assert top_in["fallback_provider"] == "DD News"
    assert top_in["fallback_feed"] == "https://ddindia.co.in/category/top-stories/feed/"

    assert source_for("top_in")["name"] == "DD News · Top stories"
    fallback = fallback_source_for("top_in")
    assert fallback is not None
    assert fallback["name"] == "DD News · Top stories"
    assert fallback["url"] == "https://ddindia.co.in/category/top-stories/feed/"

    # Other India feeds remain unchanged
    assert ALL_SECTIONS["markets_in"]["provider"] == "Economic Times"
    assert ALL_SECTIONS["tech_in"]["provider"] == "ET Tech"
    assert ALL_SECTIONS["politics_in"]["provider"] == "Indian Express"
    assert ALL_SECTIONS["entertainment_in"]["provider"] == "Indian Express"
    assert ALL_SECTIONS["sports_in"]["provider"] == "Indian Express"
    assert fallback_source_for("sports_in")["url"] == "https://www.thehindu.com/sport/feeder/default.rss"
    assert ALL_SECTIONS["top_us"]["provider"] == "NPR News"
    assert fallback_source_for("top_us")["url"] == "https://www.cbsnews.com/latest/rss/main"
    assert ALL_SECTIONS["markets_us"]["provider"] == "CNBC"
    assert "cnbc.com" in fallback_source_for("markets_us")["url"]


def test_top_n_skips_betting_promos_and_roundup_stubs():
    items = [
        Item(
            title="Use DraftKings promo code to get $150 bonus bets",
            url="https://www.cbssports.com/betting/news/draftkings-promo/",
            source_id=1,
            source_name="CBS Sports",
            section="sports_us",
        ),
        Item(
            title="Morning news brief",
            url="https://www.npr.org/2026/12/28/morning-news-brief",
            source_id=1,
            source_name="NPR News",
            section="top_us",
        ),
        Item(
            title="Email press briefing with Sonali Krishna, Economic Times",
            url="https://economictimes.indiatimes.com/tech/email-press-briefing/123.cms",
            source_id=1,
            source_name="ET Tech",
            section="tech_in",
        ),
        Item(
            title="Real breaking story on chip exports",
            url="https://www.cnbc.com/2026/12/28/chip-exports.html",
            source_id=1,
            source_name="CNBC",
            section="markets_us",
        ),
    ]
    picked = top_n(items, n=5)
    assert [it.title for it in picked] == ["Real breaking story on chip exports"]


def test_collect_section_triggers_fallback_when_fresh_count_is_low(monkeypatch):
    import asyncio
    from datetime import datetime, timedelta, timezone
    from app import topics

    now = datetime.now(timezone.utc)
    calls: list[str] = []

    async def fake_fetch(client, src):
        calls.append(src["url"])
        if src["url"] == topics.source_for("markets_us")["url"]:
            return [
                Item(title=f"Fresh {i}", url=f"https://example.com/f{i}", source_id=0,
                     source_name="CNBC", section="markets_us", published=now - timedelta(hours=2))
                for i in range(2)
            ] + [
                Item(title=f"Stale {i}", url=f"https://example.com/s{i}", source_id=0,
                     source_name="CNBC", section="markets_us", published=now - timedelta(days=5))
                for i in range(10)
            ]
        return [
            Item(title=f"Fallback {i}", url=f"https://example.com/fb{i}", source_id=0,
                 source_name="CNBC Finance", section="markets_us", published=now - timedelta(hours=1))
            for i in range(3)
        ]

    monkeypatch.setattr(topics, "fetch_source", fake_fetch)
    picked = asyncio.run(topics.collect_section(None, "markets_us", limit=5))
    assert len(calls) == 2
    assert len(picked) == 5
    assert all("Stale" not in it.title for it in picked)


def test_collect_section_skips_fallback_when_primary_has_enough_fresh(monkeypatch):
    import asyncio
    from datetime import datetime, timedelta, timezone
    from app import topics

    now = datetime.now(timezone.utc)
    calls: list[str] = []

    async def fake_fetch(client, src):
        calls.append(src["url"])
        return [
            Item(title=f"Fresh {i}", url=f"https://example.com/p{i}", source_id=0,
                 source_name="NPR", section="top_us", published=now - timedelta(hours=1))
            for i in range(9)
        ]

    monkeypatch.setattr(topics, "fetch_source", fake_fetch)
    picked = asyncio.run(topics.collect_section(None, "top_us", limit=20))
    assert len(calls) == 1
    assert len(picked) == 9


def test_pick_unique_deprioritizes_prior_day_stories_and_backfills_only_if_short():
    from app.topics import pick_unique

    candidates = [
        Item(title="Yesterday story A", url="https://example.com/a", source_id=0, source_name="S", section="markets"),
        Item(title="Yesterday story B", url="https://example.com/b", source_id=0, source_name="S", section="markets"),
        Item(title="Fresh story 1", url="https://example.com/f1", source_id=0, source_name="S", section="markets"),
        Item(title="Fresh story 2", url="https://example.com/f2", source_id=0, source_name="S", section="markets"),
    ]
    res = pick_unique(
        {"markets": candidates},
        per_section=3,
        exclude_urls={"https://example.com/a"},
        exclude_titles={"yesterday story b"},
    )
    titles = [it.title for it in res["markets"]]
    assert titles[:2] == ["Fresh story 1", "Fresh story 2"]
    assert len(titles) == 3
    assert titles[2] in {"Yesterday story A", "Yesterday story B"}





