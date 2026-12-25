import { describe, expect, test } from "bun:test";

import { recordPaneStart } from "@/lib/first-start";
import { memoryStorage } from "@/lib/memory-storage.test-fixtures";

const refuse = () => {
  throw new DOMException("Blocked", "SecurityError");
};

describe("a start of the pane", () => {
  test("is the first one once on a device", () => {
    const storage = memoryStorage();
    const start = () => recordPaneStart({ partitionKey: undefined, storage });
    expect([start(), start(), start()]).toEqual(["first", "later", "later"]);
  });

  test("is remembered for each mailbox host on its own", () => {
    const storage = memoryStorage();
    expect(recordPaneStart({ partitionKey: "host-1", storage })).toBe("first");
    expect(recordPaneStart({ partitionKey: "host-2", storage })).toBe("first");
    expect(recordPaneStart({ partitionKey: "host-1", storage })).toBe("later");
  });

  test.each([
    ["is missing", null],
    ["cannot be read", memoryStorage({ getItem: refuse })],
    ["cannot be written", memoryStorage({ setItem: refuse })],
    ["forgets at once", memoryStorage({ setItem: () => undefined })],
  ])("never counts as first where storage %s", (_, storage) => {
    const start = () => recordPaneStart({ partitionKey: undefined, storage });
    expect([start(), start()]).toEqual(["unknown", "unknown"]);
  });
});
