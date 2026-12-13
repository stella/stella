import { expect, test } from "bun:test";

import { nextHeldChatRead } from "./held-chat-read.logic";

const access = { type: "owner" };
const waiting = { type: "waiting", view: "pending" } as const;
const held = { key: "a", value: { access, title: "Lease" } };

test("a waiting read keeps what its own chat holds", () => {
  expect(nextHeldChatRead({ held, key: "a", read: waiting })).toBe(held);
});

test("an equal value answers with the held one, so holding it again changes nothing", () => {
  const value = { access, title: "Lease" };
  expect(
    nextHeldChatRead({ held, key: "a", read: { type: "settled", value } }),
  ).toBe(held);
});

test("a new value, or the same value of another chat, replaces the held one", () => {
  const renamed = { access, title: "Notice" };
  expect(
    nextHeldChatRead({
      held,
      key: "a",
      read: { type: "settled", value: renamed },
    }),
  ).toEqual({ key: "a", value: renamed });
  expect(
    nextHeldChatRead({
      held,
      key: "b",
      read: { type: "settled", value: held.value },
    }),
  ).toEqual({ key: "b", value: held.value });
});

test("another chat's wait and a chat that is gone leave nothing held", () => {
  expect(nextHeldChatRead({ held, key: "b", read: waiting })).toBeNull();
  expect(
    nextHeldChatRead({ held, key: "a", read: { type: "gone" } }),
  ).toBeNull();
});
