import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  isTanStackDeploymentAIProvider,
  ORGANIZATION_AI_PROVIDERS,
} from "@stll/ai-catalog";

import { consumeValidateProviderRateLimit } from "@/api/handlers/ai-config/validate-provider-rate-limit";
import { supportsRegion } from "@/api/lib/ai-config";
import {
  probeProvider,
  PROVIDER_PROBE_UNAVAILABLE,
} from "@/api/lib/ai-provider-probe";
import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import {
  declaredOrganizationScope,
  isActiveOrganizationMember,
} from "@/api/lib/auth";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { azureFoundryDeploymentsInputSchema } from "@/api/lib/azure-foundry";
import { ANTHROPIC_WORKSPACE_ID_PATTERN } from "@/api/lib/chat/anthropic-config";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import { openAICompatibleModelsSchema } from "@/api/lib/openai-compatible/config";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

export const validateProviderBody = v.object({
  provider: v.picklist(ORGANIZATION_AI_PROVIDERS),
  // Required by every provider but an OpenAI-compatible server, which may
  // take no key.
  apiKey: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(512))),
  anthropicWorkspaceId: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(256),
      v.regex(new RegExp(ANTHROPIC_WORKSPACE_ID_PATTERN, "u")),
    ),
  ),
  region: v.optional(v.picklist(["global", "eu", "ch"])),
  // Azure AI Foundry and OpenAI-compatible servers: where the models are
  // served. Azure lists the deployments to call, an OpenAI-compatible server
  // the models it must serve.
  endpoint: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(2048))),
  deployments: v.optional(azureFoundryDeploymentsInputSchema),
  models: v.optional(openAICompatibleModelsSchema),
});

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.accountControl,
  sessionScope: "active-organization",
  mcp: { type: "internal", reason: "provider_secret" },
  realtime: noResourceSetUpdates(
    "Asks the provider about a key; nothing is stored.",
  ),
  body: validateProviderBody,
} satisfies SessionHandlerConfig;

/** Preflight failure the caller cannot act on (Redis, session, or member read). */
const probeUnavailable = (error: unknown): HandlerError =>
  new HandlerError({
    status: 500,
    message: "Could not validate the provider key",
    cause: error,
  });

/**
 * Authenticated AI provider key health-check. The onboarding flow
 * calls this before the user has an active organization, so the gate
 * is a valid session plus membership of whatever organization the
 * session is scoped to, rather than a permission scope. Each call
 * makes an outbound request to the vendor with caller-supplied
 * credentials, so it carries its own per-user budget. The provider
 * probe goes through `safeOutboundFetchBytes`, which resolves DNS and
 * pins resolved addresses, so user-supplied Azure, Hugging Face and
 * OpenAI-compatible endpoints cannot reach private targets beyond the
 * origins a self-hosted operator listed.
 */
const validateProvider = createSafeSessionHandler(
  config,
  async function* ({ body, sessionScope, user }) {
    if (
      body.anthropicWorkspaceId !== undefined &&
      body.provider !== "anthropic"
    ) {
      return Result.err(
        new HandlerError({
          code: "ai_config_provider_invalid",
          status: 400,
          message: "Workspace ID is supported only for Anthropic",
        }),
      );
    }
    if (
      (body.provider !== "azure_foundry" && body.deployments !== undefined) ||
      (body.provider !== "openai_compatible" && body.models !== undefined) ||
      (!isTanStackDeploymentAIProvider(body.provider) &&
        body.endpoint !== undefined)
    ) {
      return Result.err(
        new HandlerError({
          code: "ai_config_provider_invalid",
          status: 400,
          message:
            "Endpoints are supported only for Azure AI Foundry and " +
            "OpenAI-compatible servers, deployments only for Azure AI " +
            "Foundry, and models only for OpenAI-compatible servers",
        }),
      );
    }
    if (body.provider === "openai_compatible" && body.models === undefined) {
      return Result.err(
        new HandlerError({
          code: "ai_config_provider_invalid",
          status: 400,
          message: "Add at least one model for openai_compatible",
        }),
      );
    }
    const keyedApiKey = body.apiKey;
    if (body.provider !== "openai_compatible" && keyedApiKey === undefined) {
      return Result.err(
        new HandlerError({
          code: "ai_config_provider_invalid",
          status: 400,
          message: `API key is required for ${body.provider}`,
        }),
      );
    }
    if (
      body.region &&
      body.region !== "global" &&
      !supportsRegion(body.provider)
    ) {
      return Result.err(
        new HandlerError({
          code: "ai_config_provider_invalid",
          status: 400,
          message: `The selected endpoint setting is not supported by ${body.provider}. Use global.`,
        }),
      );
    }

    const withinBudget = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await consumeValidateProviderRateLimit({ userId: user.id }),
        catch: probeUnavailable,
      }),
    );
    if (!withinBudget) {
      return Result.err(
        new HandlerError({
          status: 429,
          message: "Too many provider checks. Try again in a minute.",
        }),
      );
    }

    const isMember = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await isActiveOrganizationMember({
            userId: user.id,
            scope: declaredOrganizationScope(sessionScope),
          }),
        catch: probeUnavailable,
      }),
    );
    if (!isMember) {
      return Result.err(
        new HandlerError({
          status: 403,
          message: "Organization membership required",
        }),
      );
    }

    const result = await probeProvider(
      body.provider === "openai_compatible"
        ? {
            apiKey: body.apiKey,
            endpoint: body.endpoint,
            openAICompatibleModels:
              body.models ?? panic("Models were checked above"),
            permit: grantThirdPartyOutboundPermit(),
            provider: body.provider,
          }
        : {
            apiKey:
              keyedApiKey ?? panic("A keyed provider's key was checked above"),
            anthropicWorkspaceId: body.anthropicWorkspaceId,
            ...(body.provider === "azure_foundry"
              ? {
                  endpoint: body.endpoint,
                  azureDeployments: body.deployments,
                }
              : {}),
            permit: grantThirdPartyOutboundPermit(),
            provider: body.provider,
          },
    );
    if (!result.valid && result.code === PROVIDER_PROBE_UNAVAILABLE.code) {
      logger.warn("ai_config.provider_validation_unreachable", {
        provider: body.provider,
      });
      return Result.err(new HandlerError(PROVIDER_PROBE_UNAVAILABLE));
    }

    if (!result.valid) {
      logger.warn("ai_config.provider_validation_rejected", {
        provider: body.provider,
      });
    }

    return Result.ok(result);
  },
);

export default validateProvider;
