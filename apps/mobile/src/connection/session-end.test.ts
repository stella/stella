import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { NO_ANNOUNCED_FIELDS } from "../test-support/request-fields";
import type { AccessTokenSource, StoredSession } from "./session";
import { createSessionEndBoundary, createSessionEndings } from "./session-end";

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

const never = async (): Promise<void> => {
  await new Promise<void>(() => {
    // Never settles.
  });
};

describe("session end boundary", () => {
  test("runs every registered handler with the reason and the session", async () => {
    const boundary = createSessionEndBoundary();
    const seen: string[] = [];
    boundary.register(async (reason, session) => {
      seen.push(`a:${reason}:${session.userId}`);
    });
    boundary.register(async (reason) => {
      seen.push(`b:${reason}`);
    });

    await boundary.run("signed-out", SESSION);

    expect(seen).toHaveLength(2);
    expect(seen).toContain("a:signed-out:user-1");
    expect(seen).toContain("b:signed-out");
  });

  test("an unregistered handler no longer runs, and only its own registration goes", async () => {
    const boundary = createSessionEndBoundary();
    let runs = 0;
    const handler = async () => {
      runs += 1;
    };
    const first = boundary.register(handler);
    boundary.register(handler);
    first();

    await boundary.run("ended", SESSION);

    expect(runs).toBe(1);
  });

  test("a handler that fails or never settles does not hold the session open", async () => {
    const boundary = createSessionEndBoundary(20);
    let finished = false;
    boundary.register(async () => {
      throw new Error("could not save");
    });
    boundary.register(() => {
      throw new Error("threw before returning a promise");
    });
    boundary.register(never);
    boundary.register(async () => {
      finished = true;
    });

    await boundary.run("ended", SESSION);

    expect(finished).toBe(true);
  });
});

describe("ending a session once", () => {
  const source: AccessTokenSource = {
    session: () => undefined,
    accessToken: async () => await Promise.resolve(Result.ok("access")),
    invalidate: () => undefined,
    requestFields: NO_ANNOUNCED_FIELDS,
  };

  test("a second caller joins the ending under way", async () => {
    const endings = createSessionEndings();
    const first = Promise.withResolvers<Result<void, never>>();
    let runs = 0;
    const end = async () => {
      runs += 1;
      return await first.promise;
    };
    const both = Promise.all([
      endings.run(source, end),
      endings.run(source, end),
    ]);
    expect(endings.has(source)).toBeTrue();
    first.resolve(Result.ok(undefined));

    expect((await both).every((outcome) => outcome.isOk())).toBeTrue();
    expect(runs).toBe(1);
  });

  test("a session that was kept, or whose ending broke off, can end again", async () => {
    const endings = createSessionEndings();
    const done = async () => await Promise.resolve(Result.ok(undefined));
    await endings.run(source, done);
    expect(endings.has(source)).toBeTrue();
    endings.kept(source);
    expect(endings.has(source)).toBeFalse();

    const broken = endings.run(
      source,
      async () => await Promise.reject(new TypeError("broke off")),
    );
    expect(await broken.catch((error: unknown) => error)).toBeInstanceOf(
      TypeError,
    );
    expect(endings.has(source)).toBeFalse();
  });
});
