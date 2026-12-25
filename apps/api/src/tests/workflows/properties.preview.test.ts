import { eq } from "drizzle-orm";
import * as v from "valibot";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";

import type { SafeDb } from "@/api/db/safe-db";
import { fields, properties } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import preview from "@/api/handlers/properties/preview";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { withOwnKeyOrganization } from "@/api/tests/helpers/own-key-workflow";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";

testRlsWriteWorkflow(
  preview,
  "once the organization saves its own key a column is tried on one document, and neither column nor value is stored",
  async (verify, { ids, testDb }) => {
    const answer = "English law";
    await withOwnKeyOrganization(
      { db: testDb, organizationId: ids.orgA, answer },
      async ({ prompts, saveKey }) => {
        const request = () =>
          createTestHandlerContext<Parameters<typeof preview.handler>[0]>({
            audit: NO_AUDIT,
            body: v.parse(preview.config.body, {
              prompt: "Which law governs the agreement?",
              contentType: "text",
              entityId: ids.entityA1,
              dependencies: [{ dependsOnPropertyId: ids.propertyA1 }],
            }),
            memberRole: sessionMemberRole("owner"),
            modelAdmission: testModelAdmission(ids.orgA, "properties.preview"),
            safeDb: asTestRaw<SafeDb>(
              createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
            ),
            scopedDb: driverScopedDb(
              createScopedDb(
                markRlsDatabase(testDb),
                [ids.wsA1],
                ids.orgA,
                ids.userA1,
              ),
            ),
            session: { activeOrganizationId: ids.orgA },
            user: { id: ids.userA1 },
            workspaceId: ids.wsA1,
          });
        const stored = {
          columns: new Set([
            ids.propertyA1,
            ids.propertyA1dep,
            ids.filePropertyA1,
          ]),
          values: new Set([ids.fieldA1, ids.fileFieldA1]),
        };
        await verify({
          read: async () => {
            const columns = await testDb
              .select({ id: properties.id })
              .from(properties)
              .where(eq(properties.workspaceId, ids.wsA1));
            const values = await testDb
              .select({ id: fields.id })
              .from(fields)
              .where(eq(fields.workspaceId, ids.wsA1));
            return {
              asked: prompts.map((prompt) => ({
                question: prompt.includes("Which law governs the agreement?"),
                value: prompt.includes(`- ${ids.propertyA1}: a1`),
              })),
              stored: {
                columns: new Set(columns.map(({ id }) => id)),
                values: new Set(values.map(({ id }) => id)),
              },
            };
          },
          before: { asked: [], stored },
          refused: request(),
          refusal: {
            code: 403,
            response: {
              code: AI_FAILURE_CODES.own_key_required,
              message:
                "AI is not available for this organization without its own key. " +
                "Configure an organization-wide AI key in organization settings.",
            },
          },
          recover: saveKey,
          retry: request(),
          success: {
            status: "ready",
            content: { version: 1, type: "text", value: answer },
          },
          after: { asked: [{ question: true, value: true }], stored },
        });
      },
    );
  },
);
