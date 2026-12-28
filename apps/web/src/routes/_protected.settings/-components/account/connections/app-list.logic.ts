import {
  VERIFIED_OAUTH_CLIENT_BRANDS,
  type VerifiedOAuthClientBrand,
} from "@stll/api-contract";
import { stripDirectionalControls } from "@stll/ui/bidi-text";

import { VERIFIED_CLIENT_IDENTITY } from "@/components/oauth-consent/client-identity.logic";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
import type { ConnectedApp } from "@/routes/_protected.settings/-queries/connections";

const ASSISTANTS = VERIFIED_OAUTH_CLIENT_BRANDS.filter(
  (brand) =>
    brand === "claude" ||
    brand === "chatgpt" ||
    brand === "claude_code" ||
    brand === "codex",
);
export type Assistant = (typeof ASSISTANTS)[number];

export const assistantName = (brand: Assistant) =>
  VERIFIED_CLIENT_IDENTITY[brand].name;

// Keep the pre-brand wire format readable during a rolling update.
export type AppGrant = Omit<ConnectedApp, "brand"> & {
  brand?: VerifiedOAuthClientBrand | null;
};
type AppGroup = {
  brand: VerifiedOAuthClientBrand | null;
  name: string;
  grants: AppGrant[];
};

// A server without brand information cannot authenticate a product name.
// In particular, two apps can register exactly the same display name.
export const appList = (connections: readonly AppGrant[], query: string) => {
  const groups = new Map<string, AppGroup>();
  for (const grant of connections) {
    const brand =
      VERIFIED_OAUTH_CLIENT_BRANDS.find(
        (candidate) => "brand" in grant && grant.brand === candidate,
      ) ?? null;
    const key = brand ?? `grant:${grant.id}`;
    const group = groups.get(key);
    if (group) {
      group.grants.push(grant);
    } else {
      groups.set(key, {
        brand,
        name: brand
          ? VERIFIED_CLIENT_IDENTITY[brand].name
          : stripDirectionalControls(grant.clientName ?? grant.clientId),
        grants: [grant],
      });
    }
  }

  const connected = [...groups.entries()].filter(([, group]) =>
    group.grants.some((grant) =>
      matchesConnectionQuery(query, [
        group.name,
        grant.clientName,
        grant.organizationName,
      ]),
    ),
  );
  const available = ASSISTANTS.filter(
    (brand) =>
      !groups.has(brand) &&
      matchesConnectionQuery(query, [assistantName(brand)]),
  );
  return {
    connected,
    standard: available.filter(
      (brand) => brand === "claude" || brand === "chatgpt",
    ),
    developer: available.filter(
      (brand) => brand === "claude_code" || brand === "codex",
    ),
  };
};
