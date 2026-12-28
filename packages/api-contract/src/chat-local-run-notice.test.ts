import { describe, expect, test } from "bun:test";

import {
  CHAT_LOCAL_RUN_NOTICES_METADATA_KEY,
  type ChatLocalRunNotice,
  chatLocalRunNoticesOf,
  isChatLocalRunSilent,
  readChatLocalRunNotices,
} from "./chat-local-run-notice";

const signIn = {
  kind: "sign_in_ending",
  from: "2026-12-27T10:00:00.000Z",
  until: "2026-12-28T10:00:00.000Z",
} as const satisfies ChatLocalRunNotice;
const changed = {
  kind: "approval_changed",
} as const satisfies ChatLocalRunNotice;

const listed = (value: unknown) => ({
  [CHAT_LOCAL_RUN_NOTICES_METADATA_KEY]: value,
});

describe("the notices an answer's metadata names", () => {
  test("an entry that does not read hides none of the others, wherever it stands, and is counted", () => {
    const unknown = { kind: "from_a_newer_server" };
    const malformed = { kind: "config_warning", path: "/opt/agent" };
    for (const list of [
      [unknown, signIn, changed],
      [signIn, malformed, changed],
      [signIn, changed, null],
    ]) {
      expect(readChatLocalRunNotices(listed(list))).toEqual({
        notices: [signIn, changed],
        unread: 1,
      });
      expect(chatLocalRunNoticesOf(listed(list))).toEqual([signIn, changed]);
    }
  });

  test("no list is no notices; one that is no list is unread", () => {
    for (const metadata of [undefined, null, "text", {}, listed([])]) {
      expect(readChatLocalRunNotices(metadata)).toEqual({
        notices: [],
        unread: 0,
      });
    }
    expect(readChatLocalRunNotices(listed("text"))).toEqual({
      notices: [],
      unread: 1,
    });
  });
});

test("an agent is silent only where the metadata says so", () => {
  expect(isChatLocalRunSilent({ localRunSilence: "silent" })).toBe(true);
  for (const metadata of [
    undefined,
    null,
    {},
    { localRunSilence: null },
    { localRunSilence: "later" },
  ]) {
    expect(isChatLocalRunSilent(metadata)).toBe(false);
  }
});
