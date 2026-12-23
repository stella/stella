import { describe, expect, test } from "bun:test";

import { createContentScriptContext } from "./content-script-context";

describe("createContentScriptContext", () => {
  test("invalidates an older copy when a newer copy of the same script starts", () => {
    const doc = new EventTarget();
    const target = new EventTarget();
    const posted: string[] = [];
    let invalidatedCount = 0;

    const older = createContentScriptContext("bridge", {
      document: doc,
      id: "copy-1",
      runtimeId: () => "ext-1",
    });
    older.onInvalidated(() => {
      invalidatedCount += 1;
    });
    older.addEventListener(target, "message", () => {
      posted.push("from-older");
    });

    expect(older.isValid).toBe(true);
    target.dispatchEvent(new Event("message"));
    expect(posted).toEqual(["from-older"]);

    const newer = createContentScriptContext("bridge", {
      document: doc,
      id: "copy-2",
      runtimeId: () => "ext-1",
    });
    newer.addEventListener(target, "message", () => {
      posted.push("from-newer");
    });

    expect(older.isValid).toBe(false);
    expect(invalidatedCount).toBe(1);
    expect(newer.isValid).toBe(true);

    // After invalidation, only the newer listener answers.
    target.dispatchEvent(new Event("message"));
    expect(posted).toEqual(["from-older", "from-newer"]);
  });

  test("does not invalidate a content script with a different name", () => {
    const doc = new EventTarget();
    const first = createContentScriptContext("bridge", {
      document: doc,
      id: "copy-1",
      runtimeId: () => "ext-1",
    });
    const other = createContentScriptContext("other", {
      document: doc,
      id: "copy-2",
      runtimeId: () => "ext-1",
    });

    expect(first.isValid).toBe(true);
    expect(other.isValid).toBe(true);
  });

  test("invalidates and removes listeners once the extension runtime id disappears", () => {
    const doc = new EventTarget();
    const target = new EventTarget();
    let runtimeId: string | undefined = "ext-1";
    const posted: string[] = [];
    let invalidatedCount = 0;

    const ctx = createContentScriptContext("bridge", {
      document: doc,
      id: "copy-1",
      runtimeId: () => runtimeId,
    });
    ctx.onInvalidated(() => {
      invalidatedCount += 1;
    });
    ctx.addEventListener(target, "message", () => {
      if (!ctx.isValid) {
        return;
      }
      posted.push("answered");
    });

    target.dispatchEvent(new Event("message"));
    expect(posted).toEqual(["answered"]);

    // Extension disabled or updated: runtime.id becomes undefined.
    runtimeId = undefined;
    target.dispatchEvent(new Event("message"));
    expect(ctx.isValid).toBe(false);
    expect(invalidatedCount).toBe(1);
    expect(posted).toEqual(["answered"]);

    // Subsequent events are never delivered because the listener was removed.
    target.dispatchEvent(new Event("message"));
    expect(posted).toEqual(["answered"]);
  });

  test("does not register new listeners after invalidation", () => {
    const doc = new EventTarget();
    const target = new EventTarget();
    let calls = 0;

    const ctx = createContentScriptContext("bridge", {
      document: doc,
      id: "copy-1",
      runtimeId: () => "ext-1",
    });
    ctx.invalidate();
    ctx.addEventListener(target, "message", () => {
      calls += 1;
    });

    target.dispatchEvent(new Event("message"));
    expect(calls).toBe(0);
  });
});
