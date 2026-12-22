import { Result } from "better-result";
import { spyOn } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { createFixtureTemplatePackCatalogue } from "@stll/template-packs/fixtures";

import { templates } from "@/api/db/schema";
import * as catalogue from "@/api/handlers/template-packs/catalogue";
import install from "@/api/handlers/template-packs/installs/create";
import { createSafeId } from "@/api/lib/branded-types";
import * as storage from "@/api/lib/templates/create-template";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  LIBRARY_FORBIDDEN,
  libraryActor,
} from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  install,
  "installing a pack template adds one copy that names its origin, and a repeat adds none",
  async (verify, fixture) => {
    const { testDb } = fixture;
    const { context, organizationId } = libraryActor(fixture);
    const packId = "sample-pack";
    const slug = "employment-agreement";
    const templateId = createSafeId<"template">();
    const packs = spyOn(catalogue, "getTemplatePackCatalogue").mockReturnValue(
      createFixtureTemplatePackCatalogue(),
    );
    // Only the file write is replaced; the row and its origin are real.
    const store = spyOn(storage, "createStoredTemplate").mockImplementation(
      async function* ({ name, fileName, origin, userId }) {
        const row = { id: templateId, name, fileName, sizeBytes: 1 };
        await testDb.insert(templates).values({
          ...row,
          organizationId,
          s3Key: `${organizationId}/templates/${templateId}.docx`,
          createdBy: userId,
          ...(origin && { originType: origin.type, origin }),
        });
        return Result.ok({
          ...row,
          fieldCount: 0,
          createdAt: new Date("2026-01-02T10:00:00Z"),
        });
      },
    );
    const input = (role: "intern" | "owner") =>
      createTestHandlerContext<Parameters<typeof install.handler>[0]>({
        ...context({
          role,
          method: "POST",
          route: "/v1/template-packs/:packId/install",
        }),
        params: { packId },
        body: v.parse(install.config.body, { templateSlugs: [slug] }),
      });
    try {
      await verify({
        read: async () => {
          const rows = await testDb
            .select({ id: templates.id, origin: templates.origin })
            .from(templates)
            .where(
              and(
                eq(templates.organizationId, organizationId),
                inArray(templates.originType, ["bundled-pack"]),
              ),
            );
          return rows.map(({ id, origin }) => ({
            id,
            slug: origin.type === "bundled-pack" ? origin.slug : null,
          }));
        },
        before: [],
        refused: input("intern"),
        refusal: LIBRARY_FORBIDDEN,
        retry: input("owner"),
        success: { items: [{ slug, status: "installed", templateId }] },
        after: [{ id: templateId, slug }],
      });
    } finally {
      packs.mockRestore();
      store.mockRestore();
    }
  },
);
