import { panic } from "better-result";
import { setSystemTime, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { styleSets } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import openEditor from "@/api/handlers/style-sets/editor/get";
import update from "@/api/handlers/style-sets/from-editor/update";
import rename from "@/api/handlers/style-sets/update";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import {
  createStellaStyleEditorPreset,
  createStyleSetEditorBuffer,
} from "@/api/lib/style-set-editor";
import { styleSetEditorSettingsSchema } from "@/api/lib/style-set-editor-contract";
import * as cleanup from "@/api/lib/style-set-package-cleanup-queue";
import { buildStyleSetKey } from "@/api/lib/style-sets";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "an editor opened before a rename must reload before saving the DOCX even in the same millisecond",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, organizationId, actorUserId, context, events, pending }) => {
        const id = createSafeId<"styleSet">();
        const params = { styleSetId: id };
        const url = `https://example.test/v1/style-sets/${id}`;
        const editorUrl = `${url}/editor`;
        const start = new Date("2026-01-02T09:00:00Z");
        const renamed = new Date(start.getTime() + 1);
        const saved = new Date(start.getTime() + 2);
        const initial = "Contract";
        const name = "Lease";
        const { preset, settings } = createStellaStyleEditorPreset();
        const original = await createStyleSetEditorBuffer(
          preset,
          initial,
          settings,
        );
        const s3Key = buildStyleSetKey({ organizationId, styleSetId: id });
        await db.insert(styleSets).values({
          id,
          organizationId,
          name: initial,
          fileName: "Contract.docx",
          createdBy: actorUserId,
          createdAt: start,
          updatedAt: start,
          s3Key,
          sizeBytes: original.byteLength,
        });
        const edit = (revision: Date, title: string) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...context(
              "owner",
              undefined,
              new Request(editorUrl, { method: "POST" }),
            ),
            params,
            body: v.parse(update.config.body, {
              name: title,
              expectedUpdatedAt: revision.toISOString(),
              settings: {
                ...settings,
                body: { ...settings.body, fontSizePt: 17 },
              },
            }),
          });
        const storage = startFakeS3();
        const accepted: Parameters<
          typeof cleanup.enqueueStyleSetPackageCleanup
        >[0][] = [];
        const enqueue = spyOn(
          cleanup,
          "enqueueStyleSetPackageCleanup",
        ).mockImplementation(
          committedEnqueue("enqueueStyleSetPackageCleanup", async (job) => {
            accepted.push(job);
            await Promise.resolve();
          }),
        );
        const event = {
          userId: actorUserId,
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.STYLE_SET,
          resourceId: id,
        };
        const refusal = {
          code: 409,
          response: {
            code: VERSION_CONFLICT_ERROR_CODE,
            message:
              "Style set changed while it was being edited; reload and try again",
          },
        };
        const read = async () => {
          const audits = await events();
          const [row] = await db
            .select({
              name: styleSets.name,
              updatedAt: styleSets.updatedAt,
              s3Key: styleSets.s3Key,
              cleanup: styleSets.cleanupS3Key,
            })
            .from(styleSets)
            .where(eq(styleSets.id, id));
          if (!row) {
            return panic("Missing style set");
          }
          const opened = await openEditor.handler(
            createTestHandlerContext<Parameters<typeof openEditor.handler>[0]>({
              ...context("owner", undefined, new Request(editorUrl)),
              params,
            }),
          );
          const editor = v.parse(
            v.object({
              name: v.string(),
              updatedAt: v.date(),
              settings: styleSetEditorSettingsSchema,
            }),
            opened,
          );
          return {
            audits,
            name: row.name,
            updatedAt: row.updatedAt,
            original: row.s3Key === s3Key,
            cleanup: row.cleanup,
            packages: storage.objects.size,
            editor: {
              name: editor.name,
              updatedAt: editor.updatedAt,
              fontSizePt: editor.settings.body.fontSizePt,
            },
          };
        };
        try {
          storage.put(
            envBase.S3_BUCKET,
            s3Key,
            new Uint8Array(original),
            DOCX_MIME_TYPE,
          );
          setSystemTime(start);
          const opened = (await read()).editor;
          deepStrictEqual(opened.updatedAt, start);
          const stale = () => edit(opened.updatedAt, opened.name);
          await rename.handler(
            createTestHandlerContext<Parameters<typeof rename.handler>[0]>({
              ...context(
                "owner",
                async () => await update.handler(stale()),
                new Request(url, { method: "POST" }),
              ),
              params,
              body: v.parse(rename.config.body, { name }),
            }),
          );
          const [competing] = await Promise.all(pending);
          deepStrictEqual(unwrapStatus(competing), {
            code: refusal.code,
            value: refusal.response,
          });
          const refreshed = (await read()).editor;
          await verify({
            read,
            before: {
              audits: [event],
              name,
              updatedAt: renamed,
              original: true,
              cleanup: null,
              packages: 1,
              editor: {
                name,
                updatedAt: renamed,
                fontSizePt: settings.body.fontSizePt,
              },
            },
            refused: stale(),
            refusal,
            retry: edit(refreshed.updatedAt, refreshed.name),
            success: { id, name, updatedAt: saved },
            after: {
              audits: [event, event],
              name,
              updatedAt: saved,
              original: false,
              cleanup: s3Key,
              packages: 2,
              editor: { name, updatedAt: saved, fontSizePt: 17 },
            },
          });
          // Every handoff the writes attempted came after their commit.
          deepStrictEqual(
            enqueue.mock.calls.map(([job]) => job),
            accepted,
          );
          deepStrictEqual(accepted.length > 0, true);
          // A cleanup worker clearing the old package must not invalidate the receipt.
          const [cleaned] = await db
            .update(styleSets)
            .set({ cleanupS3Key: null })
            .where(eq(styleSets.id, id))
            .returning({ updatedAt: styleSets.updatedAt });
          deepStrictEqual(cleaned?.updatedAt, saved);
        } finally {
          setSystemTime();
          enqueue.mockRestore();
          storage.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
