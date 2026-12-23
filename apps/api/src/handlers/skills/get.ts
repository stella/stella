import { Result } from "better-result";
import { and, eq, exists, sql } from "drizzle-orm";
import * as v from "valibot";

import { agentSkillCitations, agentSkills } from "@/api/db/schema";
import { toAgentSkillResponse } from "@/api/handlers/skills/response";
import { skillEditAccess } from "@/api/lib/agent-skills/access";
import { readLawDraftWait } from "@/api/lib/agent-skills/law-suggestion-status";
import { readSkillDraftSummary } from "@/api/lib/agent-skills/publish-draft";
import {
  readSkillCopy,
  readSkillFolderFiles,
  requireReadableSkill,
  skillStateQuery,
} from "@/api/lib/agent-skills/skill-folder";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  LIBRARY_EDITOR_COLUMNS,
  libraryEditorJoins,
  toLibraryEditor,
} from "@/api/lib/library/last-editor";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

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
    "null when there are none; edit from state=draft. `editAccess` is what you may write: `content`, only `enablement` (a skill shipped with stella), or `none`. A skill never published (`publication`) has only state=draft. `updatedBy` is the member who last changed the published skill, null when no member is known. `citesLaw` says whether it cites a provision of a law; `lawSuggestionWaitsUntil` is until when the first suggested wording for a changed one waits for a member's own computer, null when none waits or you may not edit the skill. Pass copyVersion as expectedCopyVersion when editing the skill or its files. A team skill is readable by every " +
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

const UNANSWERED_AGENT_SKILL_COLUMNS = [
  // Tenant id: the caller already knows its active organization.
  "organizationId",
  // Runtime configuration from the frontmatter, read on the server only.
  "metadata",
  // The opaque `copyVersion` carries this count.
  "copyWrites",
  // Only the citation summary reads these. A prior hash stays private.
  "citationReview",
  "citationsCheckedBuildId",
  "citationsCheckedAt",
  "citationsCheckedHash",
] as const satisfies readonly (keyof typeof agentSkills.$inferSelect)[];

const getSkill = createSafeRootHandler(
  config,
  async function* ({ memberRole, params, query, safeDb, session, user }) {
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
              const readable = requireReadableSkill(skill, user.id);
              if (Result.isError(readable)) {
                return readable;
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
                .select({
                  ...LIBRARY_EDITOR_COLUMNS,
                  citesLaw: sql<boolean>`${exists(
                    tx
                      .select({ id: agentSkillCitations.id })
                      .from(agentSkillCitations)
                      .where(
                        and(
                          eq(
                            agentSkillCitations.organizationId,
                            session.activeOrganizationId,
                          ),
                          eq(agentSkillCitations.skillId, skill.id),
                        ),
                      ),
                  )}`,
                })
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
    const { contents, copyVersion, skill, tier } = yield* read;
    const editAccess = skillEditAccess({ memberRole, skill: {origin:skill.origin, tier} });
    const citesLaw = contents.editor?.citesLaw ?? false;
    const waitsUntil =
      citesLaw && editAccess === "content"
        ? yield* Result.await(
            readLawDraftWait({
              now: new Date(),
              organizationId: session.activeOrganizationId,
              of: { skillId: skill.id },
            }),
          )
        : null;
    const answer = {
      ...toAgentSkillResponse(skill, contents.resources),
      copyVersion,
      draft: contents.draft,
      citesLaw,
      lawSuggestionWaitsUntil: waitsUntil?.toISOString() ?? null,
      editAccess,
      updatedBy:
        contents.editor === undefined ? null : toLibraryEditor(contents.editor),
    };
    // What the answer says beside the row: other tables and the caller's rights.
    type AnswerRow = typeof agentSkills.$inferSelect &
      Pick<
        typeof answer,
        | "resources"
        | "copyVersion"
        | "draft"
        | "citesLaw"
        | "lawSuggestionWaitsUntil"
        | "editAccess"
      >;
    type ExcusedColumn = (typeof UNANSWERED_AGENT_SKILL_COLUMNS)[number];
    true satisfies UnprojectedColumns<
      AnswerRow,
      typeof answer,
      ExcusedColumn
    > extends never
      ? true
      : never;
    true satisfies UnbackedProjectionKeys<
      AnswerRow,
      typeof answer,
      ExcusedColumn
    > extends never
      ? true
      : never;
    return Result.ok(answer);
  },
);

export default getSkill;
