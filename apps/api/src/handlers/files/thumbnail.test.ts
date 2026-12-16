import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  LINK_DELIVERY,
  type LinkDelivery,
  storageLinkSchema,
} from "@stll/api-contract/storage-link";
import { Temporal } from "@stll/time";

import { entityVersions, fields } from "@/api/db/schema";
import { createMembershipScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { THUMBNAIL_MIME_TYPE } from "@/api/lib/files/image-derivative";
import { createFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS } from "@/api/lib/s3-presign";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import thumbnailEndpoint from "./thumbnail";

const thumbnailFileId = "7d0f3c1e-9f7c-4c52-9a3d-0f1c2b3a4d5e";

type ThumbnailContext = Parameters<typeof thumbnailEndpoint.handler>[0];

const ids = createTestIds();
let database: TestDatabase;
let storedContent: Record<string, unknown> = {};

// timeout: embedded PostgreSQL builds the complete migration schema for this test.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
  const stored = await database
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.id, ids.fileFieldA1));
  storedContent = asTestRaw<Record<string, unknown>>(stored.at(0)?.content);
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const setFileContent = async (overrides: Record<string, unknown>) => {
  await database
    .update(fields)
    .set({
      content: asTestRaw<(typeof fields.$inferInsert)["content"]>({
        ...storedContent,
        ...overrides,
      }),
    })
    .where(eq(fields.id, ids.fileFieldA1));
};

beforeEach(async () => {
  await setFileContent({ mimeType: "image/png", thumbnailFileId });
  await database
    .update(entityVersions)
    .set({ deletedAt: null })
    .where(eq(entityVersions.id, ids.entityVersionA1));
});

const memberScopedDb = () =>
  driverScopedDb(
    createMembershipScopedDb(markRlsDatabase(database), {
      organizationId: ids.orgA,
      serverValidatedWorkspaceIds: [ids.wsA1],
      userId: ids.userA1,
    }),
  );

const readFileThumbnail = async ({
  delivery = LINK_DELIVERY.redirect,
  fieldId = ids.fileFieldA1,
  recordAuditEvent,
}: {
  delivery?: LinkDelivery;
  fieldId?: typeof ids.fileFieldA1;
  recordAuditEvent: AuditRecorder;
}) => {
  const scopedDb = memberScopedDb();
  return await thumbnailEndpoint.handler(
    asTestRaw<ThumbnailContext>({
      memberRole: sessionMemberRole("owner"),
      params: { fieldId, workspaceId: ids.wsA1 },
      query: { delivery },
      recordAuditEvent,
      request: new Request(
        `https://example.test/v1/files/${ids.wsA1}/thumbnail/${fieldId}`,
      ),
      route: "/v1/files/:workspaceId/thumbnail/:fieldId" satisfies ApiRoutePath,
      scopedDb,
      safeDb: toSafeDbMock(scopedDb),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    }),
  );
};

const recordingAudit = () => {
  const events: AuditEvent[] = [];
  const recordAuditEvent: AuditRecorder = async (_tx, event) => {
    if (Array.isArray(event)) {
      events.push(...event);
    } else {
      events.push(event);
    }
  };
  return { events, recordAuditEvent };
};

const thumbnailKey = () =>
  createFileKey({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    fileId: thumbnailFileId,
    mimeType: THUMBNAIL_MIME_TYPE,
  });

/** A signed thumbnail link records exactly one audited access. */
const expectThumbnailAccess = (events: readonly unknown[]) => {
  expect(events).toEqual([
    expect.objectContaining({
      action: "access",
      resourceId: ids.entityA1,
      resourceType: "entity",
      workspaceId: ids.wsA1,
      metadata: expect.objectContaining({
        fieldId: ids.fileFieldA1,
        s3Key: thumbnailKey(),
        variant: "thumbnail",
      }),
    }),
  ]);
};

const signedSeconds = (url: string) =>
  Number(new URL(url).searchParams.get("X-Amz-Expires"));

const expectStatus = (response: unknown, code: number) => {
  expect(response).toBeInstanceOf(HttpStatusResponse);
  if (response instanceof HttpStatusResponse) {
    expect(response.code).toBe(code);
  }
};

describe("matter file thumbnail", () => {
  test("redirects to the signed thumbnail and audits the read", async () => {
    const { events, recordAuditEvent } = recordingAudit();

    const response = await readFileThumbnail({ recordAuditEvent });

    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) {
      return;
    }
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location).toContain(thumbnailKey());
    expect(signedSeconds(location)).toBeGreaterThan(0);
    expect(signedSeconds(location)).toBeLessThanOrEqual(60);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expectThumbnailAccess(events);
  });

  test("answers the signed link as JSON for a page that keeps it, audited the same", async () => {
    const { events, recordAuditEvent } = recordingAudit();
    const askedAt = Temporal.Now.instant();

    const link = v.parse(
      storageLinkSchema,
      await readFileThumbnail({
        delivery: LINK_DELIVERY.link,
        recordAuditEvent,
      }),
    );

    expect(link.url).toContain(thumbnailKey());
    // A kept link is signed for the whole storage link window, and the
    // stated expiry matches it.
    expect(signedSeconds(link.url)).toBe(
      MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS,
    );
    const statedSeconds = askedAt
      .until(Temporal.Instant.from(link.expiresAt))
      .total("seconds");
    expect(statedSeconds).toBeGreaterThan(
      MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS - 5,
    );
    expect(statedSeconds).toBeLessThanOrEqual(
      MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS + 1,
    );
    expectThumbnailAccess(events);
  });

  const deliveries = Object.values(LINK_DELIVERY);

  test.each(deliveries)(
    "answers 404 without auditing for a tombstoned version (%s)",
    async (delivery) => {
      await database
        .update(entityVersions)
        .set({ deletedAt: new Date("2026-02-01T00:00:00.000Z") })
        .where(eq(entityVersions.id, ids.entityVersionA1));
      const { events, recordAuditEvent } = recordingAudit();

      const response = await readFileThumbnail({ delivery, recordAuditEvent });

      expectStatus(response, 404);
      expect(events).toEqual([]);
    },
  );

  test.each(deliveries)(
    "answers 404 without auditing for a field outside the workspace (%s)",
    async (delivery) => {
      // The lookup joins the field to an entity of the route's matter; another
      // organization's field yields no row.
      const { events, recordAuditEvent } = recordingAudit();

      const response = await readFileThumbnail({
        delivery,
        fieldId: ids.fileFieldB1,
        recordAuditEvent,
      });

      expectStatus(response, 404);
      expect(events).toEqual([]);
    },
  );

  const withoutThumbnail = [
    ["no generated thumbnail", { thumbnailFileId: null }],
    ["a thumbnail field absent", { thumbnailFileId: undefined }],
    ["an encrypted file", { encrypted: true }],
  ] as const;

  test.each(
    deliveries.flatMap((delivery) =>
      withoutThumbnail.map(
        ([label, overrides]) => [label, delivery, overrides] as const,
      ),
    ),
  )(
    "answers 404 without auditing for %s (%s)",
    async (_label, delivery, overrides) => {
      await setFileContent({ mimeType: "image/png", ...overrides });
      const { events, recordAuditEvent } = recordingAudit();

      const response = await readFileThumbnail({ delivery, recordAuditEvent });

      expectStatus(response, 404);
      expect(events).toEqual([]);
    },
  );

  test.each(deliveries)(
    "answers 404 for a field that is not a file (%s)",
    async (delivery) => {
      const { events, recordAuditEvent } = recordingAudit();

      const response = await readFileThumbnail({
        delivery,
        fieldId: ids.fieldA1,
        recordAuditEvent,
      });

      expectStatus(response, 404);
      expect(events).toEqual([]);
    },
  );
});
