// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import { EAPI, EAPI_KEY, EAPI_UA, NOTE_PUBLISH_PATH, SITE, UA } from "./constants.js";
import type { ApiStatus } from "./service-types.js";
import { cookieHeader, load, save, session, storeCookies } from "./session.js";
import type { Params } from "./types.js";
import { check, fail, transient, tr } from "./utils.js";
import { encodeWeapi } from "./weapi.js";

export async function request<T extends ApiStatus>(
  url: string,
  options: RequestInit,
  generation = session.epoch,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 18000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, redirect: "error" });
    if (!response.ok)
      throw fail(
        "",
        tr("NetEase request failed (HTTP {status})", { status: response.status }),
        response.status === 429 || response.status >= 500,
      );
    const result = (await response.json()) as T;
    storeCookies(response.headers, generation);
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

// retry asks again when the source refused the request itself rather than the
// song, as a risk check can make it do now and then: the refusal is spent, so
// the next request may do. It is bounded and slowed down on purpose, so a
// refusal is not met with a burst, and a source that cannot play the song, or
// wants something first, is not asked again.
export async function retry<T>(
  run: (attempt: number) => Promise<T>,
  attempts = 3,
  label = "",
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(attempt);
    } catch (error) {
      if (!transient(error)) throw error;
      const text = error instanceof Error ? error.message : String(error);
      if (attempt >= attempts) {
        console.log(`${label || "NetEase"}: ${text}; giving up`);
        throw error;
      }
      await new Promise((done) => setTimeout(done, attempt * 300 + Math.random() * 200));
    }
  }
}

export async function web<T = object>(
  path: string,
  data: Params = {},
  method = "GET",
  options: { cookie?: string; generation?: number } = {},
) {
  const params = new URLSearchParams(Object.entries(data).map(([k, v]) => [k, String(v)]));
  const csrf = load("cookies", {}).__csrf;
  if (csrf && method === "POST") params.set("csrf_token", csrf);
  const query = params.toString();
  const result = await request<ApiStatus & T>(
    SITE + path + (method === "GET" && query ? `?${query}` : ""),
    {
      method,
      headers: {
        "User-Agent": UA,
        Referer: `${SITE}/`,
        Cookie: options.cookie ?? cookieHeader(),
        ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(method === "POST" ? { body: query } : {}),
    },
    options.generation ?? session.epoch,
  );
  return check(result, path);
}

export async function weapi<T = object>(path: string, data: Params, allowed = [200]) {
  const cookies = load("cookies", {});
  const csrf = cookies.__csrf || "";
  const result = await request<ApiStatus & T>(
    `${SITE}${path.replace(/^\/api\//, "/weapi/")}?csrf_token=${encodeURIComponent(csrf)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Referer: `${SITE}/`,
        Cookie: `os=pc; appver=2.7.1.198277; ${cookieHeader(cookies)}`,
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.5",
      },
      body: new URLSearchParams(encodeWeapi({ ...data, csrf_token: csrf })).toString(),
    },
  );
  return check(result, path, allowed);
}

export function deviceID() {
  let device = load("device", "");
  if (!device) {
    // This is a stable client identifier, not a credential.
    device = Array.from({ length: 52 }, () => Math.floor(Math.random() * 16).toString(16))
      .join("")
      .toUpperCase();
    save("device", device);
  }
  return device;
}

export async function eapi<T = object>(path: string, data: Params = {}, allowed = [200]) {
  const cookies = load("cookies", {});
  const header: Record<string, string> = {
    osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
    deviceId: deviceID(),
    // Listening feedback uses the desktop protocol's osx client identity.
    os: path === "/api/feedback/weblog" ? "osx" : "pc",
    appver: "3.1.17.204416",
    versioncode: "140",
    mobilename: "",
    buildver: String(Math.floor(Date.now() / 1000)),
    resolution: "1920x1080",
    channel: "netease",
    requestId: `${Date.now()}_${String(Math.floor(Math.random() * 1000)).padStart(4, "0")}`,
    __csrf: cookies.__csrf || "",
  };
  for (const key of ["MUSIC_U", "NMTID"]) if (cookies[key]) header[key] = cookies[key];
  const text = JSON.stringify({ ...data, header, e_r: false });
  const digest = host.crypto.md5(`nobody${path}use${text}md5forencrypt`);
  const plain = `${path}-36cd479b6b5-${text}-36cd479b6b5-${digest}`;
  const params = host.crypto.aesEcbEncrypt(EAPI_KEY, plain).toUpperCase();
  const origin = path === NOTE_PUBLISH_PATH ? "https://interface3.music.163.com" : EAPI;
  const result = await request<ApiStatus & T>(origin + path.replace(/^\/api\//, "/eapi/"), {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": EAPI_UA,
      Cookie: Object.entries(header)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("; "),
    },
    body: new URLSearchParams({ params }).toString(),
  });
  return check(result, path, allowed);
}
