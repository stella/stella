import { PROPERTY_OPTION_IN_USE_CODE } from "@stll/api-contract/property-policy";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";

import { APIError } from "@/lib/errors/api";

const MATTER_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "playbook_document_type_renamed",
  "playbook_scope_unresolved",
  PROPERTY_OPTION_IN_USE_CODE,
] as const satisfies readonly ApiRefusalCode[]);

/** The playbook does not go with the matter's columns or document types; the
 *  matter is unchanged, and the refusal's text says what the person can do. */
export const isPlaybookMatterRefusal = (error: unknown): error is APIError =>
  APIError.is(error) &&
  typeof error.code === "string" &&
  MATTER_REFUSAL_CODES.has(error.code);

type AutoRunNotice =
  | { type: "started"; count: number }
  | { type: "refused"; count: number }
  | { type: "no-match" };

/** What an auto-run tells the person: what started and what did not, or that
 *  no playbook fits the documents. */
export const autoRunNotices = ({
  playbooksRun,
  refusals,
}: {
  playbooksRun: number;
  refusals: readonly unknown[];
}): AutoRunNotice[] => {
  const notices: AutoRunNotice[] = [];
  if (playbooksRun > 0) {
    notices.push({ type: "started", count: playbooksRun });
  }
  if (refusals.length > 0) {
    notices.push({ type: "refused", count: refusals.length });
  }
  return notices.length === 0 ? [{ type: "no-match" }] : notices;
};
