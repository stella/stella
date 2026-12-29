import { panic } from "better-result";

import { CHAT_TRANSPORT_ERROR_CODE } from "@stll/anonymize-chat";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

export const SEND_FAILURES = [
  { refusal: "changed page" },
  { refusal: "usage limit" },
  { refusal: "plan limit" },
  { refusal: "offline" },
  { refusal: "server" },
] as const;
export type SendFailure = (typeof SEND_FAILURES)[number]["refusal"];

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
