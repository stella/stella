import { describe, expect, test } from "bun:test";

import type { Timer } from "@/connection/deadline";
import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import type { StoredSession } from "@/connection/session";
import { createPushRegistration } from "@/state/push-devices";
import type { PushAddress } from "@/state/push-devices";

const SESSION: StoredSession = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const ADDRESS: PushAddress = {
  token: "abc123",
  environment: "production",
  bundleId: "app.example.stella",
  appVersion: "1.0.0",
};

const settle = async () => {
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
};

/** A phone and a server whose every answer the test gives, in its order. */
const phone = async () => {
  const lookups: {
    readonly ask: boolean;
    readonly answer: (device: PushAddress | null) => void;
    readonly fail: () => void;
  }[] = [];
  const requests: {
    readonly line: string;
    readonly answer: (response: Response) => void;
  }[] = [];
  const fetch: Fetch = async (input, init) =>
    await new Promise<Response>((resolve) => {
      const path = input.replace(`${SESSION.serverUrl}/v1/me/`, "");
      const locale =
        typeof init?.body === "string"
          ? (/"locale":"(?<locale>[^"]+)"/u.exec(init.body)?.groups?.[
              "locale"
            ] ?? "")
          : "";
      requests.push({
        line: `${init?.method ?? "GET"} ${path} ${locale}`.trim(),
        answer: resolve,
      });
    });
  const timers = new Set<{ readonly at: number; readonly fire: () => void }>();
  let now = 0;
  const timer: Timer = (ms, fire) => {
    const entry = { at: now + ms, fire };
    timers.add(entry);
    return () => {
      timers.delete(entry);
    };
  };
  const fireDue = () => {
    for (const entry of [...timers].filter(({ at }) => at <= now)) {
      timers.delete(entry);
      entry.fire();
    }
  };
  const store = createSessionStore({
    read: async () => await Promise.resolve(SESSION),
    write: async () => {
      await Promise.resolve();
    },
    prepareClear: async () => {
      await Promise.resolve();
    },
    clear: async () => {
      await Promise.resolve();
    },
  });
  const registration = createPushRegistration({
    currentDevice: async ({ ask }) =>
      await new Promise<PushAddress | null>((resolve, reject) => {
        lookups.push({
          ask,
          answer: resolve,
          fail: () => {
            reject(new TypeError("no token"));
          },
        });
      }),
    fetch,
    source: createAccessTokenSource({
      fetch,
      initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
      now: () => 0,
      session: SESSION,
      generation: store.generation(),
      store,
    }),
    timer,
  });
  let foreground: (() => void) | undefined;
  const start = (locale: string) =>
    registration.start({
      locale,
      onForeground: (listener) => {
        foreground = listener;
        return () => {
          foreground = undefined;
        };
      },
    });
  const stop = start("en");
  await settle();
  return {
    asked: () => lookups.map(({ ask }) => ask),
    /** Answers the latest lookup, or the one at `index`. */
    lookUp: async (
      result: "allowed" | "not-allowed" | "unreadable",
      index = -1,
    ) => {
      const lookup = lookups.at(index);
      if (result === "unreadable") {
        lookup?.fail();
      } else {
        lookup?.answer(result === "allowed" ? ADDRESS : null);
      }
      await settle();
    },
    registration,
    /** Answers the latest request. */
    reply: async (status: 200 | 503) => {
      requests.at(-1)?.answer(Response.json({}, { status }));
      await settle();
    },
    /** The app comes back to the front, as from the system settings. */
    returnToApp: async () => {
      foreground?.();
      await settle();
    },
    sent: () => requests.map(({ line }) => line),
    start,
    stop,
    timers: () => timers.size,
    /** Lets `ms` pass, in steps, as nested deadlines start late. */
    wait: async (ms: number) => {
      for (const end = now + ms; now < end;) {
        now += 500;
        fireDue();
        await settle();
      }
    },
  };
};

const PUT_EN = "PUT push-devices en";
const PUT_CS = "PUT push-devices cs";
const DELETE = "DELETE push-devices/abc123";

describe("registering this phone for alerts", () => {
  test.each(["not-allowed", "unreadable"] as const)(
    "a phone that was %s registers when the person comes back, without asking again",
    async (before) => {
      const app = await phone();
      await app.lookUp(before);
      expect(app.sent()).toEqual([]);

      await app.returnToApp();
      await app.lookUp("allowed");

      expect(app.asked()).toEqual([true, false]);
      expect(app.sent()).toEqual([PUT_EN]);
    },
  );

  test("a registration the server never took is tried again; one it took is not", async () => {
    const app = await phone();
    await app.lookUp("allowed");
    await app.reply(503);
    await app.returnToApp();
    await app.lookUp("allowed");
    await app.reply(200);
    await app.returnToApp();

    expect(app.sent()).toEqual([PUT_EN, PUT_EN]);
    expect(app.asked()).toHaveLength(2);
  });

  test("a return during an attempt that fails is one more try, without asking", async () => {
    const app = await phone();
    await app.returnToApp();
    await app.returnToApp();
    await app.lookUp("not-allowed");
    expect(app.asked()).toEqual([true, false]);

    await app.lookUp("not-allowed");
    expect(app.asked()).toEqual([true, false]);
  });

  test("a return during an attempt that works starts no second one", async () => {
    const app = await phone();
    await app.returnToApp();
    await app.lookUp("allowed");
    await app.reply(200);

    expect(app.asked()).toEqual([true]);
    expect(app.sent()).toEqual([PUT_EN]);
  });

  test("a language changed during a slow registration is the last one sent", async () => {
    const app = await phone();
    await app.lookUp("allowed");
    app.stop();
    app.start("cs");
    await settle();
    expect(app.sent()).toEqual([PUT_EN]);

    await app.reply(200);
    await app.lookUp("allowed");
    await app.reply(200);

    expect(app.sent()).toEqual([PUT_EN, PUT_CS]);
  });

  test("a device lookup that outlasts a language change registers the new language", async () => {
    const app = await phone();
    app.stop();
    app.start("cs");
    await settle();
    // Should the change look the phone up by itself, that one answers first.
    await app.lookUp("allowed", 1);
    await app.reply(200);
    await app.lookUp("allowed", 0);
    await app.reply(200);

    expect(app.sent()).toEqual([PUT_CS]);
  });

  test("a sign-out waits for a registration on its way, then removes the phone", async () => {
    const app = await phone();
    await app.lookUp("allowed");
    const ended = app.registration.end();
    await app.returnToApp();
    expect(app.sent()).toEqual([PUT_EN]);

    await app.reply(200);
    expect(app.sent()).toEqual([PUT_EN, DELETE]);
    await app.reply(200);
    await ended;
    await app.returnToApp();

    expect(app.sent()).toEqual([PUT_EN, DELETE]);
  });

  test("a device lookup that outlasts the sign-out registers nothing", async () => {
    const app = await phone();
    const ended = app.registration.end();
    await settle();
    // The sign-out's own lookup answers first, and the first one last.
    await app.lookUp("allowed", 1);
    await app.reply(200);
    await ended;
    await app.lookUp("allowed", 0);
    await app.returnToApp();

    expect(app.sent()).toEqual([DELETE]);
  });

  test("a sign-out does not wait for a token lookup that never answers", async () => {
    const app = await phone();
    let done = false;
    const ended = app.registration.end().then(() => {
      done = true;
      return done;
    });
    await app.wait(5000);

    expect(done).toBeTrue();
    expect(await ended).toBeTrue();
    expect(app.sent()).toEqual([]);
    expect(app.timers()).toBe(0);
  });

  test("a registration that never answers is cancelled for the removal", async () => {
    const app = await phone();
    await app.lookUp("allowed");
    const ended = app.registration.end();
    await app.wait(2500);
    expect(app.sent()).toEqual([PUT_EN, DELETE]);
    await app.reply(200);
    await ended;

    expect(app.timers()).toBe(0);
  });

  test("a removal that never answers ends with the deadline", async () => {
    const app = await phone();
    await app.lookUp("allowed");
    let done = false;
    const ended = app.registration.end().then(() => {
      done = true;
      return done;
    });
    await app.wait(4500);
    expect(done).toBeFalse();
    await app.wait(500);

    expect(done).toBeTrue();
    expect(await ended).toBeTrue();
  });

  test("a sign-out that did not go through registers the phone again", async () => {
    const app = await phone();
    await app.lookUp("allowed");
    await app.reply(200);
    const ended = app.registration.end();
    await settle();
    await app.reply(200);
    await ended;

    app.registration.resume();
    await settle();
    await app.lookUp("allowed");

    expect(app.asked()).toEqual([true, false]);
    expect(app.sent()).toEqual([PUT_EN, DELETE, PUT_EN]);
  });

  test("stopped, a return registers nothing", async () => {
    const app = await phone();
    await app.lookUp("not-allowed");
    app.stop();
    await app.returnToApp();

    expect(app.asked()).toEqual([true]);
    expect(app.sent()).toEqual([]);
  });
});
