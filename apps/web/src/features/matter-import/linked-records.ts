import { Result } from "better-result";
import * as v from "valibot";

import {
  BPS_PER_PERCENTAGE_POINT,
  INVOICE_LINE_INPUT_LIMITS,
  MINUTES_PER_HOUR,
  TIME_ENTRY_NARRATIVE_MAX_LENGTH,
} from "@stll/api-contract/billing";
import { currencyCodeSchema } from "@stll/api-contract/currency-code";
import {
  ENTITY_NAME_MAX_LENGTH,
  ENTITY_PRIORITIES,
  TASK_STATUSES,
} from "@stll/api-contract/entity-options";
import { UPLOAD_DOCUMENT_MAX_BYTES } from "@stll/api-contract/limits";
import { CONTACT_TYPES } from "@stll/api-contract/workspace-contacts";
import { sha256Hex } from "@stll/sha256/browser";

import type { LinkedRecord, UploadCheckpoint } from "./linked-writers";

const MAX_SOURCE_ID_CHARS = 512;
const MAX_LINKED_RECORDS = 10_000;
const MIN_DURATION_MINUTES = 1;
const MIN_VAT_BPS = 0;
const id = v.pipe(
  v.string(),
  v.trim(),
  v.nonEmpty(),
  v.maxLength(MAX_SOURCE_ID_CHARS),
);
const text = v.pipe(v.string(), v.trim(), v.nonEmpty());
const money = v.pipe(
  v.number(),
  v.safeInteger(),
  v.minValue(INVOICE_LINE_INPUT_LIMITS.unitPriceMinMinor),
);
const date = v.pipe(v.string(), v.isoDate());
const source = { id, matterId: id };
const line = v.strictObject({
  description: text,
  amountMinor: money,
  vatRateBps: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(MIN_VAT_BPS),
    v.maxValue(BPS_PER_PERCENTAGE_POINT * 100),
  ),
  vatTreatment: v.picklist([
    "domestic_vat",
    "not_vat_payer",
    "outside_scope",
    "reverse_charge",
    "exempt",
  ]),
  exemptionReason: v.optional(text),
});
const item = v.variant("kind", [
  v.strictObject({
    ...source,
    kind: v.literal("contact"),
    type: v.picklist(CONTACT_TYPES),
    displayName: text,
    email: v.optional(v.pipe(v.string(), v.email())),
    phone: v.optional(text),
    notes: v.optional(text),
  }),
  v.strictObject({ ...source, kind: v.literal("document"), fileName: text }),
  v.strictObject({
    ...source,
    kind: v.literal("task"),
    name: v.pipe(text, v.maxLength(ENTITY_NAME_MAX_LENGTH)),
    dueDate: v.optional(date),
    priority: v.optional(v.picklist(ENTITY_PRIORITIES)),
    status: v.optional(v.picklist(TASK_STATUSES)),
  }),
  v.strictObject({
    ...source,
    kind: v.literal("time"),
    dateWorked: date,
    timezoneId: text,
    durationMinutes: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(MIN_DURATION_MINUTES),
      v.maxValue(24 * MINUTES_PER_HOUR),
    ),
    narrative: v.pipe(text, v.maxLength(TIME_ENTRY_NARRATIVE_MAX_LENGTH)),
    billable: v.optional(v.boolean()),
  }),
  v.strictObject({
    ...source,
    kind: v.literal("invoice"),
    invoiceDate: date,
    dueDate: v.optional(date),
    currency: currencyCodeSchema,
    invoiceNumber: v.optional(text),
    reference: v.optional(text),
    notes: v.optional(text),
    line: v.optional(line),
    timeEntryIds: v.optional(v.array(v.pipe(v.string(), v.uuid())), []),
    expectedTotalAmount: v.optional(money),
  }),
]);
const manifest = v.pipe(
  v.array(item),
  v.nonEmpty(),
  v.maxLength(MAX_LINKED_RECORDS),
);
const report = v.array(
  v.object({
    organizationId: id,
    sourceId: id,
    status: text,
    workspaceId: v.nullish(id),
  }),
);
const receipt = v.object({
  fingerprint: id,
  entries: v.array(
    v.object({ key: id, createdId: v.optional(id), uploadId: v.optional(id) }),
  ),
});
type Entry = v.InferOutput<typeof receipt>["entries"][number];
type SourceItem = v.InferOutput<typeof item>;
export type LinkedStep = {
  source: SourceItem;
  destination: string;
  record: LinkedRecord;
  key: string;
};
export type LinkedPlan = {
  steps: LinkedStep[];
  fingerprint: string;
  entries: Entry[];
};

type Inputs = {
  manifest: unknown;
  report: unknown;
  receipt?: unknown;
  files: readonly File[];
  documentsLabel: string;
  organizationId: string;
  userId: string;
  matters: readonly { id: string; name: string; reference: string | null }[];
};

const resolveRecord = (
  sourceItem: SourceItem,
  workspaceId: string,
  files: Map<string, File>,
  documentsLabel: string,
): LinkedRecord | undefined => {
  const { id: sourceId, matterId, ...payload } = sourceItem;
  if (payload.kind === "document") {
    const file = files.get(payload.fileName);
    if (!file || !file.size || file.size > UPLOAD_DOCUMENT_MAX_BYTES) {
      return undefined;
    }
    return { kind: "document", file, workspaceId, documentsLabel };
  }
  if (
    payload.kind === "invoice" &&
    (Boolean(payload.line) === Boolean(payload.timeEntryIds.length) ||
      (payload.line && payload.expectedTotalAmount !== undefined) ||
      new Set(payload.timeEntryIds).size !== payload.timeEntryIds.length)
  ) {
    return undefined;
  }
  return { ...payload, workspaceId };
};

export const planLinkedRecords = async (input: Inputs) => {
  const data = v.safeParse(manifest, input.manifest);
  const links = v.safeParse(report, input.report);
  if (!data.success || !links.success) {
    return Result.err("invalid" as const);
  }
  const targets = new Map<string, string>();
  for (const row of links.output) {
    if (row.organizationId !== input.organizationId) {
      return Result.err("destination" as const);
    }
    if (row.status !== "created") {
      continue;
    }
    if (!row.workspaceId || targets.has(row.sourceId)) {
      return Result.err("destination" as const);
    }
    targets.set(row.sourceId, row.workspaceId);
  }
  const visible = new Map(input.matters.map((m) => [m.id, m]));
  const files = new Map(input.files.map((file) => [file.name, file]));
  if (files.size !== input.files.length) {
    return Result.err("invalid" as const);
  }
  const keys = new Set<string>();
  const steps: LinkedStep[] = [];
  const fileDigests = new Map<string, string>();
  for (const row of data.output) {
    const workspaceId = targets.get(row.matterId);
    const matter = workspaceId && visible.get(workspaceId);
    if (!matter || !workspaceId) {
      return Result.err("destination" as const);
    }
    const record = resolveRecord(row, workspaceId, files, input.documentsLabel);
    if (!record) {
      return Result.err("invalid" as const);
    }
    if (record.kind === "document" && !fileDigests.has(record.file.name)) {
      fileDigests.set(record.file.name, await sha256Hex(record.file));
    }
    const key = await sha256Hex(
      JSON.stringify([
        "linked-v1",
        input.organizationId,
        input.userId,
        workspaceId,
        row.kind,
        row.id,
      ]),
    );
    if (keys.has(key)) {
      return Result.err("invalid" as const);
    }
    keys.add(key);
    steps.push({
      source: row,
      record,
      key,
      destination: [matter.reference, matter.name].filter(Boolean).join(" · "),
    });
  }
  const fingerprint = await sha256Hex(
    JSON.stringify([
      steps.map((step) => [step.key, step.source]),
      [...fileDigests],
    ]),
  );
  const entries: Entry[] = steps.map(({ key }) => ({ key }));
  if (input.receipt !== undefined) {
    const saved = v.safeParse(receipt, input.receipt);
    if (
      !saved.success ||
      saved.output.fingerprint !== fingerprint ||
      saved.output.entries.length !== entries.length ||
      saved.output.entries.some((entry, i) => entry.key !== entries[i]?.key)
    ) {
      return Result.err("mismatch" as const);
    }
    return Result.ok({ steps, fingerprint, entries: saved.output.entries });
  }
  return Result.ok({ steps, fingerprint, entries });
};

export type LinkedWriter = (
  record: LinkedRecord,
  key: string,
  checkpoint: UploadCheckpoint,
) => Promise<string>;

/** Stop on a failed or uncertain write. A saved report never contains document bytes or record content. */
export const runLinkedRecords = async (
  plan: LinkedPlan,
  write: LinkedWriter,
  signal: AbortSignal,
  progress: (entries: Entry[]) => void,
) => {
  const entries = plan.entries.slice();
  for (const [index, step] of plan.steps.entries()) {
    if (signal.aborted) {
      break;
    }
    const current = entries[index];
    if (!current || current.createdId) {
      continue;
    }
    const result = await Result.tryPromise(
      async () =>
        await write(step.record, step.key, {
          uploadId: current.uploadId,
          onReserved: (uploadId) => {
            entries[index] = { key: step.key, uploadId };
            progress(entries.slice());
          },
        }),
    );
    if (result.isErr()) {
      return { entries, failed: index };
    }
    entries[index] = { key: step.key, createdId: result.value };
    progress(entries.slice());
  }
  return { entries, failed: null };
};
