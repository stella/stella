import { panic } from "better-result";
import { and, eq, notInArray } from "drizzle-orm";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { entities, fields, styleSets } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import create from "@/api/handlers/entities/create-document-from-style-set";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createTemplateBuffer } from "@/api/lib/docx-authoring/create-template-buffer";
import { buildStyleSetKey } from "@/api/lib/style-sets";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  create,
  "a document started from a style set is stored once even when it is sent twice",
  async (verify, fixture) => {
    const { people, request, ids, testDb } = await rlsActors(fixture);
    const { organizationId, userId } = people.lawyer;
    const styleSetId = createSafeId<"styleSet">();
    const s3Key = buildStyleSetKey({ organizationId, styleSetId });
    const bytes = await createTemplateBuffer({ type: "stella" });
    await testDb.insert(styleSets).values({
      id: styleSetId,
      organizationId,
      name: "House",
      fileName: "House.docx",
      s3Key,
      sizeBytes: bytes.byteLength,
      createdBy: userId,
    });
    const inMatter = eq(entities.workspaceId, ids.wsA1);
    const seeded = await testDb
      .select({ id: entities.id })
      .from(entities)
      .where(inMatter);
    const seededIds = seeded.map(({ id }) => id);
    const store = startFakeS3();
    try {
      store.put(
        envBase.S3_BUCKET,
        s3Key,
        new Uint8Array(bytes),
        DOCX_MIME_TYPE,
      );
      const files = store.objects.size;
      const input = (source: typeof styleSetId) =>
        request(create, {
          by: "lawyer",
          method: "PUT",
          route: "/v1/entities/:workspaceId/blank-document-from-style-set",
          matter: ids.wsA1,
          body: v.parse(create.config.body, {
            name: "Notice",
            styleSetId: source,
          }),
        });
      await verify({
        read: async () => ({
          documents: await testDb
            .select({ id: entities.id, name: entities.name })
            .from(entities)
            .where(and(inMatter, notInArray(entities.id, seededIds))),
          files: store.objects.size,
        }),
        before: { documents: [], files },
        refused: input(createSafeId<"styleSet">()),
        refusal: { code: 404, response: { message: "Style set not found" } },
        retry: () => input(styleSetId),
        replay: "stored-response",
        seededIds,
        createdResponse: {
          idKey: "entityId",
          expected: (entityId) => ({ entityId, fileName: "Notice.docx" }),
          readStoredFieldId: async (entityId) => {
            const [row] = await testDb
              .select({ id: fields.id })
              .from(fields)
              .innerJoin(
                entities,
                eq(entities.currentVersionId, fields.entityVersionId),
              )
              .where(eq(entities.id, toSafeId<"entity">(entityId)));
            return row?.id ?? panic("The document has no stored file");
          },
        },
        created: (id) => ({
          documents: [{ id, name: "Notice.docx" }],
          files: files + 1,
        }),
      });
    } finally {
      store.stop();
    }
  },
);
