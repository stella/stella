import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { ApiRequestError } from "@/state/api-request";
import { createPushRegistrar } from "@/state/push-devices";
import type { PushDevice } from "@/state/push-devices";

const DEVICE: PushDevice = {
  token: "abc123",
  environment: "production",
  bundleId: "app.example.stella",
  appVersion: "1.0.0",
  locale: "en",
};

/** A phone whose permission and server the test sets between attempts. */
const phone = () => {
  const state: {
    device: "allowed" | "not-allowed" | "unreadable";
    server: "up" | "down";
  } = { device: "not-allowed", server: "up" };
  const asked: boolean[] = [];
  const sent: PushDevice[] = [];
  let registered = 0;
  const registrar = createPushRegistrar({
    currentDevice: async ({ ask }) => {
      asked.push(ask);
      if (state.device === "unreadable") {
        return await Promise.reject(new TypeError("no token"));
      }
      return await Promise.resolve(state.device === "allowed" ? DEVICE : null);
    },
    onRegistered: () => {
      registered += 1;
    },
    register: async (device) => {
      sent.push(device);
      return await Promise.resolve(
        state.server === "up"
          ? Result.ok(undefined)
          : Result.err(new ApiRequestError({ message: "offline" })),
      );
    },
  });
  return { asked, registered: () => registered, registrar, sent, state };
};

describe("registering this phone for alerts", () => {
  test.each(["not-allowed", "unreadable"] as const)(
    "a phone that was %s registers on return, without asking again",
    async (before) => {
      const { asked, registered, registrar, sent, state } = phone();
      state.device = before;
      await registrar.attempt({ ask: true });
      expect({ registered: registered(), sent: [...sent] }).toEqual({
        registered: 0,
        sent: [],
      });

      state.device = "allowed";
      await registrar.attempt({ ask: false });

      expect(asked).toEqual([true, false]);
      expect({ registered: registered(), sent }).toEqual({
        registered: 1,
        sent: [DEVICE],
      });
    },
  );

  test("a registration the server never took is tried again; one it took is not", async () => {
    const { registered, registrar, sent, state } = phone();
    state.device = "allowed";
    state.server = "down";
    await registrar.attempt({ ask: true });
    expect(registered()).toBe(0);

    state.server = "up";
    await registrar.attempt({ ask: false });
    await registrar.attempt({ ask: false });

    expect(sent).toHaveLength(2);
    expect(registered()).toBe(1);
  });

  test("returning from the permission prompt does not start a second registration", async () => {
    const { registered, registrar, sent, state } = phone();
    state.device = "allowed";

    await Promise.all([
      registrar.attempt({ ask: true }),
      registrar.attempt({ ask: false }),
    ]);

    expect(sent).toEqual([DEVICE]);
    expect(registered()).toBe(1);
  });
});
