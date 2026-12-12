import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  USER_FILE_DELIVERY,
  type UserFileDelivery,
  userFileLinkSchema,
} from "@stll/api-contract/user-file-url";

import { userFiles } from "@/api/db/schema";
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

import readUserFileThumbnail from "./read-thumbnail";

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

/** A sent PDF, with the thumbnail the server made of it or without one. */
const storedPdf = async (thumbnail: "made" | "none") => {
  const id = createSafeId<"userFile">();
  await database.insert(userFiles).values({
    id,
    userId: ids.userA1,
    fileName: "brief.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    sha256Hex: "e".repeat(64),
    s3Key: createUserFileKey({
      fileId: id,
      mimeType: "application/pdf",
      organizationId: ids.orgA,
    }),
    threadId: ids.chatThreadWorkspaceA1,
    thumbnailFileId: thumbnail === "made" ? Bun.randomUUIDv7() : null,
  });
  return id;
};

const read = async (
  fileId: Parameters<
    typeof readUserFileThumbnail.handler
  >[0]["params"]["fileId"],
  delivery: UserFileDelivery,
) => {
  const request = new Request("https://example.test/thumbnail");
  return await readUserFileThumbnail.handler(
    createTestHandlerContext<
      Parameters<typeof readUserFileThumbnail.handler>[0]
    >({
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
    }),
  );
};

describe("delivering a sent file's thumbnail", () => {
  test("redirects a browser to the signed link and hands a token client the same link", async () => {
    const fileId = await storedPdf("made");
    const redirect = await read(fileId, USER_FILE_DELIVERY.redirect);
    if (!(redirect instanceof Response)) {
      throw new TypeError("Expected a redirect to the signed link");
    }
    expect(redirect.status).toBe(302);
    const link = v.parse(
      userFileLinkSchema,
      await read(fileId, USER_FILE_DELIVERY.link),
    );
    const redirected = new URL(redirect.headers.get("location") ?? "");
    const linked = new URL(link.url);
    expect(linked.pathname).toBe(redirected.pathname);
    expect(linked.pathname).toEndWith(".webp");
  });

  test("a file with no thumbnail is not found, however it is asked for", async () => {
    const fileId = await storedPdf("none");
    for (const delivery of Object.values(USER_FILE_DELIVERY)) {
      const answer = await read(fileId, delivery);
      expect(answer).toBeInstanceOf(HttpStatusResponse);
      if (answer instanceof HttpStatusResponse) {
        expect(answer.code).toBe(404);
      }
    }
  });
});
