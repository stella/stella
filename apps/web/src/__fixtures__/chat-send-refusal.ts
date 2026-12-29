import { panic } from "better-result";

import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

export const SEND_FAILURES = [
  { refusal: "changed page" },
  { refusal: "usage limit" },
  { refusal: "offline" },
  { refusal: "server" },
] as const;
export type SendFailure = (typeof SEND_FAILURES)[number]["refusal"];

export const refuseSend = (kind: SendFailure) => {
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
    case "usage limit":
      return Response.json(
        { code: "usage_limit_exceeded", message: "Usage limit reached." },
        { status: 429 },
      );
    case "offline":
      return Promise.reject(new TypeError("Failed to fetch"));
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
