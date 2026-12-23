import { S3Client as AwsS3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { ScopedDb } from "@/api/db/safe-db";
import { envBase } from "@/api/env-base";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  resetAwsS3ClientForTesting,
  setScopedS3ClientFactoryForTesting,
  setScopedSigningEnabledForTesting,
} from "@/api/lib/s3-presign";
import type { S3SigningScope } from "@/api/lib/s3-presign";
import { redeemFileDeliveryLink } from "@/api/tests/file-delivery-links";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import { getTemplateVersionHandler } from "../versions";

// The real presigner runs; only the STS-backed tenant session is replaced by
// a client with static test credentials. Signing is local, so the URL the
// handler returns is the genuine grant: its expiry, key, and disposition can
// be read back and checked against the audit row instead of trusted.
const signingClient = new AwsS3Client({
  credentials: {
    accessKeyId: "test-access-key",
    secretAccessKey: "test-secret-key",
  },
  region: "us-east-1",
});
const scopeRequests: {
  actions: readonly string[];
  scope: S3SigningScope;
}[] = [];
let store: ReturnType<typeof startFakeS3>;

beforeEach(() => {
  store = startFakeS3();
  scopeRequests.length = 0;
  setScopedSigningEnabledForTesting(() => true);
  setScopedS3ClientFactoryForTesting(async (scope, actions) => {
    scopeRequests.push({ actions, scope });
    return { client: signingClient, expiresAt: Date.now() + 60 * 60 * 1000 };
  });
});

afterEach(() => {
  store.stop();
  resetAwsS3ClientForTesting();
});

const organizationId = toSafeId<"organization">("org_1");
const userId = toSafeId<"user">("user_1");
const templateId = toSafeId<"template">("tpl_1");
const versionId = toSafeId<"templateVersion">("ver_2");
const s3Key = "org_1/templates/tpl_1/v2.docx";

type LookupScenario = "found" | "template-not-found" | "version-not-found";

const makeScopedDb = (scenario: LookupScenario = "found") => {
  let transactionCount = 0;
  const tx = {
    query: {
      templates: {
        findFirst: async () =>
          scenario === "template-not-found"
            ? undefined
            : {
                id: templateId,
                fileName: "agreement.docx",
              },
      },
      templateVersions: {
        findFirst: async () =>
          scenario === "version-not-found"
            ? undefined
            : {
                id: versionId,
                version: 2,
                s3Key,
                fieldCount: 4,
                createdAt: new Date("2026-08-11T10:00:00.000Z"),
              },
      },
    },
  };

  const scopedDb: ScopedDb = async (run) => {
    transactionCount += 1;
    return await run(transactionDouble(tx));
  };

  return {
    getTransactionCount: () => transactionCount,
    scopedDb,
  };
};

describe("template version download", () => {
  test("records the granted template-version download", async () => {
    store.put(envBase.S3_BUCKET, s3Key, "agreement");
    const events: Parameters<AuditRecorder>[1][] = [];
    const recordAuditEvent: AuditRecorder = async (_tx, event) => {
      events.push(event);
    };
    const { getTransactionCount, scopedDb } = makeScopedDb();
    const props = {
      signal: AbortSignal.timeout(10_000),
      rights: {
        permissions: { workspace: ["read"] },
        featureId: null,
        scopes: ["stella:templates"],
      },
      scopedDb,
      userId,
      source: { kind: "request", sessionId: "fixture-session" },
      organizationId,
      templateId,
      versionId,
      recordAuditEvent,
    } satisfies Parameters<typeof getTemplateVersionHandler>[0];

    const result = await getTemplateVersionHandler(props);

    expect(result).toMatchObject({ id: versionId });
    if (!("download" in result)) {
      throw new TypeError("expected a found version");
    }
    // The grant is signed inside the template's tenant, never with the
    // unscoped bucket credentials.
    expect(scopeRequests).toEqual([
      {
        actions: ["s3:GetObject"],
        scope: { organizationId, workspaceId: null },
      },
    ]);
    expect(result.download).toMatchObject({
      fileName: "agreement.docx",
      sizeBytes: 9,
    });
    expect(result.download.downloadUrl).not.toContain(s3Key);
    const sealed = new URL(result.download.downloadUrl).pathname
      .split("/")
      .at(-1);
    const upstream =
      sealed === undefined ? null : await redeemFileDeliveryLink(sealed);
    if (upstream === null) {
      throw new TypeError("expected a sealed storage link");
    }
    const grant = new URL(upstream);
    expect(grant.pathname.endsWith(`/${s3Key}`)).toBe(true);
    expect(grant.searchParams.get("response-content-disposition")).toContain(
      "agreement.docx",
    );
    expect(getTransactionCount()).toBe(1);
    expect(events).toEqual([
      {
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
        resourceId: templateId,
        metadata: {
          disposition: "attachment",
          expiresInSeconds: 900,
          fileName: "agreement.docx",
          s3Key,
          version: 2,
          versionId,
        },
      },
    ]);
    const audited = events.at(0);
    if (audited === undefined || Array.isArray(audited)) {
      throw new TypeError("expected exactly one audit event");
    }
    expect(grant.searchParams.get("X-Amz-Expires")).toBe(
      String(audited.metadata?.["expiresInSeconds"]),
    );
  });

  test("answers a storage failure with the retryable 503", async () => {
    store.put(envBase.S3_BUCKET, s3Key, "agreement");
    store.failNext({
      method: "HEAD",
      status: 500,
      code: "InternalError",
      key: s3Key,
      times: 10,
    });
    const { scopedDb } = makeScopedDb();

    const result = await getTemplateVersionHandler({
      signal: AbortSignal.timeout(10_000),
      rights: {
        permissions: { workspace: ["read"] },
        featureId: null,
        scopes: ["stella:templates"],
      },
      scopedDb,
      userId,
      source: { kind: "request", sessionId: "fixture-session" },
      organizationId,
      templateId,
      versionId,
      recordAuditEvent: async () => undefined,
    });

    expect(HandlerError.is(result)).toBe(true);
    expect(result).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      message: "Failed to verify the template version file.",
    });
  });

  test("returns 404 without auditing when the template is missing", async () => {
    const events: Parameters<AuditRecorder>[1][] = [];
    const recordAuditEvent: AuditRecorder = async (_tx, event) => {
      events.push(event);
    };
    const { getTransactionCount, scopedDb } =
      makeScopedDb("template-not-found");

    const result = await getTemplateVersionHandler({
      signal: AbortSignal.timeout(10_000),
      rights: {
        permissions: { workspace: ["read"] },
        featureId: null,
        scopes: ["stella:templates"],
      },
      scopedDb,
      userId,
      source: { kind: "request", sessionId: "fixture-session" },
      organizationId,
      templateId,
      versionId,
      recordAuditEvent,
    });

    expect(result).toBeInstanceOf(HttpStatusResponse);
    if (result instanceof HttpStatusResponse) {
      expect(result.code).toBe(404);
      expect(result.response).toEqual({ message: "Template not found" });
    }
    expect(getTransactionCount()).toBe(1);
    expect(events).toEqual([]);
  });

  test("returns 404 without auditing when the version is missing", async () => {
    const events: Parameters<AuditRecorder>[1][] = [];
    const recordAuditEvent: AuditRecorder = async (_tx, event) => {
      events.push(event);
    };
    const { getTransactionCount, scopedDb } = makeScopedDb("version-not-found");

    const result = await getTemplateVersionHandler({
      signal: AbortSignal.timeout(10_000),
      rights: {
        permissions: { workspace: ["read"] },
        featureId: null,
        scopes: ["stella:templates"],
      },
      scopedDb,
      userId,
      source: { kind: "request", sessionId: "fixture-session" },
      organizationId,
      templateId,
      versionId,
      recordAuditEvent,
    });

    expect(result).toBeInstanceOf(HttpStatusResponse);
    if (result instanceof HttpStatusResponse) {
      expect(result.code).toBe(404);
      expect(result.response).toEqual({ message: "Version not found" });
    }
    expect(getTransactionCount()).toBe(1);
    expect(events).toEqual([]);
  });
});
