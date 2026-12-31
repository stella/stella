import { Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import path from "node:path";

import type {
  LibraryIngestionJobStatus,
  LibraryParseStatus,
} from "@stll/api-contract/library";
import {
  DOCX_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
} from "@stll/api-contract/mime-types";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  DOCUMENT_PROCESSING_MODE,
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisions,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { createLibrarySourceKey } from "@/api/lib/file-key";
import { WorkRefusal } from "@/api/lib/load/work-admission";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";
import { libraryActor } from "@/api/tests/helpers/library-rls-actor";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

import {
  assembleMultiPartLibraryRevision,
  libraryParseErrorCodeOf,
} from "./assemble-revision";
import { IngestDocxError } from "./ingest-docx";
import { searchLibraryEditionSections } from "./library-reads";
import * as processRevision from "./process-revision";
import { recordLibraryRevision } from "./revision-files";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(releaseRlsFixture);

const READINGS = [
  {
    mimeType: MARKDOWN_MIME_TYPE,
    unitsMissingBefore: null,
    revision: "ready",
    job: "completed",
  },
  {
    mimeType: MARKDOWN_MIME_TYPE,
    unitsMissingBefore: 0,
    revision: "ready",
    job: "completed",
  },
  // Without one unit more than the text people read: nothing replaces it.
  {
    mimeType: MARKDOWN_MIME_TYPE,
    unitsMissingBefore: -1,
    revision: "incomplete",
    job: "completed",
  },
  // The words below are no archive, so they cannot be read as one.
  {
    mimeType: DOCX_MIME_TYPE,
    unitsMissingBefore: null,
    revision: "failed",
    job: "failed",
  },
  // The database is gone when the file is about to be read.
  {
    mimeType: MARKDOWN_MIME_TYPE,
    unitsMissingBefore: null,
    failsAtStep: 1,
    revision: "failed",
    job: "failed",
  },
] satisfies {
  mimeType: string;
  unitsMissingBefore: number | null;
  failsAtStep?: number;
  revision: LibraryParseStatus;
  job: LibraryIngestionJobStatus;
}[];

test.each(READINGS)(
  "a revision that ends $revision is shown as being read, once",
  async ({ mimeType, unitsMissingBefore, failsAtStep, revision, job }) => {
    const { testDb } = fixture;
    const { organizationId, userId, context } = libraryActor(fixture);
    const { safeDb, scopedDb, audit } = context({
      role: "owner",
      method: "POST",
      route: "/v1/library/imports/commit",
    });
    const scope = executeRowsScopedDb(scopedDb);
    const runSafely = executeRowsSafeDb(safeDb);
    const { workId, editionId } = await seedLibraryEditions({
      scope,
      organizationId,
      actorUserId: userId,
    });
    try {
      const revisionId = createSafeId<"libraryRevision">();
      const part = {
        sourceFileId: createSafeId<"librarySourceFile">(),
        logicalPartId: "part-001",
        partLabel: "Louky",
        volumeLabel: null,
      };
      const sha256Hex = "b".repeat(64);
      const bytes = new TextEncoder().encode("# Louky\n\nTráva roste.\n");
      await scope(async (tx) => {
        await recordLibraryRevision({
          tx,
          organizationId,
          editionId,
          revisionId,
          recordAuditEvent: audit,
          keptParts: [],
          addedParts: [
            {
              ...part,
              source: {
                objectKey: createLibrarySourceKey({
                  organizationId,
                  editionId,
                  sanitizedFileName: "louky",
                }),
                scanState: "scanned",
                sha256Hex,
                mime: mimeType,
                filename: "louky",
                byteSize: bytes.byteLength,
                createdBy: userId,
              },
            },
          ],
        });
      });
      const readState = async () => {
        const [state] = await testDb
          .select({
            revision: libraryRevisions.parseStatus,
            job: libraryIngestionJobs.status,
            attempts: libraryIngestionJobs.attemptCount,
          })
          .from(libraryRevisions)
          .innerJoin(
            libraryIngestionJobs,
            eq(libraryIngestionJobs.revisionId, libraryRevisions.id),
          )
          .where(eq(libraryRevisions.id, revisionId));
        return state;
      };
      // What others see when each transaction of the reading begins. The
      // second one begins when the file is about to be read.
      const seen: Awaited<ReturnType<typeof readState>>[] = [];
      const observed: SafeDb = async (run) => {
        seen.push(await readState());
        return seen.length - 1 === failsAtStep
          ? Result.err(new DatabaseError({ message: "Connection lost" }))
          : await runSafely(run);
      };
      const result = await assembleMultiPartLibraryRevision({
        safeDb: observed,
        organizationId,
        editionId,
        revisionId,
        replacesRevisionId: null,
        unitsMissingBefore,
        parts: [
          {
            ...part,
            ordinal: 0,
            sha256Hex,
            file: testScannedFile({ bytes: bytes.slice().buffer, mimeType }),
          },
        ],
        processingMode: DOCUMENT_PROCESSING_MODE.SEARCHABLE_TEXT,
        lawReaders: {
          readActProvisions: async () =>
            await Promise.resolve(Result.ok({ type: "not_held" })),
          readHeldLaws: async () => await Promise.resolve(Result.ok(new Map())),
        },
        recordAuditEvent: audit,
      });
      expect(Result.isOk(result)).toBe(revision !== "failed");
      expect(seen.slice(0, 2)).toEqual([
        { revision: "queued", job: "queued", attempts: 0 },
        { revision: "processing", job: "processing", attempts: 1 },
      ]);
      expect(await readState()).toEqual({ revision, job, attempts: 1 });
      const [edition] = await testDb
        .select({ activeRevisionId: libraryEditions.activeRevisionId })
        .from(libraryEditions)
        .where(eq(libraryEditions.id, editionId));
      expect(edition).toEqual({
        activeRevisionId: revision === "ready" ? revisionId : null,
      });
      // A book whose only reading brought no text will not get any by waiting.
      const searched = await scope(
        async (tx) =>
          await searchLibraryEditionSections(tx, {
            editionId,
            organizationId,
            query: "tráva",
          }),
      );
      expect(searched.type).toBe(
        revision === "ready" ? "searched" : "without_text",
      );
    } finally {
      await testDb.delete(libraryWorks).where(eq(libraryWorks.id, workId));
    }
  },
);

test("busy DOCX parser marks revision failed with service_busy, and reading the same edition again transitions failed -> ready with one edition", async () => {
  const { testDb } = fixture;
  const { organizationId, userId, context } = libraryActor(fixture);
  const { safeDb, scopedDb, audit } = context({
    role: "owner",
    method: "POST",
    route: "/v1/library/imports/commit",
  });
  const scope = executeRowsScopedDb(scopedDb);
  const runSafely = executeRowsSafeDb(safeDb);
  const { workId, editionId } = await seedLibraryEditions({
    scope,
    organizationId,
    actorUserId: userId,
  });
  try {
    const revisionId = createSafeId<"libraryRevision">();
    const part = {
      sourceFileId: createSafeId<"librarySourceFile">(),
      logicalPartId: "part-001",
      partLabel: "Simple",
      volumeLabel: null,
    };
    const fixturePath = path.resolve(
      import.meta.dir,
      "../../../../../apps/web/e2e/fixtures/simple.docx",
    );
    const raw = readFileSync(fixturePath);
    const ab = raw.buffer.slice(
      raw.byteOffset,
      raw.byteOffset + raw.byteLength,
    );
    const sha256Hex = "c".repeat(64);
    await scope(async (tx) => {
      await recordLibraryRevision({
        tx,
        organizationId,
        editionId,
        revisionId,
        recordAuditEvent: audit,
        keptParts: [],
        addedParts: [
          {
            ...part,
            source: {
              objectKey: createLibrarySourceKey({
                organizationId,
                editionId,
                sanitizedFileName: "simple.docx",
              }),
              scanState: "scanned",
              sha256Hex,
              mime: DOCX_MIME_TYPE,
              filename: "simple.docx",
              byteSize: ab.byteLength,
              createdBy: userId,
            },
          },
        ],
      });
    });

    const safeDbAdapter: SafeDb = async (run) => await runSafely(run);
    const input = {
      safeDb: safeDbAdapter,
      organizationId,
      editionId,
      revisionId,
      replacesRevisionId: null,
      unitsMissingBefore: null,
      parts: [
        {
          ...part,
          ordinal: 0,
          sha256Hex,
          file: testScannedFile({ bytes: ab, mimeType: DOCX_MIME_TYPE }),
        },
      ],
      processingMode: DOCUMENT_PROCESSING_MODE.SEARCHABLE_TEXT,
      lawReaders: {
        readActProvisions: async () =>
          await Promise.resolve(Result.ok({ type: "not_held" as const })),
        readHeldLaws: async () => await Promise.resolve(Result.ok(new Map())),
      },
      recordAuditEvent: audit,
    };

    // Attempt 1: parser worker is busy -> revision marked failed (service_busy),
    // NOT stuck in processing.
    const busySpy = spyOn(
      processRevision,
      "ingestLibrarySourceFile",
    ).mockResolvedValueOnce({
      result: Result.err(
        new IngestDocxError({
          message: "Failed to parse DOCX library source.",
          cause: new WorkRefusal({
            message: "Work capacity is unavailable",
            reason: "busy",
            retryAfterMs: 1000,
          }),
        }),
      ),
      processorVersion: 2,
      errorCode: "docx_parse_failed",
    });
    let first: Awaited<ReturnType<typeof assembleMultiPartLibraryRevision>>;
    try {
      first = await assembleMultiPartLibraryRevision(input);
    } finally {
      busySpy.mockRestore();
    }

    expect(Result.isError(first)).toBe(true);
    if (Result.isError(first)) {
      expect(libraryParseErrorCodeOf(first.error)).toBe("service_busy");
    }
    const [afterBusyRev] = await testDb
      .select({
        parseStatus: libraryRevisions.parseStatus,
        errorCode: libraryRevisions.errorCode,
      })
      .from(libraryRevisions)
      .where(eq(libraryRevisions.id, revisionId));
    expect(afterBusyRev).toEqual({
      parseStatus: "failed",
      errorCode: "service_busy",
    });

    // Attempt 2 ("read again"): same edition + same revision transitions
    // failed -> processing -> ready through the real worker, with 1 edition.
    const second = await assembleMultiPartLibraryRevision(input);
    expect(Result.isOk(second)).toBe(true);
    const [afterRetryRev] = await testDb
      .select({
        parseStatus: libraryRevisions.parseStatus,
        errorCode: libraryRevisions.errorCode,
      })
      .from(libraryRevisions)
      .where(eq(libraryRevisions.id, revisionId));
    expect(afterRetryRev).toEqual({ parseStatus: "ready", errorCode: null });

    const editions = await testDb
      .select({
        id: libraryEditions.id,
        activeRevisionId: libraryEditions.activeRevisionId,
      })
      .from(libraryEditions)
      .where(eq(libraryEditions.workId, workId));
    expect(editions.filter((e) => e.activeRevisionId !== null)).toEqual([
      { id: editionId, activeRevisionId: revisionId },
    ]);
  } finally {
    await testDb.delete(libraryWorks).where(eq(libraryWorks.id, workId));
  }
});
