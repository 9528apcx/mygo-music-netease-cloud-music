// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { harness, pluginDirectory, present, song, songDetails, type Call } from "./harness.ts";

const mixedFollows = "/api/user/follow/users/mixed/get/v2";
const emptyFollows = { data: { records: [], page: { more: false } } };

function discovery({ path, params }: Call) {
  if (path === "/api/v3/discovery/recommend/songs")
    return { data: { dailySongs: [song(2), song(1)] } };
  if (path === "/api/v3/song/detail") return songDetails(params);
  if (path === "/api/v1/discovery/recommend/resource") return { recommend: [{ id: 20 }] };
  if (path === "/api/toplist/detail") return { list: [30, 31, 32, 33, 34].map((id) => ({ id })) };
  if (path === "/api/personalized/playlist") return { result: [{ id: 40 }] };
}

// Album and EP tracks stay inside their releases, including multi-track singles.
test("new music lists dated releases once and exposes only an automatic continuation", async () => {
  const manifest = JSON.parse(await readFile(`${pluginDirectory}/plugin.json`, "utf8"));
  const nav = present(
    manifest.navigation.find((item: { page?: string }) => item.page === "new-music"),
  );
  const published = "2026-11-19 14:05:22";
  const batch = (number: number, type: string) => ({
    code: 200,
    album: { id: number, name: `Release ${number}`, type, size: 2 },
  });
  const h = await harness(
    ({ path, params }) => {
      if (path === mixedFollows) return emptyFollows;
      if (path === "/api/subcount") return { artistCount: 0 };
      if (path === "/api/batch") {
        return {
          "/api/album/41": batch(41, "专辑"),
          "/api/album/42": batch(42, "EP"),
          "/api/album/43": batch(43, "Single"),
        };
      }
      assert.equal(path, "/api/sub/artist/new/works/song/list");
      if (params.startTimestamp === 1000)
        return {
          data: { newWorks: [{ publishTime: 500, blockType: "song", songLists: [song(6)] }] },
        };
      const release = (albumId: number, blockType: string, publishTime: number) => ({
        albumId,
        blockType,
        publishTime,
        blockTitle: { publishDate: published },
        songLists: [song(2), song(3)],
      });
      return {
        data: {
          newWorks: [
            release(41, "album", 5000),
            release(42, "album", 4000),
            release(42, "album", 3000),
            release(43, "song", 2000),
            {
              publishTime: 1000,
              blockType: "song",
              blockTitle: { publishDate: published },
              songLists: [song(1)],
            },
          ],
          hasMore: true,
        },
      };
    },
    { signedIn: true },
  );
  const first = await h.plugin.browse({ page: nav.page });
  const feed = present(first.releases);
  assert.deepEqual(
    feed.items.map((item) => [item.kind, item.album?.id, item.track?.id, item.released]),
    [
      ["Album", "41", undefined, "2026-11-19 14:05"],
      ["EP", "42", undefined, "2026-11-19 14:05"],
      ["Single", "43", undefined, "2026-11-19 14:05"],
      ["Single", undefined, "1", "2026-11-19 14:05"],
    ],
  );
  assert.equal(first.sections.length, 0);
  const refreshed = await h.plugin.browse({ page: nav.page });
  assert.deepEqual(present(refreshed.releases).items, feed.items);
  assert.equal(h.calls.filter(({ path }) => path === "/api/batch").length, 1);
  const older = await h.plugin.browse({ page: present(feed.nextPage) });
  assert.deepEqual(
    present(older.releases).items.map((item) => item.track?.id),
    ["6"],
  );
  assert.equal(present(older.releases).nextPage, undefined);
  assert.equal(present(older.releases).items[0].released, "1970-01-01 08:00");
});

// Catalogue monitoring adds a recent release omitted by the feed and uses the source subtype.
test("new music adds recent releases from tracked artists with their subtypes", async () => {
  const when = Date.now() - 48 * 60 * 60 * 1000;
  const h = await harness(
    ({ path, params }) => {
      if (path === mixedFollows) return emptyFollows;
      if (path === "/api/subcount") return { artistCount: 0 };
      if (path === "/api/sub/artist/new/works/song/list") return { data: { newWorks: [] } };
      assert.equal(path, "/api/batch");
      assert.ok(params["/api/artist/albums/7"]);
      assert.ok(params["/api/artist/albums/8"]);
      return {
        "/api/artist/albums/7": {
          code: 200,
          hotAlbums: [
            {
              id: 51,
              name: "Concert recording",
              type: "专辑",
              subType: "现场版",
              publishTime: when,
              artists: [{ id: 7, name: "First" }],
            },
            {
              id: 52,
              name: "Tape",
              type: "Mixtape",
              publishTime: when - 1,
              artists: [{ id: 7, name: "First" }],
            },
            {
              id: 53,
              name: "Remix single",
              type: "Single",
              subType: "Remix",
              publishTime: when - 2,
              artists: [{ id: 7, name: "First" }],
            },
          ],
        },
        "/api/artist/albums/8": {
          code: 200,
          hotAlbums: [
            {
              id: 51,
              name: "Concert recording",
              type: "专辑",
              subType: "现场版",
              publishTime: when,
            },
          ],
        },
      };
    },
    { signedIn: true, settings: { trackedArtists: "7, https://music.163.com/#/artist?id=8" } },
  );
  const page = await h.plugin.browse({ page: "new-music" });
  assert.deepEqual(
    present(page.releases).items.map((release) => [release.kind, release.album?.id]),
    [
      ["Live", "51"],
      ["Mixtape", "52"],
      ["Single", "53"],
    ],
  );
  assert.equal(page.description, "New songs from artists you follow");
  await h.plugin.browse({ page: "new-music" });
  assert.equal(h.calls.filter((call) => call.path === "/api/batch").length, 1);
});

// The mixed list keeps its cursor, skips users, and reports when NetEase omits follows.
test("new music syncs and deduplicates the paged artist roster in the background", async () => {
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const cursors: unknown[] = [];
  const h = await harness(
    ({ path, params }) => {
      if (path === "/api/sub/artist/new/works/song/list") return { data: { newWorks: [] } };
      if (path === "/api/subcount") return { artistCount: 3 };
      if (path === "/api/batch") return {};
      assert.equal(path, mixedFollows);
      assert.equal(params.scene, 0);
      const { cursor } = JSON.parse(String(params.page));
      cursors.push(cursor);
      return cursor === 0
        ? {
            data: {
              records: [{ artistInfo: { id: 7 } }, { userProfile: { userId: 88 } }],
              page: { cursor: "2", more: true },
            },
          }
        : {
            data: {
              records: [{ artistInfo: { id: 8 } }, { artistInfo: { id: 7 } }],
              page: { more: false },
            },
          };
    },
    { signedIn: true },
  );
  const set = h.host.storage.set;
  h.host.storage.set = (key, value) => {
    set(key, value);
    if (key === "releaseWatch" && (value as { following?: object }).following) finish();
  };
  await h.plugin.browse({ page: "new-music" });
  assert.ok(h.calls.some(({ path }) => path === mixedFollows));
  await completed;
  assert.deepEqual(cursors, [0, "2"]);
  const watch = h.state.get("releaseWatch") as { following: { ids: string[]; total: number } };
  assert.deepEqual(watch.following.ids, ["7", "8"]);
  const next = await h.plugin.browse({ page: "new-music" });
  assert.equal(next.description, "New songs from artists you follow");
  assert.equal(watch.following.total, 3);
});

// A transient follow-sync failure must not lock out retries for a full day.
test("new music retries follow sync after a transient failure", async () => {
  let followCalls = 0;
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const h = await harness(
    ({ path }) => {
      if (path === "/api/sub/artist/new/works/song/list") return { data: { newWorks: [] } };
      if (path === "/api/subcount") return { artistCount: 1 };
      if (path === "/api/batch") return {};
      assert.equal(path, mixedFollows);
      followCalls++;
      if (followCalls === 1) return { code: 500 };
      return { data: { records: [{ artistInfo: { id: 9 } }], page: { more: false } } };
    },
    { signedIn: true },
  );
  const set = h.host.storage.set;
  h.host.storage.set = (key, value) => {
    set(key, value);
    if (key === "releaseWatch" && (value as { following?: object }).following) finish();
  };
  await h.plugin.browse({ page: "new-music" });
  // Wait a microtask tick for the failed background sync to settle.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(followCalls, 1);
  assert.equal(h.state.get("releaseWatch"), undefined);

  await h.plugin.browse({ page: "new-music" });
  await completed;
  assert.equal(followCalls, 2);
  const watch = h.state.get("releaseWatch") as {
    lastFollowSync?: number;
    following: { ids: string[]; total: number };
  };
  assert.deepEqual(watch.following.ids, ["9"]);
  assert.ok(watch.lastFollowSync);
});

test("new music asks guests to sign in and handles an empty feed", async () => {
  const guest = await harness(() => assert.fail("Guest made a request"));
  await assert.rejects(guest.plugin.browse({ page: "new-music" }), { code: "signIn" });
  const signedIn = await harness(
    ({ path }) =>
      path === mixedFollows
        ? emptyFollows
        : path === "/api/subcount"
          ? { artistCount: 0 }
          : { data: { newWorks: [], hasMore: true } },
    { signedIn: true },
  );
  const page = await signedIn.plugin.browse({ page: "new-music" });
  assert.deepEqual(present(page.releases).items, []);
  assert.ok(present(page.releases).empty);
  assert.equal(present(page.releases).nextPage, undefined);
});

// Previously scanned data must not keep an artist who is absent from all tracking lists.
test("new music stops querying and showing an artist left only in the cache", async () => {
  const at = Date.now() - 86_400_000;
  const h = await harness(
    ({ path }) => {
      assert.equal(path, "/api/sub/artist/new/works/song/list");
      return { data: { newWorks: [] } };
    },
    {
      signedIn: true,
      storage: {
        releaseWatch: {
          owner: "7",
          following: { ids: [], total: 0 },
          lastFollowSync: Date.now(),
          lastRun: 0,
          artists: {
            "77": {
              checked: 0,
              releases: [
                {
                  at,
                  item: {
                    kind: "Album",
                    released: "2026-11-19",
                    album: { id: "87", name: "Old watch" },
                  },
                },
              ],
            },
          },
        },
      },
    },
  );
  const page = await h.plugin.browse({ page: "new-music" });
  assert.deepEqual(present(page.releases).items, []);
  assert.deepEqual(
    h.calls.map(({ path }) => path),
    ["/api/sub/artist/new/works/song/list"],
  );
});

// A light first page and the larger continuation must cover consecutive releases.
test("new music scans twenty artists with five releases first, then continues at offset five", async () => {
  const at = Date.now() - 86_400_000;
  const artists = Array.from({ length: 21 }, (_, i) => String(i + 100));
  const h = await harness(
    ({ path, params }) => {
      if (path === "/api/sub/artist/new/works/song/list") return { data: { newWorks: [] } };
      assert.equal(path, "/api/batch");
      const paths = Object.keys(params).filter((key) => key.startsWith("/api/artist/albums/"));
      const first = JSON.parse(String(params["/api/artist/albums/100"]));
      assert.equal(first.limit, first.offset === 0 ? 5 : 25);
      assert.equal(paths.length, first.offset === 0 ? 20 : 1);
      assert.equal(first.offset, first.limit === 5 ? 0 : 5);
      return Object.fromEntries(
        paths.map((p) => [
          p,
          {
            code: 200,
            more: p.endsWith("/100") && first.offset === 0,
            hotAlbums: p.endsWith("/100")
              ? [{ id: 200 + first.offset, name: "Release", publishTime: at }]
              : [],
          },
        ]),
      );
    },
    {
      signedIn: true,
      storage: {
        releaseWatch: {
          owner: "7",
          following: { ids: artists },
          lastFollowSync: Date.now(),
          lastRun: 0,
          artists: {},
        },
      },
    },
  );
  const page = await h.plugin.browse({ page: "new-music" });
  assert.deepEqual(
    present(page.releases).items.map((item) => item.album?.id),
    ["200", "205"],
  );
});

// Incremental scans keep older cached releases, revisit late records weekly, and only advance on success.
test("new music checks a short window until a weekly rescan is due", async () => {
  const now = Date.now();
  const day = 86_400_000;
  const cachedAt = new Date(now - 15 * day).setUTCHours(17, 42, 21, 0);
  const catalog = (id: number, daysAgo: number) => ({
    id,
    name: `Release ${id}`,
    publishTime: now - daysAgo * day,
  });
  const cached = (id: string) => ({
    at: cachedAt,
    item: {
      kind: "Album",
      released: new Date(now - 15 * day).toISOString().slice(0, 10),
      album: { id, name: "Cached" },
    },
  });
  const prior = { checked: now - day, successfulAt: now - day, fullAt: now - day };
  const nextPages: string[][] = [];
  const h = await harness(
    ({ path, params }) => {
      if (path === "/api/sub/artist/new/works/song/list") return { data: { newWorks: [] } };
      assert.equal(path, "/api/batch");
      const paths = Object.keys(params).filter((key) => key.startsWith("/api/artist/albums/"));
      const offset = JSON.parse(String(params[paths[0]])).offset;
      if (offset > 0) {
        nextPages.push(paths);
        return { "/api/artist/albums/8": { code: 200, hotAlbums: [catalog(81, 20)] } };
      }
      return {
        "/api/artist/albums/7": {
          code: 200,
          more: true,
          hotAlbums: [catalog(71, 2), catalog(72, 8)],
        },
        "/api/artist/albums/8": { code: 200, more: true, hotAlbums: [catalog(82, 8)] },
        "/api/artist/albums/9": { code: 405 },
      };
    },
    {
      signedIn: true,
      storage: {
        releaseWatch: {
          owner: "7",
          following: { ids: ["7", "8", "9"] },
          lastFollowSync: now,
          lastRun: 0,
          artists: {
            "7": { ...prior, releases: [cached("70")] },
            "8": { ...prior, fullAt: now - 8 * day, releases: [] },
            "9": { ...prior, releases: [cached("90")] },
          },
        },
      },
    },
  );

  const page = await h.plugin.browse({ page: "new-music" });
  assert.deepEqual(nextPages, [["/api/artist/albums/8"]]);
  assert.deepEqual(
    present(page.releases)
      .items.map((release) => release.album?.id)
      .sort(),
    ["70", "71", "81", "82", "90"],
  );
  assert.match(
    present(present(page.releases).items.find((release) => release.album?.id === "70")).released,
    / 01:42$/,
  );
  const stored = h.state.get("releaseWatch") as { artists: Record<string, typeof prior> };
  assert.ok(stored.artists["7"].successfulAt > prior.successfulAt);
  assert.equal(stored.artists["7"].fullAt, prior.fullAt);
  assert.ok(stored.artists["8"].fullAt > prior.fullAt);
  assert.equal(stored.artists["9"].successfulAt, prior.successfulAt);
  assert.ok(stored.artists["9"].checked > prior.checked);
});

// Podcast discovery keeps its first batch without offering unsupported append pagination.
test("podcasts omit pagination even when more popular shows are available", async () => {
  const h = await harness(({ path }) => {
    if (path === "/api/djradio/recommend/v1") return { djRadios: [{ id: 10 }] };
    if (path === "/api/djradio/hot/v1") return { djRadios: [{ id: 20 }], hasMore: true };
  });
  const page = await h.plugin.browse({ page: "podcasts" });
  assert.deepEqual(
    page.sections.flatMap((s) => (s.shows || []).map((p) => p.id)),
    ["10", "20"],
  );
  for (const section of page.sections) {
    assert.ok(!section.links?.length);
    assert.ok(!section.morePage);
  }
  assert.equal(h.calls.filter((c) => c.path === "/api/djradio/hot/v1").length, 1);
});

// Personalized playlist picks and public recommendations must remain distinct and in reference order.
test("home distinguishes daily songs, personal picks, official charts and public playlists", async () => {
  const h = await harness(discovery, { signedIn: true });
  const page = await h.plugin.home();
  assert.deepEqual(
    present(page.sections[0].tracks).map((t) => t.id),
    ["2", "1"],
  );
  assert.deepEqual(
    page.sections.slice(1).map((s) => present(s.playlists).map((p) => p.id)),
    [["20"], ["30", "31", "32", "33"], ["40"]],
  );
  const direct = await h.plugin.browse({ page: "daily" });
  assert.equal(page.sections[0].pageTitle, direct.title);
  assert.equal(page.sections[0].title, direct.subtitle);
  assert.ok(present(direct.description).includes(present(page.sections[0].subtitle)));
  assert.deepEqual(direct.sections[0].tracks, page.sections[0].tracks);
  const charts = await h.plugin.browse({ page: present(page.sections[2].morePage) });
  assert.deepEqual(
    charts.sections.flatMap((s) => present(s.playlists).map((p) => p.id)),
    ["30", "31", "32", "33", "34"],
  );
});

// Restored cookies determine personalization even before account() has completed.
test("home omits personal picks for guests but keeps them for restored sessions", async () => {
  for (const restored of [false, true]) {
    const h = await harness(discovery, {
      storage: restored ? { cookies: { MUSIC_U: "restored" } } : {},
    });
    const page = await h.plugin.home();
    assert.equal(
      h.calls.some((c) => c.path === "/api/v1/discovery/recommend/resource"),
      restored,
    );
    assert.equal(
      page.sections.some((s) => s.playlists?.some((p) => p.id === "20")),
      restored,
    );
    const direct = await h.plugin.browse({ page: "daily" });
    assert.ok(present(direct.description).includes(present(page.sections[0].subtitle)));
    assert.ok(present(page.sections[0].tracks).length);
  }
});

// Daily-song and chart failures must stay visible and retryable instead of vanishing from Home.
test("home keeps independent daily and chart retry links", async () => {
  let failing = true;
  const h = await harness(
    (call) => {
      if (
        failing &&
        ["/api/v3/discovery/recommend/songs", "/api/toplist/detail"].includes(call.path)
      )
        throw new Error("offline");
      return discovery(call);
    },
    { signedIn: true },
  );
  const page = await h.plugin.home();
  assert.deepEqual(
    present(page.sections[1].playlists).map((p) => p.id),
    ["20"],
  );
  assert.deepEqual(
    present(page.sections[3].playlists).map((p) => p.id),
    ["40"],
  );
  failing = false;
  for (const index of [0, 2]) {
    const target = present(page.sections[index].links)[0].page;
    assert.ok(new URL(target, "https://plugin.invalid/").searchParams.has("retry"));
    const recovered = await h.plugin.browse({ page: target });
    assert.ok(recovered.sections.some((s) => s.tracks?.length || s.playlists?.length));
  }
});

// A completely failed discovery load should trigger the host's whole-page retry.
test("home rejects a total discovery outage", async () => {
  const h = await harness(() => {
    throw new Error("offline");
  });
  await assert.rejects(h.plugin.home(), /offline/);
});

// Missing enriched metadata must not remove a song already present in the playlist payload.
test("playlist retains original metadata for omitted details without changing song order", async () => {
  const h = await harness(
    ({ path }) => {
      if (path === "/api/v6/playlist/detail")
        return {
          playlist: {
            id: 9,
            name: "Playlist",
            creator: { userId: 7, nickname: "Creator" },
            subscribed: true,
            description: "Description",
            trackCount: 3,
            trackIds: [3, 1, 2].map((id) => ({ id })),
            tracks: [song(2, { name: "Original song", privilege: { st: -1, pl: 0 } })],
          },
        };
      if (path === "/api/v3/song/detail")
        return {
          songs: [song(1), song(3)],
          privileges: [1, 3].map((id) => ({ id, st: 0, pl: 320000 })),
        };
    },
    { signedIn: true },
  );
  const page = await h.plugin.playlist({ id: "9" });
  assert.deepEqual(
    page.tracks.map((t) => t.id),
    ["3", "1", "2"],
  );
  assert.equal(page.tracks[2].name, "Original song");
  assert.equal(page.tracks[2].unavailable, true);
  assert.equal(page.mine, true);
  assert.equal(page.owner, "Creator");
  assert.equal(page.description, "Description");
});

// An old account's long playlist must stop requesting song batches after logout.
test("logout interrupts long playlist hydration before the next batch", async () => {
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const h = await harness(
    async ({ path, params }) => {
      if (path === "/api/logout") return {};
      if (path === "/api/v6/playlist/detail")
        return {
          playlist: {
            id: 9,
            trackIds: Array.from({ length: 501 }, (_, i) => ({ id: i + 1 })),
          },
        };
      if (path === "/api/v3/song/detail") {
        started();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return songDetails(params);
      }
    },
    { signedIn: true },
  );
  const pending = h.plugin.playlist({ id: "9" });
  const rejected = assert.rejects(pending, /account changed/i);
  await ready;
  await h.plugin.signOut();
  release();
  await rejected;
  assert.equal(h.calls.filter((c) => c.path === "/api/v3/song/detail").length, 1);
});
