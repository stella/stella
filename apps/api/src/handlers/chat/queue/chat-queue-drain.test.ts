import { describe, expect, test } from "bun:test";

import {
  CHAT_ANSWER_AGAIN_ERROR_CODE,
  CHAT_MESSAGE_EDIT_ERROR_CODE,
} from "@stll/api-contract";
import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_SEND_REFUSAL,
  CHAT_SEND_QUEUES_INSTEAD_CODE,
} from "@stll/api-contract/chat-queue";
import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/chat-run-target";
import {
  CHAT_HISTORY_CHANGED_ERROR_CODE,
  CHAT_TURN_NOT_OWNED_ERROR_CODE,
} from "@stll/api-contract/error";

import { queueDispositionOfRefusal } from "@/api/handlers/chat/queue/chat-queue-drain";
import { status } from "@/api/http/status";

describe("a refused queued send", () => {
  test("loses no message to a refusal that may pass on its own", () => {
    for (const code of [429, 503]) {
      expect(
        queueDispositionOfRefusal(status(code, { message: "busy" })),
      ).toEqual({ type: "retry-later" });
    }
  });

  test("is tried again when its chat changed, and held on any other conflict", () => {
    const dispositionOf = (code: string) =>
      queueDispositionOfRefusal(status(409, { code, message: "conflict" }));
    expect(dispositionOf(CHAT_HISTORY_CHANGED_ERROR_CODE)).toEqual({
      type: "retry-later",
    });
    for (const code of [
      CHAT_TURN_NOT_OWNED_ERROR_CODE,
      ...Object.values(CHAT_MESSAGE_EDIT_ERROR_CODE),
      ...Object.values(CHAT_ANSWER_AGAIN_ERROR_CODE),
      ...Object.values(CHAT_SEND_QUEUES_INSTEAD_CODE),
    ]) {
      expect(dispositionOf(code)).toEqual({ type: "hold-refused", code });
    }
  });

  test("is placed again once its organization lowered the limit below it", () => {
    expect(
      queueDispositionOfRefusal(
        status(403, {
          code: CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
          message: "Above the organization's limit",
        }),
      ),
    ).toEqual({ type: "place-changed" });
  });

  test("waits for the member on the usage limit", () => {
    expect(
      queueDispositionOfRefusal(status(402, { message: "limit" })),
    ).toEqual({ type: "hold-usage" });
  });

  test("holds the queue with the send's own code", () => {
    expect(
      queueDispositionOfRefusal(
        status(403, { code: "local_run_unavailable", message: "no" }),
      ),
    ).toEqual({ type: "hold-refused", code: "local_run_unavailable" });
    expect(
      queueDispositionOfRefusal(status(400, { message: "invalid" })),
    ).toEqual({ type: "hold-refused", code: CHAT_QUEUE_SEND_REFUSAL.refused });
  });

  test("holds nothing when another sender or a turn got there first", () => {
    expect(
      queueDispositionOfRefusal(
        status(409, { code: CHAT_QUEUE_ERROR_CODE.notDue, message: "later" }),
      ),
    ).toEqual({ type: "not-due" });
  });
});
