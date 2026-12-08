import { describe, expect, test } from "bun:test";

import {
  answerAttributionOf,
  messageRewrites,
  rewriteNoteOf,
  threadSeatOf,
  viewerRewritesMessages,
} from "./chat-thread-seat";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_SHARE_TARGET,
  CHAT_THREAD_SHARING,
  type ChatMessageRewriteMark,
} from "./chat-thread-shares";

const OWNER = {
  type: "member",
  id: "00000000-0000-7000-8000-0000000000a1",
  name: "Klára Dvořáková",
  image: null,
} as const;
const COWORKER = {
  type: "member",
  id: "00000000-0000-7000-8000-0000000000a2",
  name: "Tomáš Beneš",
  image: null,
} as const;

const editBy = (
  editor: ChatMessageRewriteMark["editor"],
  kind: ChatMessageRewriteMark["kind"] = CHAT_MESSAGE_REWRITE_KIND.edit,
): ChatMessageRewriteMark => ({
  rewriteId: "00000000-0000-7000-8000-0000000000c1",
  kind,
  editor,
  editedAt: "2026-12-06T08:00:00.000Z",
});

const participant = (role: "view" | "cowork") =>
  threadSeatOf({
    type: CHAT_THREAD_ACCESS_TYPE.participant,
    role: CHAT_THREAD_PARTICIPANT_ROLE[role],
    owner: OWNER,
    via: CHAT_THREAD_SHARE_TARGET.member,
  });

describe("who may rewrite a message", () => {
  test("the owner and a co-worker may rewrite anyone's message; a viewer none", () => {
    expect(
      viewerRewritesMessages(
        threadSeatOf({
          type: CHAT_THREAD_ACCESS_TYPE.owner,
          sharing: CHAT_THREAD_SHARING.shared,
        }),
      ),
    ).toBe(true);
    expect(viewerRewritesMessages(participant("cowork"))).toBe(true);
    expect(viewerRewritesMessages(participant("view"))).toBe(false);
  });
});

describe("what a message says of its latest rewrite", () => {
  test("reads each message's rewrite from a shared page, and none from a private one", () => {
    const rewrite = editBy(COWORKER);
    const of = messageRewrites({
      type: "shared",
      owner: OWNER,
      authors: [
        {
          messageId: "message-1",
          author: OWNER,
          edit: {
            rewriteId: rewrite.rewriteId,
            editor: rewrite.editor,
            editedAt: rewrite.editedAt,
          },
          rewrite,
        },
        { messageId: "message-2", author: OWNER, edit: null, rewrite: null },
      ],
    });
    expect(of({ id: "message-1" })).toEqual(rewrite);
    expect(of({ id: "message-2" })).toBeNull();
    expect(of({ id: "message-3" })).toBeNull();
    expect(
      messageRewrites({ type: "private" })({ id: "message-1" }),
    ).toBeNull();
  });

  test("names an editor other than the author, and stays quiet when authors rewrite their own", () => {
    expect(rewriteNoteOf({ author: OWNER, rewrite: editBy(COWORKER) })).toEqual(
      editBy(COWORKER),
    );
    expect(rewriteNoteOf({ author: OWNER, rewrite: editBy(OWNER) })).toBeNull();
    expect(rewriteNoteOf({ author: OWNER, rewrite: null })).toBeNull();
    // An editor whose account is gone is still someone else.
    expect(rewriteNoteOf({ author: OWNER, rewrite: editBy(null) })).toEqual(
      editBy(null),
    );
  });
});

describe("whom an answer answers", () => {
  test("says it answers a co-worker's edit when it follows their edit", () => {
    expect(
      answerAttributionOf({
        answerAuthor: COWORKER,
        questionNote: editBy(COWORKER),
      }),
    ).toEqual({ person: COWORKER, ofEdit: true });
  });

  test("answers its sender plainly otherwise, an answer asked again included", () => {
    expect(
      answerAttributionOf({ answerAuthor: OWNER, questionNote: null }),
    ).toEqual({ person: OWNER, ofEdit: false });
    expect(
      answerAttributionOf({
        answerAuthor: COWORKER,
        questionNote: editBy(COWORKER, CHAT_MESSAGE_REWRITE_KIND.regenerate),
      }),
    ).toEqual({ person: COWORKER, ofEdit: false });
    expect(
      answerAttributionOf({ answerAuthor: null, questionNote: null }),
    ).toBeNull();
  });
});
