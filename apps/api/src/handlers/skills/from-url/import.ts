import { Result } from "better-result";
import * as v from "valibot";

import { AGENT_SKILL_SCOPES } from "@/api/db/schema";
import { env } from "@/api/env";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  authorizeSkillInstallScope,
  installSkill,
} from "@/api/lib/skills/install";
import {
  createSkillPackageFetchContext,
  fetchSkillPackageFromUrl,
} from "@/api/lib/skills/skill-package";

const importSkillBodySchema = v.object({
  scope: v.picklist(AGENT_SKILL_SCOPES),
  url: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)),
});

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason: "Imports skill metadata without delivering stored-file bytes.",
  },
  description:
    "Fetch and install one agent skill from a URL pointing at a SKILL.md " +
    "file or a skill package. It is stored with a url origin, so it stays " +
    "editable afterwards. Importing an unchanged package again returns the " +
    "skill it installed. The result lists the package files the skill " +
    "does not keep (skippedFiles: path and reason). Team scope requires " +
    "admin or owner. To pull several skills out of a repository, use " +
    "skills.discover and then skills.import instead.",
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  body: importSkillBodySchema,
} satisfies HandlerConfig;

const importSkillFromUrl = createSafeRootHandler(
  config,
  async function* ({
    body,
    memberRole,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const authorization = authorizeSkillInstallScope({
      memberRole,
      scope: body.scope,
    });
    if (Result.isError(authorization)) {
      return Result.err(authorization.error);
    }

    const parsed = yield* Result.await(
      fetchSkillPackageFromUrl(
        body.url,
        createSkillPackageFetchContext({
          permit: grantThirdPartyOutboundPermit(),
          publicGithubToken: env.SKILL_IMPORT_GITHUB_TOKEN,
        }),
      ),
    );

    const installResult = await installSkill({
      use: INSTALLED_SKILL_USE,
      binaryFiles: parsed.binaryFiles,
      memberRole,
      onSlugTaken: "copy",
      origin: "url",
      parsed,
      recordAuditEvent,
      safeDb,
      scope: body.scope,
      session,
      user,
    });
    if (installResult.isErr()) {
      return Result.err(installResult.error);
    }

    return Result.ok({
      ...installResult.value,
      skippedFiles: parsed.skippedFiles,
    });
  },
);

export default importSkillFromUrl;
