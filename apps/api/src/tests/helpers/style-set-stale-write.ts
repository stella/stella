import { panic } from "better-result";
import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { auditLogs, styleSets } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import * as cleanup from "@/api/lib/style-set-package-cleanup-queue";
import { buildStyleSetKey } from "@/api/lib/style-sets";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import type { EntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

type StyleSetFixture = {
  id: SafeId<"styleSet">;
  context: EntityWorkflow["context"];
  read: () => Promise<{ name: string; s3Key: string; updatedAt: Date }>;
  countWrites: () => Promise<number>;
  open: () => Promise<string>;
  /** Drops the claim on the previous package, as its cleanup worker does. */
  finishCleanup: () => Promise<void>;
};

/** One stored style set, for the stale-write proofs of its replacements. */
export const withStoredStyleSet = async (
  databaseUrl: string,
  original: Uint8Array,
  run: (fixture: StyleSetFixture) => Promise<void>,
) =>
  await withEntityWorkflow(
    databaseUrl,
    async ({ database: db, organizationId, userId, context }) => {
      const id = createSafeId<"styleSet">();
      const s3Key = buildStyleSetKey({ organizationId, styleSetId: id });
      await db.insert(styleSets).values({
        id,
        organizationId,
        name: "Contract",
        fileName: "Contract.docx",
        createdBy: userId,
        s3Key,
        sizeBytes: original.byteLength,
      });
      const read = async () =>
        (
          await db
            .select({
              name: styleSets.name,
              s3Key: styleSets.s3Key,
              updatedAt: styleSets.updatedAt,
            })
            .from(styleSets)
            .where(eq(styleSets.id, id))
        ).at(0) ?? panic("Missing style set");
      const storage = startFakeS3();
      const enqueue = spyOn(
        cleanup,
        "enqueueStyleSetPackageCleanup",
      ).mockImplementation(
        committedEnqueue("enqueueStyleSetPackageCleanup", async () => {
          await Promise.resolve();
        }),
      );
      try {
        storage.put(envBase.S3_BUCKET, s3Key, original, DOCX_MIME_TYPE);
        await run({
          id,
          context,
          read,
          countWrites: async () =>
            await db.$count(auditLogs, eq(auditLogs.resourceId, id)),
          open: async () => (await read()).updatedAt.toISOString(),
          finishCleanup: async () => {
            await db
              .update(styleSets)
              .set({ cleanupS3Key: null })
              .where(eq(styleSets.id, id));
          },
        });
      } finally {
        enqueue.mockRestore();
        storage.stop();
      }
    },
  );
