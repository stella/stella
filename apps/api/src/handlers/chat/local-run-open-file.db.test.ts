import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { desktopRunnerAttachmentPathSchema } from "@stll/api-contract/desktop-runner";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import {
  auditLogs,
  entities,
  entityVersions,
  fields,
  properties,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { openFileForLocalRun } from "@/api/handlers/chat/local-run-open-file";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { executeRowsSafeDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** The file open beside a chat, handed to a run on the member's computer. */

// timeout: a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(60_000);

const clock = createTestClock();
const testState = createTestState({ file: import.meta.path, config: env });
let testDb: TestDatabase;
let ids: TestIds;
const propertyId = createSafeId<"property">();
const documents: SafeId<"entity">[] = [];

testState.beforeAll(async () => {
  ({ ids, testDb } = await getRlsFixture());
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId: ids.wsA1,
    name: "File",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
});

afterAll(async () => {
  await testDb.delete(entities).where(inArray(entities.id, documents));
  await testDb.delete(properties).where(eq(properties.id, propertyId));
  await releaseRlsFixture();
});

type StoredFile = {
  encrypted?: boolean;
  fileName?: string;
  sizeBytes?: number;
  versionNumber?: number;
};

const addVersion = async (
  entityId: SafeId<"entity">,
  {
    encrypted = false,
    fileName = "Lease.docx",
    sizeBytes = 2048,
    versionNumber = 1,
  }: StoredFile,
) => {
  const versionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const fileId = Bun.randomUUIDv7();
  await testDb
    .insert(entityVersions)
    .values({ id: versionId, entityId, versionNumber, workspaceId: ids.wsA1 });
  await testDb
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  await testDb.insert(fields).values({
    id: fieldId,
    workspaceId: ids.wsA1,
    propertyId,
    entityVersionId: versionId,
    content: {
      version: 1,
      type: "file",
      id: fileId,
      fileName,
      mimeType: DOCX_MIME_TYPE,
      sizeBytes,
      encrypted,
      sha256Hex: "a".repeat(64),
      pdfFileId: null,
    },
  });
  return { entityId, fieldId, fileId, versionId };
};

/** A document in matter A1 with one stored version. */
const addDocument = async (file: StoredFile = {}) => {
  const entityId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Lease",
  });
  documents.push(entityId);
  return await addVersion(entityId, file);
};

type Member = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** The matters the member may open. */
  workspaceIds: SafeId<"workspace">[];
};

const handOver = async (
  opened: { entityId: SafeId<"entity">; fieldId?: SafeId<"field"> },
  member?: Member,
) => {
  const { organizationId, userId, workspaceIds } = member ?? {
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceIds: [ids.wsA1],
  };
  return (
    await openFileForLocalRun({
      activeFile: {
        entityId: opened.entityId,
        ...(opened.fieldId === undefined
          ? {}
          : { fileFieldId: opened.fieldId }),
      },
      organizationId,
      recordAuditEvent: createBackgroundAuditRecorder({
        organizationId,
        workspaceId: ids.wsA1,
        userId,
        execution: {
          performer: { type: "user", id: userId },
          trigger: { type: "direct" },
        },
      }),
      safeDb: executeRowsSafeDb(
        createSafeDb(testDb, workspaceIds, organizationId, userId),
      ),
      workspaceId: ids.wsA1,
    })
  ).unwrap();
};

const deliveriesOf = async (entityId: SafeId<"entity">) =>
  await testDb
    .select({
      metadata: auditLogs.metadata,
      userId: auditLogs.userId,
      workspaceId: auditLogs.workspaceId,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
        eq(auditLogs.resourceId, entityId),
        eq(auditLogs.action, AUDIT_ACTION.DOWNLOAD),
      ),
    );

describe("the open file of a chat answered on the member's computer", () => {
  test("is handed over as the version the member has open, and recorded as delivered", async () => {
    const { entityId, fieldId, fileId } = await addDocument();

    const open = await handOver({ entityId, fieldId });

    expect(open).toEqual({
      version: "current",
      copy: {
        type: "in_folder",
        attachment: {
          path: `attachments/${fileId}/Lease.docx`,
          fileId,
          fileName: "Lease.docx",
          s3Key: createFileKey({
            organizationId: ids.orgA,
            workspaceId: ids.wsA1,
            fileId,
            mimeType: DOCX_MIME_TYPE,
          }),
        },
      },
    });
    expect(await deliveriesOf(entityId)).toEqual([
      {
        metadata: {
          destination: "local_run",
          fieldId,
          fileName: "Lease.docx",
        },
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      },
    ]);
  });

  test("lands once per version: a later turn names the same place, another version its own", async () => {
    const first = await addDocument();
    const again = [await handOver(first), await handOver(first)];
    const second = await addVersion(first.entityId, { versionNumber: 2 });

    const paths = [...again, await handOver(second), await handOver(first)].map(
      (open) =>
        open?.copy.type === "in_folder"
          ? [open.version, open.copy.attachment.path]
          : null,
    );

    const place = ({ fileId }: { fileId: string }) =>
      `attachments/${fileId}/Lease.docx`;
    expect(paths).toEqual([
      ["current", place(first)],
      ["current", place(first)],
      ["current", place(second)],
      ["historical", place(first)],
    ]);
  });

  test("a name the member's computer would refuse still gives a path it accepts", async () => {
    const opened = await addDocument({ fileName: "../../a\\b:lease.docx" });
    const open = await handOver(opened);
    expect(open?.copy.type).toBe("in_folder");
    expect(
      open?.copy.type === "in_folder" &&
        v.is(desktopRunnerAttachmentPathSchema, open.copy.attachment.path),
    ).toBe(true);
  });

  test("a file over the size of an attachment is named as not copied and records no delivery", async () => {
    const limit = FILE_SIZE_LIMIT_BYTES.chatContextFile;
    const atLimit = await addDocument({ sizeBytes: limit });
    const overLimit = await addDocument({ sizeBytes: limit + 1 });

    expect((await handOver(atLimit))?.copy.type).toBe("in_folder");
    expect(await handOver(overLimit)).toEqual({
      version: "current",
      copy: { type: "too_large" },
    });
    expect(await deliveriesOf(overLimit.entityId)).toEqual([]);
  });

  test("nothing is handed over, or recorded, for a file the member cannot open", async () => {
    const opened = await addDocument();
    const other = await addDocument();
    const encrypted = await addDocument({ encrypted: true });
    const withdrawn = await addDocument();
    await addVersion(withdrawn.entityId, { versionNumber: 2 });
    await testDb
      .update(entityVersions)
      .set({ deletedAt: new Date(clock.now()) })
      .where(eq(entityVersions.id, withdrawn.versionId));

    // Another matter of the organization, and another organization.
    expect(
      await handOver(opened, {
        organizationId: ids.orgA,
        userId: ids.userA2,
        workspaceIds: [ids.wsA2],
      }),
    ).toBeNull();
    expect(
      await handOver(opened, {
        organizationId: ids.orgB,
        userId: ids.userB1,
        workspaceIds: [ids.wsB1],
      }),
    ).toBeNull();
    // Another document's file, one stella cannot read, a withdrawn version,
    // and a file the client did not name.
    expect(
      await handOver({ entityId: opened.entityId, fieldId: other.fieldId }),
    ).toBeNull();
    expect(await handOver(encrypted)).toBeNull();
    expect(await handOver(withdrawn)).toBeNull();
    expect(await handOver({ entityId: opened.entityId })).toBeNull();

    for (const { entityId } of [opened, other, encrypted, withdrawn]) {
      expect(await deliveriesOf(entityId)).toEqual([]);
    }
  });
});
