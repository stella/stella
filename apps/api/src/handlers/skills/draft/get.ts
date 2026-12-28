import { Result } from "better-result";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";
import { countChangedLines } from "@stll/skills/compare-text";

import { skillEditAccess } from "@/api/lib/agent-skills/access";
import {
  readDraftFileChanges,
  summarizeDraftFileChanges,
} from "@/api/lib/agent-skills/draft-comparison";
import {
  comparedSkillDetails,
  readSkillDraftSummary,
} from "@/api/lib/agent-skills/publish-draft";
import {
  readSkillCopy,
  requireReadableSkill,
  skillNotFound,
} from "@/api/lib/agent-skills/skill-folder";
import { permitsSkillDrafts } from "@/api/lib/agent-skills/skill-tier";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const config = {
  effect: "read",
  contract: "patch",
  description:
    "Review what publishing a skill would change: the changed details and the " +
    "instructions with their published and draft wording, and the changed files " +
    "with their added and removed lines. Read one file's texts with " +
    "skills.draft.files.get. `changes` is null when nothing is unpublished. " +
    "Pass copyVersion to skills.publish as expectedCopyVersion to publish exactly " +
    "the reviewed changes.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: v.strictObject({ skillId: resourceIdSchema("agentSkill") }),
} satisfies HandlerConfig;

/** Names what is compared: another version is another thing to review. */
const versionOf = (compared: unknown) => sha256Hex(JSON.stringify(compared));

const reviewSkillDraft = createSafeRootHandler(
  config,
  async function* ({ memberRole, params: { skillId }, safeDb, session, user }) {
    if (!permitsSkillDrafts(memberRole)) {
      return Result.err(skillNotFound());
    }
    const read = yield* Result.await(
      safeDb(
        async (tx) =>
          await readSkillCopy(
            tx,
            {
              organizationId: session.activeOrganizationId,
              skillId,
              state: "draft",
            },
            async (folder) => {
              const { published } = folder;
              const readable = requireReadableSkill(published, user.id);
              if (Result.isError(readable)) {
                return readable;
              }
              const summary = await readSkillDraftSummary(tx, folder);
              return Result.ok({
                files:
                  summary === null
                    ? null
                    : await readDraftFileChanges(tx, { skillId }),
                summary,
              });
            },
          ),
      ),
    );
    const folder = yield* read;
    const { copyVersion, published, skill, tier } = folder;
    const { files, summary } = folder.contents;
    const details = comparedSkillDetails(folder);
    return Result.ok({
      id: published.id,
      name: skill.name,
      origin: published.origin,
      publication: published.publication,
      scope: published.scope,
      /** Whether the caller may publish or discard what they review. */
      editAccess: skillEditAccess({
        memberRole,
        skill: { origin: published.origin, tier },
      }),
      /** Names what is reviewed here: every edit makes another one. */
      copyVersion,
      updatedAt: skill.updatedAt,
      changes:
        summary === null || files === null
          ? null
          : {
              /** Deleted files the billing guidelines still name. */
              billingFiles: summary.files
                .filter(
                  ({ change, usedByBilling }) =>
                    change === "deleted" && usedByBilling,
                )
                .map(({ path }) => path),
              conflict: summary.conflict,
              details: {
                ...details,
                fields: summary.fields,
                version: versionOf(
                  summary.fields.map((field) => [
                    details.before[field],
                    details.after[field],
                  ]),
                ),
              },
              editors: summary.editors,
              files: await summarizeDraftFileChanges(files),
              instructions: summary.instructionsChanged
                ? {
                    after: skill.body,
                    before: published.body,
                    changedLines: countChangedLines(published.body, skill.body),
                    version: versionOf([published.body, skill.body]),
                  }
                : null,
              scheduledChange: summary.scheduledChange,
            },
    });
  },
);

export default reviewSkillDraft;
