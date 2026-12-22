import { Result } from "better-result";
import * as v from "valibot";

import { styleSetRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { replaceStoredStyleSet } from "@/api/handlers/style-sets/storage";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createStyleSetEditorBuffer,
  readStyleSetEditorPreset,
} from "@/api/lib/style-set-editor";
import { updateStyleSetFromEditorSchema } from "@/api/lib/style-set-editor-contract";
import {
  normalizeStyleSetName,
  readStyleSetPackage,
  scanStyleSetPackage,
} from "@/api/lib/style-sets";

const paramsSchema = v.object({ styleSetId: resourceIdSchema("styleSet") });
const config = {
  effect: "write",
  contract: "replace",
  precondition: {
    type: "deferred",
    baselineId: "apps/api/src/handlers/style-sets/from-editor/update.ts",
  },
  contentDelivery: {
    type: "none",
    reason: "Updates a style package without delivering stored-file bytes.",
  },
  description:
    "Rewrite one style set's package from explicit editor settings, using " +
    "its current package as the base, and set its name at the same time. " +
    "Pass expectedUpdatedAt from style-sets.editor.get so an edit made in " +
    "the meantime is rejected instead of overwritten.",
  permissions: { styleSet: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: styleSetRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  params: paramsSchema,
  body: updateStyleSetFromEditorSchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    const name = yield* normalizeStyleSetName(body.name);
    const stored = yield* Result.await(
      readStyleSetPackage({
        safeDb,
        organizationId: session.activeOrganizationId,
        styleSetId: params.styleSetId,
      }),
    );
    const buffer = yield* Result.await(
      Result.tryPromise({
        try: async () => {
          const source = await readStyleSetEditorPreset(
            stored.file,
            stored.name,
          );
          return await createStyleSetEditorBuffer(
            source.preset,
            name,
            body.settings,
          );
        },
        catch: (cause) =>
          HandlerError.is(cause)
            ? cause
            : new HandlerError({
                status: 400,
                message: "Could not update the style set package.",
                cause,
              }),
      }),
    );
    const file = yield* Result.await(scanStyleSetPackage(buffer, name));
    const row = yield* Result.await(
      replaceStoredStyleSet({
        safeDb,
        organizationId: session.activeOrganizationId,
        styleSetId: params.styleSetId,
        replacementName: { type: "replace", value: name },
        file,
        expectedUpdatedAt: body.expectedUpdatedAt,
        editorId: user.id,
        recordAuditEvent,
      }),
    );

    return Result.ok({ id: row.id, name: row.name, updatedAt: row.updatedAt });
  },
);
