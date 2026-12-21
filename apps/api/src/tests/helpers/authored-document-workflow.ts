import { eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import { extractDocxText } from "@stll/folio-core/server";

import { entities, fields, properties } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import update from "@/api/handlers/organization-settings/letterhead/update";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  donor,
  initialHeader,
  letterheadWorkflow,
  nextHeader,
  readHeaders,
} from "@/api/tests/helpers/letterhead-workflow";

export const readAuthoredBody = async (bytes: Uint8Array) => {
  const { paragraphs } = await extractDocxText(bytes);
  return paragraphs
    .filter(({ source }) => source === "body")
    .map(({ text }) => text);
};

const authoredDocument = async (
  fixture: EntityWorkflow,
  store: ReturnType<typeof startFakeS3>,
) => {
  const { workspaceId, organizationId, scopedDb, target, sibling, context } =
    fixture;
  const { initial, upload, status } = letterheadWorkflow(fixture);
  deepStrictEqual(
    await update.handler(upload(await donor(initialHeader), await initial())),
    { configured: true },
  );
  const propertyId = createSafeId<"property">();
  await scopedDb(async (tx) => {
    await tx.insert(properties).values({
      id: propertyId,
      workspaceId,
      name: "Documents",
      status: "fresh",
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
    });
  });
  const documents = async () =>
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            entityId: entities.id,
            fieldId: fields.id,
            file: fields.content,
          })
          .from(entities)
          .innerJoin(
            fields,
            eq(entities.currentVersionId, fields.entityVersionId),
          )
          .where(eq(fields.propertyId, propertyId)),
    );
  const storedFile = (
    file: Awaited<ReturnType<typeof documents>>[number]["file"],
  ) => {
    ok(file.type === "file");
    const key = createFileKey({
      organizationId,
      workspaceId,
      fileId: file.id,
      mimeType: file.mimeType,
    });
    const object = store.objects.get(`${envBase.S3_BUCKET}/${key}`);
    ok(object);
    return { bytes: object.bytes, storedName: file.fileName };
  };
  const readBytes = async (id: string) => {
    const row = (await documents()).find((doc) => doc.entityId === id);
    ok(row);
    return storedFile(row.file).bytes;
  };
  const readDocuments = async () => {
    const result = [];
    for (const { entityId, fieldId, file } of await documents()) {
      const { bytes, storedName } = storedFile(file);
      result.push({
        entityId,
        fieldId,
        storedName,
        headers: await readHeaders(bytes),
        body: await readAuthoredBody(bytes),
      });
    }
    return result;
  };
  const readStoredFieldId = async (id: string) => {
    const row = (await documents()).find((doc) => doc.entityId === id);
    ok(row);
    return row.fieldId;
  };
  const replace = async () => {
    const { revision } = await status();
    deepStrictEqual(
      await update.handler(upload(await donor(nextHeader), revision)),
      { configured: true },
    );
  };
  return {
    context,
    workspaceId,
    readDocuments,
    read: async () =>
      (await readDocuments()).map(
        ({ fieldId: _fieldId, ...document }) => document,
      ),
    readStoredFieldId,
    readBytes,
    replace,
    seededIds: [target.id, sibling.id],
  };
};

export const withAuthoredDocument = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof authoredDocument>>) => Promise<void>,
) =>
  await withEntityWorkflow(databaseUrl, async (fixture) => {
    const store = startFakeS3();
    try {
      await run(await authoredDocument(fixture, store));
    } finally {
      store.stop();
    }
  });
