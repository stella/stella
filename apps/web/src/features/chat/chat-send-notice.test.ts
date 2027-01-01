import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract/error";
import { stellaToast } from "@stll/ui/toast";

import { ChatRequestError } from "@/features/chat/chat-request-error";
import { notifyChatNotSent } from "@/features/chat/chat-send-notice";
import { getTranslator } from "@/i18n/translator";
import { toAPIError } from "@/lib/errors/api";
import { resetUserErrorReportDedupeForTests } from "@/lib/errors/user-toast";

afterEach(() => {
  resetUserErrorReportDedupeForTests();
  mock.restore();
});

/** One failure for each way the notice finds its words. */
const FAILURES = [
  {
    name: "refused by the server",
    error: toAPIError({ status: 409, value: { message: "A turn still runs" } }),
  },
  {
    name: "cut off from the server",
    error: new ChatRequestError({
      kind: "connection_failed",
      message: "Failed to fetch",
    }),
  },
  {
    name: "unanswered in time",
    error: new ChatRequestError({ kind: "timed_out", message: "Timeout" }),
  },
  { name: "failed for an unknown reason", error: new TypeError("Failed") },
];

const NOT_ENABLED = toAPIError({
  status: 403,
  value: { code: "action_not_enabled", message: "private detail" },
});

describe("the notice of a message that was not sent", () => {
  const noticeOf = (
    options: Omit<Parameters<typeof notifyChatNotSent>[0], "refusalAction">,
  ) => {
    const add = spyOn(stellaToast, "add").mockReturnValue("notice");
    notifyChatNotSent({ ...options, refusalAction: undefined });
    expect(add).toHaveBeenCalledTimes(1);
    return add.mock.calls[0]?.[0];
  };

  for (const { error, name } of FAILURES) {
    test(`says that one ${name} may have arrived, unless it is known not to have`, () => {
      const mayHaveArrived = getTranslator()(
        "chat.replyKept.messageUnconfirmed",
      );
      const unconfirmed = noticeOf({ error, undelivered: "unknown" });
      expect(unconfirmed?.description).toBe(mayHaveArrived);
      mock.restore();
      const unsent = noticeOf({ error, undelivered: "not_sent" });
      expect(unsent?.title).toBe(unconfirmed?.title);
      expect(unsent?.description).not.toBe(mayHaveArrived);
    });
  }

  test("asks to send a message again whose chat changed meanwhile", () => {
    const error = toAPIError({
      status: 409,
      value: { code: CHAT_HISTORY_CHANGED_ERROR_CODE, message: "Changed" },
    });
    const t = getTranslator();
    expect(noticeOf({ error, undelivered: "not_sent" })?.title).toBe(
      t("chat.sendDraftRefused"),
    );
    mock.restore();
    resetUserErrorReportDedupeForTests();
    expect(noticeOf({ error, undelivered: "unknown" })).toMatchObject({
      title: t("chat.sendDraftUnknown"),
      description: t("chat.replyKept.messageUnconfirmed"),
    });
  });

  for (const { error, name } of [
    ...FAILURES,
    { name: "refused because the action is not enabled", error: NOT_ENABLED },
  ]) {
    test(`leads back to the chat of one ${name}`, () => {
      const openChat = () => undefined;
      const notice = noticeOf({ error, openChat, undelivered: "not_sent" });
      expect(notice?.action).toEqual({
        label: getTranslator()("inspector.openChat"),
        onClick: openChat,
      });
    });
  }
});
