import { panic, Result } from "better-result";
import { and, desc, eq } from "drizzle-orm";
import * as v from "valibot";

import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";
import {
  LIBRARY_EDITION_NOT_FOUND_CODE,
  LIBRARY_SOURCE_EMPTY_CODE,
} from "@stll/api-contract/library";
import { LIBRARY_IMPORT_MAX_FILES } from "@stll/api-contract/library-markdown";
import { mapWithConcurrency } from "@stll/concurrency";
import { Temporal } from "@stll/time";

import type { SafeDbError } from "@/api/db/safe-db-types";
import { libraryEditions, libraryWorks } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { fileSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { readCapped } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  cutoffOfNewEdition,
  type DerivedLibraryFileMetadata,
  type ExistingWorkCandidate,
  type LibraryImportPlan,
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

const LINK_REPORT_CONCURRENCY = 2;

export const editorialCutoffDateSchema = v.nullable(
  v.pipe(
    v.string(),
    v.trim(),
    v.isoDate("Editorial cutoff date must be YYYY-MM-DD"),
    API_CALENDAR_DATE_CHECK,
  ),
);

/**
 * The edition the files would be imported into, whose day the links to the law
 * are checked for. Without it, the edition the plan suggests.
 */
export const libraryImportTargetSchema = v.variant("type", [
  v.strictObject({
    type: v.literal("existing_edition"),
    editionId: resourceIdSchema("libraryEdition"),
  }),
  v.strictObject({
    type: v.literal("new_edition"),
    /** Left out, the day the files themselves state. */
    editorialCutoffDate: v.optional(editorialCutoffDateSchema),
  }),
]);
type LibraryImportTarget = v.InferOutput<typeof libraryImportTargetSchema>;

const singleOrManyFilesSchema = v.union([
  fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.document }),
  v.pipe(
    v.array(fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.document })),
    v.minLength(1),
    v.maxLength(LIBRARY_IMPORT_MAX_FILES),
  ),
]);

const inspectLibraryImportBodySchema = v.strictObject({
  files: singleOrManyFilesSchema,
  /** A form field holds text, so the target is JSON. */
  targetJson: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(1000),
      v.parseJson(),
      libraryImportTargetSchema,
    ),
  ),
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

type CutoffOfImportOptions = {
  target: LibraryImportTarget | undefined;
  group: LibraryImportPlan["groups"][number];
  files: readonly DerivedLibraryFileMetadata[];
  cutoffByEdition: ReadonlyMap<string, string | null>;
};

/** The day of the edition a group of files would be imported into. */
const cutoffOfImport = ({
  target,
  group: { suggestedTarget, parts },
  files,
  cutoffByEdition,
}: CutoffOfImportOptions): string | null => {
  const ofEdition = (editionId: string) =>
    cutoffByEdition.get(editionId) ?? null;
  const ofNewEdition = (requested: string | null | undefined) =>
    cutoffOfNewEdition(
      requested,
      parts.flatMap(({ fileIndex }) => {
        const file = files[fileIndex];
        return file === undefined ? [] : [file];
      }),
    );
  switch (target?.type) {
    case "existing_edition":
      return ofEdition(target.editionId);
    case "new_edition":
      return ofNewEdition(target.editorialCutoffDate);
    case undefined:
      return suggestedTarget.kind === "append_parts"
        ? ofEdition(suggestedTarget.editionId)
        : ofNewEdition(undefined);
    default:
      target satisfies never;
      return panic("Unhandled import target");
  }
};

type InspectFileOptions = Awaited<
  ReturnType<typeof readScannedMetadata>
>[number] & {
  editorialCutoffDate: string | null;
  now: Temporal.Instant;
};

const inspectFile = async ({
  derived,
  markdown,
  editorialCutoffDate,
  now,
}: InspectFileOptions) => ({
  ...derived,
  /** What becomes of the links to the law, where a format can state them. */
  statedLinks:
    markdown === null
      ? null
      : await reportStatedLinks({ book: markdown, editorialCutoffDate, now }),
});

type InspectedLibraryImport = {
  plan: LibraryImportPlan;
  files: Awaited<ReturnType<typeof inspectFile>>[];
};

export const executeInspectLibraryImport = async ({
  safeDb,
  organizationId,
  inputs,
  target,
}: {
  safeDb: Parameters<Parameters<typeof createSafeRootHandler>[1]>[0]["safeDb"];
  organizationId: Parameters<
    Parameters<typeof createSafeRootHandler>[1]
  >[0]["session"]["activeOrganizationId"];
  inputs: readonly ScannedLibraryImportInput[];
  target: LibraryImportTarget | undefined;
}): Promise<Result<InspectedLibraryImport, HandlerError | SafeDbError>> => {
  const descriptions = await readScannedMetadata(inputs);
  const derivedFiles = descriptions.map(({ derived }) => derived);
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
          editorialCutoffDate: libraryEditions.editorialCutoffDate,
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

    // The target may be older than the editions compared above.
    const [targetEdition] =
      target?.type === "existing_edition"
        ? await tx
            .select({
              id: libraryEditions.id,
              editorialCutoffDate: libraryEditions.editorialCutoffDate,
            })
            .from(libraryEditions)
            .where(
              and(
                eq(libraryEditions.id, target.editionId),
                eq(libraryEditions.organizationId, organizationId),
              ),
            )
            .limit(1)
        : [];

    return {
      works: works.map((work): ExistingWorkCandidate => ({
        workId: work.id,
        title: work.title,
        authors: work.authors,
        primaryActEli: work.primaryActEli,
        editions: arrayOrEmpty(editionsByWork.get(work.id)),
      })),
      cutoffByEdition: new Map<string, string | null>(
        [...editions, ...(targetEdition ? [targetEdition] : [])].map(
          ({ id, editorialCutoffDate }) => [id, editorialCutoffDate],
        ),
      ),
    };
  });
  if (Result.isError(existingWorks)) {
    return Result.err(existingWorks.error);
  }
  const { works, cutoffByEdition } = existingWorks.value;
  if (
    target?.type === "existing_edition" &&
    !cutoffByEdition.has(target.editionId)
  ) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: LIBRARY_EDITION_NOT_FOUND_CODE,
        message: "Library edition not found",
      }),
    );
  }

  const plan = planLibraryImport({
    files: derivedFiles,
    existingWorks: works,
  });
  const cutoffByFile = new Map(
    plan.groups.flatMap((group) => {
      const cutoff = cutoffOfImport({
        target,
        group,
        files: derivedFiles,
        cutoffByEdition,
      });
      return group.parts.map(({ fileIndex }) => [fileIndex, cutoff] as const);
    }),
  );
  const now = Temporal.Now.instant();
  const files = await mapWithConcurrency({
    items: descriptions.map((description, fileIndex) => ({
      ...description,
      editorialCutoffDate: cutoffByFile.get(fileIndex) ?? null,
      now,
    })),
    limit: LINK_REPORT_CONCURRENCY,
    operation: inspectFile,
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

    if (rawFiles.length === 0 || rawFiles.length > LIBRARY_IMPORT_MAX_FILES) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_SOURCE_EMPTY_CODE,
          message: `Import batch must contain between 1 and ${String(LIBRARY_IMPORT_MAX_FILES)} files.`,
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
        executeInspectLibraryImport({
          safeDb,
          organizationId,
          inputs,
          target: body.targetJson,
        }),
      ),
    );
  },
);

export default inspectLibraryImport;
