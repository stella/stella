import { describe, expect, test } from "bun:test";

import { ALL_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";

/**
 * Every id a tool accepts is either a UUID this codebase mints or one of the
 * few identifiers that are deliberately not. The first kind reaches SQL as a
 * `uuid` column, so an unvalidated one fails in Postgres (22P02) and surfaces
 * as `internal_error` with a captured DrizzleQueryError, instead of the
 * `validation_error` naming the field that the caller can act on. Declaring
 * the format also tells a client what shape to send before it sends it.
 *
 * This walks the advertised input schema of every registered tool -- the same
 * definitions `tools/list` serializes -- and requires a uuid check on every
 * property named `id` or ending in `_id`. For a `defineValibotMcpTool` tool
 * the advertised schema is projected from the `v.strictObject` its handler
 * parses, so the assertion binds the runtime validator, not a mirror of it.
 */
const NON_UUID_ID_INPUTS: Record<string, string> = {
  "set_field_value.expected_field_id":
    "A field UUID or the literal empty for an unset cell, compared under lock.",
  // Both values are contact JSON metadata, never foreign keys or uuid columns.
  "save_contact.metadata.data_boxes[].id":
    "external seven-character data box identifier",
  "save_contact.metadata.custom_fields[].id":
    "caller-defined custom field key in JSON metadata",
  "save_contact.tax_id": "national tax identifier stored as text",
  "save_contact.vat_id": "national VAT identifier stored as text",
  "save_contact.originating_attorney_id": "better-auth user id (text column)",
  "save_contact.responsible_attorney_id": "better-auth user id (text column)",
  "save_contact.external.id":
    "opaque source-system record identifier stored in a text column, not a stella uuid",
  // Auth-provider (better-auth) user ids are alphanumeric text, and the
  // columns that hold them are `text`/`varchar`, never `uuid`.
  "list_time_entries.user_id": "better-auth user id (text column)",
  "resolve_rate.user_id": "better-auth user id (text column)",
  "save_task.remove_assignee_user_id": "better-auth user id (text column)",
  "list_audit_log.user_id": "better-auth user id (text column)",
  "add_matter_member.user_id": "better-auth user id (text column)",
  "remove_matter_member.user_id": "better-auth user id (text column)",
  // The audit log records one text `resource_id` for every resource type it
  // audits, including the text user ids above.
  "list_audit_log.resource_id":
    "audit-log resource id of any type (text column)",
  // An IANA time zone name (`Europe/Prague`), not an id this codebase mints.
  "save_time_entry.timezone_id": "IANA time zone name",
  // External statute-corpus identifiers, fetched over HTTP and never stored:
  // already shape-checked by their own regexes (e.g. `BOE-A-1889-4763`).
  "search_boe_legislation.law_id": "external statute corpus identifier",
  "search_boe_legislation.block_id": "external statute text-block identifier",
  "reformat_into_template_download.role_decisions[].block_id":
    "House-style paragraph handles are local to the document.",
  "reformat_into_template.role_decisions[].block_id":
    "formatter paragraph id from a returned role question",
  // National business and tax IDs sent to a public register, never to SQL;
  // their checksums are validated before the request.
  "check_counterparty.subject.company_id": "national business identifier",
  "check_counterparty.subject.tax_id": "national tax identifier",
  // A host-assigned reference from the MCP client's file payload, used only
  // as a display-name fallback.
  "upload_document_version.file.file_id": "host-assigned client file reference",
  "create_template.file.file_id": "host-assigned client file reference",
  // The OpenAI-compatible id vocabulary (`compat-ids.ts`): a bare UUID for a
  // matter document, `decision:<uuid>`, or `statute:<eli>`. The advertised
  // `pattern` is the same grammar the reader tests, and the reader runs before
  // anything reaches SQL, so a malformed id is still a validation issue.
  "fetch.id": "OpenAI-compatible compat id, not a bare uuid",
  // The caller's own name for an operation, echoed back in the result and
  // stored as text with the suggestion it makes.
  "suggest_changes.operations[].id": "caller-supplied operation name",
  // The request id from a failed call's error envelope: an opaque log key the
  // reader shape-checks and stores inside the report's jsonb context. It never
  // reaches a uuid column.
  "prepare_feedback.context.request_id": "opaque request log key, not a uuid",
  "submit_feedback.context.request_id": "opaque request log key, not a uuid",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isIdProperty = (name: string): boolean =>
  name === "id" || name.endsWith("_id");

/**
 * True when a property schema constrains its string to a UUID. A nullable or
 * unioned id (`anyOf: [{ format: "uuid" }, { type: "null" }]`) counts only if
 * every branch that can hold a string is itself uuid-constrained, so one
 * unconstrained branch cannot smuggle a raw string through.
 */
const declaresUuid = (schema: unknown): boolean => {
  if (!isRecord(schema)) {
    return false;
  }
  if (schema["format"] === "uuid") {
    return true;
  }
  for (const keyword of ["anyOf", "allOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches) || branches.length === 0) {
      continue;
    }
    const stringBranches = branches.filter(
      (branch) => !(isRecord(branch) && branch["type"] === "null"),
    );
    if (
      stringBranches.length > 0 &&
      stringBranches.every((branch) => declaresUuid(branch))
    ) {
      return true;
    }
  }
  return false;
};

/** Every id-named property in an advertised schema, at any nesting depth. */
const collectIdProperties = (
  schema: unknown,
  path: string,
  found: { path: string; schema: unknown }[],
): void => {
  if (!isRecord(schema)) {
    return;
  }
  if (isRecord(schema["properties"])) {
    for (const [key, property] of Object.entries(schema["properties"])) {
      const propertyPath = `${path}.${key}`;
      if (isIdProperty(key)) {
        found.push({ path: propertyPath, schema: property });
      }
      collectIdProperties(property, propertyPath, found);
    }
  }
  collectIdProperties(schema["items"], `${path}[]`, found);
  for (const keyword of ["anyOf", "allOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) {
      continue;
    }
    for (const branch of branches) {
      collectIdProperties(branch, path, found);
    }
  }
};

const idProperties = ALL_MCP_TOOL_DEFINITIONS.flatMap((tool) => {
  const found: { path: string; schema: unknown }[] = [];
  collectIdProperties(tool.inputSchema, tool.name, found);
  return found;
});

describe("MCP id inputs are validated as UUIDs", () => {
  test("every id input either validates as a uuid or is a declared exception", () => {
    const unvalidated = idProperties
      .filter(
        ({ path, schema }) =>
          NON_UUID_ID_INPUTS[path] === undefined && !declaresUuid(schema),
      )
      .map(({ path }) => path);

    expect(
      unvalidated,
      `These id inputs reach SQL without a uuid check, so a malformed value fails as a Postgres cast error reported as internal_error: ${unvalidated.join(", ")}. Declare each with uuidInputSchema(...) from tool-utils, or add it to NON_UUID_ID_INPUTS with the reason it is not a uuid.`,
    ).toEqual([]);
  });

  test("no declared exception outlives the input it exempts", () => {
    const advertised = new Set(idProperties.map(({ path }) => path));
    const stale = Object.keys(NON_UUID_ID_INPUTS).filter(
      (path) => !advertised.has(path),
    );

    expect(
      stale,
      `These NON_UUID_ID_INPUTS entries name inputs the registry no longer advertises: ${stale.join(", ")}. Remove them so the exception list cannot outlive its reason.`,
    ).toEqual([]);
  });

  test("the registry advertises id inputs at all", () => {
    // Guards the walk itself: a projection change that stopped exposing
    // properties would make both checks above pass vacuously.
    expect(idProperties.length).toBeGreaterThan(30);
  });
});
