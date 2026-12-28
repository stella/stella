import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import { agentSkills, pendingUploads } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import finalizeUpload, {
  UPLOAD_NOT_FOUND_CODE,
} from "@/api/handlers/uploads/update";
import { createSafeId } from "@/api/lib/branded-types";
import { tmpUploadKey } from "@/api/lib/uploads/runtime";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  installedNotice,
  NOTICE_SKILL,
  NOTICE_SKILL_SOURCE,
} from "@/api/tests/helpers/skill-library-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  finalizeUpload,
  "finishing an uploaded skill package installs one skill and a repeated finish answers with the same one",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        organizationId,
        userId,
        scopedDb,
        read,
        before,
      }) => {
        const uploadId = createSafeId<"pendingUpload">();
        const bytes = new TextEncoder().encode(NOTICE_SKILL_SOURCE);
        await scopedDb(async (tx) => {
          await tx.insert(pendingUploads).values({
            id: uploadId,
            organizationId,
            workspaceId,
            userId,
            purpose: "agent_skill",
            purposeData: { type: "agent_skill", scope: "private" },
            createdAt: new Date("2026-04-04T10:00:00Z"),
            declaredName: "SKILL.md",
            declaredMime: MARKDOWN_MIME_TYPE,
            declaredSize: bytes.length,
            declaredSha256: sha256Hex(bytes),
            // The database compares it with its own clock.
            expiresAt: new Date("2100-01-01T00:00:00Z"),
          });
        });
        const finalize = (id: typeof uploadId) =>
          createTestHandlerContext<
            Parameters<typeof finalizeUpload.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/uploads/${workspaceId}/${id}/finalize`,
                { method: "POST" },
              ),
              "/v1/uploads/:workspaceId/:uploadId/finalize",
            ),
            params: { workspaceId, uploadId: id },
          });
        const store = startFakeS3();
        try {
          store.put(
            envBase.S3_BUCKET,
            tmpUploadKey({ organizationId, workspaceId, uploadId }),
            bytes,
            MARKDOWN_MIME_TYPE,
          );
          const snapshot = async () => {
            const { events: _events, ...documents } = await read();
            return {
              ...documents,
              ...(await scopedDb(async (tx) => ({
                skills: await tx
                  .select({
                    id: agentSkills.id,
                    body: agentSkills.body,
                    enabled: agentSkills.enabled,
                    name: agentSkills.name,
                    origin: agentSkills.origin,
                    publication: agentSkills.publication,
                    scope: agentSkills.scope,
                  })
                  .from(agentSkills)
                  .where(eq(agentSkills.organizationId, organizationId)),
                uploads: await tx
                  .select({
                    id: pendingUploads.id,
                    status: pendingUploads.status,
                    finalizedResult: pendingUploads.finalizedResult,
                  })
                  .from(pendingUploads)
                  .where(eq(pendingUploads.workspaceId, workspaceId)),
              }))),
            };
          };
          const { events: _events, ...documents } = before;
          const result = (skillId: string) => ({
            type: "agent_skill",
            skillId,
            name: NOTICE_SKILL.name,
            version: "",
            skippedFiles: [],
          });
          await verify({
            read: snapshot,
            before: {
              ...documents,
              skills: [],
              uploads: [
                { id: uploadId, status: "pending", finalizedResult: null },
              ],
            },
            refused: finalize(createSafeId<"pendingUpload">()),
            refusal: {
              code: 404,
              response: {
                code: UPLOAD_NOT_FOUND_CODE,
                message: "Upload not found",
              },
            },
            retry: finalize(uploadId),
            seededIds: [uploadId],
            createdResponse: {
              idKey: "skillId",
              idIn: "finalizedResult",
              expected: (id) => ({ finalizedResult: result(id) }),
            },
            created: (id) => ({
              ...documents,
              skills: [{ id, ...installedNotice("upload") }],
              uploads: [
                {
                  id: uploadId,
                  status: "finalized",
                  finalizedResult: result(id),
                },
              ],
            }),
          });
          const saved = await snapshot();
          deepStrictEqual(await finalizeUpload.handler(finalize(uploadId)), {
            finalizedResult: saved.uploads.at(0)?.finalizedResult,
          });
          deepStrictEqual(await snapshot(), saved);
        } finally {
          store.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
