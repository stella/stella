import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { flowDefinitions } from "@/api/db/schema";
import createFlow from "@/api/handlers/flows/create";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createFlow,
  "two flow submissions share the final organization slot and the winner can replay its receipt",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, organizationId, actorUserId, context, events, pending }) => {
        const body = v.parse(createFlow.config.body, {
          name: "Agreement review",
          description: "Check the term.",
          steps: [
            {
              kind: "review-gate",
              name: "Review",
              instructions: "Review the term.",
            },
          ],
          trigger: { type: "manual" },
          enabled: false,
        });
        const definition = {
          ...body,
          organizationId,
          createdByUserId: actorUserId,
        };
        const seeded = Array.from(
          { length: LIMITS.flowDefinitionsCount - 1 },
          (_, index) => ({
            ...definition,
            id: createSafeId<"flowDefinition">(),
            name: `Workflow ${index}`,
          }),
        );
        await db.insert(flowDefinitions).values(seeded);
        const input = ({
          role,
          key,
          compete,
        }: {
          role: "owner" | "intern";
          key: string;
          compete?: () => Promise<unknown>;
        }) =>
          createTestHandlerContext<Parameters<typeof createFlow.handler>[0]>({
            ...context(
              role,
              compete,
              new Request("https://example.test/v1/flows", {
                method: "POST",
                headers: { "Idempotency-Key": key },
              }),
            ),
            route: "/v1/flows",
            body: { ...body },
          });
        const read = async () => ({
          audits: await events(),
          definitions: new Set(
            await db
              .select({
                id: flowDefinitions.id,
                organizationId: flowDefinitions.organizationId,
                createdByUserId: flowDefinitions.createdByUserId,
                name: flowDefinitions.name,
                description: flowDefinitions.description,
                steps: flowDefinitions.steps,
                trigger: flowDefinitions.trigger,
                enabled: flowDefinitions.enabled,
              })
              .from(flowDefinitions)
              .where(eq(flowDefinitions.organizationId, organizationId)),
          ),
        });
        const winner = { role: "owner", key: "review-flow" } as const;
        await verify({
          read,
          before: { definitions: new Set(seeded), audits: [] },
          refused: input({ role: "intern", key: "intern-flow" }),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: () =>
            input(
              pending.length
                ? winner
                : {
                    ...winner,
                    compete: async () =>
                      await createFlow.handler(
                        input({ role: "owner", key: "second-flow" }),
                      ),
                  },
            ),
          replay: "stored-response",
          seededIds: seeded.map(({ id }) => id),
          created: (id) => ({
            definitions: new Set([...seeded, { ...definition, id }]),
            audits: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.CREATE,
                resourceType: AUDIT_RESOURCE_TYPE.FLOW_DEFINITION,
                resourceId: id,
              },
            ],
          }),
        });
        const [competing] = await Promise.all(pending);
        deepStrictEqual(unwrapStatus(competing), {
          code: 400,
          value: { message: "Flow limit reached" },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
