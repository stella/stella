import { Result } from "better-result";
import * as v from "valibot";

import { displayNameSchema } from "@stll/api-contract/display-name";
import { normalizeUnicode } from "@stll/text-normalize";

export const MATTER_FIELDS = [
  { field: "name", required: true },
  { field: "reference", required: false },
  { field: "client", required: false },
] as const;
export type MatterMapping = Record<
  (typeof MATTER_FIELDS)[number]["field"],
  number
>;
export const UNMAPPED = -1;

const normalize = (value: string) =>
  normalizeUnicode(value.trim().replace(/\s+/gu, " "), "NFC").toLowerCase();
const headerKey = (value: string) =>
  normalizeUnicode(normalize(value), "NFD").replace(/[^\p{L}\p{N}]/gu, "");

const nameHeaders = [
  "matter name",
  "case name",
  "matter title",
  "case title",
  "název věci",
  "název případu",
  "název spisu",
  "věc",
  "případ",
  "spis",
  "matter",
  "case",
  "nom du dossier",
  "dossier",
  "aktenname",
  "angelegenheit",
  "nombre del asunto",
  "asunto",
  "nombre del caso",
  "nome pratica",
  "pratica",
  "nazwa sprawy",
  "sprawa",
  "title",
  "name",
  "název",
];
const referenceHeaders = [
  "matter reference",
  "matter number",
  "case number",
  "file number",
  "reference",
  "reference number",
  "ref",
  "matter no",
  "case no",
  "file no",
  "spisová značka",
  "číslo spisu",
  "číslo případu",
  "číslo jednací",
  "sp zn",
  "č j",
  "reference id",
  "numéro de dossier",
  "référence du dossier",
  "aktenzeichen",
  "aktennummer",
  "número de expediente",
  "referencia",
  "numero pratica",
  "riferimento",
  "sygnatura akt",
  "numer sprawy",
];
const clientHeaders = [
  "client name",
  "client",
  "customer name",
  "customer",
  "název klienta",
  "jméno klienta",
  "klient",
  "zákazník",
  "nom du client",
  "mandant",
  "mandantenname",
  "cliente",
  "nombre del cliente",
  "nome cliente",
  "nazwa klienta",
];

export const suggestMatterMapping = (headers: string[]): MatterMapping => {
  const keys = headers.map(headerKey);
  const match = (aliases: string[]) => {
    for (const alias of aliases) {
      const index = keys.indexOf(headerKey(alias));
      if (index !== UNMAPPED) {
        return index;
      }
    }
    return UNMAPPED;
  };
  return {
    name: match(nameHeaders),
    reference: match(referenceHeaders),
    client: match(clientHeaders),
  };
};

export const hasColumnConflict = (mapping: MatterMapping) => {
  const assigned = Object.values(mapping).filter((index) => index !== UNMAPPED);
  return new Set(assigned).size !== assigned.length;
};

type MatterRow = {
  row: number;
  sourceId: string;
  name: string;
  reference: string;
  client: string;
};

type RowIssue =
  | "invalidName"
  | "longReference"
  | "unknownClient"
  | "ambiguousClient"
  | "capacity"
  | "duplicate";
type ReadyMatter = MatterRow & { status: "ready"; clientId?: string };
type ImportedMatter = MatterRow & { status: "created"; workspaceId: string };
export type MatterPreview =
  | ReadyMatter
  | ImportedMatter
  | (MatterRow & { status: RowIssue | "unconfirmed" });
export type MatterResult = MatterRow &
  (
    | { status: RowIssue | "failed" | "unconfirmed" | "pending" }
    | { status: "created"; workspaceId: string }
  );

/** Package links must resolve by stable source key even if matters are sorted,
 * skipped, or already confirmed in a restored report. */
export const linkedDestinationsReady = (
  rows: readonly (MatterPreview | MatterResult)[],
  records: readonly { matterId: string }[],
) => {
  const targets = new Set(
    rows
      .filter((row) => row.status === "ready" || row.status === "created")
      .map((row) => row.sourceId),
  );
  return records.every((record) => targets.has(record.matterId));
};

type PreviewOptions = {
  rows: string[][];
  sourceIds?: string[];
  rowNumbers?: number[];
  held?: Set<string>;
  imported?: Map<string, string>;
  capacity?: number;
  mapping: MatterMapping;
  contacts: { id: string; displayName: string }[];
  existing: {
    name: string;
    reference: string | null;
    clientId: string | null;
  }[];
};

const nameSchema = displayNameSchema();
const matterKey = (name: string, clientId?: string | null) =>
  JSON.stringify([normalize(name), clientId ?? null]);

export const previewMatters = ({
  rows,
  sourceIds,
  rowNumbers,
  held,
  imported,
  capacity = Number.POSITIVE_INFINITY,
  mapping,
  contacts,
  existing,
}: PreviewOptions): MatterPreview[] => {
  if (mapping.name === UNMAPPED || hasColumnConflict(mapping)) {
    return [];
  }
  const clients = new Map<string, string | null>();
  for (const contact of contacts) {
    const key = normalize(contact.displayName);
    clients.set(key, clients.has(key) ? null : contact.id);
  }
  const names = new Set(
    existing.map((matter) => matterKey(matter.name, matter.clientId)),
  );
  const references = new Set(
    existing.map((matter) => normalize(matter.reference ?? "")).filter(Boolean),
  );
  const preview: MatterPreview[] = [];
  let available = capacity;
  // Reserve explicit references first, even where an unnumbered row with
  // the same name occurs earlier. The preview stays in source order.
  const sourceRows = [...rows.entries()];
  const withReference = ([, cells]: [number, string[]]) =>
    Boolean(cells[mapping.reference]?.trim());
  const ordered = [
    ...sourceRows.filter(withReference),
    ...sourceRows.filter((row) => !withReference(row)),
  ];
  for (const [index, cells] of ordered) {
    if (!cells.some((cell) => cell.trim())) {
      continue;
    }
    const value = (column: number) => cells[column]?.trim() ?? "";
    const record = {
      row: rowNumbers?.[index] ?? index + 2,
      sourceId: sourceIds?.[index] ?? String(index + 2),
      name: value(mapping.name),
      reference: value(mapping.reference),
      client: value(mapping.client),
    };
    if (held?.has(record.sourceId)) {
      preview.push({ ...record, status: "unconfirmed" });
      continue;
    }
    const workspaceId = imported?.get(record.sourceId);
    if (workspaceId) {
      preview.push({ ...record, status: "created", workspaceId });
      continue;
    }
    const name = v.safeParse(nameSchema, record.name);
    if (!name.success || !name.output.trim()) {
      preview.push({ ...record, status: "invalidName" });
      continue;
    }
    record.name = name.output.trim();
    if (record.reference.length > 64) {
      preview.push({ ...record, status: "longReference" });
      continue;
    }
    const clientId = clients.get(normalize(record.client));
    if (record.client && !clientId) {
      preview.push({
        ...record,
        status: clientId === null ? "ambiguousClient" : "unknownClient",
      });
      continue;
    }
    const key = matterKey(record.name, clientId);
    const reference = normalize(record.reference);
    if (reference ? references.has(reference) : names.has(key)) {
      preview.push({ ...record, status: "duplicate" });
      continue;
    }
    if (available <= 0) {
      preview.push({ ...record, status: "capacity" });
      continue;
    }
    available -= 1;
    names.add(key);
    if (reference) {
      references.add(reference);
    }
    preview.push({ ...record, status: "ready", ...(clientId && { clientId }) });
  }
  return preview.toSorted((a, b) => a.row - b.row);
};

type ImportOptions = {
  preview: MatterPreview[];
  signal?: AbortSignal;
  create: (matter: {
    name: string;
    clientId?: string;
    reference?: string;
  }) => Promise<{ id: string }>;
  onProgress: (completed: number) => void;
  classifyFailure?: (error: unknown) => "failed" | "stop" | "unconfirmed";
};

export const runMatterImport = async ({
  preview,
  create,
  onProgress,
  classifyFailure,
  signal,
}: ImportOptions) => {
  const results: MatterResult[] = preview.map((row) =>
    row.status === "ready" ? { ...row, status: "pending" } : row,
  );
  const queued = preview.flatMap((row, index) =>
    row.status === "ready" ? [{ matter: row, index }] : [],
  );
  // An automatic reference can consume one explicitly supplied by a later row.
  const ordered = [
    ...queued.filter(({ matter }) => matter.reference),
    ...queued.filter(({ matter }) => !matter.reference),
  ];
  let completed = 0;
  for (const { matter, index } of ordered) {
    if (signal?.aborted) {
      break;
    }
    const result = await Result.tryPromise({
      try: async () =>
        await create({
          name: matter.name,
          ...(matter.clientId && { clientId: matter.clientId }),
          ...(matter.reference && { reference: matter.reference }),
        }),
      catch: (reason) => classifyFailure?.(reason) ?? "unconfirmed",
    });
    if (Result.isError(result)) {
      results[index] = {
        ...matter,
        status: result.error === "stop" ? "failed" : result.error,
      };
    } else {
      results[index] = {
        ...matter,
        status: "created",
        workspaceId: result.value.id,
      };
    }
    completed += 1;
    onProgress(completed);
    if (Result.isError(result) && result.error !== "failed") {
      break;
    }
  }
  return results;
};
