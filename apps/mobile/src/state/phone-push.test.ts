import { describe, expect, test } from "bun:test";

import { createPhonePushStore, pushSettings } from "@/state/phone-push";
import type { PushPermission } from "@/state/phone-push";

describe("push on this phone", () => {
  test("another registered phone never hides what this one needs", () => {
    for (const phone of ["undecided", "not-allowed", "unsupported"] as const) {
      expect(pushSettings({ accountHasPhone: true, phone })).toEqual({
        guidance: phone,
        switches: "open",
      });
      expect(pushSettings({ accountHasPhone: false, phone })).toEqual({
        guidance: phone,
        switches: "closed",
      });
    }
  });

  test("an allowed phone needs no guidance, whatever the account has", () => {
    for (const accountHasPhone of [true, false]) {
      expect(pushSettings({ accountHasPhone, phone: "allowed" })).toEqual({
        guidance: null,
        switches: "open",
      });
    }
  });

  test("a build without push says so and never asks the system", async () => {
    const store = createPhonePushStore(null);
    await store.refresh();
    await store.turnOn();
    expect(store.read()).toBe("unsupported");
  });

  test("the latest answer of the system wins, and a failed read keeps it", async () => {
    const answers: ((permission: PushPermission) => void)[] = [];
    let failing = false;
    const answer = async () =>
      await new Promise<PushPermission>((resolve, reject) => {
        if (failing) {
          reject(new TypeError("unavailable"));
          return;
        }
        answers.push(resolve);
      });
    const store = createPhonePushStore({ ask: answer, read: answer });
    let published = 0;
    store.subscribe(() => {
      published += 1;
    });
    expect(store.read()).toBe("checking");

    const older = store.refresh();
    const newer = store.refresh();
    answers.at(1)?.("allowed");
    await newer;
    answers.at(0)?.("not-allowed");
    await older;
    expect(store.read()).toBe("allowed");

    failing = true;
    await store.refresh();
    expect(store.read()).toBe("allowed");
    expect(published).toBe(1);
  });

  test("only turning alerts on opens the system's question", async () => {
    let questions = 0;
    const store = createPhonePushStore({
      ask: async () => {
        questions += 1;
        return await Promise.resolve("allowed");
      },
      read: async () => await Promise.resolve("undecided"),
    });
    await store.refresh();
    await store.refresh();
    expect(store.read()).toBe("undecided");
    expect(questions).toBe(0);

    await store.turnOn();
    expect(store.read()).toBe("allowed");
    expect(questions).toBe(1);
  });
});
