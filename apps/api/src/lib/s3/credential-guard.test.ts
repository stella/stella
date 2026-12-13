import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { TimeoutError } from "@stll/concurrency/with-timeout";

import {
  runWithPublicReadScope,
  withPublicReadIo,
} from "@/api/lib/legal-search/public-read-timeout-context";
import { resolveS3Credentials } from "@/api/lib/s3";
import {
  createS3CredentialGuard,
  isExpiredCredentialsError,
} from "@/api/lib/s3/credential-guard";

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const CREDENTIAL_LIFETIME_MS = 6 * 60 * 60 * 1000;

/**
 * An ECS task role as the container endpoint serves it: a credential set with
 * a real expiry, rotated on request, and a clock the test moves by hand. The
 * guard is built over this rather than over a mock, so what the tests assert
 * is when a rebuild happens relative to expiry, not that a function was called.
 */
const createFakeCredentialSource = () => {
  let now = 0;
  let expiresAt: number | null = null;
  let builds = 0;

  return {
    advanceMs: (milliseconds: number): void => {
      now += milliseconds;
    },
    get builds(): number {
      return builds;
    },
    lifecycle: {
      isStale: (): boolean =>
        expiresAt === null || now >= expiresAt - REFRESH_MARGIN_MS,
      refresh: async (): Promise<void> => {
        await Promise.resolve();
        builds += 1;
        expiresAt = now + CREDENTIAL_LIFETIME_MS;
      },
    },
  };
};

const expiredTokenError = (): Error =>
  Object.assign(new Error("The provided token has expired."), {
    name: "ExpiredToken",
  });

describe("createS3CredentialGuard", () => {
  test("canceling credential refresh stops the object operation before it starts", async () => {
    const controller = new AbortController();
    let started = false;
    const guard = createS3CredentialGuard({
      isStale: () => true,
      refresh: async (options) => {
        expect(options?.mode).toBe("replay-strict");
        expect(options?.signal).toBe(controller.signal);
        controller.abort(
          new DOMException("fixture tick expired", "TimeoutError"),
        );
        options?.signal.throwIfAborted();
      },
    });
    const rejected1 = await Result.tryPromise({
      try: async () =>
        await guard.run(
          async () => {
            started = true;
          },
          { mode: "replay-strict", signal: controller.signal },
        ),
      catch: (cause) => cause,
    });
    expect(rejected1.isErr()).toBe(true);
    if (rejected1.isErr()) {
      expect(rejected1.error).toBeInstanceOf(Error);
      if (rejected1.error instanceof Error) {
        expect(rejected1.error.message).toContain("fixture tick expired");
      }
    }
    expect(started).toBe(false);
  });

  test("rebuilds the client before the credentials expire", async () => {
    const source = createFakeCredentialSource();
    const guard = createS3CredentialGuard(source.lifecycle);

    await guard.run(async () => await Promise.resolve("first"));
    expect(source.builds).toBe(1);

    // Mid-life: the captured credentials still sign, so nothing is rebuilt.
    source.advanceMs(CREDENTIAL_LIFETIME_MS / 2);
    await guard.run(async () => await Promise.resolve("second"));
    expect(source.builds).toBe(1);

    // Inside the refresh margin, and so before the token the process is
    // holding stops being accepted.
    source.advanceMs(CREDENTIAL_LIFETIME_MS / 2 - REFRESH_MARGIN_MS + 1);
    await guard.run(async () => await Promise.resolve("third"));
    expect(source.builds).toBe(2);
  });

  test("an expired-token failure refreshes once and replays the operation", async () => {
    const source = createFakeCredentialSource();
    const guard = createS3CredentialGuard(source.lifecycle);
    let attempts = 0;

    // The rotation this guard exists for: the endpoint retired the credential
    // set between the staleness check and the request, so a client that looked
    // fresh signs with a token the service refuses.
    const written = await guard.run(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw expiredTokenError();
      }
      return await Promise.resolve("written");
    });

    expect(written).toBe("written");
    expect(attempts).toBe(2);
    // The initial build plus exactly one forced rebuild.
    expect(source.builds).toBe(2);
  });

  test("a second expired-token failure reaches the caller", async () => {
    const source = createFakeCredentialSource();
    const guard = createS3CredentialGuard(source.lifecycle);
    const failures: Error[] = [];
    let attempts = 0;

    const rejection = await guard
      .run(async () => {
        attempts += 1;
        await Promise.resolve();
        const failure = expiredTokenError();
        failures.push(failure);
        throw failure;
      })
      .then(
        () => null,
        (error: unknown) => error,
      );

    // Retrying past this would spin against a credential source that is not
    // the problem; the caller has to hear about the replay's own failure.
    expect(rejection).toBe(failures.at(1));
    expect(attempts).toBe(2);
    expect(source.builds).toBe(2);
  });

  test("a failure that is not a credential expiry is not retried", async () => {
    const source = createFakeCredentialSource();
    const guard = createS3CredentialGuard(source.lifecycle);
    const refused = Object.assign(new Error("Access Denied"), {
      name: "AccessDenied",
    });
    let attempts = 0;

    const rejection = await guard
      .run(async () => {
        attempts += 1;
        await Promise.resolve();
        throw refused;
      })
      .then(
        () => null,
        (error: unknown) => error,
      );

    // The store's own error object, not a copy of it: callers downstream match
    // on the SDK's error name to tell an absent object from an unreachable one.
    expect(rejection).toBe(refused);
    expect(attempts).toBe(1);
    expect(source.builds).toBe(1);
  });

  test("concurrent operations share one rebuild", async () => {
    const source = createFakeCredentialSource();
    const guard = createS3CredentialGuard(source.lifecycle);

    // Credential resolution reaches the network. Five writers starting at once
    // on a cold process must cost one resolution, not five.
    await Promise.all(
      Array.from(
        { length: 5 },
        async () => await guard.run(async () => await Promise.resolve("ok")),
      ),
    );

    expect(source.builds).toBe(1);
  });

  test("concurrent expired-token failures share one forced rebuild", async () => {
    const source = createFakeCredentialSource();
    const guard = createS3CredentialGuard(source.lifecycle);
    const failed = new Set<number>();

    // A rotation retires the credentials for the whole process at once, so
    // every operation in flight fails together. One endpoint request and one
    // client swap must serve the whole burst; one per failure would hammer the
    // container endpoint and race the replacements against each other.
    const results = await Promise.all(
      Array.from({ length: 5 }, async (_unused, index) =>
        guard.run(async () => {
          await Promise.resolve();
          if (!failed.has(index)) {
            failed.add(index);
            throw expiredTokenError();
          }
          return index;
        }),
      ),
    );

    expect(results).toEqual([0, 1, 2, 3, 4]);
    // The initial build plus exactly one rebuild for all five failures.
    expect(source.builds).toBe(2);
  });

  test("a failed rebuild is not cached", async () => {
    let attempts = 0;
    const guard = createS3CredentialGuard({
      isStale: () => true,
      refresh: async () => {
        await Promise.resolve();
        attempts += 1;
        if (attempts === 1) {
          throw new Error("credential endpoint unreachable");
        }
      },
    });

    const rejection = await guard.refreshStale().then(
      () => null,
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(Error);

    // A cached rejection would replay one transient endpoint failure to every
    // later operation for the life of the process.
    await guard.refreshStale();
    expect(attempts).toBe(2);
  });
});

describe("a rebuild shared by public reads", () => {
  /** A guard over a local credential endpoint that answers when it is told to. */
  const startHeldEndpoint = () => {
    const asked = Promise.withResolvers<undefined>();
    const answer = Promise.withResolvers<Response>();
    let requests = 0;
    let accessKeyId: string | undefined;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async () => {
        requests += 1;
        asked.resolve(undefined);
        return await answer.promise;
      },
    });
    const guard = createS3CredentialGuard({
      isStale: () => accessKeyId === undefined,
      refresh: async (_options, signal) => {
        const credentials = await resolveS3Credentials({
          provider: "aws-runtime",
          runtimeEnv: { AWS_CONTAINER_CREDENTIALS_FULL_URI: server.url.href },
          signal,
        });
        accessKeyId = credentials?.accessKeyId;
      },
    });
    return {
      asked: asked.promise,
      answer: () =>
        answer.resolve(
          Response.json({
            AccessKeyId: "role-access-key",
            SecretAccessKey: "role-secret-key",
            Token: "role-session-token",
          }),
        ),
      guard,
      /** One object read, which reports the credentials its client holds. */
      read: async (signal: AbortSignal) =>
        await runWithPublicReadScope(
          { budgetMs: 60_000, signal },
          async () =>
            await withPublicReadIo(
              "object-storage",
              async () =>
                await guard.run(async () => await Promise.resolve(accessKeyId)),
            ),
        ),
      get accessKeyId() {
        return accessKeyId;
      },
      get requests() {
        return requests;
      },
      [Symbol.dispose]: () => {
        void server.stop(true);
      },
    };
  };

  test.each(["starter", "waiter"] as const)(
    "outlives the %s that ends early and serves the other",
    async (ended) => {
      using endpoint = startHeldEndpoint();
      const starter = new AbortController();
      const waiter = new AbortController();
      const reads = { starter: endpoint.read(starter.signal) };
      await endpoint.asked;
      const both = { ...reads, waiter: endpoint.read(waiter.signal) };
      const reason = new DOMException("fixture budget spent", "TimeoutError");

      (ended === "starter" ? starter : waiter).abort(reason);

      // The endpoint has not answered yet, so the read that ended neither
      // waited for it nor left it registered as I/O of its own scope.
      const left = await both[ended];
      expect(left.isErr() && left.error).toBe(reason);
      expect(endpoint.accessKeyId).toBeUndefined();

      endpoint.answer();
      expect(await both[ended === "starter" ? "waiter" : "starter"]).toEqual(
        Result.ok("role-access-key"),
      );
      expect(endpoint.requests).toBe(1);
    },
  );

  test("serves an operation that joins after its only reader has ended", async () => {
    using endpoint = startHeldEndpoint();
    const reader = new AbortController();
    const reason = new DOMException("client went away", "AbortError");
    const read = endpoint.read(reader.signal);
    await endpoint.asked;

    reader.abort(reason);
    const left = await read;
    expect(left.isErr() && left.error).toBe(reason);

    const later = endpoint.guard.run(
      async () => await Promise.resolve(endpoint.accessKeyId),
    );
    endpoint.answer();
    expect(await later).toBe("role-access-key");
    expect(endpoint.requests).toBe(1);
  });

  test("is not started for a read that has already ended", async () => {
    using endpoint = startHeldEndpoint();
    const reason = new DOMException("client went away", "AbortError");

    const left = await endpoint.read(AbortSignal.abort(reason));

    expect(left.isErr() && left.error).toBe(reason);
    expect(endpoint.requests).toBe(0);
  });

  test("fails unobserved once its only reader has ended", async () => {
    const unhandled: unknown[] = [];
    const observe = (error: unknown) => {
      unhandled.push(error);
    };
    process.on("unhandledRejection", observe);
    const started = Promise.withResolvers<undefined>();
    const refresh = Promise.withResolvers<undefined>();
    let builds = 0;
    const guard = createS3CredentialGuard({
      isStale: () => true,
      refresh: async () => {
        builds += 1;
        started.resolve(undefined);
        await refresh.promise;
      },
    });
    const reader = new AbortController();
    const read = runWithPublicReadScope(
      { budgetMs: 60_000, signal: reader.signal },
      async () => await guard.refreshStale(),
    );
    await started.promise;
    reader.abort(new DOMException("client went away", "AbortError"));
    expect((await read).isErr()).toBe(true);

    refresh.reject(new TypeError("credential endpoint unreachable"));
    // Unhandled rejections are reported once the microtasks have drained.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    process.off("unhandledRejection", observe);

    expect(unhandled).toEqual([]);
    // Nor is the failure kept: the next operation resolves again.
    expect(
      (await Result.tryPromise(async () => await guard.refreshStale())).isErr(),
    ).toBe(true);
    expect(builds).toBe(2);
  });

  test("ends at its own deadline and lets the next operation start over", async () => {
    let fireDeadline: (() => void) | undefined;
    const started = Promise.withResolvers<undefined>();
    const ended: unknown[] = [];
    let builds = 0;
    const guard = createS3CredentialGuard({
      isStale: () => true,
      refresh: async (_options, signal) => {
        builds += 1;
        if (builds > 1) {
          return;
        }
        started.resolve(undefined);
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            ended.push(signal.reason);
            resolve();
          });
        });
      },
      scheduleTimeout: (callback) => {
        fireDeadline = callback;
        return () => {
          fireDeadline = undefined;
        };
      },
    });
    const waiting = Result.tryPromise({
      try: async () => await guard.refreshStale(),
      catch: (cause) => cause,
    });
    await started.promise;

    fireDeadline?.();

    const outcome = await waiting;
    expect(outcome.isErr() && outcome.error).toBeInstanceOf(TimeoutError);
    expect(ended).toEqual([outcome.isErr() && outcome.error]);
    await guard.refreshStale();
    expect(builds).toBe(2);
    expect(fireDeadline).toBeUndefined();
  });
});

describe("isExpiredCredentialsError", () => {
  const expired = [
    Object.assign(new Error("The provided token has expired."), {
      name: "ExpiredToken",
    }),
    Object.assign(new Error("boom"), { code: "ExpiredToken" }),
    Object.assign(new Error("boom"), { name: "ExpiredTokenException" }),
    Object.assign(new Error("boom"), { code: "RequestExpired" }),
    Object.assign(new Error("boom"), { name: "TokenRefreshRequired" }),
    // Unmodeled by the SDK: the service sentence is all that survives.
    Object.assign(new Error("The provided token has expired."), {
      name: "S3ServiceException",
    }),
  ];

  // Credentials that are wrong rather than old. A rebuild resolves the same
  // source and the request is refused again, so retrying only delays the
  // failure the caller has to see.
  const notExpired = [
    Object.assign(new Error("boom"), { name: "InvalidAccessKeyId" }),
    Object.assign(new Error("boom"), { name: "SignatureDoesNotMatch" }),
    Object.assign(new Error("The security token is invalid."), {
      name: "InvalidToken",
    }),
    Object.assign(new Error("boom"), { name: "AccessDenied" }),
    new Error("socket hang up"),
    null,
    undefined,
    "ExpiredToken",
  ];

  test("recognises an expired credential set", () => {
    expect(expired.map(isExpiredCredentialsError)).toEqual(
      expired.map(() => true),
    );
  });

  test("does not treat a rejected credential as an expired one", () => {
    expect(notExpired.map(isExpiredCredentialsError)).toEqual(
      notExpired.map(() => false),
    );
  });
});
