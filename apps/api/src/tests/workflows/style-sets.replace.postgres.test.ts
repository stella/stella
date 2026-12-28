import { panic } from "better-result";
import { setSystemTime, spyOn } from "bun:test";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core/server";

import { styleSets } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import replace from "@/api/handlers/style-sets/replace";
import rename from "@/api/handlers/style-sets/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import * as cleanup from "@/api/lib/style-set-package-cleanup-queue";
import { buildStyleSetKey, styleSetColumns } from "@/api/lib/style-sets";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  replace,
  "replacing a style package retains the previous bytes for cleanup and a competing rename sees the new package",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, organizationId, actorUserId, context, events, pending }) => {
        const id = createSafeId<"styleSet">();
        const originalKey = buildStyleSetKey({
          organizationId,
          styleSetId: id,
        });
        const original = await createDocx(
          createEmptyDocument({ initialText: "Previous package" }),
        );
        const text = "Source contract paragraph";
        const bytes = await createDocx(
          createEmptyDocument({
            initialText: text,
            preset: createStellaStyleDocumentPreset(),
          }),
        );
        const styleSource = new File([bytes], "Agreement.docx", {
          type: DOCX_MIME_TYPE,
        });
        const createdAt = new Date("2026-01-02T09:00:00Z");
        const updatedAt = new Date("2026-01-02T10:00:00Z");
        const renamedAt = new Date(updatedAt.getTime() + 1);
        const name = "Contract";
        const initial = {
          id,
          name,
          fileName: "Contract.docx",
          createdAt,
          updatedAt: createdAt,
        };
        await db.insert(styleSets).values({
          ...initial,
          organizationId,
          createdBy: actorUserId,
          s3Key: originalKey,
          sizeBytes: original.byteLength,
        });
        const url = `https://example.test/v1/style-sets/${id}`;
        const compete = async () =>
          await rename.handler(
            createTestHandlerContext<Parameters<typeof rename.handler>[0]>({
              ...context(
                "owner",
                undefined,
                new Request(url, { method: "POST" }),
              ),
              params: { styleSetId: id },
              body: v.parse(rename.config.body, { name: "Lease" }),
            }),
          );
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof replace.handler>[0]>({
            ...context(
              role,
              role === "owner" ? compete : undefined,
              new Request(`${url}/source`, { method: "POST" }),
            ),
            params: { styleSetId: id },
            body: v.parse(replace.config.body, {
              expectedUpdatedAt: createdAt.toISOString(),
              styleSource,
            }),
          });
        const storage = startFakeS3();
        const bucket = envBase.S3_BUCKET;
        // Observe the two cleanup handoffs without dispatching a background worker.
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
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.STYLE_SET,
          resourceId: id,
          userId: actorUserId,
        };
        const current = async () =>
          (
            await db
              .select({
                ...styleSetColumns,
                s3Key: styleSets.s3Key,
                cleanupS3Key: styleSets.cleanupS3Key,
                scanState: styleSets.scanState,
                updatedBy: styleSets.updatedBy,
              })
              .from(styleSets)
              .where(
                and(
                  eq(styleSets.id, id),
                  eq(styleSets.organizationId, organizationId),
                ),
              )
          ).at(0) ?? panic("Missing style package");
        const read = async () => {
          const audits = await events();
          const { s3Key, sizeBytes, ...row } = await current();
          const saved =
            storage.objects.get(`${bucket}/${s3Key}`) ??
            panic("Missing stored DOCX");
          deepStrictEqual(saved.bytes.byteLength, sizeBytes);
          deepStrictEqual(
            storage.objects.get(`${bucket}/${originalKey}`)?.bytes,
            new Uint8Array(original),
          );
          return {
            audits,
            row,
            original: s3Key === originalKey,
            count: storage.objects.size,
            handoffs: accepted.map((job) => ({
              ...job,
              s3Key: job.s3Key === s3Key ? "current" : job.s3Key,
            })),
          };
        };
        try {
          storage.put(
            bucket,
            originalKey,
            new Uint8Array(original),
            DOCX_MIME_TYPE,
          );
          setSystemTime(updatedAt);
          await verify({
            read,
            before: {
              audits: [],
              row: {
                ...initial,
                cleanupS3Key: null,
                scanState: "unscanned",
                updatedBy: null,
              },
              original: true,
              count: 1,
              handoffs: [],
            },
            refused: input("intern"),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: input("owner"),
            success: { id, name, updatedAt },
            after: {
              audits: [event, event],
              row: {
                ...initial,
                name: "Lease",
                fileName: "Lease.docx",
                updatedAt: renamedAt,
                updatedBy: actorUserId,
                cleanupS3Key: originalKey,
                scanState: "scanned",
              },
              original: false,
              count: 2,
              handoffs: [
                {
                  s3Key: "current",
                  styleSetId: id,
                  delayMs: cleanup.STYLE_SET_PACKAGE_ABANDON_DELAY_MS,
                },
                { s3Key: originalKey, styleSetId: id },
              ],
            },
          });
          const { s3Key, sizeBytes } = await current();
          deepStrictEqual(await Promise.all(pending), [
            {
              id,
              name: "Lease",
              fileName: "Lease.docx",
              createdAt,
              updatedAt: renamedAt,
              sizeBytes,
            },
          ]);
          const key = `${bucket}/${s3Key}`;
          deepStrictEqual(storage.versions.get(key), 1);
          const archive = await ZipArchive.read(
            storage.objects.get(key)?.bytes ??
              panic("Missing replacement bytes"),
          );
          const body = await archive.entry("word/document.xml")?.text();
          ok(body && !body.includes(text));
          ok(
            (await archive.entry("word/styles.xml")?.text())?.includes(
              'w:styleId="BodyText"',
            ),
          );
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
