import { describe, expect, test } from "bun:test";

import type { ChatThreadAuthorship } from "@stll/api-contract/chat-thread-shares";

import {
  answerPromptsAreViewers,
  queuedMessageRights,
  queueSenderOf,
} from "@/features/chat/thread-shares/thread-cowork.logic";
import {
  type ChatThreadSeat,
  threadSeatOf,
} from "@/features/chat/thread-shares/thread-share-reader.logic";

const OWNER_ID = "00000000-0000-7000-8000-0000000000b1";
const COWORKER_ID = "00000000-0000-7000-8000-0000000000b2";
const OTHER_COWORKER_ID = "00000000-0000-7000-8000-0000000000b3";

const OWNER = {
  type: "member",
  id: OWNER_ID,
  name: "Klára Dvořáková",
  image: null,
} as const;
const COWORKER = {
  type: "member",
  id: COWORKER_ID,
  name: "Tomáš Beneš",
  image: null,
} as const;

const participant = (role: "view" | "cowork") =>
  threadSeatOf({ type: "participant", role, owner: OWNER, via: "member" });
const OWNER_SEAT: ChatThreadSeat = { type: "owner" };

describe("thread seat", () => {
  test("an owner, a co-worker and a viewer each get their own seat", () => {
    expect(threadSeatOf({ type: "owner", sharing: "shared" }).type).toBe(
      "owner",
    );
    expect(participant("cowork").type).toBe("cowork");
    expect(participant("view").type).toBe("view");
  });
});

describe("queued message rights", () => {
  test("its sender may do everything with it", () => {
    expect(
      queuedMessageRights({
        seat: participant("cowork"),
        senderUserId: COWORKER_ID,
        viewerUserId: COWORKER_ID,
      }),
    ).toEqual({ sendNow: true, edit: true, move: true, remove: true });
  });

  test("another co-worker may do nothing with it", () => {
    expect(
      queuedMessageRights({
        seat: participant("cowork"),
        senderUserId: COWORKER_ID,
        viewerUserId: OTHER_COWORKER_ID,
      }),
    ).toEqual({ sendNow: false, edit: false, move: false, remove: false });
  });

  test("the owner may move or remove anyone's, but not edit or send it", () => {
    expect(
      queuedMessageRights({
        seat: OWNER_SEAT,
        senderUserId: COWORKER_ID,
        viewerUserId: OWNER_ID,
      }),
    ).toEqual({ sendNow: false, edit: false, move: true, remove: true });
  });
});

describe("answer prompts", () => {
  const shared: ChatThreadAuthorship = {
    type: "shared",
    owner: OWNER,
    authors: [],
  };

  test("a private chat's prompts are always its owner's", () => {
    expect(
      answerPromptsAreViewers({
        authorship: { type: "private" },
        authorOf: null,
        viewerUserId: OWNER_ID,
      }),
    ).toBe(true);
  });

  test("in a shared chat only whoever asked answers the prompts", () => {
    expect(
      answerPromptsAreViewers({
        authorship: shared,
        authorOf: COWORKER,
        viewerUserId: COWORKER_ID,
      }),
    ).toBe(true);
    expect(
      answerPromptsAreViewers({
        authorship: shared,
        authorOf: COWORKER,
        viewerUserId: OWNER_ID,
      }),
    ).toBe(false);
  });

  test("an answer still streaming into the member's session is theirs", () => {
    expect(
      answerPromptsAreViewers({
        authorship: shared,
        authorOf: null,
        viewerUserId: OTHER_COWORKER_ID,
      }),
    ).toBe(true);
  });
});

describe("queue sender", () => {
  test("names a member by the organization's list, and a missing one as former", () => {
    const members = [
      { userId: COWORKER_ID, user: { name: "Tomáš Beneš", image: null } },
    ];
    expect(queueSenderOf(members, COWORKER_ID)).toEqual(COWORKER);
    expect(queueSenderOf(members, OTHER_COWORKER_ID)).toEqual({
      type: "former_member",
      id: OTHER_COWORKER_ID,
    });
  });
});
