import { spyOn } from "bun:test";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import { EML_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import { entities, entityVersions, fields, properties } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import * as effects from "@/api/lib/analytics/capture";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  emlFile,
  GOLDEN_MESSAGE,
} from "@/api/lib/email/inbound/email-file.test-fixture";
import { createFileKey } from "@/api/lib/file-key";
import * as extraction from "@/api/lib/search/process-extraction";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";

const emailUpload = async (
  {
    scopedDb,
    workspaceId,
    organizationId,
    userId,
    before,
    read,
    context,
  }: EntityWorkflow,
  store: FakeS3,
) => {
  const fileName = "notice.eml";
  const bytes = new Uint8Array(emlFile(GOLDEN_MESSAGE));
  const propertyId = createSafeId<"property">();
  await scopedDb(async (tx) => {
    await tx.insert(properties).values({
      id: propertyId,
      workspaceId,
      name: "Document",
      status: "fresh",
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
    });
  });
  const files = async () =>
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            entityId: entities.id,
            creator: entities.createdBy,
            author: entityVersions.createdBy,
            versionNumber: entityVersions.versionNumber,
            fieldId: fields.id,
            content: fields.content,
          })
          .from(entities)
          .innerJoin(
            entityVersions,
            eq(entities.currentVersionId, entityVersions.id),
          )
          .innerJoin(fields, eq(entityVersions.id, fields.entityVersionId))
          .where(
            and(
              eq(entities.workspaceId, workspaceId),
              eq(fields.propertyId, propertyId),
            ),
          ),
    );
  const stored = async (id: string) => {
    const row = (await files()).find((file) => file.entityId === id);
    ok(row?.content.type === "file");
    return { fileId: row.content.id, fieldId: row.fieldId };
  };
  const bucket = envBase.S3_BUCKET;
  const seededIds = [...before.entities].map(({ id }) => id);
  const snapshot = async () => {
    const state = await read();
    const uploaded = [];
    for (const {
      entityId,
      creator,
      author,
      versionNumber,
      content,
    } of await files()) {
      ok(content.type === "file");
      const key = createFileKey({
        workspaceId,
        organizationId,
        fileId: content.id,
        mimeType: content.mimeType,
      });
      const body = store.objects.get(`${bucket}/${key}`)?.bytes;
      deepStrictEqual(body, bytes);
      uploaded.push({
        entityId,
        creator,
        author,
        versionNumber,
        fileName: content.fileName,
        mimeType: content.mimeType,
        sha256Hex: content.sha256Hex,
      });
    }
    return {
      uploaded,
      events: state.events,
      neighbors: new Set(
        [...state.entities].filter(({ id }) => seededIds.includes(id)),
      ),
      counts: [state.entities.size, state.versions.size, state.fields.size],
      objects: store.objects.size,
    };
  };
  const counts = (added: number) => [
    before.entities.size + added,
    before.versions.size + added,
    before.fields.size + added,
  ];
  return {
    context,
    workspaceId,
    propertyId,
    bytes,
    fileName,
    read: snapshot,
    seededIds,
    before: {
      uploaded: [],
      events: [],
      neighbors: before.entities,
      counts: counts(0),
      objects: 0,
    },
    created: (entityId: string) => ({
      uploaded: [
        {
          entityId,
          creator: userId,
          author: userId,
          versionNumber: 1,
          fileName,
          mimeType: EML_MIME_TYPE,
          sha256Hex: sha256Hex(bytes),
        },
      ],
      events: [{ resourceId: entityId, action: AUDIT_ACTION.CREATE, userId }],
      neighbors: before.entities,
      counts: counts(1),
      objects: 1,
    }),
    readStoredFileId: async (id: string) => (await stored(id)).fileId,
    readStoredFieldId: async (id: string) => (await stored(id)).fieldId,
  };
};

export const withEmailUpload = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof emailUpload>>) => Promise<void>,
) =>
  await withEntityWorkflow(databaseUrl, async (fixture) => {
    const store = startFakeS3();
    // Inspect the committed generation before background consumers run.
    const workers = spyOn(effects, "detached").mockImplementation(
      () => undefined,
    );
    const kickOff = spyOn(extraction, "processExtraction").mockImplementation(
      async () => undefined,
    );
    try {
      await run(await emailUpload(fixture, store));
    } finally {
      kickOff.mockRestore();
      workers.mockRestore();
      store.stop();
    }
  });
