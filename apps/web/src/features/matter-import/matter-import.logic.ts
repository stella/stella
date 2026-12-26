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
  | "duplicate";
type ReadyMatter = MatterRow & { status: "ready"; clientId?: string };
export type MatterPreview = ReadyMatter | (MatterRow & { status: RowIssue });
export type MatterResult = MatterRow &
  (
    { status: RowIssue | "failed" } | { status: "created"; workspaceId: string }
  );

type PreviewOptions = {
  rows: string[][];
  sourceIds?: string[];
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
  for (const [index, cells] of rows.entries()) {
    if (!cells.some((cell) => cell.trim())) {
      continue;
    }
    const value = (column: number) => cells[column]?.trim() ?? "";
    const record = {
      row: index + 2,
      sourceId: sourceIds?.[index] ?? String(index + 2),
      name: value(mapping.name),
      reference: value(mapping.reference),
      client: value(mapping.client),
    };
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
    if (names.has(key) || references.has(reference)) {
      preview.push({ ...record, status: "duplicate" });
      continue;
    }
    names.add(key);
    if (reference) {
      references.add(reference);
    }
    preview.push({ ...record, status: "ready", ...(clientId && { clientId }) });
  }
  return preview;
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
};

export const runMatterImport = async ({
  preview,
  create,
  onProgress,
  signal,
}: ImportOptions) => {
  const results: MatterResult[] = [];
  let completed = 0;
  for (const matter of preview) {
    if (signal?.aborted) {
      break;
    }
    if (matter.status !== "ready") {
      results.push(matter);
      continue;
    }
    const result = await Result.tryPromise(
      async () =>
        await create({
          name: matter.name,
          ...(matter.clientId && { clientId: matter.clientId }),
          ...(matter.reference && { reference: matter.reference }),
        }),
    );
    if (Result.isError(result)) {
      results.push({ ...matter, status: "failed" });
    } else {
      results.push({
        ...matter,
        status: "created",
        workspaceId: result.value.id,
      });
    }
    completed += 1;
    onProgress(completed);
  }
  return results;
};
