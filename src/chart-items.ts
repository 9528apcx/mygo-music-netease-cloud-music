// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Section } from "./types.js";
import { route, tr } from "./utils.js";

// Read public metadata without any NetEase session headers.
export async function pageHTML(url: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(url, {
      headers: {},
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(tr("Couldn't read this chart"));
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

const entities: Record<string, string> = {
  amp: "&",
  apos: "'",
  quot: '"',
  lt: "<",
  gt: ">",
  nbsp: " ",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  ndash: "–",
  mdash: "—",
};

export function label(html: string) {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, token: string) => {
      if (!token.startsWith("#")) return entities[token] ?? entity;
      const code =
        token[1]?.toLowerCase() === "x" ? parseInt(token.slice(2), 16) : Number(token.slice(1));
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    })
    .replace(/\s+/g, " ")
    .trim();
}

export type Entry = {
  title: string;
  artist: string;
  kind: "albums" | "tracks";
  rank?: number;
  imageUrl?: string;
};

export function chartEntries(entries: Entry[], title?: string): Section {
  return {
    title,
    links: entries.map(({ title, artist, kind, rank, imageUrl }) => ({
      title,
      subtitle: artist,
      rank,
      imageUrl,
      page: route("chart-entry", { title, artist, kind }),
    })),
  };
}
