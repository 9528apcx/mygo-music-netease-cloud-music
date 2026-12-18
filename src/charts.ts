// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import { chartEntries, label, pageHTML } from "./chart-items.js";
import { chartAlbumVersions, rankByAlbumPopularity } from "./chart-albums.js";
import type { Entry } from "./chart-items.js";
import { bandcampChart, beaSpec, bestEverAlbums, quietusChart } from "./charts-online.js";
import { search } from "./search.js";
import { load, save } from "./session.js";
import type { Artist, Browse, Section } from "./types.js";
import { fail, tr } from "./utils.js";

const pitchfork = "https://pitchfork.com";
const stereogum = "https://stereogum.com";
const rym = "https://rateyourmusic.com/charts/top/album";
const aoty = "https://www.albumoftheyear.org/ratings";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ENTRY_HIT_TTL = 30 * DAY;
const ENTRY_MISS_TTL = 3 * DAY;
const MAX_ENTRY_CACHE = 2000;

function chartTTL(source: string) {
  // Fast-moving editorial feed (updated multiple times per week).
  if (source === "pitchfork-new") return 12 * HOUR;
  // Daily / active rolling charts (Bandcamp Daily & current-year BEA charts).
  if (source === "bandcamp-recent" || source === "bea-year" || source === "bea-tracks-year")
    return 1 * DAY;
  // Monthly / seasonal editorial charts.
  if (source === "quietus-month" || source === "quietus-year") return 3 * DAY;
  // Annual finalized lists, all-time rankings, decades, and country charts.
  return 14 * DAY;
}

const pendingCharts = new Map<string, Promise<Browse>>();
const pendingEntries = new Map<string, Promise<Browse>>();
let activeSearches = 0;
const searchWaiters: Array<() => void> = [];
let searchCooldownUntil = 0;
let lastSearchStart = 0;
let recentSearchStarts: number[] = [];

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRateLimited(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return /\(405\)|操作频繁|\(-460\)|risky network/i.test(message);
}

function acquireSearchSlot(): Promise<void> {
  if (activeSearches < 1) {
    activeSearches++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    searchWaiters.push(() => {
      activeSearches++;
      resolve();
    });
  });
}

function releaseSearchSlot() {
  activeSearches--;
  const next = searchWaiters.shift();
  if (next) next();
}

async function pacedSearch<T>(task: () => Promise<T>): Promise<T> {
  await acquireSearchSlot();
  try {
    const now = Date.now();
    recentSearchStarts = recentSearchStarts.filter((at) => now - at < 4000);
    const gap = recentSearchStarts.length >= 3 ? 380 : 140;
    const minStart = Math.max(searchCooldownUntil, lastSearchStart + gap);
    if (minStart > now) {
      lastSearchStart = minStart;
      await pause(minStart - now);
    } else {
      lastSearchStart = now;
    }
    recentSearchStarts.push(Date.now());
    for (let attempt = 0; ; attempt++) {
      try {
        return await task();
      } catch (err) {
        if (!isRateLimited(err) || attempt >= 2) {
          if (isRateLimited(err)) searchCooldownUntil = Date.now() + 6000;
          throw err;
        }
        const delay = 1500 * (attempt + 1);
        searchCooldownUntil = Date.now() + delay;
        await pause(delay);
      }
    }
  } finally {
    releaseSearchSlot();
  }
}

function saveEntryCache(key: string, page: Browse) {
  const existing = load("chartEntryCache", {});
  const cache: Record<string, { at: number; page: Browse }> = {};
  for (const [k, v] of Object.entries(existing)) {
    if (k.startsWith("v5|")) cache[k] = v;
  }
  cache[key] = { at: Date.now(), page };
  const keys = Object.keys(cache);
  if (keys.length > MAX_ENTRY_CACHE) {
    keys.sort((a, b) => cache[a].at - cache[b].at);
    for (const stale of keys.slice(0, keys.length - MAX_ENTRY_CACHE)) delete cache[stale];
  }
  save("chartEntryCache", cache);
}

function communityCharts() {
  const year = new Date().getFullYear();
  const charts = [
    {
      id: "rym-year",
      cover: "rym",
      title: tr("Top Albums This Year"),
      url: rym + "/" + year + "/",
    },
    { id: "rym-all", cover: "rym", title: tr("Top Albums of All Time"), url: rym + "/all-time/" },
    { id: "rym-jazz", cover: "rym", title: tr("Top Jazz Albums"), url: rym + "/all-time/g:jazz/" },
    {
      id: "rym-hip-hop",
      cover: "rym",
      title: tr("Top Hip-Hop Albums"),
      url: rym + "/all-time/g:hip-hop/",
    },
    {
      id: "aoty-critics",
      cover: "aoty",
      title: tr("Highest Rated by Critics"),
      url: aoty + "/6-highest-rated/" + year + "/1",
    },
    {
      id: "aoty-users",
      cover: "aoty",
      title: tr("Highest Rated by Users"),
      url: aoty + "/user-highest-rated/" + year + "/",
    },
  ];
  return [
    ...charts.map((item) => ({
      ...item,
      subtitle: item.cover === "rym" ? "Rate Your Music" : "Album of the Year",
      kind: "albums" as const,
    })),
    {
      id: "ra-tracks",
      cover: "ra",
      title: tr("Best Tracks of the Year"),
      subtitle: "Resident Advisor",
      kind: "tracks" as const,
      url: "local:ra-tracks",
    },
    {
      id: "uk-albums",
      cover: "uk",
      title: tr("UK Albums Chart"),
      subtitle: "UK Official Charts",
      kind: "albums" as const,
      url: "local:uk-albums",
    },
    {
      id: "lastfm-shoegaze",
      cover: "lastfm",
      title: "Shoegaze",
      subtitle: "Last.fm",
      kind: "albums" as const,
      url: "local:lastfm-shoegaze",
    },
    {
      id: "lastfm-ambient",
      cover: "lastfm",
      title: "Ambient",
      subtitle: "Last.fm",
      kind: "albums" as const,
      url: "local:lastfm-ambient",
    },
    {
      id: "lastfm-jazz",
      cover: "lastfm",
      title: "Jazz",
      subtitle: "Last.fm",
      kind: "albums" as const,
      url: "local:lastfm-jazz",
    },
    {
      id: "lastfm-experimental",
      cover: "lastfm",
      title: "Experimental",
      subtitle: "Last.fm",
      kind: "albums" as const,
      url: "local:lastfm-experimental",
    },
    {
      id: "lastfm-post-punk",
      cover: "lastfm",
      title: "Post-Punk",
      subtitle: "Last.fm",
      kind: "albums" as const,
      url: "local:lastfm-post-punk",
    },
    {
      id: "lastfm-hip-hop",
      cover: "lastfm",
      title: "Hip-Hop",
      subtitle: "Last.fm",
      kind: "albums" as const,
      url: "local:lastfm-hip-hop",
    },
    {
      id: "lastfm-electronic",
      cover: "lastfm",
      title: "Electronic",
      subtitle: "Last.fm",
      kind: "albums" as const,
      url: "local:lastfm-electronic",
    },
  ];
}

export function charts(): Browse {
  const prevYear = new Date().getFullYear() - 1;
  return {
    title: tr("Charts"),
    sections: [
      {
        title: tr("Editorial Charts"),
        links: [
          {
            title: tr("Best New Music"),
            subtitle: "Pitchfork",
            page: "chart?source=pitchfork-new",
            chartCover: "pitchfork",
          },
          {
            title: tr("Best Albums of the Year"),
            subtitle: "Pitchfork",
            page: "chart?source=pitchfork-year",
            chartCover: "pitchfork",
          },
          {
            title: tr("Best Albums of the Year"),
            subtitle: "Stereogum",
            page: "chart?source=stereogum-year",
            chartCover: "stereogum",
          },
          {
            title: tr("The Quietus Album Chart"),
            subtitle: "The Quietus",
            page: "chart?source=quietus-year",
            chartCover: "quietus",
          },
          {
            title: tr("Music of the Month"),
            subtitle: "The Quietus",
            page: "chart?source=quietus-month",
            chartCover: "quietus",
          },
          {
            title: tr("Bandcamp Daily Album Picks"),
            subtitle: "Bandcamp Daily",
            page: "chart?source=bandcamp-recent",
            chartCover: "bandcamp",
          },
        ],
      },
      {
        title: tr("Community Charts"),
        links: [
          {
            title: tr("Top Albums of All Time"),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-all",
            chartCover: "bea",
          },
          {
            title: tr("Top Albums This Year"),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-year",
            chartCover: "bea",
          },
          {
            title: tr("Best Albums of {year}", { year: prevYear }),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-prev-year",
            chartCover: "bea",
          },
          {
            title: tr("Best Tracks of the Year"),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-tracks-year",
            chartCover: "bea",
          },
          {
            title: tr("Best Albums of the {decade}", { decade: "2020s" }),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-2020s",
            chartCover: "bea",
          },
          {
            title: tr("Best Albums of the {decade}", { decade: "2010s" }),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-2010s",
            chartCover: "bea",
          },
          {
            title: tr("Best Albums of the {decade}", { decade: "2000s" }),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-2000s",
            chartCover: "bea",
          },
          {
            title: tr("Best Albums of the {decade}", { decade: "1990s" }),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-1990s",
            chartCover: "bea",
          },
          {
            title: tr("Best Albums of the {decade}", { decade: "1980s" }),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-1980s",
            chartCover: "bea",
          },
          {
            title: tr("Best Albums of the {decade}", { decade: "1970s" }),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-1970s",
            chartCover: "bea",
          },
          {
            title: tr("Best Albums of the {decade}", { decade: "1960s" }),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-1960s",
            chartCover: "bea",
          },
          {
            title: tr("Top Japanese Albums"),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-jp",
            chartCover: "bea",
          },
          {
            title: tr("Top UK Albums"),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-uk",
            chartCover: "bea",
          },
          {
            title: tr("Top US Albums"),
            subtitle: "Best Ever Albums",
            page: "chart?source=bea-us",
            chartCover: "bea",
          },
        ],
      },
    ],
  };
}

function coverIn(markup: string, site: string) {
  const matches = [...markup.matchAll(/<img\b[^>]*\ssrc="([^"]+)"/g)];
  const origin =
    site === pitchfork ? "https://media.pitchfork.com/" : "https://lede-admin.stereogum.com/";
  for (const match of matches.reverse()) {
    const image = label(match[1]);
    if (image.startsWith(origin)) {
      if (site === pitchfork) return image.replace(/\/w_\d+/, "/w_400");
      const url = new URL(image);
      url.searchParams.set("w", "400");
      return url.href;
    }
  }
}

export function importChart({ source, text }: { source: string; text: string }) {
  if (!communityCharts().some((item) => item.url === source))
    throw fail("unavailable", tr("Page not found"));
  if (typeof text !== "string" || text.length > 100000)
    throw fail("unavailable", tr("Paste up to 200 chart entries."));
  const rows = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => line.trim());
  const columns = rows[0]
    ?.trim()
    .toLowerCase()
    .split(/\s*\t\s*/);
  const heading = columns?.join("\t");
  if (/^(?:rank\t)?artist\t(?:album|track|title)$/.test(heading || "")) rows.shift();
  if (!rows.length || rows.length > 200)
    throw fail("unavailable", tr("Paste up to 200 chart entries."));
  const entries = new Map<number, { rank: number; artist: string; title: string }>();
  for (const [i, line] of rows.entries()) {
    const fields = (
      line.includes("\t") ? line.split("\t") : line.split(/\s+[–—]\s+(.+)$/).slice(0, 2)
    ).map((value) => value.trim());
    const [artist, title] = fields.length === 3 ? fields.slice(1) : fields;
    const rank = fields.length === 3 ? Number(fields[0]) : i + 1;
    if (
      (fields.length !== 2 && fields.length !== 3) ||
      !artist ||
      !title ||
      !Number.isSafeInteger(rank) ||
      rank < 1 ||
      entries.has(rank)
    )
      throw fail(
        "unavailable",
        tr("Check the rank, artist, and title on line {line}.", { line: i + 1 }),
      );
    entries.set(rank, { rank, artist, title });
  }
  save("importedCharts", {
    ...load("importedCharts", {}),
    [source]: [...entries.values()].sort((a, b) => a.rank - b.rank),
  });
}

async function fetchRemoteChart(source: string): Promise<Browse> {
  if (beaSpec(source)) return bestEverAlbums(source);
  if (source === "quietus-year" || source === "quietus-month")
    return quietusChart(source === "quietus-month");
  if (source === "bandcamp-recent") return bandcampChart();
  if (source === "pitchfork-new") {
    const url = pitchfork + "/best/";
    const html = await pageHTML(url);
    const groups = new Map<string, Map<string, Entry>>();
    const markers = [...html.matchAll(/>Best New (Album|Track|Reissue)s?</g)];
    for (const [i, marker] of markers.entries()) {
      const group = marker[1];
      const markup = html.slice(marker.index, markers[i + 1]?.index);
      const cards = markup.matchAll(
        /<a\b[^>]*class="[^"]*summary-item__hed-link[^"]*"[^>]*href="(\/reviews\/[^"]+)"[^>]*>\s*<h3\b[^>]*>([\s\S]*?)<\/h3>\s*<\/a>\s*<div\b[^>]*class="[^"]*summary-item__sub-hed[^"]*"[^>]*>([\s\S]*?)<\/div>/g,
      );
      const entries = groups.get(group) ?? new Map<string, Entry>();
      let previousCard = 0;
      for (const card of cards) {
        const [, path, text, by] = card;
        const title = label(text).replace(/^[“"](.+)[”"]$/, "$1");
        const artist = label(by);
        const kind = group === "Track" ? "tracks" : "albums";
        const imageUrl = coverIn(markup.slice(previousCard, card.index), pitchfork);
        previousCard = card.index + card[0].length;
        if (title && artist) entries.set(path, { title, artist, kind, imageUrl });
      }
      if (entries.size) groups.set(group, entries);
    }
    if (!groups.size) throw new Error(tr("Couldn't read this chart"));
    const sections = [...groups].map(([group, entries]) =>
      chartEntries([...entries.values()], tr("Best New " + group + "s")),
    );
    return {
      title: tr("Best New Music"),
      subtitle: "Pitchfork",
      sections,
    };
  }
  if (source !== "pitchfork-year" && source !== "stereogum-year")
    throw fail("unavailable", tr("Page not found"));
  const isPitchfork = source === "pitchfork-year";
  const site = isPitchfork ? pitchfork : stereogum;
  const index =
    site + (isPitchfork ? "/features/lists-and-guides/" : "/category/lists/year-in-review");
  const pathPattern = isPitchfork
    ? /href="(\/(?:story|features\/lists-and-guides)\/best-albums-(20\d\d)\/)"/g
    : /href="(\/\d+\/the-\d+-best-albums-of-(20\d\d)\/lists\/year-in-review(?:\/[0-9-]+-in-review)?)"/g;
  const links = [...(await pageHTML(index)).matchAll(pathPattern)].sort(
    (a, b) => Number(b[2]) - Number(a[2]),
  );
  const latest = links[0];
  if (!latest) throw new Error(tr("Couldn't read this chart"));
  const url = site + latest[1];
  const html = await pageHTML(url);
  const headings = isPitchfork
    ? /(?:<div\b[^>]*class="heading-h3"[^>]*>\s*(\d+)\.\s*<\/div>|<h2\b[^>]*>\s*(\d+)\.\s*<\/h2>)\s*<h2\b[^>]*>([\s\S]*?)<\/h2>/g
    : /<span class="FlexListItem_marker__[^"]*">\s*(\d+)\s*<\/span>(?:(?!FlexListItem_marker__)[\s\S])*?<h2\b[^>]*>([\s\S]*?)<\/h2>/g;
  const entries = new Map<number, Entry>();
  let previousHeading = 0;
  for (const match of html.matchAll(headings)) {
    const rank = Number(match[1] || (isPitchfork ? match[2] : 0));
    const heading = isPitchfork ? match[3] : match[2];
    const parts = heading.match(
      isPitchfork
        ? /^([\s\S]+?):\s*<em>([\s\S]+?)<\/em>/
        : /^([\s\S]+?)\s+-\s+<em>([\s\S]+?)<\/em>/,
    );
    if (!parts) continue;
    const artist = label(parts[1]);
    const title = label(parts[2]);
    const imageMarkup = isPitchfork ? html.slice(previousHeading, match.index) : match[0];
    const imageUrl = coverIn(imageMarkup, site);
    previousHeading = match.index + match[0].length;
    if (rank && title && artist)
      entries.set(rank, { title, artist, rank, kind: "albums", imageUrl });
  }
  if (!entries.size) throw new Error(tr("Couldn't read this chart"));
  const ranked = [...entries.values()].sort((a, b) => a.rank! - b.rank!);
  return {
    title: tr("Best Albums of the Year") + " · " + latest[2],
    subtitle: isPitchfork ? "Pitchfork" : "Stereogum",
    sections: [chartEntries(ranked)],
  };
}

function chartCacheKey(source: string) {
  return `v2:${source}`;
}

function entryCacheKey(kind: string, artist: string, title: string) {
  return `v5|${kind}|${normalize(artist)}|${normalize(title)}`;
}

function matchedCoverOf(page?: Browse) {
  const sec = page?.sections[0];
  return sec?.albums?.[0]?.imageUrl || sec?.tracks?.[0]?.album?.imageUrl || undefined;
}

function hydrateChartCovers(page: Browse): Browse {
  const entryCache = load("chartEntryCache", {});
  let changed = false;
  const sections = page.sections.map((section) => {
    if (!section.links?.length) return section;
    let sectionChanged = false;
    const links = section.links.map((link) => {
      if (link.imageUrl && !link.imageUrl.includes("/album_small_")) return link;
      if (!link.page?.startsWith("chart-entry?")) return link;
      const q = new URLSearchParams(link.page.slice("chart-entry?".length));
      const title = q.get("title");
      const artist = q.get("artist");
      const kind = q.get("kind");
      if (!title || !artist || !kind) return link;
      const cover = matchedCoverOf(entryCache[entryCacheKey(kind, artist, title)]?.page);
      if (!cover) return link;
      sectionChanged = true;
      changed = true;
      return { ...link, imageUrl: cover };
    });
    return sectionChanged ? { ...section, links } : section;
  });
  return changed ? { ...page, sections } : page;
}

function saveChartCache(key: string, page: Browse) {
  const existing = load("chartCache", {});
  const cache: Record<string, { at: number; page: Browse }> = {};
  for (const [k, v] of Object.entries(existing)) {
    if (k.startsWith("v2:")) cache[k] = v;
  }
  cache[key] = { at: Date.now(), page };
  save("chartCache", cache);
}

function refreshRemoteChart(source: string): Promise<Browse> {
  const active = pendingCharts.get(source);
  if (active) return active;
  const key = chartCacheKey(source);
  const task = fetchRemoteChart(source)
    .then((page) => {
      saveChartCache(key, page);
      return hydrateChartCovers(page);
    })
    .finally(() => {
      pendingCharts.delete(source);
    });
  pendingCharts.set(source, task);
  return task;
}

export async function chart(source: string | null): Promise<Browse> {
  if (!source) throw fail("unavailable", tr("Page not found"));
  const community = communityCharts().find((item) => item.id === source);
  if (community) {
    const entries = load("importedCharts", {})[community.url] || [];
    return {
      title: community.title,
      subtitle: community.subtitle,
      chartImport: community.url,
      description: entries.length
        ? tr("Local chart · {count} entries", { count: entries.length })
        : undefined,
      sections: entries.length
        ? [chartEntries(entries.map((entry) => ({ ...entry, kind: community.kind })))]
        : [{ empty: tr("Import a local copy to browse this chart here.") }],
    };
  }
  const cached = load("chartCache", {})[chartCacheKey(source)];
  if (cached?.page) {
    if (Date.now() - cached.at >= chartTTL(source)) {
      void refreshRemoteChart(source).catch(() => undefined);
    }
    return hydrateChartCovers(cached.page);
  }
  return refreshRemoteChart(source);
}

const normalize = (s: string) => {
  const folded = s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const alnum = folded.replace(/[^\p{L}\p{N}]/gu, "");
  return alnum || folded.replace(/\s+/g, "");
};

const stripLeadingArticle = (s: string) => s.replace(/^(?:the|a|an)\s+/i, "").trim();

const splitArtistNames = (s: string) =>
  s
    .split(/[&,/+×()[\]]/)
    .flatMap((part) =>
      part
        .trim()
        .split(
          /(?:^(?:and|feat\.?|ft\.?|with|vs\.?|x)\s+|\s+(?:and|feat\.?|ft\.?|with|vs\.?|x)\s+)/i,
        ),
    )
    .map((part) => normalize(stripLeadingArticle(part)))
    .filter(Boolean);

function editDistance(a: string, b: string) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diag : 1 + Math.min(prev[j], prev[j - 1], diag);
      diag = temp;
    }
  }
  return prev[b.length];
}

function tokenClose(a: string, b: string) {
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  const maxDist = minLen >= 8 ? 2 : minLen >= 5 ? 1 : 0;
  return maxDist > 0 && editDistance(a, b) <= maxDist;
}

function artistMatches(itemArtists: Artist[] | undefined, chartArtist: string) {
  const names = (itemArtists || [])
    .map((a) => normalize(stripLeadingArticle(a.name)))
    .filter(Boolean);
  const by = normalize(stripLeadingArticle(chartArtist));
  if (!names.length || !by) return false;
  if (names.includes(by) || names.join("") === by) return true;
  const chartTokens = splitArtistNames(chartArtist);
  const itemTokens = (itemArtists || []).flatMap((a) => splitArtistNames(a.name));
  if (!chartTokens.length || !itemTokens.length) return false;
  return (
    itemTokens.every((token) => chartTokens.some((c) => tokenClose(token, c))) ||
    chartTokens.every((token) => itemTokens.some((c) => tokenClose(token, c)))
  );
}

const NON_ALT_PAREN =
  /\b(?:deluxe|expanded|special|anniversary|remaster(?:ed)?|bonus|edition|version|live|instrumental|demo|acoustic|explicit|clean|score|soundtrack|ost|original)\b/i;

const stripSubtitle = (s: string) =>
  s.replace(/\s*(?:\([^)]*\)|\[[^\]]*\])\s*$/g, "").trim() || s.trim();

const stripFormatSuffix = (s: string) =>
  s
    .replace(
      /\s*(?:[-–—:]\s*)?\b(?:ep|lp|single|ost|deluxe(?:\s+edition)?|remaster(?:ed)?|expanded(?:\s+edition)?)\b\s*$/i,
      "",
    )
    .trim();

const canonicalTitle = (s: string) =>
  normalize(stripLeadingArticle(stripFormatSuffix(stripSubtitle(s))));

function stripArtistPrefix(title: string, artist: string) {
  const cleanArtist = artist.trim();
  if (!cleanArtist) return title;
  const escaped = cleanArtist.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = title.replace(new RegExp(`^${escaped}\\s*[-–—:]\\s*`, "i"), "").trim();
  return stripped || title;
}

function innerParenTitles(title: string) {
  const out: string[] = [];
  for (const [, inner] of title.matchAll(/\(([^)]+)\)/g)) {
    const clean = inner.trim();
    if (normalize(clean).length >= 3 && !NON_ALT_PAREN.test(clean)) out.push(clean);
  }
  return out;
}

const digitsOf = (s: string) => s.replace(/\D+/g, "");

function titleClose(a: string, b: string) {
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  if (minLen < 6) return false;
  // Never confuse numbered sequels, volumes, or years (e.g. "Part 1" vs "Part 2").
  if (digitsOf(a) !== digitsOf(b)) return false;
  const maxDist = minLen >= 10 ? 2 : 1;
  return editDistance(a, b) <= maxDist;
}

export async function chartEntry(q: URLSearchParams): Promise<Browse> {
  const title = q.get("title");
  const artist = q.get("artist");
  const kind = q.get("kind");
  if (!title || !artist || (kind !== "albums" && kind !== "tracks"))
    throw fail("unavailable", tr("Page not found"));
  const cacheKey = entryCacheKey(kind, artist, title);
  const cached = load("chartEntryCache", {})[cacheKey];
  if (cached?.page) {
    const matched = !!(
      cached.page.albumId ||
      cached.page.sections[0]?.albums?.length ||
      cached.page.sections[0]?.tracks?.length
    );
    const ttl = matched ? ENTRY_HIT_TTL : ENTRY_MISS_TTL;
    if (Date.now() - cached.at < ttl) return cached.page;
  }
  const active = pendingEntries.get(cacheKey);
  if (active) return active;

  const task = (async () => {
    const withoutArtist = stripArtistPrefix(title, artist);
    const innerAlts = innerParenTitles(title);
    const titleVariants = [...new Set([title, withoutArtist, ...innerAlts].filter(Boolean))];
    const exactTargets = new Set(titleVariants.map(normalize).filter(Boolean));
    const relaxedTargets = [
      ...new Set(titleVariants.map(canonicalTitle).filter((value) => value.length >= 3)),
    ];
    const relaxedSet = new Set(relaxedTargets);
    const exactMatch = (item: { name: string; artists?: Artist[] }) =>
      exactTargets.has(normalize(item.name)) && artistMatches(item.artists, artist);
    const relaxedMatch = (item: { name: string; artists?: Artist[] }) =>
      relaxedSet.has(canonicalTitle(item.name)) && artistMatches(item.artists, artist);
    const fuzzyMatch = (item: { name: string; artists?: Artist[] }) => {
      if (!artistMatches(item.artists, artist)) return false;
      const cand = canonicalTitle(item.name);
      return relaxedTargets.some((target) => titleClose(cand, target));
    };
    const filterMatches = <T extends { name: string; artists?: Artist[] }>(items: T[]) => {
      const exact = items.filter(exactMatch);
      if (exact.length) return exact;
      const relaxed = items.filter(relaxedMatch);
      return relaxed.length ? relaxed : items.filter(fuzzyMatch);
    };

    const query = title + " " + artist;
    const section: Section = { empty: tr("No matching release on NetEase Cloud Music") };
    const alternatives: Section = { title: tr("Similar results on NetEase Cloud Music") };
    const hasMultiArtist = /[&,/+×()[\]]|\s+(?:and|feat\.?|ft\.?|with|vs\.?|x)\s+/i.test(artist);
    const strippedTitle = stripSubtitle(title);

    const fallbackQueries: string[] = [];
    for (const alt of innerAlts) fallbackQueries.push(`${alt} ${artist}`);
    if (withoutArtist !== title) fallbackQueries.push(`${withoutArtist} ${artist}`);
    if (hasMultiArtist || strippedTitle !== title) fallbackQueries.push(strippedTitle);
    const seenQueries = new Set([query]);
    const uniqueFallbacks = fallbackQueries.filter((qStr) => {
      const trimmed = qStr.trim();
      if (!trimmed || seenQueries.has(trimmed)) return false;
      seenQueries.add(trimmed);
      return true;
    });

    if (kind === "albums") {
      let { albums } = await pacedSearch(() => search({ query, kind }));
      let matched = filterMatches(albums);
      for (const fq of uniqueFallbacks.slice(0, 2)) {
        if (matched.length) break;
        const retry = await pacedSearch(() => search({ query: fq, kind }));
        matched = filterMatches(retry.albums);
        if (!albums.length) albums = retry.albums;
      }
      if (
        !matched.length &&
        albums.filter((album) => artistMatches(album.artists, artist)).length < 3 &&
        !seenQueries.has(artist.trim())
      ) {
        const retry = await pacedSearch(() => search({ query: artist, kind }));
        matched = filterMatches(retry.albums);
        if (!albums.length) albums = retry.albums;
      }
      section.albums = await chartAlbumVersions(matched);
      if (!section.albums.length) alternatives.albums = albums.slice(0, 4);
    } else {
      let { tracks } = await pacedSearch(() => search({ query, kind }));
      let matched = filterMatches(tracks);
      for (const fq of uniqueFallbacks.slice(0, 2)) {
        if (matched.length) break;
        const retry = await pacedSearch(() => search({ query: fq, kind }));
        matched = filterMatches(retry.tracks);
        if (!tracks.length) tracks = retry.tracks;
      }
      if (
        !matched.length &&
        tracks.filter((track) => artistMatches(track.artists, artist)).length < 3 &&
        !seenQueries.has(artist.trim())
      ) {
        const retry = await pacedSearch(() => search({ query: artist, kind }));
        matched = filterMatches(retry.tracks);
        if (!tracks.length) tracks = retry.tracks;
      }
      const uniqueTracks = [...new Map(matched.map((track) => [track.id, track])).values()];
      section.tracks = await rankByAlbumPopularity(uniqueTracks, (track) => track.album);
      if (!section.tracks.length) alternatives.tracks = tracks.slice(0, 4);
    }
    const sections = [section];
    if (alternatives.albums?.length || alternatives.tracks?.length) sections.push(alternatives);
    const albumId = section.albums?.[0]?.id || section.tracks?.[0]?.album?.id || undefined;
    const page: Browse = { title, subtitle: artist, sections, albumId };
    saveEntryCache(cacheKey, page);
    return page;
  })()
    .catch((err) => {
      if (cached?.page) return cached.page;
      throw err;
    })
    .finally(() => {
      pendingEntries.delete(cacheKey);
    });
  pendingEntries.set(cacheKey, task);
  return task;
}
