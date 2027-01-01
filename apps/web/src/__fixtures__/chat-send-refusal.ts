import { panic } from "better-result";

import { CHAT_TRANSPORT_ERROR_CODE } from "@stll/anonymize-chat";
import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/chat-run-target";
import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract/error";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

import type { LocaleMessages } from "@/i18n/shell-messages";

export const sendFailures = (en: LocaleMessages) => [
  { refusal: "changed page", text: en.session.otherOrganization.title },
  { refusal: "usage limit", text: en.errors.apiCodes.usageLimitExceeded },
  { refusal: "plan limit", text: en.errors.apiCodes.usageLimitExceeded },
  { refusal: "offline", text: en.chat.sendErrorConnectionFailed },
  { refusal: "server", text: en.errors.api.server },
  { refusal: "computer", text: en.chat.localRun.refusalPermissionAboveLimit },
  { refusal: "changed chat", text: en.errors.api.conflict },
] as const;
export type SendFailure = ReturnType<typeof sendFailures>[number]["refusal"];

export const refuseSend = async (kind: SendFailure | "attachment") => {
  switch (kind) {
    case "changed page":
      return Response.json(
        {
          code: PAGE_MEMBER_CHANGED_CODE,
          message: "Another organization is open.",
        },
        {
          status: 412,
          headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE },
        },
      );
    case "plan limit":
    case "usage limit":
      return Response.json(
        { code: "usage_limit_exceeded", message: "Usage limit reached." },
        { status: kind === "usage limit" ? 429 : 402 },
      );
    case "computer":
      return Response.json(
        {
          code: CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
          message: "The organization does not allow these permissions.",
        },
        { status: 403 },
      );
    case "changed chat":
      return Response.json(
        {
          code: CHAT_HISTORY_CHANGED_ERROR_CODE,
          message: "The chat changed while this message was being sent.",
        },
        { status: 409 },
      );
    case "attachment":
      return Response.json(
        {
          code: CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal,
          message: "Cannot send this attachment.",
        },
        { status: 422 },
      );
    case "offline":
      return await Promise.reject(new TypeError("Failed to fetch"));
    case "server":
      return Response.json(
        { message: "Service unavailable." },
        { status: 500 },
      );
    default:
      kind satisfies never;
      return panic("Unknown refusal");
  }
};
