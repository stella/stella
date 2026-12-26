import { sql } from "drizzle-orm";
import { pgPolicy } from "drizzle-orm/pg-core";

export const ACCOUNT_ERASURE_USER_SETTING = "app.account_erasure_user_id";

const tableOwnerErasingUser = (tableName: string) =>
  sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = ${sql.raw(`'public.${tableName}'::regclass`)})
    AND user_id = nullif(current_setting('${sql.raw(ACCOUNT_ERASURE_USER_SETTING)}', true), '')`;

const erasurePolicies = (scope: ReturnType<typeof sql>) => [
  pgPolicy("account_erasure_owner_select", { for: "select", using: scope }),
  pgPolicy("account_erasure_owner_delete", { for: "delete", using: scope }),
];

/** Table-owner access is limited to private rows owned by the erasing account. */
export const accountErasureOwnerPolicies = (tableName: string) =>
  erasurePolicies(
    sql`${tableOwnerErasingUser(tableName)}
    AND visibility = 'private'`,
  );

/**
 * Rows a person owns, and rows of others that name them as the recipient:
 * the first go with the account, the second only lose the name.
 */
export const accountErasureRecipientPolicies = (
  tableName: string,
  recipientColumn: string,
) => {
  const erasing = sql`nullif(current_setting('${sql.raw(ACCOUNT_ERASURE_USER_SETTING)}', true), '')`;
  const tableOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = ${sql.raw(`'public.${tableName}'::regclass`)})`;
  const recipient = sql.raw(recipientColumn);
  return [
    pgPolicy("account_erasure_owner_select", {
      for: "select",
      using: sql`${tableOwner}
    AND ${erasing} IS NOT NULL`,
    }),
    pgPolicy("account_erasure_owner_delete", {
      for: "delete",
      using: tableOwnerErasingUser(tableName),
    }),
    pgPolicy("account_erasure_owner_update", {
      for: "update",
      using: sql`${tableOwner}
    AND ${recipient} = ${erasing}`,
      withCheck: sql`${tableOwner}
    AND ${recipient} IS NULL`,
    }),
  ];
};

/** Table-owner access is limited to rows owned by the erasing account. */
export const accountErasureUserOwnerPolicies = (tableName: string) =>
  erasurePolicies(tableOwnerErasingUser(tableName));
