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
      /** The person's own edit session of the document, when one is open. */
      sessionId: EditSessionId | undefined;
    }
  | { type: "reject"; userId: SafeId<"user"> }
  | { type: "revert"; userId: SafeId<"user"> }
  | { type: "save"; sessionId: EditSessionId; mention: DraftMention };

export type SuggestionMove =
  /** The event does not apply here; whoever sent it must be told. */
  | { type: "refused" }
  /** The suggestion already stands where the event would put it. */
  | { type: "kept" }
  | { type: "free" }
  | { type: "claimed"; sessionId: EditSessionId }
  | { type: "held"; sessionId: EditSessionId }
  | { type: "decided"; status: "accepted" | "rejected" };

const REFUSED = { type: "refused" } as const;
const KEPT = { type: "kept" } as const;
const FREE = { type: "free" } as const;

const accept = (
  state: SuggestionState,
  sessionId: EditSessionId | undefined,
): SuggestionMove => {
  if (state.type === "held") {
    return state.sessionId === sessionId ? KEPT : REFUSED;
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
    return event.type === "revert" ? FREE : REFUSED;
  }
  const inSession = state.type !== "free";
  switch (event.type) {
    case "accept":
      return inSession && state.ownerId !== event.userId
        ? REFUSED
        : accept(state, event.sessionId);
    case "reject":
      return state.type === "held" ||
        (inSession && state.ownerId !== event.userId)
        ? REFUSED
        : { type: "decided", status: "rejected" };
    case "revert":
      return state.type === "claimed" && state.ownerId === event.userId
        ? FREE
        : REFUSED;
    case "save":
      return inSession && state.sessionId !== event.sessionId
        ? REFUSED
        : save(state, event.sessionId, event.mention);
    default:
      event satisfies never;
      return panic("Unhandled suggestion event");
  }
};
