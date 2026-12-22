import { panic, Result } from "better-result";
import { desc, eq } from "drizzle-orm";
import * as v from "valibot";

import { LIBRARY_SOURCE_EMPTY_CODE } from "@stll/api-contract/library";
import { mapWithConcurrency } from "@stll/concurrency";
import { Temporal } from "@stll/time";

import { libraryEditions, libraryWorks } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { fileSchema } from "@/api/lib/custom-schema";
import { readCapped } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  type ExistingWorkCandidate,
  planLibraryImport,
} from "@/api/lib/library/derive-metadata";
import { readScannedMetadata } from "@/api/lib/library/opening-text";
import {
  type LibrarySourceFormat,
  scanLibrarySourceFile,
  type ScannedLibrarySource,
  validateLibrarySourceFormat,
} from "@/api/lib/library/source-upload";
import { reportStatedLinks } from "@/api/lib/library/stated-link-report";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const MAX_IMPORT_BATCH_FILES = 100;
const LINK_REPORT_CONCURRENCY = 2;

const singleOrManyFilesSchema = v.union([
  fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.document }),
  v.pipe(
    v.array(fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.document })),
    v.minLength(1),
    v.maxLength(MAX_IMPORT_BATCH_FILES),
  ),
]);

const inspectLibraryImportBodySchema = v.strictObject({
  files: singleOrManyFilesSchema,
});

const config = {
  effect: "unverified",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Read-only inspection of dropped library files that performs no durable state mutation.",
  },
  description:
    "Inspect one or more dropped DOCX, PDF, EPUB, or Markdown files to derive bibliographic metadata, check the links to the law a Markdown book states, detect duplicates, group multi-file chapters into books, and suggest existing works or editions.",
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  transport: {
    type: "file-input",
    input: {
      field: "files",
      required: true,
      mediaTypes: [],
    },
    alternative: {
      type: "complete",
      via: [
        "library.imports.uploads.create",
        "library.imports.uploads.previews.create",
      ],
      note: "Reserve presigned upload slots with library.imports.uploads.create, PUT each file to its signed URL, then call library.imports.uploads.previews.create with the upload IDs.",
    },
  },
  body: inspectLibraryImportBodySchema,
} satisfies HandlerConfig;

export type ScannedLibraryImportInput = {
  readonly format: LibrarySourceFormat;
  readonly scanned: ScannedLibrarySource;
};

export const executeInspectLibraryImport = async ({
  safeDb,
  organizationId,
  inputs,
}: {
  safeDb: Parameters<Parameters<typeof createSafeRootHandler>[1]>[0]["safeDb"];
  organizationId: Parameters<
    Parameters<typeof createSafeRootHandler>[1]
  >[0]["session"]["activeOrganizationId"];
  inputs: readonly ScannedLibraryImportInput[];
}) => {
  const derivedFiles = await readScannedMetadata(inputs);
  const now = Temporal.Now.instant();
  const files = await mapWithConcurrency({
    items: derivedFiles.map((derived, index) => ({
      derived,
      input: inputs[index] ?? panic("Derived metadata without its file"),
    })),
    limit: LINK_REPORT_CONCURRENCY,
    operation: async ({ derived, input: { format, scanned } }) => ({
      ...derived,
      /** What becomes of the links to the law, where a format can state them. */
      statedLinks:
        format === "markdown"
          ? await reportStatedLinks({
              file: scanned.file,
              lawAsOf: derived.lawAsOf,
              now,
            })
          : null,
    }),
  });

  const existingWorks = await safeDb(async (tx) => {
    const { rows: works } = await readCapped(
      tx
        .select({
          id: libraryWorks.id,
          title: libraryWorks.title,
          authors: libraryWorks.authors,
          primaryActEli: libraryWorks.primaryActEli,
        })
        .from(libraryWorks)
        .where(eq(libraryWorks.organizationId, organizationId))
        .orderBy(desc(libraryWorks.updatedAt)),
      500,
    );

    const { rows: editions } = await readCapped(
      tx
        .select({
          id: libraryEditions.id,
          workId: libraryEditions.workId,
          editionLabel: libraryEditions.editionLabel,
          isbn: libraryEditions.isbn,
          sourceSha256Hex: libraryEditions.sourceSha256Hex,
        })
        .from(libraryEditions)
        .where(eq(libraryEditions.organizationId, organizationId))
        .orderBy(desc(libraryEditions.createdAt)),
      2000,
    );

    const editionsByWork = new Map<string, ExistingWorkCandidate["editions"]>();
    for (const edition of editions) {
      const bucket = arrayOrEmpty(editionsByWork.get(edition.workId));
      bucket.push({
        editionId: edition.id,
        editionLabel: edition.editionLabel,
        isbn: edition.isbn,
        sourceSha256Hex: edition.sourceSha256Hex,
      });
      editionsByWork.set(edition.workId, bucket);
    }

    return works.map((work): ExistingWorkCandidate => ({
      workId: work.id,
      title: work.title,
      authors: work.authors,
      primaryActEli: work.primaryActEli,
      editions: arrayOrEmpty(editionsByWork.get(work.id)),
    }));
  });
  if (Result.isError(existingWorks)) {
    return Result.err(existingWorks.error);
  }

  const plan = planLibraryImport({
    files: derivedFiles,
    existingWorks: existingWorks.value,
  });

  return Result.ok({
    plan,
    files,
  });
};

const inspectLibraryImport = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body }) {
    const organizationId = session.activeOrganizationId;
    const rawFiles = Array.isArray(body.files) ? body.files : [body.files];

    if (rawFiles.length === 0 || rawFiles.length > MAX_IMPORT_BATCH_FILES) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_SOURCE_EMPTY_CODE,
          message: `Import batch must contain between 1 and ${String(MAX_IMPORT_BATCH_FILES)} files.`,
        }),
      );
    }

    const inputs: ScannedLibraryImportInput[] = [];
    for (const file of rawFiles) {
      const format = yield* validateLibrarySourceFormat(file);
      const scanned = yield* Result.await(scanLibrarySourceFile(file));
      inputs.push({ format, scanned });
    }

    return Result.ok(
      yield* Result.await(
        executeInspectLibraryImport({ safeDb, organizationId, inputs }),
      ),
    );
  },
);

export default inspectLibraryImport;
