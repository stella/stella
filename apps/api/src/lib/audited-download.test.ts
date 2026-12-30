import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import { auditLogs } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  getContentDeliveryReceiptError,
  markContentDeliveryIntent,
  runWithContentDeliveryScope,
} from "@/api/lib/files/content-delivery";
import {
  driverScopedDb,
  transactionDouble,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
const LINK = {
  url: "https://example.test/fixture",
  expiresAt: Temporal.Instant.from("2031-04-02T08:15:00Z"),
};

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

const recorderFor = (organizationId: SafeId<"organization">) =>
  createAuditRecorder({
    organizationId,
    workspaceId: null,
    userId: ids.userA1,
    request: new Request("https://api.example.test/v1/user-files"),
    server: null,
  });

type RequestLinkOptions = {
  fileName?: string;
  organizationId?: SafeId<"organization"> | null;
  recordAuditEvent?: AuditRecorder;
  s3Key?: string;
  signDownload?: Parameters<typeof auditedPresignDownload>[0]["signDownload"];
  signingWorkspaceId?: SafeId<"workspace"> | null;
  workspaceId?: SafeId<"workspace"> | null;
};

/** Ask for a link to one stored file, in the transaction of the request. */
const requestLink = async ({
  fileName,
  organizationId,
  recordAuditEvent = recorderFor(ids.orgA),
  s3Key = "fixture-key",
  signDownload,
  signingWorkspaceId,
  workspaceId,
}: RequestLinkOptions) => {
  const fileId = createSafeId<"userFile">();
  const signedFor: unknown[] = [];
  const link = async (tx: Transaction) =>
    await auditedPresignDownload({
      readSessionAuthority: async () => null,
      userId: ids.userA1,
      source: { kind: "request", sessionId: "fixture-session" },
      tx,
      recordAuditEvent,
      resourceType: AUDIT_RESOURCE_TYPE.USER_FILE,
      resourceId: fileId,
      s3Key,
      expiresInSeconds: 60,
      ...(fileName === undefined ? {} : { fileName }),
      ...(organizationId === undefined ? {} : { organizationId }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(signingWorkspaceId === undefined ? {} : { signingWorkspaceId }),
      signDownload:
        signDownload ??
        (async (key, { source, fileName: savedAs, scope }) => {
          signedFor.push({ key, source, savedAs, scope });
          return await Promise.resolve(LINK);
        }),
    });
  const scopedDb = driverScopedDb(
    createScopedDb(database, [], ids.orgA, ids.userA1),
  );
  const outcome = await runWithContentDeliveryScope(
    { type: "audited" },
    async () => {
      markContentDeliveryIntent();
      const answered = await scopedDb(link).then(
        (url) => ({ url }),
        (error: unknown) => ({ error }),
      );
      return { ...answered, unrecorded: getContentDeliveryReceiptError() };
    },
  );
  const history = await database
    .select({
      action: auditLogs.action,
      userId: auditLogs.userId,
      workspaceId: auditLogs.workspaceId,
      metadata: auditLogs.metadata,
    })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, fileId));
  return { outcome, history, signedFor };
};

describe("signed content delivery", () => {
  test("a document's file is signed only under its version lock", () => {
    const grant = {
      readSessionAuthority: async () => null,
      userId: null,
      source: { kind: "request", sessionId: "fixture-session" },
      tx: transactionDouble({}),
      recordAuditEvent: async () => undefined,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId: "fixture-entity",
      s3Key: "fixture-key",
      expiresInSeconds: 60,
    } as const;
    // @ts-expect-error a bare transaction cannot sign a link to a version's file; only lockLiveVersionField yields the lock
    const unlocked: Parameters<typeof auditedPresignDownload>[0] = grant;
    expect(unlocked.resourceType).toBe(AUDIT_RESOURCE_TYPE.ENTITY);
  });

  test.each([
    { fileName: undefined, action: AUDIT_ACTION.ACCESS, opened: "inline" },
    {
      fileName: "fixture.pdf",
      action: AUDIT_ACTION.DOWNLOAD,
      opened: "attachment",
    },
  ])(
    "a link that opens as $opened is recorded as $action for the person who asked",
    async ({ fileName, action, opened }) => {
      const { outcome, history, signedFor } = await requestLink(
        fileName === undefined ? {} : { fileName },
      );

      expect(outcome).toEqual({ url: LINK.url, unrecorded: undefined });
      // Only a named file is saved; without a name it opens in the browser.
      expect(signedFor).toEqual([
        {
          key: "fixture-key",
          source: { kind: "request", sessionId: "fixture-session" },
          savedAs: fileName,
          scope: undefined,
        },
      ]);
      expect(history).toEqual([
        {
          action,
          userId: ids.userA1,
          workspaceId: null,
          metadata: expect.objectContaining({
            disposition: opened,
            s3Key: "fixture-key",
          }),
        },
      ]);
    },
  );

  test("no link is signed when the history cannot be written", async () => {
    const { outcome, history, signedFor } = await requestLink({
      // The database refuses an entry for a firm the request is not made in.
      recordAuditEvent: recorderFor(ids.orgB),
    });

    expect(outcome).toMatchObject({
      error: { message: expect.stringContaining("audit_logs") },
      unrecorded: { message: "Could not complete content delivery." },
    });
    expect(signedFor).toEqual([]);
    expect(history).toEqual([]);
  });

  test("the history holds nothing when the link cannot be signed", async () => {
    const failure = new TypeError("Signing unavailable");

    const { outcome, history } = await requestLink({
      signDownload: async () => await Promise.reject(failure),
    });

    expect(outcome).toEqual(expect.objectContaining({ error: failure }));
    expect(history).toEqual([]);
  });

  test("signingWorkspaceId: null uses org-level signing while preserving workspaceId in the audit row", async () => {
    const orgKey = `${ids.orgA}/user-file.pdf`;
    const { outcome, history, signedFor } = await requestLink({
      s3Key: orgKey,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      signingWorkspaceId: null,
    });

    expect(outcome).toEqual({ url: LINK.url, unrecorded: undefined });
    expect(signedFor).toEqual([
      {
        key: orgKey,
        source: { kind: "request", sessionId: "fixture-session" },
        savedAs: undefined,
        scope: { organizationId: ids.orgA, workspaceId: null },
      },
    ]);
    expect(history).toEqual([
      {
        action: AUDIT_ACTION.ACCESS,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
        metadata: expect.objectContaining({ s3Key: orgKey }),
      },
    ]);
  });

  test("omitting signingWorkspaceId keeps workspaceId in both signing scope and audit row", async () => {
    const workspaceKey = `${ids.orgA}/${ids.wsA1}/doc.pdf`;
    const { outcome, history, signedFor } = await requestLink({
      s3Key: workspaceKey,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
    });

    expect(outcome).toEqual({ url: LINK.url, unrecorded: undefined });
    expect(signedFor).toEqual([
      {
        key: workspaceKey,
        source: { kind: "request", sessionId: "fixture-session" },
        savedAs: undefined,
        scope: { organizationId: ids.orgA, workspaceId: ids.wsA1 },
      },
    ]);
    expect(history).toEqual([
      {
        action: AUDIT_ACTION.ACCESS,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
        metadata: expect.objectContaining({ s3Key: workspaceKey }),
      },
    ]);
  });
});
