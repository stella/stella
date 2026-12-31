import { Result } from "better-result";
import * as v from "valibot";

import { SKILL_PACKAGE_FILE_TYPES } from "@stll/skills/package";

import {
  loadSkillPackageSource,
  readStoredSkillOriginal,
  withSkillOriginals,
  writeSkillArchive,
} from "@/api/lib/agent-skills/skill-export";
import {
  skillReadOptions,
  skillStateQuery,
} from "@/api/lib/agent-skills/skill-folder";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  type HandlerConfig,
} from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";
import { fileNameWithExtension } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";

const config = {
  effect: "write",
  contract: "patch",
  aggregateMutation: {
    type: "independent",
    reason: "Reads selected files and records the download audit event.",
  },
  contentDelivery: { type: "audited" },
  description:
    "Download selected skill resources by ID or a folder and its descendants as a ZIP with paths relative to the skill root.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  transport: {
    type: "file-response",
    response: { mediaTypes: [SKILL_PACKAGE_FILE_TYPES.zip.mediaType] as const },
    alternative: {
      type: "partial",
      via: ["skills.get", "skills.export"],
      limitation:
        "Read the files as text or download the whole package to obtain their original bytes.",
    },
  },
  params: v.strictObject({ skillId: resourceIdSchema("agentSkill") }),
  query: v.strictObject({ state: skillStateQuery() }),
  body: v.union([
    v.strictObject({
      folder: v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(LIMITS.agentSkillResourcePathMaxChars),
      ),
    }),
    v.strictObject({
      resourceIds: v.pipe(
        v.array(resourceIdSchema("agentSkillResource")),
        v.minLength(1),
        v.maxLength(LIMITS.agentSkillResourcesPerSkill),
      ),
    }),
  ]),
} satisfies HandlerConfig;

export const createResourceArchive = (readObject = readStoredSkillOriginal) =>
  createSafeRootHandler(
    config,
    async function* ({
      memberRole,
      params: { skillId },
      body,
      query,
      session,
      user,
      safeDb,
      recordAuditEvent,
    }) {
      const organizationId = session.activeOrganizationId;
      const read = yield* Result.await(
        safeDb(
          async (tx) =>
            await loadSkillPackageSource(tx, {
              organizationId,
              skillId,
              userId: user.id,
              selection: body,
              ...skillReadOptions(memberRole, query.state),
            }),
        ),
      );
      const loaded = yield* read;
      const source = yield* Result.await(
        withSkillOriginals({ loaded, organizationId, readObject }),
      );
      const bytes = await writeSkillArchive(source.resources);
      const name =
        "folder" in body ? body.folder.split("/").at(-1) : source.slug;
      yield* Result.await(
        safeDb(async (tx) => {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DOWNLOAD,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
            resourceId: skillId,
            metadata: {
              fileCount: loaded.resourceCount,
              format: "zip",
              sizeBytes: bytes.byteLength,
              ...("folder" in body
                ? { folder: body.folder }
                : { resourceIds: [...new Set(body.resourceIds)] }),
            },
          });
        }),
      );
      return Result.ok(
        secureDocumentResponse({
          body: bytes,
          disposition: "attachment",
          fileName: fileNameWithExtension({
            name: name ?? source.slug,
            extension: ".zip",
          }),
          contentType: SKILL_PACKAGE_FILE_TYPES.zip.mediaType,
        }),
      );
    },
  );
export default createResourceArchive();
