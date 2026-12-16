// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ServiceUser } from "./service-types.js";
import { eapi, weapi } from "./api.js";
import { NOTE_PUBLISH_PATH } from "./constants.js";
import { requireAccount } from "./session.js";
import type { ByID } from "./types.js";
import { fail, id, offsetOf, picture, tr } from "./utils.js";

export async function shareNote({ kind, id: value, text }: ByID & { kind: string; text: string }) {
  const account = requireAccount();
  if (kind !== "song" && kind !== "album") throw fail("unavailable", tr("Unsupported note item"));
  const itemId = id(value);
  const result = await eapi<{ id?: string | number }>(NOTE_PUBLISH_PATH, {
    uid: account.id,
    uuid: host.crypto.md5(`${Date.now()}:${Math.random()}`),
    msg: text.trim(),
    type: kind,
    id: itemId,
    resourceId: itemId,
    threadId: kind === "song" ? `R_SO_4_${itemId}` : `R_AL_3_${itemId}`,
    addComment: false,
    privacySetting: "0",
    socialSpaceVisible: 1,
  });
  if (!result.id) throw new Error(tr("NetEase did not return a note ID"));
}

type FollowUser = ServiceUser & {
  mutual?: boolean;
  artistId?: string | number;
  artistName?: string;
  userType?: number;
};

export async function shareFriends({ offset }: { offset: number }) {
  const account = requireAccount();
  const start = offsetOf(offset);
  const result = await weapi<{ follow: FollowUser[]; more?: boolean }>(
    "/api/user/getfollows/" + id(account.id),
    { offset: start, limit: 100, order: true },
  );
  if (!Array.isArray(result.follow)) throw new Error(tr("Couldn't load friends"));
  return {
    owner: account.id,
    friends: result.follow
      .filter(
        (u) =>
          String(u.userId) !== account.id &&
          (u.mutual ||
            (!(Number(u.artistId) > 0) && !u.artistName?.trim() && Number(u.userType) !== 4)),
      )
      .map((u) => ({
        id: id(u.userId),
        name: u.nickname,
        avatarUrl: picture(u.avatarUrl),
        mutual: !!u.mutual,
      })),
    next: result.more && result.follow.length ? start + result.follow.length : 0,
  };
}

export async function shareFriend({
  owner,
  recipient,
  kind,
  id: value,
  text,
}: ByID & { owner: string; recipient: string; kind: string; text: string }) {
  const account = requireAccount();
  const target = id(recipient);
  if (account.id !== owner || target === account.id)
    throw fail("unavailable", tr("Select a friend again"));
  if (kind !== "song" && kind !== "album") throw fail("unavailable", tr("Unsupported note item"));
  await weapi("/api/msg/private/send", {
    type: kind,
    id: id(value),
    msg: text.trim(),
    userIds: JSON.stringify([Number(target)]),
  });
}
