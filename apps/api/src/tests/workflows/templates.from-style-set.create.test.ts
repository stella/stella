import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { styleSets } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import create from "@/api/handlers/templates/from-style-set/create";
import { createSafeId } from "@/api/lib/branded-types";
import { createTemplateBuffer } from "@/api/lib/docx-authoring/create-template-buffer";
import { buildStyleSetKey } from "@/api/lib/style-sets";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withTemplateCreation } from "@/api/tests/helpers/template-creation-workflow";

testRlsWriteWorkflow(
  create,
  "a template started from a style set stores one copy of its package even when it is sent twice",
  async (verify, fixture) => {
    const bytes = await createTemplateBuffer({ type: "stella" });
    await withTemplateCreation(
      fixture,
      async ({ context, organizationId, userId, store, read, creates }) => {
        const styleSetId = createSafeId<"styleSet">();
        const s3Key = buildStyleSetKey({ organizationId, styleSetId });
        await fixture.testDb.insert(styleSets).values({
          id: styleSetId,
          organizationId,
          name: "House",
          fileName: "House.docx",
          s3Key,
          sizeBytes: bytes.byteLength,
          createdBy: userId,
        });
        store.put(
          envBase.S3_BUCKET,
          s3Key,
          new Uint8Array(bytes),
          DOCX_MIME_TYPE,
        );
        const input = (source: typeof styleSetId) =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context({
              role: "owner",
              method: "PUT",
              route: "/v1/templates/style-set",
            }),
            body: v.parse(create.config.body, {
              name: "Lease",
              styleSetId: source,
            }),
          });
        await verify({
          ...creates({
            name: "Lease",
            fileName: "Lease.docx",
            fieldCount: 0,
          }),
          read,
          refused: input(createSafeId<"styleSet">()),
          refusal: {
            code: 404,
            response: { message: "Style set not found" },
          },
          retry: () => input(styleSetId),
          replay: "stored-response",
        });
      },
    );
  },
);
