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

type Destination = {
  name: string;
  reference: string | null;
  clientId: string | null;
};
type ExistingKey = { kind: "existing"; workspaceId: string };
type IncomingKey = { kind: "incoming"; sourceId: string };
type Match = Destination & (ExistingKey | (IncomingKey & { row: number }));
export type MatterChoice =
  { kind: "skip" } | { kind: "reuse"; target: ExistingKey | IncomingKey };

type MatterRow = {
  row: number;
  sourceId: string;
  name: string;
  reference: string;
  client: string;
  match?: Match;
};

type RowIssue =
  | "invalidName"
  | "longReference"
  | "unknownClient"
  | "ambiguousClient"
  | "capacity"
  | "excluded"
  | "duplicate";
type ReadyMatter = MatterRow & { status: "ready"; clientId?: string };
type ImportedMatter = MatterRow & {
  status: "created";
  workspaceId: string;
  reused?: true;
};
type SelectedMatch = MatterRow & { status: "reusing"; match: Match };
export type MatterPreview =
  | ReadyMatter
  | ImportedMatter
  | SelectedMatch
  | (MatterRow & { status: RowIssue | "unconfirmed" });
export type MatterResult = MatterRow &
  (
    | { status: RowIssue | "failed" | "unconfirmed" | "pending" }
    | { status: "created"; workspaceId: string; reused?: true }
  );

/** Package links must resolve by stable source key even if matters are sorted,
 * skipped, or already confirmed in a restored report. */
export const linkedDestinationsReady = (
  rows: readonly (MatterPreview | MatterResult)[],
  records: readonly { matterId: string }[],
) => {
  const targets = new Set(
    rows
      .filter(
        (row) =>
          row.status === "ready" ||
          row.status === "created" ||
          row.status === "reusing" ||
          row.status === "excluded",
      )
      .map((row) => row.sourceId),
  );
  return records.every((record) => targets.has(record.matterId));
};

export const retainedLinks = <
  T extends { matterId: string; kind: string; fileName?: string },
>(
  source: { records: T[]; files: File[] },
  rows: readonly (MatterPreview | MatterResult)[],
) => {
  const excluded = new Set(
    rows.filter((row) => row.status === "excluded").map((row) => row.sourceId),
  );
  const records = source.records.filter((item) => !excluded.has(item.matterId));
  const names = new Set(
    records.flatMap((item) =>
      item.kind === "document" && item.fileName ? [item.fileName] : [],
    ),
  );
  return {
    records,
    files: source.files.filter((file) => names.has(file.name)),
  };
};

type PreviewOptions = {
  rows: string[][];
  sourceIds?: string[];
  rowNumbers?: number[];
  held?: Set<string>;
  imported?: Map<string, string>;
  reused?: Set<string>;
  choices?: Map<string, MatterChoice>;
  activeIds?: Set<string>;
  linkedSource?: boolean;
  capacity?: number;
  mapping: MatterMapping;
  contacts: { id: string; displayName: string }[];
  existing: {
    id?: string;
    name: string;
    reference: string | null;
    clientId: string | null;
  }[];
};

const nameSchema = displayNameSchema();
const matterKey = (name: string, clientId?: string | null) =>
  JSON.stringify([normalize(name), clientId ?? null]);

const indexDestinations = (
  existing: PreviewOptions["existing"],
  activeIds: PreviewOptions["activeIds"],
) => {
  const names = new Map<string, Match | null>();
  const references = new Map<string, Match | null>();
  const index = (
    map: Map<string, Match | null>,
    key: string,
    destination: Match | null,
  ) => {
    // A second candidate invalidates a key for the whole review.
    map.set(key, map.has(key) ? null : destination);
  };
  for (const matter of existing) {
    const target: Match | null =
      matter.id && activeIds?.has(matter.id)
        ? {
            kind: "existing",
            workspaceId: matter.id,
            name: matter.name,
            reference: matter.reference,
            clientId: matter.clientId,
          }
        : null;
    index(names, matterKey(matter.name, matter.clientId), target);
    if (matter.reference?.trim()) {
      index(references, normalize(matter.reference), target);
    }
  }
  return { names, references, index };
};

const selectedMatch = (target: Match, choice: MatterChoice | undefined) => {
  if (choice?.kind !== "reuse") {
    return false;
  }
  const previous = choice.target;
  if (target.kind === "existing") {
    return (
      previous.kind === "existing" &&
      target.workspaceId === previous.workspaceId
    );
  }
  return previous.kind === "incoming" && target.sourceId === previous.sourceId;
};

type DuplicatePreviewOptions = {
  record: MatterRow;
  candidate: Match | null;
  clientId: string | null | undefined;
  linkedSource: boolean | undefined;
  choice: MatterChoice | undefined;
};

const duplicatePreview = ({
  record,
  candidate,
  choice,
  clientId,
  linkedSource,
}: DuplicatePreviewOptions): MatterPreview => {
  if (
    !candidate ||
    (candidate.kind === "incoming" && linkedSource) ||
    (clientId ?? null) !== candidate.clientId
  ) {
    return { ...record, status: "duplicate" };
  }
  if (selectedMatch(candidate, choice)) {
    return { ...record, status: "reusing", match: candidate };
  }
  return { ...record, status: "duplicate", match: candidate };
};

const previousOutcome = (
  record: MatterRow,
  {
    held,
    imported,
    reused,
    choices,
  }: Pick<PreviewOptions, "held" | "imported" | "reused" | "choices">,
): MatterPreview | null => {
  if (held?.has(record.sourceId)) {
    return { ...record, status: "unconfirmed" };
  }
  const workspaceId = imported?.get(record.sourceId);
  if (workspaceId) {
    return {
      ...record,
      status: "created",
      workspaceId,
      ...(reused?.has(record.sourceId) && { reused: true }),
    };
  }
  if (choices?.get(record.sourceId)?.kind === "skip") {
    return { ...record, status: "excluded" };
  }
  return null;
};

const validateMatter = (
  record: MatterRow,
  clients: Map<string, string | null>,
): MatterPreview => {
  const name = v.safeParse(nameSchema, record.name);
  if (!name.success || !name.output.trim()) {
    return { ...record, status: "invalidName" };
  }
  if (record.reference.length > 64) {
    return { ...record, status: "longReference" };
  }
  const clientId = clients.get(normalize(record.client));
  if (record.client && !clientId) {
    return {
      ...record,
      status: clientId === null ? "ambiguousClient" : "unknownClient",
    };
  }
  return {
    ...record,
    name: name.output.trim(),
    status: "ready",
    ...(clientId && { clientId }),
  };
};

export const previewMatters = ({
  rows,
  sourceIds,
  rowNumbers,
  activeIds,
  linkedSource,
  capacity = Number.POSITIVE_INFINITY,
  mapping,
  contacts,
  existing,
  ...prior
}: PreviewOptions): MatterPreview[] => {
  if (mapping.name === UNMAPPED || hasColumnConflict(mapping)) {
    return [];
  }
  const clients = new Map<string, string | null>();
  for (const contact of contacts) {
    const key = normalize(contact.displayName);
    clients.set(key, clients.has(key) ? null : contact.id);
  }
  const {
    names,
    references,
    index: register,
  } = indexDestinations(existing, activeIds);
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
    const previous = previousOutcome(record, prior);
    if (previous) {
      preview.push(previous);
      continue;
    }
    const choice = prior.choices?.get(record.sourceId);
    const validated = validateMatter(record, clients);
    if (validated.status !== "ready") {
      preview.push(validated);
      continue;
    }
    const { clientId } = validated;
    record.name = validated.name;
    const key = matterKey(record.name, clientId);
    const reference = normalize(record.reference);
    const candidate = reference ? references.get(reference) : names.get(key);
    if (candidate !== undefined) {
      preview.push(
        duplicatePreview({ record, candidate, choice, clientId, linkedSource }),
      );
      continue;
    }
    // A selected source row may be absent from the candidate index after
    // an uncertain or failed write. Its dependents must never become creates.
    if (choice?.kind === "reuse") {
      preview.push({ ...record, status: "unconfirmed" });
      continue;
    }
    if (available <= 0) {
      preview.push({ ...record, status: "capacity" });
      continue;
    }
    available -= 1;
    const target: Match = {
      kind: "incoming",
      row: record.row,
      sourceId: record.sourceId,
      name: record.name,
      reference: record.reference,
      clientId: clientId ?? null,
    };
    register(names, key, target);
    if (reference) {
      register(references, reference, target);
    }
    preview.push(validated);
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
    row.status === "ready" || row.status === "reusing"
      ? { ...row, status: "pending" }
      : row,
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
  const confirmed = new Map(
    results.flatMap((row) =>
      row.status === "created"
        ? [[row.sourceId, row.workspaceId] as const]
        : [],
    ),
  );
  for (const [index, row] of preview.entries()) {
    if (row.status !== "reusing") {
      continue;
    }
    const workspaceId =
      row.match.kind === "existing"
        ? row.match.workspaceId
        : confirmed.get(row.match.sourceId);
    if (workspaceId) {
      results[index] = { ...row, status: "created", workspaceId, reused: true };
    }
  }
  return results;
};
