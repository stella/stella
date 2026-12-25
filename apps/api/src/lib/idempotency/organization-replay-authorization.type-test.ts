import { Result } from "better-result";
import * as v from "valibot";

import { createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  authorizeOrganizationReplay,
  authorizeOrganizationReplayWith,
} from "@/api/lib/idempotency/organization-replay-authorization";

const base = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description: "Compile-only.",
  permissions: { template: ["create"] },
  mcp: { type: "excluded", reason: "compile_only" },
} as const;

const answer = async function* () {
  await Promise.resolve();
  yield* Result.ok(undefined);
  return Result.ok({ id: "created" });
};

// Compile-only: no function in this file is invoked.
export const organizationReplayMistakes = () => {
  createSafeRootHandler(
    {
      ...base,
      body: v.strictObject({ typeId: resourceIdSchema("documentType") }),
    },
    answer,
    { authorize: authorizeOrganizationReplay },
  );

  const namesMatter = {
    ...base,
    body: v.strictObject({ matterId: resourceIdSchema("workspace") }),
  } satisfies HandlerConfig;
  createSafeRootHandler(namesMatter, answer, {
    // @ts-expect-error A body that names a matter needs the handler's checks.
    authorize: authorizeOrganizationReplay,
  });

  const mayNameNestedDocument = {
    ...base,
    body: v.strictObject({
      sources: v.optional(
        v.pipe(
          v.array(
            v.strictObject({
              entityId: v.optional(resourceIdSchema("entity")),
            }),
          ),
          v.maxLength(1),
        ),
      ),
    }),
  } satisfies HandlerConfig;
  createSafeRootHandler(mayNameNestedDocument, answer, {
    // @ts-expect-error An optional, nested document ID counts as well.
    authorize: authorizeOrganizationReplay,
  });

  const queryNamesMatter = {
    ...base,
    query: v.strictObject({ workspaceId: resourceIdSchema("workspace") }),
  } satisfies HandlerConfig;
  createSafeRootHandler(queryNamesMatter, answer, {
    // @ts-expect-error So does one in the query.
    authorize: authorizeOrganizationReplay,
  });

  const paramsNameThread = {
    ...base,
    params: v.strictObject({ threadId: resourceIdSchema("chatThread") }),
  } satisfies HandlerConfig;
  createSafeRootHandler(paramsNameThread, answer, {
    // @ts-expect-error And one in the path.
    authorize: authorizeOrganizationReplay,
  });

  createSafeRootHandler(namesMatter, answer, {
    authorize: authorizeOrganizationReplayWith(
      async () => await Promise.resolve(Result.ok(undefined)),
    ),
  });
};
