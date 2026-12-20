import { Result } from "better-result";
import * as v from "valibot";

import { LOOKUP_REGISTRIES } from "@stll/docx-engine/types";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { getOrganizationRegistryHandler } from "@/api/lib/business-registries/credentials";
import {
  BUSINESS_REGISTRY_DISPATCH,
  registryConfigurationRequired,
  type RegistrySelectionFields,
  validateRegistryLookupSelection,
} from "@/api/lib/business-registries/dispatch";
import {
  createDispatchLookupResolver,
  isPlausibleLookupValue,
  lookupRegistryName,
  renderLookupOutput,
} from "@/api/lib/docx/lookup-fields";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";

import { getLookupPreviewOutcome } from "../lookup-preview-cache";

const lookupPreviewBodySchema = v.object({
  registry: v.picklist(LOOKUP_REGISTRIES),
  number: v.pipe(v.string(), v.maxLength(64)),
  format: v.nullable(v.pipe(v.string(), v.maxLength(2000))),
  purpose: v.optional(v.literal("commercial-register-extract")),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Preview a registry-lookup field: resolve a company number against the " +
    "chosen public register and render the field's format string over the " +
    "hit, returning the text with its bold and italic markers left in place " +
    "for the client to interpret. Refused when the number is not plausible " +
    "for that register or required credentials are missing, and " +
    "a 404 when the company is not found. Outcomes are cached per register " +
    "and number, and no model is involved.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "template_authoring_ui",
    consumesServices: true,
  },
  access: "read",
  body: lookupPreviewBodySchema,
} satisfies HandlerConfig;

/**
 * Deterministic live preview of a registry-lookup field: number → registry
 * hit → the field's `[token]` format rendered as text. `rendered` carries the
 * format's `**bold**` / `*italic*` markers verbatim (the marker grammar in
 * docx/lookup-fields.ts); the client decides presentation — the studio
 * parses them into formatted preview runs. No AI is involved on this path.
 */
const lookupPreview = createSafeRootHandler(
  config,
  async function* ({ body, scopedDb, session }) {
    const observer = actionRequestObserver(
      session.activeOrganizationId,
      ACTION_COST_CALL_KIND.registryRequest,
    );
    const { registry, format } = body;
    const number = body.number.trim();
    const registryName = lookupRegistryName(registry);
    // A preview asks for the full record by its purpose, not by a detail.
    const invalidSelection = validateRegistryLookupSelection({
      registry,
      detail: undefined,
      query: number,
      purpose: body.purpose,
      fields: {
        query: "number",
        detail: "purpose",
      } satisfies RegistrySelectionFields<typeof body>,
    });
    if (invalidSelection) {
      return Result.err(invalidSelection);
    }

    if (!isPlausibleLookupValue(registry, number)) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: `"${number}" is not a valid ${registryName} number.`,
        }),
      );
    }

    const handler = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await getOrganizationRegistryHandler({
            scopedDb,
            organizationId: session.activeOrganizationId,
            registry,
          }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Could not load registry configuration",
            cause,
          }),
      }),
    );
    if (!handler.isDeployAvailable()) {
      return Result.err(registryConfigurationRequired(registry));
    }
    const resolveLookup = createDispatchLookupResolver({
      observer,
      organizationId: session.activeOrganizationId,
      permit: grantThirdPartyOutboundPermit(),
      dispatch: { ...BUSINESS_REGISTRY_DISPATCH, [registry]: handler },
    });
    const cacheKey = `${session.activeOrganizationId}:${registry}:${handler.cacheVersion ?? "deployment"}:${number.replaceAll(/\s/gu, "")}`;
    const outcome = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await getLookupPreviewOutcome({
            key: cacheKey,
            // The per-registry adapters own timeouts on their upstream calls.
            load: async () => await resolveLookup({ registry, query: number }),
          }),
        catch: (cause) =>
          new HandlerError({
            status: 502,
            code: "internal_error",
            message: `${registryName} lookup failed`,
            cause,
          }),
      }),
    );

    if (outcome.type === "not-found") {
      return Result.err(
        new HandlerError({
          status: 404,
          message: `No company found in ${registryName} for "${number}".`,
        }),
      );
    }
    if (outcome.type === "error") {
      return Result.err(
        outcome.configurationRequired ??
          outcome.upstreamFailure ??
          new HandlerError({
            status: 502,
            code: "internal_error",
            message: `${registryName} lookup failed: ${outcome.message}`,
          }),
      );
    }

    return Result.ok({ rendered: renderLookupOutput(format, outcome.hit) });
  },
);

export default lookupPreview;
