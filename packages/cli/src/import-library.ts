import { Result } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { apiFetch } from "./api-fetch.js";

const MAX_IMPORT_FILES = 100;
const INSPECT_TIMEOUT_MS = 60_000;
const COMMIT_TIMEOUT_MS = 300_000;
const COLLECTIONS_TIMEOUT_MS = 30_000;

export const LIBRARY_IMPORT_MODES = [
  "new_work",
  "new_edition",
  "append_parts",
] as const;

export type LibraryImportMode = (typeof LIBRARY_IMPORT_MODES)[number];

export const LIBRARY_WORK_KINDS = [
  "commentary",
  "monograph",
  "textbook",
  "manual",
  "other",
] as const;

export type LibraryWorkKind = (typeof LIBRARY_WORK_KINDS)[number];

export const LIBRARY_PARSE_STATUSES = [
  "queued",
  "processing",
  "ready",
  "incomplete",
  "failed",
] as const;

export type LibraryParseStatus = (typeof LIBRARY_PARSE_STATUSES)[number];

const EXTENSION_TO_MIME: Readonly<Record<string, string>> = {
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pdf": "application/pdf",
  ".epub": "application/epub+zip",
};

export type ImportLibraryInput = {
  readonly filePaths: readonly string[];
  readonly mode?: LibraryImportMode | undefined;
  readonly workId?: string | undefined;
  readonly editionId?: string | undefined;
  readonly title?: string | undefined;
  readonly authors?: readonly string[] | undefined;
  readonly workKind?: LibraryWorkKind | undefined;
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

export type InspectLibraryWarning = {
  readonly kind: string;
  readonly message: string;
};

export type InspectLibraryPart = {
  readonly fileIndex: number;
  readonly logicalPartId: string;
  readonly ordinal: number;
  readonly filename: string;
  readonly partLabel: string;
  readonly volumeLabel: string | null;
  readonly sequenceNumber: number | null;
  readonly warnings: readonly InspectLibraryWarning[];
};

export type InspectLibraryGroupProposal = {
  readonly groupId: string;
  readonly suggestedTitle: string;
  readonly titleSource: string;
  readonly authors: readonly string[];
  readonly editionLabel: string;
  readonly publicationYear: number | null;
  readonly publisher: string | null;
  readonly isbn: string | null;
  readonly language: string | null;
  readonly jurisdiction: string | null;
  readonly primaryActEli: string | null;
  readonly parts: readonly InspectLibraryPart[];
  readonly warnings: readonly InspectLibraryWarning[];
};

export type InspectLibraryResponse = {
  readonly plan: {
    readonly recommendedMode:
      "one_book" | "separate_books" | "attach_existing_edition";
    readonly totalFiles: number;
    readonly groups: readonly InspectLibraryGroupProposal[];
  };
};

export type CommitLibraryImportResponse = {
  readonly workId: string;
  readonly editionId: string;
  readonly revisionId: string;
  readonly partCount: number;
  readonly parseStatus: LibraryParseStatus;
  readonly parseError: string | null;
  readonly sectionCount: number;
  readonly mode: LibraryImportMode;
  readonly title?: string | undefined;
  readonly collectionIds?: readonly string[];
};

export type ImportLibraryResult =
  | { readonly dryRun: true; readonly preview: InspectLibraryResponse }
  | { readonly dryRun: false; readonly imported: CommitLibraryImportResponse };

export type ImportLibraryFailure =
  | { readonly type: "validation"; readonly message: string }
  | { readonly type: "auth"; readonly message: string }
  | {
      readonly type: "server";
      readonly status: number;
      readonly message: string;
      readonly code?: string | undefined;
    }
  | { readonly type: "network"; readonly message: string };

export type ImportLibraryDependencies = {
  readonly serverUrl: string;
  readonly token: string;
  readonly readLocalFile: (filePath: string) => Promise<Uint8Array>;
  readonly fetchFn: typeof apiFetch;
};

export const createImportLibraryDependencies = ({
  serverUrl,
  token,
}: {
  readonly serverUrl: string;
  readonly token: string;
}): ImportLibraryDependencies => ({
  serverUrl,
  token,
  readLocalFile: async (filePath) => new Uint8Array(await readFile(filePath)),
  fetchFn: apiFetch,
});

const mimeTypeForLibraryFile = (filePath: string): string | null => {
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_TO_MIME[ext] ?? null;
};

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
  editionLabel: v.string(),
  publicationYear: v.nullable(v.number()),
  publisher: v.nullable(v.string()),
  isbn: v.nullable(v.string()),
  language: v.nullable(v.string()),
  jurisdiction: v.nullable(v.string()),
  primaryActEli: v.nullable(v.string()),
  parts: v.array(inspectPlannedPartSchema),
  warnings: v.array(inspectWarningSchema),
});

const inspectLibraryResponseSchema = v.object({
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
});

const readStringProperty = (value: object, key: string): string | undefined => {
  if (!(key in value)) {
    return undefined;
  }
  const entry = Object.getOwnPropertyDescriptor(value, key);
  return typeof entry?.value === "string" ? entry.value : undefined;
};

const parseServerError = async (
  response: Response,
  stepLabel: string,
): Promise<ImportLibraryFailure> => {
  const bodyResult = await Result.tryPromise({
    try: async () => await response.text(),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  let message = `${stepLabel} failed with HTTP ${String(response.status)}`;
  let code: string | undefined;
  if (Result.isOk(bodyResult) && bodyResult.value.length > 0) {
    const parsed = Result.try((): unknown => JSON.parse(bodyResult.value));
    if (
      Result.isOk(parsed) &&
      typeof parsed.value === "object" &&
      parsed.value !== null
    ) {
      const serverMessage =
        readStringProperty(parsed.value, "message") ??
        readStringProperty(parsed.value, "error");
      if (serverMessage !== undefined) {
        message = serverMessage;
      }
      code = readStringProperty(parsed.value, "code");
    }
  }
  if (response.status === 401 || response.status === 403) {
    return { type: "auth", message };
  }
  return { type: "server", status: response.status, message, code };
};

const buildFilesFormData = (
  loadedFiles: readonly {
    readonly fileName: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
  }[],
): FormData => {
  const form = new FormData();
  for (const item of loadedFiles) {
    const copy = new Uint8Array(item.bytes.byteLength);
    copy.set(item.bytes);
    form.append(
      "files",
      new File([copy], item.fileName, { type: item.mimeType }),
    );
  }
  return form;
};

const resolveImportMode = (input: ImportLibraryInput): LibraryImportMode => {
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

const buildCommitManifest = ({
  input,
  mode,
  primaryGroup,
  parts,
}: {
  readonly input: ImportLibraryInput;
  readonly mode: LibraryImportMode;
  readonly primaryGroup: InspectLibraryGroupProposal;
  readonly parts: readonly InspectLibraryPart[];
}): Record<string, unknown> => {
  const entries = new Map<string, unknown>([
    ["mode", mode],
    [
      "parts",
      parts.map((part) => ({
        fileIndex: part.fileIndex,
        logicalPartId: part.logicalPartId,
        partLabel: part.partLabel,
        ...(part.volumeLabel !== null ? { volumeLabel: part.volumeLabel } : {}),
      })),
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

const assignLibraryCollections = async ({
  dependencies,
  baseUrl,
  authHeaders,
  workId,
  collectionIds,
}: {
  readonly dependencies: ImportLibraryDependencies;
  readonly baseUrl: string;
  readonly authHeaders: Readonly<Record<string, string>>;
  readonly workId: string;
  readonly collectionIds: readonly string[];
}): Promise<Result<void, ImportLibraryFailure>> => {
  const fileResult = await Result.tryPromise({
    try: async () =>
      await dependencies.fetchFn(
        `${baseUrl}/v1/library/works/${encodeURIComponent(workId)}/collections`,
        {
          method: "PUT",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ collectionIds }),
          signal: AbortSignal.timeout(COLLECTIONS_TIMEOUT_MS),
        },
      ),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  if (Result.isError(fileResult)) {
    return Result.err({
      type: "network",
      message: `Imported work ${workId}, but assigning collections failed: ${fileResult.error}`,
    });
  }
  if (!fileResult.value.ok) {
    return Result.err(
      await parseServerError(fileResult.value, "Assign collections"),
    );
  }
  return Result.ok(undefined);
};

export const importLibraryFiles = async ({
  dependencies,
  input,
}: {
  readonly dependencies: ImportLibraryDependencies;
  readonly input: ImportLibraryInput;
}): Promise<Result<ImportLibraryResult, ImportLibraryFailure>> => {
  if (input.filePaths.length === 0) {
    return Result.err({
      type: "validation",
      message: "Provide at least one --file path (.docx, .pdf, or .epub).",
    });
  }
  if (input.filePaths.length > MAX_IMPORT_FILES) {
    return Result.err({
      type: "validation",
      message: `At most ${String(MAX_IMPORT_FILES)} files can be imported in a single batch.`,
    });
  }

  const mode = resolveImportMode(input);
  if (mode === "new_edition" && input.workId === undefined) {
    return Result.err({
      type: "validation",
      message: "--work-id is required when --mode is new_edition.",
    });
  }
  if (mode === "append_parts" && input.editionId === undefined) {
    return Result.err({
      type: "validation",
      message: "--edition-id is required when --mode is append_parts.",
    });
  }

  const loadedFiles: {
    readonly fileName: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
  }[] = [];

  for (const filePath of input.filePaths) {
    const mimeType = mimeTypeForLibraryFile(filePath);
    if (mimeType === null) {
      return Result.err({
        type: "validation",
        message: `Unsupported file type for "${filePath}". Expected .docx, .pdf, or .epub.`,
      });
    }
    const readResult = await Result.tryPromise({
      try: async () => await dependencies.readLocalFile(filePath),
      catch: (cause) =>
        cause instanceof Error ? cause.message : String(cause),
    });
    if (Result.isError(readResult)) {
      return Result.err({
        type: "validation",
        message: `Could not read "${filePath}": ${readResult.error}`,
      });
    }
    if (readResult.value.byteLength === 0) {
      return Result.err({
        type: "validation",
        message: `File "${filePath}" is empty.`,
      });
    }
    loadedFiles.push({
      fileName: path.basename(filePath),
      mimeType,
      bytes: readResult.value,
    });
  }

  const baseUrl = dependencies.serverUrl.replace(/\/+$/u, "");
  const authHeaders = {
    Authorization: `Bearer ${dependencies.token}`,
  };

  const inspectResult = await Result.tryPromise({
    try: async () =>
      await dependencies.fetchFn(`${baseUrl}/v1/library/imports/inspect`, {
        method: "POST",
        headers: authHeaders,
        body: buildFilesFormData(loadedFiles),
        signal: AbortSignal.timeout(INSPECT_TIMEOUT_MS),
      }),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  if (Result.isError(inspectResult)) {
    return Result.err({
      type: "network",
      message: `Inspect request failed: ${inspectResult.error}`,
    });
  }
  if (!inspectResult.value.ok) {
    return Result.err(
      await parseServerError(inspectResult.value, "Inspect import"),
    );
  }
  const parsedPreview = v.safeParse(
    inspectLibraryResponseSchema,
    await inspectResult.value.json(),
  );
  if (!parsedPreview.success) {
    return Result.err({
      type: "server",
      status: inspectResult.value.status,
      message: "Unexpected response shape from /v1/library/imports/inspect.",
    });
  }
  const preview: InspectLibraryResponse = parsedPreview.output;
  if (input.dryRun === true) {
    return Result.ok({ dryRun: true, preview });
  }

  const primaryGroup = preview.plan.groups.at(0);
  const parts = preview.plan.groups.flatMap((group) => group.parts);
  if (primaryGroup === undefined || parts.length === 0) {
    return Result.err({
      type: "server",
      status: inspectResult.value.status,
      message: "Import inspection returned no importable parts.",
    });
  }

  const commitForm = buildFilesFormData(loadedFiles);
  commitForm.set(
    "manifestJson",
    JSON.stringify(buildCommitManifest({ input, mode, primaryGroup, parts })),
  );

  const commitResult = await Result.tryPromise({
    try: async () =>
      await dependencies.fetchFn(`${baseUrl}/v1/library/imports/commit`, {
        method: "POST",
        headers: authHeaders,
        body: commitForm,
        signal: AbortSignal.timeout(COMMIT_TIMEOUT_MS),
      }),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  if (Result.isError(commitResult)) {
    return Result.err({
      type: "network",
      message: `Import commit request failed: ${commitResult.error}`,
    });
  }
  if (!commitResult.value.ok) {
    return Result.err(
      await parseServerError(commitResult.value, "Commit import"),
    );
  }
  const parsedCommit = v.safeParse(
    commitLibraryImportResponseSchema,
    await commitResult.value.json(),
  );
  if (!parsedCommit.success) {
    return Result.err({
      type: "server",
      status: commitResult.value.status,
      message: "Unexpected response shape from /v1/library/imports/commit.",
    });
  }
  const imported: CommitLibraryImportResponse = {
    ...parsedCommit.output,
    mode,
    title: input.title ?? primaryGroup.suggestedTitle,
  };

  const collectionIds = input.collectionIds ?? [];
  if (collectionIds.length > 0 && imported.parseStatus !== "failed") {
    const assigned = await assignLibraryCollections({
      dependencies,
      baseUrl,
      authHeaders,
      workId: imported.workId,
      collectionIds,
    });
    if (Result.isError(assigned)) {
      return assigned;
    }
    return Result.ok({
      dryRun: false,
      imported: { ...imported, collectionIds },
    });
  }

  return Result.ok({ dryRun: false, imported });
};
