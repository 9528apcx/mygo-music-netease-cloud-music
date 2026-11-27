// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import { weapi, web } from "./api.js";
import { toAlbum, toPlaylist, toTrack } from "./models.js";
import { releaseID, releaseKind, watchedReleases } from "./release-watch.js";
import type { ServiceAlbum, ServiceChart, ServicePlaylist, ServiceSong } from "./service-types.js";
import { accountNow, load, requireAccount, session } from "./session.js";
import { hydrate } from "./tracks.js";
import type { ID, Release, Section } from "./types.js";
import { retrySection, tr } from "./utils.js";

let headAlbums: { epoch: number; at: number; details: Map<string, ServiceAlbum> } | undefined;

export async function daily() {
  const generation = session.epoch;
  const result = await web<{ data?: { dailySongs?: ServiceSong[] } }>(
    "/api/v3/discovery/recommend/songs",
  );
  if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));
  const songs = result.data?.dailySongs || [];
  let tracks;
  try {
    tracks = await hydrate(songs);
  } catch {
    tracks = songs.map((song) => toTrack(song));
  }
  if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));
  return tracks;
}

export function dailyBlurb() {
  return load("cookies", {}).MUSIC_U
    ? tr("Picked for your taste, updated daily at 06:00")
    : tr("Songs everyone is listening to. Sign in for your own recommendations");
}

// NetEase's release dates use China Standard Time.
function releaseMinute(at: number) {
  return at > 0 ? new Date(at + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ") : "";
}

export async function newMusic(before: number, newest: boolean) {
  const account = requireAccount();
  const generation = session.epoch;
  const result = await weapi<{
    data?: {
      newWorks?: {
        blockType: string;
        publishTime: number;
        albumId?: ID;
        albumSongCount?: number;
        songLists?: ServiceSong[];
        blockTitle?: {
          artistId?: ID;
          artistName?: string;
          resourceName?: string;
          resourcePicUrl?: string;
          publishDate?: string;
        };
      }[];
      hasMore?: boolean;
    };
  }>("/api/sub/artist/new/works/song/list", { limit: 20, startTimestamp: before });
  if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));

  const works = result.data?.newWorks || [];
  const albumPath = (id: ID) => `/api/album/${id}`;
  const paths = new Set(
    works.filter((work) => Number(work.albumId) > 0).map((work) => albumPath(work.albumId!)),
  );
  const now = Date.now();
  const previous =
    newest && headAlbums?.epoch === generation && now - headAlbums.at < 15 * 60_000
      ? headAlbums
      : undefined;
  const missing = [...paths].filter((path) => !previous?.details.has(path));
  // The feed describes groups, but only album details say which ones are EPs.
  const observed = works.flatMap((work) => {
    const artist = String(work.blockTitle?.artistId ?? "");
    return /^[1-9]\d*$/.test(artist) ? [artist] : [];
  });
  const [fetched, watch] = await Promise.all([
    missing.length
      ? weapi<Record<string, { code: number; album?: ServiceAlbum }>>(
          "/api/batch",
          Object.fromEntries(missing.map((path) => [path, "{}"])),
        ).catch(() => undefined)
      : undefined,
    watchedReleases(account.id, observed, newest),
  ]);
  if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));

  const albums = new Map<string, ServiceAlbum>();
  for (const path of paths) {
    const source = fetched?.[path]?.album ?? previous?.details.get(path);
    if (!source) continue;
    const { id, name, picUrl, artists, artist, type, subType, size } = source;
    albums.set(path, { id, name, picUrl, artists, artist, type, subType, size });
  }
  if (newest) headAlbums = { epoch: generation, at: previous?.at ?? now, details: albums };

  const items: Release[] = [];
  const seen = new Set<string>();
  for (const work of works) {
    const song = work.songLists?.[0];
    const preview = song?.al || song?.album;
    const albumId = work.albumId && Number(work.albumId) > 0 ? work.albumId : undefined;
    const detail = albumId ? albums.get(albumPath(albumId)) : undefined;
    const type = detail?.type?.toLowerCase();
    const published = work.blockTitle?.publishDate;
    const released =
      published && published.length >= 16
        ? published.slice(0, 16).replace("T", " ")
        : releaseMinute(work.publishTime) || published || "";
    const single = type === "single" || (!type && work.blockType === "song");
    const grouped =
      albumId &&
      (!single ||
        !song ||
        (detail?.size ?? work.albumSongCount ?? work.songLists?.length ?? 0) > 1);
    if (grouped) {
      const key = `album:${albumId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const album = toAlbum({
        ...detail,
        id: albumId,
        name: detail?.name || work.blockTitle?.resourceName || preview?.name,
        picUrl: detail?.picUrl || work.blockTitle?.resourcePicUrl || preview?.picUrl,
        artists:
          detail?.artists ||
          song?.ar ||
          song?.artists ||
          (work.blockTitle?.artistId && work.blockTitle.artistName
            ? [{ id: work.blockTitle.artistId, name: work.blockTitle.artistName }]
            : undefined),
      });
      items.push({ kind: releaseKind(detail, "Release"), released, album });
    } else if (song && !seen.has(`song:${song.id}`)) {
      seen.add(`song:${song.id}`);
      items.push({ kind: releaseKind(detail, "Single"), released, track: toTrack(song) });
    }
  }
  const last = works.at(-1)?.publishTime ?? 0;
  // NetEase returns works strictly older than startTimestamp.
  const next = result.data?.hasMore && last > 0 && last < before ? last : 0;
  const included = new Set(items.map(releaseID));
  for (const { item, at } of watch) {
    const key = releaseID(item);
    if (at < next || at >= before || included.has(key)) continue;
    included.add(key);
    items.push({ ...item, released: releaseMinute(at) });
  }
  items.sort((a, b) => (a.released < b.released ? 1 : a.released > b.released ? -1 : 0));
  return { items, next };
}

export async function pickedForYou() {
  const generation = session.epoch;
  // The public "personalized" endpoint is not the listener's daily recommendations.
  // Cookies may already be restored while the host is still loading the profile.
  const signedIn = !!load("cookies", {}).MUSIC_U;
  if (!signedIn && accountNow()) requireAccount();
  if (!signedIn) return [];
  const result = await web<{ recommend?: ServicePlaylist[] }>(
    "/api/v1/discovery/recommend/resource",
  );
  if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));
  return result.recommend || [];
}

export async function recommendedPlaylists() {
  const generation = session.epoch;
  const result = await web<{ result?: ServicePlaylist[] }>("/api/personalized/playlist", {
    limit: 30,
  });
  if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));
  return result.result || [];
}

export function toChart(playlist: ServiceChart) {
  return {
    ...toPlaylist(playlist),
    description: [
      playlist.updateFrequency,
      ...(playlist.tracks || [])
        .slice(0, 3)
        .map((track, index) => `${index + 1}. ${track.first} · ${track.second}`),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

export async function charts() {
  return ((await web<{ list?: ServiceChart[] }>("/api/toplist/detail")).list || []).map(toChart);
}

export async function home() {
  const generation = session.epoch;
  const [songs, picks, rankings, playlists] = await Promise.allSettled([
    daily(),
    pickedForYou(),
    charts(),
    recommendedPlaylists(),
  ]);
  if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));
  const results = [songs, picks, rankings, playlists];
  if (!results.some((result) => result.status === "fulfilled" && result.value.length)) {
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  const sections: Section[] = [];
  // The host renders the first track section with its native daily recommendation card.
  if (songs.status === "fulfilled" && songs.value.length) {
    sections.push({
      title: tr("Daily Recommendations"),
      pageTitle: tr("Daily Song Recommendations"),
      subtitle: dailyBlurb(),
      tracks: songs.value,
    });
  } else if (songs.status === "rejected") {
    sections.push(retrySection(tr("Daily Recommendations"), "daily", songs.reason));
  }
  if (picks.status === "fulfilled" && picks.value.length) {
    sections.push({ title: tr("Picked for You Today"), playlists: picks.value.map(toPlaylist) });
  } else if (picks.status === "rejected") {
    sections.push(retrySection(tr("Picked for You Today"), "picked-for-you", picks.reason));
  }
  if (rankings.status === "fulfilled" && rankings.value.length) {
    sections.push({
      title: tr("Official Charts"),
      playlists: rankings.value.slice(0, 4),
      morePage: "charts",
    });
  } else if (rankings.status === "rejected") {
    sections.push(retrySection(tr("Official Charts"), "charts", rankings.reason));
  }
  if (playlists.status === "fulfilled" && playlists.value.length) {
    sections.push({
      title: tr("Recommended Playlists"),
      playlists: playlists.value.map(toPlaylist),
    });
  } else if (playlists.status === "rejected") {
    sections.push(retrySection(tr("Recommended Playlists"), "recommended", playlists.reason));
  }
  return { title: tr("For You"), sections };
}
