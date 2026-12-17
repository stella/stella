import { Result } from "better-result";
import { and, eq, or } from "drizzle-orm";
import * as v from "valibot";

import {
  CSV_MIME_TYPE,
  DOCX_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  OCTET_STREAM_MIME_TYPE,
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";

import { agentSkillResources, agentSkills } from "@/api/db/schema";
import { originalFromColumns } from "@/api/lib/agent-skills/resource-originals";
import {
  exportedResourcePath,
  readStoredSkillOriginal,
  readVerifiedSkillOriginal,
} from "@/api/lib/agent-skills/skill-export";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  type HandlerConfig,
} from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";

const textTypes = new Map([
  ["md", MARKDOWN_MIME_TYPE],
  ["markdown", MARKDOWN_MIME_TYPE],
  ["csv", CSV_MIME_TYPE],
  ["json", "application/json"],
  ["html", "text/html"],
  ["xml", "application/xml"],
  ["yaml", "application/yaml"],
  ["yml", "application/yaml"],
  ["svg", "image/svg+xml"],
  ["js", "text/javascript"],
  ["css", "text/css"],
]);

const originalFileName = (path: string, mediaType: string) => {
  if (mediaType === PDF_MIME_TYPE) {
    return path.replace(/\.md$/iu, ".pdf");
  }
  if (mediaType === DOCX_MIME_TYPE) {
    return path.replace(/\.md$/iu, ".docx");
  }
  return path;
};

const config = {
  effect: "write",
  contract: "patch",
  aggregateMutation: {
    type: "independent",
    reason:
      "Reads a single skill file and records only the download audit event.",
  },
  contentDelivery: { type: "audited" },
  description:
    "Download one file of a readable skill by path, including the original bytes when stored.",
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
    response: {
      mediaTypes: [
        PLAIN_TEXT_MIME_TYPE,
        ...new Set(textTypes.values()),
        OCTET_STREAM_MIME_TYPE,
        PDF_MIME_TYPE,
        DOCX_MIME_TYPE,
        "image/*",
      ],
    },
    alternative: {
      type: "partial",
      via: ["skills.get", "skills.export"],
      limitation:
        "Read the file as text or download the whole package to obtain its original bytes.",
    },
  },
  params: v.strictObject({ skillId: resourceIdSchema("agentSkill") }),
  query: v.strictObject({
    path: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(LIMITS.agentSkillResourcePathMaxChars),
    ),
  }),
} satisfies HandlerConfig;

export const createResourceDownload = (readObject = readStoredSkillOriginal) =>
  createSafeRootHandler(
    config,
    async function* ({
      params: { skillId },
      query: { path },
      session,
      user,
      safeDb,
      recordAuditEvent,
    }) {
      const organizationId = session.activeOrganizationId;
      // The skill row policy also enforces matter and client bindings.
      const rows = yield* Result.await(
        safeDb((tx) =>
          tx
            .select({
              content: agentSkillResources.content,
              mediaType: agentSkillResources.originalMediaType,
              s3Key: agentSkillResources.originalS3Key,
              sha256: agentSkillResources.originalSha256,
              sizeBytes: agentSkillResources.originalSizeBytes,
            })
            .from(agentSkillResources)
            .innerJoin(
              agentSkills,
              eq(agentSkills.id, agentSkillResources.skillId),
            )
            .where(
              and(
                eq(agentSkills.organizationId, organizationId),
                eq(agentSkills.id, skillId),
                eq(agentSkillResources.path, path),
                or(
                  eq(agentSkills.scope, "team"),
                  eq(agentSkills.userId, user.id),
                ),
              ),
            )
            .limit(1),
        ),
      );
      const row = rows.at(0);
      if (!row) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Resource not found",
          }),
        );
      }
      const original = originalFromColumns(row);
      // Earlier uploads used a Markdown path for text extracted from a
      // stored original. Give those bytes their actual document extension.
      const name = original
        ? originalFileName(path, original.mediaType)
        : exportedResourcePath(path, new Set());
      const body = original
        ? yield* Result.await(
            readVerifiedSkillOriginal(original, organizationId, readObject),
          )
        : row.content;
      yield* Result.await(
        safeDb(async (tx) => {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DOWNLOAD,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
            resourceId: skillId,
            metadata: { path },
          });
        }),
      );
      return Result.ok(
        secureDocumentResponse({
          body,
          disposition: "attachment",
          fileName: sanitizeFilename(name.split("/").at(-1) ?? name),
          contentType:
            original?.mediaType ??
            textTypes.get(name.split(".").at(-1)?.toLowerCase() ?? "") ??
            PLAIN_TEXT_MIME_TYPE,
        }),
      );
    },
  );

export default createResourceDownload();
