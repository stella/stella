import { eq } from "drizzle-orm";
import * as v from "valibot";

import { entities, entityVersions, workspaceMembers } from "@/api/db/schema";
import suggest from "@/api/handlers/entities/placements/suggest";
import { createSafeId } from "@/api/lib/branded-types";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  expectRefusals,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withTemplateModel } from "@/api/tests/helpers/template-model";

testRlsWriteWorkflow(
  suggest,
  "a lawyer gets a folder and a name for each file they sent and only empty folders to remove, nothing moves, and another matter's file is never sent to the model",
  async (verify, fixture) => {
    const { people, request, ids, testDb } = await rlsActors(fixture);
    const add = async (
      kind: "document" | "folder",
      name: string,
      parentId: typeof ids.entityA1 | null = null,
    ) => {
      const entityId = createSafeId<"entity">();
      const versionId = createSafeId<"entityVersion">();
      await testDb.insert(entities).values({
        id: entityId,
        workspaceId: ids.wsA1,
        kind,
        name,
        parentId,
      });
      if (kind === "document") {
        await testDb
          .insert(entityVersions)
          .values({ id: versionId, workspaceId: ids.wsA1, entityId });
        await testDb
          .update(entities)
          .set({ currentVersionId: versionId })
          .where(eq(entities.id, entityId));
      }
      return { entityId, originalName: name };
    };
    // The stored membership is read again right before the model is asked.
    await testDb
      .insert(workspaceMembers)
      .values({ workspaceId: ids.wsA1, userId: people.lawyer.userId });
    const empty = await add("folder", "Misc");
    const used = await add("folder", "Old leases");
    const lease = await add("document", "scan 1.pdf", used.entityId);
    const notice = await add("document", "scan 2.pdf");
    const foreign = { entityId: ids.entityB1, originalName: "foreign.pdf" };
    const folder = ({ entityId, originalName }: typeof empty) => ({
      entityId,
      name: originalName,
      path: originalName,
    });
    const placed = (entityId: string, suggestedName: string) => ({
      entityId,
      suggestedName,
      detectedDate: null,
      documentType: "contract",
    });
    const answer = {
      suggestions: [
        {
          ...placed(lease.entityId, "Lease.pdf"),
          folderPath: " Contracts / Leases ",
        },
        {
          ...placed(notice.entityId, "Notice.pdf"),
          folderPath: "Contracts/Leases",
        },
      ],
      // The second folder still holds the lease.
      deleteFolders: [empty, used].map(({ entityId }) => ({
        entityId,
        reason: "Unused",
      })),
      matter: null,
    };
    // Descriptions are requested on the owner connection.
    await initAgentAuthTestDb();
    try {
      await withTemplateModel(answer, async (prompts) => {
        const input = (by: keyof typeof people, files = [lease, notice]) => {
          const { organizationId, userId } = people[by];
          return request(suggest, {
            by,
            matter: by === "stranger" ? ids.wsB1 : ids.wsA1,
            method: "POST",
            route: "/v1/entities/:workspaceId/organize-suggestions",
            modelAdmission: admitFixtureModelDispatch({
              userId,
              organizationId,
              actionKind: "entities.suggest-placements",
              modelTier: MANAGED_MODEL_TIER.standard,
            }),
            body: v.parse(suggest.config.body, {
              files,
              existingFolders: [folder(empty), folder(used)],
            }),
          });
        };
        const read = async () => ({
          filed: new Set(
            await testDb
              .select({
                id: entities.id,
                name: entities.name,
                parentId: entities.parentId,
              })
              .from(entities),
          ),
          asked: prompts.map((prompt) =>
            [lease, notice, foreign]
              .filter(({ originalName }) => prompt.includes(originalName))
              .map(({ entityId }) => entityId),
          ),
        });
        const { filed } = await read();
        await expectRefusals(suggest, read, [
          { input: input("stranger"), refusal: NOT_FOUND },
        ]);
        // A folder that would hold only one folder is left out.
        const moved = { folderPath: "Leases" };
        await verify({
          read,
          before: { filed, asked: [] },
          refused: input("lawyer", [lease, foreign]),
          refusal: NOT_FOUND,
          retry: input("lawyer"),
          success: {
            suggestions: [
              { ...placed(lease.entityId, "Lease.pdf"), ...moved },
              { ...placed(notice.entityId, "Notice.pdf"), ...moved },
            ],
            deleteFolders: [
              {
                entityId: empty.entityId,
                folderPath: "Misc",
                reason: "Unused",
              },
            ],
            matter: null,
            coverage: [lease, notice].map(({ entityId }) => ({
              entityId,
              basis: "name",
            })),
            ranOn: { target: "cloud" },
          },
          after: { filed, asked: [[lease.entityId, notice.entityId]] },
        });
      });
    } finally {
      await releaseAgentAuthTestDb();
    }
  },
);
