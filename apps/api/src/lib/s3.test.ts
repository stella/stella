import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { envBase } from "@/api/env-base";
import {
  corpusS3ObjectExists,
  createS3ObjectIfAbsent,
  isMissingCorpusObjectError,
  isMissingS3ObjectError,
  readCorpusS3Bytes,
  readCorpusS3BytesBounded,
  readCorpusS3Range,
  readS3ArrayBuffer,
  resolveS3Credentials,
  S3_OBJECT_WRITE_CERTAINTY,
  S3ObjectBudgetError,
  writeS3ObjectWithRetry,
} from "@/api/lib/s3";
import { isExpiredCredentialsError } from "@/api/lib/s3/credential-guard";
import { credentialsFromEnvValues } from "@/api/lib/s3/credentials";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

const testFetchState = createTestFetch();

/**
 * Runs a script against a fresh copy of the S3 module in its own process, so
 * the module's client state is the script's alone, whatever ran before.
 */
const runInFreshS3Module = async (
  script: string,
  provider: string,
): Promise<{ stdout: string; stderr: string; exit: number }> => {
  const child = Bun.spawn({
    cmd: [process.execPath, "--no-env-file", "-e", script, provider],
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    env: {
      PATH: process.env["PATH"],
      NODE_ENV: "test",
      STELLA_LOCAL_DEV: "1",
      DATABASE_URL: "postgres://fixture:fixture@localhost:5432/fixture",
      S3_ENDPOINT: "http://localhost:9000",
      S3_BUCKET: "fixture",
      S3_REGION: "us-east-1",
      S3_CREDENTIALS_PROVIDER: provider,
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/fixture",
      REDIS_URL: "redis://localhost:6379",
      CONTENT_ENCRYPTION_KEY: "a".repeat(64),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exit };
};

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200 });

const ecsCredentialsResponse = (): Response =>
  jsonResponse({
    AccessKeyId: "ecs-access-key",
    SecretAccessKey: "ecs-secret-key",
    Token: "ecs-session-token",
  });

const notFoundResponse = (): Response => new Response(null, { status: 404 });

const requestUrl = (input: string | URL | Request): string => {
  if (typeof input === "string") {
    return input;
  }

  if (input instanceof URL) {
    return input.toString();
  }

  return input.url;
};

describe("readCorpusS3BytesBounded", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    testFetchState.restore();
  });

  test("reports a declared transfer overrun as a terminal budget error", async () => {
    const stub = async (): Promise<Response> =>
      await Promise.resolve(
        new Response(new Uint8Array(8), {
          headers: { "content-length": "8" },
        }),
      );
    testFetchState.set(
      Object.assign(stub, {
        preconnect: originalFetch.preconnect,
      }),
    );

    const rejection = await readCorpusS3BytesBounded({
      key: "legal-corpus/oversized.zst",
      maxBytes: 4,
      signal: new AbortController().signal,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(rejection).toBeInstanceOf(S3ObjectBudgetError);
    expect(rejection).toMatchObject({
      key: "legal-corpus/oversized.zst",
      declaredBytes: 8,
      maxBytes: 4,
    });
  });
});

const createTrackedEcsCredentialsFetch =
  (requestedUrls: string[]) =>
  async (url: string | URL | Request): Promise<Response> => {
    requestedUrls.push(requestUrl(url));

    return ecsCredentialsResponse();
  };

describe("resolveS3Credentials", () => {
  test("deadline-bound refresh rejects absent or incomplete credentials before constructing a client", async () => {
    const script = `
      const originalFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(async () => new Response(JSON.stringify({
        AccessKeyId: "", SecretAccessKey: "fixture-secret", Token: "fixture-token"
      }), {status: 200}), {preconnect: originalFetch.preconnect});
      const { refreshS3, refreshCorpusS3, S3DeadlineCredentialsError } = await import("./src/lib/s3.ts");
      const results = [];
      if (process.argv.at(1) === "none") {
        for (const refresh of [refreshS3, refreshCorpusS3]) {
          await refresh();
          results.push(true);
        }
      }
      for (const refresh of [refreshS3, refreshCorpusS3]) {
        try {
          const signal = new AbortController().signal;
          await refresh({mode: "replay-strict", signal});
          results.push(false);
        } catch (error) {
          results.push(error instanceof S3DeadlineCredentialsError);
        }
      }
      console.log(JSON.stringify(results));
    `;
    for (const provider of ["none", "aws-runtime"]) {
      const { stdout, stderr, exit } = await runInFreshS3Module(
        script,
        provider,
      );
      expect(exit).toBe(0);
      expect(stderr).toBe("");
      expect(stdout.trim()).toBe(
        provider === "none" ? "[true,true,true,true]" : "[true,true]",
      );
    }
  });

  test("a caller deadline cancels the credential request without falling through", async () => {
    const controller = new AbortController();
    let requests = 0;
    const failure = new DOMException("fixture tick expired", "TimeoutError");
    const resolved = resolveS3Credentials({
      provider: "aws-runtime",
      signal: controller.signal,
      runtimeEnv: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/fixture" },
      fetchImpl: async (_url, init) => {
        requests++;
        const signal = init?.signal;
        if (signal === undefined || signal === null) {
          expect.unreachable();
        }
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () =>
              reject(
                signal.reason instanceof Error
                  ? signal.reason
                  : new TypeError("Expected fixture abort error"),
              ),
            {
              once: true,
            },
          );
          controller.abort(failure);
        });
      },
    });
    const rejected1 = await Result.tryPromise({
      try: async () => await resolved,
      catch: (cause) => cause,
    });
    expect(rejected1.isErr()).toBe(true);
    if (rejected1.isErr()) {
      expect(rejected1.error).toBeInstanceOf(Error);
      if (rejected1.error instanceof Error) {
        expect(rejected1.error.message).toContain("fixture tick expired");
      }
    }
    expect(requests).toBe(1);
  });

  test("bulk store operations abort credential refresh before the SDK request", async () => {
    const { stdout, stderr, exit } = await runInFreshS3Module(
      `
        const { s3BulkPartObjects } = await import("./src/handlers/case-law/ingestion/bulk-load/s3-part-objects.ts");
        const originalFetch = globalThis.fetch;
        const outcomes = [];
        for (const kind of ["read", "manifest", "list", "tag"]) {
          const run = new AbortController();
          const failure = new DOMException("fixture stop", "AbortError");
          let canceledRefresh = false;
          globalThis.fetch = Object.assign(async (_url, init) => {
            run.abort(failure);
            canceledRefresh = init?.signal?.reason === failure;
            init?.signal?.throwIfAborted();
            return new Response(JSON.stringify({
              AccessKeyId: "fixture-id", SecretAccessKey: "fixture-secret", Token: "fixture-token"
            }));
          }, { preconnect: originalFetch.preconnect });
          const store = s3BulkPartObjects({ bucket: "fixture", extractPrefix: "extract/", signal: run.signal });
          const operation = {
            read: () => store.objects.read("shard"),
            manifest: () => store.readExtractManifest({ part: "part", manifestVersionId: "version" }),
            list: () => store.objects.list("prefix/"),
            tag: () => store.tagLoaded(["shard"]),
          }[kind];
          try {
            await operation();
            outcomes.push([kind, false]);
          } catch (error) {
            outcomes.push([kind, canceledRefresh && error === failure]);
          }
        }
        console.log(JSON.stringify(outcomes));
      `,
      "aws-runtime",
    );
    expect({ stdout: stdout.trim(), stderr, exit }).toEqual({
      stdout: '[["read",true],["manifest",true],["list",true],["tag",true]]',
      stderr: "",
      exit: 0,
    });
  });
  test("treats a lazily built fallback client as stale", async () => {
    // A client another test refreshed would be fresh: the module's state is
    // the test's own only in a process of its own.
    const { stdout, stderr, exit } = await runInFreshS3Module(
      `
        const { getS3, isS3Stale } = await import("./src/lib/s3.ts");
        getS3();
        console.log(JSON.stringify(isS3Stale()));
      `,
      "none",
    );
    expect({ stdout: stdout.trim(), stderr, exit }).toEqual({
      stdout: "true",
      stderr: "",
      exit: 0,
    });
  });

  test("prefers ECS task credentials over static credentials for AWS S3 endpoints", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl = createTrackedEcsCredentialsFetch(requestedUrls);

    const credentials = await resolveS3Credentials({
      endpoint: "https://s3.eu-central-1.amazonaws.com",
      fetchImpl,
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task",
      },
      staticCredentials: {
        accessKeyId: "static-access-key",
        secretAccessKey: "static-secret-key",
      },
    });

    expect(credentials).toEqual({
      accessKeyId: "ecs-access-key",
      secretAccessKey: "ecs-secret-key",
      sessionToken: "ecs-session-token",
    });
    expect(requestedUrls).toEqual(["http://169.254.170.2/v2/credentials/task"]);
  });

  test("does not fall back to the instance role when the task token is unreadable", async () => {
    // IMDS answers with the EC2 instance's role, which on ECS is the host's
    // and is routinely broader than the task's. A task configured for
    // container credentials whose token file cannot be read must fail, not
    // quietly run under wider credentials than it was granted.
    const requestedUrls: string[] = [];
    const fetchImpl = async (
      url: string | URL | Request,
    ): Promise<Response> => {
      requestedUrls.push(requestUrl(url));
      return ecsCredentialsResponse();
    };

    await resolveS3Credentials({
      endpoint: "https://s3.eu-central-1.amazonaws.com",
      fetchImpl,
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task",
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE:
          "/var/run/secrets/does-not-exist",
      },
    });

    // The property is which endpoint was asked, not what came back: the
    // credential endpoint is skipped (no usable Authorization header) and IMDS
    // is never reached, so no instance-role credential can enter the process.
    // Resolution falling through to configured static credentials afterwards
    // is a different source and not a widening.
    expect(requestedUrls).toEqual([]);
  });

  test("prefers static credentials for S3-compatible endpoints in auto mode", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl = createTrackedEcsCredentialsFetch(requestedUrls);

    const credentials = await resolveS3Credentials({
      endpoint: "https://s3.example.com",
      fetchImpl,
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task",
      },
      staticCredentials: {
        accessKeyId: "static-access-key",
        secretAccessKey: "static-secret-key",
      },
    });

    expect(credentials).toEqual({
      accessKeyId: "static-access-key",
      secretAccessKey: "static-secret-key",
    });
    expect(requestedUrls).toEqual([]);
  });

  test("supports explicit AWS runtime credentials for S3-compatible endpoints", async () => {
    const fetchImpl = async (): Promise<Response> => ecsCredentialsResponse();

    const credentials = await resolveS3Credentials({
      endpoint: "https://s3.example.com",
      fetchImpl,
      provider: "aws-runtime",
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task",
      },
      staticCredentials: {
        accessKeyId: "static-access-key",
        secretAccessKey: "static-secret-key",
      },
    });

    expect(credentials).toEqual({
      accessKeyId: "ecs-access-key",
      secretAccessKey: "ecs-secret-key",
      sessionToken: "ecs-session-token",
    });
  });

  test("falls back to static credentials when AWS metadata credentials are unavailable", async () => {
    const fetchImpl = async (): Promise<Response> => notFoundResponse();

    const credentials = await resolveS3Credentials({
      endpoint: "https://s3.eu-central-1.amazonaws.com",
      fetchImpl,
      runtimeEnv: {},
      staticCredentials: {
        accessKeyId: "static-access-key",
        secretAccessKey: "static-secret-key",
      },
    });

    expect(credentials).toEqual({
      accessKeyId: "static-access-key",
      secretAccessKey: "static-secret-key",
    });
  });

  test("ignores invalid ECS relative credential URIs", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl = async (
      url: string | URL | Request,
    ): Promise<Response> => {
      requestedUrls.push(requestUrl(url));

      return notFoundResponse();
    };

    const credentials = await resolveS3Credentials({
      endpoint: "https://s3.eu-central-1.amazonaws.com",
      fetchImpl,
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "v2/credentials/task",
      },
      staticCredentials: {
        accessKeyId: "static-access-key",
        secretAccessKey: "static-secret-key",
      },
    });

    expect(credentials).toEqual({
      accessKeyId: "static-access-key",
      secretAccessKey: "static-secret-key",
    });
    expect(requestedUrls).toEqual(["http://169.254.169.254/latest/api/token"]);
  });
});

describe("credentialsFromEnvValues", () => {
  test("returns null when both env vars are unset", () => {
    expect(credentialsFromEnvValues(undefined, undefined)).toBeNull();
  });

  test("returns null when only access key is set", () => {
    expect(credentialsFromEnvValues("real-key", undefined)).toBeNull();
  });

  test("returns the configured credentials when both are real values", () => {
    expect(credentialsFromEnvValues("AKIA-real", "real-secret")).toEqual({
      accessKeyId: "AKIA-real",
      secretAccessKey: "real-secret",
    });
  });

  test("rejects the use-iam-role placeholder so we fall through to runtime resolution", () => {
    expect(credentialsFromEnvValues("use-iam-role", "use-iam-role")).toBeNull();
  });

  test("rejects when either side is the placeholder", () => {
    expect(credentialsFromEnvValues("AKIA-real", "use-iam-role")).toBeNull();
    expect(credentialsFromEnvValues("use-iam-role", "real-secret")).toBeNull();
  });

  test("treats an empty string as unset (defensive)", () => {
    expect(credentialsFromEnvValues("", "")).toBeNull();
  });

  test("rejects placeholder regardless of casing or surrounding whitespace", () => {
    expect(credentialsFromEnvValues("USE-IAM-ROLE", "use-iam-role")).toBeNull();
    expect(
      credentialsFromEnvValues("  use-iam-role  ", "  use-iam-role  "),
    ).toBeNull();
    expect(credentialsFromEnvValues("Use-Iam-Role", "use-iam-role")).toBeNull();
  });
});

describe("writeS3ObjectWithRetry", () => {
  const object = {
    contentType: "text/html",
    data: "<html></html>",
    key: "case-law/raw/source/hash",
  };

  test("the existing corpus exists caller retains Bun behavior even with an aborted signal", async () => {
    const store = startFakeS3();
    try {
      const bucket = envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;
      store.put(bucket, "fixture-existing-pack", new Uint8Array([1]));
      const controller = new AbortController();
      controller.abort(new DOMException("fixture canceled", "AbortError"));
      expect(
        await corpusS3ObjectExists("fixture-existing-pack", controller.signal),
      ).toBe(true);
      const rejected2 = await Result.tryPromise({
        try: async () =>
          await corpusS3ObjectExists(
            "fixture-existing-pack",
            controller.signal,
            {
              mode: "replay-strict",
              signal: controller.signal,
            },
          ),
        catch: (cause) => cause,
      });
      expect(rejected2.isErr()).toBe(true);
      if (rejected2.isErr()) {
        expect(rejected2.error).toBeInstanceOf(Error);
        if (rejected2.error instanceof Error) {
          expect(rejected2.error.message).toContain("fixture canceled");
        }
      }
      expect(
        store.requests.filter(({ method }) => method === "HEAD"),
      ).toHaveLength(1);
    } finally {
      store.stop();
    }
  });

  test("an in-flight PUT receives cancellation and never starts another attempt", async () => {
    const controller = new AbortController();
    let attempts = 0;
    let canceled = false;
    const rejected3 = await Result.tryPromise({
      try: async () =>
        await writeS3ObjectWithRetry(
          { ...object, signal: controller.signal },
          { type: "fixture" },
          async ({ signal }) => {
            attempts++;
            if (signal === undefined) {
              expect.unreachable();
            }
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  canceled = true;
                  reject(
                    signal.reason instanceof Error
                      ? signal.reason
                      : new TypeError("Expected fixture abort error"),
                  );
                },
                { once: true },
              );
              controller.abort(
                new DOMException("fixture tick expired", "TimeoutError"),
              );
            });
          },
        ),
      catch: (cause) => cause,
    });
    expect(rejected3.isErr()).toBe(true);
    if (rejected3.isErr()) {
      expect(rejected3.error).toBeInstanceOf(Error);
      if (rejected3.error instanceof Error) {
        expect(rejected3.error.message).toContain("fixture tick expired");
      }
    }
    expect(canceled).toBe(true);
    expect(attempts).toBe(1);
  });

  test("an already expired deadline starts no object write", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("fixture tick expired", "TimeoutError"));
    let attempts = 0;
    const rejected4 = await Result.tryPromise({
      try: async () =>
        await writeS3ObjectWithRetry(
          { ...object, signal: controller.signal },
          { type: "fixture" },
          async () => {
            attempts++;
          },
        ),
      catch: (cause) => cause,
    });
    expect(rejected4.isErr()).toBe(true);
    if (rejected4.isErr()) {
      expect(rejected4.error).toBeInstanceOf(Error);
      if (rejected4.error instanceof Error) {
        expect(rejected4.error.message).toContain("fixture tick expired");
      }
    }
    expect(attempts).toBe(0);
  });

  test("the real SDK's unconditional and conditional PUT paths stop on the caller deadline", async () => {
    const store = startFakeS3();
    try {
      for (const conditional of [false, true]) {
        const key = `fixture-deadline-${conditional}`;
        const controller = new AbortController();
        const held = store.holdNext({ method: "PUT", keyIncludes: key });
        const pending = conditional
          ? createS3ObjectIfAbsent({
              ...object,
              key,
              signal: controller.signal,
              s3Policy: { mode: "replay-strict", signal: controller.signal },
            })
          : writeS3ObjectWithRetry(
              {
                ...object,
                key,
                signal: controller.signal,
                s3Policy: { mode: "replay-strict", signal: controller.signal },
              },
              { type: "fixture" },
            );
        try {
          await held.reached;
          controller.abort(
            new DOMException("fixture tick expired", "TimeoutError"),
          );
          const rejected5 = await Result.tryPromise({
            try: async () => await pending,
            catch: (cause) => cause,
          });
          expect(rejected5.isErr()).toBe(true);
          if (rejected5.isErr()) {
            expect(rejected5.error).toBeInstanceOf(Error);
            if (rejected5.error instanceof Error) {
              expect(rejected5.error.message).toContain("fixture tick expired");
            }
          }
          expect(
            store.requests.filter(
              (request) => request.key === key && request.method === "PUT",
            ),
          ).toHaveLength(1);
        } finally {
          held.release();
        }
      }
    } finally {
      store.stop();
    }
  });

  const failingWriter =
    (
      attempts: { code?: string; count: number },
      failuresBeforeSuccess: number,
    ) =>
    async (): Promise<string> => {
      attempts.count += 1;
      if (attempts.count > failuresBeforeSuccess) {
        return await Promise.resolve("written");
      }
      throw Object.assign(new Error("an unexpected error has occurred"), {
        ...(attempts.code === undefined ? {} : { code: attempts.code }),
      });
    };

  test("a transient failure does not reach the caller", async () => {
    // The failure this helper exists for: one `ConnectionClosed` from a
    // dropped idle socket propagating out of a bare write. The case-law
    // pipeline holds its page cursor on any raw-upload failure, so a single
    // recoverable blip is enough to stall a whole source.
    const attempts = { code: "ConnectionClosed", count: 0 };

    const certainty = await writeS3ObjectWithRetry(
      object,
      { type: "fixture" },
      failingWriter(attempts, 1),
    );

    expect(attempts.count).toBe(2);
    expect(certainty).toBe(S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN);
  });

  test("a first-attempt success is confirmed settled", async () => {
    const attempts = { count: 0 };

    const certainty = await writeS3ObjectWithRetry(
      object,
      { type: "fixture" },
      failingWriter(attempts, 0),
    );

    expect(attempts.count).toBe(1);
    expect(certainty).toBe(S3_OBJECT_WRITE_CERTAINTY.CONFIRMED);
  });

  test("an unrecognised code retries rather than wedging the caller", async () => {
    // Retryability is a denylist, so a transport code nobody enumerated
    // still recovers. An allowlist would reintroduce the stall for every
    // code the list happens to miss.
    const attempts = { code: "SomeCodeNobodyEnumerated", count: 0 };

    const certainty = await writeS3ObjectWithRetry(
      object,
      { type: "fixture" },
      failingWriter(attempts, 1),
    );

    expect(attempts.count).toBe(2);
    expect(certainty).toBe(S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN);
  });

  test("a terminal rejection is not retried", async () => {
    // AccessDenied is a decision, not a blip: replaying the same bytes
    // reproduces it, so retrying only delays the caller's failure.
    const attempts = { code: "AccessDenied", count: 0 };

    // bun-types declares `.rejects.toThrow` as void, so awaiting it trips
    // type-aware lint; capture the rejection explicitly instead.
    const rejection = await writeS3ObjectWithRetry(
      object,
      { type: "fixture" },
      failingWriter(attempts, Number.POSITIVE_INFINITY),
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(rejection).toBeInstanceOf(Error);
    expect(attempts.count).toBe(1);
  });

  test("retries stay bounded and surface the last failure", async () => {
    // A permanently transient-looking failure must still terminate: the
    // caller needs to hear about it rather than have the write spin.
    const attempts = { code: "ConnectionClosed", count: 0 };
    const failures: Error[] = [];
    const write = async (): Promise<never> => {
      attempts.count += 1;
      const failure = Object.assign(
        new Error(`write attempt ${attempts.count} failed`),
        { code: attempts.code },
      );
      failures.push(failure);
      throw failure;
    };

    const rejection = await writeS3ObjectWithRetry(
      object,
      { type: "fixture" },
      write,
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(attempts.count).toBe(3);
    expect(rejection).toBe(failures.at(2));
  });
});

describe("isMissingS3ObjectError", () => {
  // The distinction this draws decides whether a caller may record "this
  // object is not there" against a key. Only the store's own answer counts;
  // a failure to reach the store is not an answer.
  const missing = [
    Object.assign(new Error("The specified key does not exist."), {
      name: "NoSuchKey",
    }),
    Object.assign(new Error("Not Found"), { name: "NotFound" }),
    Object.assign(new Error("The specified version does not exist."), {
      name: "NoSuchVersion",
    }),
  ];

  const unanswered = [
    new Error("socket hang up"),
    Object.assign(new Error("Request aborted"), { name: "TimeoutError" }),
    Object.assign(new Error("The security token is invalid."), {
      name: "InvalidToken",
      $metadata: { httpStatusCode: 403 },
    }),
    Object.assign(new Error("Service unavailable"), {
      $metadata: { httpStatusCode: 503 },
    }),
    Object.assign(new Error("status without an S3 error code"), {
      $metadata: { httpStatusCode: 404 },
    }),
    Object.assign(new Error("The specified bucket does not exist."), {
      name: "NoSuchBucket",
      $metadata: { httpStatusCode: 404 },
    }),
    new DOMException("aborted", "AbortError"),
    null,
    undefined,
    "NoSuchKey",
  ];

  test("a confirmed absence is recognised", () => {
    expect(missing.map(isMissingS3ObjectError)).toEqual(
      missing.map(() => true),
    );
  });

  test("a failure to reach the store is not an absence", () => {
    expect(unanswered.map(isMissingS3ObjectError)).toEqual(
      unanswered.map(() => false),
    );
  });
});

/**
 * The range reader is the only path that hands a caller a slice of a larger
 * object, so it is exercised against a fake store that serves exactly what
 * the request header names. A one-byte error in the header end would surface
 * as a body of the wrong length here.
 */
describe("readCorpusS3Range", () => {
  const originalFetch = globalThis.fetch;
  const object = new Uint8Array(256).map((_, index) => index);
  const seenRangeHeaders: string[] = [];

  // Serves the byte range the header names, the way an object store does.
  const rangeServingFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const range = headers.get("range");
    if (range === null) {
      return await Promise.resolve(new Response(object, { status: 200 }));
    }
    seenRangeHeaders.push(range);
    const match = /^bytes=(?<first>\d+)-(?<last>\d+)$/u.exec(range);
    const first = Number(match?.groups?.["first"]);
    const last = Number(match?.groups?.["last"]);
    const body = object.slice(first, last + 1);
    return await Promise.resolve(
      new Response(body, {
        status: 206,
        headers: {
          "content-range": `bytes ${first}-${last}/${object.byteLength}`,
          "content-length": String(body.byteLength),
        },
      }),
    );
  };

  const installFetch = (
    stub: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response>,
  ) => {
    testFetchState.set(
      Object.assign(stub, {
        preconnect: originalFetch.preconnect,
      }),
    );
  };

  afterEach(() => {
    testFetchState.restore();
    seenRangeHeaders.length = 0;
  });

  test("asks for the inclusive range and returns exactly those bytes", async () => {
    installFetch(rangeServingFetch);

    const bytes = await readCorpusS3Range({
      key: "legal-corpus/packs/jurisdiction=SVK/p.pack",
      offset: 100,
      length: 7,
      signal: new AbortController().signal,
    });

    expect(seenRangeHeaders).toEqual(["bytes=100-106"]);
    expect([...bytes]).toEqual([100, 101, 102, 103, 104, 105, 106]);
  });

  test("refuses a store that ignores the range and answers 200", async () => {
    installFetch(async (input, init) => {
      const full = await rangeServingFetch(input, {
        ...init,
        headers: undefined,
      });
      return full;
    });

    const rejection: unknown = await readCorpusS3Range({
      key: "legal-corpus/packs/jurisdiction=SVK/p.pack",
      offset: 0,
      length: 8,
      signal: new AbortController().signal,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(rejection).toMatchObject({
      message: expect.stringContaining("not 206"),
    });
  });

  test("distinguishes an absent corpus object from other 404 responses", async () => {
    const readRejection = async (body: string | null) => {
      installFetch(
        async () =>
          await Promise.resolve(
            new Response(body, {
              status: 404,
              ...(body === null
                ? {}
                : { headers: { "content-type": "application/xml" } }),
            }),
          ),
      );
      return await readCorpusS3Range({
        key: "legal-corpus/packs/jurisdiction=SVK/missing.pack",
        offset: 0,
        length: 8,
        signal: new AbortController().signal,
      }).then(
        () => null,
        (error: unknown) => error,
      );
    };

    expect(
      isMissingCorpusObjectError(
        await readRejection(
          "<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>",
        ),
      ),
    ).toBe(true);
    expect(
      isMissingCorpusObjectError(
        await readRejection(
          "<Error><Code>NoSuchBucket</Code><Message>missing</Message></Error>",
        ),
      ),
    ).toBe(false);
    expect(isMissingCorpusObjectError(await readRejection(null))).toBe(false);
  });

  test("refuses a 206 whose Content-Range is not the requested range", async () => {
    installFetch(
      async () =>
        await Promise.resolve(
          new Response(object.slice(0, 8), {
            status: 206,
            headers: {
              "content-range": `bytes 1-8/${object.byteLength}`,
              "content-length": "8",
            },
          }),
        ),
    );

    const rejection: unknown = await readCorpusS3Range({
      key: "legal-corpus/packs/jurisdiction=SVK/p.pack",
      offset: 0,
      length: 8,
      signal: new AbortController().signal,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(rejection).toMatchObject({
      message: expect.stringContaining("different range"),
    });
  });

  test("refuses a body whose length differs from the range", async () => {
    installFetch(
      async () =>
        await Promise.resolve(
          new Response(object.slice(0, 9), {
            status: 206,
            headers: {
              "content-range": `bytes 0-7/${object.byteLength}`,
              "content-length": "9",
            },
          }),
        ),
    );

    const rejection: unknown = await readCorpusS3Range({
      key: "legal-corpus/packs/jurisdiction=SVK/p.pack",
      offset: 0,
      length: 8,
      signal: new AbortController().signal,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(rejection).toMatchObject({
      message: expect.stringContaining("expected 8"),
    });
  });
});

/**
 * The same reader against the in-process store, so the range it asks for is
 * served by something that answers a `Range` header the way S3 does rather
 * than by a stub written to match the request. A pack is exactly this shape:
 * one object holding several members back to back, each addressed by its
 * offset and length.
 */
describe("readCorpusS3Range over the fake store", () => {
  const originalFetch = globalThis.fetch;
  const corpusBucket = envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;
  const key = "legal-corpus/packs/jurisdiction=SVK/members.pack";
  const signal = new AbortController().signal;
  const members = ["first-member", "second-member", "third"].map((member) =>
    new TextEncoder().encode(member),
  );
  const memberOffset = (index: number): number =>
    members
      .slice(0, index)
      .reduce((total, member) => total + member.byteLength, 0);
  const pack = new Uint8Array(memberOffset(members.length));
  for (const [index, member] of members.entries()) {
    pack.set(member, memberOffset(index));
  }
  const memberAt = (index: number): Uint8Array =>
    members[index] ?? panic(`the synthetic pack has no member ${index}`);
  let fake: FakeS3;

  const rangesServed = (): (string | null)[] =>
    fake.requests
      .filter(({ method }) => method === "GET")
      .map(({ range }) => range);

  beforeEach(() => {
    fake = startFakeS3();
    fake.put(corpusBucket, key, pack);
  });

  afterEach(() => {
    testFetchState.restore();
    fake.stop();
  });

  test("returns the member in the middle of the pack and nothing around it", async () => {
    const offset = memberOffset(1);

    const bytes = await readCorpusS3Range({
      key,
      offset,
      length: memberAt(1).byteLength,
      signal,
    });

    expect(new TextDecoder().decode(bytes)).toBe("second-member");
    // Inclusive last byte: an exclusive end would overrun into the third
    // member, and the store would serve that longer span happily.
    expect(rangesServed()).toEqual([
      `bytes=${offset}-${offset + memberAt(1).byteLength - 1}`,
    ]);
  });

  test("refuses a range running past the end instead of taking the short read", async () => {
    const offset = memberOffset(2);

    const rejection: unknown = await readCorpusS3Range({
      key,
      offset,
      // Past the last byte: S3 clamps such a range to the object and answers
      // 206 over the shorter span, so the caller only learns the difference
      // from `Content-Range`.
      length: pack.byteLength - offset + 16,
      signal,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(rejection).toMatchObject({
      message: expect.stringContaining("different range"),
    });
  });

  test("refuses a range starting past the end", async () => {
    const rejection: unknown = await readCorpusS3Range({
      key,
      offset: pack.byteLength,
      length: 4,
      signal,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    // Unsatisfiable, so the store answers 416 rather than a body, and the
    // code reaches the caller for the credential guard to classify.
    expect(rejection).toMatchObject({ status: 416, code: "InvalidRange" });
  });

  test("refuses a store that drops the range header and answers with the pack", async () => {
    const withoutRange = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.delete("range");
      return await originalFetch(input, { ...init, headers });
    };
    testFetchState.set(
      Object.assign(withoutRange, {
        preconnect: originalFetch.preconnect,
      }),
    );

    const rejection: unknown = await readCorpusS3Range({
      key,
      offset: memberOffset(1),
      length: memberAt(1).byteLength,
      signal,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(rejection).toMatchObject({
      message: expect.stringContaining("not 206"),
    });
    expect(rangesServed()).toEqual([null]);
  });
});

describe("readS3ArrayBuffer", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    testFetchState.restore();
  });

  test("installs a deadline when the caller supplies no signal", async () => {
    let requestSignal: AbortSignal | null | undefined;
    const stub = async (
      _input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      requestSignal = init?.signal;
      return await Promise.resolve(new Response(new Uint8Array([1, 2, 3])));
    };
    testFetchState.set(
      Object.assign(stub, {
        preconnect: originalFetch.preconnect,
      }),
    );

    const bytes = new Uint8Array(await readS3ArrayBuffer("documents/test"));

    expect(requestSignal).toBeInstanceOf(AbortSignal);
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
  });
});

/**
 * The presigned read path learns about a refused credential from a response
 * rather than from a thrown request failure, so the response's error code has
 * to survive into the raised error: that code is the only thing the credential
 * guard can classify an expiry by.
 */
describe("presigned reads and expired credentials", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    testFetchState.restore();
  });

  const installFetch = (
    stub: (input: string | URL | Request) => Promise<Response>,
  ) => {
    testFetchState.set(
      Object.assign(stub, {
        preconnect: originalFetch.preconnect,
      }),
    );
  };

  const expiredTokenResponse = (): Response =>
    new Response(
      "<Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>",
      { status: 400, headers: { "content-type": "application/xml" } },
    );

  test("a 400 ExpiredToken is refreshed and replayed once", async () => {
    // Static env credentials resolve without a request, so every fetch counted
    // here is the object read itself: one refused, one replayed.
    let reads = 0;
    installFetch(async () => {
      reads += 1;
      if (reads === 1) {
        return await Promise.resolve(expiredTokenResponse());
      }
      return await Promise.resolve(new Response(new Uint8Array([7, 8, 9])));
    });

    const bytes = new Uint8Array(await readS3ArrayBuffer("documents/rotated"));

    expect(reads).toBe(2);
    expect(bytes).toEqual(new Uint8Array([7, 8, 9]));
  });

  test("the code survives onto the error when the replay also fails", async () => {
    installFetch(async () => await Promise.resolve(expiredTokenResponse()));

    const rejection = await readCorpusS3Bytes(
      "legal-corpus/rotated.zst",
      new AbortController().signal,
    ).then(
      () => null,
      (error: unknown) => error,
    );

    // Without the code the guard cannot tell this from any other 400, and the
    // read never gets its replay.
    expect(rejection).toMatchObject({ status: 400, code: "ExpiredToken" });
    expect(isExpiredCredentialsError(rejection)).toBe(true);
  });

  test("a 400 that is not an expiry is raised without a replay", async () => {
    let reads = 0;
    installFetch(async () => {
      reads += 1;
      return await Promise.resolve(
        new Response(
          "<Error><Code>InvalidArgument</Code><Message>bad</Message></Error>",
          { status: 400, headers: { "content-type": "application/xml" } },
        ),
      );
    });

    const rejection = await readCorpusS3Bytes(
      "legal-corpus/bad-request.zst",
      new AbortController().signal,
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(reads).toBe(1);
    expect(rejection).toMatchObject({ status: 400, code: "InvalidArgument" });
  });

  test("absence stays a 404-only conclusion", async () => {
    // `NotFound` carried on any other status says something about the request,
    // not about the key, so it must not read as an absent object.
    installFetch(
      async () =>
        await Promise.resolve(
          new Response(
            "<Error><Code>NotFound</Code><Message>nope</Message></Error>",
            { status: 403, headers: { "content-type": "application/xml" } },
          ),
        ),
    );

    const rejection = await readCorpusS3Bytes(
      "legal-corpus/forbidden.zst",
      new AbortController().signal,
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isMissingCorpusObjectError(rejection)).toBe(false);
    expect(rejection).toMatchObject({ status: 403, code: "NotFound" });
  });
});
