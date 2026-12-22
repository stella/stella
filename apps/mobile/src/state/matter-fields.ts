import type { Result } from "better-result";

import type { ApiError } from "@/state/api-request";

export type MatterField = "name" | "reference";
export type MatterDraft = {
  readonly text: string;
  readonly issue: ApiError | "unsaved" | null;
};

// A clean field follows the next detail load. A draft belongs to this screen
// until its own write is acknowledged or the person discards it.
export type MatterDrafts = Record<MatterField, MatterDraft | null>;

export const matterFieldValues = (
  drafts: MatterDrafts,
  matter: Record<MatterField, string>,
) => ({
  name: drafts.name?.text ?? matter.name,
  reference: drafts.reference?.text ?? matter.reference,
});

type MatterFieldResult = {
  field: MatterField;
  submitted: MatterDraft;
  saved: Result<void, ApiError>;
};

export const settleMatterField = (
  drafts: MatterDrafts,
  { field, submitted, saved }: MatterFieldResult,
): MatterDrafts => {
  const current = drafts[field];
  if (!current) {
    return drafts;
  }
  if (current !== submitted) {
    // A native event may arrive before the disabled render, even changing
    // the field back to the previous server value.
    return {
      ...drafts,
      [field]:
        saved.isOk() && current.text.trim() === submitted.text.trim()
          ? null
          : { text: current.text, issue: "unsaved" },
    };
  }
  return {
    ...drafts,
    [field]: saved.isOk() ? null : { text: submitted.text, issue: saved.error },
  };
};
