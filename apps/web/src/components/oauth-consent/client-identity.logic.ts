import { panic } from "better-result";

import type { VerifiedOAuthClientBrand } from "@stll/api-contract";
import { isolatedText } from "@stll/api-contract/display-name";
import { stripDirectionalControls } from "@stll/ui/bidi-text";

import type { OAuthConsentInfo } from "@/lib/oauth-provider";

const STELLA_PUBLISHER = "stella";

/** Product and publisher names are proper nouns: never translated. */
export const VERIFIED_CLIENT_IDENTITY = {
  stella: { name: "stella", publisher: STELLA_PUBLISHER },
  stella_cli: { name: "stella CLI", publisher: STELLA_PUBLISHER },
  stella_ios: { name: "stella for iOS", publisher: STELLA_PUBLISHER },
  stella_outlook: { name: "stella for Outlook", publisher: STELLA_PUBLISHER },
  claude: { name: "Claude", publisher: "Anthropic" },
  claude_code: { name: "Claude Code", publisher: "Anthropic" },
  chatgpt: { name: "ChatGPT", publisher: "OpenAI" },
  codex: { name: "Codex", publisher: "OpenAI" },
} as const satisfies Record<
  VerifiedOAuthClientBrand,
  { name: string; publisher: string }
>;

/** stella's own app: a person signs in to it, and connects nothing. */
export const isStellaClient = (identity: ConsentClientIdentity): boolean =>
  identity.type === "verified" && identity.publisher === STELLA_PUBLISHER;

export type ConsentClientIdentity =
  | {
      type: "verified";
      brand: VerifiedOAuthClientBrand;
      name: string;
      publisher: string;
    }
  | { type: "verified_unbranded"; name: string }
  | { type: "unverified"; name: string }
  | { type: "unknown"; name: string };

/** A name the app gave itself: it cannot reorder the words around it. */
const claimedName = (name: string | null, fallbackName: string) => {
  const plain = name === null ? "" : stripDirectionalControls(name).trim();
  return plain === "" ? fallbackName : isolatedText(plain);
};

/**
 * Who the consent screen says is asking. Only the server's verified brand
 * selects a product name, mark and publisher; otherwise the client's
 * registered name is shown as its own claim, so a client claiming a known
 * product's name from an unknown location reads as an unverified app with that
 * name and no mark. `fallbackName` stands in for a client that registered none.
 */
export const resolveConsentClientIdentity = (
  info: OAuthConsentInfo | null | undefined,
  fallbackName: string,
): ConsentClientIdentity => {
  if (!info) {
    return { type: "unknown", name: fallbackName };
  }
  const { client } = info;
  switch (client.type) {
    case "verified": {
      const identity = VERIFIED_CLIENT_IDENTITY[client.brand];
      return {
        type: "verified",
        brand: client.brand,
        name: identity.name,
        publisher: identity.publisher,
      };
    }
    case "verified_unbranded":
      return {
        type: "verified_unbranded",
        name: claimedName(client.name, fallbackName),
      };
    case "unverified":
      return {
        type: "unverified",
        name: claimedName(client.name, fallbackName),
      };
    default:
      client satisfies never;
      return panic("Unhandled consent client presentation");
  }
};
