import { Result } from "better-result";
import * as v from "valibot";

import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { authorizeSkillBinding } from "@/api/handlers/skills/skill-binding";
import { uniqueSlug } from "@/api/handlers/skills/slug";
import {
  findSkillDraftNames,
  type SkillDraftName,
  unapprovedSkillDraftNames,
} from "@/api/lib/agent-skills/draft-names";
import {
  parseSkillDraft,
  skillDraftTexts,
} from "@/api/lib/agent-skills/draft-package";
import { authorizeCreatedSkillReplay } from "@/api/lib/agent-skills/replay-authorization";
import { NEW_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import {
  completeHandlerReceipt,
  skipHandlerReceipt,
} from "@/api/lib/idempotency/request-receipts";
import { LIMITS } from "@/api/lib/limits";
import { installSkill } from "@/api/lib/skills/install";

/** SKILL.md is its body plus a short frontmatter. */
const MARKDOWN_MAX_CHARS = LIMITS.agentSkillBodyMaxChars + 4096;
const RESOURCES_MAX = 8;
const RESOURCE_PATH_MAX = 256;
const APPROVED_NAMES_MAX = 200;
const APPROVED_NAME_MAX_CHARS = 512;

const saveDraftBodySchema = v.object({
  markdown: v.pipe(v.string(), v.minLength(1), v.maxLength(MARKDOWN_MAX_CHARS)),
  resources: v.pipe(
    v.array(
      v.object({
        path: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(RESOURCE_PATH_MAX),
        ),
        content: v.pipe(
          v.string(),
          v.maxLength(LIMITS.agentSkillResourceModelContextMaxChars),
        ),
      }),
    ),
    v.maxLength(RESOURCES_MAX),
  ),
  approvedNames: v.pipe(
    v.array(v.pipe(v.string(), v.maxLength(APPROVED_NAME_MAX_CHARS))),
    v.maxLength(APPROVED_NAMES_MAX),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay", commit: "handler" },
  contentDelivery: {
    type: "none",
    reason:
      "Stores a draft skill and returns its metadata rather than file bytes.",
  },
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: { type: "internal", reason: "assistant_chat" },
  body: saveDraftBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Installs one private skill through installSkill, which serializes the install caps under its own advisory locks in one transaction.",
  },
} satisfies HandlerConfig;

/** Stored, or back for review with the names its author has not approved. */
type SaveDraftOutcome =
  | { type: "review"; names: SkillDraftName[] }
  | { type: "saved"; skill: { id: SafeId<"agentSkill"> } };

/**
 * Store a reviewed skill draft as a private, unpublished skill. Its text is
 * checked for names of people and organizations again, as it is now: a name
 * its author did not approve sends the draft back for review instead, since a
 * stored skill reaches everyone it is later shared with.
 */
const saveSkillDraft = createSafeRootHandler(
  config,
  async function* ({
    body,
    memberRole,
    recordAuditEvent,
    requestReceipt,
    safeDb,
    scopedDb,
    session,
    user,
  }) {
    const { draft, parsed } = parseSkillDraft(body);
    const skill = yield* parsed;
    const names = yield* Result.await(
      findSkillDraftNames({
        organizationId: session.activeOrganizationId,
        scopedDb,
        texts: skillDraftTexts(draft),
        workspaceId: null,
      }),
    );
    const unapproved = unapprovedSkillDraftNames(names, body.approvedNames);
    if (unapproved.length > 0) {
      // Nothing is stored, the names it found included.
      skipHandlerReceipt(requestReceipt);
      return Result.ok<SaveDraftOutcome>({ type: "review", names: unapproved });
    }

    const binding = { boundClientId: null, boundWorkspaceId: null };
    yield* Result.await(
      authorizeSkillBinding({ binding, memberRole, safeDb, scope: "private" }),
    );
    const saved = (id: SafeId<"agentSkill">): SaveDraftOutcome => ({
      type: "saved",
      skill: { id },
    });
    const installed = yield* Result.await(
      installSkill({
        binding,
        use: NEW_SKILL_USE,
        memberRole,
        onInstalled: async (tx, { id }) =>
          await completeHandlerReceipt(tx, { requestReceipt, body: saved(id) }),
        origin: "authored",
        parsed: skill,
        recordAuditEvent,
        safeDb,
        scope: "private",
        session,
        slug: uniqueSlug(skill.name),
        user,
      }),
    );
    return Result.ok(saved(installed.id));
  },
  {
    authorize: authorizeOrganizationReplay,
    authorizeReplay: authorizeCreatedSkillReplay,
  },
);

export default saveSkillDraft;
