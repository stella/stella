import { Result } from "better-result";
import * as v from "valibot";

import { createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId, SafeIdType } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  authorizeOrganizationReplay,
  authorizeOrganizationReplayWith,
} from "@/api/lib/idempotency/organization-replay-authorization";
import type { OrganizationOnlyRequest } from "@/api/lib/idempotency/organization-replay-authorization";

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

  const carriesUnknown = {
    ...base,
    body: v.strictObject({ criteria: v.unknown() }),
  } satisfies HandlerConfig;
  createSafeRootHandler(carriesUnknown, answer, {
    // @ts-expect-error What an unknown value names cannot be told.
    authorize: authorizeOrganizationReplay,
  });

  const carriesUnknownEntries = {
    ...base,
    body: v.strictObject({
      metadata: v.optional(
        v.pipe(v.record(v.string(), v.unknown()), v.maxEntries(1)),
      ),
    }),
  } satisfies HandlerConfig;
  createSafeRootHandler(carriesUnknownEntries, answer, {
    // @ts-expect-error Nor what the entries of a record name.
    authorize: authorizeOrganizationReplay,
  });

  createSafeRootHandler({ ...base }, answer, {
    // @ts-expect-error A body without a schema is unknown.
    authorize: authorizeOrganizationReplay,
  });

  createSafeRootHandler(
    {
      ...base,
      body: v.strictObject({ typeId: resourceIdSchema("documentType") }),
    },
    answer,
    {
      authorize: async ({ scopedDb, session, user }) =>
        // @ts-expect-error A context without its request hides what it names.
        await authorizeOrganizationReplay({ scopedDb, session, user }),
    },
  );

  createSafeRootHandler(namesMatter, answer, {
    authorize: authorizeOrganizationReplayWith(
      async () => await Promise.resolve(Result.ok(undefined)),
    ),
  });
};

type Nested<
  Value,
  Levels extends readonly unknown[],
> = Levels extends readonly [unknown, ...infer Rest]
  ? { inner: Nested<Value, Rest> }
  : Value;

type Recursive = { text: string; children?: Recursive[] };

type Caller = Omit<
  Parameters<typeof authorizeOrganizationReplay>[0],
  "__namesRestrictedSource" | "body" | "params" | "query"
>;
type RequestWith<Body> = Caller & {
  body: Body;
  params: Record<string, string>;
  query: Record<string, string>;
};

type Accepts<Body> =
  RequestWith<Body> extends OrganizationOnlyRequest<RequestWith<Body>>
    ? "accepted"
    : "refused";

/** Every kind of ID the organization check alone accepts. */
type AcceptedId = {
  [Kind in SafeIdType]: Accepts<{ id: SafeId<Kind> }> extends "accepted"
    ? Kind
    : never;
}[SafeIdType];

export const acceptedIds = {
  clause: true,
  clauseCategory: true,
  clauseVariant: true,
  contact: true,
  documentType: true,
  libraryEdition: true,
  librarySection: true,
  sellerProfile: true,
  styleSet: true,
  template: true,
  templateCategory: true,
} as const satisfies Record<AcceptedId, true>;

// Written out, because a kind the check refuses is the one to notice here.
export const refusedRequests = {
  agentSkill: "refused",
  documentReviewRun: "refused",
  entityVersion: "refused",
  property: "refused",
  workspaceView: "refused",
  chatMessage: "refused",
  rateTable: "refused",
} as const satisfies {
  [Kind in Exclude<SafeIdType, AcceptedId>]?: Accepts<{ id: SafeId<Kind> }>;
};

export const requestShapes = {
  plainText: "accepted",
  taxNumber: "accepted",
  plainId: "refused",
  plainIds: "refused",
  shallow: "accepted",
  deep: "refused",
  recursive: "refused",
  function: "refused",
  object: "refused",
} as const satisfies {
  plainText: Accepts<{ name: string; note?: string | null }>;
  taxNumber: Accepts<{ taxId?: string }>;
  plainId: Accepts<{ matterId?: string | null }>;
  plainIds: Accepts<{ sourceEntityIds: string[] }>;
  shallow: Accepts<Nested<string, [1, 2, 3]>>;
  deep: Accepts<Nested<{ value: string }, [1, 2, 3, 4, 5, 6, 7, 8]>>;
  recursive: Accepts<Recursive>;
  function: Accepts<{ values: Map<string, string> }>;
  object: Accepts<{ value: object }>;
};
