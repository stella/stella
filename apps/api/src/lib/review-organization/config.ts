import * as v from "valibot";

import { AUTH_PROVIDER_ID_PATTERN } from "@stll/api-contract/safe-id";

import { env } from "@/api/env";
import type { SafeId } from "@/api/lib/branded-types";
import {
  emailAddressSchema,
  normalizeEmail,
} from "@/api/lib/email/normalized-email";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";

/**
 * The one restricted review account and the organization it owns. Only this
 * pair is ever reset and reseeded with sample data; every other organization
 * is out of reach of this module.
 */
export type ReviewOrganizationConfig = {
  email: string;
  organizationId: SafeId<"organization">;
  /** The demo organization, which the reset must never touch. */
  demoOrganizationId: string | null;
  /** The demo account, which must never be the review account. */
  demoEmail: string | null;
};

const organizationIdSchema = v.pipe(
  v.string(),
  v.regex(AUTH_PROVIDER_ID_PATTERN),
);

type ConfigSource = Readonly<Record<string, unknown>>;

const optionalString = (source: ConfigSource, key: string): string | null => {
  const value = source[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
};

/**
 * Read the review identity from configuration. Returns null unless both
 * values are present and well formed, so an unconfigured deployment has no
 * review organization at all.
 */
export const reviewOrganizationConfigFrom = (
  source: ConfigSource,
): ReviewOrganizationConfig | null => {
  const email = v.safeParse(
    emailAddressSchema,
    optionalString(source, "APP_REVIEW_ACCOUNT_EMAIL"),
  );
  const organizationId = v.safeParse(
    organizationIdSchema,
    optionalString(source, "APP_REVIEW_ORGANIZATION_ID"),
  );
  if (!email.success || !organizationId.success) {
    return null;
  }
  const demoEmail = optionalString(source, "DEMO_ACCOUNT_EMAIL");
  return {
    email: email.output,
    organizationId: brandPersistedOrganizationId(organizationId.output),
    demoOrganizationId: optionalString(source, "DEMO_ACCOUNT_ORGANIZATION_ID"),
    demoEmail: demoEmail === null ? null : normalizeEmail(demoEmail),
  };
};

/** The deployment's review identity, or null when it is not configured. */
export const readReviewOrganizationConfig =
  (): ReviewOrganizationConfig | null =>
    // The environment module is read by key so this stays valid whichever
    // keys the deployment declares; undeclared keys read as absent.
    reviewOrganizationConfigFrom(env);
