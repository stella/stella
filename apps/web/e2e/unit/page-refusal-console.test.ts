import type { ConsoleMessage } from "@playwright/test";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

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

test("a page refusal needs a console line", async () => {
  expect(await rejectionOf(markPageRefusal([], url))).toMatchObject({
    message: expect.stringContaining(
      "each page refusal has its own console line",
    ),
  });
});

test("two page refusals cannot share one console line", async () => {
  const messages = [line()];
  await markPageRefusal(messages, url);
  expect(await rejectionOf(markPageRefusal(messages, url))).toMatchObject({
    message: expect.stringContaining(
      "each page refusal has its own console line",
    ),
  });
});

test("each refusal accounts for one distinct line at the same address", async () => {
  const first = line();
  const second = line();
  const messages = [first, second];
  await markPageRefusal(messages, url);
  expect(isRepeatedSessionRefusal(first)).toBe(true);
  expect(isRepeatedSessionRefusal(second)).toBe(false);
  await markPageRefusal(messages, url);
  expect(isRepeatedSessionRefusal(second)).toBe(true);
});

test("a console line may follow the refused response", async () => {
  const messages: ConsoleMessage[] = [];
  const late = line();
  // Deliver the matching line only after the first lookup has started.
  const other = line();
  messages.push({
    ...other,
    location: () => {
      if (!messages.includes(late)) {
        queueMicrotask(() => {
          messages.push(late);
        });
      }
      return { ...other.location(), url: "https://example.com/other" };
    },
  });
  await markPageRefusal(messages, url);
  expect(isRepeatedSessionRefusal(late)).toBe(true);
});
