import { Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { agentSkills } from "@/api/db/schema";
import { toAgentSkillResponse } from "@/api/handlers/skills/response";
import { readSkillDraftSummary } from "@/api/lib/agent-skills/publish-draft";
import {
  readSkillCopy,
  readSkillFolderFiles,
  skillStateQuery,
} from "@/api/lib/agent-skills/skill-folder";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  LIBRARY_EDITOR_COLUMNS,
  libraryEditorJoins,
  toLibraryEditor,
} from "@/api/lib/library/last-editor";

const getSkillParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one agent skill in full: its instruction body, scope, origin, " +
    "version, license, compatibility, source URL, slash command, invocation " +
    "(`auto` or `manual`: whether the assistant may use it on its own), the " +
    "matter (`boundWorkspaceId`) or client (`boundClientId`) it is bound to, and every " +
    "resource file with its content. `draft` lists the unpublished changes, " +
    "null when there are none; edit from state=draft. A skill never published (`publication`) has only state=draft. `updatedBy` is the member who last changed the published skill, null when no member is known. Pass copyVersion as expectedCopyVersion when editing the skill or its files. A team skill is readable by every " +
    "member of the organization, a bound one only by members who reach its " +
    "matter or client; a private one only by its author.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: getSkillParamsSchema,
  query: v.strictObject({ state: skillStateQuery() }),
} satisfies HandlerConfig;

const getSkill = createSafeRootHandler(
  config,
  async function* ({ params, query, safeDb, session, user }) {
    const read = yield* Result.await(
      safeDb(
        async (tx) =>
          await readSkillCopy(
            tx,
            {
              organizationId: session.activeOrganizationId,
              skillId: params.skillId,
              state: query.state,
            },
            async (folder) => {
              const { skill } = folder;
              // Team skills run on behalf of every member, and members propose
              // and comment on them, so their bodies are readable org-wide (the
              // row policy says the same). Editing stays gated on admin/owner
              // in skills.update.
              if (skill.scope === "private" && skill.userId !== user.id) {
                return Result.err(
                  new HandlerError({ status: 403, message: "Forbidden" }),
                );
              }
              const draft = await readSkillDraftSummary(tx, folder);
              const files = await readSkillFolderFiles(tx, {
                skillId: skill.id,
                state: query.state,
              });
              const {
                member: [editorMember, editorMemberCondition],
                user: [editorUser, editorUserCondition],
              } = libraryEditorJoins(
                agentSkills.updatedBy,
                session.activeOrganizationId,
              );
              const [editor] = await tx
                .select(LIBRARY_EDITOR_COLUMNS)
                .from(agentSkills)
                .leftJoin(editorMember, editorMemberCondition)
                .leftJoin(editorUser, editorUserCondition)
                .where(eq(agentSkills.id, skill.id))
                .limit(1);
              return files.map((resources) => ({ draft, editor, resources }));
            },
          ),
      ),
    );
    const { contents, copyVersion, skill } = yield* read;
    return Result.ok({
      ...toAgentSkillResponse(skill, contents.resources),
      copyVersion,
      draft: contents.draft,
      updatedBy:
        contents.editor === undefined ? null : toLibraryEditor(contents.editor),
    });
  },
);

export default getSkill;
