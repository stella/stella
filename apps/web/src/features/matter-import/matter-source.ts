import { Result } from "better-result";
import * as v from "valibot";

import { ClientOperationError } from "@/lib/errors/client";

import { detectMatterExport, spreadsheetKey } from "./matter-export";
import {
  hasColumnConflict,
  suggestMatterMapping,
  UNMAPPED,
} from "./matter-import.logic";
import type {
  MatterChoice,
  MatterMapping,
  MatterResult,
} from "./matter-import.logic";
import type { MigrationPackage } from "./migration-package";

/**
 * A reader owns the source format. It can flatten linked records, supply
 * stable source keys and recommend columns, but never performs writes.
 * IDs stay separate from the user-facing matter reference.
 */
export type MatterSource<Input> = (input: Input) => Promise<
  Result<
    {
      headers: string[];
      records: { id: string; cells: string[]; row?: number }[];
      mapping?: MatterMapping;
      linked?: Pick<MigrationPackage, "records" | "files">;
    },
    ClientOperationError
  >
>;

export const prepareMatterSource = async <Input>(
  read: MatterSource<Input>,
  input: Input,
) => {
  const source = await read(input);
  if (source.isErr()) {
    return Result.err(source.error);
  }
  const {
    headers,
    records,
    mapping = suggestMatterMapping(headers),
  } = source.value;
  const ids = new Set<string>();
  if (
    !records.length ||
    records.length > 10_000 ||
    !headers.length ||
    headers.length > 256 ||
    Object.values(mapping).some(
      (i) => !Number.isInteger(i) || i < -1 || i >= headers.length,
    )
  ) {
    return Result.err(invalidRecords());
  }
  for (const { id: rawId, cells } of records) {
    const id = rawId.trim();
    if (
      !id ||
      id.length > 512 ||
      ids.has(id) ||
      cells.length > headers.length
    ) {
      return Result.err(invalidRecords());
    }
    ids.add(id);
  }
  return Result.ok({
    headers,
    ...(source.value.linked && { linked: source.value.linked }),
    rows: records.map((record) => record.cells),
    mapping,
    sourceIds: [...ids],
    rowNumbers: records.map((record, i) => record.row ?? i + 1),
  });
};

const spreadsheet: MatterSource<File> = async (file) => {
  const table = await Result.tryPromise(async () => {
    const { readImportTableWithRows } =
      await import("@/lib/files/read-import-table");
    return await readImportTableWithRows(file);
  });
  if (table.isErr() || table.value.isErr()) {
    return Result.err(invalidRecords());
  }
  const { headers, rows, rowNumbers } = table.value.value;
  const layout = detectMatterExport(headers);
  if (layout === "ambiguous") {
    return Result.err(invalidRecords());
  }
  const key = spreadsheetKey(layout, rows);
  return Result.ok({
    headers,
    ...(layout && { mapping: layout.mapping }),
    records: rows.map((cells, index) => {
      const row = rowNumbers[index] ?? index + 2;
      return {
        id: key === undefined ? String(row) : (cells[key] ?? ""),
        row,
        cells,
      };
    }),
  });
};

const invalidRecords = () =>
  new ClientOperationError({
    action: "read-matter-source",
    message: "Invalid matter import records",
  });

const recordSchema = v.record(
  v.string(),
  v.nullable(v.union([v.string(), v.number(), v.boolean()])),
);
const jsonRecords: MatterSource<File> = async (file) => {
  if (file.size > 5 * 1024 * 1024) {
    return Result.err(invalidRecords());
  }
  const parsed = await Result.tryPromise(async (): Promise<unknown> =>
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      ),
    ),
  );
  if (parsed.isErr()) {
    return Result.err(invalidRecords());
  }
  const raw = parsed.value;
  if (!Array.isArray(raw) || raw.length > 10_000) {
    return Result.err(invalidRecords());
  }
  const checked = v.safeParse(v.array(recordSchema), raw);
  if (!checked.success) {
    return Result.err(invalidRecords());
  }
  const data = checked.output;
  const headers = [...new Set(data.flatMap((row) => Object.keys(row)))];
  if (headers.length > 256) {
    return Result.err(invalidRecords());
  }
  const records = [];
  for (const [index, record] of data.entries()) {
    const id = record["id"];
    if (
      typeof id === "boolean" ||
      (typeof id === "number" && !Number.isSafeInteger(id))
    ) {
      return Result.err(invalidRecords());
    }
    records.push({
      row: index + 1,
      id:
        id === undefined || id === null
          ? `row:${String(index + 1)}`
          : String(id),
      cells: headers.map((key) =>
        Object.hasOwn(record, key) ? String(record[key] ?? "") : "",
      ),
    });
  }
  return Result.ok({ headers, records });
};

const archive: MatterSource<File> = async (file) => {
  const loaded = await Result.tryPromise(async () => {
    const { readMigrationPackage } = await import("./migration-package");
    return await readMigrationPackage(file);
  });
  if (loaded.isErr() || loaded.value.isErr()) {
    return Result.err(invalidRecords());
  }
  const { matters, records, files } = loaded.value.value;
  return Result.ok({
    headers: ["name", "reference", "client"],
    records: matters.map(({ id, name, reference, client }) => ({
      id,
      cells: [name, reference ?? "", client ?? ""],
    })),
    ...(records.length > 0 && { linked: { records, files } }),
  });
};

const readers: readonly (readonly [string, MatterSource<File>])[] = [
  [".csv", spreadsheet],
  [".tsv", spreadsheet],
  [".xlsx", spreadsheet],
  [".json", jsonRecords],
  [".zip", archive],
];
export const MATTER_SOURCE_ACCEPT = readers.map(([ext]) => ext).join(",");
export const readMatterSource = async (file: File) => {
  const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  const reader = readers.find(([ext]) => ext === extension)?.[1];
  if (!reader) {
    return Result.err(invalidRecords());
  }
  return prepareMatterSource(reader, file);
};

const mappingSchema = v.strictObject({
  name: v.number(),
  client: v.number(),
  reference: v.number(),
});
const validMapping = (mapping: MatterMapping, columnCount: number) =>
  mapping.name !== UNMAPPED &&
  !hasColumnConflict(mapping) &&
  Object.values(mapping).every(
    (i) => Number.isInteger(i) && i >= UNMAPPED && i < columnCount,
  );

export const readMappingFile = async (file: File) => {
  if (file.size > 16 * 1024 * 1024) {
    return Result.err(invalidRecords());
  }
  return await Result.tryPromise(async (): Promise<unknown> =>
    JSON.parse(await file.text()),
  );
};

export const loadProfile = (input: unknown, headers: string[]) => {
  const profile = v.safeParse(
    v.strictObject({
      version: v.literal(1),
      headers: v.array(v.string()),
      mapping: mappingSchema,
    }),
    input,
  );
  if (
    !profile.success ||
    !validMapping(profile.output.mapping, profile.output.headers.length)
  ) {
    return null;
  }
  const { headers: saved, mapping } = profile.output;
  if (
    saved.length === headers.length &&
    saved.every((value, i) => value === headers[i])
  ) {
    return mapping;
  }
  const remap = (index: number) => {
    if (index === UNMAPPED) {
      return UNMAPPED;
    }
    const field = saved[index];
    if (
      !field ||
      saved.indexOf(field) !== saved.lastIndexOf(field) ||
      !headers.includes(field) ||
      headers.indexOf(field) !== headers.lastIndexOf(field)
    ) {
      return null;
    }
    return headers.indexOf(field);
  };
  const name = remap(mapping.name);
  const reference = remap(mapping.reference);
  const client = remap(mapping.client);
  if (name === null || reference === null || client === null) {
    return null;
  }
  return { name, reference, client };
};

/** Profiles carry column choices only. Decisions about individual source IDs
 * belong exclusively to the report for the reviewed file. */
export const profileReview = (input: unknown, headers: string[]) => {
  const mapping = loadProfile(input, headers);
  return mapping && { mapping, choices: new Map<string, MatterChoice>() };
};

type ReportContext = {
  organizationId: string;
  inputFingerprint: string;
  mapping: MatterMapping;
};

export const matterReport = (results: MatterResult[], context: ReportContext) =>
  results.map((record) => ({
    ...context,
    sourceId: record.sourceId,
    row: record.row,
    status: record.status,
    ...(record.status === "created" && record.reused && { reused: true }),
    ...(record.status === "pending" &&
      record.match?.kind === "incoming" && {
        reuseSourceId: record.match.sourceId,
      }),
    workspaceId: record.status === "created" ? record.workspaceId : null,
  }));

const reportSchema = v.array(
  v.object({
    organizationId: v.string(),
    sourceId: v.string(),
    row: v.number(),
    inputFingerprint: v.string(),
    status: v.string(),
    reused: v.optional(v.literal(true)),
    reuseSourceId: v.optional(v.string()),
    workspaceId: v.nullable(v.string()),
    mapping: mappingSchema,
  }),
);

type RestoreOptions = Omit<ReportContext, "mapping"> & {
  sourceIds: string[];
  headers: string[];
  input: unknown;
  workspaceIds: Set<string>;
  activeIds?: Set<string>;
};
export const restoreMatterReport = ({
  input,
  sourceIds,
  organizationId,
  inputFingerprint,
  headers,
  workspaceIds,
  activeIds,
}: RestoreOptions) => {
  const checked = v.safeParse(reportSchema, input);
  if (!checked.success) {
    return null;
  }
  const mapping = checked.output.at(0)?.mapping;
  if (!mapping || !validMapping(mapping, headers.length)) {
    return null;
  }
  const knownIds = new Set(sourceIds);
  const allowed = new Set(knownIds);
  const imported = new Map<string, string>();
  const held = new Set<string>();
  const reused = new Set<string>();
  const choices = new Map<string, MatterChoice>();
  for (const record of checked.output) {
    if (
      record.organizationId !== organizationId ||
      record.inputFingerprint !== inputFingerprint ||
      !allowed.delete(record.sourceId) ||
      record.mapping.name !== mapping.name ||
      record.mapping.client !== mapping.client ||
      record.mapping.reference !== mapping.reference
    ) {
      return null;
    }
    if (record.reuseSourceId !== undefined) {
      if (
        record.status !== "pending" ||
        record.sourceId === record.reuseSourceId ||
        !knownIds.has(record.reuseSourceId)
      ) {
        return null;
      }
      choices.set(record.sourceId, {
        kind: "reuse",
        target: { kind: "incoming", sourceId: record.reuseSourceId },
      });
    }
    if (record.status === "unconfirmed") {
      held.add(record.sourceId);
    }
    if (record.status === "excluded") {
      choices.set(record.sourceId, { kind: "skip" });
    }
    if (record.status === "created") {
      if (!record.workspaceId) {
        return null;
      }
      if (record.reused && !activeIds?.has(record.workspaceId)) {
        held.add(record.sourceId);
        continue;
      }
      if (!workspaceIds.has(record.workspaceId)) {
        return null;
      }
      if (record.reused) {
        reused.add(record.sourceId);
      }
      imported.set(record.sourceId, record.workspaceId);
    }
  }
  return { mapping, imported, held, reused, choices };
};
