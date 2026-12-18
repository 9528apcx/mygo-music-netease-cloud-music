// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { harness, present } from "./harness.ts";

// Deterministic PRNG (Mulberry32) so property tests are reproducible across runs.
function prng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)];
  const shuffle = <T>(items: readonly T[]): T[] => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = int(0, i);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  const bool = (p = 0.5) => next() < p;
  return { next, int, pick, shuffle, bool };
}

const WORDS = [
  "Velvet",
  "Hollow",
  "Glass",
  "Signal",
  "Harbor",
  "Static",
  "Cinder",
  "Lantern",
  "Mirage",
  "Transit",
  "Solstice",
  "Mercury",
  "Nocturne",
  "Copper",
  "Quartz",
  "Tundra",
  "Ember",
  "Shadow",
  "Horizon",
  "Kestrel",
];

const ARTISTS = [
  "Phiik",
  "Lungs",
  "steel tipped dove",
  "Thurston Moore",
  "Bonner Kramer",
  "Radiohead",
  "Fishmans",
  "Actress",
  "Beacon",
  "Blackhaine",
  "Kogumaza",
  "Erika de Casier",
  "Ryley Walker",
  "Slayyyter",
  "Slingbaum",
];

const SEPARATORS = [" & ", ", ", " / ", " + ", " × ", " and ", " feat. ", " ft. ", " with ", " x "];

const EDITION_SUFFIXES = [
  "(Deluxe Edition)",
  "(Remastered)",
  "(2025 Remaster)",
  "[Expanded Edition]",
  "(Anniversary Edition)",
  "(Seven Requiems For The Children Of Gaza)",
  "(Bonus Track Version)",
];

function escapeAttr(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

test("property: Bandcamp Daily always resolves player art_id album covers and never leaks bio/merch 00... photos", async () => {
  const rng = prng(0xbc01);
  for (let trial = 0; trial < 40; trial++) {
    const count = rng.int(2, 8);
    const items = Array.from({ length: count }, (_, idx) => {
      const artist = `${rng.pick(ARTISTS)} ${idx + 1}`;
      const title = `${rng.pick(WORDS)} ${rng.pick(WORDS)} ${trial}-${idx}`;
      const slug = `album-${trial}-${idx}`;
      const playerId = `t${rng.int(100000, 999999)}${idx}`;
      const artId = rng.int(100000000, 999999999);
      const decoyBio = `https://f4.bcbits.com/img/00${rng.int(10000000, 99999999)}_2.jpg`;
      const decoyMerch = `https://f4.bcbits.com/img/00${rng.int(10000000, 99999999)}_20.jpg`;
      return {
        artist,
        title,
        url: `https://band${idx}.bandcamp.com/album/${slug}`,
        playerId,
        artId,
        decoyBio,
        decoyMerch,
        useTracklistArt: rng.bool(),
        includePlayerDiv: rng.bool(0.75),
      };
    });

    const omitPlayerInfos = trial % 8 === 0;
    const playerInfos = rng.shuffle(items).map((item) => ({
      player_id: item.playerId,
      tralbum_url: item.url,
      ...(item.useTracklistArt ? { tracklist: [{ art_id: item.artId }] } : { art_id: item.artId }),
    }));

    const articleHtml =
      (omitPlayerInfos
        ? ""
        : `<div data-player-infos="${escapeAttr(JSON.stringify(playerInfos))}"></div>`) +
      items
        .map(
          (item) =>
            `<img class="bioimg" src="${item.decoyBio}">` +
            `<h3>${item.artist}<br><em><a href="${item.url}">${item.title}</a></em></h3>` +
            (item.includePlayerDiv ? `<div id="big-player-art-${item.playerId}"></div>` : "") +
            `<img loading="lazy" class="merch-image" src="${item.decoyMerch}">`,
        )
        .join("\n");

    const h = await harness(({ path }) => {
      if (/^\/best-of-\d{4}$/.test(path))
        return new Response(`<a href="${path}/the-best-albums-of-trial">Best</a>`);
      if (path.endsWith("/the-best-albums-of-trial")) return new Response(articleHtml);
    });

    const page = await h.plugin.browse({ page: "chart?source=bandcamp-recent" });
    const links = present(page.sections[0].links);
    assert.equal(links.length, items.length, `trial ${trial}: entry count mismatch`);
    for (let i = 0; i < items.length; i++) {
      const link = links[i];
      const expected = items[i];
      assert.equal(link.title, expected.title);
      if (omitPlayerInfos) {
        assert.equal(
          link.imageUrl,
          undefined,
          `trial ${trial} #${i}: leaked non-album photo ${link.imageUrl}`,
        );
      } else {
        assert.equal(
          link.imageUrl,
          `https://f4.bcbits.com/img/a${expected.artId}_16.jpg`,
          `trial ${trial} #${i}: wrong cover`,
        );
        assert.ok(!link.imageUrl.includes("/img/00"), "must never pick 00... bio/merch photos");
      }
    }
  }
});

test("property: multi-artist and parenthetical alias credits match members regardless of order and reject unrelated artists", async () => {
  const rng = prng(0xa171);
  const h = await harness(({ path, params }) => {
    if (path !== "/api/cloudsearch/pc") return;
    const raw = String(params.s || "");
    const match = raw.match(/Record-(\d+)/);
    if (!match) return { result: { albums: [] } };
    const spec = specs[Number(match[1])];
    // Simulate NetEase failing to return results when extra group alias is in the full query.
    if (spec.requireFallback && raw !== spec.title) return { result: { albums: [] } };
    return {
      result: {
        albums: [
          {
            id: spec.wrongId,
            name: spec.title,
            type: "专辑",
            artists: [{ id: 9999, name: spec.unrelatedArtist }],
          },
          {
            id: spec.expectedId,
            name: spec.title,
            type: "专辑",
            artists: spec.neteaseArtists.map((name, idx) => ({ id: idx + 1, name })),
          },
        ],
      },
    };
  });

  type Spec = {
    title: string;
    chartArtist: string;
    neteaseArtists: string[];
    unrelatedArtist: string;
    expectedId: number;
    wrongId: number;
    requireFallback: boolean;
  };
  const specs: Spec[] = [];

  for (let i = 0; i < 60; i++) {
    const pool = rng.shuffle(ARTISTS);
    const memberCount = rng.int(2, 4);
    const members = pool.slice(0, memberCount);
    const unrelatedArtist = pool[memberCount];
    const sep1 = rng.pick(SEPARATORS);
    const sep2 = rng.pick(SEPARATORS);
    const withGroupAlias = rng.bool(0.6);
    const groupAlias = `${rng.pick(WORDS)} Collective`;
    const chartArtist = withGroupAlias
      ? `${groupAlias} (${members.slice(0, 2).join(sep1)})${members.length > 2 ? sep2 + members.slice(2).join(sep1) : ""}`
      : members.join(sep1);
    // NetEase may credit all members in any order, or a subset of the credited members.
    const subsetLen = rng.int(1, members.length);
    const neteaseArtists = rng.shuffle(members).slice(0, subsetLen);
    specs.push({
      title: `Record-${i}`,
      chartArtist,
      neteaseArtists,
      unrelatedArtist,
      expectedId: 10000 + i,
      wrongId: 20000 + i,
      requireFallback: withGroupAlias && rng.bool(0.5),
    });
  }

  for (const [i, spec] of specs.entries()) {
    const q = new URLSearchParams({
      title: spec.title,
      artist: spec.chartArtist,
      kind: "albums",
    });
    const res = await h.plugin.browse({ page: `chart-entry?${q}` });
    assert.equal(
      res.albumId,
      String(spec.expectedId),
      `case ${i}: chartArtist="${spec.chartArtist}" vs netease=${JSON.stringify(spec.neteaseArtists)}`,
    );
    assert.deepEqual(
      res.sections[0].albums?.map((a) => a.id),
      [String(spec.expectedId)],
      `case ${i}: unrelated artist "${spec.unrelatedArtist}" must never match`,
    );
  }

  // Solo artist literally named "X" must never be stripped into empty tokens.
  const soloX = await harness(({ path }) => {
    if (path === "/api/cloudsearch/pc")
      return {
        result: {
          albums: [{ id: 88, name: "Los Angeles", type: "专辑", artists: [{ id: 1, name: "X" }] }],
        },
      };
  });
  const xRes = await soloX.plugin.browse({
    page: "chart-entry?title=Los+Angeles&artist=X&kind=albums",
  });
  assert.equal(xRes.albumId, "88");
});

test("property: subtitle/edition suffix fallback matches both directions, prefers exact titles, and rejects different titles", async () => {
  const rng = prng(0x50b7);
  for (let i = 0; i < 40; i++) {
    const core = `${rng.pick(WORDS)} ${rng.pick(WORDS)} ${i}`;
    const otherCore = `Different ${rng.pick(WORDS)} ${i}`;
    const suffix = rng.pick(EDITION_SUFFIXES);
    const artist = rng.pick(ARTISTS);
    const mode = i % 4; // 0: chart has suffix, 1: netease has suffix, 2: both exact & suffixed exist, 3: unrelated title
    const chartTitle = mode === 0 ? `${core} ${suffix}` : core;
    const h = await harness(({ path }) => {
      if (path !== "/api/cloudsearch/pc") return;
      if (mode === 0)
        return {
          result: {
            albums: [{ id: 1, name: core, type: "专辑", artist: { id: 1, name: artist } }],
          },
        };
      if (mode === 1)
        return {
          result: {
            albums: [
              { id: 2, name: `${core} ${suffix}`, type: "专辑", artist: { id: 1, name: artist } },
            ],
          },
        };
      if (mode === 2)
        return {
          result: {
            albums: [
              { id: 3, name: `${core} ${suffix}`, type: "专辑", artist: { id: 1, name: artist } },
              { id: 4, name: core, type: "专辑", artist: { id: 1, name: artist } },
            ],
          },
        };
      return {
        result: {
          albums: [
            {
              id: 5,
              name: `${otherCore} ${suffix}`,
              type: "专辑",
              artist: { id: 1, name: artist },
            },
          ],
        },
      };
    });

    const q = new URLSearchParams({ title: chartTitle, artist, kind: "albums" });
    const res = await h.plugin.browse({ page: `chart-entry?${q}` });
    if (mode === 0) assert.equal(res.albumId, "1", `case ${i} mode 0`);
    else if (mode === 1) assert.equal(res.albumId, "2", `case ${i} mode 1`);
    else if (mode === 2)
      assert.equal(res.albumId, "4", `case ${i} mode 2: exact must beat suffixed`);
    else assert.equal(res.albumId, undefined, `case ${i} mode 3: different core must not match`);
  }
});

test("property: multi-version albums and tracks always select highest subCount edition and expose albumId directly", async () => {
  const rng = prng(0x50bc);
  for (let trial = 0; trial < 40; trial++) {
    const kind = trial % 2 === 0 ? "albums" : "tracks";
    const editionCount = rng.int(2, 5);
    const artist = rng.pick(ARTISTS);
    const title = `${rng.pick(WORDS)} ${rng.pick(WORDS)} ${trial}`;
    const editions = Array.from({ length: editionCount }, (_, idx) => {
      const id = 5000 + trial * 10 + idx;
      const isDeluxe = idx > 0 && rng.bool(0.5);
      return {
        id,
        albumName:
          kind === "tracks"
            ? isDeluxe
              ? `Album ${trial} (Deluxe Edition)`
              : `Album ${trial}`
            : title,
        subCount: rng.int(10, 250000),
        commentCount: rng.int(0, 5000),
        trackCount: 10 + idx, // distinct track counts so they stay distinct editions
      };
    });

    // Compute oracle winner under the same ranking contract: subCount desc, commentCount desc, non-variant first, index asc.
    const sortedOracle = [...editions]
      .map((e, index) => ({
        ...e,
        index,
        variant: /\((?:deluxe|remaster)/i.test(e.albumName),
      }))
      .sort((a, b) => {
        if (b.subCount !== a.subCount) return b.subCount - a.subCount;
        if (b.commentCount !== a.commentCount) return b.commentCount - a.commentCount;
        if (a.variant !== b.variant) return a.variant ? 1 : -1;
        return a.index - b.index;
      });
    const winnerId = String(sortedOracle[0].id);
    const byId = new Map(editions.map((e) => [String(e.id), e]));

    const h = await harness(({ path, params }) => {
      if (path === "/api/album/detail/dynamic") {
        const e = present(byId.get(String(params.id)));
        return { subCount: e.subCount, commentCount: e.commentCount };
      }
      if (path === "/api/cloudsearch/pc" && kind === "albums") {
        return {
          result: {
            albums: editions.map((e) => ({
              id: e.id,
              name: e.albumName,
              type: "专辑",
              size: e.trackCount,
              artist: { id: 1, name: artist },
            })),
          },
        };
      }
      if (path === "/api/cloudsearch/pc" && kind === "tracks") {
        return {
          result: {
            songs: editions.map((e, idx) => ({
              id: e.id * 10 + idx,
              name: title,
              ar: [{ id: 1, name: artist }],
              al: { id: e.id, name: e.albumName, picUrl: `https://p.invalid/${e.id}.jpg` },
              dt: 180000,
            })),
          },
        };
      }
      if (path === "/api/v3/song/detail") {
        return {
          songs: editions.map((e, idx) => ({
            id: e.id * 10 + idx,
            name: title,
            ar: [{ id: 1, name: artist }],
            al: { id: e.id, name: e.albumName, picUrl: `https://p.invalid/${e.id}.jpg` },
            dt: 180000,
          })),
        };
      }
    });

    const q = new URLSearchParams({ title, artist, kind });
    const res = await h.plugin.browse({ page: `chart-entry?${q}` });
    assert.equal(res.albumId, winnerId, `trial ${trial} (${kind}): wrong winning albumId`);
    if (kind === "albums") {
      assert.deepEqual(
        res.sections[0].albums?.map((a) => a.id),
        sortedOracle.map((e) => String(e.id)),
      );
    } else {
      assert.deepEqual(
        res.sections[0].tracks?.map((t) => t.album.id),
        sortedOracle.map((e) => String(e.id)),
      );
    }
  }
});

test("property: pacedSearch bounds concurrent searches to <= 2 and recovers from transient 405 rate limits", async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  const attempts = new Map<string, number>();

  const h = await harness(
    async ({ path, params }) => {
      if (path !== "/api/cloudsearch/pc") return;
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 15));
        const q = String(params.s || "");
        const count = (attempts.get(q) ?? 0) + 1;
        attempts.set(q, count);
        // Fail first request on every 3rd query with 405 to verify retry recovery.
        const idx = Number(q.match(/Burst-(\d+)/)?.[1] ?? 0);
        if (idx % 3 === 0 && count === 1) {
          return { code: 405, message: "操作频繁，请稍候再试" };
        }
        return {
          result: {
            albums: [
              {
                id: 7000 + idx,
                name: `Burst-${idx}`,
                type: "专辑",
                artist: { id: 1, name: "PacedArtist" },
              },
            ],
          },
        };
      } finally {
        inFlight--;
      }
    },
    { fastLogin: true },
  );

  const pages = Array.from(
    { length: 6 },
    (_, i) => `chart-entry?title=Burst-${i}&artist=PacedArtist&kind=albums`,
  );
  const results = await Promise.all(pages.map((page) => h.plugin.browse({ page })));

  assert.ok(peakInFlight <= 2, `peak concurrency was ${peakInFlight}, expected <= 2`);
  results.forEach((res, i) => {
    assert.equal(res.albumId, String(7000 + i), `burst item ${i} failed to recover`);
  });
});

test("property: BEA RSS preserves ranks across img/source tags and serves stale SWR cache silently offline", async () => {
  const rng = prng(0xbea9);
  const sources = [
    { id: "bea-all", feed: "OverallChart", kind: "albums" },
    { id: "bea-2020s", feed: "BestAlbumsOfThe2020s", kind: "albums" },
    { id: "bea-1990s", feed: "BestAlbumsOfThe1990s", kind: "albums" },
    { id: "bea-jp", feed: "BestAlbums_JP", kind: "albums" },
    { id: "bea-uk", feed: "BestAlbums_UK", kind: "albums" },
    { id: "bea-us", feed: "BestAlbums_US", kind: "albums" },
    { id: "bea-tracks-all", feed: "TopRatedTracks", kind: "tracks" },
  ] as const;

  for (const src of sources) {
    const count = rng.int(3, 10);
    const rows = Array.from({ length: count }, (_, idx) => ({
      rank: idx + 1,
      title: `${rng.pick(WORDS)} ${idx + 1}`,
      artist: rng.pick(ARTISTS),
      art: `https://albumart.besteveralbums.com/albumart/0000/album_small_${idx + 1}_abc.${rng.bool() ? "jpg" : "webp"}`,
      useSourceTag: rng.bool(),
    }));
    const xml =
      "<rss><channel>" +
      rows
        .map(
          (r) =>
            `<item><title>${r.rank}. ${r.title} - ${r.artist}</title><description><![CDATA[${
              r.useSourceTag
                ? `<picture><source type="image/webp" srcset="${r.art}" /></picture>`
                : `<img src="${r.art}" />`
            }]]></description></item>`,
        )
        .join("") +
      "</channel></rss>";

    const h = await harness(({ path }) => {
      if (path === `/feeds/BestEverAlbumsdotCom_${src.feed}.xml`) return new Response(xml);
    });
    const fresh = await h.plugin.browse({ page: `chart?source=${src.id}` });
    const links = present(fresh.sections[0].links);
    assert.deepEqual(
      links.map((l) => [l.rank, l.title, l.subtitle, l.imageUrl]),
      rows.map((r) => [r.rank, r.title, r.artist, r.art]),
    );
    for (const l of links) {
      assert.equal(
        new URL(present(l.page), "https://plugin.invalid/").searchParams.get("kind"),
        src.kind,
      );
    }

    // Expire cache and disconnect network: stale SWR must still serve silently with zero error.
    const cache = structuredClone(present(h.state.get("chartCache")));
    cache[`v2:${src.id}`].at = 1;
    const offline = await harness(
      () => {
        throw new Error("offline");
      },
      { storage: { ...Object.fromEntries(h.state), chartCache: cache } },
    );
    const staleServed = await offline.plugin.browse({ page: `chart?source=${src.id}` });
    assert.deepEqual(staleServed, fresh);
  }
});

test("property: Charts index makes zero network requests and contains zero local-import charts", async () => {
  const h = await harness(() => assert.fail("Charts index must never hit the network"));
  const page = await h.plugin.browse({ page: "charts" });
  const allowedSources = new Set([
    "Pitchfork",
    "Stereogum",
    "The Quietus",
    "Bandcamp Daily",
    "Best Ever Albums",
  ]);
  const allLinks = page.sections.flatMap((s) => present(s.links));
  assert.ok(allLinks.length >= 15);
  for (const link of allLinks) {
    assert.ok(allowedSources.has(present(link.subtitle)), `unexpected source: ${link.subtitle}`);
    const page = present(link.page);
    assert.ok(page.startsWith("chart?source="), `invalid chart route: ${page}`);
    assert.ok(
      !/source=(?:rym|aoty|ra|uk|lastfm)-/.test(page),
      `local-import chart leaked onto index: ${page}`,
    );
  }
});

test("property: chart() hydrates cached NetEase covers instantly and prunes legacy cache keys on write", async () => {
  const h = await harness(
    ({ path }) => {
      if (path === "/feeds/BestEverAlbumsdotCom_OverallChart.xml")
        return new Response(
          '<rss><channel><item><title>1. Loveless - My Bloody Valentine</title><description><![CDATA[<img src="https://albumart.besteveralbums.com/albumart/0000/album_small_1_abc.jpg" />]]></description></item></channel></rss>',
        );
      if (path === "/api/cloudsearch/pc")
        return {
          result: {
            albums: [
              {
                id: 901,
                name: "Loveless",
                type: "专辑",
                picUrl: "https://p1.music.126.net/loveless-hd.jpg",
                artist: { id: 12, name: "My Bloody Valentine" },
              },
            ],
          },
        };
    },
    {
      storage: {
        chartCache: { "legacy-bea-all": { at: 1, page: { title: "Old", sections: [] } } },
        chartEntryCache: { "v2|albums|old|old": { at: 1, page: { title: "Old", sections: [] } } },
      },
    },
  );

  const first = await h.plugin.browse({ page: "chart?source=bea-all" });
  const entryPage = present(present(first.sections[0].links)[0].page);
  await h.plugin.browse({ page: entryPage });

  // Legacy keys must be pruned after writes.
  const chartCache = present(h.state.get("chartCache"));
  assert.ok(!("legacy-bea-all" in chartCache), "legacy chartCache key was not pruned");
  const entryCache = present(h.state.get("chartEntryCache"));
  assert.ok(!("v2|albums|old|old" in entryCache), "legacy chartEntryCache key was not pruned");

  // Reopening chart in a fresh instance with zero network must immediately serve the HD NetEase cover.
  const reopened = await harness(() => assert.fail("Unexpected network request"), {
    storage: Object.fromEntries(h.state),
  });
  const hydrated = await reopened.plugin.browse({ page: "chart?source=bea-all" });
  assert.equal(
    present(hydrated.sections[0].links)[0].imageUrl,
    "https://p1.music.126.net/loveless-hd.jpg?param={size}y{size}",
  );
});

test("property: rolling charts (bandcamp-recent, bea-year) refresh after 24h while archival charts stay cached", async () => {
  const now = Date.now();
  const age25h = now - 25 * 60 * 60 * 1000;
  const fetched: string[] = [];
  const h = await harness(
    ({ path }) => {
      fetched.push(path);
      if (path.includes("BestAlbumsOf"))
        return new Response(
          "<rss><channel><item><title>1. Fresh Album - Fresh Artist</title></item></channel></rss>",
        );
      if (path.includes("OverallChart"))
        return new Response(
          "<rss><channel><item><title>1. Should Not Refetch - Artist</title></item></channel></rss>",
        );
    },
    {
      storage: {
        chartCache: {
          "v2:bea-year": { at: age25h, page: { title: "Stale Year", sections: [] } },
          "v2:bea-all": { at: age25h, page: { title: "Cached All", sections: [] } },
        },
      },
    },
  );
  // 25h old: bea-year (24h TTL) triggers SWR refresh, bea-all (14d TTL) stays cached without network.
  const y1 = await h.plugin.browse({ page: "chart?source=bea-year" });
  assert.equal(y1.title, "Stale Year");
  const a1 = await h.plugin.browse({ page: "chart?source=bea-all" });
  assert.equal(a1.title, "Cached All");
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(
    fetched.some((p) => p.includes("BestAlbumsOf")),
    "bea-year should refresh after 24h",
  );
  assert.ok(!fetched.some((p) => p.includes("OverallChart")), "bea-all must not refresh at 25h");
  const y2 = await h.plugin.browse({ page: "chart?source=bea-year" });
  assert.equal(present(y2.sections[0].links)[0].title, "Fresh Album");
});

test("property: real-world title/artist variations (EP suffix, articles, inner parens, artist prefix, typos, diacritics, artist-only fallback) always match", async () => {
  const cases = [
    {
      name: "bare EP suffix",
      chartTitle: "Spring",
      chartArtist: "Bara & Isa",
      neteaseName: "Spring EP",
      neteaseArtists: ["Bara & Isa"],
      onlyOnQuery: undefined,
    },
    {
      name: "leading article The",
      chartTitle: "Rose Of Nevada (Original Score)",
      chartArtist: "Mark Jenkin",
      neteaseName: "The Rose Of Nevada (Original Score)",
      neteaseArtists: ["Mark Jenkin"],
      onlyOnQuery: undefined,
    },
    {
      name: "inner parenthetical alt title",
      chartTitle: "Untitled (Led Zeppelin IV)",
      chartArtist: "Led Zeppelin",
      neteaseName: "Led Zeppelin IV",
      neteaseArtists: ["Led Zeppelin"],
      onlyOnQuery: "Led Zeppelin IV Led Zeppelin",
    },
    {
      name: "artist-prefixed chart title",
      chartTitle: "Gelbart-TK-745",
      chartArtist: "Gelbart",
      neteaseName: "TK-745",
      neteaseArtists: ["Gelbart"],
      onlyOnQuery: undefined,
    },
    {
      name: "minor artist spelling variation",
      chartTitle: "Ora Sono Un Lago",
      chartArtist: "Bono / Burratini",
      neteaseName: "Ora Sono Un Lago",
      neteaseArtists: ["Bono / Burattini"],
      onlyOnQuery: undefined,
    },
    {
      name: "diacritic-insensitive matching",
      chartTitle: "Língua Espúria",
      chartArtist: "Kemialliset Ystävät",
      neteaseName: "Lingua Espuria",
      neteaseArtists: ["Kemialliset Ystavat"],
      onlyOnQuery: undefined,
    },
    {
      name: "artist-only fallback when title+artist returns nothing",
      chartTitle: "Vol. II",
      chartArtist: "Angine De Poitrine",
      neteaseName: "Vol.II",
      neteaseArtists: ["Angine de Poitrine"],
      onlyOnQuery: "Angine De Poitrine",
    },
    {
      name: "minor title spelling difference across streaming services",
      chartTitle: "Maramfa Musick Pro",
      chartArtist: "Serokolo 7",
      neteaseName: "Maramfa Musik Pro",
      neteaseArtists: ["Serokolo 7"],
      onlyOnQuery: "Serokolo 7",
    },
  ];

  for (const [i, tc] of cases.entries()) {
    const h = await harness(({ path, params }) => {
      if (path !== "/api/cloudsearch/pc") return;
      if (tc.onlyOnQuery && params.s !== tc.onlyOnQuery) return { result: { albums: [] } };
      return {
        result: {
          albums: [
            {
              id: 8000 + i,
              name: tc.neteaseName,
              type: "专辑",
              artists: tc.neteaseArtists.map((n, idx) => ({ id: idx + 1, name: n })),
            },
          ],
        },
      };
    });
    const q = new URLSearchParams({ title: tc.chartTitle, artist: tc.chartArtist, kind: "albums" });
    const res = await h.plugin.browse({ page: `chart-entry?${q}` });
    assert.equal(res.albumId, String(8000 + i), `failed case "${tc.name}"`);
  }

  // Fuzzy title matching must NEVER confuse numbered sequels or years (e.g. Part 1 vs Part 2).
  const sequelCheck = await harness(({ path }) => {
    if (path === "/api/cloudsearch/pc")
      return {
        result: {
          albums: [
            {
              id: 9001,
              name: "Ambient Works 2",
              type: "专辑",
              artists: [{ id: 1, name: "Aphex" }],
            },
          ],
        },
      };
  });
  const sequelRes = await sequelCheck.plugin.browse({
    page: "chart-entry?title=Ambient+Works+1&artist=Aphex&kind=albums",
  });
  assert.equal(
    sequelRes.albumId,
    undefined,
    "fuzzy title match must never confuse numbered sequels",
  );
});

test("property: parseYRC honors [offset], attaches leading spaces cleanly, and keeps monotonic word timings", async () => {
  const rng = prng(0x72c1);
  for (let trial = 0; trial < 20; trial++) {
    const offset = rng.int(-400, 400);
    const base = 2000 + trial * 1000;
    const yrc =
      `[offset:${offset}]\n` +
      `[${base},1500](${base},500,0)Hello(${base + 500},500,0) world(${base + 1000},500,0) !\n`;
    const h = await harness(({ path }) => {
      if (path === "/api/song/lyric") return { lrc: { lyric: "[00:02.00]Hello world!" } };
      if (path === "/api/song/lyric/v1") return { yrc: { lyric: yrc } };
    });
    const res = await h.plugin.lyrics({ id: String(100 + trial) });
    const line = present(res.lines)[0];
    const words = present(line.words);
    assert.equal(line.start, Math.max(0, base + offset));
    assert.equal(words[0].text, "Hello ");
    assert.equal(words[1].text, "world ");
    assert.equal(words[2].text, "!");
    for (let i = 0; i < words.length; i++) {
      assert.ok(words[i].end >= words[i].start, "word end must be >= start");
      if (i > 0) assert.ok(words[i].start >= words[i - 1].start, "word starts must be monotonic");
    }
  }
});

test("property: pure-symbol artist and album names match cleanly and never collide", async () => {
  const cases = [
    { artist: "@", title: "Autosmile", id: 9101 },
    { artist: "!!!", title: "Louden Up Now", id: 9102 },
    { artist: "†††", title: "Goodnight, God Bless, I Love U, Delete.", id: 9103 },
    { artist: "Sigur Rós", title: "()", id: 9104 },
    { artist: "Ed Sheeran", title: "+", id: 9105 },
  ];
  for (const c of cases) {
    const h = await harness(({ path }) => {
      if (path === "/api/cloudsearch/pc")
        return {
          result: {
            albums: [
              {
                id: c.id,
                name: c.title,
                type: "专辑",
                size: 11,
                artists: [{ id: 1, name: c.artist }],
              },
              {
                id: c.id + 1000,
                name: c.title,
                type: "单曲",
                size: 1,
                artists: [{ id: 1, name: c.artist }],
              },
            ],
          },
        };
    });
    const q = new URLSearchParams({ title: c.title, artist: c.artist, kind: "albums" });
    const res = await h.plugin.browse({ page: `chart-entry?${q}` });
    assert.equal(
      res.albumId,
      String(c.id),
      `pure-symbol entry (${c.artist} - ${c.title}) must match album edition`,
    );
  }
});
