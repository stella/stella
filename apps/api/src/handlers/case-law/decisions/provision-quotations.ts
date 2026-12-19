import { panic } from "better-result";
import * as v from "valibot";

import {
  indexedProvisionText,
  PROVISION_CITATION_TYPE,
  PROVISION_QUOTATION_STATUS,
  provisionCitationSchema,
  provisionCitationText,
} from "@stll/api-contract/provision-citation";

import {
  DECISION_TARGET,
  MAX_QUOTATIONS,
  provisionQuotationsSchema,
  type quotationSchema,
} from "@/api/lib/case-law/provision-quotations";
import { DECISION_READER_PROSE_BYTES } from "@/api/lib/case-law/reader-text-fields";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

const CITATION_STORAGE_KEYS = new Set([
  "provisionCitations",
  "provisionQuotations",
]);
const withoutCitations = (record: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(record).filter(([key]) => !CITATION_STORAGE_KEYS.has(key)),
  );

export type SelectedBodyText =
  | { type: "text"; text: string }
  | {
      type: "unavailable";
      reason: "withheld" | "absent" | "ast-only" | "other-body" | "read-failed";
    };
type ProvisionRead = {
  metadata: Record<string, unknown>;
  readFulltext: () => Promise<SelectedBodyText>;
};

/** Resolve against the authorized, unwindowed publisher text. Never
 * reconstruct offsets from rendered blocks or coalesce overlapping leads. */
export const withProvisionQuotations = async ({
  metadata,
  readFulltext,
}: ProvisionRead): Promise<{
  metadata: Record<string, unknown>;
  provisionQuotations?: v.InferOutput<typeof provisionQuotationsSchema>;
}> => {
  const items: v.InferOutput<typeof quotationSchema>[] = [];
  let remainingBytes = DECISION_READER_PROSE_BYTES;
  let omitted = 0;
  let unavailable = 0;
  const output = new Map(Object.entries(withoutCitations(metadata)));
  const owners = [metadata];
  const archive = metadata["archive"];
  if (isRecord(archive)) {
    owners.push(archive);
    const fields = withoutCitations(archive);
    const decision = archive["decision"];
    if (isRecord(decision)) {
      owners.push(decision);
      fields["decision"] = withoutCitations(decision);
    }
    output.set("archive", fields);
  }
  const citations = [];
  const endpoints: number[] = [];
  for (const record of owners) {
    if (!Object.hasOwn(record, "provisionCitations")) {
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
  let source: ReturnType<typeof indexedProvisionText> = null;
  if (endpoints.length) {
    const read = await readFulltext();
    if (read.type === "text") {
      source = indexedProvisionText(read.text, endpoints);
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
        items.push({ target: DECISION_TARGET, quotation: result.quotation });
        break;
      default:
        result satisfies never;
        panic("Unknown provision quotation outcome");
    }
  }
  const projected = Object.fromEntries(output);
  if (!items.length && !omitted && !unavailable) {
    return { metadata: projected };
  }
  return {
    metadata: projected,
    provisionQuotations: v.parse(provisionQuotationsSchema, {
      items,
      quoted: items.length,
      omitted,
      unavailable,
    }),
  };
};
