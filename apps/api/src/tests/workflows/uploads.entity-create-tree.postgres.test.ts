import { eq } from "drizzle-orm";
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import * as v from "valibot";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import { entities, pendingUploads, properties } from "@/api/db/schema";
import reserveTree from "@/api/handlers/uploads/entity-create-tree";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  testPostgresWriteWorkflow,
  verifyStoredResponse,
} from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  reserveTree,
  "a dropped folder sent twice is stored once, and its repeated answer names the folders without their upload addresses",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ context, workspaceId, scopedDb, target, sibling }) => {
        const propertyId = createSafeId<"property">();
        await scopedDb(async (tx) => {
          await tx.insert(properties).values({
            id: propertyId,
            workspaceId,
            name: "Documents",
            status: "fresh",
            content: { version: 1, type: "file" },
            tool: { version: 1, type: "manual-input" },
          });
        });
        const input = (
          body: v.InferInput<typeof reserveTree.config.body>,
          key?: string,
        ) =>
          createTestHandlerContext<Parameters<typeof reserveTree.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/uploads/${workspaceId}/entity-create/tree`,
                {
                  method: "POST",
                  ...(key !== undefined && {
                    headers: { "Idempotency-Key": key },
                  }),
                },
              ),
              "/v1/uploads/:workspaceId/entity-create/tree",
            ),
            params: { workspaceId },
            body: v.parse(reserveTree.config.body, body),
          });
        const folders = async () =>
          await scopedDb(
            async (tx) =>
              await tx
                .select({
                  id: entities.id,
                  name: entities.name,
                  parentId: entities.parentId,
                })
                .from(entities)
                .where(eq(entities.kind, "folder")),
          );
        const uploads = async () =>
          await scopedDb(
            async (tx) =>
              await tx
                .select({ id: pendingUploads.id })
                .from(pendingUploads)
                .where(eq(pendingUploads.workspaceId, workspaceId)),
          );
        const samples = { key: "0", name: "Samples" };
        const store = startFakeS3();
        try {
          await verify({
            read: folders,
            before: [],
            refused: input({
              directories: [{ ...samples, parentKey: "missing" }],
              files: [],
            }),
            refusal: {
              code: 400,
              response: {
                message: "Directory parent must precede child in upload plan",
              },
            },
            retry: () => input({ directories: [samples], files: [] }),
            replay: "stored-response",
            seededIds: [target.id, sibling.id],
            createdResponse: {
              idKey: "entityId",
              idIn: "directories",
              expected: (entityId) => ({
                directories: [{ key: samples.key, entityId }],
                files: [],
              }),
            },
            created: (id) => [{ id, name: "Samples", parentId: null }],
          });

          const bytes = new TextEncoder().encode("Lease");
          const key = Bun.randomUUIDv7();
          const send = async () =>
            await reserveTree.handler(
              input(
                {
                  propertyId,
                  directories: [
                    { key: "0", name: "Leases" },
                    { key: "1", parentKey: "0", name: "Signed" },
                  ],
                  files: [
                    {
                      key: "0",
                      parentKey: "1",
                      name: "lease.txt",
                      mimeType: PLAIN_TEXT_MIME_TYPE,
                      size: bytes.byteLength,
                      sha256Hex: sha256Hex(bytes),
                    },
                  ],
                },
                key,
              ),
            );
          const first = await send();
          ok("directories" in first);
          const [file] = first.files;
          ok(file);
          strictEqual(file.parentId, first.directories.at(1)?.entityId);
          const stored = {
            folders: await folders(),
            uploads: await uploads(),
          };
          deepStrictEqual(stored.uploads, [{ id: file.uploadId }]);
          strictEqual(stored.folders.length, 3);
          await verifyStoredResponse(await send(), {
            value: { directories: first.directories, files: [] },
          });
          deepStrictEqual(
            { folders: await folders(), uploads: await uploads() },
            stored,
          );
        } finally {
          store.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
