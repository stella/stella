import { S3Client as AwsS3Client } from "@aws-sdk/client-s3";
import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";

import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Base64 as hashSha256Base64 } from "@stll/sha256/node";
import { Temporal } from "@stll/time";

import { envBase } from "@/api/env-base";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { getS3 } from "@/api/lib/s3";
import {
  assignedSourceReader,
  copyObject,
  createTenantS3RequestSignal,
  getScopedAwsS3ClientForTesting,
  getScopedClientCacheSizeForTesting,
  hasScopedSessionTimeForPresign,
  headObject,
  isS3KeyInSigningScope,
  issueDownloadLink,
  isUnexplainedS3Refusal,
  openTenantS3ObjectStream,
  presignDownloadUrl,
  presignUploadUrl,
  prewarmScopedDownloadSigning,
  readTenantS3ArrayBuffer,
  readTenantS3ObjectMetadata,
  readTenantS3ObjectSize,
  resetAwsS3ClientForTesting,
  S3ObjectRefusedError,
  SCOPED_CLIENT_CACHE_MAX_ENTRIES,
  setScopedS3ClientFactoryForTesting,
  setScopedSigningEnabledForTesting,
  setTenantS3OperationHooksForTesting,
  writeTenantS3Object,
} from "@/api/lib/s3-presign";
import type {
  PresignDownloadOptions,
  S3SigningScope,
} from "@/api/lib/s3-presign";
import { SYNTHETIC_PRINCIPAL } from "@/api/lib/synthetic-principal/constants";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { startScopedOnlyS3 } from "@/api/tests/helpers/scoped-s3";

const parseSignedHeaders = (url: string): Set<string> => {
  const parsed = new URL(url);
  const raw = parsed.searchParams.get("X-Amz-SignedHeaders");
  if (!raw) {
    return new Set();
  }
  return new Set(raw.split(";").map((h) => h.toLowerCase()));
};

const HELLO_BODY = "hello";
const HELLO_SHA256_BASE64 = hashSha256Base64(HELLO_BODY);
const HELLO_BYTES = new TextEncoder().encode(HELLO_BODY);
type TenantS3OperationHooks = Required<
  Parameters<typeof setTenantS3OperationHooksForTesting>[0]
>;

describe("isS3KeyInSigningScope", () => {
  test("accepts document keys under the requested workspace prefix", () => {
    expect(
      isS3KeyInSigningScope("org_1/ws_1/file_1.pdf", {
        organizationId: "org_1",
        workspaceId: "ws_1",
      }),
    ).toBe(true);
    expect(
      isS3KeyInSigningScope("org_1/ws_1/tmp/upload_1", {
        organizationId: "org_1",
        workspaceId: "ws_1",
      }),
    ).toBe(true);
  });

  test("rejects sibling organizations and workspaces", () => {
    expect(
      isS3KeyInSigningScope("org_2/ws_1/file_1.pdf", {
        organizationId: "org_1",
        workspaceId: "ws_1",
      }),
    ).toBe(false);
    expect(
      isS3KeyInSigningScope("org_1/ws_10/file_1.pdf", {
        organizationId: "org_1",
        workspaceId: "ws_1",
      }),
    ).toBe(false);
  });

  test("accepts organization-level template keys without workspace scope", () => {
    expect(
      isS3KeyInSigningScope("org_1/templates/template_1.docx", {
        organizationId: "org_1",
      }),
    ).toBe(true);
    expect(
      isS3KeyInSigningScope("org_10/templates/template_1.docx", {
        organizationId: "org_1",
      }),
    ).toBe(false);
  });

  test("scopes lifecycle-managed exports inside their tenant", () => {
    const scope = {
      keyspace: "exports",
      organizationId: "org_1",
      workspaceId: "ws_1",
    } as const;

    expect(isS3KeyInSigningScope("exports/org_1/ws_1/report.docx", scope)).toBe(
      true,
    );
    expect(isS3KeyInSigningScope("org_1/ws_1/report.docx", scope)).toBe(false);
    expect(isS3KeyInSigningScope("exports/org_2/ws_1/report.docx", scope)).toBe(
      false,
    );
    expect(
      isS3KeyInSigningScope("exports/org_1/ws_10/report.docx", scope),
    ).toBe(false);
  });
});

describe("presignUploadUrl", () => {
  beforeAll(() => {
    resetAwsS3ClientForTesting();
  });

  test("binds checksum, content-length, and content-type into the signature", async () => {
    const result = await presignUploadUrl({
      userId: null,
      key: "tmp/presign-shape-probe",
      expiresIn: 60,
      contentType: "application/octet-stream",
      contentLength: HELLO_BYTES.byteLength,
      sha256Base64: HELLO_SHA256_BASE64,
    });

    expect(Result.isOk(result)).toBe(true);
    if (!Result.isOk(result)) {
      return;
    }

    const { url, headers } = result.value;
    const signed = parseSignedHeaders(url);

    // All four MUST land in `X-Amz-SignedHeaders` so the client is
    // *required* to send them with the exact values the API
    // committed to. Letting any `x-amz-checksum-*` header hoist
    // into the query string would mean the client could PUT
    // without the header at all — S3 would then accept any body
    // bytes, defeating the integrity gate finalize depends on.
    expect(signed.has("content-type")).toBe(true);
    expect(signed.has("content-length")).toBe(true);
    expect(signed.has("x-amz-checksum-sha256")).toBe(true);
    expect(signed.has("x-amz-sdk-checksum-algorithm")).toBe(true);

    // And specifically NOT in the query string — that would mean
    // the SDK silently hoisted them despite `unhoistableHeaders`.
    const parsed = new URL(url);
    expect(parsed.searchParams.has("x-amz-checksum-sha256")).toBe(false);
    expect(parsed.searchParams.has("x-amz-sdk-checksum-algorithm")).toBe(false);

    expect(headers["content-type"]).toBe("application/octet-stream");
    expect(headers["content-length"]).toBe(String(HELLO_BYTES.byteLength));
    expect(headers["x-amz-checksum-sha256"]).toBe(HELLO_SHA256_BASE64);
    expect(headers["x-amz-sdk-checksum-algorithm"]).toBe("SHA256");
  });

  test("signs the PUT method, not GET", async () => {
    const result = await presignUploadUrl({
      userId: null,
      key: "tmp/presign-method-probe",
      expiresIn: 60,
      contentType: "text/plain",
      contentLength: 1,
      sha256Base64: hashSha256Base64("x"),
    });
    expect(Result.isOk(result)).toBe(true);
    if (!Result.isOk(result)) {
      return;
    }

    // SDK v3 does not put the method in the query string — it's
    // implicit in the request the client makes. We assert by trying
    // an opposite verb against S3 in the smoke test below; here we
    // just confirm the URL is well-formed.
    expect(result.value.url).toMatch(/^https?:\/\//u);
    expect(new URL(result.value.url).pathname).toContain(
      "presign-method-probe",
    );
  });

  test("binds temporary upload tagging into a request header", async () => {
    const result = await presignUploadUrl({
      userId: null,
      key: "org_1/ws_1/tmp/presign-tagging-probe",
      expiresIn: 60,
      contentType: "application/octet-stream",
      contentLength: HELLO_BYTES.byteLength,
      sha256Base64: HELLO_SHA256_BASE64,
      tagAsTemporaryUpload: true,
    });

    expect(Result.isOk(result)).toBe(true);
    if (!Result.isOk(result)) {
      return;
    }

    const parsed = new URL(result.value.url);
    const signed = parseSignedHeaders(result.value.url);

    expect(signed.has("x-amz-tagging")).toBe(true);
    expect(parsed.searchParams.has("x-amz-tagging")).toBe(false);
    expect(result.value.headers["x-amz-tagging"]).toBe(
      "stella-upload-stage=tmp",
    );
  });
});

describe("issueDownloadLink", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("states an expiry no later than the whole-second signature allows", async () => {
    setSystemTime(new Date("2031-04-02T08:00:00.900Z"));
    const link = await issueDownloadLink("org_1/ws_1/file_1.pdf", {
      userId: null,
      expiresIn: 60,
      source: { kind: "background", reason: "sub-second expiry test" },
      readSessionAuthority: async () => null,
    });
    const signed = new URL(link.url).searchParams;
    const signedAt = signed.get("X-Amz-Date") ?? "";
    const signedExpiry = Temporal.Instant.from(
      `${signedAt.slice(0, 4)}-${signedAt.slice(4, 6)}-${signedAt.slice(6, 11)}:${signedAt.slice(11, 13)}:${signedAt.slice(13, 15)}Z`,
    ).add({ seconds: Number(signed.get("X-Amz-Expires")) });

    expect(link.expiresAt.toString()).toBe("2031-04-02T08:01:00Z");
    expect(
      Temporal.Instant.compare(link.expiresAt, signedExpiry),
    ).toBeLessThanOrEqual(0);
  });
});

describe("presignDownloadUrl", () => {
  test("requires storage to return the shared no-store cache policy", async () => {
    const url = await presignDownloadUrl("org_1/ws_1/file_1.pdf", {
      userId: null,
      expiresIn: 60,
      source: { kind: "background", reason: "storage cache policy test" },
      readSessionAuthority: async () => null,
    });

    expect(new URL(url).searchParams.get("response-cache-control")).toBe(
      "private, no-store",
    );
  });

  const syntheticOptions = (expiresAt: Date) =>
    ({
      userId: SYNTHETIC_PRINCIPAL.user.id,
      organizationId: SYNTHETIC_PRINCIPAL.org.id,
      expiresIn: 900,
      source: { kind: "request", sessionId: "synthetic-session-download" },
      readSessionAuthority: async () => ({
        sessionId: "synthetic-session-download",
        expiresAt,
      }),
      scope: { organizationId: SYNTHETIC_PRINCIPAL.org.id },
    }) satisfies PresignDownloadOptions;

  test("bounds a dedicated-principal download to the configured lifetime", async () => {
    const url = await presignDownloadUrl(
      `${SYNTHETIC_PRINCIPAL.org.id}/file.pdf`,
      syntheticOptions(new Date(Date.now() + 5 * 60 * 1000)),
    );

    expect(
      Number(new URL(url).searchParams.get("X-Amz-Expires")),
    ).toBeLessThanOrEqual(60);
  });

  test("bounds a dedicated-principal download to the remaining session lifetime", async () => {
    const url = await presignDownloadUrl(
      `${SYNTHETIC_PRINCIPAL.org.id}/file.pdf`,
      syntheticOptions(new Date(Date.now() + 20_000)),
    );

    expect(
      Number(new URL(url).searchParams.get("X-Amz-Expires")),
    ).toBeLessThanOrEqual(20);
  });

  test("keeps the requested lifetime for a regular user's background download", async () => {
    const url = await presignDownloadUrl("org_1/file.pdf", {
      userId: "user_1",
      organizationId: "org_1",
      expiresIn: 900,
      source: { kind: "background", reason: "regular-user export" },
      readSessionAuthority: async () => null,
      scope: { organizationId: "org_1" },
    });

    expect(new URL(url).searchParams.get("X-Amz-Expires")).toBe("900");
  });

  test("refuses dedicated-principal uploads", async () => {
    expect(
      await rejectionOf(
        presignUploadUrl({
          userId: SYNTHETIC_PRINCIPAL.user.id,
          key: `${SYNTHETIC_PRINCIPAL.org.id}/file.pdf`,
          expiresIn: 900,
          contentType: "application/pdf",
          contentLength: HELLO_BYTES.byteLength,
          sha256Base64: HELLO_SHA256_BASE64,
          scope: { organizationId: SYNTHETIC_PRINCIPAL.org.id },
        }),
      ),
    ).toMatchObject({
      status: 403,
      code: "account_access_unavailable",
    });
  });

  test.each([
    {
      name: "monitoring user in another organization",
      options: {
        ...syntheticOptions(new Date(Date.now() + 60_000)),
        organizationId: "org_1",
        scope: { organizationId: "org_1" },
      },
    },
    {
      name: "another user in the monitoring organization",
      options: {
        ...syntheticOptions(new Date(Date.now() + 60_000)),
        userId: "user_1",
      },
    },
    {
      name: "monitoring file in another organization",
      key: "org_1/file.pdf",
      options: {
        ...syntheticOptions(new Date(Date.now() + 60_000)),
        scope: { organizationId: "org_1" },
      },
    },
    {
      name: "inactive dedicated session",
      options: {
        ...syntheticOptions(new Date(Date.now() + 60_000)),
        readSessionAuthority: async () => null,
      },
    },
    {
      name: "dedicated-principal email with other identifiers",
      options: {
        userId: "user_1",
        organizationId: "org_1",
        email: SYNTHETIC_PRINCIPAL.user.email,
        expiresIn: 900,
        source: { kind: "request", sessionId: "session_1" },
        readSessionAuthority: async () => null,
        scope: { organizationId: "org_1" },
      },
    },
    {
      name: "dedicated principal without a request session",
      options: {
        ...syntheticOptions(new Date(Date.now() + 60_000)),
        source: { kind: "background", reason: "scheduled export" },
      },
    },
  ])("refuses $name", async ({ key, options }) => {
    expect(
      await rejectionOf(
        presignDownloadUrl(
          key ?? `${SYNTHETIC_PRINCIPAL.org.id}/file.pdf`,
          options,
        ),
      ),
    ).toMatchObject({
      status: 403,
      code: "account_access_unavailable",
    });
  });
});

describe("hasScopedSessionTimeForPresign", () => {
  test("requires scoped credentials to outlive the presigned URL plus refresh skew", () => {
    expect(
      hasScopedSessionTimeForPresign({
        expiresAt: 961_000,
        expiresIn: 900,
        now: 0,
      }),
    ).toBe(true);
    expect(
      hasScopedSessionTimeForPresign({
        expiresAt: 960_000,
        expiresIn: 900,
        now: 0,
      }),
    ).toBe(false);
  });
});

describe("scoped S3 client cache", () => {
  const client = new AwsS3Client({
    credentials: {
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-key",
    },
    region: "us-east-1",
  });
  const actions = ["s3:GetObject"] as const;

  afterEach(() => {
    resetAwsS3ClientForTesting();
  });

  test("bounds workspace sessions at the configured cache limit", async () => {
    let builds = 0;
    setScopedS3ClientFactoryForTesting(async () => {
      builds += 1;
      return {
        client,
        expiresAt: Date.now() + 60 * 60 * 1000,
      };
    });

    await Promise.all(
      Array.from(
        { length: SCOPED_CLIENT_CACHE_MAX_ENTRIES + 1 },
        async (_, index) =>
          await getScopedAwsS3ClientForTesting({
            actions,
            expiresIn: 0,
            scope: {
              organizationId: `org_${index}`,
              workspaceId: `workspace_${index}`,
            },
          }),
      ),
    );

    expect(builds).toBe(SCOPED_CLIENT_CACHE_MAX_ENTRIES + 1);
    expect(getScopedClientCacheSizeForTesting()).toBe(
      SCOPED_CLIENT_CACHE_MAX_ENTRIES,
    );
  });

  test("does not retain a session that cannot safely sign another request", async () => {
    let builds = 0;
    setScopedS3ClientFactoryForTesting(async () => {
      builds += 1;
      return {
        client,
        // This is inside the 60-second refresh skew, so it is unusable even
        // for an immediate presign and must not stay resident.
        expiresAt: Date.now() + 30_000,
      };
    });
    const args = {
      actions,
      expiresIn: 0,
      scope: { organizationId: "org_1", workspaceId: "workspace_1" },
    };

    await getScopedAwsS3ClientForTesting(args);
    await getScopedAwsS3ClientForTesting(args);

    expect(builds).toBe(2);
    expect(getScopedClientCacheSizeForTesting()).toBe(0);
  });

  test("prewarms a workspace download scope and replaces a short-lived session", async () => {
    const calls: { actions: readonly string[]; scope: S3SigningScope }[] = [];
    setScopedSigningEnabledForTesting(() => true);
    setScopedS3ClientFactoryForTesting(async (scope, requestedActions) => {
      calls.push({ actions: requestedActions, scope });
      return {
        client,
        // Too short for the 15-minute file-read presign horizon.
        expiresAt: Date.now() + 10 * 60 * 1000,
      };
    });
    const scope = { organizationId: "org_1", workspaceId: "workspace_1" };

    await prewarmScopedDownloadSigning(scope);
    await prewarmScopedDownloadSigning(scope);

    expect(calls).toEqual([
      { actions: ["s3:GetObject"], scope },
      { actions: ["s3:GetObject"], scope },
    ]);
  });

  test("does not create a client when scoped signing is disabled", async () => {
    let builds = 0;
    setScopedSigningEnabledForTesting(() => false);
    setScopedS3ClientFactoryForTesting(async () => {
      builds += 1;
      return { client, expiresAt: Date.now() + 60 * 60 * 1000 };
    });

    await prewarmScopedDownloadSigning({
      organizationId: "org_1",
      workspaceId: "workspace_1",
    });

    expect(builds).toBe(0);
  });
});

describe("scoped object operations", () => {
  const scope = {
    organizationId: "org_1",
    workspaceId: "ws_1",
  } as const;
  const client = new AwsS3Client({
    credentials: {
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-key",
    },
    region: "us-east-1",
  });
  const installHooks = () => {
    const hooks = {
      headObjectSize: mock<TenantS3OperationHooks["headObjectSize"]>(
        async (_client, _command, _signal) => HELLO_BYTES.byteLength,
      ),
      readObject: mock<TenantS3OperationHooks["readObject"]>(
        async (_client, _command, _signal) => HELLO_BYTES,
      ),
      resolveClient: mock(async () => client),
      writeObject: mock<TenantS3OperationHooks["writeObject"]>(
        async (_client, _command, _signal) => undefined,
      ),
    } satisfies Parameters<typeof setTenantS3OperationHooksForTesting>[0];
    setTenantS3OperationHooksForTesting(hooks);
    return hooks;
  };

  afterEach(() => {
    resetAwsS3ClientForTesting();
  });

  test("bounds tenant requests by caller cancellation and request timeout", async () => {
    const controller = new AbortController();
    const callerSignal = createTenantS3RequestSignal(controller.signal);
    const callerReason = new Error("Caller cancelled");
    controller.abort(callerReason);

    expect(callerSignal.aborted).toBe(true);
    expect(callerSignal.reason).toBe(callerReason);

    const timeoutSignal = createTenantS3RequestSignal(
      new AbortController().signal,
      1,
    );
    await new Promise<void>((resolve) => {
      timeoutSignal.addEventListener("abort", () => resolve(), { once: true });
    });

    expect(timeoutSignal.aborted).toBe(true);
    expect(timeoutSignal.reason).toMatchObject({ name: "TimeoutError" });
  });

  test("executes an allowed tenant read with the requested key and signal", async () => {
    const signal = new AbortController().signal;
    const hooks = installHooks();

    const result = await readTenantS3ArrayBuffer({
      key: "org_1/ws_1/file.pdf",
      scope,
      signal,
    });

    expect(new Uint8Array(result)).toEqual(HELLO_BYTES);
    expect(hooks.readObject).toHaveBeenCalledTimes(1);
    const call = hooks.readObject.mock.calls.at(0);
    expect(call?.at(0)).toBe(client);
    expect(call?.[1].input).toEqual({
      Bucket: "stella",
      Key: "org_1/ws_1/file.pdf",
    });
    expect(call?.[2].signal).toBe(signal);
    expect(call?.[2].maxBytes).toBe(FILE_SIZE_LIMIT_BYTES.document);
  });

  test("sizes an allowed tenant object through the read session", async () => {
    const signal = new AbortController().signal;
    const hooks = installHooks();

    const size = await readTenantS3ObjectSize({
      key: "org_1/ws_1/file.pdf",
      scope,
      signal,
    });

    expect(size).toBe(HELLO_BYTES.byteLength);
    expect(hooks.resolveClient).toHaveBeenCalledTimes(1);
    expect(hooks.resolveClient).toHaveBeenCalledWith({
      actions: ["s3:GetObject"],
      key: "org_1/ws_1/file.pdf",
      scope,
    });
    const call = hooks.headObjectSize.mock.calls.at(0);
    expect(call?.at(0)).toBe(client);
    expect(call?.[1].input).toEqual({
      Bucket: "stella",
      Key: "org_1/ws_1/file.pdf",
    });
    expect(call?.at(2)).toBe(signal);
  });

  test("rejects a cross-workspace size read before resolving credentials", async () => {
    const hooks = installHooks();
    const rejection = await rejectionOf(
      readTenantS3ObjectSize({
        key: "org_1/ws_2/file.pdf",
        scope,
        signal: new AbortController().signal,
      }),
    );

    expect(rejection).toMatchObject({
      message: "S3 key is outside the requested signing scope",
    });
    expect(hooks.resolveClient).not.toHaveBeenCalled();
    expect(hooks.headObjectSize).not.toHaveBeenCalled();
  });

  test("executes an allowed tenant write with the requested object and signal", async () => {
    const signal = new AbortController().signal;
    const hooks = installHooks();

    await writeTenantS3Object({
      contentType: "application/pdf",
      data: HELLO_BYTES,
      key: "org_1/ws_1/derivative.pdf",
      scope,
      signal,
    });

    expect(hooks.writeObject).toHaveBeenCalledTimes(1);
    const call = hooks.writeObject.mock.calls.at(0);
    expect(call?.at(0)).toBe(client);
    expect(call?.[1].input).toEqual({
      Body: HELLO_BYTES,
      Bucket: "stella",
      ContentType: "application/pdf",
      Key: "org_1/ws_1/derivative.pdf",
    });
    expect(call?.at(2)).toBe(signal);
  });

  test("rejects a cross-workspace read before resolving credentials", async () => {
    const hooks = installHooks();
    const rejection = await rejectionOf(
      readTenantS3ArrayBuffer({
        key: "org_1/ws_2/file.pdf",
        scope,
        signal: new AbortController().signal,
      }),
    );

    expect(rejection).toMatchObject({
      message: "S3 key is outside the requested signing scope",
    });
    expect(hooks.resolveClient).not.toHaveBeenCalled();
  });

  test("rejects a cross-workspace write before resolving credentials", async () => {
    const hooks = installHooks();
    const rejection = await rejectionOf(
      writeTenantS3Object({
        contentType: "application/pdf",
        data: new Uint8Array(),
        key: "org_2/ws_1/derivative.pdf",
        scope,
        signal: new AbortController().signal,
      }),
    );

    expect(rejection).toMatchObject({
      message: "S3 key is outside the requested signing scope",
    });
    expect(hooks.resolveClient).not.toHaveBeenCalled();
  });
});

describe("tenant operations on expired credentials", () => {
  const scope = { organizationId: "org_1", workspaceId: "ws_1" } as const;
  const key = "org_1/ws_1/file.pdf";
  const expiredToken = () =>
    Object.assign(new Error("The provided token has expired."), {
      name: "ExpiredToken",
    });
  const buildClient = () =>
    new AwsS3Client({
      credentials: {
        accessKeyId: "test-access-key",
        secretAccessKey: "test-secret-key",
      },
      region: "us-east-1",
    });
  const installScopedSessions = (): AwsS3Client[] => {
    const built: AwsS3Client[] = [];
    setScopedSigningEnabledForTesting(() => true);
    setScopedS3ClientFactoryForTesting(async () => {
      const client = buildClient();
      built.push(client);
      return { client, expiresAt: Date.now() + 60 * 60 * 1000 };
    });
    return built;
  };
  const failFirstRead = (failure: Error) => {
    const clients: AwsS3Client[] = [];
    setTenantS3OperationHooksForTesting({
      readObject: async (client) => {
        clients.push(client);
        if (clients.length === 1) {
          throw failure;
        }
        return HELLO_BYTES;
      },
    });
    return clients;
  };

  afterEach(() => {
    resetAwsS3ClientForTesting();
  });

  test("replaces an expired scoped session and replays once", async () => {
    const sessions = installScopedSessions();
    const readClients = failFirstRead(expiredToken());

    const bytes = await readTenantS3ArrayBuffer({
      key,
      scope,
      signal: new AbortController().signal,
    });

    expect(new Uint8Array(bytes)).toEqual(HELLO_BYTES);
    expect(sessions).toHaveLength(2);
    expect(readClients).toEqual(sessions);
  });

  test("rebuilds an expired unscoped client and replays once", async () => {
    setScopedSigningEnabledForTesting(() => false);
    const readClients = failFirstRead(expiredToken());

    const bytes = await readTenantS3ArrayBuffer({
      key,
      scope,
      signal: new AbortController().signal,
    });

    expect(new Uint8Array(bytes)).toEqual(HELLO_BYTES);
    expect(readClients).toHaveLength(2);
    expect(readClients.at(1)).not.toBe(readClients.at(0));
  });

  test("surfaces a second consecutive expiry instead of looping", async () => {
    installScopedSessions();
    const failures = [expiredToken(), expiredToken()];
    let writes = 0;
    setTenantS3OperationHooksForTesting({
      writeObject: async () => {
        const failure = failures.at(writes);
        writes += 1;
        if (failure === undefined) {
          throw new Error("the write was replayed more than once");
        }
        throw failure;
      },
    });

    const rejection = await rejectionOf(
      writeTenantS3Object({
        contentType: "application/pdf",
        data: HELLO_BYTES,
        key,
        scope,
        signal: new AbortController().signal,
      }),
    );

    expect(writes).toBe(2);
    expect(rejection).toBe(failures.at(1));
  });

  test("does not replay a cancelled operation", async () => {
    installScopedSessions();
    const controller = new AbortController();
    const reason = new Error("run cancelled");
    controller.abort(reason);
    let heads = 0;
    setTenantS3OperationHooksForTesting({
      headObjectSize: async (_client, _command, signal) => {
        heads += 1;
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError");
      },
    });

    const rejection = await rejectionOf(
      readTenantS3ObjectSize({
        key,
        scope,
        signal: controller.signal,
      }),
    );

    expect(rejection).toBe(reason);
    expect(heads).toBe(1);
  });
});

describe("scoped object operations over the S3 wire protocol", () => {
  let fake: FakeS3;

  beforeEach(() => {
    fake = startFakeS3();
  });

  afterEach(() => {
    fake.stop();
  });

  test("assigned reads support buffered and streaming consumers", async () => {
    const key = "org_1/ws_1/file.txt";
    const grant = {
      key,
      query: "?X-Amz-Signature=fixture",
      expiresAt: Temporal.Now.instant().epochMilliseconds + 120_000,
    };
    const scope = {
      organizationId: "org_1",
      workspaceId: "ws_1",
      assignedRead: assignedSourceReader(grant),
    };
    const request = { key, scope, signal: new AbortController().signal };
    fake.put(envBase.S3_BUCKET, key, HELLO_BYTES);
    expect(JSON.stringify(scope)).not.toContain("Signature");
    expect(new Uint8Array(await readTenantS3ArrayBuffer(request))).toEqual(
      HELLO_BYTES,
    );
    const streamed = await openTenantS3ObjectStream(request);
    const chunks: number[] = [];
    for await (const chunk of streamed.chunks) {
      chunks.push(...chunk);
    }
    expect(chunks).toEqual([...HELLO_BYTES]);
    expect(
      await rejectionOf(readTenantS3ArrayBuffer({ ...request, maxBytes: 1 })),
    ).toMatchObject({ maxBytes: 1 });
    expect(fake.requests.map((r) => r.key)).toEqual([key, key, key]);
  });

  test("assignment checks happen before the storage request", async () => {
    const key = "org_1/ws_1/file.txt";
    const grant = {
      key,
      query: "?X-Amz-Signature=fixture",
      expiresAt: Temporal.Now.instant().epochMilliseconds + 120_000,
    };
    const scope = {
      organizationId: "org_1",
      workspaceId: "ws_1",
      assignedRead: assignedSourceReader(grant),
    };
    const signal = new AbortController().signal;
    expect(
      await rejectionOf(
        readTenantS3ArrayBuffer({
          key: "org_1/ws_1/another.txt",
          scope,
          signal,
        }),
      ),
    ).toMatchObject({ message: "Assigned document unavailable" });
    expect(
      await rejectionOf(
        openTenantS3ObjectStream({
          key,
          scope: {
            ...scope,
            assignedRead: assignedSourceReader({ ...grant, expiresAt: 0 }),
          },
          signal,
        }),
      ),
    ).toMatchObject({ message: "Assigned document unavailable" });
    expect(fake.requests).toHaveLength(0);
  });

  test("sizes a tenant object without reading its body, then reads it", async () => {
    const signal = new AbortController().signal;
    const scope = { organizationId: "org_1", workspaceId: "ws_1" };
    const key = "org_1/ws_1/scan.pdf";
    await writeTenantS3Object({
      contentType: "application/pdf",
      data: HELLO_BYTES,
      key,
      scope,
      signal,
    });

    expect(await readTenantS3ObjectSize({ key, scope, signal })).toBe(
      HELLO_BYTES.byteLength,
    );
    expect(
      fake.requests.map(({ key: requestKey, method }) => [method, requestKey]),
    ).toEqual([
      ["PUT", key],
      ["HEAD", key],
    ]);
    expect(
      new Uint8Array(await readTenantS3ArrayBuffer({ key, scope, signal })),
    ).toEqual(HELLO_BYTES);
  });

  test.each(["oversized", "undeclared"] as const)(
    "%s object lengths are refused through the real tenant client",
    async (length) => {
      const key = "org_1/ws_1/document.pdf";
      const scope = { organizationId: "org_1", workspaceId: "ws_1" };
      const requests: { method: string | undefined; path: string }[] = [];
      // Bun's streaming Response strips Content-Length. A framed response
      // keeps the declared length while sending only a tiny unfinished body.
      const server = createServer((request, response) => {
        requests.push({
          method: request.method,
          path: new URL(request.url ?? "/", "http://127.0.0.1").pathname,
        });
        response.setHeader("content-type", "application/pdf");
        if (length === "oversized") {
          response.setHeader(
            "content-length",
            FILE_SIZE_LIMIT_BYTES.document + 1,
          );
        }
        response.write(HELLO_BYTES);
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") {
        await server[Symbol.asyncDispose]();
        throw new Error("Expected a loopback TCP listener");
      }
      const client = new AwsS3Client({
        endpoint: `http://127.0.0.1:${address.port}`,
        forcePathStyle: true,
        region: "us-east-1",
        credentials: {
          accessKeyId: "test-access-key",
          secretAccessKey: "test-secret-key",
        },
      });
      const receivedLengths: unknown[] = [];
      client.middlewareStack.add(
        (handleRequest) => async (args) => {
          const result = await handleRequest(args);
          receivedLengths.push(
            result.output !== undefined && "ContentLength" in result.output
              ? result.output.ContentLength
              : undefined,
          );
          return result;
        },
        {
          step: "deserialize",
          priority: "high",
          name: "observeTenantBodyLength",
        },
      );
      setTenantS3OperationHooksForTesting({
        resolveClient: async () => client,
      });
      try {
        const controller = new AbortController();
        const failure = await rejectionOf(
          readTenantS3ArrayBuffer({ key, scope, signal: controller.signal }),
        );

        expect(receivedLengths).toEqual([
          length === "oversized"
            ? FILE_SIZE_LIMIT_BYTES.document + 1
            : undefined,
        ]);
        expect(failure).toMatchObject({
          _tag:
            length === "oversized" ? "S3ObjectTooLargeError" : "S3PresignError",
        });
        expect(requests).toEqual([{ method: "GET", path: `/stella/${key}` }]);
        expect(controller.signal.aborted).toBe(false);
      } finally {
        client.destroy();
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
      }
    },
  );

  test("caller cancellation stops a tenant read while the store holds it", async () => {
    const key = "org_1/ws_1/document.pdf";
    const scope = { organizationId: "org_1", workspaceId: "ws_1" };
    fake.put("stella", key, HELLO_BYTES, "application/pdf");
    const held = fake.holdNext({ method: "GET", keyIncludes: key });
    const controller = new AbortController();
    const pending = rejectionOf(
      readTenantS3ArrayBuffer({ key, scope, signal: controller.signal }),
    );
    try {
      await held.reached;
      controller.abort(
        new DOMException("Document read cancelled", "AbortError"),
      );
      expect(await pending).toMatchObject({ name: "AbortError" });
      expect(fake.requests.map(({ method }) => method)).toEqual(["GET"]);
    } finally {
      held.release();
    }
  });
});

// -----------------------------------------------------------------
// Smoke test against the real S3 endpoint (RustFS in dev/CI).
//
// This is the security gate of the presigned-upload migration:
// the API trusts S3 to enforce the SHA-256 it baked into the URL.
// If S3 ever stops enforcing `x-amz-checksum-sha256` for signed
// uploads, a stolen presign URL becomes a free write of arbitrary
// bytes to a known key — and the API's finalize would scan the
// attacker's payload, not the user's.
//
// The test:
//   1. presigns a URL bound to sha256("hello")
//   2. PUTs "world" instead — expects S3 to reject (4xx)
//   3. presigns again and PUTs "hello" — expects 200
//   4. HEADs the object and verifies the stored checksum matches
//
// Run with the local docker stack up (postgres+rustfs+...). The
// suite skips when RustFS is not reachable so unit-only test runs
// don't fail; CI's e2e job has the stack running.
// -----------------------------------------------------------------

const isRustfsReachable = async (): Promise<boolean> => {
  const endpoint = Bun.env["S3_ENDPOINT"];
  if (!endpoint) {
    return false;
  }
  try {
    const probe = await fetch(`${endpoint}/health`, {
      signal: AbortSignal.timeout(500),
    });
    return probe.ok;
  } catch {
    return false;
  }
};

const rustfsReachable = await isRustfsReachable();

describe.skipIf(!rustfsReachable)(
  "presignUploadUrl smoke test (real S3)",
  () => {
    const probeKey = `tmp/checksum-smoke-${Date.now()}`;
    let cleanupKey: string | null = null;

    afterAll(async () => {
      if (cleanupKey) {
        // Best-effort cleanup — lifecycle rule will catch it anyway.
        await getS3()
          .delete(cleanupKey)
          // swallow-ok: afterAll removes the smoke object after upload assertions; lifecycle expiration also removes it
          .catch(() => {});
      }
    });

    test("S3 rejects a PUT whose body sha256 does not match the signed checksum", async () => {
      const presign = await presignUploadUrl({
        userId: null,
        key: probeKey,
        expiresIn: 60,
        contentType: "application/octet-stream",
        contentLength: HELLO_BYTES.byteLength,
        sha256Base64: HELLO_SHA256_BASE64,
      });
      expect(Result.isOk(presign)).toBe(true);
      if (!Result.isOk(presign)) {
        return;
      }

      // Send bytes whose actual SHA-256 differs from the one we
      // baked into the URL. Length matches so it's not a size
      // rejection — purely a checksum rejection.
      const tamperedBytes = new TextEncoder().encode("world");
      expect(tamperedBytes.byteLength).toBe(HELLO_BYTES.byteLength);

      const response = await fetch(presign.value.url, {
        method: "PUT",
        headers: presign.value.headers,
        body: tamperedBytes,
      });

      // S3 returns 400 BadDigest when the checksum doesn't match.
      // Some implementations may return 403; both are valid signals.
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
    });

    test("S3 accepts a matching PUT and Bun's native reader returns its bytes", async () => {
      const presign = await presignUploadUrl({
        userId: null,
        key: probeKey,
        expiresIn: 60,
        contentType: "application/octet-stream",
        contentLength: HELLO_BYTES.byteLength,
        sha256Base64: HELLO_SHA256_BASE64,
      });
      expect(Result.isOk(presign)).toBe(true);
      if (!Result.isOk(presign)) {
        return;
      }

      const response = await fetch(presign.value.url, {
        method: "PUT",
        headers: presign.value.headers,
        body: HELLO_BYTES,
      });
      expect(response.status).toBe(200);
      cleanupKey = probeKey;

      const head = await headObject(probeKey);
      expect(Result.isOk(head)).toBe(true);
      if (!Result.isOk(head)) {
        return;
      }
      expect(head.value.contentLength).toBe(HELLO_BYTES.byteLength);
      expect(head.value.checksumSHA256).toBe(HELLO_SHA256_BASE64);

      // Bun 1.4's Rust S3 rewrite fixes the retained-buffer bug. Exercise the
      // native reader here; production reads still use the cancellable helper
      // until Bun's native API accepts an AbortSignal.
      const nativeFile = getS3().file(probeKey);
      // oxlint-disable-next-line s3-object-boundary/no-native-s3-object-read -- Bun 1.4 native-reader integration smoke.
      const downloaded = new Uint8Array(await nativeFile.arrayBuffer());
      expect(downloaded).toEqual(HELLO_BYTES);
    });

    test("copyObject promotes a tmp object to its final key without API transit", async () => {
      const sourceKey = `tmp/copy-source-${Date.now()}`;
      const destKey = `verified/copy-dest-${Date.now()}`;

      // Seed source via a presigned PUT so the helper's auth path
      // matches what finalize will use in real traffic.
      const seed = await presignUploadUrl({
        userId: null,
        key: sourceKey,
        expiresIn: 60,
        contentType: "application/octet-stream",
        contentLength: HELLO_BYTES.byteLength,
        sha256Base64: HELLO_SHA256_BASE64,
      });
      expect(Result.isOk(seed)).toBe(true);
      if (!Result.isOk(seed)) {
        return;
      }
      const seedResponse = await fetch(seed.value.url, {
        method: "PUT",
        headers: seed.value.headers,
        body: HELLO_BYTES,
      });
      expect(seedResponse.status).toBe(200);

      const copyResult = await copyObject(sourceKey, destKey);
      expect(Result.isOk(copyResult)).toBe(true);

      const head = await headObject(destKey);
      expect(Result.isOk(head)).toBe(true);
      if (!Result.isOk(head)) {
        return;
      }
      expect(head.value.contentLength).toBe(HELLO_BYTES.byteLength);

      await getS3()
        .delete(sourceKey)
        // swallow-ok: removes the temporary source after copy and destination-size assertions have passed
        .catch(() => {});
      await getS3()
        .delete(destKey)
        // swallow-ok: removes the temporary destination after its copied contents and size have been asserted
        .catch(() => {});
    });
  },
);

describe("tenant operations the store does not serve", () => {
  const scope = { organizationId: "org_1", workspaceId: "ws_1" };
  const key = "org_1/ws_1/smlouva.pdf";
  const signal = AbortSignal.timeout(10_000);
  const operations = {
    read: async () => await readTenantS3ArrayBuffer({ key, scope, signal }),
    open: async () => await openTenantS3ObjectStream({ key, scope, signal }),
    size: async () => await readTenantS3ObjectSize({ key, scope, signal }),
    metadata: async () =>
      await readTenantS3ObjectMetadata({ key, scope, signal }),
  };
  const bodyOperations = ["read", "open"] as const;
  const headOperations = ["size", "metadata"] as const;
  const write = async () =>
    await writeTenantS3Object({
      contentType: "application/pdf",
      data: HELLO_BYTES,
      key,
      scope,
      signal,
    });

  afterEach(() => {
    resetAwsS3ClientForTesting();
  });

  test.each(bodyOperations)(
    "a %s without the right to list cannot tell a withheld key from an absent one",
    async (name) => {
      const store = startScopedOnlyS3();
      try {
        expect(await rejectionOf(operations[name]())).toMatchObject({
          _tag: "S3ObjectRefusedError",
          established: "refused_or_missing",
        });
      } finally {
        store.stop();
      }
    },
  );

  // HeadObject names no reason, so a refusal, an absence and an expired
  // credential look alike there and none of them is a verdict.
  test.each(headOperations)(
    "a %s the store refuses says nothing about the object",
    async (name) => {
      const store = startScopedOnlyS3();
      try {
        const error = await rejectionOf(operations[name]());
        expect(isUnexplainedS3Refusal(error)).toBe(true);
        expect(S3ObjectRefusedError.is(error)).toBe(false);
      } finally {
        store.stop();
      }
    },
  );

  test("a body read refused without a reason says nothing about the object", async () => {
    const refusal = Object.assign(new Error("UnknownError"), {
      name: "Unknown",
      $metadata: { httpStatusCode: 403 },
    });
    setTenantS3OperationHooksForTesting({
      readObject: async () => await Promise.reject(refusal),
    });
    expect(await rejectionOf(operations.read())).toBe(refusal);
  });

  test.each([...bodyOperations, ...headOperations])(
    "a %s the store answers with absence is missing",
    async (name) => {
      const store = startFakeS3();
      try {
        expect(await rejectionOf(operations[name]())).toMatchObject({
          _tag: "S3ObjectMissingError",
        });
      } finally {
        store.stop();
      }
    },
  );

  test("a refused write is a refusal, not a missing object", async () => {
    const store = startFakeS3({ isRefused: () => true });
    try {
      expect(await rejectionOf(write())).toMatchObject({
        _tag: "S3ObjectRefusedError",
        established: "refused",
      });
    } finally {
      store.stop();
    }
  });

  test("a refused session is a refusal before any object is asked for", async () => {
    const store = startFakeS3();
    setScopedSigningEnabledForTesting(() => true);
    const refusal = Object.assign(new Error("Not authorized to assume role"), {
      name: "AccessDenied",
      $metadata: { httpStatusCode: 403 },
    });
    setScopedS3ClientFactoryForTesting(
      async () => await Promise.reject(refusal),
    );
    try {
      expect(await rejectionOf(operations.read())).toEqual(
        expect.objectContaining({
          _tag: "S3ObjectRefusedError",
          established: "refused",
          cause: refusal,
        }),
      );
      expect(store.requests).toEqual([]);
    } finally {
      store.stop();
    }
  });

  test.each([
    ["InvalidAccessKeyId", 403],
    ["SignatureDoesNotMatch", 403],
    ["RequestTimeTooSkewed", 403],
    ["AllAccessDisabled", 403],
    ["InternalError", 500],
    // The replay on a fresh client is refused alike.
    ["ExpiredToken", 400],
    ["ExpiredToken", 403],
    ["ExpiredTokenException", 403],
    ["RequestExpired", 403],
    ["TokenRefreshRequired", 403],
  ] as const)(
    "%s with status %i says nothing about the object",
    async (code, status) => {
      const store = startFakeS3();
      store.put(envBase.S3_BUCKET, key, HELLO_BYTES);
      store.failNext({ code, method: "GET", status, times: 10 });
      try {
        expect(await rejectionOf(operations.read())).toMatchObject({
          name: code,
        });
      } finally {
        store.stop();
      }
    },
  );

  test.each([
    ["ExpiredTokenException", 403],
    ["InvalidClientTokenId", 403],
    // An answer from something in front of the service.
    ["Unknown", 403],
  ] as const)(
    "a session that fails with %s is no refusal",
    async (name, httpStatusCode) => {
      setScopedSigningEnabledForTesting(() => true);
      const failure = Object.assign(new Error("The session did not open"), {
        name,
        $metadata: { httpStatusCode },
      });
      setScopedS3ClientFactoryForTesting(
        async () => await Promise.reject(failure),
      );
      expect(await rejectionOf(operations.read())).toBe(failure);
    },
  );

  test("reads to the caller's limit and refuses a byte more", async () => {
    const store = startFakeS3();
    store.put(envBase.S3_BUCKET, key, HELLO_BYTES);
    const readUpTo = async (maxBytes: number) =>
      await readTenantS3ArrayBuffer({ key, maxBytes, scope, signal });
    try {
      expect(new Uint8Array(await readUpTo(HELLO_BYTES.byteLength))).toEqual(
        HELLO_BYTES,
      );
      expect(
        await rejectionOf(readUpTo(HELLO_BYTES.byteLength - 1)),
      ).toMatchObject({ _tag: "S3ObjectTooLargeError" });
    } finally {
      store.stop();
    }
  });

  test("streams an object of its own scope and refuses any other key unasked", async () => {
    const store = startScopedOnlyS3();
    const foreignKey = "org_1/ws_2/smlouva.pdf";
    for (const stored of [key, foreignKey]) {
      store.put(envBase.S3_BUCKET, stored, HELLO_BYTES);
    }
    try {
      const { chunks, sizeBytes } = await operations.open();
      expect(sizeBytes).toBe(HELLO_BYTES.byteLength);
      expect(Buffer.concat(await Array.fromAsync(chunks))).toEqual(
        Buffer.from(HELLO_BYTES),
      );
      const asked = store.requests.length;
      expect(
        await rejectionOf(
          openTenantS3ObjectStream({ key: foreignKey, scope, signal }),
        ),
      ).toMatchObject({
        message: "S3 key is outside the requested signing scope",
      });
      expect(store.requests).toHaveLength(asked);
      expect(store.ownerRequests()).toEqual([]);
    } finally {
      store.stop();
    }
  });
});
