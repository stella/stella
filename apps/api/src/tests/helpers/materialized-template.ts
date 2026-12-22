import { eq } from "drizzle-orm";

import { templates } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { DefinitionFixture } from "@/api/tests/helpers/definition-workflow";

export const seedMaterializedTemplate = async ({
  db,
  organizationId,
  actorUserId,
}: DefinitionFixture) => {
  const id = createSafeId<"template">();
  const template = {
    id,
    s3Key: `${organizationId}/templates/${id}.docx`,
    manifest: { version: 1, fields: [{ path: "party.name", label: "Party" }] },
  };
  await db.insert(templates).values({
    ...template,
    organizationId,
    createdBy: actorUserId,
    name: "Agreement",
    fileName: "agreement.docx",
    sizeBytes: 128,
  });
  return {
    template,
    readTemplate: async () =>
      await db
        .select({
          id: templates.id,
          s3Key: templates.s3Key,
          manifest: templates.manifest,
        })
        .from(templates)
        .where(eq(templates.organizationId, organizationId)),
  };
};
