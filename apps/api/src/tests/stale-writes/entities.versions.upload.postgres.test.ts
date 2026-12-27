import { panic } from "better-result";
import { spyOn } from "bun:test";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual, strictEqual } from "node:assert";
import * as v from "valibot";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import { entities, entityVersions, fields, properties } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import upload from "@/api/handlers/entities/versions/upload";
import { readBody } from "@/api/http/input";
import { unwrapStatus } from "@/api/http/status";
import * as effects from "@/api/lib/analytics/capture";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import type { EntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

const ROUTE = "/v1/entities/:workspaceId/upload-version";
const FILE_NAME = "Payment terms.txt";
const ORIGINAL = "Payment due on receipt.";
const EXHIBIT = "Delivery note.";

type SaveOptions = { text: string; readAs: SafeId<"field"> };

type StoredFileOptions = { column: string; original: string };

/** A file of the workflow's document, in a file column of its own. */
const prepareFile = async (
  { context, organizationId, scopedDb, target, workspaceId }: EntityWorkflow,
  store: ReturnType<typeof startFakeS3>,
  { column, original }: StoredFileOptions,
) => {
  const propertyId = createSafeId<"property">();
  const openedFieldId = createSafeId<"field">();
  const fileId = allocateFileObject();
  const bytes = new TextEncoder().encode(original);
  await scopedDb(async (tx) => {
    await tx.insert(properties).values({
      id: propertyId,
      workspaceId,
      name: column,
      status: "fresh",
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
    });
    await tx.insert(fields).values({
      id: openedFieldId,
      workspaceId,
      propertyId,
      entityVersionId: target.currentVersionId,
      content: {
        type: "file",
        version: 1,
        id: fileId,
        fileName: FILE_NAME,
        mimeType: PLAIN_TEXT_MIME_TYPE,
        sizeBytes: bytes.length,
        sha256Hex: sha256Hex(bytes),
        encrypted: false,
        pdfFileId: null,
      },
    });
  });
  const keyOf = (id: string, mimeType: string) =>
    createFileKey({ organizationId, workspaceId, fileId: id, mimeType });
  store.put(
    envBase.S3_BUCKET,
    keyOf(fileId, PLAIN_TEXT_MIME_TYPE),
    bytes,
    PLAIN_TEXT_MIME_TYPE,
  );

  /** The save of someone who opened the file stored in `readAs`. */
  const save = async ({ text, readAs }: SaveOptions) => {
    const data = new FormData();
    data.set(
      "file",
      new File([text], FILE_NAME, { type: PLAIN_TEXT_MIME_TYPE }),
    );
    data.set("entityId", target.id);
    data.set("expectedFieldId", readAs);
    const request = new Request(
      `https://example.test/v1/entities/${workspaceId}/upload-version`,
      {
        method: "POST",
        body: data,
      },
    );
    return await upload.handler(
      createTestHandlerContext<Parameters<typeof upload.handler>[0]>({
        ...context(request, ROUTE),
        getWorkspaceAccess: async (id) =>
          id === workspaceId ? { id, status: "active" } : null,
        body: v.parse(
          upload.config.body,
          await readBody(request.clone(), "auto"),
        ),
      }),
    );
  };

  const read = async () => {
    const rows = await scopedDb(
      async (tx) =>
        await tx
          .select({
            versionId: entityVersions.id,
            currentVersionId: entities.currentVersionId,
            content: fields.content,
          })
          .from(entityVersions)
          .innerJoin(entities, eq(entities.id, entityVersions.entityId))
          .innerJoin(
            fields,
            and(
              eq(fields.entityVersionId, entityVersions.id),
              eq(fields.propertyId, propertyId),
            ),
          )
          .where(eq(entityVersions.entityId, target.id))
          .orderBy(entityVersions.versionNumber),
    );
    const versions = rows.map(({ content, versionId, currentVersionId }) => {
      const stored =
        content.type === "file"
          ? store.objects.get(
              `${envBase.S3_BUCKET}/${keyOf(content.id, content.mimeType)}`,
            )
          : undefined;
      return {
        text: new TextDecoder().decode(
          stored?.bytes ?? panic("A stored version must resolve to its bytes"),
        ),
        isCurrent: versionId === currentVersionId,
      };
    });
    return {
      texts: versions.map(({ text }) => text),
      current: versions.find(({ isCurrent }) => isCurrent)?.text,
    };
  };

  const currentFieldId = async () =>
    (
      await scopedDb(
        async (tx) =>
          await tx
            .select({ id: fields.id })
            .from(fields)
            .innerJoin(
              entities,
              eq(entities.currentVersionId, fields.entityVersionId),
            )
            .where(
              and(
                eq(entities.id, target.id),
                eq(fields.propertyId, propertyId),
              ),
            ),
      )
    ).at(0)?.id ?? panic("The document has no current file");

  return { currentFieldId, read, save };
};

testRefusesStaleWrite(
  upload,
  "a text saved over a file someone else saved meanwhile",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (workflow) => {
      const store = startFakeS3();
      // The stored versions are read before downstream workers run.
      const workers = spyOn(effects, "detached").mockImplementation(
        () => undefined,
      );
      try {
        const { currentFieldId, read, save } = await prepareFile(
          workflow,
          store,
          {
            column: "Document",
            original: ORIGINAL,
          },
        );
        // Its column is the newer one, so the document's own file stays first.
        const exhibit = await prepareFile(workflow, store, {
          column: "Exhibit",
          original: EXHIBIT,
        });
        await verify({
          read,
          countWrites: async () => (await read()).texts.length,
          open: currentFieldId,
          write: async (text, readAs) => await save({ text, readAs }),
        });

        // A save whose answer was lost is sent again as it was.
        const readAs = await currentFieldId();
        await save({ text: "Sent twice", readAs });
        const saved = await read();
        const repeated = unwrapStatus(
          await save({ text: "Sent twice", readAs }),
        );
        strictEqual(repeated.code, undefined, JSON.stringify(repeated));
        deepStrictEqual(await read(), saved);
        strictEqual(saved.current, "Sent twice");
        deepStrictEqual(saved.texts.slice(0, 3), [
          ORIGINAL,
          "first save",
          "fresh save",
        ]);

        // Two people edit the document's two files, both opened before either
        // saves: each save replaces its own file and leaves the other.
        const openedDocument = await currentFieldId();
        const openedExhibit = await exhibit.currentFieldId();
        const landed = [
          await save({ text: "Beside the exhibit", readAs: openedDocument }),
          await exhibit.save({
            text: "Delivery note, signed.",
            readAs: openedExhibit,
          }),
        ].map((answer) => unwrapStatus(answer));
        deepStrictEqual(
          landed.map(({ code }) => code),
          [undefined, undefined],
          JSON.stringify(landed),
        );
        strictEqual((await exhibit.read()).current, "Delivery note, signed.");
        strictEqual((await read()).current, "Beside the exhibit");
      } finally {
        workers.mockRestore();
        store.stop();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
