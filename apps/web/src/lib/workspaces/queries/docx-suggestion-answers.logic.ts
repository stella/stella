/**
 * The fields of the DOCX suggestion answers that came with the column
 * `docx_suggestions.draft_held_at`, and `ownDraftText` after them. An earlier
 * server does not name them, and one may answer while a release rolls out. Drop
 * this module once no server of an earlier release can answer.
 */

import type { WebApiRoutes } from "@/lib/api-contract";

type SuggestionEndpoint =
  WebApiRoutes["docx-suggestions"][":workspaceId"]["entity"][":entityId"];

type DraftHolder =
  SuggestionEndpoint["get"]["response"][200]["items"][number]["draftHolder"];

/** Why the server left a suggestion as it is. */
export type DocxSuggestionRefusal = Extract<
  SuggestionEndpoint["suggestion"][":suggestionId"]["resolve"]["patch"]["response"][200],
  { updated: false }
>["reason"];

export type RefusedSuggestion = { id: string; reason: DocxSuggestionRefusal };

type RefusedAnswer = { reason?: DocxSuggestionRefusal };

export const draftHolderIn = ({
  draftHolder = null,
}: {
  draftHolder?: DraftHolder;
}) => draftHolder;

/** The earlier server resolves every open suggestion, so this one was not. */
export const resolveRefusalIn = ({ reason = "decided" }: RefusedAnswer) =>
  reason;

/** The earlier server reopens every decided suggestion, so this one was not. */
export const revertRefusalIn = ({ reason = "already_open" }: RefusedAnswer) =>
  reason;

type OwnDraftText =
  SuggestionEndpoint["reject-pending"]["patch"]["response"][200]["ownDraftText"];

/** Whether the person has to hear that their unfinished draft may still contain
 *  the rejected text. An earlier server does not say, and neither does one that
 *  could not look. */
export const mayBeInOwnDraft = ({
  ownDraftText = "none",
}: {
  updated?: true;
  ownDraftText?: OwnDraftText;
}) => ownDraftText === "possible";

type RejectPendingAnswer = {
  rejectedIds: readonly string[];
  refused?: readonly RefusedSuggestion[];
};

/** The earlier server only leaves out what was not open any more. */
export const rejectRefusalsIn = (
  { rejectedIds, refused }: RejectPendingAnswer,
  sentIds: readonly string[],
): readonly RefusedSuggestion[] => {
  if (refused !== undefined) {
    return refused;
  }
  const rejected = new Set(rejectedIds);
  return sentIds
    .filter((id) => !rejected.has(id))
    .map((id) => ({ id, reason: "decided" }));
};
