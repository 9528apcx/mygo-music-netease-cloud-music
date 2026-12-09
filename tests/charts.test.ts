// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { harness, present } from "./harness.ts";

test("Charts shows only live online sources without fetching them on the index", async () => {
  const h = await harness(() => assert.fail("Unexpected network request"));
  const page = await h.plugin.browse({ page: "charts" });
  assert.deepEqual(
    [
      ...new Set(
        page.sections.flatMap((section) => present(section.links).map((link) => link.subtitle)),
      ),
    ],
    ["Pitchfork", "Stereogum", "The Quietus", "Bandcamp Daily", "Best Ever Albums"],
  );
  assert.equal(page.sections.length, 2);
});

test("community chart imports keep ranks and survive reopening without calling the site", async () => {
  const h = await harness(() => assert.fail("Unexpected network request"));
  const page = "chart?source=rym-all";
  const original = await h.plugin.browse({ page });
  const source = present(original.chartImport);
  await h.plugin.importChart({
    source,
    text: "Rank\tArtist\tAlbum\n6\tArtist A\tAlbum A\n2\tArtist B\tAlbum B",
  });
  assert.throws(() => h.plugin.importChart({ source, text: "1\tArtist\t" }), /line 1/i);
  const restored = await harness(() => assert.fail("Unexpected network request"), {
    storage: Object.fromEntries(h.state),
  });
  const chart = await restored.plugin.browse({ page });
  assert.deepEqual(
    present(chart.sections[0].links).map((entry) => [entry.rank, entry.title]),
    [
      [2, "Album B"],
      [6, "Album A"],
    ],
  );
  assert.equal(chart.chartImport, source);
  assert.equal(chart.chartImport, original.chartImport);
});

test("Best Ever Albums keeps published RSS ranks and supports a native album lookup", async () => {
  const h = await harness(({ path }) => {
    if (path === "/feeds/BestEverAlbumsdotCom_OverallChart.xml")
      return new Response(
        "<rss><channel><item><title>7. Album &amp; More - Artist</title></item></channel></rss>",
      );
    if (path === "/api/cloudsearch/pc")
      return {
        result: { albums: [{ id: 18, name: "Album & More", artist: { id: 6, name: "Artist" } }] },
      };
  });
  const page = await h.plugin.browse({ page: "chart?source=bea-all" });
  const entry = present(page.sections[0].links)[0];
  assert.deepEqual([entry.rank, entry.title, entry.subtitle], [7, "Album & More", "Artist"]);
  const detail = await h.plugin.browse({ page: present(entry.page) });
  assert.equal(detail.sections[0].albums?.[0].id, "18");
});

test("The Quietus follows published pages and Bandcamp keeps editorial order", async () => {
  const article = "/tq-charts/albums-of-the-year-so-far/list/";
  const row = (rank: number) =>
    '<div class="chart-entry-header"><span class="number">' +
    rank +
    '.</span><h2><span><a href="/artist/artist">Artist</a><em>Album ' +
    rank +
    "</em></span></h2></div>";
  const h = await harness(({ path }) => {
    if (path === "/charts/")
      return new Response('<a href="' + article + '"><h3>Year So Far</h3></a>');
    if (path === article) return new Response(row(4) + '<a href="' + article + '2/">2</a>');
    if (path === article + "2/") return new Response(row(1));
    if (/^\/best-of-\d{4}$/.test(path))
      return new Response(
        '<a href="' + path + '/the-best-albums-of-summer">The Best Albums of Summer</a>',
      );
    if (path.endsWith("/the-best-albums-of-summer"))
      return new Response(
        '<h3>Artist A<br><em><a href="https://a.bandcamp.com/album/record">Record A</a></em></h3>' +
          '<h3>Artist B<br><a href="https://b.bandcamp.com/album/record"><em>Record B</em></a></h3>',
      );
  });
  const ranked = await h.plugin.browse({ page: "chart?source=quietus-year" });
  assert.deepEqual(
    present(ranked.sections[0].links).map((entry) => entry.rank),
    [1, 4],
  );
  const editorial = await h.plugin.browse({ page: "chart?source=bandcamp-recent" });
  assert.deepEqual(
    present(editorial.sections[0].links).map((entry) => [entry.title, entry.rank]),
    [
      ["Record A", undefined],
      ["Record B", undefined],
    ],
  );
});
test("Pitchfork's featured reissue stays separate from new albums and tracks", async () => {
  const h = await harness(() => {
    const card = (heading: string, path: string, title: string) =>
      "<h2>" +
      heading +
      '</h2><a class="summary-item__hed-link" href="/reviews/' +
      path +
      '"><h3>' +
      title +
      '</h3></a><div class="summary-item__sub-hed">Artist</div>';
    return new Response(
      card("Best New Album", "albums/new/", "New Album") +
        card("Best New Track", "new-track/", "“New Track”") +
        card("Best New Reissue", "albums/reissue/", "Reissue"),
    );
  });
  const page = await h.plugin.browse({ page: "chart?source=pitchfork-new" });
  assert.deepEqual(
    page.sections
      .slice(0, 3)
      .map((s) => [
        s.title,
        present(s.links)[0].title,
        new URL(present(present(s.links)[0].page), "https://plugin.invalid/").searchParams.get(
          "kind",
        ),
      ]),
    [
      ["Best New Albums", "New Album", "albums"],
      ["Best New Tracks", "New Track", "tracks"],
      ["Best New Reissues", "Reissue", "albums"],
    ],
  );
});

test("Pitchfork ranks stay intact and matching is deferred until a listener opens an entry", async () => {
  const article =
    "<h2>2.</h2><h2>Artist: <em>Missing</em></h2>" +
    '<div class="heading-h3">1.</div><h2>Artist: <em>Album &amp; More</em></h2>';
  const h = await harness(
    ({ path, params, options }) => {
      if (path === "/features/lists-and-guides/")
        return new Response('<a href="/story/best-albums-2026/">Albums</a>');
      if (path === "/story/best-albums-2026/") {
        assert.equal(options.headers.Cookie, undefined);
        return new Response(article);
      }
      if (path === "/api/cloudsearch/pc")
        return {
          result: {
            albums: [
              { id: 13, name: "Album & More", artist: { id: 9, name: "Someone else" } },
              { id: 14, name: "Album & More", type: "专辑", artist: { id: 8, name: "Artist" } },
              { id: 15, name: "Album & More", type: "Single", artist: { id: 8, name: "Artist" } },
              { id: 16, name: "Album & More", type: "EP", artist: { id: 8, name: "Artist" } },
            ].filter(() => params.s !== "Missing Artist"),
          },
        };
    },
    { signedIn: true },
  );
  const list = await h.plugin.browse({ page: "chart?source=pitchfork-year" });
  const entries = present(list.sections[0].links);
  assert.deepEqual(
    entries.map((item) => [item.rank, item.title]),
    [
      [1, "Album & More"],
      [2, "Missing"],
    ],
  );
  assert.ok(!h.calls.some(({ path }) => path === "/api/cloudsearch/pc"));
  const match = await h.plugin.browse({ page: present(entries[0].page) });
  assert.deepEqual(
    present(match.sections[0].albums).map((album) => album.id),
    ["14"],
  );
  const missing = await h.plugin.browse({ page: present(entries[1].page) });
  assert.equal(match.albumId, "14");
  assert.equal(missing.albumId, undefined);
  assert.equal(missing.sections[0].empty, "No matching release on NetEase Cloud Music");
  assert.ok(!missing.sections.some((s) => s.links?.length));
});

test("chart album matching folds catalog copies and selects the most-collected edition", async () => {
  for (const includeOtherEdition of [false, true]) {
    const h = await harness(({ path, params }) => {
      const ids = includeOtherEdition ? [41, 42, 43] : [41, 42];
      if (path === "/api/cloudsearch/pc")
        return {
          result: {
            albums: ids.map((id) => ({
              id,
              name: "Record",
              artist: { id: 8, name: "Artist" },
              type: "专辑",
              size: 2,
            })),
          },
        };
      if (path === "/api/album/detail/dynamic") {
        const subCount = String(params.id) === "43" ? 31000 : 1200;
        return { subCount, commentCount: 100 };
      }
      const albumID = Number(path.split("/").at(-1));
      return {
        album: {
          company: "Original Label",
          publishTime: 1781193600000,
          songs: [
            { id: albumID * 10, name: "First", duration: 180000 },
            {
              id: albumID * 10 + 1,
              name: albumID === 43 ? "Different ending" : "Second",
              duration: 210000,
            },
          ],
        },
      };
    });
    const result = await h.plugin.browse({
      page: "chart-entry?title=Record&artist=Artist&kind=albums",
    });
    assert.deepEqual(
      result.sections[0].albums?.map((album) => album.id),
      includeOtherEdition ? ["43", "41"] : ["41"],
    );
    assert.equal(result.albumId, includeOtherEdition ? "43" : "41");
  }
});

test("track chart entries jump directly to the most-collected album version and support subtitle fallback", async () => {
  const h = await harness(({ path, params }) => {
    if (path === "/api/cloudsearch/pc" && String(params.type) === "1")
      return {
        result: {
          songs: [
            {
              id: 501,
              name: "Crazy For You",
              ar: [{ id: 1, name: "Lana Del Rey" }],
              al: {
                id: 801,
                name: "The Album (Deluxe Edition)",
                picUrl: "https://p.invalid/d.jpg",
              },
              dt: 200000,
            },
            {
              id: 502,
              name: "Crazy For You",
              ar: [{ id: 1, name: "Lana Del Rey" }],
              al: { id: 802, name: "The Album", picUrl: "https://p.invalid/s.jpg" },
              dt: 200000,
            },
          ],
        },
      };
    if (path === "/api/v3/song/detail")
      return {
        songs: [
          {
            id: 501,
            name: "Crazy For You",
            ar: [{ id: 1, name: "Lana Del Rey" }],
            al: { id: 801, name: "The Album (Deluxe Edition)", picUrl: "https://p.invalid/d.jpg" },
            dt: 200000,
          },
          {
            id: 502,
            name: "Crazy For You",
            ar: [{ id: 1, name: "Lana Del Rey" }],
            al: { id: 802, name: "The Album", picUrl: "https://p.invalid/s.jpg" },
            dt: 200000,
          },
        ],
      };
    if (path === "/api/album/detail/dynamic") {
      return { subCount: String(params.id) === "802" ? 30196 : 779, commentCount: 50 };
    }
    if (path === "/api/cloudsearch/pc" && String(params.type) === "10")
      return {
        result: {
          albums: [
            {
              id: 991,
              name: "They Came Like Swallows",
              type: "专辑",
              artists: [
                { id: 2, name: "Bonner Kramer" },
                { id: 3, name: "Thurston Moore" },
              ],
            },
          ],
        },
      };
  });
  const trackResult = await h.plugin.browse({
    page: "chart-entry?title=Crazy+For+You&artist=Lana+Del+Rey&kind=tracks",
  });
  assert.equal(trackResult.albumId, "802");
  assert.equal(present(trackResult.sections[0].tracks)[0].album.id, "802");

  const subtitleAlbum = await h.plugin.browse({
    page: "chart-entry?title=They+Came+Like+Swallows+(Seven+Requiems)&artist=Thurston+Moore,+Bonner+Kramer&kind=albums",
  });
  assert.equal(subtitleAlbum.albumId, "991");
});

test("remote charts and matched entries serve instantly from persistent cache and retry 405", async () => {
  let feedHits = 0;
  let searchHits = 0;
  const h = await harness(({ path }) => {
    if (path === "/feeds/BestEverAlbumsdotCom_OverallChart.xml") {
      feedHits++;
      return new Response(
        "<rss><channel><item><title>1. Loveless - My Bloody Valentine</title></item></channel></rss>",
      );
    }
    if (path === "/api/cloudsearch/pc") {
      searchHits++;
      if (searchHits === 1) return { code: 405, message: "操作频繁，请稍候再试" };
      return {
        result: {
          albums: [
            {
              id: 901,
              name: "Loveless",
              type: "专辑",
              artist: { id: 12, name: "My Bloody Valentine" },
            },
          ],
        },
      };
    }
  });
  const first = await h.plugin.browse({ page: "chart?source=bea-all" });
  const second = await h.plugin.browse({ page: "chart?source=bea-all" });
  assert.equal(feedHits, 1);
  assert.deepEqual(second, first);

  const entryPage = present(first.sections[0].links)[0].page;
  const matched = await h.plugin.browse({ page: present(entryPage) });
  assert.equal(matched.albumId, "901");
  assert.equal(searchHits, 2);

  // Reopen in a fresh plugin instance with persisted storage: zero network requests.
  const restored = await harness(() => assert.fail("Unexpected network request"), {
    storage: Object.fromEntries(h.state),
  });
  const cachedChart = await restored.plugin.browse({ page: "chart?source=bea-all" });
  assert.equal(present(cachedChart.sections[0].links)[0].title, "Loveless");
  const cachedEntry = await restored.plugin.browse({ page: present(entryPage) });
  assert.equal(cachedEntry.albumId, "901");
});

test("Best Ever Albums supports decade, country, and track RSS feeds and serves stale cache offline", async () => {
  const year = new Date().getFullYear();
  const h = await harness(({ path }) => {
    if (path === "/feeds/BestEverAlbumsdotCom_BestAlbumsOfThe1990s.xml")
      return new Response(
        '<rss><channel><item><title>1. OK Computer - Radiohead</title><description><![CDATA[<img src="https://albumart.besteveralbums.com/1997.jpg" />]]></description></item></channel></rss>',
      );
    if (path === "/feeds/BestEverAlbumsdotCom_BestAlbums_JP.xml")
      return new Response(
        "<rss><channel><item><title>1. Long Season - Fishmans</title></item></channel></rss>",
      );
    if (path === "/feeds/BestEverAlbumsdotCom_TopRatedTracksOf" + year + ".xml")
      return new Response(
        '<rss><channel><item><title>2. Track A - Artist A</title><description><![CDATA[<picture><source type="image/webp" srcset="https://albumart.besteveralbums.com/t.webp" /></picture>]]></description></item></channel></rss>',
      );
  });
  const decade = await h.plugin.browse({ page: "chart?source=bea-1990s" });
  assert.equal(decade.title, "Best Albums of the 1990s");
  assert.deepEqual(
    [present(decade.sections[0].links)[0].title, present(decade.sections[0].links)[0].imageUrl],
    ["OK Computer", "https://albumart.besteveralbums.com/1997.jpg"],
  );

  const jp = await h.plugin.browse({ page: "chart?source=bea-jp" });
  assert.equal(jp.title, "Top Japanese Albums");
  assert.equal(present(jp.sections[0].links)[0].title, "Long Season");

  const tracks = await h.plugin.browse({ page: "chart?source=bea-tracks-year" });
  const trackLink = present(tracks.sections[0].links)[0];
  assert.equal(trackLink.imageUrl, "https://albumart.besteveralbums.com/t.webp");
  assert.equal(
    new URL(present(trackLink.page), "https://plugin.invalid/").searchParams.get("kind"),
    "tracks",
  );

  // Stale chart cache returns immediately and silently ignores network failure offline.
  const cache = structuredClone(present(h.state.get("chartCache")));
  cache["v2:bea-jp"].at = 1;
  const offline = await harness(
    () => {
      throw new Error("network down");
    },
    { storage: { ...Object.fromEntries(h.state), chartCache: cache } },
  );
  const served = await offline.plugin.browse({ page: "chart?source=bea-jp" });
  assert.equal(present(served.sections[0].links)[0].title, "Long Season");
});

test("Bandcamp Daily uses player art_id album covers instead of bio/merch photos and matches multi-artist collabs", async () => {
  const playerInfos = JSON.stringify([
    {
      player_id: "t1499325676",
      tralbum_url: "https://an0therplanet.bandcamp.com/album/people-are-not-your-friends",
      tracklist: [{ art_id: 1985487054 }],
    },
  ]).replaceAll('"', "&quot;");
  const h = await harness(({ path, params }) => {
    if (/^\/best-of-\d{4}$/.test(path))
      return new Response(
        '<a href="' + path + '/the-best-albums-of-summer">The Best Albums of Summer</a>',
      );
    if (path.endsWith("/the-best-albums-of-summer"))
      return new Response(
        '<div data-player-infos="' +
          playerInfos +
          '"></div>' +
          '<h3>Another Planet (Phiik &amp; Lungs) &amp; steel tipped dove<br><em><a href="https://an0therplanet.bandcamp.com/album/people-are-not-your-friends">People Are Not Your Friends</a></em></h3>' +
          '<div id="big-player-art-t1499325676"></div>' +
          '<img class="merch-image" src="https://f4.bcbits.com/img/0044897416_2.jpg">',
      );
    if (path === "/api/cloudsearch/pc") {
      if (params.s !== "People Are Not Your Friends") return { result: { albums: [] } };
      return {
        result: {
          albums: [
            {
              id: 777,
              name: "People Are Not Your Friends",
              type: "专辑",
              artists: [
                { id: 1, name: "Phiik" },
                { id: 2, name: "Lungs" },
                { id: 3, name: "steel tipped dove" },
              ],
            },
          ],
        },
      };
    }
  });
  const chartPage = await h.plugin.browse({ page: "chart?source=bandcamp-recent" });
  const link = present(chartPage.sections[0].links)[0];
  assert.equal(link.imageUrl, "https://f4.bcbits.com/img/a1985487054_16.jpg");
  const entry = await h.plugin.browse({ page: present(link.page) });
  assert.equal(entry.albumId, "777");
});
