import { describe, expect, test } from "bun:test";

import { createPhonePushStore, pushSettings } from "@/state/phone-push";

describe("push on this phone", () => {
  test("another registered phone never hides what this one needs", () => {
    for (const phone of ["not-allowed", "unsupported"] as const) {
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
    expect(store.read()).toBe("unsupported");
  });

  test("the latest answer of the system wins, and a failed read keeps it", async () => {
    const answers: ((allowed: boolean) => void)[] = [];
    let failing = false;
    const store = createPhonePushStore(
      async () =>
        await new Promise<boolean>((resolve, reject) => {
          if (failing) {
            reject(new TypeError("unavailable"));
            return;
          }
          answers.push(resolve);
        }),
    );
    let published = 0;
    store.subscribe(() => {
      published += 1;
    });
    expect(store.read()).toBe("checking");

    const older = store.refresh();
    const newer = store.refresh();
    answers.at(1)?.(true);
    await newer;
    answers.at(0)?.(false);
    await older;
    expect(store.read()).toBe("allowed");

    failing = true;
    await store.refresh();
    expect(store.read()).toBe("allowed");
    expect(published).toBe(1);
  });
});
