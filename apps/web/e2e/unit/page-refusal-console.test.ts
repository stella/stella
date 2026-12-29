import type { ConsoleMessage } from "@playwright/test";
import { expect, test } from "bun:test";

import {
  isRepeatedSessionRefusal,
  markPageRefusal,
} from "../helpers/repeated-session-refusal";

const url = "https://example.com/v1/sharepoint/connection";
const line = (): ConsoleMessage => ({
  args: () => [],
  location: () => ({ url, line: 0, column: 0, lineNumber: 0, columnNumber: 0 }),
  page: () => null,
  text: () =>
    "Failed to load resource: the server responded with a status of 412 (Precondition Failed)",
  timestamp: () => 0,
  type: () => "error",
  worker: () => null,
});

test("a page refusal needs a console line", () => {
  expect(() => markPageRefusal([], url)).toThrow(
    "each page refusal has its own console line",
  );
});

test("two page refusals cannot share one console line", () => {
  const messages = [line()];
  markPageRefusal(messages, url);
  expect(() => markPageRefusal(messages, url)).toThrow(
    "each page refusal has its own console line",
  );
});

test("each refusal accounts for one distinct line at the same address", () => {
  const first = line();
  const second = line();
  const messages = [first, second];
  markPageRefusal(messages, url);
  expect(isRepeatedSessionRefusal(first)).toBe(true);
  expect(isRepeatedSessionRefusal(second)).toBe(false);
  markPageRefusal(messages, url);
  expect(isRepeatedSessionRefusal(second)).toBe(true);
});
