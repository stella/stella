import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { once } from "node:events";
import { createServer } from "node:http";

import { DOCUMENT_PROPERTIES_MAX_BYTES } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { rejectionOf } from "@stll/property-testing/rejection";
import { deferred, settledWithin, useFakeTimers } from "@stll/test-kit";

import { rootDb } from "@/api/db/root";
import {
  auditLogs,
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { hashDesktopEditSessionToken } from "@/api/lib/desktop-edit-sessions";
import { createFileKey } from "@/api/lib/files/utils";
import {
  configureS3ForTesting,
  getFreshAbortableS3,
  resetS3ForTesting,
  S3ObjectBudgetError,
} from "@/api/lib/s3";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  responseByteFile,
  responseByteStream,
} from "@/api/tests/helpers/response-byte-stream";
import { storedDocumentConsumerFixture } from "@/api/tests/helpers/stored-document-consumer";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import { updateDocumentProperties } from "./update-document-properties";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const agreementDocx = async () => {
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.set(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Agreement</w:t></w:r></w:p></w:body></w:document>',
  );
  zip.set(
    "docProps/core.xml",
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Original title</dc:title></cp:coreProperties>',
  );
  return new Uint8Array(await zip.generate());
};

describe.skipIf(!enabled)("document property writes bound source reads", () => {
  let fixture: ReturnType<typeof storedDocumentConsumerFixture>;
  beforeEach(async () => {
    fixture = storedDocumentConsumerFixture();
    await fixture.seed();
  });
  afterEach(async () => await fixture.dispose());

  test.each([
    "oversized",
    "undeclared",
    "invalid-archive",
    "deadline",
  ] as const)(
    "%s source leaves the current version and audit trail unchanged",
    async (fault) => {
      const source = await fixture.addDocument({
        fileName: "document.docx",
        mimeType: DOCX_MIME_TYPE,
      });
      using bodyFile = responseByteFile(DOCUMENT_PROPERTIES_MAX_BYTES + 1);
      const store = startFakeS3({
        readResponse: ({ object, headers }) => {
          if (fault === "oversized") {
            return new Response(bodyFile.body, {
              headers: {
                ...headers,
                "content-length": String(DOCUMENT_PROPERTIES_MAX_BYTES + 1),
              },
            });
          }
          if (fault === "undeclared") {
            const undeclared = new Headers(headers);
            undeclared.delete("content-length");
            return new Response(
              responseByteStream(DOCUMENT_PROPERTIES_MAX_BYTES + 1).body,
              { headers: undeclared },
            );
          }
          return new Response(object.bytes, { headers });
        },
      });
      store.put(
        envBase.S3_BUCKET,
        source.key,
        "not an archive",
        DOCX_MIME_TYPE,
      );
      const hold =
        fault === "deadline"
          ? store.holdNext({ method: "GET", keyIncludes: source.key })
          : null;
      const input = {
        fieldId: source.fieldId,
        organizationId: fixture.organizationId,
        workspaceId: fixture.workspaceId,
        userId: fixture.userId,
        safeDb: fixture.safeDb,
        scopedDb: fixture.scopedDb,
        recordAuditEvent: fixture.recordAuditEvent,
        values: { title: "Revised title" },
      };
      try {
        if (fault === "invalid-archive") {
          const response = await updateDocumentProperties(input);
          expect(response).toBeInstanceOf(HttpStatusResponse);
          if (response instanceof HttpStatusResponse) {
            expect(response.code).toBe(422);
          }
        } else if (hold !== null) {
          using _timers = useFakeTimers();
          const failure = rejectionOf(updateDocumentProperties(input));
          await hold.reached;
          await jest.advanceTimersByTimeAsync(30_000);
          expect(await failure).toMatchObject({
            _tag: "TimeoutError",
            timeoutMs: 30_000,
          });
        } else {
          const error = await rejectionOf(updateDocumentProperties(input));
          if (fault === "oversized") {
            expect(error).toBeInstanceOf(S3ObjectBudgetError);
          } else {
            expect(error).toMatchObject({
              _tag: "S3ObjectReadError",
              message: expect.stringContaining("declared no usable length"),
            });
          }
        }
        expect(
          await rootDb
            .select({ currentVersionId: entities.currentVersionId })
            .from(entities)
            .where(eq(entities.id, source.entityId)),
        ).toEqual([{ currentVersionId: source.entityVersionId }]);
        expect(
          await rootDb
            .select({ id: entityVersions.id })
            .from(entityVersions)
            .where(eq(entityVersions.entityId, source.entityId)),
        ).toEqual([{ id: source.entityVersionId }]);
        expect(store.requests.filter(({ method }) => method === "PUT")).toEqual(
          [],
        );
        expect(
          await rootDb
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, fixture.organizationId)),
        ).toEqual([]);
      } finally {
        hold?.release();
        store.stop();
      }
    },
  );

  test("the storage deadline cancels an SDK body after headers have arrived", async () => {
    const source = await fixture.addDocument({
      fileName: "stalled.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    const headersReceived = deferred<{
      status: number | undefined;
      length: unknown;
    }>();
    const bodyCancelled = deferred<undefined>();
    const requests: { method: string | undefined; path: string }[] = [];
    // A framed HTTP response retains Content-Length while its body stalls;
    // Bun's streaming Response deliberately removes that header.
    const server = createServer((request, response) => {
      requests.push({
        method: request.method,
        path: new URL(request.url ?? "/", "http://127.0.0.1").pathname,
      });
      response.on("close", () => bodyCancelled.resolve(undefined));
      response.writeHead(200, {
        "content-length": "13",
        "content-type": DOCX_MIME_TYPE,
      });
      response.write(new Uint8Array([1]));
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      await server[Symbol.asyncDispose]();
      throw new Error("Expected a loopback TCP listener");
    }
    configureS3ForTesting({ endpoint: `http://127.0.0.1:${address.port}` });
    const client = await getFreshAbortableS3();
    const middlewareName = "observeDocumentBodyHeaders";
    // Mark real SDK header completion before advancing the storage deadline.
    client.middlewareStack.add(
      (handleRequest) => async (args) => {
        const result = await handleRequest(args);
        headersReceived.resolve({
          status: result.output?.$metadata.httpStatusCode,
          length:
            result.output !== undefined && "ContentLength" in result.output
              ? result.output.ContentLength
              : undefined,
        });
        return result;
      },
      { step: "deserialize", priority: "high", name: middlewareName },
    );
    try {
      {
        using _timers = useFakeTimers();
        const state = { settled: false };
        const failure = rejectionOf(
          updateDocumentProperties({
            fieldId: source.fieldId,
            organizationId: fixture.organizationId,
            workspaceId: fixture.workspaceId,
            userId: fixture.userId,
            safeDb: fixture.safeDb,
            scopedDb: fixture.scopedDb,
            recordAuditEvent: fixture.recordAuditEvent,
            values: { title: "Revised title" },
          }),
        ).then((error) => {
          state.settled = true;
          return error;
        });
        expect(await headersReceived.promise).toEqual({
          status: 200,
          length: 13,
        });
        await jest.advanceTimersByTimeAsync(29_999);
        expect(state.settled).toBe(false);
        expect(bodyCancelled.settled()).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(await failure).toMatchObject({
          _tag: "TimeoutError",
          timeoutMs: 30_000,
        });
      }
      await settledWithin(bodyCancelled.promise, {
        description: "the SDK closing the unfinished response body",
        timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      });
      expect(
        await rootDb
          .select({ currentVersionId: entities.currentVersionId })
          .from(entities)
          .where(eq(entities.id, source.entityId)),
      ).toEqual([{ currentVersionId: source.entityVersionId }]);
      expect(
        await rootDb
          .select({ id: entityVersions.id })
          .from(entityVersions)
          .where(eq(entityVersions.entityId, source.entityId)),
      ).toEqual([{ id: source.entityVersionId }]);
      expect(requests).toEqual([
        { method: "GET", path: `/${envBase.S3_BUCKET}/${source.key}` },
      ]);
      expect(
        await rootDb
          .select()
          .from(auditLogs)
          .where(eq(auditLogs.organizationId, fixture.organizationId)),
      ).toEqual([]);
    } finally {
      client.middlewareStack.remove(middlewareName);
      resetS3ForTesting();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    }
  });

  test("a property edit waits for the browser draft and can be retried after editing ends", async () => {
    const source = await fixture.addDocument({
      fileName: "document.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    const store = startFakeS3();
    try {
      store.put(
        envBase.S3_BUCKET,
        source.key,
        await agreementDocx(),
        DOCX_MIME_TYPE,
      );
      const [field] = await rootDb
        .select({ propertyId: fields.propertyId })
        .from(fields)
        .where(eq(fields.id, source.fieldId));
      if (!field) {
        throw new Error("Missing file field");
      }
      const id = createSafeId<"desktopEditSession">();
      await rootDb.insert(desktopEditSessions).values({
        id,
        workspaceId: fixture.workspaceId,
        entityId: source.entityId,
        propertyId: field.propertyId,
        baseVersionId: source.entityVersionId,
        createdBy: fixture.userId,
        fileType: "docx",
        fileName: "document.docx",
        checkpointFileId: createSafeId<"userFile">(),
        sessionTokenHash: hashDesktopEditSessionToken(id),
        onExpiry: "finalize",
        tokenExpiresAt: sql`now() + interval '1 minute'`,
      });
      const save = async () =>
        await updateDocumentProperties({
          fieldId: source.fieldId,
          organizationId: fixture.organizationId,
          workspaceId: fixture.workspaceId,
          userId: fixture.userId,
          safeDb: fixture.safeDb,
          scopedDb: fixture.scopedDb,
          recordAuditEvent: fixture.recordAuditEvent,
          values: { title: "Example" },
        });
      expect(await save()).toMatchObject({ code: 409 });
      expect(
        await rootDb
          .select({ current: entities.currentVersionId })
          .from(entities)
          .where(eq(entities.id, source.entityId)),
      ).toEqual([{ current: source.entityVersionId }]);
      await rootDb
        .delete(desktopEditSessions)
        .where(eq(desktopEditSessions.id, id));
      expect(await save()).toMatchObject({ versionNumber: 2 });
    } finally {
      store.stop();
    }
  });
  test("an edit that read an older version is refused and leaves the newer version as it was", async () => {
    const source = await fixture.addDocument({
      fileName: "document.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    const store = startFakeS3();
    store.put(
      envBase.S3_BUCKET,
      source.key,
      await agreementDocx(),
      DOCX_MIME_TYPE,
    );
    const saveTitle = async (title: string) =>
      await updateDocumentProperties({
        fieldId: source.fieldId,
        organizationId: fixture.organizationId,
        workspaceId: fixture.workspaceId,
        userId: fixture.userId,
        safeDb: fixture.safeDb,
        scopedDb: fixture.scopedDb,
        recordAuditEvent: fixture.recordAuditEvent,
        values: { title },
      });
    const storedState = async () => ({
      entity: await rootDb
        .select({ currentVersionId: entities.currentVersionId })
        .from(entities)
        .where(eq(entities.id, source.entityId)),
      files: await rootDb
        .select({
          versionId: entityVersions.id,
          fieldId: fields.id,
          content: fields.content,
        })
        .from(entityVersions)
        .innerJoin(fields, eq(fields.entityVersionId, entityVersions.id))
        .where(eq(entityVersions.entityId, source.entityId))
        .orderBy(entityVersions.versionNumber, fields.id),
    });
    const slowRead = store.holdNext({ method: "GET", keyIncludes: source.key });
    try {
      const slow = saveTitle("Slow title");
      await slowRead.reached;
      const newer = await saveTitle("Newer title");
      if (newer instanceof HttpStatusResponse) {
        throw new TypeError(`Unexpected status ${newer.code}`);
      }
      const before = await storedState();
      expect(before.entity).toEqual([
        { currentVersionId: newer.entityVersionId },
      ]);

      slowRead.release();
      const refused = await slow;

      expect(refused).toBeInstanceOf(HttpStatusResponse);
      expect(refused).toMatchObject({ code: 422 });
      expect(await storedState()).toEqual(before);
    } finally {
      slowRead.release();
      store.stop();
    }
  });

  test("a bounded OOXML source still publishes the authored properties as a new audited version", async () => {
    const source = await fixture.addDocument({
      fileName: "document.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    const [sourceFile] = await rootDb
      .select({ content: fields.content })
      .from(fields)
      .where(eq(fields.id, source.fieldId));
    if (sourceFile?.content.type !== "file") {
      throw new Error("Missing source file");
    }
    const scanWarnings = ["Contains macros"];
    await rootDb
      .update(fields)
      .set({ content: { ...sourceFile.content, scanWarnings } })
      .where(eq(fields.id, source.fieldId));
    const original = await agreementDocx();
    const store = startFakeS3();
    store.put(envBase.S3_BUCKET, source.key, original, DOCX_MIME_TYPE);
    try {
      const result = await updateDocumentProperties({
        fieldId: source.fieldId,
        organizationId: fixture.organizationId,
        workspaceId: fixture.workspaceId,
        userId: fixture.userId,
        safeDb: fixture.safeDb,
        scopedDb: fixture.scopedDb,
        recordAuditEvent: fixture.recordAuditEvent,
        values: { title: "Revised title" },
      });
      expect(result).not.toBeInstanceOf(HttpStatusResponse);
      if (result instanceof HttpStatusResponse) {
        throw new TypeError(`Unexpected status ${result.code}`);
      }
      expect(result.entityVersionId).not.toBe(source.entityVersionId);
      expect(
        await rootDb
          .select({ currentVersionId: entities.currentVersionId })
          .from(entities)
          .where(eq(entities.id, source.entityId)),
      ).toEqual([{ currentVersionId: result.entityVersionId }]);
      const [stored] = await rootDb
        .select({ content: fields.content })
        .from(fields)
        .where(eq(fields.id, result.fieldId));
      if (stored?.content.type !== "file") {
        throw new Error("Missing published file");
      }
      expect(stored.content.scanWarnings).toEqual(scanWarnings);
      const key = createFileKey({
        organizationId: fixture.organizationId,
        workspaceId: fixture.workspaceId,
        fileId: stored.content.id,
        mimeType: DOCX_MIME_TYPE,
      });
      const published = store.objects.get(`${envBase.S3_BUCKET}/${key}`);
      if (published === undefined) {
        throw new Error("Missing stored version");
      }
      const revised = await ZipArchive.read(published.bytes);
      expect(await revised.entry("docProps/core.xml")?.text()).toContain(
        "Revised title",
      );
      expect(
        store.objects.get(`${envBase.S3_BUCKET}/${source.key}`)?.bytes,
      ).toEqual(original);
      expect(
        (
          await rootDb
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, fixture.organizationId))
        ).length,
      ).toBeGreaterThan(0);
    } finally {
      store.stop();
    }
  });
});
