import type { LinkProps } from "@tanstack/react-router";
import { panic } from "better-result";

import type { DesktopPresence } from "@stll/api-contract/desktop-presence";
import { acceptsDocumentOcrRequests } from "@stll/api-contract/document-ocr-availability";
import type { DocumentOcrAvailability } from "@stll/api-contract/document-ocr-availability";
import { CHAT_TURN_ON_COMPUTER } from "@stll/api-contract/organization-ai-availability";
import type {
  AIActionKind,
  OrganizationAIAvailability,
} from "@stll/api-contract/organization-ai-availability";

import type { TranslationKey } from "@/i18n/types";
import { anyAvailable } from "@/lib/organization/feature-access/availability";
import type { Availability } from "@/lib/organization/feature-access/availability";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import type { OrganizationSettings } from "@/queries/organization-settings";

import { callerFeatureEnabled } from "./access.logic";
import { CALLER_FEATURE } from "./surfaces";

export type Capability =
  | "ai"
  | "chat"
  | "cloudChat"
  | "deepl"
  | "translation"
  | "ocr"
  | "desktop"
  | "verification"
  | "legalLists";
export type CapabilityReason =
  | "aiMissing"
  | "deeplMissing"
  | "translationMissing"
  | "ocrUnavailable"
  | "desktopUnavailable"
  | "featureUnavailable"
  | "availabilityUnknown";
const CAPABILITY_SETTINGS_ROUTES = {
  ai: "/settings/organization/models",
  desktop: "/settings/account/connections",
  features: "/settings/account/profile",
} as const satisfies Record<string, NonNullable<LinkProps["to"]>>;
export type CapabilitySettingsRoute =
  (typeof CAPABILITY_SETTINGS_ROUTES)[keyof typeof CAPABILITY_SETTINGS_ROUTES];
type CapabilityAvailability =
  | { type: "available" }
  | { type: "pending" }
  | { type: "error" }
  | {
      type: "unavailable";
      reason: CapabilityReason;
      settingsLink: CapabilitySettingsRoute;
    };
/**
 * What an action needs before it can start. An AI action names its kind: the
 * member's computer runs some kinds and not others, so no single answer says
 * whether AI is available. A chat turn is no such kind, for where it runs
 * depends on the chat: `chat` where the member can choose their computer,
 * `cloudChat` where only a cloud model takes the turn.
 */
export type ActionDescriptor =
  | { capability: Exclude<Capability, "ai"> | null }
  | { capability: "ai"; actionKind: Exclude<AIActionKind, "chat.send"> };
export type ActionCapabilities = {
  role: "admin" | "member";
  /** `ai` answers for the action kind that was asked about. */
  capabilities: Record<Capability, CapabilityAvailability>;
  /** Whether a worker is live or requests wait for a batch; unknown until observed. */
  documentOcr: DocumentOcrAvailability | undefined;
};
export const isCapabilityActionVisible = (
  action: ActionDescriptor,
  resolved: ActionCapabilities,
): boolean =>
  action.capability === null ||
  (resolved.capabilities[action.capability].type !== "pending" &&
    (resolved.role === "admin" ||
      resolved.capabilities[action.capability].type === "available"));

export const CAPABILITY_REASON_KEYS = {
  aiMissing: "capabilityActions.aiMissing",
  deeplMissing: "capabilityActions.deeplMissing",
  translationMissing: "capabilityActions.translationMissing",
  ocrUnavailable: "capabilityActions.ocrUnavailable",
  desktopUnavailable: "capabilityActions.desktopUnavailable",
  featureUnavailable: "capabilityActions.featureUnavailable",
  availabilityUnknown: "capabilityActions.availabilityUnknown",
} as const satisfies Record<CapabilityReason, TranslationKey>;

type ResolveActionCapabilitiesOptions = {
  role: string | undefined;
  ai: boolean | undefined | { status: "error" };
  /** Whether a chat can take a turn anywhere; what AI answers when unnamed. */
  chat?: boolean | undefined | { status: "error" };
  /** Whether a cloud model takes a chat turn; what AI answers when unnamed. */
  cloudChat?: boolean | undefined | { status: "error" };
  deepl: boolean | undefined | { status: "error" };
  ocr: DocumentOcrAvailability | undefined | { status: "error" };
  desktop: DesktopPresence["type"] | undefined | { status: "error" };
  settings:
    | Pick<
        OrganizationSettings,
        "capabilities" | "declaredFeatureIds" | "deploymentFeatures"
      >
    | undefined
    | { status: "error" };
};
const availability = (
  enabled: boolean | undefined | { status: "error" },
  {
    reason,
    settingsLink,
  }: { reason: CapabilityReason; settingsLink: CapabilitySettingsRoute },
): CapabilityAvailability => {
  if (enabled === undefined) {
    return { type: "pending" };
  }
  if (typeof enabled === "object") {
    return {
      type: "unavailable",
      reason: "availabilityUnknown",
      settingsLink,
    };
  }
  if (enabled) {
    return { type: "available" };
  }
  return { type: "unavailable", reason, settingsLink };
};

type BooleanObservation = boolean | undefined | { status: "error" };
const mapObservation = <T>(
  observation: T | undefined | { status: "error" },
  project: (value: T) => boolean,
): BooleanObservation => {
  if (observation === undefined) {
    return undefined;
  }
  if (
    observation !== null &&
    typeof observation === "object" &&
    "status" in observation
  ) {
    return { status: "error" };
  }
  return project(observation);
};

const translationObservation = (
  ai: BooleanObservation,
  deepl: BooleanObservation,
): BooleanObservation => {
  const toAvailability = (state: BooleanObservation): Availability<void> => {
    if (state === undefined) {
      return { status: "pending" };
    }
    if (typeof state === "object") {
      return { status: "error", error: state };
    }
    return state
      ? { status: "ready", value: undefined }
      : { status: "disabled" };
  };
  const combined = anyAvailable(toAvailability(ai), toAvailability(deepl));
  switch (combined.status) {
    case "ready":
      return true;
    case "disabled":
      return false;
    case "pending":
      return undefined;
    case "error":
      return { status: "error" };
    default:
      combined satisfies never;
      return panic("Unknown translation availability");
  }
};

/**
 * Whether a chat can take a turn: a cloud model answers, or the server takes
 * one for the member's computer. A computer that is not connected or not
 * signed in counts: the chat's Run on states say so, and a send there opens
 * stella desktop.
 */
export const canStartChat = ({
  available,
  computer,
}: Pick<OrganizationAIAvailability, "available" | "computer">):
  boolean | { status: "error" } => {
  if (available) {
    return true;
  }
  // The server would take the turn and end it: there is nothing to send it to.
  if (computer.status === "none") {
    return false;
  }
  const turn = CHAT_TURN_ON_COMPUTER[computer.status];
  switch (turn) {
    case "taken":
      return true;
    case "refused":
      return false;
    case "unknown":
      return { status: "error" };
    default:
      turn satisfies never;
      return panic("Unknown answer to a turn on the computer");
  }
};

/** Unknown observations never advertise a flow whose prerequisite was not established. */
export const resolveActionCapabilities = ({
  role,
  ai,
  chat = ai,
  cloudChat = ai,
  deepl,
  ocr,
  desktop,
  settings,
}: ResolveActionCapabilitiesOptions): ActionCapabilities => {
  const ocrObservation = mapObservation(ocr, acceptsDocumentOcrRequests);
  const desktopObservation = mapObservation(desktop, () => true);
  const verificationObservation = mapObservation(settings, (value) =>
    callerFeatureEnabled(value, CALLER_FEATURE.verification),
  );
  const legalListsObservation = mapObservation(settings, (value) =>
    callerFeatureEnabled(value, CALLER_FEATURE.legalLists),
  );
  const ocrValue = typeof ocr === "object" && "status" in ocr ? undefined : ocr;
  return {
    role: hasOrganizationManagementAccess(role) ? "admin" : "member",
    capabilities: {
      ai: availability(ai, {
        reason: "aiMissing",
        settingsLink: CAPABILITY_SETTINGS_ROUTES.ai,
      }),
      chat: availability(chat, {
        reason: "aiMissing",
        settingsLink: CAPABILITY_SETTINGS_ROUTES.ai,
      }),
      cloudChat: availability(cloudChat, {
        reason: "aiMissing",
        settingsLink: CAPABILITY_SETTINGS_ROUTES.ai,
      }),
      deepl: availability(deepl, {
        reason: "deeplMissing",
        settingsLink: CAPABILITY_SETTINGS_ROUTES.ai,
      }),
      translation: availability(translationObservation(ai, deepl), {
        reason: "translationMissing",
        settingsLink: CAPABILITY_SETTINGS_ROUTES.ai,
      }),
      ocr: availability(ocrObservation, {
        reason: "ocrUnavailable",
        settingsLink: CAPABILITY_SETTINGS_ROUTES.ai,
      }),
      // Installation, linking, and updating belong to the desktop action gate.
      desktop: availability(desktopObservation, {
        reason: "desktopUnavailable",
        settingsLink: CAPABILITY_SETTINGS_ROUTES.desktop,
      }),
      verification: availability(verificationObservation, {
        reason: "featureUnavailable",
        settingsLink: CAPABILITY_SETTINGS_ROUTES.features,
      }),
      legalLists: availability(legalListsObservation, {
        reason: "featureUnavailable",
        settingsLink: CAPABILITY_SETTINGS_ROUTES.features,
      }),
    } as const satisfies Record<Capability, CapabilityAvailability>,
    documentOcr: ocrValue,
  };
};
