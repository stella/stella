import type { OWNED_COMPLETION_KINDS } from "./owned-completion-kinds";

export const AI_PROVIDER_CONFIGURATION = {
  allowed: "allowed",
  permissionRequired: "permission_required",
  accountRestricted: "account_restricted",
} as const;

export const AI_UNAVAILABLE_REASON = {
  providerNotConfigured: "provider_not_configured",
  ownKeyRequired: "own_key_required",
  memberAssignmentRequired: "member_assignment_required",
  unreadable: "unreadable",
} as const;

/**
 * An AI action a client offers, by the kind the API records it under. The
 * member's computer can run the first group; the others run on a cloud model.
 */
export type AIActionKind =
  | (typeof OWNED_COMPLETION_KINDS)[number]
  | "case-law.analysis"
  | "case-law.research-answers"
  | "cells.translate"
  | "chat.send"
  | "document-reviews.start"
  | "document-translation.start"
  | "documents.bounding-boxes"
  | "recording-transcription.start"
  | "workflow.start";

/**
 * What the member's own computers can do now with the AI actions in
 * `computerActionKinds`, from what they last reported. One that just went to
 * sleep still reads as ready for a while, so an action's own answer is final.
 */
export type ComputerAIAvailability =
  | { status: "ready" }
  /** Connected; the coding agent there needs the member to sign in. */
  | { status: "needs_login" }
  /** Connected; the coding agent is at its usage limit, with its reset if known. */
  | { status: "limited"; resetsAt: string | null }
  /** Connected, without a coding agent that takes these actions. */
  | { status: "harness_unavailable" }
  /** The member has a computer, and none is connected. */
  | { status: "offline" }
  /** The member has no computer with stella desktop. */
  | { status: "none" }
  /** The organization keeps AI off members' computers. */
  | { status: "organization_off" }
  /** The member did not turn on agents on their computer. */
  | { status: "feature_off" }
  /** The member may start no AI work anywhere: `unavailableReason` says why. */
  | { status: "not_permitted" }
  /** It could not be read; nothing is known about the member's computers. */
  | { status: "unreadable" };

/**
 * What the server does with a chat turn sent to the member's computer in each
 * state. It takes one whose computer cannot run it now, and ends it saying
 * what to do there; it refuses one while turns may not run there at all.
 */
export const CHAT_TURN_ON_COMPUTER = {
  ready: "taken",
  needs_login: "taken",
  limited: "taken",
  harness_unavailable: "taken",
  offline: "taken",
  none: "taken",
  organization_off: "refused",
  feature_off: "refused",
  not_permitted: "refused",
  unreadable: "unknown",
} as const satisfies Record<
  ComputerAIAvailability["status"],
  "taken" | "refused" | "unknown"
>;

/** Member-visible AI availability, without provider credentials or configuration. */
export type OrganizationAIAvailability = {
  /**
   * Whether a cloud model answers this member. The actions in
   * `computerActionKinds` do not need one while `computer` is ready.
   */
  available: boolean;
  instanceProvisioned: boolean;
  orgConfigured: boolean;
  unavailableReason:
    (typeof AI_UNAVAILABLE_REASON)[keyof typeof AI_UNAVAILABLE_REASON] | null;
  providerConfiguration: (typeof AI_PROVIDER_CONFIGURATION)[keyof typeof AI_PROVIDER_CONFIGURATION];
  deferredServiceTierAvailable: boolean;
  mockAnswers: boolean;
  computer: ComputerAIAvailability;
  /** The kinds of AI action a member's computer runs. */
  computerActionKinds: readonly string[];
  /**
   * Whether the member's own computer writes a law change suggestion now.
   * Missing is unknown, never "none runs": from an API that does not say it,
   * where the state could not be read, and where none can begin because
   * suggestions or the computer are off. One that began before the computer
   * went off may still run then.
   */
  lawSuggestionRun?: "running" | "idle";
};

/**
 * Whether something can run an AI action of this kind for the member now: a
 * cloud model, or their own computer while it is ready and runs the kind. It
 * lives in the contract so that every client asks the same rule.
 */
export const canRunAIAction = (
  {
    available,
    computer,
    computerActionKinds,
  }: Pick<
    OrganizationAIAvailability,
    "available" | "computer" | "computerActionKinds"
  >,
  actionKind: AIActionKind,
): boolean =>
  available ||
  (computer.status === "ready" && computerActionKinds.includes(actionKind));

export type AIProviderSettingsResolution =
  | { type: "orgSettings" }
  | { type: "unavailable"; reason: "settingsUnreadable" }
  | {
      type: "defaultProvider";
      reason: "notPermitted" | "notConfigured";
    };

type ResolveAIProviderSettingsOptions = {
  orgConfigured: boolean;
  providerConfiguration: OrganizationAIAvailability["providerConfiguration"];
  readStatus: "ready" | "unavailable";
};

/** Configuration reads never decide whether a member is entitled to use AI. */
export const resolveAIProviderSettings = ({
  orgConfigured,
  providerConfiguration,
  readStatus,
}: ResolveAIProviderSettingsOptions): AIProviderSettingsResolution => {
  if (readStatus === "unavailable") {
    return { type: "unavailable", reason: "settingsUnreadable" };
  }
  if (orgConfigured) {
    return { type: "orgSettings" };
  }
  return {
    type: "defaultProvider",
    reason:
      providerConfiguration === AI_PROVIDER_CONFIGURATION.allowed
        ? "notConfigured"
        : "notPermitted",
  };
};
