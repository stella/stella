import { Result } from "better-result";
import * as v from "valibot";

import { UPLOAD_DOCUMENT_MAX_BYTES } from "@stll/api-contract/limits";
import { sha256Hex } from "@stll/sha256/browser";

import { APIError } from "@/lib/errors/api";
import { finalizeFailureKeepsUpload } from "@/lib/workspaces/mutations/file-entity-upload.logic";

import { id, manifest, text } from "./linked-schema";
import type { SourceItem } from "./linked-schema";
import type { LinkedRecord, UploadCheckpoint } from "./linked-writers";

const report = v.array(
  v.object({
    organizationId: id,
    sourceId: id,
    status: text,
    workspaceId: v.nullish(id),
    reused: v.optional(v.literal(true)),
    inputFingerprint: v.optional(id),
  }),
);
const receipt = v.object({
  fingerprint: id,
  entries: v.array(
    v.object({
      key: id,
      digest: id,
      partialId: v.optional(id),
      createdId: v.optional(id),
      uploadId: v.optional(id),
    }),
  ),
});
type Entry = v.InferOutput<typeof receipt>["entries"][number];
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

export const hasLinkedProgress = (plan: LinkedPlan | null | undefined) =>
  Boolean(
    plan?.entries.some(
      (entry) => entry.createdId || entry.uploadId || entry.partialId,
    ),
  );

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
  return { ...payload, workspaceId };
};

const restoreEntries = (
  saved: Entry[],
  entries: Entry[],
  steps: LinkedStep[],
) => {
  for (const [i, entry] of saved.entries()) {
    const next = entries[i];
    const record = steps[i]?.record;
    if (!next || entry.key !== next.key || !record) {
      return false;
    }
    if (!entry.createdId && !entry.uploadId && !entry.partialId) {
      continue;
    }
    if (
      entry.digest !== next.digest ||
      (entry.uploadId && record.kind !== "document") ||
      (entry.partialId &&
        record.kind !== "contact" &&
        !(record.kind === "invoice" && record.line)) ||
      (entry.createdId && (entry.uploadId || entry.partialId))
    ) {
      return false;
    }
    entries[i] = entry;
  }
  return true;
};

export const planLinkedRecords = async (input: Inputs) => {
  const data = v.safeParse(manifest, input.manifest);
  const links = v.safeParse(report, input.report);
  if (!data.success || !links.success) {
    return Result.err("invalid" as const);
  }
  const targets = new Map<string, string>();
  const reused = new Map<string, string>();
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
    if (row.reused) {
      if (!row.inputFingerprint) {
        return Result.err("invalid" as const);
      }
      reused.set(row.sourceId, row.inputFingerprint);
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
  const entries: Entry[] = [];
  const fileDigests = new Map<string, string>();
  for (const row of data.output) {
    const workspaceId = targets.get(row.matterId);
    const matter = workspaceId ? visible.get(workspaceId) : undefined;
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
    // Previous reports only target newly created matters. Keep those keys
    // stable while scoping merges to their source row and package.
    const packageId = reused.get(row.matterId);
    const key = await sha256Hex(
      JSON.stringify([
        packageId ? ["linked-merge-v2", packageId, row.matterId] : "linked-v1",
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
    const digest = await sha256Hex(
      JSON.stringify([
        row,
        record.kind === "document" ? fileDigests.get(record.file.name) : null,
      ]),
    );
    entries.push({ key, digest });
    steps.push({
      source: row,
      record,
      key,
      destination: [matter.reference, matter.name].filter(Boolean).join(" · "),
    });
  }
  const fingerprint = await sha256Hex(JSON.stringify([...keys]));
  if (input.receipt !== undefined) {
    const saved = v.safeParse(receipt, input.receipt);
    if (
      !saved.success ||
      saved.output.fingerprint !== fingerprint ||
      saved.output.entries.length !== entries.length ||
      !restoreEntries(saved.output.entries, entries, steps)
    ) {
      return Result.err("mismatch" as const);
    }
  }
  return Result.ok({ steps, fingerprint, entries });
};

export type LinkedWriter = (
  record: LinkedRecord,
  key: string,
  checkpoint: UploadCheckpoint,
) => Promise<string | undefined>;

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
          signal,
          uploadId: current.uploadId,
          partialId: current.partialId,
          onPartial: (partialId) => {
            entries[index] = { ...current, partialId };
            progress(entries.slice());
          },
          onReserved: (uploadId) => {
            entries[index] = { ...current, uploadId };
            progress(entries.slice());
          },
        }),
    );
    if (result.isErr()) {
      if (
        entries[index]?.uploadId &&
        APIError.is(result.error.cause) &&
        !finalizeFailureKeepsUpload(result.error.cause)
      ) {
        entries[index] = { key: current.key, digest: current.digest };
        progress(entries.slice());
      }
      return { entries, failed: index };
    }
    if (!result.value) {
      return { entries, failed: index };
    }
    entries[index] = {
      key: step.key,
      digest: current.digest,
      createdId: result.value,
    };
    progress(entries.slice());
  }
  return { entries, failed: null };
};
