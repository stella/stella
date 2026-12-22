import { Result } from "better-result";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";
import { countChangedLines } from "@stll/skills/compare-text";

import {
  readDraftFileChanges,
  summarizeDraftFileChanges,
} from "@/api/lib/agent-skills/draft-comparison";
import { readSkillDraftSummary } from "@/api/lib/agent-skills/publish-draft";
import { readSkillFolder } from "@/api/lib/agent-skills/skill-folder";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "read",
  contract: "patch",
  description:
    "Review what publishing a skill would change: the changed details and the " +
    "instructions with their published and draft wording, and the changed files " +
    "with their added and removed lines. Read one file's texts with " +
    "skills.draft.files.get. `changes` is null when nothing is unpublished. " +
    "Pass updatedAt to skills.publish as expectedUpdatedAt to publish exactly " +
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
  async function* ({ params: { skillId }, safeDb, session, user }) {
    const read = yield* Result.await(
      safeDb(async (tx) => {
        const folder = await readSkillFolder(tx, {
          organizationId: session.activeOrganizationId,
          skillId,
          state: "draft",
        });
        if (Result.isError(folder)) {
          return folder;
        }
        const { published, skill } = folder.value;
        if (published.scope === "private" && published.userId !== user.id) {
          return Result.err(
            new HandlerError({ status: 403, message: "Forbidden" }),
          );
        }
        const summary = await readSkillDraftSummary(tx, folder.value);
        return Result.ok({
          files:
            summary === null
              ? null
              : await readDraftFileChanges(tx, { skillId }),
          published,
          skill,
          summary,
        });
      }),
    );
    const { files, published, skill, summary } = yield* read;
    const detailsOf = (row: typeof published) => ({
      command: row.command,
      description: row.description,
      name: row.name,
    });
    return Result.ok({
      id: published.id,
      name: skill.name,
      origin: published.origin,
      publication: published.publication,
      scope: published.scope,
      userId: published.userId,
      /** The version to publish: every edit moves it on. */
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
                after: detailsOf(skill),
                before: detailsOf(published),
                fields: summary.fields,
                version: versionOf(
                  summary.fields.map((field) => [
                    published[field],
                    skill[field],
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
