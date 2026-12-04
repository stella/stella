import { describe, expect, test } from "bun:test";

import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_SHARE_TARGET,
  CHAT_THREAD_SHARING,
  type ChatThreadAccess,
} from "@stll/api-contract/chat-thread-shares";

import {
  canLeaveThread,
  readerAccessOf,
  splitSharedWithMe,
  threadPersonName,
} from "@/features/chat/thread-shares/thread-share-reader.logic";

const OWNER = {
  type: "member",
  id: "00000000-0000-7000-8000-0000000000a1",
  name: "Klára Dvořáková",
  image: null,
} as const;
const FORMER_OWNER = {
  type: "former_member",
  id: "00000000-0000-7000-8000-0000000000a9",
} as const;

const own: ChatThreadAccess = {
  type: CHAT_THREAD_ACCESS_TYPE.owner,
  sharing: CHAT_THREAD_SHARING.shared,
};
const named: ChatThreadAccess = {
  type: CHAT_THREAD_ACCESS_TYPE.participant,
  role: "view",
  owner: OWNER,
  via: CHAT_THREAD_SHARE_TARGET.member,
};
const throughMatter: ChatThreadAccess = {
  type: CHAT_THREAD_ACCESS_TYPE.participant,
  role: "view",
  owner: FORMER_OWNER,
  via: CHAT_THREAD_SHARE_TARGET.matter,
};

describe("reader access", () => {
  test("only a thread someone else shared has a reader share", () => {
    expect(readerAccessOf(own)).toBeNull();
    expect(readerAccessOf(named)).toEqual(named);
  });

  test("a share naming the reader can be left, one through the matter cannot", () => {
    const leavable = [named, throughMatter].flatMap((access) => {
      const reader = readerAccessOf(access);
      return reader !== null && canLeaveThread(reader) ? [reader.via] : [];
    });
    expect(leavable).toEqual([CHAT_THREAD_SHARE_TARGET.member]);
  });

  test("a former member is named by nobody", () => {
    expect(threadPersonName(OWNER)).toBe(OWNER.name);
    expect(threadPersonName(FORMER_OWNER)).toBeNull();
  });
});

describe("shared with me", () => {
  test("splits a list into own and shared threads, keeping its order", () => {
    const items = [
      { id: "a", access: named },
      { id: "b", access: own },
      { id: "c", access: throughMatter },
      { id: "d", access: own },
    ];
    const { own: mine, sharedWithMe } = splitSharedWithMe(items);
    expect(mine.map(({ id }) => id)).toEqual(["b", "d"]);
    expect(sharedWithMe.map(({ id }) => id)).toEqual(["a", "c"]);
  });
});
