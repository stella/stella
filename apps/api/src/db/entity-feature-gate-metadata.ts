import { panic } from "better-result";
import { getTableName, is, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getTableConfig, PgDialect, PgRole } from "drizzle-orm/pg-core";
import type {
  AnyPgColumn,
  PgPolicy,
  PgPolicyConfig,
  PgTable,
} from "drizzle-orm/pg-core";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";

import { entityReferenceClassification } from "./entity-feature-policies";

const ENTITY_FEATURE_POLICY_NAME = "workspace_entity_feature";
const DIALECT = new PgDialect();

type EntityFeatureGateReference = {
  column: string;
  parent: string;
  hasForeignKey: boolean;
  sameWorkspace: boolean;
  sameOrganization: boolean;
};

export type EntityFeatureGateDescriptor = {
  tableName: string;
  primaryKey: readonly string[];
  /** Minimal parent read, including references needed while backfill is pending. */
  projection: string;
  refs: readonly EntityFeatureGateReference[];
  /** True when the table's own app-role SELECT policy enforces workspace scope. */
  ownWorkspace: boolean;
  /** True when the table's own app-role SELECT policy enforces organization scope. */
  ownOrganization: boolean;
  /** Requires the workspace scope array for a derived parent feature gate. */
  needsWorkspace: boolean;
  /** Requires the organization scope array for a derived parent feature gate. */
  needsOrganization: boolean;
};

type Relation = {
  column: string;
  parent: string;
  hasForeignKey: boolean;
  sameWorkspace: boolean;
  sameOrganization: boolean;
};

const targetsApplicationRole = (to: PgPolicyConfig["to"]): boolean => {
  if (Array.isArray(to)) {
    return to.some(targetsApplicationRole);
  }
  return (
    to === undefined ||
    to === "public" ||
    to === "stella" ||
    (is(to, PgRole) && (to.name === "stella" || to.name === "public"))
  );
};

const policySql = (value: SQL | undefined) =>
  value === undefined ? "" : DIALECT.sqlToQuery(value).sql;

const compactSql = (expression: string) =>
  expression.toLowerCase().replace(/\s+/gu, "");

/**
 * Every wording of the workspace scope the migrations gave a policy. Written
 * out here, not taken from the builder in `rls.ts`: a mistake there must not
 * pass as a scope.
 */
const WORKSPACE_SCOPE_SQL: ReadonlySet<string> = new Set(
  [
    "CASE WHEN {named} THEN true ELSE workspace_id IN (SELECT aw.authorized_workspace_id FROM {authorized} aw) END",
    "CASE WHEN {named} THEN true ELSE workspace_id IN (SELECT authorized_workspace_id FROM {authorized}) END",
    "{named} OR workspace_id IN (SELECT aw.authorized_workspace_id FROM {authorized} aw)",
    // Admits only the workspaces the session names, so it is a scope too.
    "workspace_id = ANY((SELECT current_setting('app.workspace_ids', true))::uuid[])",
  ].map((wording) =>
    compactSql(
      wording
        .replace(
          "{named}",
          "workspace_id = ANY(COALESCE(NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[], ARRAY[]::uuid[]))",
        )
        .replace("{authorized}", "public.stella_authorized_workspaces"),
    ),
  ),
);

const SCOPE_SQL: Record<"workspace" | "organization", ReadonlySet<string>> = {
  workspace: WORKSPACE_SCOPE_SQL,
  organization: new Set([
    compactSql(
      "organization_id = (SELECT current_setting('app.organization_id', true))",
    ),
  ]),
};

const hasOuterParentheses = (expression: string) => {
  if (!expression.startsWith("(") || !expression.endsWith(")")) {
    return false;
  }
  let depth = 0;
  let quote = false;
  for (let index = 0; index < expression.length; index += 1) {
    const character = expression[index];
    if (character === "'" && expression[index + 1] === "'") {
      index += 1;
      continue;
    }
    if (character === "'") {
      quote = !quote;
      continue;
    }
    if (quote) {
      continue;
    }
    if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth === 0 && index < expression.length - 1) {
        return false;
      }
    }
  }
  return depth === 0;
};

const conjunctionTerms = (input: string): string[] => {
  const expression = input.trim();
  if (hasOuterParentheses(expression)) {
    return conjunctionTerms(expression.slice(1, -1));
  }
  const terms: string[] = [];
  let depth = 0;
  let quote = false;
  let start = 0;
  for (let index = 0; index < expression.length; index += 1) {
    const character = expression[index];
    if (character === "'" && expression[index + 1] === "'") {
      index += 1;
      continue;
    }
    if (character === "'") {
      quote = !quote;
      continue;
    }
    if (quote) {
      continue;
    }
    if (character === "(") {
      depth += 1;
      continue;
    }
    if (character === ")") {
      depth -= 1;
      continue;
    }
    if (
      depth === 0 &&
      expression.slice(index, index + 2).toLowerCase() === "or" &&
      !/[\w]/u.test(expression[index - 1] ?? "") &&
      !/[\w]/u.test(expression[index + 2] ?? "")
    ) {
      return [compactSql(expression)];
    }
    if (
      depth === 0 &&
      expression.slice(index, index + 3).toLowerCase() === "and" &&
      !/[\w]/u.test(expression[index - 1] ?? "") &&
      !/[\w]/u.test(expression[index + 3] ?? "")
    ) {
      pushEach(terms, conjunctionTerms(expression.slice(start, index)));
      index += 2;
      start = index + 1;
    }
  }
  const tail = expression.slice(start);
  if (start === 0) {
    return [compactSql(tail)];
  }
  pushEach(terms, conjunctionTerms(tail));
  return terms;
};

const ownerOnlyExpression = (table: PgTable, expression: SQL | undefined) => {
  const config = getTableConfig(table);
  const owner =
    compactSql(`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner)
    FROM pg_catalog.pg_class WHERE oid = '${config.schema ?? "public"}.${config.name}'::regclass)`);
  return conjunctionTerms(policySql(expression)).includes(owner);
};

const ownerOnlySelect = (table: PgTable, policy: PgPolicy) =>
  // stella is a non-owning application role; these maintenance policies grant
  // only the table owner and therefore add no application SELECT alternative.
  ownerOnlyExpression(table, policy.using);

/**
 * A policy that admits only rows of no matter: a comment in a chat thread, read
 * by whoever reads the thread. Such a row has no matter scope to store or to
 * lose, so the policy neither widens the rows of a matter nor says anything of
 * their scope.
 */
const NO_WORKSPACE_SQL = compactSql("workspace_id IS NULL");
const admitsOnlyRowsOfNoWorkspace = (policy: PgPolicy) =>
  [policy.using, policy.withCheck].every(
    (expression) =>
      expression === undefined ||
      conjunctionTerms(policySql(expression)).includes(NO_WORKSPACE_SQL),
  ) &&
  (policy.using !== undefined || policy.withCheck !== undefined);

const assertCacheableParent = (table: PgTable) => {
  const policies = getTableConfig(table).policies.filter(
    (policy) =>
      policy.name !== ENTITY_FEATURE_POLICY_NAME &&
      targetsApplicationRole(policy.to) &&
      (policy.for === undefined ||
        policy.for === "select" ||
        policy.for === "all") &&
      !ownerOnlySelect(table, policy) &&
      (policy.as === "restrictive" || !admitsOnlyRowsOfNoWorkspace(policy)),
  );
  const permissive = policies.filter((policy) => policy.as !== "restrictive");
  const signatures = permissive.map((policy) =>
    conjunctionTerms(policySql(policy.using)).toSorted().join("&"),
  );
  if (
    permissive.length === 0 ||
    new Set(signatures).size !== 1 ||
    policies.some((policy) =>
      conjunctionTerms(policySql(policy.using)).some(
        (term) =>
          !SCOPE_SQL.workspace.has(term) && !SCOPE_SQL.organization.has(term),
      ),
    )
  ) {
    panic(
      `Entity feature parent ${getTableName(table)} has SELECT requirements that cannot be stored as tenant scope`,
    );
  }
};

const policyScopesColumn = (
  table: PgTable,
  scope: "workspace" | "organization",
): boolean => {
  const config = getTableConfig(table);
  const column = scope === "workspace" ? "workspace_id" : "organization_id";
  if (!config.columns.some((candidate) => candidate.name === column)) {
    return false;
  }
  const selectPolicies = config.policies.filter(
    (policy) =>
      policy.name !== ENTITY_FEATURE_POLICY_NAME &&
      targetsApplicationRole(policy.to) &&
      (policy.for === undefined ||
        policy.for === "select" ||
        policy.for === "all") &&
      !ownerOnlySelect(table, policy),
  );
  const scopes = (policy: (typeof selectPolicies)[number]) =>
    conjunctionTerms(policySql(policy.using)).some((term) =>
      SCOPE_SQL[scope].has(term),
    );
  const scopePolicyName =
    scope === "workspace"
      ? (name: string) =>
          name === "workspace_select" || name.endsWith("_workspace_select")
      : (name: string) =>
          name === "organization_select" ||
          name.endsWith("_organization_select");
  for (const policy of selectPolicies) {
    if (scopePolicyName(policy.name) && !scopes(policy)) {
      return panic(
        `${config.name}.${policy.name} no longer has a canonical ${scope} scope`,
      );
    }
  }
  const restrictive = selectPolicies.some(
    (policy) => policy.as === "restrictive" && scopes(policy),
  );
  if (restrictive) {
    return true;
  }
  const permissive = selectPolicies.filter(
    (policy) =>
      policy.as !== "restrictive" &&
      !(scope === "workspace" && admitsOnlyRowsOfNoWorkspace(policy)),
  );
  return permissive.length > 0 && permissive.every(scopes);
};

const assertWriteScope = (
  table: PgTable,
  scope: "workspace" | "organization",
) => {
  const config = getTableConfig(table);
  for (const action of ["insert", "update"] as const) {
    const policies = config.policies.filter(
      (policy) =>
        policy.name !== ENTITY_FEATURE_POLICY_NAME &&
        targetsApplicationRole(policy.to) &&
        (policy.for === undefined ||
          policy.for === "all" ||
          policy.for === action) &&
        (action === "update" ||
          !ownerOnlyExpression(
            table,
            policy.withCheck ??
              (policy.for === "insert" ? undefined : policy.using),
          )),
    );
    const permissive = policies.filter(
      (policy) =>
        policy.as !== "restrictive" &&
        !(scope === "workspace" && admitsOnlyRowsOfNoWorkspace(policy)),
    );
    const restrictive = policies.filter(
      (policy) => policy.as === "restrictive",
    );
    const checkExpression = (policy: PgPolicy) =>
      policySql(
        policy.withCheck ??
          (policy.for === "insert" ? undefined : policy.using),
      );
    const terms = (expression: string) => conjunctionTerms(expression);
    const denies = (expression: string) => terms(expression).includes("false");
    const hasScope = (expression: string) =>
      terms(expression).some((term) => SCOPE_SQL[scope].has(term));
    const permissiveChecks = permissive.filter(
      (policy) =>
        !denies(checkExpression(policy)) &&
        !ownerOnlyExpression(
          table,
          action === "insert"
            ? (policy.withCheck ??
                (policy.for === "insert" ? undefined : policy.using))
            : (policy.withCheck ?? policy.using),
        ),
    );
    const permissiveUsing = permissive.filter(
      (policy) =>
        !denies(policySql(policy.using)) && !ownerOnlySelect(table, policy),
    );
    const restrictiveDenial = restrictive.some(
      (policy) =>
        denies(checkExpression(policy)) ||
        ownerOnlyExpression(
          table,
          action === "insert"
            ? (policy.withCheck ??
                (policy.for === "insert" ? undefined : policy.using))
            : (policy.withCheck ?? policy.using),
        ) ||
        (action === "update" &&
          (denies(policySql(policy.using)) || ownerOnlySelect(table, policy))),
    );
    if (
      permissiveChecks.length === 0 ||
      (action === "update" && permissiveUsing.length === 0) ||
      restrictiveDenial
    ) {
      continue;
    }
    if (
      restrictive.some((policy) => hasScope(checkExpression(policy))) ||
      permissiveChecks.every((policy) => hasScope(checkExpression(policy)))
    ) {
      continue;
    }
    panic(
      `${config.name} no longer enforces its canonical ${scope} scope for ${action.toUpperCase()} checks`,
    );
  }
};

const isEntityPolicyRoot = (table: PgTable) =>
  getTableConfig(table).columns.some(
    (column) => column.name === "list_item_type",
  );

const hasForeignKeyToId = (
  table: PgTable,
  column: AnyPgColumn,
  targetTable: string,
  visited = new Set<string>(),
): boolean => {
  const tableName = getTableName(table);
  if (tableName === targetTable && column.name === "id") {
    return true;
  }
  const state = `${tableName}.${column.name}`;
  if (visited.has(state)) {
    return false;
  }
  visited.add(state);
  return getTableConfig(table).foreignKeys.some((foreignKey) => {
    const reference = foreignKey.reference();
    const index = reference.columns.findIndex(
      (source) => source.name === column.name,
    );
    if (index === -1) {
      return false;
    }
    const parentColumn = reference.foreignColumns[index];
    return (
      parentColumn !== undefined &&
      hasForeignKeyToId(
        reference.foreignTable,
        parentColumn,
        targetTable,
        visited,
      )
    );
  });
};

type PairedForeignKeyChainOptions = {
  table: PgTable;
  relationColumn: AnyPgColumn;
  scopeColumn: AnyPgColumn;
  targetTable: string;
  targetScopeColumn: string;
  visited?: Set<string>;
};

const pairedForeignKeyChain = ({
  table,
  relationColumn,
  scopeColumn,
  targetTable,
  targetScopeColumn,
  visited = new Set<string>(),
}: PairedForeignKeyChainOptions): boolean => {
  const tableName = getTableName(table);
  if (
    tableName === targetTable &&
    relationColumn.name === "id" &&
    scopeColumn.name === targetScopeColumn
  ) {
    return true;
  }
  const state = `${tableName}.${relationColumn.name}\u0000${scopeColumn.name}`;
  if (visited.has(state)) {
    return false;
  }
  visited.add(state);
  return getTableConfig(table).foreignKeys.some((foreignKey) => {
    const reference = foreignKey.reference();
    const relationIndex = reference.columns.findIndex(
      (source) => source.name === relationColumn.name,
    );
    const scopeIndex = reference.columns.findIndex(
      (source) => source.name === scopeColumn.name,
    );
    if (relationIndex === -1 || scopeIndex === -1) {
      return false;
    }
    const parentRelation = reference.foreignColumns[relationIndex];
    const parentScope = reference.foreignColumns[scopeIndex];
    return (
      parentRelation !== undefined &&
      parentScope !== undefined &&
      pairedForeignKeyChain({
        table: reference.foreignTable,
        relationColumn: parentRelation,
        scopeColumn: parentScope,
        targetTable,
        targetScopeColumn,
        visited,
      })
    );
  });
};

const pairedScope = (
  table: PgTable,
  column: AnyPgColumn,
  parent: string,
  scope: "workspace" | "organization",
): boolean => {
  const scopeColumn = getTableConfig(table).columns.find(
    (candidate) => candidate.name === `${scope}_id`,
  );
  return (
    scopeColumn !== undefined &&
    pairedForeignKeyChain({
      table,
      relationColumn: column,
      scopeColumn,
      targetTable: parent,
      targetScopeColumn: `${scope}_id`,
    })
  );
};

const hasWorkspaceOrganizationPair = (table: PgTable) => {
  const columns = getTableConfig(table).columns;
  const workspaceColumn = columns.find(
    (column) => column.name === "workspace_id",
  );
  const organizationColumn = columns.find(
    (column) => column.name === "organization_id",
  );
  return (
    workspaceColumn !== undefined &&
    organizationColumn !== undefined &&
    pairedForeignKeyChain({
      table,
      relationColumn: workspaceColumn,
      scopeColumn: organizationColumn,
      targetTable: "workspaces",
      targetScopeColumn: "organization_id",
    })
  );
};

const relationsOf = (
  table: PgTable,
  tablesByName: ReadonlyMap<string, PgTable>,
): Relation[] => {
  if (isEntityPolicyRoot(table)) {
    return [];
  }
  const refs = new Map<string, Relation>();
  for (const column of getTableConfig(table).columns) {
    const classification = entityReferenceClassification(column);
    if (classification === undefined || classification.kind === "context") {
      continue;
    }
    const parent =
      classification.kind === "owned-by-parent"
        ? getTableName(classification.parent)
        : classification.target;
    const hasForeignKey = hasForeignKeyToId(table, column, parent);
    const sameWorkspace = pairedScope(table, column, parent, "workspace");
    const parentTable = tablesByName.get(parent);
    const sameOrganization =
      pairedScope(table, column, parent, "organization") ||
      (sameWorkspace &&
        parentTable !== undefined &&
        hasWorkspaceOrganizationPair(table) &&
        hasWorkspaceOrganizationPair(parentTable));
    const relation = {
      column: column.name,
      parent,
      hasForeignKey,
      sameWorkspace,
      sameOrganization,
    };
    const key = `${relation.column}\u0000${relation.parent}`;
    const previous = refs.get(key);
    refs.set(key, {
      ...relation,
      hasForeignKey: relation.hasForeignKey || previous?.hasForeignKey === true,
      sameWorkspace: relation.sameWorkspace || previous?.sameWorkspace === true,
      sameOrganization:
        relation.sameOrganization || previous?.sameOrganization === true,
    });
  }
  return [...refs.values()].toSorted(
    (left, right) =>
      compareCodeUnit(left.parent, right.parent) ||
      compareCodeUnit(left.column, right.column),
  );
};

const primaryKeyColumns = (table: PgTable): string[] => {
  const config = getTableConfig(table);
  const primary = [
    ...config.columns
      .filter((column) => column.primary)
      .map((column) => column.name),
    ...config.primaryKeys.flatMap((key) =>
      key.columns.map((column) => column.name),
    ),
  ].filter((column, index, columns) => columns.indexOf(column) === index);
  if (primary.length > 0) {
    return primary;
  }
  // A non-null unique key is also a stable checkpoint identity (evidence rows
  // have a compound source identity rather than a surrogate primary key).
  for (const index of config.indexes) {
    if (!index.config.unique || index.config.where !== undefined) {
      continue;
    }
    const names = index.config.columns.flatMap((column) =>
      "name" in column && typeof column.name === "string" ? [column.name] : [],
    );
    if (
      names.length === index.config.columns.length &&
      names.every((name) =>
        config.columns.some((column) => column.name === name && column.notNull),
      )
    ) {
      return names;
    }
  }
  return [];
};

const gateReadProjection = (table: PgTable, refs: readonly Relation[]) => {
  const config = getTableConfig(table);
  const names = [
    ...new Set([
      "id",
      "workspace_id",
      "organization_id",
      "list_item_type",
      "entity_feature_gate",
      "entity_feature_workspace_ids",
      "entity_feature_organization_ids",
      ...refs.map((ref) => ref.column),
      ...primaryKeyColumns(table),
    ]),
  ].filter((name) => config.columns.some((column) => column.name === name));
  return `jsonb_build_object(${names.map((name) => `'${name}', p."${name}"`).join(", ")})`;
};

/**
 * Derives the entity feature gate graph from registered classifications, schema
 * foreign keys, and app-role scope policies; no table census is copied here.
 */
export const entityFeatureGateMetadata = (
  tables: readonly PgTable[],
): EntityFeatureGateDescriptor[] => {
  const byName = new Map(tables.map((table) => [getTableName(table), table]));
  const allRelations = new Map(
    tables.map((table) => [getTableName(table), relationsOf(table, byName)]),
  );
  const included = new Set<string>();
  for (const table of tables) {
    if (isEntityPolicyRoot(table)) {
      included.add(getTableName(table));
    }
  }
  for (const [tableName, refs] of allRelations) {
    if (refs.length > 0) {
      included.add(tableName);
      for (const reference of refs) {
        included.add(reference.parent);
      }
    }
  }

  const descriptors = new Map<string, EntityFeatureGateDescriptor>();
  for (const tableName of included) {
    const table = byName.get(tableName);
    if (table === undefined) {
      continue;
    }
    const refs = allRelations.get(tableName);
    if (refs === undefined) {
      panic(`Missing entity feature relations for ${tableName}`);
    }
    const ownWorkspace = policyScopesColumn(table, "workspace");
    const ownOrganization = policyScopesColumn(table, "organization");
    if (ownWorkspace) {
      assertWriteScope(table, "workspace");
    }
    if (ownOrganization) {
      assertWriteScope(table, "organization");
    }
    descriptors.set(tableName, {
      tableName,
      primaryKey: primaryKeyColumns(table),
      projection: gateReadProjection(table, refs),
      refs,
      ownWorkspace,
      ownOrganization,
      needsWorkspace: false,
      needsOrganization: false,
    });
  }

  for (const parentName of new Set(
    [...descriptors.values()].flatMap((descriptor) =>
      descriptor.refs.map((reference) => reference.parent),
    ),
  )) {
    const parent = byName.get(parentName);
    if (parent !== undefined) {
      assertCacheableParent(parent);
    }
  }
  const ordered = topologicalOrder(descriptors);
  for (const descriptor of ordered) {
    const requirements = descriptor.refs.flatMap((reference) => {
      const parent = descriptors.get(reference.parent);
      if (parent === undefined) {
        return [];
      }
      return [{ parent, reference }];
    });
    descriptor.needsWorkspace = requirements.some(
      ({ parent, reference }) =>
        parent.needsWorkspace ||
        (parent.ownWorkspace &&
          !(descriptor.ownWorkspace && reference.sameWorkspace)),
    );
    descriptor.needsOrganization = requirements.some(
      ({ parent, reference }) =>
        parent.needsOrganization ||
        (parent.ownOrganization &&
          !(descriptor.ownOrganization && reference.sameOrganization)),
    );
    // Root entity rows establish the source scope and add no gate predicate.
    const table = byName.get(descriptor.tableName);
    if (
      table !== undefined &&
      isEntityPolicyRoot(table) &&
      descriptor.refs.length === 0
    ) {
      descriptor.needsWorkspace = false;
      descriptor.needsOrganization = false;
    }
  }

  return ordered;
};

const topologicalOrder = (
  descriptors: ReadonlyMap<string, EntityFeatureGateDescriptor>,
): EntityFeatureGateDescriptor[] => {
  const visited = new Set<string>();
  const active = new Set<string>();
  const ordered: EntityFeatureGateDescriptor[] = [];
  const visit = (tableName: string) => {
    if (visited.has(tableName)) {
      return;
    }
    if (active.has(tableName)) {
      panic(`Entity feature gate references contain a cycle at ${tableName}`);
    }
    active.add(tableName);
    const descriptor = descriptors.get(tableName);
    if (descriptor !== undefined) {
      for (const parentName of descriptor.refs
        .map((reference) => reference.parent)
        .filter((parent) => descriptors.has(parent))
        .toSorted(compareCodeUnit)) {
        visit(parentName);
      }
      ordered.push(descriptor);
    }
    active.delete(tableName);
    visited.add(tableName);
  };
  for (const tableName of [...descriptors.keys()].toSorted(compareCodeUnit)) {
    visit(tableName);
  }
  return ordered;
};

/** Reports schema changes that would leave a derived gate without its scope key. */
export const entityFeatureGateMetadataViolations = (
  tables: readonly PgTable[],
): string[] => {
  const descriptors = entityFeatureGateMetadata(tables);
  const tablesByName = new Map(
    tables.map((table) => [getTableName(table), table]),
  );
  const descriptorNames = new Set(
    descriptors.map(({ tableName }) => tableName),
  );
  const violations: string[] = [];
  for (const [tableName, table] of tablesByName) {
    if (isEntityPolicyRoot(table) && !descriptorNames.has(tableName)) {
      violations.push(
        `${tableName} requires an entity feature gate descriptor`,
      );
    }
  }
  for (const descriptor of descriptors) {
    const table = tablesByName.get(descriptor.tableName);
    if (table === undefined) {
      violations.push(`${descriptor.tableName} has no schema table`);
      continue;
    }
    if (descriptor.primaryKey.length === 0) {
      violations.push(
        `${descriptor.tableName} requires a primary key for its feature gate`,
      );
    }
    const columns = new Set(
      getTableConfig(table).columns.map(({ name }) => name),
    );
    for (const reference of descriptor.refs) {
      if (!reference.hasForeignKey) {
        violations.push(
          `${descriptor.tableName}.${reference.column} requires a foreign key for its stored feature gate`,
        );
      }
    }
    if (!columns.has("entity_feature_gate")) {
      violations.push(`${descriptor.tableName} requires entity_feature_gate`);
    }
    if (
      descriptor.needsWorkspace &&
      !columns.has("entity_feature_workspace_ids")
    ) {
      violations.push(
        `${descriptor.tableName} requires entity_feature_workspace_ids for its feature gate`,
      );
    }
    if (
      descriptor.needsOrganization &&
      !columns.has("entity_feature_organization_ids")
    ) {
      violations.push(
        `${descriptor.tableName} requires entity_feature_organization_ids for its feature gate`,
      );
    }
    if (
      descriptor.refs.length > 0 &&
      !descriptor.refs.every((reference) =>
        descriptorNames.has(reference.parent),
      )
    ) {
      violations.push(
        `${descriptor.tableName} references a missing feature gate parent`,
      );
    }
  }
  return violations.toSorted(compareCodeUnit);
};

/** Render cached propagation plans from the same census that owns gate scope. */
export const entityFeatureGatePropagationSql = (
  descriptors: readonly EntityFeatureGateDescriptor[],
): string => {
  const branches: string[] = [];
  for (const parent of descriptors) {
    const children = descriptors
      .filter(({ refs }) =>
        refs.some(({ parent: tableName }) => tableName === parent.tableName),
      )
      .toSorted((left, right) =>
        compareCodeUnit(left.tableName, right.tableName),
      );
    if (children.length === 0) {
      continue;
    }
    const columns =
      parent.tableName === "entities"
        ? ["id", "list_item_type", "workspace_id"]
        : ["id", "entity_feature_gate"];
    if (parent.tableName !== "entities") {
      if (parent.ownWorkspace) {
        columns.push("workspace_id");
      }
      if (parent.ownOrganization) {
        columns.push("organization_id");
      }
      if (parent.needsWorkspace) {
        columns.push("entity_feature_workspace_ids");
      }
      if (parent.needsOrganization) {
        columns.push("entity_feature_organization_ids");
      }
    }
    const oldGate = columns.map((column) => `o."${column}"`).join(", ");
    const newGate = columns.map((column) => `n."${column}"`).join(", ");
    const oldWorkspace = parent.ownWorkspace ? "o.workspace_id" : "NULL::uuid";
    const newWorkspace = parent.ownWorkspace ? "n.workspace_id" : "NULL::uuid";
    const probes: string[] = [];
    const updates: string[] = [];
    for (const child of children) {
      const predicates = child.refs
        .filter(({ parent: tableName }) => tableName === parent.tableName)
        .map(({ column, sameWorkspace }) => {
          const columnSql = DIALECT.sqlToQuery(
            sql`${sql.identifier(column)}`,
          ).sql;
          const scope = sameWorkspace
            ? " AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))"
            : "";
          return `(c.${columnSql} IN (SELECT unnest(changed_ids))${scope})`;
        })
        .join(" OR ");
      const tableSql = DIALECT.sqlToQuery(
        sql`${sql.identifier(child.tableName)}`,
      ).sql;
      const childName = `'${child.tableName.replaceAll("'", "''")}'`;
      probes.push(`SELECT ${childName}::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public.${tableSql} c WHERE ${predicates})`);
      updates.push(`${updates.length === 0 ? "IF" : "ELSIF"} child_name = ${childName} THEN
          UPDATE public.${tableSql} c SET entity_feature_gate = c.entity_feature_gate
            WHERE ${predicates};`);
    }
    branches.push(`  IF TG_TABLE_NAME = '${parent.tableName.replaceAll("'", "''")}' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(${oldGate}) IS DISTINCT FROM ROW(${newGate}))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT ${oldWorkspace} FROM entity_feature_old_rows o
          UNION SELECT ${newWorkspace} FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT ${oldWorkspace} FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT ${newWorkspace} FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        ${probes.join("\n        UNION ALL\n        ")}) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      ${updates.join("\n      ")}
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;`);
  }
  return `CREATE OR REPLACE FUNCTION public.entity_feature_gate_propagate()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET row_security = on
SET plan_cache_mode = force_generic_plan SET jit = off AS $function$
DECLARE
  changed_ids uuid[];
  changed_workspace_ids uuid[];
  matching_children text[];
  child_name text;
BEGIN
  -- Generated by apps/api/scripts/generate-entity-feature-gate-propagation.ts.
  -- Generic plans cache statement shapes; relational membership permits hash
  -- semijoins for large ID batches instead of linear array tests per child.
  -- Cache descendant probes and writes; transition rows supply only IDs and
  -- gate inputs. Keep orphan repair and the parent SHARE-lock protocol intact.
${branches.join("\n")}
  RETURN NULL;
END
$function$;`;
};

/** Render the runtime registry from the schema-derived, parent-first census. */
export const entityFeatureGateGraphSql = (
  descriptors: readonly EntityFeatureGateDescriptor[],
): string =>
  `CREATE OR REPLACE FUNCTION public.entity_feature_gate_graph() RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $graph$ SELECT $metadata$${JSON.stringify(
    Object.fromEntries(
      descriptors.map((descriptor, order) => [
        descriptor.tableName,
        { ...descriptor, order },
      ]),
    ),
  )}$metadata$::jsonb $graph$;`;
