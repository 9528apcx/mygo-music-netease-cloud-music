// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import { chartEntries, label, pageHTML } from "./chart-items.js";
import type { Entry } from "./chart-items.js";
import type { Browse } from "./types.js";
import { tr } from "./utils.js";

export type BeaFeedSpec = {
  feed: string;
  title: string;
  kind: "albums" | "tracks";
};

export function beaSpec(source: string): BeaFeedSpec | undefined {
  const year = new Date().getFullYear();
  switch (source) {
    case "bea-all":
      return { feed: "OverallChart", title: tr("Top Albums of All Time"), kind: "albums" };
    case "bea-year":
      return {
        feed: "BestAlbumsOf" + year,
        title: tr("Best Albums of the Year") + " · " + year,
        kind: "albums",
      };
    case "bea-prev-year":
      return {
        feed: "BestAlbumsOf" + (year - 1),
        title: tr("Best Albums of {year}", { year: year - 1 }),
        kind: "albums",
      };
    case "bea-tracks-year":
      return {
        feed: "TopRatedTracksOf" + year,
        title: tr("Best Tracks of the Year") + " · " + year,
        kind: "tracks",
      };
    case "bea-tracks-all":
      return { feed: "TopRatedTracks", title: tr("Top Tracks of All Time"), kind: "tracks" };
    case "bea-2020s":
    case "bea-2010s":
    case "bea-2000s":
    case "bea-1990s":
    case "bea-1980s":
    case "bea-1970s":
    case "bea-1960s": {
      const decade = source.slice(4);
      return {
        feed: "BestAlbumsOfThe" + decade,
        title: tr("Best Albums of the {decade}", { decade }),
        kind: "albums",
      };
    }
    case "bea-jp":
      return { feed: "BestAlbums_JP", title: tr("Top Japanese Albums"), kind: "albums" };
    case "bea-uk":
      return { feed: "BestAlbums_UK", title: tr("Top UK Albums"), kind: "albums" };
    case "bea-us":
      return { feed: "BestAlbums_US", title: tr("Top US Albums"), kind: "albums" };
    default:
      return undefined;
  }
}

export async function bestEverAlbums(source: string): Promise<Browse> {
  const spec = beaSpec(source);
  if (!spec) throw new Error(tr("Couldn't read this chart"));
  const xml = await pageHTML(
    "https://www.besteveralbums.com/feeds/BestEverAlbumsdotCom_" + spec.feed + ".xml",
  );
  const entries: Entry[] = [];
  for (const [, item] of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)) {
    const text = item.match(/<title>([\s\S]*?)<\/title>/)?.[1] || "";
    const match = label(text).match(/^(\d+)\.\s+(.+)\s+-\s+(.+)$/);
    if (!match) continue;
    const imageUrl = item.match(
      /<(?:img|source)\b[^>]*\s(?:src|srcset)="(https:\/\/albumart\.besteveralbums\.com\/[^"]+)"/,
    )?.[1];
    entries.push({
      title: match[2],
      artist: match[3],
      rank: Number(match[1]),
      kind: spec.kind,
      imageUrl,
    });
  }
  if (!entries.length) throw new Error(tr("Couldn't read this chart"));
  return {
    title: spec.title,
    subtitle: "Best Ever Albums",
    description: "BestEverAlbums.com · CC BY-NC-SA",
    sections: [chartEntries(entries)],
  };
}

const quietus = "https://thequietus.com";
const bandcamp = "https://daily.bandcamp.com";
const unquote = (title: string) => title.replace(/^[‘“"'](.+)[’”"']$/, "$1");

export async function quietusChart(monthly: boolean): Promise<Browse> {
  const archive = await pageHTML(quietus + "/charts/");
  const articles = [
    ...archive.matchAll(
      /href="((?:https:\/\/thequietus\.com)?\/tq-charts\/(albums-of-the-year(?:-so-far)?|music-of-the-month)\/[a-z0-9-]+\/)"[^>]*>\s*<h3[^>]*>([\s\S]*?)<\/h3>/gi,
    ),
  ].filter((match) => (match[2] === "music-of-the-month") === monthly);
  const article = articles[0];
  if (!article) throw new Error(tr("Couldn't read this chart"));
  const url = new URL(article[1], quietus);
  const html = await pageHTML(url.href);
  if (monthly) {
    const groups = html.split(
      /<h[23]\b[^>]*>\s*<strong>\s*(ALBUMS|TRACKS)\s*<\/strong>\s*<\/h[23]>/gi,
    );
    const sections = [];
    for (let i = 1; i + 1 < groups.length; i += 2) {
      const kind = groups[i].toUpperCase() === "TRACKS" ? "tracks" : "albums";
      const entries: Entry[] = [];
      for (const [, by, text] of groups[i + 1].matchAll(
        /<h[23]\b[^>]*>\s*<span>\s*(<a\b(?:(?!<\/h[23]>)[\s\S])*?)<em>([\s\S]*?)<\/em>/g,
      )) {
        const artist = label(by);
        const title = unquote(label(text));
        if (artist && title) entries.push({ title, artist, kind });
      }
      if (entries.length)
        sections.push(chartEntries(entries, tr(kind === "tracks" ? "Tracks" : "Albums")));
    }
    if (!sections.length) throw new Error(tr("Couldn't read this chart"));
    return {
      title: tr("Music of the Month"),
      subtitle: "The Quietus",
      description: label(article[3]),
      sections,
    };
  }

  const pageURLs = new Set<string>();
  for (const [, href] of html.matchAll(
    /href="((?:https:\/\/thequietus\.com)?\/tq-charts\/[a-z0-9/-]+\/\d+\/)"/gi,
  )) {
    const candidate = new URL(href, quietus);
    if (
      candidate.pathname.slice(
        0,
        candidate.pathname.lastIndexOf("/", candidate.pathname.length - 2) + 1,
      ) === url.pathname
    )
      pageURLs.add(candidate.href);
  }
  const pages = await Promise.all([...pageURLs].map(pageHTML));
  const entries = new Map<number, Entry>();
  for (const markup of [html, ...pages]) {
    for (const [, position, by, text] of markup.matchAll(
      /<div class=["']chart-entry-header["']>\s*<span class=["']number["']>(\d+)\.\s*<\/span>\s*<h[23][^>]*>\s*<span>([\s\S]*?)<em>([\s\S]*?)<\/em>/g,
    )) {
      const rank = Number(position);
      const artist = label(by);
      const title = label(text);
      if (artist && title) entries.set(rank, { title, artist, rank, kind: "albums" });
    }
  }
  if (!entries.size) throw new Error(tr("Couldn't read this chart"));
  return {
    title: tr("The Quietus Album Chart"),
    subtitle: "The Quietus",
    description: label(article[3]),
    sections: [chartEntries([...entries.values()].sort((a, b) => a.rank! - b.rank!))],
  };
}

function bandcampArtMap(html: string) {
  const byPlayer = new Map<string, string>();
  const byUrl = new Map<string, string>();
  const raw = html.match(/data-player-infos="([^"]+)"/)?.[1];
  if (!raw) return { byPlayer, byUrl };
  try {
    const decoded = raw
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&")
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
    const players = JSON.parse(decoded) as Array<{
      player_id?: string;
      tralbum_url?: string;
      art_id?: number;
      tracklist?: Array<{ art_id?: number }>;
    }>;
    for (const player of players) {
      const artId = player.art_id || player.tracklist?.[0]?.art_id;
      if (!artId) continue;
      const artUrl = `https://f4.bcbits.com/img/a${artId}_16.jpg`;
      if (player.player_id) byPlayer.set(player.player_id, artUrl);
      if (player.tralbum_url) byUrl.set(player.tralbum_url.replace(/\/+$/, ""), artUrl);
    }
  } catch {
    // Ignore malformed embedded player metadata and rely on album-art img tags.
  }
  return { byPlayer, byUrl };
}

export async function bandcampChart(): Promise<Browse> {
  const year = new Date().getFullYear();
  const archive = await pageHTML(bandcamp + "/best-of-" + year);
  const article = archive.match(
    /href="(\/best-of-\d{4}\/(?:the-)?best-albums-of-[a-z0-9-]+)"/i,
  )?.[1];
  if (!article) throw new Error(tr("Couldn't read this chart"));
  const html = await pageHTML(bandcamp + article);
  const { byPlayer, byUrl } = bandcampArtMap(html);
  const headings = [...html.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/g)];
  const entries: Entry[] = [];
  for (const [i, heading] of headings.entries()) {
    const albumHref = heading[1].match(/href="(https:\/\/[^"]+\/album\/[^"]+)"/)?.[1];
    if (!albumHref) continue;
    const parts = heading[1].split(/<br\s*\/?>/i);
    if (parts.length !== 2) continue;
    const artist = label(parts[0]);
    const title = label(parts[1]);
    const body = html.slice(heading.index + heading[0].length, headings[i + 1]?.index);
    const playerId = body.match(/id="big-player-art-([^"]+)"/)?.[1];
    const imageUrl =
      (playerId && byPlayer.get(playerId)) ||
      byUrl.get(albumHref.replace(/\/+$/, "")) ||
      body.match(/<img\b[^>]*\ssrc="(https:\/\/f4\.bcbits\.com\/img\/a\d+_\d+\.[^"]+)"/)?.[1];
    if (title && artist) entries.push({ title, artist, kind: "albums", imageUrl });
  }
  if (!entries.length) throw new Error(tr("Couldn't read this chart"));
  const headline = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)?.[1];
  return {
    title: tr("Bandcamp Daily Album Picks"),
    subtitle: "Bandcamp Daily",
    description: headline && label(headline),
    sections: [chartEntries(entries)],
  };
}
