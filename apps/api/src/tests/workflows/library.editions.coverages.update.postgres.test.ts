import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  auditLogs,
  libraryEditorialCoverages as coverage,
} from "@/api/db/schema";
import update from "@/api/handlers/library/editions/coverages/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "an editor replaces one edition's mappings and the last review wins for equivalent provision URLs",
  async (verify, databaseUrl) => {
    await withLibraryActors(databaseUrl, async (actors) => {
      const { scope, context, organizationId, actorUserId, internId } = actors;
      const { editionId, siblingId, primaryActEli } =
        await seedLibraryEditions(actors);
      const old = {
        editionId,
        sectionSlug: "contracts",
        targetJurisdiction: "CZE",
        targetEli: primaryActEli,
        targetProvisionAnchor: "par_1728",
        rangeLabel: null,
        reviewedBy: internId,
      };
      const sibling = { ...old, editionId: siblingId };
      await scope(async (tx) => {
        await tx.insert(coverage).values(
          [old, sibling].map((row) => ({
            ...row,
            organizationId,
            id: createSafeId<"libraryEditorialCoverage">(),
          })),
        );
      });
      const provision = {
        sectionSlug: "negotiations",
        targetProvisionAnchor: "par_1729",
      };
      const input = (role: "intern" | "owner") =>
        createTestHandlerContext<Parameters<typeof update.handler>[0]>({
          ...context(
            role,
            new Request(
              `https://example.test/v1/library/editions/${editionId}/coverages`,
              { method: "PUT" },
            ),
          ),
          params: { editionId },
          body: v.parse(update.config.body, {
            items: [
              {
                ...provision,
                targetJurisdiction: "CZE",
                targetEli: primaryActEli,
              },
              {
                ...provision,
                targetJurisdiction: "cze",
                targetEli: `https://example.test/${primaryActEli}`,
                rangeLabel: "§ 1729",
              },
            ],
          }),
        });
      await verify({
        read: async () =>
          await scope(async (tx) => ({
            rows: new Set(
              await tx
                .select({
                  editionId: coverage.editionId,
                  sectionSlug: coverage.sectionSlug,
                  targetJurisdiction: coverage.targetJurisdiction,
                  targetEli: coverage.targetEli,
                  targetProvisionAnchor: coverage.targetProvisionAnchor,
                  rangeLabel: coverage.rangeLabel,
                  reviewedBy: coverage.reviewedBy,
                })
                .from(coverage)
                .where(eq(coverage.organizationId, organizationId)),
            ),
            events: await tx
              .select({
                action: auditLogs.action,
                resourceType: auditLogs.resourceType,
                id: auditLogs.resourceId,
                userId: auditLogs.userId,
                metadata: auditLogs.metadata,
              })
              .from(auditLogs)
              .where(eq(auditLogs.organizationId, organizationId)),
          })),
        before: { rows: new Set([old, sibling]), events: [] },
        refused: input("intern"),
        refusal: {
          code: 403,
          response: { code: "forbidden", message: "Forbidden" },
        },
        retry: input("owner"),
        success: { count: 1 },
        after: {
          rows: new Set([
            sibling,
            {
              ...old,
              ...provision,
              rangeLabel: "§ 1729",
              reviewedBy: actorUserId,
            },
          ]),
          events: [
            {
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
              id: editionId,
              userId: actorUserId,
              metadata: {
                ipAddress: null,
                forwardedFor: null,
                userAgent: null,
                coverageCount: "1",
              },
            },
          ],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
