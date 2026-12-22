import { panic, TaggedError } from "better-result";
import * as v from "valibot";

import {
  indexedProvisionText,
  MAX_MASSIMA_CITATIONS,
  PROVISION_CITATION_TYPE,
  PROVISION_QUOTATION_STATUS,
  provisionCitationSchema,
  provisionCitationText,
} from "@stll/api-contract/provision-citation";

import {
  CORRUPT_PROVISION_STORAGE,
  DECISION_TARGET,
  massimaIdSchema,
  MAX_QUOTATIONS,
  provisionQuotationsSchema,
  type quotationSchema,
} from "@/api/lib/case-law/provision-quotations";
import { DECISION_READER_PROSE_BYTES } from "@/api/lib/case-law/reader-text-fields";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

const CITATION_STORAGE_KEYS = new Set([
  "provisionCitations",
  "provisionQuotations",
]);
const withoutCitations = (record: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(record).filter(([key]) => !CITATION_STORAGE_KEYS.has(key)),
  );

const hasCitations = (record: unknown) =>
  isRecord(record) && Object.hasOwn(record, "provisionCitations");
export type SelectedBodyText =
  | { type: "text"; text: string }
  | {
      type: "unavailable";
      reason: "withheld" | "absent" | "ast-only" | "other-body" | "read-failed";
    };
const archiveSchema = v.object({
  massimaCitationCount: v.optional(
    v.pipe(
      v.number(),
      v.safeInteger(),
      v.minValue(0),
      v.maxValue(MAX_MASSIMA_CITATIONS),
    ),
    0,
  ),
});
const childSchema = v.object({
  massimaId: massimaIdSchema,
  testo: v.optional(v.unknown()),
  provisionCitations: v.optional(v.array(v.unknown())),
});
type LinkedChild = v.InferOutput<typeof childSchema>;

class CorruptProvisionStorageError extends TaggedError(
  "CorruptProvisionStorageError",
)<{
  message: string;
}> {}

const corruptProvisionStorage = failureSink({
  event: "case_law.reader.corrupt_provision_storage",
  expected: [],
});

const reportCorrupt = (message: string): typeof CORRUPT_PROVISION_STORAGE => {
  observeFailure(new CorruptProvisionStorageError({ message }), {
    sink: corruptProvisionStorage,
  });
  return CORRUPT_PROVISION_STORAGE;
};

type ProvisionRead = {
  metadata: Record<string, unknown>;
  readFulltext: () => Promise<SelectedBodyText>;
  readMassime?: (citationCount: number) => Promise<readonly unknown[]>;
};

/** Resolve against the authorized, unwindowed publisher text. Never
 * reconstruct offsets from rendered blocks or coalesce overlapping leads. */
export const withProvisionQuotations = async ({
  metadata,
  readFulltext,
  readMassime,
}: ProvisionRead): Promise<{
  metadata: Record<string, unknown>;
  provisionQuotations?: v.InferOutput<typeof provisionQuotationsSchema>;
}> => {
  const items: v.InferOutput<typeof quotationSchema>[] = [];
  let remainingBytes = DECISION_READER_PROSE_BYTES;
  let omitted = 0;
  let unavailable = 0;
  const collect = async (records: readonly unknown[], child?: LinkedChild) => {
    const citations = [];
    const endpoints: number[] = [];
    for (const record of records) {
      if (!isRecord(record) || !hasCitations(record)) {
        continue;
      }
      const raw = record["provisionCitations"];
      if (!isUnknownArray(raw)) {
        unavailable++;
        continue;
      }
      for (const value of raw) {
        const parsed = v.safeParse(provisionCitationSchema, value);
        if (!parsed.success) {
          unavailable++;
          continue;
        }
        const citation = parsed.output;
        citations.push(citation);
        if (citation.type === PROVISION_CITATION_TYPE.UNVERIFIED) {
          endpoints.push(citation.leadStart, citation.clauseEnd);
        }
      }
    }
    const target = child ? { massimaNumber: child.massimaId } : DECISION_TARGET;
    let source: ReturnType<typeof indexedProvisionText> = null;
    if (endpoints.length) {
      if (child) {
        const testo = child.testo;
        if (isRecord(testo) && typeof testo["text"] === "string") {
          source = indexedProvisionText(testo["text"], endpoints);
        }
      } else {
        const read = await readFulltext();
        if (read.type === "text") {
          source = indexedProvisionText(read.text, endpoints);
        }
      }
    }
    for (const citation of citations) {
      const result = provisionCitationText(
        citation,
        source,
        items.length < MAX_QUOTATIONS ? remainingBytes : 0,
      );
      switch (result.status) {
        case PROVISION_QUOTATION_STATUS.UNAVAILABLE:
          unavailable++;
          break;
        case PROVISION_QUOTATION_STATUS.OMITTED:
          omitted++;
          break;
        case PROVISION_QUOTATION_STATUS.QUOTED:
          remainingBytes -= Buffer.byteLength(result.quotation);
          items.push({ target, quotation: result.quotation });
          break;
        default:
          result satisfies never;
          panic("Unknown provision quotation outcome");
      }
    }
  };

  const output = new Map(Object.entries(withoutCitations(metadata)));
  const owners = [metadata];
  for (const key of ["archive", "italianArchive"]) {
    const archive = metadata[key];
    if (!isRecord(archive)) {
      continue;
    }
    owners.push(archive);
    const fields = withoutCitations(archive);
    const decision = archive["decision"];
    if (isRecord(decision)) {
      owners.push(decision);
      fields["decision"] = withoutCitations(decision);
    }
    const children = archive["massime"];
    if (isUnknownArray(children)) {
      fields["massime"] = children.map((child) =>
        isRecord(child) ? withoutCitations(child) : child,
      );
    }
    output.set(key, fields);
  }
  await collect(owners);
  const decisionCount = items.length + omitted + unavailable;
  let reason: typeof CORRUPT_PROVISION_STORAGE | undefined;
  const archive = v.safeParse(
    v.optional(archiveSchema),
    metadata["italianArchive"],
  );
  if (!archive.success) {
    reason = reportCorrupt("Invalid linked citation inventory");
  }
  const expected = archive.success
    ? (archive.output?.massimaCitationCount ?? 0)
    : 0;
  const children = new Map<string, LinkedChild>();
  const rows = expected && readMassime ? await readMassime(expected) : [];
  for (const row of rows) {
    const child = v.safeParse(childSchema, row);
    if (!child.success) {
      reason = reportCorrupt("Invalid linked massima in a decision read");
      continue;
    }
    const { massimaId } = child.output;
    if (children.has(massimaId)) {
      reason = reportCorrupt("Duplicate linked massima in a decision read");
      continue;
    }
    children.set(massimaId, child.output);
  }
  for (const child of children.values()) {
    await collect([child], child);
  }
  // Invalid and omitted child records are already counted. Charge
  // only citations that were missing entirely from the linked read.
  const childCount = items.length + omitted + unavailable - decisionCount;
  unavailable += Math.max(0, expected - childCount);
  const projected = Object.fromEntries(output);
  if (!items.length && !omitted && !unavailable && !reason) {
    return { metadata: projected };
  }
  return {
    metadata: projected,
    provisionQuotations: v.parse(provisionQuotationsSchema, {
      items,
      quoted: items.length,
      ...(reason ? { reason } : {}),
      omitted,
      unavailable,
    }),
  };
};
