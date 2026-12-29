/**
 * Where one suggestion stands, and every move between those places.
 *
 * `claimed` and `held` name an edit session that can still store a version of
 * the document. `held` means that session's stored draft contains the text, so
 * whatever publishes the draft accepts the suggestion with it: only another
 * save may take it out again. A row naming any other session is `free`.
 * Publishing is the one move not decided here: `acceptHeldSuggestions` accepts
 * every row the published draft holds.
 */

import { panic } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";

type EditSessionId = SafeId<"desktopEditSession">;

type InSession = {
  sessionId: EditSessionId;
  ownerId: SafeId<"user">;
};

export type SuggestionState =
  | { type: "free" }
  | ({ type: "claimed" } & InSession)
  | ({ type: "held" } & InSession)
  | { type: "decided" };

/** What a save says about one suggestion; an old client says nothing. */
export type DraftMention = "contained" | "omitted" | "unknown";

export type SuggestionEvent =
  | {
      type: "accept";
      userId: SafeId<"user">;
      /** The person's open edit session the change was applied in. A client
       *  that names none answers for the text itself, so its acceptance is
       *  decided at once. */
      sessionId: EditSessionId | undefined;
    }
  | { type: "reject"; userId: SafeId<"user"> }
  | { type: "revert"; userId: SafeId<"user"> }
  | { type: "save"; sessionId: EditSessionId; mention: DraftMention };

/** Why a decision was not taken. Whoever sent it must be told which. */
export const SUGGESTION_REFUSAL = {
  notFound: "not_found",
  decided: "decided",
  alreadyOpen: "already_open",
  /** Another person accepted it in a draft they have not finished. */
  appliedByOther: "applied_by_other",
  /** The person's own unfinished draft contains it. */
  heldInDraft: "held_in_draft",
  /** The edit session the acceptance names is over. */
  sessionEnded: "session_ended",
} as const;

export type SuggestionRefusal =
  (typeof SUGGESTION_REFUSAL)[keyof typeof SUGGESTION_REFUSAL];

/** What a decision on one suggestion answers. */
export type SuggestionDecision =
  { updated: true } | { updated: false; reason: SuggestionRefusal };

/**
 * Whether the person's own unfinished draft of the document may still contain
 * the clause they just rejected. A draft that names the suggestion refuses the
 * rejection instead; this is about one saved without naming it. `unknown`: it
 * could not be looked up, and the rejection stands all the same.
 */
export type OwnDraftText = "possible" | "none" | "unknown";

/** What a rejection answers. */
export type SuggestionRejection =
  | { updated: true; ownDraftText: OwnDraftText }
  | { updated: false; reason: SuggestionRefusal };

export const refuseDecision = (reason: SuggestionRefusal) =>
  ({ updated: false, reason }) as const;

export type SuggestionMove =
  /** The event does not apply here; whoever sent it must be told. */
  | { type: "refused"; reason: SuggestionRefusal }
  /** The suggestion already stands where the event would put it. */
  | { type: "kept" }
  | { type: "free" }
  | { type: "claimed"; sessionId: EditSessionId }
  | { type: "held"; sessionId: EditSessionId }
  | { type: "decided"; status: "accepted" | "rejected" };

const refused = (reason: keyof typeof SUGGESTION_REFUSAL) =>
  ({ type: "refused", reason: SUGGESTION_REFUSAL[reason] }) as const;
const KEPT = { type: "kept" } as const;
const FREE = { type: "free" } as const;

const accept = (
  state: SuggestionState,
  sessionId: EditSessionId | undefined,
): SuggestionMove => {
  if (state.type === "held") {
    return state.sessionId === sessionId ? KEPT : refused("heldInDraft");
  }
  return sessionId === undefined
    ? { type: "decided", status: "accepted" }
    : { type: "claimed", sessionId };
};

const save = (
  state: SuggestionState,
  sessionId: EditSessionId,
  mention: DraftMention,
): SuggestionMove => {
  const held = state.type === "held";
  switch (mention) {
    case "contained":
      // An acceptance may reach the server after the save that contains it.
      return held ? KEPT : { type: "held", sessionId };
    case "omitted":
      return state.type === "free" ? KEPT : FREE;
    // A client that names no suggestions cannot say whether the text is still
    // there. An open suggestion can be decided again; an acceptance without its
    // text cannot be put right.
    case "unknown":
      return held ? { type: "claimed", sessionId } : KEPT;
    default:
      mention satisfies never;
      return panic(`Unhandled draft mention: ${String(mention)}`);
  }
};

export const moveSuggestion = (
  state: SuggestionState,
  event: SuggestionEvent,
): SuggestionMove => {
  if (state.type === "decided") {
    return event.type === "revert" ? FREE : refused("decided");
  }
  if (event.type === "save") {
    return state.type !== "free" && state.sessionId !== event.sessionId
      ? refused("appliedByOther")
      : save(state, event.sessionId, event.mention);
  }
  if (state.type !== "free" && state.ownerId !== event.userId) {
    return refused("appliedByOther");
  }
  switch (event.type) {
    case "accept":
      return accept(state, event.sessionId);
    case "reject":
      return state.type === "held"
        ? refused("heldInDraft")
        : { type: "decided", status: "rejected" };
    case "revert":
      switch (state.type) {
        case "free":
          return refused("alreadyOpen");
        case "claimed":
          return FREE;
        case "held":
          return refused("heldInDraft");
        default:
          state satisfies never;
          return panic("Unhandled suggestion state");
      }
    default:
      event satisfies never;
      return panic("Unhandled suggestion event");
  }
};
