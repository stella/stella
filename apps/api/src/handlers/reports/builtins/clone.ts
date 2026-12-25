/**
 * Clone a built-in report template into the caller's organization so it can be
 * customized in Template Studio.
 *
 * The built-in report layouts ship with the deployment and are only visible in
 * the export picker; there is no org row to open or edit. "Customize" copies the
 * built-in's DOCX into a stored `report`-kind template via the shared
 * `createStoredTemplate` recipe; the built-in's own markers carry its field
 * clone's manifest is byte-faithful to the built-in's — including per-item AI
 * fields under array paths (`contracts.summary`) that a discovery merge would
 * fold into the array root and drop. The clone therefore fills identically to
 * the built-in, appears in the picker alongside it, and opens in the Templates
 * knowledge section.
 *
 * Ownership is server-validated: `organizationId` from the session, never the
 * body; the body only names which built-in to clone.
 */

import { Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  getBuiltinReportTemplate,
  isCloneableBuiltin,
} from "@/api/handlers/reports/builtin-templates";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import { createStoredTemplate } from "@/api/lib/templates/create-template";
import type { CreatedTemplate } from "@/api/lib/templates/create-template";

const config = {
  effect: "write",
  contract: "patch",
  // Storing the file is too long for one transaction.
  idempotency: { type: "replay", commit: "handler" },
  contentDelivery: {
    type: "none",
    reason: "Clones a report template without delivering stored-file bytes.",
  },
  description:
    "Copy one built-in report template into the organization so it can be " +
    "edited in Template Studio and picked like any other template. Pass the " +
    "built-in's key. The clone keeps the built-in's fill manifest verbatim, " +
    "so it fills identically, and its name is the built-in's with a (copy) " +
    "suffix.",
  permissions: { workspace: ["read"], template: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "reporting_export",
    consumesServices: false,
  },
  params: workspaceParams({}),
  body: v.object({ key: v.pipe(v.string(), v.minLength(1), v.maxLength(128)) }),
} satisfies WorkspaceHandlerConfig;

export type CloneBuiltinReportTemplateDependencies = {
  createStoredTemplate: typeof createStoredTemplate;
};

const defaultCloneBuiltinReportTemplateDependencies = {
  createStoredTemplate,
} satisfies CloneBuiltinReportTemplateDependencies;

const clonedTemplate = ({ id }: Pick<CreatedTemplate, "id">) => ({
  templateId: id,
});

export const createCloneBuiltinReportTemplate = (
  dependencies: CloneBuiltinReportTemplateDependencies = defaultCloneBuiltinReportTemplateDependencies,
) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      session,
      user,
      body,
      recordAuditEvent,
      requestReceipt,
    }) {
      const builtin = getBuiltinReportTemplate(body.key);
      if (!builtin) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: `Unknown built-in report template: ${body.key}`,
          }),
        );
      }
      // A spec built-in has no DOCX to copy into Template Studio.
      if (!isCloneableBuiltin(builtin)) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: `Built-in report template "${body.key}" cannot be customized.`,
          }),
        );
      }

      const organizationId = session.activeOrganizationId;

      // The built-in keeps its name in the same picker, so a copy never shares it.
      const name = `${builtin.name} (copy)`;

      const fileName = `${name}.docx`;
      // The built-in's bytes are stored like any upload: scanned first.
      const file = yield* Result.await(
        scanUploadForHandler({
          bytes: await builtin.loadBuffer(),
          declaredMimeType: DOCX_MIME_TYPE,
          fileName,
        }),
      );

      const created = yield* dependencies.createStoredTemplate({
        safeDb,
        organizationId,
        userId: user.id,
        file,
        name,
        fileName,
        kind: "report",
        recordAuditEvent,
        requestReceipt,
        responseOf: clonedTemplate,
      });
      return created.map(clonedTemplate);
    },
  );

const cloneBuiltinReportTemplate = createCloneBuiltinReportTemplate();

export default cloneBuiltinReportTemplate;
