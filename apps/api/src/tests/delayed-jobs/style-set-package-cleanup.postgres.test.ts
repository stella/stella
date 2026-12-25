import { panic } from "better-result";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core/server";
import { waitForExternalState } from "@stll/property-testing/external-state";

import { styleSets } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import replace from "@/api/handlers/style-sets/replace";
import { createSafeId } from "@/api/lib/branded-types";
import {
  enqueueStyleSetPackageCleanup,
  initStyleSetPackageCleanupWorker,
  STYLE_SET_PACKAGE_CLEANUP_DELAY_MS,
} from "@/api/lib/style-set-package-cleanup-queue";
import { buildStyleSetKey } from "@/api/lib/style-sets";
import { withBillingWorkflow } from "@/api/tests/helpers/billing-workflow";
import { testDelayedJob } from "@/api/tests/helpers/delayed-job";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";

// Covers a cold worker, not a retry of the job.
const WORKER_TIMEOUT_MS = 20_000;

testDelayedJob(
  "style-set-package-cleanup",
  "a replaced style package stays while a download may use it and goes afterwards",
  initStyleSetPackageCleanupWorker,
  async (workerAt, databaseUrl) => {
    await withBillingWorkflow(
      databaseUrl,
      "vat-rates",
      async ({ db, context, organizationId, userId }) => {
        const storage = startFakeS3();
        const styleSetId = createSafeId<"styleSet">();
        const [replacedKey, unclaimedKey] = [
          buildStyleSetKey({ organizationId, styleSetId }),
          buildStyleSetKey({ organizationId, styleSetId }),
        ];
        const isStored = (key: string) =>
          storage.objects.has(`${envBase.S3_BUCKET}/${key}`);
        const store = (key: string) =>
          storage.put(
            envBase.S3_BUCKET,
            key,
            new Uint8Array([1]),
            DOCX_MIME_TYPE,
          );
        const readRow = async () =>
          (
            await db
              .select({
                s3Key: styleSets.s3Key,
                cleanupS3Key: styleSets.cleanupS3Key,
              })
              .from(styleSets)
              .where(eq(styleSets.id, styleSetId))
          ).at(0) ?? panic("The style set is gone");
        try {
          store(replacedKey);
          await db.insert(styleSets).values({
            id: styleSetId,
            organizationId,
            createdBy: userId,
            name: "Contract",
            fileName: "Contract.docx",
            s3Key: replacedKey,
            sizeBytes: 1,
          });
          const styleSource = new File(
            [
              await createDocx(
                createEmptyDocument({
                  preset: createStellaStyleDocumentPreset(),
                }),
              ),
            ],
            "Agreement.docx",
            { type: DOCX_MIME_TYPE },
          );
          await replace.handler(
            createTestHandlerContext<Parameters<typeof replace.handler>[0]>({
              ...context("POST", "owner"),
              params: { styleSetId },
              body: v.parse(replace.config.body, { styleSource }),
            }),
          );
          const { s3Key: currentKey, cleanupS3Key } = await readRow();
          deepStrictEqual(cleanupS3Key, replacedKey);

          await workerAt("before", async () => {
            // A package that is due at once shows the worker has looked.
            store(unclaimedKey);
            await enqueueStyleSetPackageCleanup({
              s3Key: unclaimedKey,
              styleSetId,
              delayMs: 0,
            });
            await waitForExternalState({
              description: "the worker erased the package due at once",
              read: () => !isStored(unclaimedKey),
              timeoutMs: WORKER_TIMEOUT_MS,
            });
          });
          deepStrictEqual(
            [isStored(replacedKey), isStored(currentKey), await readRow()],
            [true, true, { s3Key: currentKey, cleanupS3Key: replacedKey }],
          );

          await workerAt("after", async () => {
            await waitForExternalState({
              description: "the style set owes no cleanup any more",
              read: async () => (await readRow()).cleanupS3Key === null,
              timeoutMs: WORKER_TIMEOUT_MS,
            });
          });
          deepStrictEqual(
            [isStored(replacedKey), isStored(currentKey), await readRow()],
            [false, true, { s3Key: currentKey, cleanupS3Key: null }],
          );
        } finally {
          storage.stop();
        }
      },
    );
  },
  STYLE_SET_PACKAGE_CLEANUP_DELAY_MS,
  "STELLA_RUN_POSTGRES_TESTS",
);
