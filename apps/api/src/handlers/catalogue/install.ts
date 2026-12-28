import { Result } from "better-result";
import * as v from "valibot";

import { findCatalogueEntry, isGithubSkillEntry } from "@stll/catalogue";

import type { AGENT_SKILL_SCOPES } from "@/api/db/schema";
import { env } from "@/api/env";
import { catalogueRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { authorizeCreatedSkillReplay } from "@/api/lib/agent-skills/replay-authorization";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";
import { completeHandlerReceipt } from "@/api/lib/idempotency/request-receipts";
import {
  authorizeSkillInstallScope,
  installSkill,
  preflightSkillInstall,
} from "@/api/lib/skills/install";

import { resolveCatalogueSkillPackage } from "./catalogue-skill-package";

const installSkillScopeValues = [
  "team",
  "private",
] as const satisfies typeof AGENT_SKILL_SCOPES;

const installSkillBody = v.object({
  slug: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  scope: v.optional(
    v.union([
      v.literal(installSkillScopeValues[0]),
      v.literal(installSkillScopeValues[1]),
    ]),
  ),
});

const installScope = ({ scope }: v.InferOutput<typeof installSkillBody>) =>
  scope ?? "team";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay", commit: "handler" },
  contentDelivery: {
    type: "none",
    reason: "Installs a bundled skill without returning stored-file bytes.",
  },
  description:
    "Install one catalogue skill into the organization by slug, at team " +
    "scope (the default) or private scope. Team scope requires admin or " +
    "owner. The skill is stored as bundled content, so it cannot be edited " +
    "afterwards. Refused when that slug is already installed at the same " +
    "scope, or when the scope's skill limit is reached.",
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: catalogueRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  body: installSkillBody,
} satisfies HandlerConfig;

const installBundledSkill = createSafeRootHandler(
  config,
  async function* ({
    body,
    memberRole,
    recordAuditEvent,
    requestReceipt,
    safeDb,
    session,
    user,
  }) {
    const entry = findCatalogueEntry("skill", body.slug);
    if (
      !isDeploymentFeatureEnabled("FEATURE_PUBLIC_TOOLS") &&
      entry !== undefined &&
      isGithubSkillEntry(entry)
    ) {
      return yield* Result.err(
        new HandlerError({ status: 404, message: "Skill not found" }),
      );
    }

    const scope = installScope(body);
    const preflightResult = await preflightSkillInstall({
      memberRole,
      safeDb,
      scope,
      session,
      slug: body.slug,
      user,
    });
    if (Result.isError(preflightResult)) {
      return yield* Result.err(preflightResult.error);
    }

    const resolvedResult = await resolveCatalogueSkillPackage(body.slug, {
      permit: grantThirdPartyOutboundPermit(),
      ...(env.GITHUB_TOKEN ? { githubToken: env.GITHUB_TOKEN } : {}),
    });
    if (Result.isError(resolvedResult)) {
      return yield* Result.err(resolvedResult.error);
    }

    const { installSlug } = resolvedResult.value;
    const installedSkill = (id: SafeId<"agentSkill">) => ({
      id,
      slug: installSlug,
    });
    const installResult = await installSkill({
      use: INSTALLED_SKILL_USE,
      memberRole,
      onInstalled: async (tx, { id }) =>
        await completeHandlerReceipt(tx, {
          requestReceipt,
          body: installedSkill(id),
        }),
      // Both in-tree and github-sourced catalogue skills are curated content
      // pinned by the catalogue (github skills by commit SHA), so they use the
      // non-editable `bundled` origin rather than the user-editable `url`
      // origin; re-installing is how an updated catalogue entry propagates.
      origin: "bundled",
      parsed: resolvedResult.value.package,
      recordAuditEvent,
      safeDb,
      scope,
      session,
      // Store the catalogue slug, never the upstream frontmatter name: a
      // github skill whose SKILL.md `name` differs from the catalogue slug
      // must still install under the slug so install-state matching,
      // re-install detection, and uninstall can find the row. In-tree skills
      // already guarantee name == slug, so this is a structural no-op there.
      slug: installSlug,
      user,
    });
    if (installResult.isErr()) {
      return yield* Result.err(installResult.error);
    }

    return Result.ok(installedSkill(installResult.value.id));
  },
  {
    authorize: authorizeOrganizationReplayWith(
      async ({ body, memberRole }) =>
        await Promise.resolve(
          authorizeSkillInstallScope({ memberRole, scope: installScope(body) }),
        ),
    ),
    authorizeReplay: authorizeCreatedSkillReplay,
  },
);

export default installBundledSkill;
