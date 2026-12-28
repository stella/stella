import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { isApiDate } from "@stll/api-contract/api-date";
import { displayNameSchema } from "@stll/api-contract/display-name";
import { RECOGNISED_DOCUMENT_FORMATS } from "@stll/api-contract/document-format";
import {
  UPLOAD_DOCUMENT_MAX_BYTES,
  UPLOAD_FILE_MIN_BYTES,
} from "@stll/api-contract/limits";
import { OCTET_STREAM_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import type { ZipEntry } from "@stll/docx-core/zip";
import { normalizeUnicode } from "@stll/text-normalize";

import { id, manifest } from "./linked-schema";
import type { SourceItem } from "./linked-schema";
import { migrationRows, migrationTables } from "./migration-tables";

export type { SourceItem } from "./linked-schema";

type MigrationMatter = {
  id: string;
  name: string;
  reference?: string;
  client?: string;
};

export type MigrationPackage = {
  matters: MigrationMatter[];
  records: SourceItem[];
  files: File[];
};

export const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
const MAX_MATTERS = 10_000;
const MAX_DOCUMENTS = 10_000;
const MAX_REFERENCE_LENGTH = 64;
const DOCUMENT_PREFIX = "documents/";

const matterList = v.pipe(
  v.array(
    v.strictObject({
      id,
      name: displayNameSchema(),
      reference: v.optional(
        v.pipe(v.string(), v.trim(), v.maxLength(MAX_REFERENCE_LENGTH)),
      ),
      client: v.optional(displayNameSchema({ allowEmpty: true })),
    }),
  ),
  v.nonEmpty(),
  v.maxLength(MAX_MATTERS),
);

export class MigrationPackageError extends TaggedError(
  "MigrationPackageError",
)<{
  message: string;
}> {}

const invalid = (message: string) =>
  Result.err(new MigrationPackageError({ message }));

const readManifest = async (
  entry: ZipEntry,
): Promise<Result<unknown, MigrationPackageError>> => {
  if (!entry.size || entry.size > MAX_MANIFEST_BYTES) {
    return invalid("Invalid migration manifest size");
  }
  return await Result.tryPromise({
    try: async (): Promise<unknown> => {
      const bytes = await entry.arrayBuffer();
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (migrationTables.includes(entry.path)) {
        return migrationRows(entry.path, text);
      }
      const parsed: unknown = JSON.parse(text);
      return parsed;
    },
    catch: () =>
      new MigrationPackageError({
        message: migrationTables.includes(entry.path)
          ? "Invalid migration CSV"
          : "Invalid migration JSON",
      }),
  });
};

const readMatters = (
  data: unknown,
): Result<MigrationMatter[], MigrationPackageError> => {
  const parsed = v.safeParse(matterList, data);
  if (!parsed.success) {
    return invalid("Invalid matters manifest");
  }
  const ids = new Set<string>();
  const references = new Set<string>();
  const unnumberedMatters = new Set<string>();
  const matters: MigrationMatter[] = [];
  for (const { id: sourceId, name, reference, client } of parsed.output) {
    const key = reference
      ? normalizeUnicode(reference.replace(/\s+/gu, " "), "NFC").toLowerCase()
      : JSON.stringify([client ?? "", name]).toLowerCase();
    const seen = reference ? references : unnumberedMatters;
    if (ids.has(sourceId) || seen.has(key)) {
      return invalid("Duplicate matter");
    }
    ids.add(sourceId);
    seen.add(key);
    matters.push({
      id: sourceId,
      name,
      ...(reference && { reference }),
      ...(client && { client }),
    });
  }
  return Result.ok(matters);
};

const readRecords = (
  data: unknown,
): Result<SourceItem[], MigrationPackageError> => {
  const parsed = v.safeParse(manifest, data);
  if (!parsed.success) {
    return invalid("Invalid linked records manifest");
  }
  return Result.ok(
    parsed.output.map((record) => {
      if (record.kind !== "document") {
        return record;
      }
      return { ...record, fileName: normalizeUnicode(record.fileName, "NFC") };
    }),
  );
};

const validBasename = (name: string) =>
  Boolean(name) &&
  name === name.trim() &&
  name !== "." &&
  name !== ".." &&
  !/[/\\:]/u.test(name);

const documentEntries = (archive: ZipArchive, csv: boolean) => {
  const documents = new Map<string, ZipEntry>();
  for (const entry of archive.entries()) {
    const isTable = csv
      ? migrationTables.includes(entry.path)
      : entry.path === "matters.json" || entry.path === "records.json";
    if (isTable || entry.path === DOCUMENT_PREFIX) {
      continue;
    }
    const name = normalizeUnicode(
      entry.path.slice(DOCUMENT_PREFIX.length),
      "NFC",
    );
    if (
      !entry.path.startsWith(DOCUMENT_PREFIX) ||
      !validBasename(name) ||
      entry.size < UPLOAD_FILE_MIN_BYTES ||
      entry.size > UPLOAD_DOCUMENT_MAX_BYTES ||
      documents.has(name)
    ) {
      return invalid("Invalid migration document");
    }
    documents.set(name, entry);
  }
  return Result.ok(documents);
};

const validPackageRecord = (record: SourceItem) => {
  switch (record.kind) {
    case "invoice":
      // A package creates new matters. Only a manual line can be billed
      // before there are approved time entries in the destination matter.
      return (
        Boolean(record.line) &&
        isApiDate(record.invoiceDate) &&
        (!record.dueDate || isApiDate(record.dueDate))
      );
    case "task":
      return !record.dueDate || isApiDate(record.dueDate);
    case "time":
      return isApiDate(record.dateWorked);
    case "contact":
    case "document":
      return true;
    default:
      record satisfies never;
      return panic("Unknown migration record");
  }
};

const resolveDocuments = (
  matters: MigrationMatter[],
  records: SourceItem[],
  documents: Map<string, ZipEntry>,
) => {
  const matterIds = new Set(matters.map((matter) => matter.id));
  const keys = new Set<string>();
  const selected: ZipEntry[] = [];
  for (const record of records) {
    const key = JSON.stringify([record.matterId, record.kind, record.id]);
    if (
      !matterIds.has(record.matterId) ||
      keys.has(key) ||
      !validPackageRecord(record)
    ) {
      return invalid("Invalid linked record or matter");
    }
    keys.add(key);
    if (record.kind === "document") {
      const entry = documents.get(record.fileName);
      if (!entry) {
        return invalid("Missing or repeated document");
      }
      documents.delete(record.fileName);
      selected.push(entry);
    }
  }
  if (documents.size) {
    return invalid("Unreferenced migration document");
  }
  return Result.ok(selected);
};

const readArchive = async (file: File) => {
  if (!file.size || file.size > MAX_PACKAGE_BYTES) {
    return invalid("Invalid migration archive size");
  }
  return await Result.tryPromise({
    try: async () =>
      await ZipArchive.read(await file.arrayBuffer(), {
        limits: {
          maxEntries: MAX_DOCUMENTS + migrationTables.length + 1,
          maxTotalBytes: MAX_PACKAGE_BYTES,
          maxEntryBytes: UPLOAD_DOCUMENT_MAX_BYTES,
        },
      }),
    catch: () =>
      new MigrationPackageError({ message: "Unreadable migration archive" }),
  });
};

const readFiles = async (entries: ZipEntry[]) => {
  const mimeByExtension = new Map(
    RECOGNISED_DOCUMENT_FORMATS.flatMap((format) =>
      format.extensions.map(
        (extension) => [extension, format.mimeTypes[0]] as const,
      ),
    ),
  );

  const files: File[] = [];
  for (const entry of entries) {
    const name = normalizeUnicode(
      entry.path.slice(DOCUMENT_PREFIX.length),
      "NFC",
    );
    const type =
      mimeByExtension.get(name.slice(name.lastIndexOf(".")).toLowerCase()) ??
      OCTET_STREAM_MIME_TYPE;
    files.push(
      new File([await entry.arrayBuffer()], name, {
        type,
        lastModified: entry.modified.getTime(),
      }),
    );
  }
  return files;
};

const readLinkedTables = async (
  archive: ZipArchive,
  csv: boolean,
): Promise<Result<SourceItem[], MigrationPackageError>> => {
  const paths = csv
    ? migrationTables.filter((path) => path !== "matters.csv")
    : ["records.json"];
  const records: unknown[] = [];
  for (const path of paths) {
    const entry = archive.entry(path);
    if (!entry) {
      continue;
    }
    const data = await readManifest(entry);
    if (data.isErr()) {
      return Result.err(data.error);
    }
    if (!Array.isArray(data.value) || !data.value.length) {
      return invalid("Invalid linked records manifest");
    }
    for (const row of data.value) {
      records.push(row);
    }
  }
  return records.length ? readRecords(records) : Result.ok([]);
};

/** Decode and validate the entire package before either importer can create a matter. */
export const readMigrationPackage = async (
  file: File,
): Promise<Result<MigrationPackage, MigrationPackageError>> =>
  await Result.gen(async function* () {
    const archive = yield* Result.await(readArchive(file));
    const table = archive.entry("matters.csv");
    const documents = yield* documentEntries(archive, Boolean(table));
    const root = table ?? archive.entry("matters.json");
    if (!root) {
      return invalid("Missing matters manifest");
    }
    const data = yield* Result.await(readManifest(root));
    const matters = yield* readMatters(data);
    const records = yield* Result.await(
      readLinkedTables(archive, Boolean(table)),
    );
    const entries = yield* resolveDocuments(matters, records, documents);
    const files = yield* Result.await(
      Result.tryPromise({
        try: async () => await readFiles(entries),
        catch: () =>
          new MigrationPackageError({
            message: "Unreadable migration document",
          }),
      }),
    );
    return Result.ok({ matters, records, files });
  });
