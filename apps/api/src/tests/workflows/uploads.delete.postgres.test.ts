import { panic } from "better-result";
import { eq, isNotNull } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import { pendingUploads } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import abortUpload from "@/api/handlers/uploads/delete";
import finalizeUpload from "@/api/handlers/uploads/update";
import { unwrapStatus } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import {
  legacyTmpUploadKey,
  tmpUploadKey,
  uploadTimeline,
} from "@/api/lib/uploads/runtime";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  abortUpload,
  "aborting an upload removes both staging keys and preserves claimed and finalized uploads on replay",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        organizationId,
        userId,
        scopedDb,
        target,
        read,
        before,
      }) => {
        const scope = { organizationId, workspaceId };
        const version =
          [...before.versions].find(
            (row) => row.id === target.currentVersionId,
          ) ?? panic("Expected current document version");
        const upload = createSafeId<"pendingUpload">();
        const claimed = createSafeId<"pendingUpload">();
        const finished = createSafeId<"pendingUpload">();
        const fileName = "notes.txt";
        const bytes = new TextEncoder().encode("Document notes");
        const finalizedResult = {
          type: "entity_version",
          entityId: target.id,
          entityVersionId: version.id,
          versionNumber: version.versionNumber,
          fileId: Bun.randomUUIDv7(),
          fileName,
        } as const;
        const issuedAt = new Date("2026-04-04T10:00:00Z");
        const reservation = {
          ...scope,
          userId,
          purpose: "entity_version",
          purposeData: { type: "entity_version", entityId: target.id },
          createdAt: issuedAt,
          declaredName: fileName,
          declaredMime: PLAIN_TEXT_MIME_TYPE,
          declaredSize: bytes.length,
          declaredSha256: sha256Hex(bytes),
          expiresAt: uploadTimeline(issuedAt).finalizeDeadline,
        } as const;
        await scopedDb(async (tx) => {
          await tx.insert(pendingUploads).values([
            { ...reservation, id: upload },
            {
              ...reservation,
              id: claimed,
              status: "scanning",
              claimedAt: issuedAt,
              claimedByRequestId: "active-claim",
            },
            {
              ...reservation,
              id: finished,
              status: "finalized",
              finalizedAt: issuedAt,
              finalizedResult,
            },
          ]);
        });
        const abort = (uploadId: typeof upload) =>
          createTestHandlerContext<Parameters<typeof abortUpload.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/uploads/${workspaceId}/${uploadId}/abort`,
                { method: "POST" },
              ),
              "/v1/uploads/:workspaceId/:uploadId/abort",
            ),
            params: { workspaceId, uploadId },
          });
        const bucket = envBase.S3_BUCKET;
        const staged = [
          tmpUploadKey({ ...scope, uploadId: upload }),
          legacyTmpUploadKey(upload),
        ];
        const retained = [
          tmpUploadKey({ ...scope, uploadId: claimed }),
          createFileKey({
            ...scope,
            fileId: finalizedResult.fileId,
            mimeType: PLAIN_TEXT_MIME_TYPE,
          }),
        ];
        const keys = [...staged, ...retained];
        const objects = (names: string[]) =>
          new Map(names.map((key) => [`${bucket}/${key}`, bytes]));
        const store = startFakeS3();
        try {
          for (const key of keys) {
            store.put(bucket, key, bytes, PLAIN_TEXT_MIME_TYPE);
          }
          const snapshot = async () => ({
            ...(await read()),
            uploads: new Set(
              await scopedDb(
                async (tx) =>
                  await tx
                    .select({
                      id: pendingUploads.id,
                      status: pendingUploads.status,
                      claim: pendingUploads.claimedByRequestId,
                      terminal: isNotNull(pendingUploads.finalizedAt),
                      rejectReason: pendingUploads.rejectReason,
                      finalizedResult: pendingUploads.finalizedResult,
                    })
                    .from(pendingUploads)
                    .where(eq(pendingUploads.workspaceId, workspaceId)),
              ),
            ),
            objects: new Map(
              [...store.objects].map(([key, object]) => [key, object.bytes]),
            ),
            requests: store.requests.map(({ method, key }) => ({
              method,
              key,
            })),
          });
          const pending = {
            id: upload,
            status: "pending",
            claim: null,
            terminal: false,
            rejectReason: null,
            finalizedResult: null,
          };
          const others = [
            {
              ...pending,
              id: claimed,
              status: "scanning",
              claim: "active-claim",
            },
            {
              ...pending,
              id: finished,
              status: "finalized",
              terminal: true,
              finalizedResult,
            },
          ];
          const reason = "Aborted by client";
          const after = {
            ...before,
            uploads: new Set([
              {
                ...pending,
                status: "rejected",
                terminal: true,
                rejectReason: reason,
              },
              ...others,
            ]),
            objects: objects(retained),
            requests: staged.map((key) => ({ method: "DELETE", key })),
          };
          const success = { ok: true };
          deepStrictEqual(
            unwrapStatus(await abortUpload.handler(abort(finished))),
            {
              code: 409,
              value: {
                message: "Upload already finalized — use entity delete instead",
              },
            },
          );
          await verify({
            read: snapshot,
            before: {
              ...before,
              uploads: new Set([pending, ...others]),
              objects: objects(keys),
              requests: [],
            },
            refused: abort(claimed),
            refusal: {
              code: 409,
              response: {
                message: "Finalize already in progress for this upload",
              },
            },
            retry: abort(upload),
            success,
            after,
          });
          deepStrictEqual(await abortUpload.handler(abort(upload)), success);
          const finalize = createTestHandlerContext<
            Parameters<typeof finalizeUpload.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/uploads/${workspaceId}/${upload}/finalize`,
                { method: "POST" },
              ),
              "/v1/uploads/:workspaceId/:uploadId/finalize",
            ),
            params: { workspaceId, uploadId: upload },
          });
          deepStrictEqual(
            unwrapStatus(await finalizeUpload.handler(finalize)),
            { code: 422, value: { message: reason } },
          );
          deepStrictEqual(await snapshot(), after);
        } finally {
          store.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
