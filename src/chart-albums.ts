// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import { web } from "./api.js";
import type { ServiceAlbum, ServiceSong } from "./service-types.js";
import type { Album } from "./types.js";
import { id } from "./utils.js";

function format(type = "") {
  if (["album", "lp", "专辑", "录音室专辑"].includes(type)) return 3;
  if (type === "ep") return 2;
  if (type === "single" || type === "单曲") return 1;
  return 0;
}

const key = (value = "") => value.normalize("NFKC").trim().toLowerCase();
const duration = (song: ServiceSong) => song.duration ?? song.dt ?? 0;
const artists = (song: ServiceSong) =>
  (song.artists ?? song.ar ?? []).map((artist) => key(artist.name)).join("\t");

function sameEdition(a?: ServiceAlbum, b?: ServiceAlbum) {
  if (!a?.songs?.length || !b?.songs || a.songs.length !== b.songs.length) return false;
  const label = key(a.company);
  if (
    !label ||
    label !== key(b.company) ||
    key(a.subType) !== key(b.subType) ||
    !a.publishTime ||
    !b.publishTime ||
    Math.abs(a.publishTime - b.publishTime) > 86400000
  )
    return false;
  const songs = b.songs;
  return a.songs.every((song, i) => {
    const other = songs[i];
    return (
      key(song.name) === key(other.name) &&
      artists(song) === artists(other) &&
      song.fee === other.fee &&
      song.mark === other.mark &&
      duration(song) > 0 &&
      duration(other) > 0 &&
      Math.abs(duration(song) - duration(other)) <= 150
    );
  });
}

const EDITION_TAG =
  /\b(?:deluxe|expanded|special|anniversary|remaster(?:ed)?|bonus|collector|super|edition|version|live|instrumental|demo|acoustic|karaoke|mono|stereo)\b/i;

function isVariantTitle(name = "") {
  const parens = name.match(/\(([^)]*)\)|\[([^\]]*)\]/g);
  return !!parens?.some((segment) => EDITION_TAG.test(segment));
}

async function albumStats(ids: string[]) {
  const uniqueIds = [...new Set(ids.filter(Boolean))].slice(0, 6);
  const replies = await Promise.allSettled(
    uniqueIds.map((albumId) =>
      web<{ subCount?: number; commentCount?: number }>("/api/album/detail/dynamic", {
        id: id(albumId),
      }),
    ),
  );
  const stats = new Map<string, { sub: number; comments: number }>();
  for (const [i, reply] of replies.entries()) {
    if (reply.status === "fulfilled") {
      stats.set(uniqueIds[i], {
        sub: reply.value.subCount ?? 0,
        comments: reply.value.commentCount ?? 0,
      });
    }
  }
  return stats;
}

export async function rankByAlbumPopularity<T>(
  items: T[],
  albumOf: (item: T) => { id?: string; name?: string } | undefined,
): Promise<T[]> {
  if (items.length <= 1) return items;
  const distinctIds = new Set(items.map((item) => albumOf(item)?.id || "").filter(Boolean));
  if (distinctIds.size <= 1) return items;
  const stats = await albumStats([...distinctIds]);
  const indexed = items.map((item, index) => {
    const alb = albumOf(item);
    const stat = alb?.id ? stats.get(alb.id) : undefined;
    return {
      item,
      index,
      sub: stat?.sub ?? -1,
      comments: stat?.comments ?? -1,
      variant: isVariantTitle(alb?.name),
    };
  });
  indexed.sort((a, b) => {
    if (b.sub !== a.sub) return b.sub - a.sub;
    if (b.comments !== a.comments) return b.comments - a.comments;
    if (a.variant !== b.variant) return a.variant ? 1 : -1;
    return a.index - b.index;
  });
  return indexed.map((entry) => entry.item);
}

export async function chartAlbumVersions(exact: Album[]) {
  const unique = [...new Map(exact.map((album) => [album.id, album])).values()];
  const best = Math.max(0, ...unique.map((album) => format(album.releaseType)));
  const candidates = unique.filter(
    (album) => !format(album.releaseType) || format(album.releaseType) === best,
  );
  const comparable = candidates.filter(
    (album) =>
      album.trackCount &&
      candidates.some(
        (other) =>
          other !== album &&
          other.releaseType === album.releaseType &&
          other.trackCount === album.trackCount,
      ),
  );
  const replies = await Promise.allSettled(
    comparable.map((album) => web<{ album?: ServiceAlbum }>(`/api/album/${id(album.id)}`)),
  );
  const details = new Map(
    comparable.map((album, i) => {
      const result = replies[i];
      return [album.id, result.status === "fulfilled" ? result.value.album : undefined] as const;
    }),
  );
  const editions: Album[] = [];
  for (const album of candidates) {
    if (
      !editions.some(
        (other) =>
          album.releaseType === other.releaseType &&
          sameEdition(details.get(album.id), details.get(other.id)),
      )
    )
      editions.push(album);
  }
  return rankByAlbumPopularity(editions, (album) => album);
}
