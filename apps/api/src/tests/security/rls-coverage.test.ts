import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { is, sql } from "drizzle-orm";
import { getTableConfig, PgDialect, PgTable } from "drizzle-orm/pg-core";

import {
  INTERNAL_MEMBER_ROLES,
  MATTER_ADMIN_ROLES,
  ORGANIZATION_MANAGEMENT_ROLES,
} from "@stll/permissions";

import { AUTH_USER_STELLA_SELECT_COLUMN_NAMES } from "@/api/db/auth-schema";
import {
  type completeInvoiceVisibilityPolicy,
  SETTING_ORGANIZATION_ID,
  SETTING_USER_ID,
  SETTING_WORKSPACE_IDS,
  stella,
  stellaIngestion,
  WORKSPACE_ACCESS_VIEW_NAME,
} from "@/api/db/rls";
import * as schema from "@/api/db/schema";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { isMemberRole } from "@/api/lib/member-roles";
import { CASE_LAW_SOURCE_INGESTION_UPDATE_COLUMNS } from "@/api/tests/pglite-test-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import {
  fetchScopedTables,
  fetchStellaIngestionColumnPrivileges,
  fetchStellaIngestionPolicies,
  fetchStellaIngestionTablePrivileges,
  fetchStellaPolicies,
  fetchStellaTablePrivileges,
  fetchStellaUserSelectColumnPrivileges,
  fetchWorkspaceTenantPairForeignKeys,
} from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;

/** The literal lists Postgres prints for `role IN (...)` in a definition. */
const roleListsIn = (definition: string): Set<string>[] =>
  [...definition.matchAll(/role = ANY \(+ARRAY\[([^\]]*)\]/gu)].map(
    ([, list = ""]) =>
      new Set([...list.matchAll(/'([^']*)'/gu)].map(([, role = ""]) => role)),
  );

const isSameSet = (
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean =>
  left.size === right.size && [...left].every((value) => right.has(value));

type TablePrivilege = {
  table_name: string;
  privilege: string;
};

const privilegesForTable = (
  tablePrivileges: readonly TablePrivilege[],
  table: string,
) =>
  tablePrivileges
    .filter((p) => p.table_name === table)
    .map((p) => p.privilege)
    .toSorted();

type RestrictivePolicy = {
  table_name: string;
  policy_name: string;
  command: string;
  using_expr: string | null;
  check_expr: string | null;
};

/** The entity feature fence applies alongside the table's permissive access policy. */
const ENTITY_FEATURE_POLICY_NAME = "workspace_entity_feature";

const depthChange = (char: string | undefined): number => {
  if (char === "(") {
    return 1;
  }
  return char === ")" ? -1 : 0;
};

/** Drops parentheses that wrap the whole expression. */
const unwrap = (expr: string): string => {
  let current = expr.trim();
  while (current.startsWith("(")) {
    let depth = 0;
    let closesAtEnd = false;
    for (let index = 0; index < current.length; index += 1) {
      depth += depthChange(current[index]);
      if (depth === 0) {
        closesAtEnd = index === current.length - 1;
        break;
      }
    }
    if (!closesAtEnd) {
      return current;
    }
    current = current.slice(1, -1).trim();
  }
  return current;
};

/** Splits on a boolean operator outside any parentheses. */
const splitTopLevel = (expr: string, operator: "AND" | "OR"): string[] => {
  const parts: string[] = [];
  const separator = ` ${operator} `;
  let depth = 0;
  let start = 0;
  for (let index = 0; index < expr.length; index += 1) {
    const char = expr[index];
    depth += depthChange(char);
    if (depth === 0 && expr.startsWith(separator, index)) {
      parts.push(unwrap(expr.slice(start, index)));
      start = index + separator.length;
    }
  }
  parts.push(unwrap(expr.slice(start)));
  return parts;
};

/** A nullable reference admits the row only while its owner is visible. */
const OWNER_VISIBLE_CONJUNCT =
  /^CASE WHEN \(\w+ IS NULL\) THEN true ELSE \(EXISTS \( SELECT 1\s+FROM (?:entities e|entity_versions v|fields f|\w+ parent_row)\s+WHERE \((?:e|v|f|parent_row)\.id = \w+\.\w+\)\)\) END$/u;

/** A list item is visible when it is a task or the caller holds the lists grant. */
const isListItemGate = (conjunct: string): boolean => {
  const branches = splitTopLevel(conjunct, "OR");
  if (
    branches.length !== 3 ||
    !branches.includes("list_item_type IS NULL") ||
    !branches.includes("list_item_type = 'task'::text")
  ) {
    return false;
  }
  const grant = branches.find(
    (branch) =>
      branch !== "list_item_type IS NULL" &&
      branch !== "list_item_type = 'task'::text",
  );
  if (grant === undefined) {
    return false;
  }
  const granted = unwrap(grant.replace(/^SELECT\s+/u, ""));
  return (
    /^\(?COALESCE\(.*current_setting\('app\.enabled_features'::text, true\)/su.test(
      granted,
    ) && granted.endsWith(`? '${LEGAL_LISTS_FEATURE_ID}'::text`)
  );
};

/** Every conjunct must be a recognised fence; one admitting all rows fails. */
const isEntityFeatureFence = (expr: string): boolean =>
  // Postgres pretty-prints CASE over several lines; compare one-line text.
  splitTopLevel(unwrap(expr.replaceAll(/\s+/gu, " ")), "AND").every(
    (conjunct) =>
      OWNER_VISIBLE_CONJUNCT.test(conjunct) || isListItemGate(conjunct),
  );

/** Compare the stored fence with the schema expression, including every inherited scope. */
const isStoredEntityFeatureFence = (policy: RestrictivePolicy): boolean => {
  const table = Object.values(schema).find(
    (value) =>
      is(value, PgTable) && getTableConfig(value).name === policy.table_name,
  );
  if (!is(table, PgTable)) {
    return false;
  }
  const configured = getTableConfig(table).policies.find(
    (candidate) => candidate.name === ENTITY_FEATURE_POLICY_NAME,
  );
  if (configured?.using === undefined || policy.using_expr === null) {
    return false;
  }
  const rendered = new PgDialect().sqlToQuery(
    configured.using.inlineParams(),
  ).sql;
  // pg_get_expr adds scalar text casts and qualifies view columns differently.
  const normalize = (expression: string): string => {
    const compact = unwrap(expression.replaceAll(/\s+/gu, " "));
    for (const operator of ["OR", "AND"] as const) {
      const parts = splitTopLevel(compact, operator);
      if (parts.length > 1) {
        return JSON.stringify([operator, ...parts.map(normalize)]);
      }
    }
    return compact
      .replaceAll('"', "")
      .replaceAll(`${policy.table_name}.`, "")
      .replaceAll("public.", "")
      .replaceAll("stella_authorized_workspaces.", "")
      .replaceAll(/\s+AS current_setting\b/giu, "")
      .replaceAll(/::text(?:\[\])?/gu, "")
      .replaceAll(/[()\s]/gu, "")
      .toLowerCase();
  };
  return (
    rendered.includes("entity_feature_gate") &&
    normalize(rendered) === normalize(policy.using_expr)
  );
};

// This owner predicate pins both scopes inside its SECURITY DEFINER function.
const isInvoiceAccessPredicate = (expression: string | null): boolean =>
  expression
    ?.replaceAll(/::text\b/gu, "")
    .replaceAll(/["()\s]/gu, "")
    .replaceAll("public.", "")
    .replaceAll("invoices.", "") ===
  "stella_invoice_accessid,organization_id,workspace_id,client_id,original_invoice_id";

// Rows that belong to one invoice are fenced by that invoice's visibility.
type CompleteInvoiceChildTable = Parameters<
  typeof completeInvoiceVisibilityPolicy
>[0];
const COMPLETE_INVOICE_CHILD_TABLES = [
  "invoice_advance_deductions",
  "invoice_lines",
  "invoice_payments",
  "invoice_sends",
] as const satisfies readonly CompleteInvoiceChildTable[];
// Every table the policy helper accepts is listed here.
true satisfies Exclude<
  CompleteInvoiceChildTable,
  (typeof COMPLETE_INVOICE_CHILD_TABLES)[number]
> extends never
  ? true
  : never;
const INVOICE_CHILD_TABLES: ReadonlySet<string> = new Set(
  COMPLETE_INVOICE_CHILD_TABLES,
);

const isCompleteInvoiceFence = (policy: RestrictivePolicy): boolean =>
  INVOICE_CHILD_TABLES.has(policy.table_name) &&
  policy.policy_name === `${policy.table_name}_complete_invoice` &&
  policy.using_expr === policy.check_expr &&
  policy.using_expr
    ?.replaceAll(/["()\s]/gu, "")
    .replaceAll("public.", "")
    .toLowerCase() ===
    `existsselect1frominvoicesiwherei.id=${policy.table_name}.invoice_id`;

/** Recorded inserts require both provenance and attribution; tenant policies still apply. */
const isInvoicePaymentRecordedInsertFence = (
  policy: RestrictivePolicy,
): boolean =>
  policy.table_name === "invoice_payments" &&
  policy.policy_name === "invoice_payments_recorded_insert" &&
  policy.command === "a" &&
  policy.using_expr === null &&
  policy.check_expr
    ?.replaceAll(/::text\b/gu, "")
    .replaceAll(/["()\s]/gu, "")
    .replaceAll("invoice_payments.", "") ===
    `origin='${schema.INVOICE_PAYMENT_ORIGIN.RECORDED}'ANDrecorded_byISNOTNULL`;

const AUTHOR_IS_CALLER =
  "author_id=selectcurrent_setting'app.user_id',trueascurrent_setting";

/** Each table's exact rule that only the author writes. */
const AUTHOR_FENCES: ReadonlyMap<string, string> = new Map([
  ["comments", AUTHOR_IS_CALLER],
  [
    "unsaved_document_copies",
    "created_by=selectcurrent_setting'app.user_id',trueascurrent_setting",
  ],
  [
    "comment_mentions",
    `existsselect1fromcommentscwherec.id=comment_mentions.comment_idandc.${AUTHOR_IS_CALLER}`,
  ],
]);

/** Author fences only narrow the matter policies, on every write command. */
const isAuthorFence = (policy: RestrictivePolicy): boolean => {
  const fence = AUTHOR_FENCES.get(policy.table_name);
  if (fence === undefined) {
    return false;
  }
  const fences = (expression: string | null) =>
    expression
      ?.replaceAll(/::text\b/gu, "")
      .replaceAll(/["()\s]/gu, "")
      .replaceAll("public.", "")
      .toLowerCase() === fence;
  switch (policy.policy_name) {
    case `${policy.table_name}_author_insert`:
      return (
        policy.command === "a" &&
        policy.using_expr === null &&
        fences(policy.check_expr)
      );
    case `${policy.table_name}_author_update`:
      return (
        policy.command === "w" &&
        fences(policy.using_expr) &&
        fences(policy.check_expr)
      );
    case `${policy.table_name}_author_delete`:
      return (
        policy.command === "d" &&
        policy.check_expr === null &&
        fences(policy.using_expr)
      );
    default:
      return false;
  }
};

// Match the complete PostgreSQL expression on reads and writes, including grouping.
const skillMembership = (setting: string) =>
  `( SELECT current_setting('app.${setting}'::text, true) AS current_setting)`;
const skillOrg = skillMembership("organization_id");
const privateSkillFence =
  `((scope <> 'private'::text) OR (((organization_id)::text = ${skillOrg}) AND ` +
  `(EXISTS ( SELECT 1 FROM member m WHERE ((m.organization_id = ${skillOrg}) AND ` +
  `(m.user_id = ${skillMembership("user_id")}))))))`;

const isPrivateSkillFence = (policy: RestrictivePolicy) =>
  policy.table_name === "agent_skills" &&
  policy.policy_name === "agent_skill_private_membership" &&
  policy.command === "*" &&
  policy.using_expr === policy.check_expr &&
  policy.using_expr?.replaceAll(/\s+/gu, " ") === privateSkillFence;

/** Other restrictive policies deny rows unless their canonical fence is exact. */
const restrictivePolicyViolation = (
  policy: RestrictivePolicy,
): string | undefined => {
  const name = `${policy.table_name}.${policy.policy_name}`;
  const expr = policy.command === "a" ? policy.check_expr : policy.using_expr;
  if (
    isCompleteInvoiceFence(policy) ||
    isInvoicePaymentRecordedInsertFence(policy) ||
    isPrivateSkillFence(policy) ||
    isAuthorFence(policy)
  ) {
    return undefined;
  }
  if (policy.policy_name !== ENTITY_FEATURE_POLICY_NAME) {
    return expr === "false"
      ? undefined
      : `${name} must deny: ${expr ?? "no expression"}`;
  }
  if (policy.using_expr !== policy.check_expr) {
    return `${name} must fence reads and writes alike`;
  }
  return expr !== null &&
    (isEntityFeatureFence(expr) || isStoredEntityFeatureFence(policy))
    ? undefined
    : `${name} must fence through the entity owner: ${expr ?? "no expression"}`;
};

beforeAll(
  async () => {
    const fixture = await getRlsFixture();
    testDb = fixture.testDb;
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await releaseRlsFixture();
});

/** Matter tables whose rows without a matter belong to the organization. */
const MATTER_OR_ORGANIZATION_TABLES = [
  "billing_codes",
  "rate_tables",
  "rate_entries",
];

const isWorkspacePolicyExpression = (expr: string) =>
  expr.includes("workspace_id") &&
  expr.includes(SETTING_WORKSPACE_IDS) &&
  expr.includes(WORKSPACE_ACCESS_VIEW_NAME) &&
  !expr.includes("stella_workspace_is_authorized");

const MATTER_OR_THREAD_TABLES = ["comments", "comment_mentions"];

/** A row in a chat: read as its thread is, or (mentions) as its comment is. */
const isThreadRowPolicyExpression = (table: string, expr: string) =>
  expr.includes("workspace_id IS NULL") &&
  (table === "comment_mentions"
    ? expr.includes("c.id = comment_mentions.comment_id") &&
      expr.includes("c.workspace_id IS NULL")
    : expr.includes("ct.id = comments.thread_id") &&
      expr.includes("chat_thread_shares") &&
      expr.includes(SETTING_ORGANIZATION_ID));

/** A row without a matter: the organization's, or (lines) its table's. */
const isUnownedRowPolicyExpression = (table: string, expr: string) =>
  expr.includes("workspace_id IS NULL") &&
  !expr.includes(SETTING_WORKSPACE_IDS) &&
  (table === "rate_entries"
    ? expr.includes("rt.workspace_id IS NULL")
    : expr.includes("organization_id") &&
      expr.includes(SETTING_ORGANIZATION_ID));

// ════════════════════════════════════════════════════════
// Policy existence: every scoped table has policies
// ════════════════════════════════════════════════════════

/**
 * Tables whose migrations admit the workspaces the session names and no more.
 * A new table takes `wsPolicies`, which also reads the access view.
 */
const NAMED_WORKSPACES_TABLES: ReadonlySet<string> = new Set([
  "folio_collab_contributions",
  "folio_collab_publications",
  "folio_collab_room_tokens",
  "folio_collab_rooms",
  "legislation_matter_links",
  "pdf_signing_sessions",
]);
const NAMED_WORKSPACES_PREDICATE = `(workspace_id = ANY ((( SELECT current_setting('${SETTING_WORKSPACE_IDS}'::text, true) AS current_setting))::uuid[]))`;

describe("policy coverage", () => {
  test("recorded payment insert classification requires its complete restrictive fence", () => {
    const policy = {
      table_name: "invoice_payments",
      policy_name: "invoice_payments_recorded_insert",
      command: "a",
      using_expr: null,
      check_expr: "((origin = 'recorded'::text) AND (recorded_by IS NOT NULL))",
    };
    expect(restrictivePolicyViolation(policy)).toBeUndefined();
    for (const check_expr of [
      "origin = 'recorded'::text",
      "recorded_by IS NOT NULL",
      "((origin = 'legacy'::text) AND (recorded_by IS NOT NULL))",
      "((origin = 'recorded'::text) OR (recorded_by IS NOT NULL))",
      "(((origin = 'recorded'::text) AND (recorded_by IS NOT NULL)) OR true)",
      "true",
      null,
    ]) {
      expect(
        restrictivePolicyViolation({ ...policy, check_expr }),
      ).toBeDefined();
    }
    for (const mutation of [
      { table_name: "invoice_lines" },
      { policy_name: "different_insert" },
      { command: "*" },
      { command: "w" },
      { using_expr: policy.check_expr },
    ]) {
      expect(
        restrictivePolicyViolation({ ...policy, ...mutation }),
      ).toBeDefined();
    }
  });

  test("private skill membership applies to both sides of every command", () => {
    const policy = {
      table_name: "agent_skills",
      policy_name: "agent_skill_private_membership",
      command: "*",
      using_expr: privateSkillFence,
      check_expr: privateSkillFence,
    };
    expect(restrictivePolicyViolation(policy)).toBeUndefined();
    const changed = privateSkillFence.replace("m.user_id", "m.organization_id");
    for (const mutation of [
      { command: "r" },
      { table_name: "comments" },
      { using_expr: null },
      { check_expr: null },
      { using_expr: changed, check_expr: changed },
    ]) {
      expect(
        restrictivePolicyViolation({ ...policy, ...mutation }),
      ).toBeDefined();
    }
  });

  test("a comment author fence is exact on every write command", () => {
    const author =
      "(author_id = ( SELECT current_setting('app.user_id'::text, true) AS current_setting))";
    const remove = {
      table_name: "comments",
      policy_name: "comments_author_delete",
      command: "d",
      using_expr: author,
      check_expr: null,
    };
    const update = {
      ...remove,
      policy_name: "comments_author_update",
      command: "w",
      check_expr: author,
    };
    expect(restrictivePolicyViolation(remove)).toBeUndefined();
    expect(restrictivePolicyViolation(update)).toBeUndefined();
    for (const using_expr of [
      `(${author} OR true)`,
      `(${author} OR (author_id IS NULL))`,
      author.replace("app.user_id", "app.organization_id"),
      author.replace("author_id", "workspace_id"),
      "true",
      null,
    ]) {
      expect(
        restrictivePolicyViolation({ ...remove, using_expr }),
      ).toBeDefined();
    }
    for (const mutation of [
      { table_name: "comment_mentions" },
      { table_name: "entities" },
      { policy_name: "comments_author_insert" },
      { command: "w" },
      { command: "*" },
    ]) {
      expect(
        restrictivePolicyViolation({ ...remove, ...mutation }),
      ).toBeDefined();
    }
    // Whoever may take a row must also be who it is left to.
    for (const check_expr of ["true", null]) {
      expect(
        restrictivePolicyViolation({ ...update, check_expr }),
      ).toBeDefined();
    }
  });

  test("restrictive policies stay denies unless their canonical fence is exact", () => {
    const deny = {
      table_name: "entities",
      policy_name: "entities_deny_delete",
      command: "d",
      using_expr: "false",
      check_expr: null,
    };
    expect(restrictivePolicyViolation(deny)).toBeUndefined();
    const invoiceFence = {
      table_name: "invoice_lines",
      policy_name: "invoice_lines_complete_invoice",
      command: "*",
      using_expr:
        "EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_lines.invoice_id)",
      check_expr:
        "EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_lines.invoice_id)",
    };
    expect(restrictivePolicyViolation(invoiceFence)).toBeUndefined();
    const paymentFence =
      "EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_payments.invoice_id)";
    expect(
      restrictivePolicyViolation({
        ...invoiceFence,
        table_name: "invoice_payments",
        policy_name: "invoice_payments_complete_invoice",
        using_expr: paymentFence,
        check_expr: paymentFence,
      }),
    ).toBeUndefined();
    // A fence over another table's invoice column admits nothing it names.
    expect(
      restrictivePolicyViolation({
        ...invoiceFence,
        table_name: "invoice_payments",
        policy_name: "invoice_payments_complete_invoice",
      }),
    ).toBeDefined();
    expect(
      restrictivePolicyViolation({
        ...invoiceFence,
        using_expr: "true",
        check_expr: "true",
      }),
    ).toBeDefined();
    expect(
      restrictivePolicyViolation({ ...invoiceFence, check_expr: "false" }),
    ).toBeDefined();
    expect(
      isInvoiceAccessPredicate(
        "stella_invoice_access(id, organization_id, workspace_id, client_id, original_invoice_id)",
      ),
    ).toBe(true);
    expect(
      isInvoiceAccessPredicate(
        'public.stella_invoice_access("invoices"."id", ("invoices"."organization_id")::text, "invoices"."workspace_id", "invoices"."client_id", "invoices"."original_invoice_id")',
      ),
    ).toBe(true);
    expect(
      isInvoiceAccessPredicate(
        "stella_invoice_access(id, organization_id, NULL, client_id, original_invoice_id)",
      ),
    ).toBe(false);
    expect(
      isInvoiceAccessPredicate(
        "stella_invoice_access(id, NULL::text, workspace_id, client_id, original_invoice_id)",
      ),
    ).toBe(false);

    for (const expression of [
      "stella_invoice_access(id, organization_id, workspace_id, NULL, original_invoice_id)",
      "stella_invoice_access(id, organization_id, workspace_id, client_id, NULL)",
    ]) {
      expect(isInvoiceAccessPredicate(expression)).toBe(false);
    }

    expect(
      restrictivePolicyViolation({ ...deny, using_expr: "true" }),
    ).toBeDefined();

    const fence = {
      table_name: "correspondence",
      policy_name: ENTITY_FEATURE_POLICY_NAME,
      command: "*",
      using_expr:
        "CASE WHEN (source_entity_id IS NULL) THEN true ELSE (EXISTS ( SELECT 1\n   FROM entities e\n  WHERE (e.id = correspondence.source_entity_id))) END",
      check_expr: null,
    };
    const fenced = { ...fence, check_expr: fence.using_expr };
    const deparsed =
      "CASE\n    WHEN (entity_version_id IS NULL) THEN true\n    ELSE (EXISTS ( SELECT 1\n       FROM entity_versions v\n      WHERE (v.id = cell_metadata.entity_version_id)))\nEND";
    expect(
      restrictivePolicyViolation({
        ...fence,
        table_name: "cell_metadata",
        using_expr: deparsed,
        check_expr: deparsed,
      }),
    ).toBeUndefined();
    expect(restrictivePolicyViolation(fenced)).toBeUndefined();
    expect(restrictivePolicyViolation(fence)).toBeDefined();
    const parentFence =
      "CASE WHEN (run_id IS NULL) THEN true ELSE (EXISTS ( SELECT 1\n   FROM document_translation_runs parent_row\n  WHERE (parent_row.id = document_translation_units.run_id))) END";
    expect(
      restrictivePolicyViolation({
        ...fence,
        table_name: "document_translation_units",
        using_expr: parentFence,
        check_expr: parentFence,
      }),
    ).toBeUndefined();
    expect(
      restrictivePolicyViolation({
        ...fence,
        using_expr: "true",
        check_expr: "true",
      }),
    ).toBeDefined();

    const both = `((${fence.using_expr}) AND (${parentFence}))`;
    expect(
      restrictivePolicyViolation({
        ...fence,
        using_expr: both,
        check_expr: both,
      }),
    ).toBeUndefined();
    const listGate =
      "((list_item_type IS NULL) OR (list_item_type = 'task'::text) OR ((COALESCE(NULLIF(current_setting('app.enabled_features'::text, true), ''::text), '[]'::text))::jsonb ? 'legal-lists'::text))";
    expect(
      restrictivePolicyViolation({
        ...fence,
        table_name: "entities",
        using_expr: listGate,
        check_expr: listGate,
      }),
    ).toBeUndefined();
    const scalarGate =
      "(( SELECT ((COALESCE(NULLIF(current_setting('app.enabled_features'::text, true), ''::text), '[]'::text))::jsonb ? 'legal-lists'::text)) OR (list_item_type IS NULL) OR (list_item_type = 'task'::text))";
    expect(
      restrictivePolicyViolation({
        ...fence,
        table_name: "entities",
        using_expr: scalarGate,
        check_expr: scalarGate,
      }),
    ).toBeUndefined();
    // The gate must name the lists grant itself, not another feature's.
    const otherGrant = listGate.replace(
      `'${LEGAL_LISTS_FEATURE_ID}'`,
      () => `'${LIST_VERIFICATION_FEATURE_ID}'`,
    );
    expect(otherGrant).not.toBe(listGate);
    expect(
      restrictivePolicyViolation({
        ...fence,
        table_name: "entities",
        using_expr: otherGrant,
        check_expr: otherGrant,
      }),
    ).toBeDefined();
    // Each conjunct must fence on its own: an OR with true admits every row.
    for (const widened of [
      "(true OR (current_setting('app.enabled_features'::text, true))::jsonb ? 'legal-lists'::text)",
      `(true OR ${fence.using_expr})`,
      `((${fence.using_expr}) AND true)`,
      listGate.replace("(list_item_type IS NULL)", "true"),
    ]) {
      expect(
        restrictivePolicyViolation({
          ...fence,
          using_expr: widened,
          check_expr: widened,
        }),
      ).toBeDefined();
    }
  });

  // Tables exempt from RLS
  const EXEMPT = new Set([
    // Skill original erasure queue: owner-only forced RLS with a deny-all
    // request-role policy; an owner-run trigger writes it and the scheduler
    // drains it, so tenant CRUD policies do not apply.
    "agent_skill_original_cleanup_requests",
    // The owner-only policy and absence of request grants are checked below.
    "agent_skill_law_jobs",
    // Work list of deleted matters, written and read by the owner connection
    // only: no policy admits the request role, which holds no grant on it.
    "matter_deletion_remainders",
    // The same for deleted accounts.
    "account_deletion_remainders",
    "invitation", // auth table, no RLS
    "member", // auth table, no RLS
    // The anonymization catalog tables carry a nullable workspace_id
    // so the same row set holds both org-wide defaults and
    // workspace-only entries; their RLS is org-scoped on purpose.
    // Tightening to workspace policies requires a coordinated rewrite
    // of the org-settings handlers that still read these rows by
    // organization_id alone, so the policy coverage test exempts the
    // pair until that lands.
    "anonymization_allowlist_entries",
    "anonymization_blacklist_entries",
    // Usage governance rows are scoped at the organization level even
    // when an event optionally records a workspace_id for attribution.
    // The table-specific test below asserts the stricter app-role
    // write boundaries for these system-owned ledger tables.
    "usage_entitlements",
    "usage_allocations",
    "usage_events",
    // Operator observations deny the request role entirely; their dedicated
    // assertion below checks policies and privileges instead of tenant CRUD.
    "action_cost_records",
    "action_cost_calls",
    // Root-owned lifecycle history is tenant-readable but app-role immutable;
    // its dedicated assertion below covers the restrictive write policies.
    "extraction_runs",
    // Control-plane auth table: same trust tier as oauth_client /
    // agent_registration. It carries organization_id/user_id columns but is
    // not tenant-scoped — it has a deny-all RLS policy plus REVOKE ALL from
    // stella, so the org-policy coverage requirement does not apply.
    "agent_delegation",
    // Operator-managed OAuth bindings use the auth deny policy asserted below.
    "service_oauth_clients",
    "oauth_grant_revocations",
    // Root-owned OAuth state denies all app-role access.
    "mcp_web_handoff",
    // Organization SSO providers and policies are read only by the auth
    // layer's owner connection: RLS is forced with an owner-only policy and
    // the auth deny policy asserted below, so no tenant policy applies.
    "sso_provider",
    "organization_sso_policy",
    "organization_sso_domain",
    "organization_sso_pending_member",
    "organization_two_factor_policy",
    "organization_trusted_issuer",
    "organization_ai_client_policy",
    "scim_connection_binding",
    "scim_group",
    "scim_group_member",
    "scim_identity_tombstone",
    "scim_managed_connection",
    "scim_managed_connection_event",
    "scim_managed_credential",
    "scim_projection_grant",
    "scim_subject",
    "scim_user",
    // Filed feedback reports: organization_id/user_id record who filed a
    // report for the maintainers' private view and are never a tenant scope.
    // The table has no read surface at all: RLS is enabled with no policy and
    // every privilege is revoked from stella (asserted in
    // rls-table-grants.test.ts), so there is no org policy to require.
    "feedback_reports",
    // A share of a chat thread is admitted by organization and person: its
    // inviting owner or the member it names. The nullable workspace_id is set
    // only on a matter share and admits that row only through the workspace
    // check, so a workspace predicate on every command would hide the owner's
    // and the named participant's rows. thread-shares.postgres.test.ts covers
    // the boundary.
    "chat_thread_shares",
    // Chat content repair receipts: organization_id lets the receipts cascade
    // with their organization and is never a tenant scope. RLS is forced with
    // one owner-only policy and every privilege is revoked from stella; the
    // dedicated assertion below covers that instead of tenant CRUD.
    "chat_content_v3_backfill_receipts",
    // Account exports belong to the requesting account: RLS admits a row by
    // user_id alone. An organization audit export names the organization its
    // archive covers, but that organization_id is never a tenant scope, and
    // the row outlives the organization so its owner can still download it.
    "account_exports",
    // Professional-use acceptances are written once at organization creation
    // on the owner connection and deny the request role entirely
    // (asserted in rls-table-grants.test.ts).
    "organization_professional_use_acceptances",
    // Desktop runner sockets, runs and folder restores are served on the
    // owner connection: every row is bound to an account, organization,
    // installation and device key the socket proved, and the request role is
    // denied outright (owner-only policies, privileges revoked; asserted in
    // rls-table-grants.test.ts).
    "desktop_runners",
    "desktop_runner_runs",
    "desktop_runner_folder_restores",
    // Account-owned creation receipts exist before membership; organization_id
    // is a cascade pointer. Owner-only RLS and revoked request-role grants are
    // asserted in rls-table-grants.test.ts instead of tenant CRUD policies.
    "organization_creation_requests",
    // A notification is addressed to a person, not to a matter: recipient and
    // organization are what admit the row, and its nullable workspace_id is a
    // link pointer the client resolves through the ordinary authorized routes,
    // never a permission. Workspace policies would additionally hide the rows
    // whose matter has since been deleted, which are exactly the rows whose
    // message the recipient still needs to read.
    "notifications",
    // A timer belongs to its user and organization before a matter is chosen.
    // Its nullable matter pointer does not admit the row; the dedicated timer
    // assertion covers owner policies and the restrictive membership check.
    "time_timers",
    // A push device belongs to the person who registered it, wherever they
    // sign in: re-registering a phone from another organization updates the
    // same (user, token) row, and signing out removes it from any of them, so
    // the organization is a routing column for delivery, never a permission.
    // The dedicated assertion below covers the user-only policies.
    "push_devices",
    "timer_activity_devices",
    // The entry timer projection has member reads and truth-bound owner/admin
    // INSERT/UPDATE, with identity immutability enforced by its trigger.
    "time_entry_timer_states",
    // Owner/admin targets have a dedicated policy assertion and no DELETE grant.
    "time_daily_targets",
    // AI memory is multi-scope (org OR user OR workspace in one table)
    // with scoped permanent deletion. The generic workspace /
    // org loops can't express either shape; the dedicated test below
    // asserts its real policy boundaries.
    "ai_memories",
    // The reference ledger is an organization-wide registry of matter
    // references that have numbered documents; its nullable workspace_id
    // names the owning matter, it is not what admits the row. The matter
    // update reads it precisely to refuse a reference owned by a DIFFERENT
    // matter, and a null owner (deleted matter) must still refuse, so
    // workspace policies would hide exactly the rows the check exists to
    // find. Organization is the real boundary and the org policies pin it.
    "document_reference_counters",
    // An invoice's email sends are visible exactly when their invoice is: a
    // restrictive policy reads invoices under their own row security, and the
    // rows leave only with the invoice, so the app role has no DELETE.
    // invoice-links.integration.test.ts asserts that boundary.
    "invoice_sends",
    // A legal hold is an organization record: an item hold carries no
    // workspace_id, so workspace policies would hide it from the deletion
    // checks that must see it. The request role places and releases holds but
    // never deletes one (no DELETE grant or policy); the dedicated assertion
    // below covers that boundary.
    "legal_holds",
    // Firm and client rate cards and firm billing codes carry no matter: their
    // rows pass organization policies beside the workspace policies, and a
    // card's lines pass with their table. The dedicated assertion below
    // checks both halves.
    ...MATTER_OR_ORGANIZATION_TABLES,
    // Rows of a matter, or of a chat thread; asserted on their own below.
    ...MATTER_OR_THREAD_TABLES,
  ]);
  const APPEND_ONLY = new Set([
    "audit_logs",
    // A queued message that ended under a hold: added once, deleted by the
    // table's owner after the hold.
    "chat_kept_queued_messages",
    "chat_message_revisions",
    "document_review_finding_decisions",
    "legal_list_item_source_decisions",
  ]);
  const INSERT_ONLY = new Set([
    "entity_deletion_cleanup_requests",
    // A member appends their own library uses; only the counts are readable.
    "library_usage_events",
    // A request records the work its write owes; the owner does it.
    "owed_work",
    "template_deletion_cleanup_requests",
  ]);
  // Tables the application role can only read.
  const SELECT_ONLY = new Set([
    "organization_tool_credentials",
    "agent_skill_revisions",
    // The worker counts the calls; the settings only read the day.
    "agent_skill_law_call_days",
    "folio_collab_room_records",
  ]);
  const GLOBAL_CASE_LAW_TABLES = [
    "case_law_citations",
    "case_law_court_weights",
    "case_law_court_directory_ranks",
    "case_law_decisions",
    "case_law_fts_configs",
    "case_law_index_jobs",
    "case_law_ingestion_events",
    "case_law_ingestion_failures",
    "case_law_polarity_rules",
    "case_law_search_documents",
    "case_law_sources",
    "legislation_sources",
    "legislation_documents",
    "legislation_search_documents",
    "legislation_index_jobs",
  ];
  // Sources are config (column-restricted writes) and index jobs are
  // append-only audit trails.
  const CONFIG_OR_APPEND_ONLY = new Set([
    "case_law_sources",
    "case_law_index_jobs",
    "legislation_sources",
    "legislation_index_jobs",
  ]);
  const INGESTION_CASE_LAW_TABLES = [
    ...GLOBAL_CASE_LAW_TABLES,
    "case_law_search_backfill_failures",
  ];
  const INGESTION_MUTABLE_CASE_LAW_TABLES = INGESTION_CASE_LAW_TABLES.filter(
    (table) => !CONFIG_OR_APPEND_ONLY.has(table),
  );

  test("workspace access view is granted only to the application role", async () => {
    const result = await testDb.execute<{
      ingestion_view_select: boolean;
      stella_view_select: boolean;
    }>(sql`
      SELECT
        has_table_privilege(
          ${stella.name},
          ${`public.${WORKSPACE_ACCESS_VIEW_NAME}`},
          'SELECT'
        ) AS stella_view_select,
        has_table_privilege(
          ${stellaIngestion.name},
          ${`public.${WORKSPACE_ACCESS_VIEW_NAME}`},
          'SELECT'
        ) AS ingestion_view_select
    `);
    const privileges = result.rows.at(0);

    expect(privileges).toEqual({
      ingestion_view_select: false,
      stella_view_select: true,
    });
  });

  test("workspace access view keeps its owner-evaluated security boundary", async () => {
    const result = await testDb.execute<{
      base_tables_force_rls: boolean;
      owner_matches_base_tables: boolean;
      security_barrier: boolean;
      security_invoker: boolean;
      view_owned_by_stella: boolean;
    }>(sql`
      SELECT
        COALESCE('security_barrier=true' = ANY(view_rel.reloptions), false)
          AS security_barrier,
        COALESCE('security_invoker=true' = ANY(view_rel.reloptions), false)
          AS security_invoker,
        view_rel.relowner = workspaces_rel.relowner
          AND view_rel.relowner = workspace_members_rel.relowner
          AND view_rel.relowner = member_rel.relowner
          AS owner_matches_base_tables,
        view_rel.relowner = (
          SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ${stella.name}
        ) AS view_owned_by_stella,
        workspaces_rel.relforcerowsecurity
          OR workspace_members_rel.relforcerowsecurity
          OR member_rel.relforcerowsecurity
          AS base_tables_force_rls
      FROM pg_catalog.pg_class view_rel
      JOIN pg_catalog.pg_class workspaces_rel
        ON workspaces_rel.oid = 'public.workspaces'::regclass
      JOIN pg_catalog.pg_class workspace_members_rel
        ON workspace_members_rel.oid = 'public.workspace_members'::regclass
      JOIN pg_catalog.pg_class member_rel
        ON member_rel.oid = 'public.member'::regclass
      WHERE view_rel.oid = ${`public.${WORKSPACE_ACCESS_VIEW_NAME}`}::regclass
    `);

    expect(result.rows.at(0)).toEqual({
      base_tables_force_rls: false,
      owner_matches_base_tables: true,
      security_barrier: true,
      security_invoker: false,
      view_owned_by_stella: false,
    });
  });

  test("workspace access view asks the matter access rule instead of repeating it", async () => {
    const result = await testDb.execute<{ definition: string }>(sql`
      SELECT pg_catalog.pg_get_viewdef(
        ${`public.${WORKSPACE_ACCESS_VIEW_NAME}`}::regclass
      ) AS definition
    `);
    const definition = result.rows.at(0)?.definition ?? "";

    expect(roleListsIn(definition)).toEqual([]);
    expect(definition).toContain("stella_authorized_workspace_ids");
  });

  test("the matter access rule reaches matters by role only through MATTER_ADMIN_ROLES and INTERNAL_MEMBER_ROLES", async () => {
    const result = await testDb.execute<{ name: string; source: string }>(sql`
      SELECT p.proname AS name, p.prosrc AS source
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'stella_authorized_workspace_ids',
          'stella_role_reaches_matter'
        )
      ORDER BY p.proname
    `);
    const roleSets = (source: string) =>
      [...source.matchAll(/role IN \(([^)]*)\)/gu)].map(
        ([, list = ""]) =>
          new Set(
            [...list.matchAll(/'([^']*)'/gu)].map(([, role = ""]) => role),
          ),
      );
    expect(
      result.rows.map(({ name, source }) => [name, roleSets(source)]),
    ).toEqual([
      [
        "stella_authorized_workspace_ids",
        [new Set(MATTER_ADMIN_ROLES), new Set(INTERNAL_MEMBER_ROLES)],
      ],
      [
        "stella_role_reaches_matter",
        [new Set(INTERNAL_MEMBER_ROLES), new Set(MATTER_ADMIN_ROLES)],
      ],
    ]);
  });

  test("every policy role list is a named role set", async () => {
    const namedSets = [
      new Set(ORGANIZATION_MANAGEMENT_ROLES),
      new Set(MATTER_ADMIN_ROLES),
    ];
    const policies = await fetchStellaPolicies(testDb);
    const roleLists = policies.flatMap((policy) =>
      [policy.using_expr, policy.check_expr]
        .filter((expression) => expression !== null)
        .flatMap((expression) => roleListsIn(expression))
        // Other role columns (a chat message's author) are not member roles.
        .filter((roles) => [...roles].some((role) => isMemberRole(role)))
        .map((roles) => ({
          policy: `${policy.table_name}.${policy.policy_name}`,
          roles,
        })),
    );

    // The extraction must see the management policies, or a parser that
    // matches nothing would pass vacuously.
    expect(roleLists.length).toBeGreaterThan(0);
    for (const { policy, roles } of roleLists) {
      expect({
        policy,
        named: namedSets.some((named) => isSameSet(named, roles)),
      }).toEqual({ policy, named: true });
    }
  });

  test("invoice access pins tenant, membership and every participating matter", async () => {
    const rows = await testDb.execute<{ definition: string }>(sql`
      SELECT pg_get_functiondef('public.stella_invoice_access(uuid,text,uuid,uuid,uuid)'::regprocedure) AS definition
    `);
    const definition = rows.rows.at(0)?.definition;
    expect(definition).toBeDefined();
    for (const boundary of [
      "SECURITY DEFINER",
      "org_id = current_setting('app.organization_id'",
      "m.organization_id = org_id",
      "m.user_id = current_setting('app.user_id'",
      "current_setting('app.workspace_access_mode', true) = 'membership'",
      "l.workspace_id NOT IN",
      "original.id = source_original_id",
      "original.client_id IS NOT DISTINCT FROM",
      "original_line.workspace_id NOT IN",
      "stella_authorized_workspaces",
    ]) {
      expect(definition).toContain(boundary);
    }
  });

  test("every table with workspace_id has workspace policies", async () => {
    const scoped = await fetchScopedTables(testDb);
    const policies = await fetchStellaPolicies(testDb);

    const wsTables = scoped
      .filter((t) => t.scope === "workspace")
      .map((t) => t.table_name)
      .filter((t) => !EXEMPT.has(t));

    for (const table of wsTables) {
      const tablePolicies = policies.filter((p) => p.table_name === table);
      const cmds = new Set(tablePolicies.map((p) => p.command));
      if (SELECT_ONLY.has(table)) {
        // A restrictive policy only narrows access, so the permissive set
        // alone decides which commands the application role may run.
        expect(
          new Set(
            tablePolicies
              .filter((policy) => policy.permissive)
              .map((policy) => policy.command),
          ),
        ).toEqual(new Set(["r"]));
      } else if (INSERT_ONLY.has(table)) {
        expect(cmds).toEqual(new Set(["a"]));
      } else {
        expect(cmds).toContain("a"); // INSERT
        expect(cmds).toContain("r"); // SELECT
        if (!APPEND_ONLY.has(table)) {
          expect(cmds).toContain("w"); // UPDATE
          expect(cmds).toContain("d"); // DELETE
        }
      }
      if (APPEND_ONLY.has(table)) {
        // No policy admits a change or a deletion; the grants, which name
        // neither, are read from the migrations (rls-table-grants.test.ts).
        const admitted = tablePolicies
          .filter((policy) => policy.permissive)
          .map((policy) => policy.command);
        expect({ table, admitted: new Set(admitted) }).toEqual({
          table,
          admitted: new Set(["a", "r"]),
        });
        continue;
      }

      // Verify expressions reference the correct column
      // AND the correct session variable
      for (const pol of tablePolicies) {
        const expr = pol.command === "a" ? pol.check_expr : pol.using_expr;
        if (!pol.permissive) {
          expect(restrictivePolicyViolation(pol)).toBeUndefined();
          continue;
        }
        if (table === "invoices") {
          expect(isInvoiceAccessPredicate(expr)).toBe(true);
          continue;
        }
        expect(expr).toContain("workspace_id");
        expect(expr).toContain(SETTING_WORKSPACE_IDS);
        if (NAMED_WORKSPACES_TABLES.has(table)) {
          expect(expr).toBe(NAMED_WORKSPACES_PREDICATE);
        } else {
          expect(expr).toContain(WORKSPACE_ACCESS_VIEW_NAME);
        }
        expect(expr).not.toContain("stella_workspace_is_authorized");
      }
    }
  });

  test("rate and billing code tables admit a row without a matter only through its organization", async () => {
    const policies = await fetchStellaPolicies(testDb);
    for (const table of MATTER_OR_ORGANIZATION_TABLES) {
      const permissive = policies.filter(
        (p) => p.table_name === table && p.permissive,
      );
      for (const pol of policies.filter(
        (p) => p.table_name === table && !p.permissive,
      )) {
        expect(restrictivePolicyViolation(pol)).toBeUndefined();
      }
      for (const command of ["r", "a", "w", "d"]) {
        const expressions = permissive
          .filter((p) => p.command === command)
          .map((p) => (command === "a" ? p.check_expr : p.using_expr) ?? "");
        // Each command admits matter rows through the matter policies and
        // unowned rows through the organization (or owning table) policy.
        expect(expressions.some(isWorkspacePolicyExpression)).toBe(true);
        expect(
          expressions.some((expr) => isUnownedRowPolicyExpression(table, expr)),
        ).toBe(true);
        expect(
          expressions.filter(
            (expr) =>
              !isWorkspacePolicyExpression(expr) &&
              !isUnownedRowPolicyExpression(table, expr),
          ),
        ).toEqual([]);
      }
    }
  });

  test("comment tables admit a row without a matter only through its chat", async () => {
    const policies = await fetchStellaPolicies(testDb);
    for (const table of MATTER_OR_THREAD_TABLES) {
      const own = policies.filter((p) => p.table_name === table);
      for (const pol of own.filter((p) => !p.permissive)) {
        expect(restrictivePolicyViolation(pol)).toBeUndefined();
      }
      for (const command of ["r", "a", "w", "d"]) {
        const expressions = own
          .filter((p) => p.permissive && p.command === command)
          .map((p) => (command === "a" ? p.check_expr : p.using_expr) ?? "");
        const [inChat, others] = [
          expressions.filter((expr) =>
            isThreadRowPolicyExpression(table, expr),
          ),
          expressions.filter(
            (expr) => !isThreadRowPolicyExpression(table, expr),
          ),
        ];
        expect(inChat).toHaveLength(1);
        expect(others.length).toBeGreaterThan(0);
        expect(others.every(isWorkspacePolicyExpression)).toBe(true);
      }
    }
  });

  // A table that persists an organization discriminator alongside its
  // workspace must pin both in every permissive policy, whichever helper it
  // uses. Pinning the workspace alone would let a row whose organization_id
  // came from another tenant be reached through a legitimate workspace
  // authorization. The schema side of this invariant is guarded by the
  // workspace-only-rls-on-org-tables ratchet metric; this asserts the live
  // catalog agrees, which is what actually enforces it. Deliberately without
  // an exemption set: a dual-column table that cannot pin both is a design
  // question, not a waiver.
  test("every table with workspace_id and organization_id pins both scopes", async () => {
    const scoped = await fetchScopedTables(testDb);
    const policies = await fetchStellaPolicies(testDb);

    const byScope = new Map<string, Set<string>>();
    for (const { table_name, scope } of scoped) {
      const scopes = byScope.get(table_name) ?? new Set<string>();
      scopes.add(scope);
      byScope.set(table_name, scopes);
    }

    const dualScopeTables = [...byScope.entries()]
      .filter(
        ([, scopes]) => scopes.has("workspace") && scopes.has("organization"),
      )
      .map(([table]) => table);

    // The class exists: an empty list would make every assertion below vacuous.
    expect(dualScopeTables.length).toBeGreaterThan(0);

    const unpinned: string[] = [];
    for (const table of dualScopeTables) {
      for (const pol of policies.filter((p) => p.table_name === table)) {
        if (!pol.permissive) {
          continue;
        }
        const expr = pol.command === "a" ? pol.check_expr : pol.using_expr;
        if (
          !isInvoiceAccessPredicate(table === "invoices" ? expr : null) &&
          (expr === null ||
            !expr.includes("organization_id") ||
            !expr.includes(SETTING_ORGANIZATION_ID))
        ) {
          unpinned.push(`${table}.${pol.policy_name}`);
        }
      }
    }

    expect(unpinned).toEqual([]);
  });

  // The policy test above states the tenant pair as an authorization rule.
  // This one states it as a storage rule: a row whose organization_id does not
  // belong to its workspace_id cannot be written at all, whatever policy or
  // handler produced it. Only three tables carried the reference before, so
  // "the pattern exists somewhere" was not the same as "the class is closed".
  //
  // Exemptions are properties of the table, not waivers, and the assertions
  // below run in both directions so one cannot outlive its reason.
  const TENANT_PAIR_EXEMPT = new Map<string, string>([
    [
      "audit_logs",
      "matter deletion records the DELETE event after removing the workspace row, so any reference to workspaces would abort it",
    ],
    [
      "chat_kept_queued_messages",
      "record of an ended message: the insert policy binds both columns to its chat, which references the pair, and the chat takes the row with it; a chat moved to another matter keeps the record, which must not hold back the first matter's deletion",
    ],
    [
      "buffer_object_cleanup_intents",
      "storage-erasure outbox: references no ancestor so cleanup survives owner deletion (apps/api/src/db/schema/entities.test.ts)",
    ],
    [
      "entity_deletion_cleanup_requests",
      "storage-erasure outbox: references no ancestor so cleanup survives owner deletion (apps/api/src/db/schema/entities.test.ts)",
    ],
    [
      "matter_deletion_remainders",
      "work list of matters already deleted: its workspace_id names a row that is gone, so a reference could never hold",
    ],
    [
      "notifications",
      "awareness pointer whose nullable workspace_id is a deep link surviving matter deletion; the pair needs ON DELETE SET NULL (workspace_id), which drizzle cannot declare",
    ],
    [
      "usage_events",
      "metering ledger whose workspace_id is nullable attribution surviving matter deletion; the pair needs ON DELETE SET NULL (workspace_id), which drizzle cannot declare",
    ],
    [
      "document_reference_counters",
      "reference registry whose workspace_id is the nullable owning matter, retained as NULL after matter deletion so the reference stays retired; the pair needs ON DELETE SET NULL (workspace_id), which drizzle cannot declare",
    ],
  ]);

  test("every table with workspace_id and organization_id references the pair", async () => {
    const scoped = await fetchScopedTables(testDb);
    const pairForeignKeys = await fetchWorkspaceTenantPairForeignKeys(testDb);

    const byScope = new Map<string, Set<string>>();
    for (const { table_name, scope } of scoped) {
      const scopes = byScope.get(table_name) ?? new Set<string>();
      scopes.add(scope);
      byScope.set(table_name, scopes);
    }

    const dualScopeTables = [...byScope.entries()]
      .filter(
        ([, scopes]) => scopes.has("workspace") && scopes.has("organization"),
      )
      .map(([table]) => table);

    // The class exists: an empty list would make every assertion below vacuous.
    expect(dualScopeTables.length).toBeGreaterThan(0);

    const referencing = new Map(
      pairForeignKeys.map((foreignKey) => [foreignKey.table_name, foreignKey]),
    );

    expect(
      dualScopeTables
        .filter((table) => !TENANT_PAIR_EXEMPT.has(table))
        .filter((table) => !referencing.has(table))
        .toSorted(),
    ).toEqual([]);

    // A constraint left NOT VALID enforces new writes only, so a forgotten
    // VALIDATE migration would leave the existing rows unchecked forever.
    expect(
      pairForeignKeys
        .filter(({ validated }) => !validated)
        .map(({ constraint_name }) => constraint_name)
        .toSorted(),
    ).toEqual([]);

    // Stale exemptions fail too: a table that lost one of the two columns, or
    // that has since taken the reference, no longer needs an entry.
    expect(
      [...TENANT_PAIR_EXEMPT.keys()]
        .filter(
          (table) => !dualScopeTables.includes(table) || referencing.has(table),
        )
        .toSorted(),
    ).toEqual([]);
  });

  test("operator observations deny every request-role operation", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const privileges = await fetchStellaTablePrivileges(testDb);
    for (const table of ["action_cost_records", "action_cost_calls"]) {
      const tablePolicies = policies.filter(
        (policy) => policy.table_name === table,
      );
      expect(tablePolicies).toHaveLength(1);
      const policy = tablePolicies.at(0);
      expect(policy?.command).toBe("*");
      expect(policy?.using_expr).toBe("false");
      expect(policy?.check_expr).toBe("false");
      expect(privilegesForTable(privileges, table)).toEqual([]);
    }
  });

  test.each(["chat_content_v3_backfill_receipts", "agent_skill_law_jobs"])(
    "%s admits only the owning role",
    async (table) => {
      const result = await testDb.execute<{
        command: string;
        permissive: boolean;
        roles: string;
        using_expr: string | null;
        check_expr: string | null;
      }>(sql`
      SELECT p.polcmd AS command,
             p.polpermissive AS permissive,
             p.polroles::text AS roles,
             pg_get_expr(p.polqual, p.polrelid) AS using_expr,
             pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
      FROM pg_policy p
      WHERE p.polrelid = ${table}::regclass
    `);
      expect(result.rows).toHaveLength(1);
      const policy = result.rows.at(0);
      expect(policy).toMatchObject({
        command: "*",
        permissive: true,
        roles: "{0}",
      });
      // Both sides compare the session role with the table's owner, nothing else.
      const ownerOnly = `(CURRENT_USER = ( SELECT pg_get_userbyid(pg_class.relowner) AS pg_get_userbyid
   FROM pg_class
  WHERE (pg_class.oid = ('${table}'::regclass)::oid)))`;
      expect(policy?.using_expr).toBe(ownerOnly);
      expect(policy?.check_expr).toBe(ownerOnly);
      expect(
        privilegesForTable(await fetchStellaTablePrivileges(testDb), table),
      ).toEqual([]);
    },
  );

  test("every table with organization_id (org-only) has org policies", async () => {
    const scoped = await fetchScopedTables(testDb);
    const policies = await fetchStellaPolicies(testDb);

    const wsTableNames = new Set(
      scoped.filter((t) => t.scope === "workspace").map((t) => t.table_name),
    );

    const orgOnlyTables = scoped
      .filter((t) => t.scope === "organization")
      .map((t) => t.table_name)
      .filter((t) => !wsTableNames.has(t))
      .filter((t) => !EXEMPT.has(t))
      // workspaces has custom policies, not org policies
      .filter((t) => t !== "workspaces");

    for (const table of orgOnlyTables) {
      const tablePolicies = policies.filter((p) => p.table_name === table);
      const cmds = new Set(tablePolicies.map((p) => p.command));
      if (table === "agent_skill_citations") {
        expect(cmds).toEqual(new Set(["r", "a", "d"]));
        expect(
          privilegesForTable(await fetchStellaTablePrivileges(testDb), table),
        ).toEqual(["DELETE", "INSERT", "SELECT"]);
        continue;
      }
      if (SELECT_ONLY.has(table)) {
        // A restrictive policy only narrows access, so the permissive set
        // alone decides which commands the application role may run.
        expect(
          new Set(
            tablePolicies
              .filter((policy) => policy.permissive)
              .map((policy) => policy.command),
          ),
        ).toEqual(new Set(["r"]));
      } else if (INSERT_ONLY.has(table)) {
        expect(cmds).toEqual(new Set(["a"]));
      } else if (table === "agent_skill_drafts") {
        // Publishing or discarding empties the draft; it leaves with its skill.
        expect(cmds).toEqual(new Set(["r", "a", "w"]));
        expect(
          privilegesForTable(await fetchStellaTablePrivileges(testDb), table),
        ).toEqual(["INSERT", "SELECT", "UPDATE"]);
      } else {
        expect(cmds).toContain("a");
        expect(cmds).toContain("r");
        expect(cmds).toContain("w");
        expect(cmds).toContain("d");
      }

      // Verify expressions reference the correct column
      // AND the correct session variable
      for (const pol of tablePolicies) {
        const expr = pol.command === "a" ? pol.check_expr : pol.using_expr;
        if (!pol.permissive) {
          expect(restrictivePolicyViolation(pol)).toBeUndefined();
          continue;
        }
        expect(expr).toContain("organization_id");
        expect(expr).toContain(SETTING_ORGANIZATION_ID);
      }
    }
  });

  test("outbound actions inherit thread scope and permit select, insert and update", async () => {
    const policies = (await fetchStellaPolicies(testDb)).filter(
      (policy) => policy.table_name === "outbound_actions",
    );
    expect(policies).toHaveLength(4);
    for (const policy of policies) {
      if (policy.command === "d") {
        expect(policy.permissive).toBe(false);
        expect(policy.using_expr).toBe("false");
        continue;
      }
      const expression =
        policy.command === "a" ? policy.check_expr : policy.using_expr;
      expect(expression).toContain("chat_threads");
      expect(expression).toContain("data_workspace_ids");
      expect(expression).toContain(SETTING_USER_ID);
      expect(expression).toContain(SETTING_ORGANIZATION_ID);
      expect(expression).toContain(WORKSPACE_ACCESS_VIEW_NAME);
    }
    expect(
      privilegesForTable(
        await fetchStellaTablePrivileges(testDb),
        "outbound_actions",
      ),
    ).toEqual(["INSERT", "SELECT", "UPDATE"]);
  });

  test("daily targets require the active organization and owner or organization management", async () => {
    const policies = (await fetchStellaPolicies(testDb)).filter(
      (policy) => policy.table_name === "time_daily_targets",
    );
    expect(policies).toHaveLength(1);
    const policy = policies.at(0);
    expect(policy?.command).toBe("*");
    for (const expression of [policy?.using_expr, policy?.check_expr]) {
      expect(expression).toContain(SETTING_ORGANIZATION_ID);
      expect(expression).toContain(SETTING_USER_ID);
      expect(expression).toContain("owner");
      expect(expression).toContain("admin");
    }
  });

  test("legal holds pin the organization and the request role never deletes one", async () => {
    const policies = (await fetchStellaPolicies(testDb)).filter(
      (policy) =>
        policy.table_name === "legal_holds" &&
        policy.policy_name !== "legal_holds_owner_access",
    );
    expect(policies.map(({ command }) => command).toSorted()).toEqual([
      "a",
      "r",
      "w",
    ]);
    for (const policy of policies) {
      const expr =
        policy.command === "a" ? policy.check_expr : policy.using_expr;
      expect(expr).toContain("organization_id");
      expect(expr).toContain(SETTING_ORGANIZATION_ID);
    }
    expect(
      privilegesForTable(
        await fetchStellaTablePrivileges(testDb),
        "legal_holds",
      ),
    ).not.toContain("DELETE");
  });

  test("chat tables have user + optional workspace policies", async () => {
    const policies = await fetchStellaPolicies(testDb);

    for (const table of ["chat_threads", "chat_messages"]) {
      const tablePolicies = policies.filter((p) => p.table_name === table);
      const cmds = new Set(tablePolicies.map((p) => p.command));
      expect(cmds).toContain("r");
      expect(cmds).toContain("a");
      expect(cmds).toContain("w");
      expect(cmds).toContain("d");

      for (const pol of tablePolicies) {
        const expr = pol.command === "a" ? pol.check_expr : pol.using_expr;
        expect(expr).toContain("user_id");
        expect(expr).toContain(SETTING_USER_ID);
        expect(expr).toContain("workspace_id IS NULL");
        expect(expr).toContain(SETTING_WORKSPACE_IDS);
        expect(expr).toContain(WORKSPACE_ACCESS_VIEW_NAME);
        expect(expr).not.toContain("stella_workspace_is_authorized");
      }
    }
  });

  // The org-only loop above proves the organization predicate; this proves the
  // recipient predicate the loop cannot see. A notification is addressed to one
  // person about one firm's activity, so losing either half is a leak: dropping
  // the user predicate exposes a colleague's mentions, dropping the
  // organization predicate leaks one firm's activity into another firm's
  // session for somebody who belongs to both.
  test("notifications pin both the recipient and the organization", async () => {
    const policies = await fetchStellaPolicies(testDb);
    // The feature fence only narrows these, and pins no person or firm itself.
    const tablePolicies = policies.filter(
      (p) =>
        p.table_name === "notifications" &&
        p.policy_name !== ENTITY_FEATURE_POLICY_NAME,
    );
    expect(new Set(tablePolicies.map((p) => p.command))).toEqual(
      new Set(["r", "a", "w", "d"]),
    );

    for (const policy of tablePolicies) {
      expect(policy.permissive).toBe(true);
      const expr =
        policy.command === "a" ? policy.check_expr : policy.using_expr;
      expect(expr).toContain("user_id");
      expect(expr).toContain(SETTING_USER_ID);
      expect(expr).toContain("organization_id");
      expect(expr).toContain(SETTING_ORGANIZATION_ID);
    }

    // UPDATE re-checks on write, so read-state bookkeeping cannot move a row
    // to another recipient or firm.
    const updatePolicy = tablePolicies.find((p) => p.command === "w");
    expect(updatePolicy?.check_expr).toContain(SETTING_USER_ID);
    expect(updatePolicy?.check_expr).toContain(SETTING_ORGANIZATION_ID);
  });

  test.each(["push_devices", "timer_activity_devices"])(
    "%s admit only the person who registered them",
    async (table) => {
      const tablePolicies = (await fetchStellaPolicies(testDb)).filter(
        (p) => p.table_name === table,
      );
      expect(new Set(tablePolicies.map((p) => p.command))).toEqual(
        new Set(["r", "a", "w", "d"]),
      );
      for (const policy of tablePolicies) {
        expect(policy.permissive).toBe(true);
        const expr =
          policy.command === "a" ? policy.check_expr : policy.using_expr;
        expect(expr).toContain("user_id");
        expect(expr).toContain(SETTING_USER_ID);
      }
    },
  );

  test("user_files policies derive full scope from the owning thread", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const tablePolicies = policies.filter((p) => p.table_name === "user_files");
    const cmds = new Set(tablePolicies.map((p) => p.command));
    expect(cmds).toContain("r");
    expect(cmds).toContain("a");
    expect(cmds).toContain("w");
    expect(cmds).toContain("d");

    for (const policy of tablePolicies) {
      const expressions = [
        policy.command === "a" ? policy.check_expr : policy.using_expr,
      ];
      if (policy.command === "w") {
        expressions.push(policy.check_expr);
      }

      for (const expression of expressions) {
        expect(expression).toContain("user_id");
        expect(expression).toContain("user_files.thread_id");
        expect(expression).toContain("chat_threads");
        expect(expression).toContain(SETTING_USER_ID);
        expect(expression).toContain(SETTING_ORGANIZATION_ID);
        expect(expression).toContain(SETTING_WORKSPACE_IDS);
        expect(expression).toContain(WORKSPACE_ACCESS_VIEW_NAME);
        expect(expression).toContain("data_workspace_ids");
      }
    }
  });

  test("audit_logs is append-only: UPDATE and DELETE are denied for stella", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const auditPolicies = policies.filter((p) => p.table_name === "audit_logs");

    // SELECT + INSERT are the only operations the audit trail exposes.
    expect(auditPolicies.filter((p) => p.command === "r")).toHaveLength(1);
    expect(auditPolicies.filter((p) => p.command === "a")).toHaveLength(1);

    // UPDATE / DELETE are locked by RESTRICTIVE `false` policies. A
    // RESTRICTIVE policy is AND-ed with every permissive one, so a
    // later migration that adds a permissive UPDATE/DELETE policy
    // cannot silently unlock mutation of the audit trail.
    for (const command of ["w", "d"] as const) {
      const denyPolicies = auditPolicies.filter((p) => p.command === command);
      expect(denyPolicies).toHaveLength(1);
      const denyPolicy = denyPolicies.at(0);
      expect(denyPolicy?.permissive).toBe(false);
      expect(denyPolicy?.using_expr).toBe("false");
    }
  });

  test("extraction run history is read-only for stella", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const runPolicies = policies.filter(
      (policy) => policy.table_name === "extraction_runs",
    );
    const selectPolicy = runPolicies.find(
      (policy) => policy.policy_name === "extraction_runs_workspace_select",
    );

    expect(selectPolicy?.command).toBe("r");
    expect(selectPolicy?.using_expr).toContain("workspace_id");
    expect(selectPolicy?.using_expr).toContain(SETTING_WORKSPACE_IDS);
    expect(selectPolicy?.using_expr).toContain("organization_id");
    expect(selectPolicy?.using_expr).toContain(SETTING_ORGANIZATION_ID);

    for (const [policyName, command, expression] of [
      ["extraction_runs_no_insert", "a", "check_expr"],
      ["extraction_runs_no_update", "w", "using_expr"],
      ["extraction_runs_no_delete", "d", "using_expr"],
    ] as const) {
      const denyPolicy = runPolicies.find(
        (policy) => policy.policy_name === policyName,
      );
      expect(denyPolicy?.command).toBe(command);
      expect(denyPolicy?.permissive).toBe(false);
      expect(denyPolicy?.[expression]).toBe("false");
    }
  });

  test("ai_memories applies the same scope to reads and permanent deletion", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const tablePolicies = policies.filter(
      (p) => p.table_name === "ai_memories",
    );
    const cmds = new Set(tablePolicies.map((p) => p.command));

    // SELECT / INSERT / UPDATE are permissive and scope-aware: a row is
    // visible only to its firm (organization), its owning user, or a
    // session-accessible matter, and matter-derived rows are gated by the
    // source_data_workspace_ids subset check (the ethical wall).
    expect(cmds).toContain("r");
    expect(cmds).toContain("a");
    expect(cmds).toContain("w");
    for (const command of ["r", "a", "w", "d"] as const) {
      const policy = tablePolicies.find((p) => p.command === command);
      expect(policy?.permissive).toBe(true);
      const expr = command === "a" ? policy?.check_expr : policy?.using_expr;
      expect(expr).toContain("organization_id");
      expect(expr).toContain(SETTING_ORGANIZATION_ID);
      expect(expr).toContain("user_id");
      expect(expr).toContain(SETTING_USER_ID);
      expect(expr).toContain("workspace_id");
      expect(expr).toContain(SETTING_WORKSPACE_IDS);
      expect(expr).toContain("source_data_workspace_ids");
    }

    const selectPolicy = tablePolicies.find((p) => p.command === "r");
    const deletePolicies = tablePolicies.filter((p) => p.command === "d");
    expect(deletePolicies).toHaveLength(1);
    expect(deletePolicies.at(0)?.using_expr).toBe(selectPolicy?.using_expr);
  });

  test("docx_suggestions carries the contributing-matter subset check", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const tablePolicies = policies.filter(
      (p) => p.table_name === "docx_suggestions",
    );

    // A suggestion is model output: it can restate content the originating
    // thread pulled from another matter, so every command applies the same
    // subset check the thread itself enforces on top of the matter scope.
    for (const command of ["r", "a", "w", "d"] as const) {
      const policy = tablePolicies.find((p) => p.command === command);
      expect(policy?.permissive).toBe(true);
      const expr = command === "a" ? policy?.check_expr : policy?.using_expr;
      expect(expr).toContain("workspace_id");
      expect(expr).toContain(SETTING_WORKSPACE_IDS);
      expect(expr).toContain("source_data_workspace_ids");
    }
  });

  test("global timers pin the owner and organization and require current membership", async () => {
    const policies = await fetchStellaPolicies(testDb);
    for (const table of ["time_timers", "time_timer_confirmations"]) {
      const tablePolicies = policies.filter(
        (policy) => policy.table_name === table,
      );
      const ownerPolicies = tablePolicies.filter(
        (policy) => policy.permissive && policy.policy_name.startsWith("user_"),
      );
      expect(
        ownerPolicies.map((policy) => policy.policy_name).toSorted(),
      ).toEqual(["user_delete", "user_insert", "user_select", "user_update"]);
      for (const [name, command] of [
        ["user_select", "r"],
        ["user_insert", "a"],
        ["user_update", "w"],
        ["user_delete", "d"],
      ] as const) {
        const policy = ownerPolicies.find(
          (candidate) => candidate.policy_name === name,
        );
        expect(policy?.command).toBe(command);
        const expressions = [];
        if (command !== "a") {
          expressions.push(policy?.using_expr);
        }
        if (command === "a" || command === "w") {
          expressions.push(policy?.check_expr);
        }
        for (const expression of expressions) {
          expect(expression).toContain("user_id");
          expect(expression).toContain(SETTING_USER_ID);
          expect(expression).toContain("organization_id");
          expect(expression).toContain(SETTING_ORGANIZATION_ID);
          expect(expression).not.toContain(SETTING_WORKSPACE_IDS);
        }
      }
      const adminCommands =
        table === "time_timers"
          ? ([
              ["organization_admin_select", "r"],
              ["organization_admin_delete", "d"],
            ] as const)
          : ([
              ["organization_admin_select", "r"],
              ["organization_admin_insert", "a"],
            ] as const);
      expect(
        tablePolicies
          .filter((policy) => policy.permissive)
          .map((policy) => policy.policy_name)
          .toSorted(),
      ).toEqual(
        [
          ...ownerPolicies.map((policy) => policy.policy_name),
          ...adminCommands.map(([name]) => name),
        ].toSorted(),
      );
      for (const [name, command] of adminCommands) {
        const policy = tablePolicies.find(
          (candidate) => candidate.policy_name === name,
        );
        expect(policy?.permissive).toBe(true);
        expect(policy?.command).toBe(command);
        const expression =
          command === "a" ? policy?.check_expr : policy?.using_expr;
        const normalized = expression?.replaceAll('"', "");
        expect(normalized).toContain("organization_id");
        expect(normalized).toContain(SETTING_ORGANIZATION_ID);
        expect(normalized).toContain("member.user_id");
        expect(normalized).toContain(SETTING_USER_ID);
        expect(normalized).toContain("member.role");
        expect(normalized).toContain("'owner'");
        expect(normalized).toContain("'admin'");
        if (table === "time_timers") {
          expect(normalized).toMatch(
            /(?:time_timers\.)?state\s*=\s*'running'/u,
          );
        }
      }
      const restrictivePolicies = tablePolicies.filter(
        (policy) => !policy.permissive,
      );
      if (table === "time_timer_confirmations") {
        expect(restrictivePolicies).toEqual([]);
        continue;
      }
      expect(restrictivePolicies).toHaveLength(1);
      const membership = restrictivePolicies.at(0);
      expect(membership?.policy_name).toBe("current_member");
      expect(membership?.command).toBe("*");
      expect(membership?.using_expr).toBe(membership?.check_expr);
      for (const expression of [
        membership?.using_expr,
        membership?.check_expr,
      ]) {
        const normalized = expression?.replaceAll('"', "");
        expect(normalized).toContain("EXISTS");
        expect(normalized).toContain("AND");
        expect(normalized).toMatch(
          /member\.organization_id\s*=\s*\(?time_timers\.organization_id/u,
        );
        expect(normalized).toMatch(
          /member\.user_id\s*=\s*time_timers\.user_id/u,
        );
      }
    }
  });

  test("entry timer state projection grants member reads and truth-bound writes only", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const tablePolicies = policies.filter(
      (policy) => policy.table_name === "time_entry_timer_states",
    );
    expect(
      tablePolicies.map((policy) => policy.policy_name).toSorted(),
    ).toEqual(["member_select", "owner_admin_insert", "owner_admin_update"]);
    for (const [name, command] of [
      ["member_select", "r"],
      ["owner_admin_insert", "a"],
      ["owner_admin_update", "w"],
    ] as const) {
      const policy = tablePolicies.find(
        (candidate) => candidate.policy_name === name,
      );
      expect(policy?.command).toBe(command);
      expect(policy?.permissive).toBe(true);
      const expressions = [];
      if (command !== "a") {
        expressions.push(policy?.using_expr);
      }
      if (command !== "r") {
        expressions.push(policy?.check_expr);
      }
      for (const expression of expressions) {
        expect(expression).toContain("organization_id");
        expect(expression).toContain(SETTING_ORGANIZATION_ID);
        if (command !== "r") {
          expect(expression).toContain("member");
        }
        expect(expression).toContain(SETTING_USER_ID);
      }
      if (command === "r") {
        expect(policy?.using_expr).toContain("OR");
        expect(policy?.using_expr).toContain("time_entries");
        expect(policy?.using_expr).toContain("entry_id");
        continue;
      }
      expect(policy?.check_expr).toContain("time_timers");
      expect(policy?.check_expr).toContain("legacy_time_entry_id");
      expect(policy?.check_expr).toContain("'running'");
      expect(policy?.check_expr).toContain("'owner'");
      expect(policy?.check_expr).toContain("'admin'");
    }
    const grants = await fetchStellaTablePrivileges(testDb);
    expect(privilegesForTable(grants, "time_entry_timer_states")).toEqual([
      "INSERT",
      "SELECT",
      "UPDATE",
    ]);
  });

  test("admin timer ending requires a matching receipt and receipt creation requires a running timer", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const timerDelete = policies.find(
      (policy) =>
        policy.table_name === "time_timers" &&
        policy.policy_name === "organization_admin_delete",
    );
    expect(timerDelete?.using_expr).toContain("time_timer_confirmations");
    expect(timerDelete?.using_expr).toContain("timer_id");
    expect(timerDelete?.using_expr).toContain("organization_id");
    expect(timerDelete?.using_expr).toContain("user_id");
    expect(timerDelete?.using_expr).toContain("time_entry_id IS NOT NULL");
    const receiptInsert = policies.find(
      (policy) =>
        policy.table_name === "time_timer_confirmations" &&
        policy.policy_name === "organization_admin_insert",
    );
    expect(receiptInsert?.check_expr).toContain("time_timers");
    expect(receiptInsert?.check_expr).toContain("timer_id");
    expect(receiptInsert?.check_expr).toContain("organization_id");
    expect(receiptInsert?.check_expr).toContain("user_id");
    expect(receiptInsert?.check_expr).toContain("'running'");
  });

  test("usage governance tables expose only intended app-role access", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const tablePrivileges = await fetchStellaTablePrivileges(testDb);

    for (const table of [
      "usage_policies",
      "usage_entitlements",
      "usage_allocations",
      "usage_events",
      "usage_provider_webhook_events",
    ]) {
      expect(privilegesForTable(tablePrivileges, table)).toEqual([
        "DELETE",
        "INSERT",
        "SELECT",
        "UPDATE",
      ]);
    }

    const policyConfig = policies.find(
      (p) =>
        p.table_name === "usage_policies" &&
        p.policy_name === "usage_policies_select",
    );
    expect(policyConfig?.command).toBe("r");
    expect(policyConfig?.using_expr).toBe("true");
    expect(policyConfig?.check_expr).toBeNull();

    for (const table of ["usage_entitlements", "usage_allocations"]) {
      const selectPolicy = policies.find(
        (p) => p.table_name === table && p.policy_name === `${table}_select`,
      );
      expect(selectPolicy?.command).toBe("r");
      expect(selectPolicy?.using_expr).toContain("organization_id");
      expect(selectPolicy?.using_expr).toContain(SETTING_ORGANIZATION_ID);

      for (const [suffix, command, exprKey] of [
        ["no_insert", "a", "check_expr"],
        ["no_update", "w", "using_expr"],
        ["no_delete", "d", "using_expr"],
      ] as const) {
        const denyPolicy = policies.find(
          (p) =>
            p.table_name === table && p.policy_name === `${table}_${suffix}`,
        );
        expect(denyPolicy?.command).toBe(command);
        expect(denyPolicy?.permissive).toBe(false);
        expect(denyPolicy?.[exprKey]).toBe("false");
      }
    }

    const usageEventSelect = policies.find(
      (p) =>
        p.table_name === "usage_events" &&
        p.policy_name === "usage_events_select",
    );
    expect(usageEventSelect?.command).toBe("r");
    expect(usageEventSelect?.using_expr).toContain("organization_id");
    expect(usageEventSelect?.using_expr).toContain(SETTING_ORGANIZATION_ID);

    const usageEventInsert = policies.find(
      (p) =>
        p.table_name === "usage_events" &&
        p.policy_name === "usage_events_insert",
    );
    expect(usageEventInsert?.command).toBe("a");
    expect(usageEventInsert?.check_expr).toContain("organization_id");
    expect(usageEventInsert?.check_expr).toContain(SETTING_ORGANIZATION_ID);

    for (const [policyName, command] of [
      ["usage_events_no_update", "w"],
      ["usage_events_no_delete", "d"],
    ] as const) {
      const denyPolicy = policies.find(
        (p) => p.table_name === "usage_events" && p.policy_name === policyName,
      );
      expect(denyPolicy?.command).toBe(command);
      expect(denyPolicy?.permissive).toBe(false);
      expect(denyPolicy?.using_expr).toBe("false");
    }

    const webhookPolicy = policies.find(
      (p) =>
        p.table_name === "usage_provider_webhook_events" &&
        p.policy_name === "usage_provider_webhook_events_no_stella_access",
    );
    expect(webhookPolicy?.command).toBe("*");
    expect(webhookPolicy?.using_expr).toBe("false");
    expect(webhookPolicy?.check_expr).toBe("false");
  });

  test("auth and global case-law tables have explicit stella policy boundaries", async () => {
    const policies = await fetchStellaPolicies(testDb);
    const commandsFor = (table: string) =>
      policies
        .filter((p) => p.table_name === table)
        .map((p) => p.command)
        .toSorted();

    expect(commandsFor("user")).toEqual(["r"]);
    expect(commandsFor("organization")).toEqual(["r"]);
    expect(commandsFor("member")).toEqual(["r", "w"]);

    const memberUpdate = policies.find(
      (p) =>
        p.table_name === "member" &&
        p.policy_name === "auth_member_update_last_active_workspace",
    );
    expect(memberUpdate?.using_expr).toContain(SETTING_ORGANIZATION_ID);
    expect(memberUpdate?.check_expr).toContain(SETTING_ORGANIZATION_ID);

    for (const table of [
      "account",
      "invitation",
      "jwks",
      "oauth_access_token",
      "oauth_client",
      "oauth_grant_revocations",
      "service_oauth_clients",
      "mcp_web_handoff",
      "oauth_consent",
      "oauth_refresh_token",
      "organization_sso_policy",
      "organization_two_factor_policy",
      "organization_trusted_issuer",
      "organization_ai_client_policy",
      "organization_sso_domain",
      "organization_sso_pending_member",
      "scim_connection_binding",
      "scim_group",
      "scim_group_member",
      "scim_identity_tombstone",
      "scim_managed_connection",
      "scim_managed_connection_event",
      "scim_managed_credential",
      "scim_projection_grant",
      "scim_subject",
      "scim_user",
      "session",
      "sso_provider",
      "two_factor",
      "verification",
    ]) {
      const denyPolicy = policies.find(
        (p) =>
          p.table_name === table && p.policy_name === "auth_no_stella_access",
      );
      expect(denyPolicy?.command).toBe("*");
      expect(denyPolicy?.using_expr).toBe("false");
      expect(denyPolicy?.check_expr).toBe("false");
    }

    const tablePrivileges = await fetchStellaTablePrivileges(testDb);
    const userColumnPrivileges =
      await fetchStellaUserSelectColumnPrivileges(testDb);

    expect(privilegesForTable(tablePrivileges, "user")).toEqual([]);
    expect(
      userColumnPrivileges
        .filter((p) => p.table_name === "user" && p.privilege === "SELECT")
        .map((p) => p.column_name)
        .toSorted(),
    ).toEqual(AUTH_USER_STELLA_SELECT_COLUMN_NAMES.toSorted());

    for (const table of GLOBAL_CASE_LAW_TABLES) {
      const globalPolicy = policies.find(
        (p) =>
          p.table_name === table && p.policy_name === "case_law_global_access",
      );
      expect(globalPolicy?.command).toBe("r");
      expect(globalPolicy?.using_expr).toBe("true");
      expect(globalPolicy?.check_expr).toBeNull();
      expect(privilegesForTable(tablePrivileges, table)).toEqual(["SELECT"]);
    }
  });

  test("service client bindings retain owner-only RLS", async () => {
    const result = await testDb.execute<{
      rls_enabled: boolean;
      owner_using: string | null;
      owner_check: string | null;
    }>(sql`
      SELECT rel.relrowsecurity AS rls_enabled,
        pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) AS owner_using,
        pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) AS owner_check
      FROM pg_catalog.pg_class rel
      JOIN pg_catalog.pg_policy policy ON policy.polrelid = rel.oid
      WHERE rel.oid = 'public.service_oauth_clients'::regclass
        AND policy.polname = 'service_oauth_clients_owner_access'
    `);
    const policy = result.rows.at(0);
    expect(policy?.rls_enabled).toBe(true);
    expect(policy?.owner_using).toContain("CURRENT_USER");
    expect(policy?.owner_using).toContain("pg_get_userbyid");
    expect(policy?.owner_check).toBe(policy?.owner_using);
    const privileges = await fetchStellaTablePrivileges(testDb);
    expect(privilegesForTable(privileges, "service_oauth_clients")).toEqual([]);
  });

  test("doctrine reviews retain owner writes and ingestion reads and erasure", async () => {
    const policies = await fetchStellaIngestionPolicies(testDb);
    const ingestionPolicy = policies.find(
      (policy) =>
        policy.table_name === "case_law_citation_doctrine_reviews" &&
        policy.policy_name === "case_law_ingestion_access",
    );
    expect(ingestionPolicy?.command).toBe("*");
    expect(ingestionPolicy?.using_expr).toBe("true");
    expect(ingestionPolicy?.check_expr).toBe("true");
    const ingestionGrants = await fetchStellaIngestionTablePrivileges(testDb);
    expect(
      privilegesForTable(ingestionGrants, "case_law_citation_doctrine_reviews"),
    ).toEqual(["DELETE", "SELECT"]);
    const requestGrants = await fetchStellaTablePrivileges(testDb);
    expect(
      privilegesForTable(requestGrants, "case_law_citation_doctrine_reviews"),
    ).toEqual([]);
    const result = await testDb.execute<{
      rls_enabled: boolean;
      rls_forced: boolean;
      owner_using: string;
      owner_check: string;
    }>(sql`
      SELECT rel.relrowsecurity AS rls_enabled, rel.relforcerowsecurity AS rls_forced,
        pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) AS owner_using,
        pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) AS owner_check
      FROM pg_catalog.pg_class rel
      JOIN pg_catalog.pg_policy policy ON policy.polrelid = rel.oid
      WHERE rel.oid = 'public.case_law_citation_doctrine_reviews'::regclass
        AND policy.polname = 'citation_doctrine_reviews_owner_access'
    `);
    const policy = result.rows.at(0);
    expect(policy?.rls_enabled).toBe(true);
    expect(policy?.rls_forced).toBe(true);
    expect(policy?.owner_using).toContain("CURRENT_USER");
    expect(policy?.owner_using).toContain("pg_get_userbyid");
    expect(policy?.owner_check).toBe(policy?.owner_using);
  });

  test("web handoffs retain an owner-only RLS policy", async () => {
    const result = await testDb.execute<{
      rls_enabled: boolean;
      owner_using: string | null;
      owner_check: string | null;
    }>(sql`
      SELECT rel.relrowsecurity AS rls_enabled,
        pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) AS owner_using,
        pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) AS owner_check
      FROM pg_catalog.pg_class rel
      JOIN pg_catalog.pg_policy policy ON policy.polrelid = rel.oid
      WHERE rel.oid = 'public.mcp_web_handoff'::regclass
        AND policy.polname = 'mcp_web_handoff_owner_access'
    `);
    const policy = result.rows.at(0);
    expect(policy?.rls_enabled).toBe(true);
    expect(policy?.owner_using).toContain("CURRENT_USER");
    expect(policy?.owner_using).toContain("pg_get_userbyid");
    expect(policy?.owner_check).toBe(policy?.owner_using);
  });

  test("case-law ingestion role has explicit narrow write boundaries", async () => {
    const policies = await fetchStellaIngestionPolicies(testDb);
    const tablePrivileges = await fetchStellaIngestionTablePrivileges(testDb);
    const columnPrivileges = await fetchStellaIngestionColumnPrivileges(testDb);

    for (const table of INGESTION_CASE_LAW_TABLES) {
      const ingestionPolicy = policies.find(
        (p) =>
          p.table_name === table &&
          p.policy_name === "case_law_ingestion_access",
      );
      expect(ingestionPolicy?.command).toBe("*");
      expect(ingestionPolicy?.using_expr).toBe("true");
      expect(ingestionPolicy?.check_expr).toBe("true");
    }

    for (const table of INGESTION_MUTABLE_CASE_LAW_TABLES) {
      expect(privilegesForTable(tablePrivileges, table)).toEqual([
        "DELETE",
        "INSERT",
        "SELECT",
        "UPDATE",
      ]);
    }

    expect(privilegesForTable(tablePrivileges, "case_law_sources")).toEqual([
      "SELECT",
    ]);
    expect(
      columnPrivileges
        .filter((p) => p.table_name === "case_law_sources")
        .map((p) => p.column_name)
        .toSorted(),
      // Derived, not restated: this list is the one the harness grants from,
      // which `pglite-role-grants.test.ts` holds equal to the committed
      // migrations column by column. A third hand-kept copy here would drift
      // from both, which is what let `stored_total` ship with no writer.
    ).toEqual([...CASE_LAW_SOURCE_INGESTION_UPDATE_COLUMNS].toSorted());

    // Append-only audit trail: ingestion may read and append, never
    // mutate or delete prior rows.
    expect(privilegesForTable(tablePrivileges, "case_law_index_jobs")).toEqual([
      "INSERT",
      "SELECT",
    ]);

    // Legislation mirrors case law: config source (column writes only) +
    // append-only audit trail.
    expect(privilegesForTable(tablePrivileges, "legislation_sources")).toEqual([
      "SELECT",
    ]);
    expect(
      columnPrivileges
        .filter((p) => p.table_name === "legislation_sources")
        .map((p) => p.column_name)
        .toSorted(),
    ).toEqual([
      "enabled",
      "last_sync_at",
      "observation_order",
      "sync_cursor",
      "updated_at",
    ]);
    expect(
      privilegesForTable(tablePrivileges, "legislation_index_jobs"),
    ).toEqual(["INSERT", "SELECT"]);
  });
});
