import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { ApiRequestError } from "@/state/api-request";
import { keepPushRegistered } from "@/state/push-devices";
import type { PushDevice } from "@/state/push-devices";

const DEVICE: PushDevice = {
  token: "abc123",
  environment: "production",
  bundleId: "app.example.stella",
  appVersion: "1.0.0",
  locale: "en",
};

/** A phone whose permission and server the test sets between attempts. */
const phone = (state: {
  device: "allowed" | "not-allowed" | "unreadable";
  server: "up" | "down";
}) => {
  const asked: boolean[] = [];
  const sent: PushDevice[] = [];
  let registered = 0;
  let foreground: (() => void) | undefined;
  const settle = async () => {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  };
  const stop = keepPushRegistered({
    currentDevice: async ({ ask }) => {
      asked.push(ask);
      if (state.device === "unreadable") {
        return await Promise.reject(new TypeError("no token"));
      }
      return await Promise.resolve(state.device === "allowed" ? DEVICE : null);
    },
    onForeground: (listener) => {
      foreground = listener;
      return () => {
        foreground = undefined;
      };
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
  return {
    asked,
    registered: () => registered,
    /** The app comes back to the front, as from the system settings. */
    returnToApp: () => foreground?.(),
    sent,
    settle,
    state,
    stop,
  };
};

describe("registering this phone for alerts", () => {
  test.each(["not-allowed", "unreadable"] as const)(
    "a phone that was %s registers when the person comes back, without asking again",
    async (before) => {
      const { asked, registered, returnToApp, sent, settle, state } = phone({
        device: before,
        server: "up",
      });
      await settle();
      expect({ registered: registered(), sent: [...sent] }).toEqual({
        registered: 0,
        sent: [],
      });

      state.device = "allowed";
      returnToApp();
      await settle();

      expect(asked).toEqual([true, false]);
      expect({ registered: registered(), sent }).toEqual({
        registered: 1,
        sent: [DEVICE],
      });
    },
  );

  test("a registration the server never took is tried again; one it took is not", async () => {
    const { registered, returnToApp, sent, settle, state } = phone({
      device: "allowed",
      server: "down",
    });
    await settle();
    expect(registered()).toBe(0);

    state.server = "up";
    returnToApp();
    await settle();
    returnToApp();
    await settle();

    expect(sent).toHaveLength(2);
    expect(registered()).toBe(1);
  });

  test("returning from the permission prompt does not start a second registration", async () => {
    const { registered, returnToApp, sent, settle } = phone({
      device: "allowed",
      server: "up",
    });
    returnToApp();
    await settle();

    expect(sent).toEqual([DEVICE]);
    expect(registered()).toBe(1);
  });

  test("stopped, a return registers nothing", async () => {
    const { asked, returnToApp, sent, settle, state, stop } = phone({
      device: "not-allowed",
      server: "up",
    });
    await settle();
    stop();
    state.device = "allowed";
    returnToApp();
    await settle();

    expect(asked).toEqual([true]);
    expect(sent).toEqual([]);
  });
});
