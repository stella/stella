import { createAuthMiddleware } from "@better-auth/core/api";
import {
  getCurrentAdapter,
  getCurrentAuthEndpointContext,
  runWithEndpointContext,
  runWithTransaction,
} from "@better-auth/core/context";
import type { AuthEndpointContext } from "@better-auth/core/context";
import type { BetterAuthPlugin } from "better-auth";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { scimUser } from "@/api/db/auth-schema";
import { requireAuthAdapterTransaction } from "@/api/lib/auth/auth-adapter-transaction";
import { lockAccountDirectoryRows } from "@/api/lib/db/aggregate-lock";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

const SCIM_USER_RESOURCE_PATH = "/scim/v2/Users/:userId";
const CORE_USER_PREFIX = "urn:ietf:params:scim:schemas:core:2.0:user:";
/** A directory names people by address, so `userName` carries one too. */
const ADDRESS_ATTRIBUTES: ReadonlySet<string> = new Set(["emails", "username"]);

/** Attribute names ignore case and may carry the core schema's prefix. */
const attributePath = (path: string): string => {
  const name = path.trim().toLowerCase();
  return name.startsWith(CORE_USER_PREFIX)
    ? name.slice(CORE_USER_PREFIX.length)
    : name;
};

/** `emails`, `emails.value` and `emails[type eq "work"].value` are one attribute. */
const isAddress = (path: string): boolean =>
  ADDRESS_ATTRIBUTES.has(attributePath(path).split(/[.[\s]/u, 1)[0] ?? "");

/** Some directories wrap a single value in an array. */
const isFalse = (value: unknown): boolean =>
  (Array.isArray(value) && value.length === 1 ? value[0] : value) === false;

const operationPath = (operation: Record<string, unknown>): string | null => {
  const path = operation["path"];
  return typeof path === "string" && path.trim() !== "" ? path : null;
};

/** What one operation assigns, as path and value; a pathless one names several. */
const assignmentsOf = (operation: unknown): [string, unknown][] => {
  if (!isRecord(operation)) {
    return [];
  }
  const path = operationPath(operation);
  const { op, value } = operation;
  if (path !== null) {
    const removes = typeof op === "string" && op.toLowerCase() === "remove";
    return [[path, removes ? undefined : value]];
  }
  return isRecord(value) ? Object.entries(value) : [];
};

/** Operations apply in order, so the last one to set `active` decides. */
const leavesInactive = (operations: readonly unknown[]): boolean => {
  const last = operations
    .flatMap(assignmentsOf)
    .findLast(([path]) => attributePath(path) === "active");
  return last !== undefined && isFalse(last[1]);
};

const withoutAddress = (operation: unknown): unknown[] => {
  if (!isRecord(operation)) {
    return [operation];
  }
  const path = operationPath(operation);
  if (path !== null) {
    return isAddress(path) ? [] : [operation];
  }
  const { value } = operation;
  if (!isRecord(value)) {
    return [operation];
  }
  const kept = Object.entries(value).filter(([name]) => !isAddress(name));
  return kept.length === 0
    ? []
    : [{ ...operation, value: Object.fromEntries(kept) }];
};

const storedEmailsSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.array(v.looseObject({ value: v.string() })),
);

const keepAddressOnRemoval = createAuthMiddleware(async (ctx) => {
  const body: unknown = await Promise.resolve(ctx.body);
  if (ctx.method !== "PATCH" || !isRecord(body)) {
    return undefined;
  }
  const operations = body["Operations"];
  return Array.isArray(operations) && leavesInactive(operations)
    ? {
        context: {
          body: { ...body, Operations: operations.flatMap(withoutAddress) },
        },
      }
    : undefined;
});

const directoryPersonSchema = v.object({ id: v.string(), userId: v.string() });

type DirectoryPerson = v.InferOutput<typeof directoryPersonSchema>;

/** The stored address of a SCIM User, held until the transaction ends. */
const lockStoredAddress = async ({
  id: scimUserId,
  userId,
}: DirectoryPerson) => {
  const tx = requireAuthAdapterTransaction();
  await lockAccountDirectoryRows(tx, brandPersistedUserId(userId));
  const [stored] = await tx
    .select({
      userName: scimUser.userName,
      serializedEmails: scimUser.serializedEmails,
    })
    .from(scimUser)
    .where(eq(scimUser.id, scimUserId));
  return stored === undefined
    ? null
    : {
        userName: stored.userName,
        emails: v.parse(storedEmailsSchema, stored.serializedEmails),
      };
};

const authenticatedRequestSchema = v.object({
  scimConnection: v.object({ id: v.string() }),
});

type ScimEndpoint = ((...args: never[]) => unknown) & {
  options: {
    use: readonly ((input: AuthEndpointContext) => Promise<unknown>)[];
  };
};

/**
 * The person a request may write, or null when its directory has no such
 * person. The endpoint's own check answers a request without a valid token by
 * throwing its refusal.
 */
const personOfAuthenticatedRequest = async (
  { options }: ScimEndpoint,
  ctx: AuthEndpointContext,
): Promise<DirectoryPerson | null> => {
  const checked: unknown[] = [];
  for (const check of options.use) {
    checked.push(await check({ ...ctx, returnHeaders: false }));
  }
  const { scimConnection } = v.parse(
    authenticatedRequestSchema,
    checked.find((result) => v.is(authenticatedRequestSchema, result)),
  );
  const person = await ctx.context.adapter.findOne({
    model: "scimUser",
    where: [
      { field: "id", value: String(ctx.params?.["userId"]) },
      { field: "connectionId", value: scimConnection.id },
    ],
  });
  return person === null ? null : v.parse(directoryPersonSchema, person);
};

/** `Reflect.apply` answers `any`; the proxy only passes the answer on. */
const answered = async (answer: unknown): Promise<unknown> => await answer;

/**
 * The plugin's PUT endpoint, repeating the stored address when it deactivates:
 * a replacement has to carry one. The address is read under the lock the write
 * needs and in its transaction, so no change can come between the two. Only a
 * directory's request for its own person opens either; any other goes to the
 * endpoint, which refuses it.
 */
export const keepAddressInReplacement = <Endpoint extends ScimEndpoint>(
  endpoint: Endpoint,
): Endpoint =>
  new Proxy(endpoint, {
    apply: async (target, thisArgument, args) => {
      const ctx = getCurrentAuthEndpointContext();
      const body: unknown = ctx.body;
      if (!isRecord(body) || !isFalse(body["active"])) {
        return await answered(Reflect.apply(target, thisArgument, args));
      }
      const person = await personOfAuthenticatedRequest(target, ctx);
      if (person === null) {
        return await answered(Reflect.apply(target, thisArgument, args));
      }
      const { adapter } = ctx.context;
      return await runWithTransaction(adapter, async () => {
        const stored = await lockStoredAddress(person);
        const current = await getCurrentAdapter(adapter);
        const joined = {
          ...ctx,
          body: { ...body, ...stored },
          // Every read of the endpoint shares the transaction's connection.
          context: {
            ...ctx.context,
            adapter: {
              ...current,
              transaction: async <Value>(
                run: (transaction: typeof current) => Promise<Value>,
              ) => await run(current),
            },
          },
        };
        return await runWithEndpointContext(
          joined,
          async () =>
            await answered(Reflect.apply(target, thisArgument, [joined])),
        );
      });
    },
  });

/**
 * A directory request that deactivates a person keeps the address stella holds
 * for them, whatever address it also sends: an address the directory may not
 * set refuses the whole request, and the person would stay a member. The SCIM
 * plugin has already normalized attribute names and string booleans when its
 * endpoints' hooks run. A request that leaves the person active passes
 * unchanged, so the address rules decide it. A PATCH drops the address here;
 * `keepAddressInReplacement` covers a PUT.
 */
export const scimRemovalAddressPlugin = {
  id: "scim-removal-address",
  hooks: {
    before: [
      {
        matcher: ({ path }) => path === SCIM_USER_RESOURCE_PATH,
        handler: keepAddressOnRemoval,
      },
    ],
  },
} satisfies BetterAuthPlugin;
