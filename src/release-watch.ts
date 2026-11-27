// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import { weapi } from "./api.js";
import { toAlbum } from "./models.js";
import type { ServiceAlbum } from "./service-types.js";
import { accountNow, load, save, session } from "./session.js";
import type { Release, ReleaseWatch } from "./types.js";
import { date, tr } from "./utils.js";

const interval = 5 * 60 * 1000;
const day = 24 * 60 * 60 * 1000;
const history = 45 * day;
const overlap = 3 * day;
const fullScanInterval = 7 * day;
const followSyncInterval = day;
let followRevision = 0;
let worker:
  | {
      owner: string;
      generation: number;
      pending?: Promise<void>;
      sync?: Promise<void>;
      timer?: ReturnType<typeof setTimeout>;
    }
  | undefined;

export function releaseKind(album: ServiceAlbum | undefined, fallback: string) {
  const type = album?.type?.trim().toLowerCase();
  const subtype = album?.subType?.trim().toLowerCase();
  for (const value of [subtype, type]) {
    if (value === "mixtape" || value === "mix tape") return tr("Mixtape");
    if (value && ["live", "现场", "现场版", "演唱会", "现场录音", "现场专辑"].includes(value))
      return tr("Live");
  }
  return tr(type === "ep" ? "EP" : type === "single" ? "Single" : type ? "Album" : fallback);
}

export function releaseID(item: Release) {
  const album = item.album?.id || item.track?.album.id;
  return album ? `album:${album}` : `track:${item.track?.id}`;
}

function watchFor(owner: string): ReleaseWatch {
  const saved = load("releaseWatch", null);
  return saved?.owner === owner ? saved : { owner, artists: {}, lastRun: 0 };
}

export function watchArtist(owner: string, artist: string, on: boolean) {
  const watch = watchFor(owner);
  followRevision++;
  if (on) {
    watch.observed = [...new Set([...(watch.observed || []), artist])];
    if (watch.artists[artist]?.removed) delete watch.artists[artist];
  } else {
    watch.observed = watch.observed?.filter((id) => id !== artist);
    watch.artists[artist] = { checked: 0, releases: [], removed: true };
  }
  save("releaseWatch", watch);
}

function artistIDs(value: string) {
  return value
    .split(/[\s,，;；]+/)
    .map(
      (part) =>
        part.match(/^https?:\/\/music\.163\.com\/(?:#\/)?artist\?id=(\d+)(?:[&#].*)?$/i)?.[1] ||
        part,
    )
    .filter((part) => /^[1-9]\d*$/.test(part) && Number.isSafeInteger(Number(part)));
}

function monitored(watch: ReleaseWatch) {
  const imported = artistIDs(host.setting("trackedArtists"));
  return [
    ...new Set([...(watch.following?.ids || []), ...(watch.observed || []), ...imported]),
  ].filter((id) => !watch.artists[id]?.removed);
}

async function syncFollowing(active: NonNullable<typeof worker>) {
  const { owner, generation } = active;
  const watch = watchFor(owner);
  const now = Date.now();
  if (watch.lastFollowSync && now - watch.lastFollowSync < followSyncInterval) return false;

  const revision = followRevision;
  const ids = new Set<string>();
  const size = 100;
  const cursors = new Set<string>(["0"]);
  let cursor: number | string = 0;
  type FollowingPage = {
    records: { artistInfo?: { id?: number | string } | null }[];
    page: { more: boolean; cursor?: string | number };
  };
  for (;;) {
    const result: { data?: FollowingPage } = await weapi("/api/user/follow/users/mixed/get/v2", {
      authority: "false",
      page: JSON.stringify({ size, cursor }),
      // The artist-only view stops earlier on large accounts. The mixed view includes more artists.
      scene: 0,
      size,
      sortType: "0",
    });
    if (session.epoch !== generation || accountNow()?.id !== owner) return false;
    const data = result.data;
    if (!data || !Array.isArray(data.records) || typeof data.page?.more !== "boolean")
      throw new Error("Invalid NetEase following page");
    for (const record of data.records) {
      const artist = String(record.artistInfo?.id ?? "");
      if (/^[1-9]\d*$/.test(artist) && Number.isSafeInteger(Number(artist))) ids.add(artist);
    }
    if (!data.page.more) break;
    const next: string | number | undefined = data.page.cursor;
    if (next == null || cursors.has(String(next)) || !data.records.length)
      throw new Error("NetEase following pagination did not advance");
    cursors.add(String(next));
    cursor = next;
  }

  const counts = await weapi<{ artistCount?: number }>("/api/subcount", {}).catch(() => undefined);
  if (session.epoch !== generation || accountNow()?.id !== owner) return false;
  const latest = watchFor(owner);
  if (followRevision !== revision) {
    // The next pass takes a fresh snapshot after an in-app follow or unfollow.
    latest.lastFollowSync = 0;
    save("releaseWatch", latest);
    return false;
  }
  const total = counts?.artistCount;
  latest.lastFollowSync = now;
  latest.following = { ids: [...ids], total };
  latest.observed = total === ids.size ? undefined : latest.observed?.filter((id) => !ids.has(id));
  save("releaseWatch", latest);
  return true;
}

async function scan(active: NonNullable<typeof worker>) {
  const { owner, generation } = active;
  const watch = watchFor(owner);
  const now = Date.now();
  if (now - watch.lastRun < interval) return;
  const batch = monitored(watch)
    .sort((a, b) => (watch.artists[a]?.checked || 0) - (watch.artists[b]?.checked || 0))
    .slice(0, 20);
  if (!batch.length) return;

  const oldest = now - history;
  const scans = new Map(
    batch.map((id) => {
      const { successfulAt = 0, fullAt = 0 } = watch.artists[id] ?? {};
      const full = !successfulAt || now - fullAt >= fullScanInterval;
      const cutoff = full ? oldest : Math.max(oldest, successfulAt - overlap);
      const releases: ReleaseWatch["artists"][string]["releases"] = [];
      return [id, { full, cutoff, releases }];
    }),
  );
  const paths = (id: string) => `/api/artist/albums/${id}`;
  let unfinished = batch;
  for (let offset = 0; unfinished.length;) {
    const pageSize = offset === 0 ? 5 : 25;
    let result: Record<string, { code: number; hotAlbums?: ServiceAlbum[]; more?: boolean }>;
    try {
      result = await weapi(
        "/api/batch",
        Object.fromEntries(
          unfinished.map((id) => [
            paths(id),
            JSON.stringify({ limit: pageSize, offset, total: true }),
          ]),
        ),
      );
    } catch (err) {
      console.log(`New release scan: ${err instanceof Error ? err.message : String(err)}`);
      for (const id of unfinished) scans.delete(id);
      break;
    }
    if (session.epoch !== generation || accountNow()?.id !== owner) return;
    unfinished = unfinished.filter((id) => {
      const response = result[paths(id)];
      if (response?.code !== 200 || !Array.isArray(response.hotAlbums)) {
        scans.delete(id);
        return false;
      }
      const { cutoff, releases } = scans.get(id)!;
      const albums = response.hotAlbums;
      for (const album of albums) {
        const at = album.publishTime ?? 0;
        if (!album.id || at < cutoff || at > now) continue;
        releases.push({
          at,
          item: { kind: releaseKind(album, "Album"), released: date(at), album: toAlbum(album) },
        });
      }
      return !!response.more && albums.length > 0 && (albums.at(-1)?.publishTime ?? 0) >= cutoff;
    });
    offset += pageSize;
  }
  if (session.epoch !== generation || accountNow()?.id !== owner) return;
  const latest = watchFor(owner);
  latest.lastRun = now;
  for (const id of batch) {
    const previous = latest.artists[id];
    if (previous?.removed) continue;
    const scan = scans.get(id);
    const entry = { ...previous, checked: now, releases: previous?.releases || [] };
    if (scan) {
      // The part before this scan's cutoff is still valid. Newer results replace the overlap.
      const byID = new Map(
        entry.releases
          .filter(({ at }) => at >= oldest && at < scan.cutoff)
          .map((release) => [releaseID(release.item), release]),
      );
      for (const release of scan.releases) byID.set(releaseID(release.item), release);
      entry.releases = [...byID.values()];
      entry.successfulAt = now;
      if (scan.full) entry.fullAt = now;
    }
    latest.artists[id] = entry;
  }
  save("releaseWatch", latest);
}

function scanDue(active: NonNullable<typeof worker>) {
  active.pending ??= scan(active).finally(() => {
    active.pending = undefined;
  });
  return active.pending;
}

async function run(active: NonNullable<typeof worker>) {
  if (session.epoch !== active.generation || accountNow()?.id !== active.owner) return;
  active.sync ??= syncFollowing(active)
    .then(async (synced) => {
      if (synced) await scanDue(active);
    })
    .catch((err) =>
      console.log(`Artist follow sync: ${err instanceof Error ? err.message : String(err)}`),
    )
    .finally(() => {
      active.sync = undefined;
    });
  await scanDue(active);
  if (session.epoch === active.generation && !active.timer) {
    active.timer = setTimeout(() => {
      active.timer = undefined;
      void run(active);
    }, interval);
  }
}

export async function watchedReleases(owner: string, observed: string[], newest: boolean) {
  const watch = watchFor(owner);
  const known = new Set([...(watch.following?.ids || []), ...(watch.observed || [])]);
  const newArtists = [...new Set(observed)].filter(
    (id) => !known.has(id) && !watch.artists[id]?.removed,
  );
  if (newArtists.length) {
    watch.observed = [...(watch.observed || []), ...newArtists];
    save("releaseWatch", watch);
  }
  if (newest) {
    if (worker?.generation !== session.epoch || worker.owner !== owner) {
      if (worker?.timer) clearTimeout(worker.timer);
      worker = { owner, generation: session.epoch };
    }
    await run(worker);
  }
  const latest = watchFor(owner);
  const cutoff = Date.now() - history;
  return monitored(latest)
    .flatMap((id) => latest.artists[id]?.releases || [])
    .filter(({ at }) => at >= cutoff);
}
