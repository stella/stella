import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  USER_FILE_DELIVERY,
  type UserFileDelivery,
  userFileLinkSchema,
} from "@stll/api-contract/user-file-url";
import { Temporal } from "@stll/time";

import { auditLogs, userFiles } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { HttpStatusResponse } from "@/api/http/status";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createUserFileKey } from "@/api/lib/file-key";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import readUserFileContent from "./read-content";

const ids = createTestIds();
let database: TestDatabase;
let fake: FakeS3;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  fake = startFakeS3();
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  fake.stop();
  await releaseTestDb();
});

/** No browser session stands behind the request: nothing reads its authority. */
const tokenSession = { activeOrganizationId: ids.orgA, id: null };

/** The member's own thread, where their files go unless a test says otherwise. */
const OWN_THREAD = { owner: ids.userA1, threadId: ids.chatThreadWorkspaceA1 };

const storedFile = async (
  fileName: string,
  mimeType: string,
  { owner, threadId }: typeof OWN_THREAD = OWN_THREAD,
) => {
  const id = createSafeId<"userFile">();
  await database.insert(userFiles).values({
    id,
    userId: owner,
    fileName,
    mimeType,
    sizeBytes: 10,
    sha256Hex: "e".repeat(64),
    s3Key: createUserFileKey({
      fileId: id,
      mimeType,
      organizationId: ids.orgA,
    }),
    threadId,
  });
  return id;
};

type FileId = Parameters<
  typeof readUserFileContent.handler
>[0]["params"]["fileId"];

/** The route's answer to the signed-in member, as `delivery` asks for it. */
const read = async (fileId: FileId, delivery: UserFileDelivery) => {
  const request = new Request("https://example.test/content");
  return await readUserFileContent.handler(
    createTestHandlerContext<Parameters<typeof readUserFileContent.handler>[0]>(
      {
        scopedDb: NO_DB,
        params: { fileId },
        query: { delivery },
        session: tokenSession,
        user: { id: ids.userA1 },
        workspaceId: ids.wsA1,
        safeDb: createSafeDb(database, [ids.wsA1], ids.orgA, ids.userA1),
        audit: createAuditRecorder({
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          userId: ids.userA1,
          request,
          server: null,
        }),
        request,
      },
    ),
  );
};

/** Where the route sends the browser, and what the signed link tells S3. */
const deliveryOf = async (fileId: FileId) => {
  const response = await read(fileId, USER_FILE_DELIVERY.redirect);
  if (!(response instanceof Response)) {
    throw new TypeError("Expected a redirect to the signed link");
  }
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "");
  return location.searchParams.get("response-content-disposition");
};

const auditRowsOf = async (fileId: FileId) =>
  await database
    .select({ id: auditLogs.id })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, fileId));

describe("delivering a stored chat file", () => {
  test("a run's HTML report can only be downloaded, under its own name", async () => {
    const disposition = await deliveryOf(
      await storedFile("report.html", "text/html"),
    );
    expect(disposition).toContain("attachment");
    expect(disposition).toContain("report.html");
  });

  test("a PDF keeps reading in the browser", async () => {
    expect(
      await deliveryOf(await storedFile("brief.pdf", "application/pdf")),
    ).toBeNull();
  });
});

describe("handing a stored chat file's link to a token client", () => {
  test("answers the same signed link as JSON instead of a redirect, and audits it as one", async () => {
    const fileId = await storedFile("brief.pdf", "application/pdf");
    const redirect = await read(fileId, USER_FILE_DELIVERY.redirect);
    if (!(redirect instanceof Response)) {
      throw new TypeError("Expected a redirect to the signed link");
    }
    const link = v.parse(
      userFileLinkSchema,
      await read(fileId, USER_FILE_DELIVERY.link),
    );
    const redirected = new URL(redirect.headers.get("location") ?? "");
    const linked = new URL(link.url);
    expect(linked.origin + linked.pathname).toBe(
      redirected.origin + redirected.pathname,
    );
    // The stated expiry falls no later than the signed link's own, and
    // within the second the signature rounds its time to.
    const signedAt = Temporal.PlainDateTime.from(
      (linked.searchParams.get("X-Amz-Date") ?? "").replace(
        /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u,
        "$1-$2-$3T$4:$5:$6",
      ),
    )
      .toZonedDateTime("UTC")
      .toInstant();
    const signedUntil = signedAt.add({
      seconds: Number(linked.searchParams.get("X-Amz-Expires")),
    });
    const stated = Temporal.Instant.from(link.expiresAt);
    expect(
      Temporal.Instant.compare(stated, signedUntil.add({ seconds: 1 })),
    ).toBeLessThanOrEqual(0);
    expect(
      Temporal.Instant.compare(stated, signedUntil.subtract({ seconds: 5 })),
    ).toBeGreaterThanOrEqual(0);
    expect(await auditRowsOf(fileId)).toHaveLength(2);
  });

  test("refuses a file the member cannot read as the redirect does", async () => {
    // A colleague's own thread, not shared with the member.
    const fileId = await storedFile("draft.pdf", "application/pdf", {
      owner: ids.userA2,
      threadId: ids.chatThreadWorkspaceA1UserA2,
    });
    for (const delivery of Object.values(USER_FILE_DELIVERY)) {
      const answer = await read(fileId, delivery);
      expect(answer).toBeInstanceOf(HttpStatusResponse);
      if (answer instanceof HttpStatusResponse) {
        expect(answer.code).toBe(404);
      }
    }
    expect(await auditRowsOf(fileId)).toEqual([]);
  });
});
