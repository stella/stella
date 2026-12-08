import * as v from "valibot";

import { SSO_PROVIDER_ID_PATTERN } from "@/api/db/auth-schema";
import { uuidSchema } from "@/api/lib/custom-schema";

/**
 * An SSO provider: its row id (`Bun.randomUUIDv7()` in `sso-management.ts`)
 * or its provider id (`SSO_PROVIDER_ID_PATTERN`, checked by the table).
 */
export const ssoProviderParam = v.union([
  uuidSchema,
  v.pipe(v.string(), v.regex(new RegExp(SSO_PROVIDER_ID_PATTERN, "u"))),
]);

/** A verified-domain row id (`Bun.randomUUIDv7()` in `sso-management.ts`). */
export const ssoDomainParam = uuidSchema;

/** A pending-member row id (`Bun.randomUUIDv7()` in `sso-provisioning.ts`). */
export const ssoPendingMemberParam = uuidSchema;

/**
 * A SCIM credential id as `@better-auth/scim` mints it: its
 * `ba_scim_credential_` prefix and 32 base64url characters; the plugin
 * accepts up to 255 characters.
 */
export const scimCredentialParam = v.pipe(
  v.string(),
  v.regex(/^ba_scim_credential_[A-Za-z0-9_-]{1,236}$/u),
);
