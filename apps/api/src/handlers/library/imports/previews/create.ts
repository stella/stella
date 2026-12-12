import { Result } from "better-result";
import { desc, eq } from "drizzle-orm";
import * as v from "valibot";

import { LIBRARY_SOURCE_EMPTY_CODE } from "@stll/api-contract/library";

import { libraryEditions, libraryWorks } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { fileSchema } from "@/api/lib/custom-schema";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  type DerivedLibraryFileMetadata,
  deriveLibraryFileMetadata,
  type ExistingWorkCandidate,
  planLibraryImport,
} from "@/api/lib/library/derive-metadata";
import {
  scanLibrarySourceFile,
  validateLibrarySourceFormat,
} from "@/api/lib/library/source-upload";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const MAX_IMPORT_BATCH_FILES = 100;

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
    "Inspect one or more dropped DOCX, PDF, or EPUB files to derive bibliographic metadata, detect duplicates, group multi-file chapters into books, and suggest existing works or editions.",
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
      type: "none",
      reason: "Library import inspection requires uploaded source files.",
    },
  },
  body: inspectLibraryImportBodySchema,
} satisfies HandlerConfig;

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

    const derivedFiles: DerivedLibraryFileMetadata[] = [];
    for (const file of rawFiles) {
      const format = yield* validateLibrarySourceFormat(file);
      const scanned = yield* Result.await(scanLibrarySourceFile(file));
      const derived = deriveLibraryFileMetadata({
        filename: scanned.fileName,
        format,
        sha256Hex: scanned.sha256Hex,
        byteSize: scanned.byteSize,
        bytes: new Uint8Array(scanned.file.bytes),
      });
      derivedFiles.push(derived);
    }

    const existingWorks = yield* Result.await(
      safeDb(async (tx) => {
        const worksRead = await readBounded(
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
        const works = worksRead.type === "complete" ? worksRead.rows : [];

        const editionsRead = await readBounded(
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
        const editions =
          editionsRead.type === "complete" ? editionsRead.rows : [];

        const editionsByWork = new Map<
          string,
          ExistingWorkCandidate["editions"]
        >();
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
      }),
    );

    const plan = planLibraryImport({
      files: derivedFiles,
      existingWorks,
    });

    return Result.ok({
      plan,
      files: derivedFiles,
    });
  },
);

export default inspectLibraryImport;
