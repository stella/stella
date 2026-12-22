import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import type { SkillMetadata } from "@stll/skills/frontmatter";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { SkillBindingScope } from "@/api/lib/agent-skills/binding";
import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import {
  lockSkillFolder,
  requireFreeSkillPath,
  requireRoomForSkillFile,
  requireSkillFile,
} from "@/api/lib/agent-skills/edit-skill";
import type { ModelOfferedSkills } from "@/api/lib/agent-skills/invocation";
import { RESOURCE_PATH_PATTERN } from "@/api/lib/agent-skills/resource-path";
import { windowSkillResource } from "@/api/lib/agent-skills/resource-window";
import { SKILL_CONTENT_TOOL_NAME } from "@/api/lib/agent-skills/skill-content-tools";
import {
  skillFileWrite,
  type WorkingSkillFolder,
  writeSkillFolder,
} from "@/api/lib/agent-skills/skill-folder-write";
import {
  recordSkillReadAudit,
  SKILL_READ_OUTCOME,
  SKILL_READ_SURFACE,
} from "@/api/lib/agent-skills/skill-read-audit";
import type { SkillReadOutcome } from "@/api/lib/agent-skills/skill-read-audit";
import {
  ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS,
  type ActiveSkillContext,
  activeSkillRead,
  chatSkillId,
  type ChatSkillLoadError,
  chatSkillOrigin,
  type ChatSkillRef,
  loadAvailableChatSkill,
  readAvailableChatSkillResource,
  SKILL_RESOURCE_READ_STATUS,
} from "@/api/lib/agent-skills/skills";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { CHAT_TOOL_SET_PURPOSE } from "@/api/lib/chat/chat-tool-types";
import type { ChatToolSetPurpose } from "@/api/lib/chat/chat-tool-types";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import {
  ChatToolError,
  type HandlerError,
} from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { toTanStackValibotSchema as toTanStackToolSchema } from "@/api/lib/tanstack-ai-schema";
import type { LibraryUseOperationKey } from "@/api/lib/templates/library-usage/record";
import { BOUND_TEXT_CURSOR_MAX_CHARS } from "@/api/mcp/bound-text-window";

import { auditedSkillBody } from "./audited-body";

type CreateSkillToolsProps = {
  editSnapshot?: ActiveEditableSkillContext | null;
  activeSkillContext?: ActiveSkillContext | null | undefined;
  /** Where the conversation may use a bound skill; reads resolve within it. */
  bindingScope: SkillBindingScope;
  organizationId: SafeId<"organization">;
  /**
   * A `validation` set registers the catalog tools whatever `skills` holds:
   * the catalog that produced a persisted call may have changed since (a
   * skill uninstalled, disabled, or renamed), and availability is decided
   * when the tool runs, never by the schema.
   */
  purpose?: ChatToolSetPurpose | undefined;
  recordAuditEvent?: AuditRecorder | undefined;
  /**
   * Records skill reads. Separate from `recordAuditEvent`, which is bound to
   * approved mutations; `load-skill` and `read-skill-resource` run without an
   * approval.
   */
  recordReadAuditEvent?: AuditRecorder | undefined;
  safeDb: SafeDb;
  /**
   * The turn's skill catalog, invocation rule applied; absent when the
   * caller loaded none. `load-skill` and `read-skill-resource` serve only
   * these names, so a `manual` skill the user did not invoke stays out of
   * reach even when the model guesses its slug.
   */
  skills?: ModelOfferedSkills<SkillMetadata> | undefined;
  /**
   * The operation a successful `load-skill` counts as a use of the skill
   * for, recorded with its read audit. Absent where loads are not uses of
   * the library item: validation sets and one-shot field generators.
   */
  skillUseOperationKey?: LibraryUseOperationKey | undefined;
  /** Only a successful load of installed instructions counts as a use. */
  onSkillLoaded?: ((skillId: SafeId<"agentSkill">) => void) | undefined;
  userId: SafeId<"user">;
};

export const createSkillTools = ({
  activeSkillContext,
  editSnapshot = toActiveEditableSkillContext(activeSkillContext),
  bindingScope,
  organizationId,
  purpose = CHAT_TOOL_SET_PURPOSE.run,
  recordAuditEvent,
  recordReadAuditEvent,
  safeDb,
  skills,
  skillUseOperationKey,
  onSkillLoaded,
  userId,
}: CreateSkillToolsProps) => {
  const auditRead = async (read: {
    outcome: SkillReadOutcome;
    path: string | null;
    skill: ChatSkillRef;
    slug: string;
  }) => {
    if (recordReadAuditEvent === undefined) {
      return;
    }
    await recordSkillReadAudit({
      reads: [{ ...read, surface: SKILL_READ_SURFACE.chat }],
      recordAuditEvent: recordReadAuditEvent,
      safeDb,
      use:
        skillUseOperationKey === undefined
          ? { type: "not-counted" }
          : {
              type: "counted",
              organizationId,
              userId,
              operationKey: skillUseOperationKey,
            },
    });
  };
  const availableSkillIds = new Set(
    skills === undefined ? undefined : skills.map((skill) => skill.name),
  );
  const activeSkill = activeSkillRead(activeSkillContext);
  const currentSkillEditTools =
    editSnapshot && recordAuditEvent !== undefined
      ? createCurrentSkillEditTools({
          activeSkillContext: editSnapshot,
          editorId: userId,
          organizationId,
          recordAuditEvent,
          safeDb,
        })
      : {};

  const forValidation = purpose === CHAT_TOOL_SET_PURPOSE.validation;
  if (availableSkillIds.size === 0 && !forValidation) {
    return {
      [SKILL_CONTENT_TOOL_NAME.load]: undefined,
      [SKILL_CONTENT_TOOL_NAME.readResource]: undefined,
      ...currentSkillEditTools,
    };
  }

  return {
    [SKILL_CONTENT_TOOL_NAME.load]: toolDefinition({
      name: "load-skill",
      description:
        "Load the full instructions for one stella skill. The system " +
        "prompt lists skill names and descriptions only; use this when " +
        "a skill is relevant to the user's task and you need its full " +
        "methodology or resource list.",
      inputSchema: toTanStackToolSchema(
        v.strictObject({
          skillName: skillNameSchema,
        }),
      ),
    }).server(async ({ skillName }) => {
      assertAvailableSkill({
        availableSkillIds,
        skillName,
      });

      const skill = unwrapSkillRead(
        await loadAvailableChatSkill({
          activeSkill,
          bindingScope,
          organizationId,
          safeDb,
          skillName,
          userId,
        }),
        "Skill could not be loaded.",
      );
      if (skill === null) {
        throw unavailableSkillError(skillName);
      }
      await auditRead({
        outcome: SKILL_READ_OUTCOME.success,
        path: null,
        skill,
        slug: skill.name,
      });
      const skillId = chatSkillId(skill);
      if (skillId !== null) {
        onSkillLoaded?.(skillId);
      }
      return {
        contentHash: skill.contentHash,
        name: skill.name,
        skillId,
        copyVersion: skill.copyVersion,
        version: skill.version,
        description: skill.description,
        instructions: skill.body,
        resources: skill.resources,
      };
    }),

    [SKILL_CONTENT_TOOL_NAME.readResource]: toolDefinition({
      name: "read-skill-resource",
      description: READ_SKILL_RESOURCE_DESCRIPTION,
      inputSchema: toTanStackToolSchema(readSkillResourceInputSchema),
    }).server(async ({ cursor, path, skillName }) => {
      assertAvailableSkill({
        availableSkillIds,
        skillName,
      });

      const read = unwrapSkillRead(
        await readAvailableChatSkillResource({
          activeSkill,
          bindingScope,
          organizationId,
          path,
          safeDb,
          skillName,
          userId,
        }),
        "Skill resource could not be read.",
      );
      switch (read.status) {
        case SKILL_RESOURCE_READ_STATUS.skillNotFound:
          throw unavailableSkillError(skillName);
        case SKILL_RESOURCE_READ_STATUS.resourceNotFound:
          await auditRead({
            outcome: SKILL_READ_OUTCOME.error,
            path,
            skill: read.skill,
            slug: skillName,
          });
          throw new ChatToolError({
            kind: "not-found",
            message: "Unknown or unavailable skill resource path.",
          });
        case SKILL_RESOURCE_READ_STATUS.found: {
          const skillId = chatSkillId(read.skill);
          const window = windowSkillResource({
            content: read.content,
            cursor,
            path,
            skillId,
            skillName,
          });
          const served = window.type === "window";
          await auditRead({
            outcome: served
              ? SKILL_READ_OUTCOME.success
              : SKILL_READ_OUTCOME.error,
            path,
            skill: read.skill,
            slug: skillName,
          });
          if (window.type === "invalid-cursor") {
            throw staleResourceCursorError();
          }
          return {
            contentHash: read.contentHash,
            skillName,
            path,
            mimeType: inferSkillResourceMimeType(path),
            content: window.content,
            charCount: window.charCount,
            nextCursor: window.nextCursor,
            skillId,
            origin: chatSkillOrigin(read.skill),
          };
        }
        default: {
          read satisfies never;
          return panic("skill resource read returned an unknown status");
        }
      }
    }),

    ...currentSkillEditTools,
  };
};

// Installed skill names are user-controlled and can carry privileged matter
// context, so they stay out of the provider-visible JSON Schema; the runtime
// availability check is authoritative.
const skillNameSchema = v.pipe(
  v.string(),
  v.description("Skill name exactly as listed in the chat skill catalog."),
);

const READ_SKILL_RESOURCE_DESCRIPTION =
  "Read one resource from a loaded stella skill. Use only paths " +
  "returned by load-skill. Resources are read-only methodology, " +
  "knowledge, or prompt templates; they do not grant access to " +
  "matter data. A long resource comes back one window at a time: " +
  "when nextCursor is not null, call again with the same skillName " +
  "and path and pass nextCursor as cursor to read the next window.";

const readSkillResourceInputSchema = v.strictObject({
  skillName: skillNameSchema,
  path: v.pipe(
    v.string(),
    v.description(
      "Resource path from load-skill, such as references/01-example.md.",
    ),
  ),
  cursor: v.optional(
    paginationCursorSchema({
      maxChars: BOUND_TEXT_CURSOR_MAX_CHARS,
      description:
        "nextCursor from the previous read of this same resource. Omit to " +
        "read from the start.",
    }),
  ),
});

const staleResourceCursorError = () =>
  new ChatToolError({
    kind: "invalid-input",
    message:
      "This cursor does not continue this resource as it is now: it came " +
      "from another resource or the resource has changed since. Read the " +
      "resource again without cursor.",
  });

export type ActiveEditableSkillContext = ActiveSkillContext & {
  editable: true;
};

type EditCurrentSkillOptions = {
  edit: (
    tx: Transaction,
    folder: WorkingSkillFolder,
  ) => Promise<Result<string, HandlerError>>;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  skill: ActiveEditableSkillContext;
};

/** Edit the skill this chat was opened from, at the version the turn read. */
const editCurrentSkill = async ({
  edit,
  organizationId,
  safeDb,
  skill,
}: EditCurrentSkillOptions) =>
  await safeDb(async (tx) => {
    const folder = await lockSkillFolder(tx, {
      expectedCopyVersion: skill.copyVersion,
      organizationId,
      skillId: skill.id,
    });
    return Result.isError(folder) ? folder : await edit(tx, folder.value);
  });

// Only advance the turn-local copy after the transaction commits.
const acknowledgeSkillWrite = (
  skill: ActiveEditableSkillContext,
  result: Result<string, HandlerError>,
) => {
  if (Result.isError(result)) {
    const { error } = result;
    throw new ChatToolError({
      kind: "invalid-input",
      message:
        error.code === API_VERSION_CONFLICT_ERROR_CODE
          ? "The skill changed. Reload the latest version and reconcile the edits before retrying."
          : error.message,
      cause: error,
    });
  }
  skill.copyVersion = result.value;
};

export const toActiveEditableSkillContext = (
  activeSkillContext: ActiveSkillContext | null | undefined,
): ActiveEditableSkillContext | null => {
  if (
    activeSkillContext?.editable === true &&
    activeSkillContext.origin !== "bundled"
  ) {
    return { ...activeSkillContext, editable: true };
  }

  return null;
};

type CurrentSkillEditToolsContext = {
  activeSkillContext: ActiveEditableSkillContext;
  /** The member chatting, recorded as the skill's last editor. */
  editorId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
};

const createCurrentSkillEditTools = ({
  activeSkillContext,
  editorId,
  organizationId,
  recordAuditEvent,
  safeDb,
}: CurrentSkillEditToolsContext) => {
  const bodyReplacementTools = canReplaceCurrentSkillBody(activeSkillContext)
    ? {
        "update-current-skill-body": toolDefinition({
          name: "update-current-skill-body",
          description:
            "Replace the current active skill's SKILL.md body. This tool is " +
            "only available in a chat opened from an editable skill. Use it " +
            "only when the user asks to edit the current skill instructions.",
          inputSchema: toTanStackToolSchema(
            v.strictObject({
              content: v.pipe(
                v.string(),
                v.minLength(1),
                v.maxLength(LIMITS.agentSkillBodyMaxChars),
                v.description("Full replacement markdown body for SKILL.md."),
              ),
            }),
          ),
        }).server(
          async ({ content }) =>
            await updateCurrentSkillBody({
              activeSkillContext,
              content,
              organizationId,
              editorId,
              recordAuditEvent,
              safeDb,
            }),
        ),
      }
    : {};

  return {
    ...bodyReplacementTools,

    "update-current-skill-resource": toolDefinition({
      name: "update-current-skill-resource",
      description:
        "Replace one existing file in the current active skill. This tool " +
        "is only available in a chat opened from an editable skill. Use " +
        "paths from the active skill file list or read-skill-resource.",
      inputSchema: toTanStackToolSchema(
        v.strictObject({
          path: v.pipe(
            v.string(),
            v.minLength(1),
            v.maxLength(512),
            v.description("Existing resource path inside the current skill."),
          ),
          content: v.pipe(
            v.string(),
            v.maxLength(LIMITS.agentSkillResourceModelContextMaxChars),
            v.description("Full replacement text content for the resource."),
          ),
        }),
      ),
    }).server(
      async ({ content, path }) =>
        await updateCurrentSkillResource({
          activeSkillContext,
          content,
          editorId,
          organizationId,
          path,
          recordAuditEvent,
          safeDb,
        }),
    ),

    "create-current-skill-resource": toolDefinition({
      name: "create-current-skill-resource",
      description:
        "Create a new text/markdown file in the current active skill. " +
        "This tool is only available in a chat opened from an editable skill.",
      inputSchema: toTanStackToolSchema(
        v.strictObject({
          path: v.pipe(
            v.string(),
            v.minLength(1),
            v.maxLength(512),
            v.description(
              "New resource path inside the current skill, such as references/checklist.md.",
            ),
          ),
          content: v.pipe(
            v.string(),
            v.maxLength(LIMITS.agentSkillResourceModelContextMaxChars),
            v.description("Text content for the new resource."),
          ),
        }),
      ),
    }).server(
      async ({ content, path }) =>
        await createCurrentSkillResource({
          activeSkillContext,
          content,
          editorId,
          organizationId,
          path,
          recordAuditEvent,
          safeDb,
        }),
    ),
  };
};

const canReplaceCurrentSkillBody = (
  activeSkillContext: ActiveEditableSkillContext,
) => activeSkillContext.body.length <= ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS;

type UpdateCurrentSkillBodyProps = {
  organizationId: SafeId<"organization">;
  activeSkillContext: ActiveEditableSkillContext;
  content: string;
  editorId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
};

const updateCurrentSkillBody = async ({
  activeSkillContext,
  content,
  editorId,
  recordAuditEvent,
  safeDb,
  organizationId,
}: UpdateCurrentSkillBodyProps) => {
  const prepared = await prepareSkillCitations(content);
  const result = await editCurrentSkill({
    edit: async (tx, folder) => {
      if (content === folder.skill.body) {
        return Result.ok(folder.copyVersion);
      }
      const written = await writeSkillFolder(tx, folder, {
        audit: {
          action: AUDIT_ACTION.UPDATE,
          changes: {
            body: {
              old: auditedSkillBody(folder.skill.body),
              new: auditedSkillBody(content),
            },
          },
          metadata: {
            slug: activeSkillContext.toolName,
          },
        },
        recordAuditEvent,
        changes: { text: { body: content } },
        editorId,
        prepared,
      });
      if (Result.isError(written)) {
        return written;
      }
      return Result.ok(written.value.copyVersion);
    },
    organizationId,
    safeDb,
    skill: activeSkillContext,
  });
  if (Result.isError(result)) {
    throw new ChatToolError({
      kind: "server-defect",
      message: "Current skill body could not be updated.",
      cause: result.error,
    });
  }

  acknowledgeSkillWrite(activeSkillContext, result.value);
  activeSkillContext.body = content;
  return formatCurrentSkillFileOutput({
    activeSkillContext,
    content,
    path: "SKILL.md",
    target: "body",
  });
};

type UpdateCurrentSkillResourceProps = {
  activeSkillContext: ActiveEditableSkillContext;
  content: string;
  editorId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  path: string;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
};

const updateCurrentSkillResource = async ({
  activeSkillContext,
  content,
  editorId,
  organizationId,
  path,
  recordAuditEvent,
  safeDb,
}: UpdateCurrentSkillResourceProps) => {
  const activeResource = activeSkillContext.resources.find(
    (resource) => resource.path === path,
  );
  if (!activeResource) {
    throw new ChatToolError({
      kind: "not-found",
      message: "Resource is not part of the current active skill.",
    });
  }

  const result = await editCurrentSkill({
    edit: async (tx, folder) => {
      const file = requireSkillFile(folder, path);
      if (Result.isError(file)) {
        return file;
      }
      const next = skillFileWrite({ content, path });
      const written = await writeSkillFolder(tx, folder, {
        audit: {
          action: AUDIT_ACTION.UPDATE,
          changes: {
            resource: {
              old: { path, sizeBytes: file.value.sizeBytes },
              new: { path, sizeBytes: next.sizeBytes },
            },
          },
          metadata: {
            slug: activeSkillContext.toolName,
            path,
          },
        },
        recordAuditEvent,
        changes: { files: [next] },
        editorId,
      });
      if (Result.isError(written)) {
        return written;
      }
      return Result.ok(written.value.copyVersion);
    },
    organizationId,
    safeDb,
    skill: activeSkillContext,
  });
  if (Result.isError(result)) {
    throw new ChatToolError({
      kind: "server-defect",
      message: "Current skill resource could not be updated.",
      cause: result.error,
    });
  }

  acknowledgeSkillWrite(activeSkillContext, result.value);
  return formatCurrentSkillFileOutput({
    activeSkillContext,
    content,
    path: activeResource.path,
    target: "resource",
  });
};

type CreateCurrentSkillResourceProps = {
  activeSkillContext: ActiveEditableSkillContext;
  content: string;
  editorId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  path: string;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
};

const createCurrentSkillResource = async ({
  activeSkillContext,
  content,
  editorId,
  organizationId,
  path,
  recordAuditEvent,
  safeDb,
}: CreateCurrentSkillResourceProps) => {
  const trimmedPath = path.trim();
  if (!RESOURCE_PATH_PATTERN.test(trimmedPath)) {
    throw new ChatToolError({
      kind: "invalid-input",
      message: "Invalid resource path.",
    });
  }

  const result = await editCurrentSkill({
    edit: async (tx, folder) => {
      const room = requireRoomForSkillFile(folder);
      if (Result.isError(room)) {
        return room;
      }
      const free = requireFreeSkillPath(folder, trimmedPath);
      if (Result.isError(free)) {
        return free;
      }
      const file = skillFileWrite({ content, path: trimmedPath });
      const written = await writeSkillFolder(tx, folder, {
        audit: {
          action: AUDIT_ACTION.CREATE,
          changes: {
            resource: {
              old: null,
              new: { path: trimmedPath, sizeBytes: file.sizeBytes },
            },
          },
          metadata: {
            slug: activeSkillContext.toolName,
            path: trimmedPath,
          },
        },
        recordAuditEvent,
        changes: { files: [file] },
        editorId,
      });
      if (Result.isError(written)) {
        return written;
      }
      return Result.ok(written.value.copyVersion);
    },
    organizationId,
    safeDb,
    skill: activeSkillContext,
  });
  if (Result.isError(result)) {
    throw new ChatToolError({
      kind: "server-defect",
      message: "Current skill resource could not be created.",
      cause: result.error,
    });
  }
  acknowledgeSkillWrite(activeSkillContext, result.value);
  return formatCurrentSkillFileOutput({
    activeSkillContext,
    content,
    path: trimmedPath,
    target: "resource",
  });
};

type CurrentSkillFileOutputProps = {
  activeSkillContext: ActiveEditableSkillContext;
  content: string;
  path: string;
  target: "body" | "resource";
};

const formatCurrentSkillFileOutput = ({
  activeSkillContext,
  content,
  path,
  target,
}: CurrentSkillFileOutputProps) => ({
  skillName: activeSkillContext.toolName,
  path,
  content,
  mimeType: inferSkillResourceMimeType(path),
  skillId: activeSkillContext.id,
  origin: activeSkillContext.origin,
  target,
});

const SKILL_RESOURCE_MIME_BY_EXT = new Map<string, string>(
  Object.entries({
    md: "text/markdown",
    markdown: "text/markdown",
    txt: "text/plain",
    json: "application/json",
    yaml: "application/yaml",
    yml: "application/yaml",
    pdf: "application/pdf",
  }),
);

const inferSkillResourceMimeType = (path: string): string => {
  const filename = path.split("/").pop() ?? "";
  const lastDot = filename.lastIndexOf(".");
  if (lastDot === -1) {
    return "text/plain";
  }
  const ext = filename.slice(lastDot + 1).toLowerCase();
  return SKILL_RESOURCE_MIME_BY_EXT.get(ext) ?? "text/plain";
};

/** A skill read that failed in the database is a server defect for the tool. */
const unwrapSkillRead = <T>(
  result: Result<T, ChatSkillLoadError>,
  message: string,
): T => {
  if (Result.isError(result)) {
    throw new ChatToolError({
      kind: "server-defect",
      message,
      cause: result.error,
    });
  }
  return result.value;
};

const unavailableSkillError = (skillName: string) =>
  new ChatToolError({
    kind: "not-found",
    message:
      `No skill named "${skillName}" is available in this chat context. ` +
      "Continue without it or choose an exact name from the skill catalog.",
  });

const assertAvailableSkill = ({
  availableSkillIds,
  skillName,
}: {
  availableSkillIds: ReadonlySet<string>;
  skillName: string;
}) => {
  if (!availableSkillIds.has(skillName)) {
    throw unavailableSkillError(skillName);
  }
};
