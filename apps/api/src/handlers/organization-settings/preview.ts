import { Result } from "better-result";
import * as v from "valibot";

import { renderMatterReference } from "@stll/api-contract";

import type { SafeDb } from "@/api/db/safe-db-types";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { toScopeKey, validatePattern } from "@/api/lib/matter-reference";

const previewOrganizationSettingsBodySchema = v.object({
  matterNumberPattern: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  matterNumberPadding: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(6),
  ),
});

type PreviewOrganizationSettingsBodySchema = v.InferOutput<
  typeof previewOrganizationSettingsBodySchema
>;

type PreviewOrganizationSettingsHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  body: PreviewOrganizationSettingsBodySchema;
};

const previewOrganizationSettingsHandler = async function* ({
  safeDb,
  organizationId,
  body,
}: PreviewOrganizationSettingsHandlerProps) {
  const validation = validatePattern(
    body.matterNumberPattern,
    body.matterNumberPadding,
  );

  if (Result.isError(validation)) {
    return Result.err(
      new HandlerError({ status: 400, message: validation.error.message }),
    );
  }

  const now = new Date();
  const scopeKey = toScopeKey(body.matterNumberPattern, now);

  const counter = yield* Result.await(
    safeDb((tx) =>
      tx.query.matterCounters.findFirst({
        where: { organizationId: { eq: organizationId }, scopeKey },
        columns: { lastValue: true },
      }),
    ),
  );

  const nextValue = (counter?.lastValue ?? 0) + 1;
  const preview = renderMatterReference({
    pattern: body.matterNumberPattern,
    now,
    seq: nextValue,
    padding: body.matterNumberPadding,
  });

  return Result.ok({ preview, nextValue });
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Preview the matter number a pattern would produce next: the pattern and " +
    "padding are validated, the counter for the scope that pattern falls in " +
    "is read, and the rendered reference is returned with the sequence value " +
    "it would take. Nothing is stored and no counter is advanced.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "anonymization_admin",
    consumesServices: false,
  },
  body: previewOrganizationSettingsBodySchema,
} satisfies HandlerConfig;

const previewOrganizationSettings = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body }) {
    return yield* previewOrganizationSettingsHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      body,
    });
  },
);

export default previewOrganizationSettings;
