import * as v from "valibot";

import {
  SSO_SETUP_KIND,
  SSO_SETUP_PICKER,
} from "@/features/sso/sso-setup-kinds";
import { routeSearchSchema } from "@/route-search-params";

/*
 * The route file stays in the entry graph, so the search schema lives apart
 * from the setup guide it drives.
 */

/**
 * The provider id a guide works with: the draft SAML id stella generates
 * before the provider exists, or the id the API gave an OIDC provider. Same
 * shape the API accepts for a SAML provider id.
 */
export const SSO_CONNECTION_ID_PATTERN = /^sso_[a-z0-9_-]{4,48}$/u;

/**
 * `setup` opens the picker or a provider's guide, `step` is the guide's
 * 1-based step and `connection` the provider id the guide's values belong to.
 * The id rides in the URL so a reload, or the link another administrator
 * opens, shows the same values the identity provider was given.
 */
export const ssoSetupSearchSchema = routeSearchSchema({
  setup: v.fallback(
    v.optional(v.union([v.literal(SSO_SETUP_PICKER), v.enum(SSO_SETUP_KIND)])),
    undefined,
  ),
  step: v.fallback(
    v.optional(v.pipe(v.string(), v.regex(/^[1-9]$/u))),
    undefined,
  ),
  connection: v.fallback(
    v.optional(v.pipe(v.string(), v.regex(SSO_CONNECTION_ID_PATTERN))),
    undefined,
  ),
});
