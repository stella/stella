import { Result } from "better-result";
import * as v from "valibot";

import { AGENT_SKILL_SCOPES } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { authorizeCreatedSkillReplay } from "@/api/lib/agent-skills/replay-authorization";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { fileSchema } from "@/api/lib/custom-schema";
import { validateDocxArchive } from "@/api/lib/docx-archive";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import { authorizeOrganizationReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";
import { completeHandlerReceipt } from "@/api/lib/idempotency/request-receipts";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { writeS3ObjectWithRetry } from "@/api/lib/s3";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import {
  authorizeSkillInstallScope,
  installSkill,
} from "@/api/lib/skills/install";
import {
  isZipSkillSource,
  parseUploadedSkillPackage,
  SKILL_ARCHIVE_OPTIONS,
} from "@/api/lib/skills/skill-package";

const uploadSkillBodySchema = v.object({
  scope: v.picklist(AGENT_SKILL_SCOPES),
  file: fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.skillPack }),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay", commit: "handler" },
  contentDelivery: {
    type: "none",
    reason: "Stores a skill upload without delivering stored-file bytes.",
  },
  description:
    "Install an agent skill by uploading a skill pack or a bare SKILL.md " +
    "file; the parser reads the bytes rather than trusting the declared " +
    "media type. It is stored with an upload origin and stays editable. Team " +
    "scope requires admin or owner.",
  permissions: { agentSkill: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  transport: {
    type: "file-input",
    // Any declared type: the package parser sniffs the bytes (zip pack or a
    // bare markdown skill) rather than trusting `file.type`.
    input: { field: "file", required: true, mediaTypes: [] },
    alternative: {
      type: "complete",
      via: ["uploads.create", "uploads.update"],
      note: "presign with purpose agent_skill, PUT the skill pack to the returned URL, then finalize",
    },
  },
  body: uploadSkillBodySchema,
} satisfies HandlerConfig;

/** `writeObject` is injected by tests; production writes to object storage. */
export const createUploadSkill = (writeObject = writeS3ObjectWithRetry) =>
  createSafeRootHandler(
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
      const authorization = authorizeSkillInstallScope({
        memberRole,
        scope: body.scope,
      });
      if (Result.isError(authorization)) {
        return Result.err(authorization.error);
      }

      const bytes = await body.file.arrayBuffer();
      if (isZipSkillSource(bytes)) {
        yield* Result.await(validateDocxArchive(bytes, SKILL_ARCHIVE_OPTIONS));
      }

      const scanned = yield* Result.await(
        scanUploadForHandler({
          bytes,
          declaredMimeType: body.file.type,
          fileName: sanitizeFilenamePreservingExtension(body.file.name),
        }),
      );
      const parsed = yield* Result.await(parseUploadedSkillPackage(scanned));

      const uploadedSkill = (id: SafeId<"agentSkill">) => ({
        id,
        name: parsed.name,
        skippedFiles: parsed.skippedFiles,
      });
      const installResult = await installSkill({
        use: INSTALLED_SKILL_USE,
        binaryFiles: parsed.binaryFiles,
        memberRole,
        onSlugTaken: "copy",
        onInstalled: async (tx, { id }) =>
          await completeHandlerReceipt(tx, {
            requestReceipt,
            body: uploadedSkill(id),
          }),
        origin: "upload",
        parsed,
        recordAuditEvent,
        safeDb,
        scope: body.scope,
        session,
        user,
        writeObject,
      });
      if (installResult.isErr()) {
        return Result.err(installResult.error);
      }

      return Result.ok(uploadedSkill(installResult.value.id));
    },
    {
      authorize: authorizeOrganizationReplayWith(
        async ({ body: { scope }, memberRole }) =>
          await Promise.resolve(
            authorizeSkillInstallScope({ memberRole, scope }),
          ),
      ),
      authorizeReplay: authorizeCreatedSkillReplay,
    },
  );

const uploadSkill = createUploadSkill();

export default uploadSkill;
