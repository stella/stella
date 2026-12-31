import type { PGlite } from "@electric-sql/pglite";

type PolicyClient = Pick<PGlite, "exec" | "query">;

/** One row of `pg_policies`, its expressions as Postgres prints them. */
export type CatalogPolicy = {
  schema: string;
  table: string;
  policy: string;
  command: string;
  roles: string[];
  permissive: string;
  using: string | null;
  withCheck: string | null;
};

export const readCatalogPolicies = async (
  client: Pick<PolicyClient, "query">,
): Promise<CatalogPolicy[]> =>
  (
    await client.query<CatalogPolicy>(`
      SELECT schemaname::text AS "schema", tablename::text AS "table",
             policyname::text AS "policy", cmd AS "command",
             ARRAY(SELECT unnest(roles)::text ORDER BY 1) AS "roles",
             permissive AS "permissive", qual AS "using",
             with_check AS "withCheck"
        FROM pg_catalog.pg_policies
       ORDER BY 1, 2, 3`)
  ).rows;

/** The policies of `left` that `right` does not hold in exactly that form. */
export const policiesMissingFrom = (
  left: readonly CatalogPolicy[],
  right: readonly CatalogPolicy[],
): CatalogPolicy[] => {
  const held = new Set(right.map((policy) => JSON.stringify(policy)));
  return left.filter((policy) => !held.has(JSON.stringify(policy)));
};

const quoted = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

const relation = ({ schema, table }: CatalogPolicy) =>
  `${quoted(schema)}.${quoted(table)}`;

/** Replace the policies `from` by the policies `to`. */
export const replacePolicies = async (
  client: Pick<PolicyClient, "exec">,
  {
    from,
    to,
  }: { from: readonly CatalogPolicy[]; to: readonly CatalogPolicy[] },
): Promise<void> => {
  await client.exec(
    [
      ...from.map(
        (row) => `DROP POLICY ${quoted(row.policy)} ON ${relation(row)};`,
      ),
      ...to.map((row) =>
        [
          `CREATE POLICY ${quoted(row.policy)} ON ${relation(row)}`,
          `AS ${row.permissive} FOR ${row.command}`,
          `TO ${row.roles.map((role) => (role === "public" ? "PUBLIC" : quoted(role))).join(", ")}`,
          row.using === null ? "" : `USING (${row.using})`,
          row.withCheck === null ? "" : `WITH CHECK (${row.withCheck})`,
          ";",
        ].join(" "),
      ),
    ].join("\n"),
  );
};

/**
 * Bring the database back to `policies`, read right after the schema push. A
 * migration replayed for its functions or triggers also states policies as
 * they were at its release, so what it changed is found by comparison.
 */
export const restoreCatalogPolicies = async (
  client: PolicyClient,
  policies: readonly CatalogPolicy[],
): Promise<void> => {
  const held = await readCatalogPolicies(client);
  await replacePolicies(client, {
    from: policiesMissingFrom(held, policies),
    to: policiesMissingFrom(policies, held),
  });
};
