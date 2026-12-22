import { Result } from "better-result";
import path from "node:path";
import * as v from "valibot";

import type { CliActionAdmissionRefusal } from "./action-admission-refusal.js";
import {
  LIBRARY_IMPORT_MAX_FILES,
  LIBRARY_MARKDOWN_MAX_MEGABYTES,
  LIBRARY_PARSE_STATUSES,
  LIBRARY_SOURCE_MIME_BY_EXTENSION,
  type LIBRARY_WORK_KINDS,
} from "./generated/mcp-contract.js";
import {
  type CapabilityInvocation,
  completePresignedUpload,
  invocationFailure,
  invokeCapabilityTool,
  type LocalFile,
  putPresignedObject,
  readBoundedLocalFile,
  type UploadFailure,
} from "./upload-document.js";

export const CLI_LIBRARY_IMPORT_MODES = [
  "new_work",
  "new_edition",
  "append_parts",
] as const;

export type CliLibraryImportMode = (typeof CLI_LIBRARY_IMPORT_MODES)[number];

export type CliLibraryWorkKind = (typeof LIBRARY_WORK_KINDS)[number];

type LibraryParseStatus = (typeof LIBRARY_PARSE_STATUSES)[number];

const EXTENSION_TO_MIME: ReadonlyMap<string, string> = new Map(
  Object.entries(LIBRARY_SOURCE_MIME_BY_EXTENSION),
);
const EXPECTED_EXTENSIONS = [...EXTENSION_TO_MIME.keys()].join(", ");
export const MARKDOWN_MAX_BYTES: number =
  LIBRARY_MARKDOWN_MAX_MEGABYTES * 1024 * 1024;
const MARKDOWN_MIME_TYPE = LIBRARY_SOURCE_MIME_BY_EXTENSION[".md"];

/**
 * MCP capabilities orchestrated by `stella library import`:
 * 1. Reserve a presigned S3 upload slot per local file.
 * 2. PUT each file's bytes directly to object storage.
 * 3. Inspect the uploaded files to derive metadata and part order.
 * 4. Commit the manifest + uploaded files into a work/edition revision.
 * 5. Optionally assign Zotero-style collections to the committed work.
 */
export const LIBRARY_IMPORT_CAPABILITIES = {
  reserve: "library.imports.uploads.create",
  inspect: "library.imports.uploads.previews.create",
  commit: "library.imports.uploads.commits.create",
  assignCollections: "library.works.collections.update",
} as const;

type LibraryImportCapability =
  (typeof LIBRARY_IMPORT_CAPABILITIES)[keyof typeof LIBRARY_IMPORT_CAPABILITIES];

const CAPABILITY_ACCESS = {
  [LIBRARY_IMPORT_CAPABILITIES.reserve]: "write",
  [LIBRARY_IMPORT_CAPABILITIES.inspect]: "write",
  [LIBRARY_IMPORT_CAPABILITIES.commit]: "write",
  [LIBRARY_IMPORT_CAPABILITIES.assignCollections]: "write",
} as const satisfies Record<LibraryImportCapability, "read" | "write">;

export type ImportLibraryInput = {
  readonly filePaths: readonly string[];
  readonly mode?: CliLibraryImportMode | undefined;
  readonly workId?: string | undefined;
  readonly editionId?: string | undefined;
  readonly title?: string | undefined;
  readonly authors?: readonly string[] | undefined;
  readonly workKind?: CliLibraryWorkKind | undefined;
  readonly editionLabel?: string | undefined;
  readonly publicationYear?: number | undefined;
  readonly publisher?: string | undefined;
  readonly isbn?: string | undefined;
  readonly language?: string | undefined;
  readonly jurisdiction?: string | undefined;
  readonly primaryActEli?: string | undefined;
  readonly collectionIds?: readonly string[] | undefined;
  readonly dryRun?: boolean | undefined;
};

type InspectWarning = {
  readonly kind: string;
  readonly message: string;
};

type InspectPlannedPart = {
  readonly fileIndex: number;
  readonly logicalPartId: string;
  readonly ordinal: number;
  readonly filename: string;
  readonly partLabel: string;
  readonly volumeLabel: string | null;
  readonly sequenceNumber: number | null;
  readonly warnings: readonly InspectWarning[];
};

type InspectGroupProposal = {
  readonly groupId: string;
  readonly suggestedTitle: string;
  readonly titleSource: string;
  readonly authors: readonly string[];
  readonly editionLabel: string | null;
  readonly publicationYear: number | null;
  readonly editorialCutoffDate: string | null;
  readonly publisher: string | null;
  readonly isbn: string | null;
  readonly language: string | null;
  readonly jurisdiction: string | null;
  readonly primaryActEli: string | null;
  readonly parts: readonly InspectPlannedPart[];
  readonly warnings: readonly InspectWarning[];
};

type StatedLinkCounts = {
  readonly stated: number;
  readonly found: number;
  readonly notChecked: number;
  readonly notFound: number;
};

/** What was stored of the links to the law the files state. */
type StoredStatedLinks =
  | ({ readonly type: "stored" } & StatedLinkCounts)
  | {
      readonly type: "not_stored";
    };

/** What becomes of the links to the law a Markdown book states. */
type StatedLinkReport =
  | (StatedLinkCounts & {
      readonly type: "checked";
      readonly unconfirmed: readonly {
        readonly line: number;
        readonly text: string;
        readonly address: string | null;
        readonly reason: string;
      }[];
      readonly truncated: boolean;
    })
  | { readonly type: "unreadable"; readonly message: string }
  | { readonly type: "unavailable" };

type InspectLibraryResponse = {
  readonly files: readonly {
    readonly filename: string;
    readonly frontMatterProblems: readonly {
      readonly field: string;
      readonly line: number;
    }[];
    readonly statedLinks: StatedLinkReport | null;
  }[];
  readonly plan: {
    readonly recommendedMode:
      "one_book" | "separate_books" | "attach_existing_edition";
    readonly totalFiles: number;
    readonly groups: readonly InspectGroupProposal[];
  };
};

type CommitLibraryImportResult = {
  readonly workId: string;
  readonly editionId: string;
  readonly revisionId: string;
  readonly partCount: number;
  readonly parseStatus: LibraryParseStatus;
  readonly parseError: string | null;
  readonly sectionCount: number;
  readonly mode: CliLibraryImportMode;
  readonly title?: string | undefined;
  readonly statedLinks: StoredStatedLinks;
  readonly collectionIds?: readonly string[];
  readonly collectionError?: string | undefined;
};

export type ImportLibraryResult =
  | { readonly dryRun: true; readonly preview: InspectLibraryResponse }
  | { readonly dryRun: false; readonly imported: CommitLibraryImportResult };

export type ImportLibraryFailure = Exclude<UploadFailure, { type: "finalize" }>;

export type ImportLibraryDependencies = {
  readonly invoke: (
    capability: LibraryImportCapability,
    input: Record<string, unknown>,
  ) => Promise<CapabilityInvocation>;
  readonly put: (request: {
    bytes: Uint8Array;
    headers: Readonly<Record<string, string>>;
    url: string;
  }) => Promise<Result<void, string | CliActionAdmissionRefusal>>;
  readonly readLocalFile: (
    filePath: string,
  ) => Promise<Result<LocalFile, string>>;
};

/** The deadline each endpoint declares for itself. */
export const LIBRARY_IMPORT_CAPABILITY_TIMEOUT_MS = {
  [LIBRARY_IMPORT_CAPABILITIES.reserve]: undefined,
  [LIBRARY_IMPORT_CAPABILITIES.inspect]: 120_000,
  [LIBRARY_IMPORT_CAPABILITIES.commit]: 300_000,
  [LIBRARY_IMPORT_CAPABILITIES.assignCollections]: undefined,
} as const satisfies Record<LibraryImportCapability, number | undefined>;

export const createImportLibraryDependencies = ({
  serverUrl,
  token,
}: {
  readonly serverUrl: string;
  readonly token: string;
}): ImportLibraryDependencies => ({
  invoke: async (capability, input) =>
    await invokeCapabilityTool({
      serverUrl,
      token,
      access: CAPABILITY_ACCESS[capability],
      capability,
      input,
      confirm: undefined,
      timeoutMs: LIBRARY_IMPORT_CAPABILITY_TIMEOUT_MS[capability],
    }),
  put: putPresignedObject,
  readLocalFile: readBoundedLocalFile,
});

const inspectWarningSchema = v.object({
  kind: v.string(),
  message: v.string(),
});

const inspectPlannedPartSchema = v.object({
  fileIndex: v.number(),
  logicalPartId: v.string(),
  ordinal: v.number(),
  filename: v.string(),
  partLabel: v.string(),
  volumeLabel: v.nullable(v.string()),
  sequenceNumber: v.nullable(v.number()),
  warnings: v.array(inspectWarningSchema),
});

const inspectGroupProposalSchema = v.object({
  groupId: v.string(),
  suggestedTitle: v.string(),
  titleSource: v.string(),
  authors: v.array(v.string()),
  editionLabel: v.nullable(v.string()),
  publicationYear: v.nullable(v.number()),
  editorialCutoffDate: v.nullable(v.string()),
  publisher: v.nullable(v.string()),
  isbn: v.nullable(v.string()),
  language: v.nullable(v.string()),
  jurisdiction: v.nullable(v.string()),
  primaryActEli: v.nullable(v.string()),
  parts: v.array(inspectPlannedPartSchema),
  warnings: v.array(inspectWarningSchema),
});

const statedLinkCountEntries = {
  stated: v.number(),
  found: v.number(),
  notChecked: v.number(),
  notFound: v.number(),
};

const storedStatedLinksSchema = v.variant("type", [
  v.object({ type: v.literal("stored"), ...statedLinkCountEntries }),
  v.object({ type: v.literal("not_stored") }),
]);

const statedLinkReportSchema = v.variant("type", [
  v.object({
    type: v.literal("checked"),
    ...statedLinkCountEntries,
    unconfirmed: v.array(
      v.object({
        line: v.number(),
        text: v.string(),
        address: v.nullable(v.string()),
        reason: v.string(),
      }),
    ),
    truncated: v.boolean(),
  }),
  v.object({ type: v.literal("unreadable"), message: v.string() }),
  v.object({ type: v.literal("unavailable") }),
]);

const inspectLibraryResponseSchema = v.object({
  files: v.array(
    v.object({
      filename: v.string(),
      frontMatterProblems: v.array(
        v.object({ field: v.string(), line: v.number() }),
      ),
      statedLinks: v.nullable(statedLinkReportSchema),
    }),
  ),
  plan: v.object({
    recommendedMode: v.picklist([
      "one_book",
      "separate_books",
      "attach_existing_edition",
    ]),
    totalFiles: v.number(),
    groups: v.array(inspectGroupProposalSchema),
  }),
});

const commitLibraryImportResponseSchema = v.object({
  workId: v.string(),
  editionId: v.string(),
  revisionId: v.string(),
  partCount: v.number(),
  parseStatus: v.picklist(LIBRARY_PARSE_STATUSES),
  parseError: v.nullable(v.string()),
  sectionCount: v.number(),
  statedLinks: storedStatedLinksSchema,
});

const mimeTypeForLibraryFile = (filePath: string): string | null => {
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_TO_MIME.get(ext) ?? null;
};

const resolveImportMode = (input: ImportLibraryInput): CliLibraryImportMode => {
  if (input.mode !== undefined) {
    return input.mode;
  }
  if (input.editionId !== undefined) {
    return "append_parts";
  }
  if (input.workId !== undefined) {
    return "new_edition";
  }
  return "new_work";
};

const setOptionalString = (
  entries: Map<string, unknown>,
  key: string,
  value: string | null | undefined,
): void => {
  if (value !== undefined && value !== null && value.length > 0) {
    entries.set(key, value);
  }
};

type UploadedPartRef = {
  readonly uploadId: string;
  readonly fileName: string;
  readonly mimeType: string;
};

const allocateLogicalPartId = ({
  baseId,
  uploadId,
  needsDisambiguation,
  usedIds,
}: {
  readonly baseId: string;
  readonly uploadId: string;
  readonly needsDisambiguation: boolean;
  readonly usedIds: Set<string>;
}): string => {
  // Retain the full UUID (not just the leading UUIDv7 timestamp bits) so
  // repeated appends within the same minute never collide.
  const suffix = uploadId.replaceAll("-", "");
  const trimmedBase = baseId.slice(0, 24);
  let candidate = needsDisambiguation ? `${trimmedBase}-${suffix}` : baseId;
  let counter = 2;
  while (usedIds.has(candidate)) {
    candidate = `${trimmedBase}-${suffix}-${String(counter)}`;
    counter += 1;
  }
  usedIds.add(candidate);
  return candidate.slice(0, 64);
};

const buildCommitManifest = ({
  input,
  mode,
  primaryGroup,
  parts,
  uploads,
  hasMultipleGroups,
}: {
  readonly input: ImportLibraryInput;
  readonly mode: CliLibraryImportMode;
  readonly primaryGroup: InspectGroupProposal;
  readonly parts: readonly InspectPlannedPart[];
  readonly uploads: readonly UploadedPartRef[];
  readonly hasMultipleGroups: boolean;
}): Record<string, unknown> => {
  const usedIds = new Set<string>();
  const needsDisambiguation = mode === "append_parts" || hasMultipleGroups;
  const entries = new Map<string, unknown>([
    ["mode", mode],
    [
      "parts",
      parts.map((part) => {
        const upload = uploads[part.fileIndex];
        const logicalPartId = allocateLogicalPartId({
          baseId: part.logicalPartId,
          uploadId: upload?.uploadId ?? String(part.fileIndex),
          needsDisambiguation,
          usedIds,
        });
        return {
          fileIndex: part.fileIndex,
          logicalPartId,
          partLabel: part.partLabel,
          ...(part.volumeLabel !== null
            ? { volumeLabel: part.volumeLabel }
            : {}),
        };
      }),
    ],
  ]);
  setOptionalString(entries, "workId", input.workId);
  setOptionalString(entries, "editionId", input.editionId);
  if (mode === "new_work") {
    setOptionalString(
      entries,
      "title",
      input.title ?? primaryGroup.suggestedTitle,
    );
    const authors =
      input.authors !== undefined && input.authors.length > 0
        ? input.authors
        : primaryGroup.authors;
    if (authors.length > 0) {
      entries.set("authors", authors);
    }
    if (input.workKind !== undefined) {
      entries.set("workKind", input.workKind);
    }
  }
  setOptionalString(
    entries,
    "editionLabel",
    input.editionLabel ?? primaryGroup.editionLabel,
  );
  const publicationYear = input.publicationYear ?? primaryGroup.publicationYear;
  if (publicationYear !== null) {
    entries.set("publicationYear", publicationYear);
  }
  setOptionalString(
    entries,
    "editorialCutoffDate",
    primaryGroup.editorialCutoffDate,
  );
  setOptionalString(
    entries,
    "publisher",
    input.publisher ?? primaryGroup.publisher,
  );
  setOptionalString(entries, "isbn", input.isbn ?? primaryGroup.isbn);
  setOptionalString(
    entries,
    "language",
    input.language ?? primaryGroup.language,
  );
  setOptionalString(
    entries,
    "jurisdiction",
    input.jurisdiction ?? primaryGroup.jurisdiction,
  );
  setOptionalString(
    entries,
    "primaryActEli",
    input.primaryActEli ?? primaryGroup.primaryActEli,
  );
  return Object.fromEntries(entries);
};

type LocalImportFile = {
  readonly filePath: string;
  readonly mimeType: string;
};

/**
 * Checks every file before the first is uploaded, so that one that cannot be
 * imported leaves nothing on the server. The bytes are read again for the
 * upload: a batch may be larger than the memory for it.
 */
const checkLocalFiles = async (
  readLocalFile: ImportLibraryDependencies["readLocalFile"],
  filePaths: readonly string[],
): Promise<Result<LocalImportFile[], ImportLibraryFailure>> => {
  const files: LocalImportFile[] = [];
  for (const filePath of filePaths) {
    const mimeType = mimeTypeForLibraryFile(filePath);
    if (mimeType === null) {
      return Result.err({
        type: "local",
        message: `Unsupported file type for "${filePath}". Expected ${EXPECTED_EXTENSIONS}.`,
      });
    }
    const localFile = await readLocalFile(filePath);
    if (Result.isError(localFile)) {
      return Result.err({
        type: "local",
        message: `"${filePath}": ${localFile.error}`,
      });
    }
    const { byteLength } = localFile.value.bytes;
    if (byteLength === 0) {
      return Result.err({
        type: "local",
        message: `File "${filePath}" is empty.`,
      });
    }
    if (mimeType === MARKDOWN_MIME_TYPE && byteLength > MARKDOWN_MAX_BYTES) {
      return Result.err({
        type: "local",
        message: `File "${filePath}" is larger than ${String(LIBRARY_MARKDOWN_MAX_MEGABYTES)} MB, the most a Markdown file may have; split the book into several files.`,
      });
    }
    files.push({ filePath, mimeType });
  }
  return Result.ok(files);
};

const stageLibraryUploads = async ({
  dependencies,
  filePaths,
}: {
  readonly dependencies: ImportLibraryDependencies;
  readonly filePaths: readonly string[];
}): Promise<Result<UploadedPartRef[], ImportLibraryFailure>> => {
  const checked = await checkLocalFiles(dependencies.readLocalFile, filePaths);
  if (Result.isError(checked)) {
    return checked;
  }
  const uploads: UploadedPartRef[] = [];
  for (const { filePath, mimeType } of checked.value) {
    const localFile = await dependencies.readLocalFile(filePath);
    if (Result.isError(localFile)) {
      return Result.err({ type: "local", message: localFile.error });
    }
    const { bytes, sha256Hex } = localFile.value;
    const reserved = await dependencies.invoke(
      LIBRARY_IMPORT_CAPABILITIES.reserve,
      {
        body: {
          mimeType,
          size: bytes.byteLength,
          sha256Hex,
        },
      },
    );
    const uploaded = await completePresignedUpload({
      capability: LIBRARY_IMPORT_CAPABILITIES.reserve,
      reserved,
      bytes,
      put: dependencies.put,
    });
    if (Result.isError(uploaded)) {
      return uploaded;
    }
    uploads.push({
      uploadId: uploaded.value.uploadId,
      fileName: path.basename(filePath),
      mimeType,
    });
  }
  return Result.ok(uploads);
};

const validateImportLibraryInput = (
  input: ImportLibraryInput,
): Result<CliLibraryImportMode, ImportLibraryFailure> => {
  if (input.filePaths.length === 0) {
    return Result.err({
      type: "local",
      message: `Provide at least one --file path (${EXPECTED_EXTENSIONS}).`,
    });
  }
  if (input.filePaths.length > LIBRARY_IMPORT_MAX_FILES) {
    return Result.err({
      type: "local",
      message: `At most ${String(LIBRARY_IMPORT_MAX_FILES)} files can be imported in a single batch.`,
    });
  }
  const mode = resolveImportMode(input);
  if (
    mode === "new_work" &&
    (input.workId !== undefined || input.editionId !== undefined)
  ) {
    return Result.err({
      type: "local",
      message:
        "--work-id and --edition-id cannot be used when --mode is new_work.",
    });
  }
  if (mode === "new_edition") {
    if (input.workId === undefined) {
      return Result.err({
        type: "local",
        message: "--work-id is required when --mode is new_edition.",
      });
    }
    if (input.editionId !== undefined) {
      return Result.err({
        type: "local",
        message: "--edition-id cannot be combined with --mode new_edition.",
      });
    }
  }
  if (mode === "append_parts") {
    if (input.editionId === undefined) {
      return Result.err({
        type: "local",
        message: "--edition-id is required when --mode is append_parts.",
      });
    }
    if (input.workId !== undefined) {
      return Result.err({
        type: "local",
        message:
          "--work-id cannot be combined with --edition-id / append_parts.",
      });
    }
  }
  if (mode !== "new_work" && (input.collectionIds?.length ?? 0) > 0) {
    return Result.err({
      type: "local",
      message:
        "--collection is only supported when creating a new work; manage collections on existing works with library.works.collections.update.",
    });
  }
  return Result.ok(mode);
};

export const importLibraryFiles = async ({
  dependencies,
  input,
}: {
  readonly dependencies: ImportLibraryDependencies;
  readonly input: ImportLibraryInput;
}): Promise<Result<ImportLibraryResult, ImportLibraryFailure>> => {
  const validatedMode = validateImportLibraryInput(input);
  if (Result.isError(validatedMode)) {
    return validatedMode;
  }
  const mode = validatedMode.value;

  const staged = await stageLibraryUploads({
    dependencies,
    filePaths: input.filePaths,
  });
  if (Result.isError(staged)) {
    return staged;
  }
  const uploads = staged.value;

  const inspected = await dependencies.invoke(
    LIBRARY_IMPORT_CAPABILITIES.inspect,
    {
      body: {
        uploads,
        // The links are checked for the edition this command imports into,
        // whichever one the plan would suggest.
        target:
          mode === "append_parts"
            ? { type: "existing_edition", editionId: input.editionId }
            : { type: "new_edition" },
      },
    },
  );
  if (inspected.status !== "ok") {
    return Result.err(invocationFailure(inspected));
  }
  const parsedPreview = v.safeParse(
    inspectLibraryResponseSchema,
    inspected.payload,
  );
  if (!parsedPreview.success) {
    return Result.err({
      type: "server-response",
      message: `${LIBRARY_IMPORT_CAPABILITIES.inspect} returned an unexpected response`,
    });
  }
  const preview: InspectLibraryResponse = parsedPreview.output;
  if (input.dryRun === true) {
    return Result.ok({ dryRun: true, preview });
  }

  for (const { filename, statedLinks } of preview.files) {
    if (statedLinks?.type === "unreadable") {
      return Result.err({
        type: "local",
        message: `"${filename}" cannot be imported: ${statedLinks.message}`,
      });
    }
  }

  if (preview.plan.groups.length > 1) {
    return Result.err({
      type: "local",
      message: `Inspection detected ${String(preview.plan.groups.length)} separate works; run 'stella library import' once per book or use --dry-run to review the groups.`,
    });
  }
  const primaryGroup = preview.plan.groups.at(0);
  const parts = primaryGroup?.parts ?? [];
  if (primaryGroup === undefined || parts.length === 0) {
    return Result.err({
      type: "server-response",
      message: "Import inspection returned no importable parts.",
    });
  }

  const manifest = buildCommitManifest({
    input,
    mode,
    primaryGroup,
    parts,
    uploads,
    hasMultipleGroups: preview.plan.groups.length > 1,
  });
  const committed = await dependencies.invoke(
    LIBRARY_IMPORT_CAPABILITIES.commit,
    {
      body: { manifest, uploads },
    },
  );
  if (committed.status !== "ok") {
    return Result.err(invocationFailure(committed));
  }
  const parsedCommit = v.safeParse(
    commitLibraryImportResponseSchema,
    committed.payload,
  );
  if (!parsedCommit.success) {
    return Result.err({
      type: "server-response",
      message: `${LIBRARY_IMPORT_CAPABILITIES.commit} returned an unexpected response`,
    });
  }

  const stripTerminalControls = (value: string): string =>
    value.replace(/\p{Cc}+/gu, " ").trim();

  const imported: CommitLibraryImportResult = {
    ...parsedCommit.output,
    mode,
    title: stripTerminalControls(input.title ?? primaryGroup.suggestedTitle),
  };

  const collectionIds = input.collectionIds ?? [];
  if (collectionIds.length > 0 && imported.parseStatus !== "failed") {
    const assigned = await dependencies.invoke(
      LIBRARY_IMPORT_CAPABILITIES.assignCollections,
      {
        params: { workId: imported.workId },
        body: { collectionIds },
      },
    );
    if (assigned.status !== "ok") {
      const failure = invocationFailure(assigned);
      const collectionError =
        failure.type === "client"
          ? failure.error.message
          : "Collection assignment capability returned an error.";
      return Result.ok({
        dryRun: false,
        imported: { ...imported, collectionError },
      });
    }
    return Result.ok({
      dryRun: false,
      imported: { ...imported, collectionIds },
    });
  }

  return Result.ok({ dryRun: false, imported });
};
