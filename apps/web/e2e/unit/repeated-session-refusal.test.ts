import { expect, test } from "bun:test";

import { PAGE_ORGANIZATION_HEADER } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

import { E2E_API_ORIGIN } from "../helpers/api";
import {
  checkRefusals,
  isRepeatedSessionRefusal,
  matchRefusalConsole,
} from "../helpers/repeated-session-refusal";

const chat = { tab: "chat", organizationId: "original" } as const;
const url = `${E2E_API_ORIGIN}/api/auth/organization/get-active-member`;
const refused = () => ({
  url: () => url,
  status: () => 412,
  headers: () => ({ [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE }),
  request: () => ({
    method: () => "GET",
    headers: () => ({ [PAGE_ORGANIZATION_HEADER]: chat.organizationId }),
  }),
});
const line = (
  text = "Failed to load resource: the server responded with a status of 412 (Precondition Failed)",
  column = 0,
) => ({
  text: () => text,
  args: () => [],
  location: () => ({
    url,
    line: 0,
    lineNumber: 0,
    column,
    columnNumber: column,
  }),
});

test("a second chat request fails even when both refusals look identical", () => {
  const read = () => ({
    organizationId: chat.organizationId,
    response: refused(),
  });
  checkRefusals([read()], chat);
  expect(() => checkRefusals([read(), read()], chat)).toThrow(
    "/api/auth/organization/get-active-member",
  );
});

test("a spare tab can echo one matched browser line at its original location", () => {
  const lines = [
    line(),
    line("Application error"),
    line(undefined, 1),
    line(),
    line(),
  ];
  matchRefusalConsole(lines, { url: () => url, status: () => 401 }, chat.tab);
  expect(lines.some(isRepeatedSessionRefusal)).toBe(false);
  matchRefusalConsole(lines, refused(), chat.tab);
  expect(lines.map(isRepeatedSessionRefusal)).toEqual([
    true,
    false,
    false,
    true,
    false,
  ]);
});

test("a held contacts page needs a separate refusal for each console line", () => {
  const lines = [line(), line()];
  matchRefusalConsole(lines, refused(), "contacts");
  expect(lines.map(isRepeatedSessionRefusal)).toEqual([true, false]);
});
