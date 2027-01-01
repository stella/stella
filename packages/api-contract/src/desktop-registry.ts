import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import type {
  BusinessRegistrySearchCapabilities,
  BusinessRegistrySlug,
} from "./business-registries";
import desktopAccountPolicy from "./desktop-account-policy.json" with { type: "json" };

/**
 * What the API and the desktop app agree on; the app compiles the same file in.
 * `credentialRefusedMessage` is the whole body of the 401 that refuses the
 * credential itself, which has no code: the app ends its link and its agents on
 * these words, and installed apps hold them, so they stay as they are.
 */
export const DESKTOP_ACCOUNT_POLICY = desktopAccountPolicy;

/**
 * The account link protocols the page and the API accept. This desktop build
 * speaks `current`; `minimum` keeps installed desktops that are older linking
 * while the release that speaks `current` is not yet published. Protocol 7
 * names why a link failed; protocol 8 asks the server which device key a new
 * link takes (`DESKTOP_LINK_KEY_ALGORITHMS`). Once a desktop release with protocol 8 is published, `minimum` rises to 8 and the
 * protocol 6 handling below goes with it.
 */
export const DESKTOP_ACCOUNT_LINK_PROTOCOL = {
  current: desktopAccountPolicy.linkProtocol,
  minimum: 6,
} as const;

/**
 * The device keys a link may hold, by JOSE name; the API verifies proofs of
 * each. The server names the one a new link takes, which is the first unless
 * its operator set `DESKTOP_LINK_KEY_ALGORITHM`.
 */
export const DESKTOP_LINK_KEY_ALGORITHMS = ["ML-DSA-65", "ES256"] as const;

export type DesktopLinkKeyAlgorithm =
  (typeof DESKTOP_LINK_KEY_ALGORITHMS)[number];

/** What the desktop reads before it makes the key of a new link. */
export type DesktopLinkOptions = { keyAlgorithm: DesktopLinkKeyAlgorithm };

/**
 * The first link protocol that signs why a link failed (`failed:<reason>`).
 * An older desktop signs a bare `failed`, which names no reason, so the page
 * reports it as unavailable and offers no account switch.
 */
export const DESKTOP_LINK_FAILURE_REASON_PROTOCOL = 7;

/** A link protocol the page and the API still accept, or `null`. */
export const readDesktopLinkProtocol = (value: string | null) => {
  const parsed = parseIntegerToken(value, {
    sign: "unsigned",
    min: DESKTOP_ACCOUNT_LINK_PROTOCOL.minimum,
    max: DESKTOP_ACCOUNT_LINK_PROTOCOL.current,
  });
  // The app spells its protocol canonically; `07` is not protocol 7.
  return parsed.isOk() && String(parsed.value) === value ? parsed.value : null;
};
export const DESKTOP_ACCOUNT_PROTOCOL_HEADER =
  "X-Stella-Desktop-Account-Protocol";

export type DesktopRegistryConfig = {
  registries: {
    id: BusinessRegistrySlug;
    name: string;
    /** Absent only when a newer desktop is connected to an older API. */
    formatType?: "company-specification" | "registry-reference";
    /** Absent only when a newer desktop is connected to an older API. */
    searchCapabilities?: BusinessRegistrySearchCapabilities;
  }[];
  defaultRegistryId: BusinessRegistrySlug | null;
};

export const DESKTOP_TRADE_LICENCE_PREVIEW_LIMIT = 64;
export const DESKTOP_TRADE_LICENCE_SUBJECT_MAX_LENGTH = 1024;

export const desktopTradeRegisterPreviewSchema = v.variant("status", [
  v.object({
    status: v.literal("complete"),
    activeLicences: v.pipe(
      // `null`: an active licence without a stated subject.
      v.array(
        v.nullable(
          v.pipe(
            v.string(),
            v.maxLength(DESKTOP_TRADE_LICENCE_SUBJECT_MAX_LENGTH),
          ),
        ),
      ),
      v.maxLength(DESKTOP_TRADE_LICENCE_PREVIEW_LIMIT),
    ),
  }),
  v.object({ status: v.literal("not_found") }),
  v.object({ status: v.literal("unavailable") }),
]);

export type DesktopRegistrySearchResult = {
  id: string;
  name: string;
  /** Markers stripped, for desktops older than `rendered`; remove once those are unsupported. */
  text: string;
  /** Rendered output with its `**bold**` / `*italic*` markers intact.
   *  Absent only when a newer desktop is connected to an older API. */
  rendered?: string;
  tradeRegister?:
    v.InferOutput<typeof desktopTradeRegisterPreviewSchema> | undefined;
};

/** Whose default `defaultFormatId` is; `null` when there is none to own. */
export const DESKTOP_REGISTRY_DEFAULT_FORMAT_SOURCE = {
  user: "user",
  organization: "organization",
} as const;

export type DesktopRegistryDefaultFormatSource =
  (typeof DESKTOP_REGISTRY_DEFAULT_FORMAT_SOURCE)[keyof typeof DESKTOP_REGISTRY_DEFAULT_FORMAT_SOURCE];

export type DesktopRegistryDefaultFormat = {
  defaultFormatId: string | null;
  defaultFormatSource: DesktopRegistryDefaultFormatSource | null;
};

export type DesktopRegistrySearchResponse = DesktopRegistryDefaultFormat & {
  results: DesktopRegistrySearchResult[];
  formats: { id: string; name: string }[];
};
