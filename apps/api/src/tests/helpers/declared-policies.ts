import { is } from "drizzle-orm";
import { getTableConfig, PgPolicy, PgRole, PgTable } from "drizzle-orm/pg-core";
import type { PgPolicyToOption } from "drizzle-orm/pg-core";

import * as agentAuthSchema from "@/api/db/agent-auth-schema";
import * as authSchema from "@/api/db/auth-schema";
import * as rlsSchema from "@/api/db/rls";
import * as schema from "@/api/db/schema";

const SCHEMA_MODULES = [schema, authSchema, agentAuthSchema, rlsSchema];

const roleNames = (to: PgPolicyToOption | undefined): string[] => {
  if (to === undefined) {
    return ["public"];
  }
  if (Array.isArray(to)) {
    return to.flatMap(roleNames);
  }
  if (is(to, PgRole)) {
    return [to.name];
  }
  return [to];
};

const declaredTables = (): Map<string, PgTable> => {
  const tables = new Map<string, PgTable>();
  for (const module of SCHEMA_MODULES) {
    for (const value of Object.values(module)) {
      if (is(value, PgTable)) {
        const config = getTableConfig(value);
        tables.set(`${config.schema ?? "public"}.${config.name}`, value);
      }
    }
  }
  return tables;
};

/** Every policy a schema table declares, in the words of `pg_policies`. */
export const declaredPolicies = () =>
  [...declaredTables().values()].flatMap((table) => {
    const config = getTableConfig(table);
    return config.policies.map((policy) => ({
      schema: config.schema ?? "public",
      table: config.name,
      policy: policy.name,
      command: (policy.for ?? "all").toUpperCase(),
      roles: roleNames(policy.to).toSorted(),
      permissive: (policy.as ?? "permissive").toUpperCase(),
      using: policy.using,
      withCheck: policy.withCheck,
    }));
  });

/** Whether each schema table asks for row security; a policy turns it on. */
export const declaredRowSecurity = (): Map<string, boolean> =>
  new Map(
    [...declaredTables()].map(([name, table]) => {
      const { enableRLS, policies } = getTableConfig(table);
      return [name, enableRLS || policies.length > 0];
    }),
  );

/** Exported policies no table declares, such as one attached with `.link`. */
export const unreadPolicies = (): string[] => {
  const read = new Set<PgPolicy>(
    [...declaredTables().values()].flatMap(
      (table) => getTableConfig(table).policies,
    ),
  );
  return SCHEMA_MODULES.flatMap((module) =>
    Object.values(module).flatMap((value): string[] =>
      is(value, PgPolicy) && !read.has(value) ? [value.name] : [],
    ),
  );
};
