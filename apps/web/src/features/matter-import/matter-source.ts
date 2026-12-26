import { Result } from "better-result";
import * as v from "valibot";

import { ClientOperationError } from "@/lib/errors/client";

import { suggestMatterMapping } from "./matter-import.logic";
import type { MatterMapping } from "./matter-import.logic";

/**
 * A reader owns the source format. It can flatten linked records, supply
 * stable source keys and recommend columns, but never performs writes.
 * IDs stay separate from the user-facing matter reference.
 */
export type MatterSource<Input> = (input: Input) => Promise<
  Result<
    {
      headers: string[];
      records: { id: string; cells: string[] }[];
      mapping?: MatterMapping;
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
  for (const { id, cells } of records) {
    if (
      !id.trim() ||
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
    rows: records.map((record) => record.cells),
    mapping,
    sourceIds: [...ids],
  });
};

const spreadsheet: MatterSource<File> = async (file) => {
  const table = await Result.tryPromise(async () => {
    const { readImportTable } = await import("@/lib/read-import-table");
    return await readImportTable(file);
  });
  if (table.isErr()) {
    return Result.err(invalidRecords());
  }
  const [headers = [], ...rows] = table.value;
  // A spreadsheet has no guaranteed identifier. These keys refer only to
  // this input, never to the same position in a subsequent export.
  return Result.ok({
    headers,
    records: rows.map((cells, index) => ({ id: String(index + 2), cells })),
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
    const id = record.id;
    if (
      typeof id === "boolean" ||
      (typeof id === "number" && !Number.isSafeInteger(id))
    ) {
      return Result.err(invalidRecords());
    }
    records.push({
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

const readers = new Map<string, MatterSource<File>>([
  [".csv", spreadsheet],
  [".tsv", spreadsheet],
  [".xlsx", spreadsheet],
  [".json", jsonRecords],
]);
export const MATTER_SOURCE_ACCEPT = [...readers.keys()].join(",");
export const readMatterSource = async (file: File) => {
  const reader = readers.get(
    file.name.slice(file.name.lastIndexOf(".")).toLowerCase(),
  );
  if (!reader) {
    return Result.err(invalidRecords());
  }
  return prepareMatterSource(reader, file);
};
