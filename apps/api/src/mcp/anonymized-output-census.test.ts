import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import type * as v from "valibot";

import {
  CHAT_PROJECTION_METADATA_KEY,
  getProjectionBranchSource,
} from "@/api/lib/chat/projection-fields";
import { isRecord } from "@/api/lib/type-guards";
import {
  ANONYMIZED_MCP_TOOL_DEFINITIONS,
  getStaticMcpToolOutputContract,
} from "@/api/mcp/static-tool-definitions";

/**
 * Every place an answer of the anonymized surface can hold free text, read
 * from the tools' own output schemas. Each one is masked (the tool declares
 * it), left out or rewritten by the tool, an id or public link by its schema,
 * or named below with the reason it is harmless. Anything else fails here, so
 * a new field, and a field whose shape the schema leaves open, needs a
 * decision before it ships.
 */

/** Settled by the tool's `redactInAnonymized`, not by the anonymizer. */
const REDACTED: Readonly<Record<string, readonly string[]>> = {
  read_document: [
    "fields[].content.image",
    "fields[].content.url",
    "version.fields[].content.image",
    "version.fields[].content.url",
  ],
  read_contact: ["external.source", "external.id", "nationalityCodes[]"],
  list_invoices: [
    "invoices[].detail.buyerRegistrationId",
    "invoices[].detail.buyerVatId",
    "invoices[].detail.buyerAddressLine1",
    "invoices[].detail.buyerAddressLine2",
    "invoices[].detail.buyerCity",
    "invoices[].detail.buyerPostalCode",
  ],
};

const CLOSED_SET = "one of a fixed list of words stella defines";
const FORMAT = "a language, currency, colour or media type code";
const FIXED_SENTENCE = "a sentence stella wrote, the same for every caller";
const OPAQUE = "an opaque id, position or digest stella computed";
const OWN_NUMBER = "a number or amount, or the firm's own invoice numbering";
const PUBLIC_LAW = "published law, or a link to stella itself";
const SHARED_SOURCE = "the same object as `fields[].source`, masked there";

/** A leaf with one of these names is a point in time wherever it appears. */
const TIME_LEAF =
  /(?:^|\.)(?:[a-z]\w*(?:At|Date)|dateWorked|dateIncurred|currentPeriod(?:Start|End))$/u;
const CURSOR_LEAF = /(?:^|\.)(?:next(?:\w*)Cursor)$/u;

const HARMLESS: Readonly<
  Record<string, Readonly<Partial<Record<string, readonly string[]>>>>
> = {
  search: {
    [OPAQUE]: ["results[].id"],
    [PUBLIC_LAW]: [
      "results[].url",
      "results[].source_url",
      "results[].reference.caseNumber",
    ],
    [FIXED_SENTENCE]: [
      "paginationOutcome.hint",
      "jurisdictionsNotSearched.hint",
    ],
  },
  fetch: {
    [OPAQUE]: ["id", "metadata.workspaceId"],
    [PUBLIC_LAW]: ["url", "source_url", "reference.caseNumber"],
  },
  list_matters: {
    [CLOSED_SET]: [
      "matters[].status",
      "matters[].detail.overview.recentEntities[].kind",
      "matters[].detail.overview.recentEntities[].status",
      "matters[].detail.overview.recentEntities[].priority",
      "matters[].detail.overview.recentEntities[].listItemType",
      "matters[].detail.contacts[].role",
      "matters[].detail.contacts[].type",
    ],
    [FORMAT]: ["matters[].detail.overview.recentEntities[].mimeType"],
    [OPAQUE]: [
      "matters[].detail.overview.recentEntities[].fieldId",
      "matters[].detail.overview.recentEntities[].propertyId",
      "matters[].detail.overview.recentEntities[].pdfFileId",
    ],
    [FIXED_SENTENCE]: ["nextStep"],
  },
  read_contact: {
    [CLOSED_SET]: ["type", "emails[].type", "phones[].type"],
  },
  list_templates: {
    [CLOSED_SET]: [
      "templates[].detail.fields[].input_type",
      "templates[].detail.fields[].source.type",
      "templates[].detail.fields[].source.field",
      "templates[].detail.fields[].source.role",
      "templates[].detail.fields[].source.ref",
      "templates[].detail.fields[].source.registry",
      "templates[].detail.fields[].date_format.style",
      "templates[].detail.configure.fields[].input_type",
    ],
    [FORMAT]: ["templates[].detail.fields[].date_format.locale"],
    [SHARED_SOURCE]: [
      "templates[].detail.configure.fields[].source.type",
      "templates[].detail.configure.fields[].source.field",
      "templates[].detail.configure.fields[].source.role",
      "templates[].detail.configure.fields[].source.ref",
      "templates[].detail.configure.fields[].source.prompt",
      "templates[].detail.configure.fields[].source.registry",
      "templates[].detail.configure.fields[].source.formats[].key",
      "templates[].detail.configure.fields[].source.formats[].template",
      "templates[].detail.configure.fields[].source.expression",
    ],
    "never set: the skeleton leaves the label to `fields[]`": [
      "templates[].detail.configure.fields[].label",
    ],
  },
  preview_template_conditions: {
    "the name of the AI model that decided": ["model"],
  },
  list_documents: { [CLOSED_SET]: ["documents[].kind"] },
  read_document: {
    [CLOSED_SET]: ["kind"],
    [FORMAT]: [
      "fields[].content.mimeType",
      "fields[].content.currency",
      "version.fields[].content.mimeType",
      "version.fields[].content.currency",
    ],
    [OPAQUE]: [
      "fields[].content.id",
      "fields[].content.sha256Hex",
      "fields[].content.pdfFileId",
      "version.fields[].content.id",
      "version.fields[].content.sha256Hex",
      "version.fields[].content.pdfFileId",
      "contentState.remediation.arguments",
    ],
    [FIXED_SENTENCE]: [
      "contentState.remediation.instruction",
      "contentState.reason",
      "searchIndexState.reason",
    ],
  },
  list_properties: {
    [CLOSED_SET]: ["properties[].valueType", "properties[].status"],
  },
  list_tasks: {
    [CLOSED_SET]: [
      "tasks[].status",
      "tasks[].priority",
      "tasks[].itemType",
      "tasks[].detail.status",
      "tasks[].detail.priority",
      "tasks[].detail.itemType",
      "tasks[].detail.agendaKind",
      "tasks[].detail.assignees[].role",
      "tasks[].detail.links[].linkType",
      "tasks[].detail.links[].direction",
      "tasks[].detail.links[].entity.kind",
    ],
  },
  list_clauses: {
    [CLOSED_SET]: [
      "clauses[].detail.body[].directiveKind",
      "clauses[].detail.body[].listKind",
      "clauses[].detail.variants[].body[].directiveKind",
      "clauses[].detail.variants[].body[].listKind",
      "clauses[].version.body[].directiveKind",
      "clauses[].version.body[].listKind",
    ],
    [FORMAT]: ["clauses[].language", "clauses[].detail.language"],
  },
  list_playbooks: {
    [CLOSED_SET]: [
      "items[].status",
      "items[].detail.status",
      "items[].detail.positions.items[].severity",
      "items[].detail.positions.items[].standard.termKind",
    ],
    [OPAQUE]: [
      "items[].detail.positions.items[].standard.tiers.acceptable.rules[].id",
      "items[].detail.positions.items[].standard.tiers.fallback.entries[].id",
      "items[].detail.positions.items[].standard.tiers.notAcceptable.rules[].id",
      "items[].detail.positions.items[].standard.passages[].id",
      "items[].detail.positions.items[].standard.passages[].workspaceId",
      "items[].detail.positions.items[].standard.passages[].entityId",
      "items[].detail.positions.items[].standard.passages[].fileFieldId",
      "items[].detail.positions.items[].standard.passages[].entityVersionId",
      "items[].detail.positions.items[].standard.passages[].blockId",
      "items[].detail.positions.items[].ask.derived.rulesHash",
    ],
    [FIXED_SENTENCE]: ["whenToUse", "whenNotToUse"],
  },
  list_reader_annotations: {
    [OPAQUE]: ["annotations[].passages[].anchor"],
  },
  read_site_notes: {
    "the origin of the address the caller sent": ["origin"],
    [OPAQUE]: ["notes[].id"],
  },
  list_time_entries: {
    [CLOSED_SET]: ["entries[].status"],
    [FORMAT]: ["entries[].currency", "entries[].narrativeLanguage"],
  },
  list_invoices: {
    [CLOSED_SET]: [
      "invoices[].status",
      "invoices[].detail.status",
      "invoices[].detail.timeEntries[].status",
      "invoices[].detail.expenses[].category",
      "invoices[].detail.lines[].vatTreatment",
      "invoices[].detail.lines[].source",
      "invoices[].detail.lines[].billingPurpose",
      "invoices[].detail.advanceDeductions[].buckets[].vatTreatment",
      "invoices[].detail.totals.vatBreakdown[].vatTreatment",
    ],
    [FORMAT]: [
      "invoices[].currency",
      "invoices[].detail.currency",
      "invoices[].detail.timeEntries[].currency",
      "invoices[].detail.expenses[].currency",
      "invoices[].detail.lines[].workspace.color",
    ],
    [OWN_NUMBER]: [
      "invoices[].invoiceNumber",
      "invoices[].detail.invoiceNumber",
      "invoices[].detail.lines[].recordedQuantity",
      "invoices[].detail.lines[].quantity",
      "invoices[].detail.advanceDeductions[].advanceNumber",
    ],
  },
};

/** Tools served as they are although they need a membership to call. */
const UNMASKED_MEMBER_TOOLS: Readonly<Record<string, string>> = {
  lookup_business_registry: "answers from a public register",
  resolve_rate: "a rate and its currency",
  get_usage: "the organization's plan and its counters",
};

const HARMLESS_ROLES: ReadonlySet<string> = new Set([
  "ref",
  "entityRef",
  "passthroughId",
  "publicUrl",
]);

type Leaf = { path: string; kind: "text" | "open" };

const annotatedRole = (schema: Record<string, unknown>): string | undefined => {
  const { pipe } = schema;
  if (!Array.isArray(pipe)) {
    return undefined;
  }
  for (const step of pipe) {
    if (isRecord(step) && isRecord(step["metadata"])) {
      const annotation = step["metadata"][CHAT_PROJECTION_METADATA_KEY];
      if (isRecord(annotation) && typeof annotation["role"] === "string") {
        return annotation["role"];
      }
    }
  }
  return undefined;
};

const schemaOf = (value: unknown): v.GenericSchema & Record<string, unknown> =>
  isSchema(value) ? value : panic("Expected a schema");

const isSchema = (
  value: unknown,
): value is v.GenericSchema & Record<string, unknown> =>
  isRecord(value) && value["kind"] === "schema";

/** Every leaf an answer can hold text at; an unknown schema type is open. */
const textLeaves = (
  value: unknown,
  path = "",
  parents: readonly unknown[] = [],
): Leaf[] => {
  const declared = schemaOf(value);
  const schema = schemaOf(getProjectionBranchSource(declared) ?? declared);
  if (parents.includes(schema)) {
    return [];
  }
  const inside = [...parents, schema];
  const role = annotatedRole(schema);
  if (role !== undefined) {
    return HARMLESS_ROLES.has(role)
      ? []
      : [{ path, kind: role === "json" ? "open" : "text" }];
  }
  switch (schema.type) {
    case "number":
    case "boolean":
    case "null":
    case "undefined":
    case "never":
    case "picklist":
    case "literal":
    case "enum":
      return [];
    case "string":
      return [{ path, kind: "text" }];
    case "optional":
    case "exact_optional":
    case "nullable":
    case "nullish":
      return textLeaves(schema["wrapped"], path, inside);
    case "array":
      return textLeaves(schema["item"], `${path}[]`, inside);
    case "union":
    case "variant":
      return Array.isArray(schema["options"])
        ? schema["options"].flatMap((option) =>
            textLeaves(option, path, inside),
          )
        : panic("A union without options");
    case "object":
    case "strict_object":
      return isRecord(schema["entries"])
        ? Object.entries(schema["entries"]).flatMap(([key, entry]) =>
            textLeaves(entry, path === "" ? key : `${path}.${key}`, inside),
          )
        : panic("An object without entries");
    default:
      return [{ path, kind: "open" }];
  }
};

const anonymizing = ANONYMIZED_MCP_TOOL_DEFINITIONS.flatMap(
  ({ anonymized, name }) =>
    anonymized.exposure === "anonymize"
      ? [{ name, masked: anonymized.textFields }]
      : [],
);

const outputLeaves = (name: string): Leaf[] => {
  const contract =
    getStaticMcpToolOutputContract(name) ??
    panic(`${name} publishes no output contract`);
  return textLeaves(contract.outputSchemaSource);
};

const harmlessPaths = (name: string): string[] =>
  Object.values(HARMLESS[name] ?? {}).flatMap((paths) => paths ?? []);

describe("every text of the anonymized surface is decided", () => {
  test.each(anonymizing)("$name", ({ name, masked }) => {
    const leaves = outputLeaves(name);
    const decided = new Set([
      ...masked,
      ...(REDACTED[name] ?? []),
      ...harmlessPaths(name),
    ]);
    const undecided = leaves.filter(
      ({ kind, path }) =>
        !decided.has(path) &&
        (kind === "open" || !(TIME_LEAF.test(path) || CURSOR_LEAF.test(path))),
    );
    expect(undecided).toEqual([]);

    // A path that names nothing hides that its field moved or was renamed.
    const paths = new Set(leaves.map(({ path }) => path));
    expect(
      [...masked, ...harmlessPaths(name)].filter((path) => !paths.has(path)),
    ).toEqual([]);
  });

  test("a tool served unmasked reads public data or is named here", () => {
    const unmasked = ANONYMIZED_MCP_TOOL_DEFINITIONS.flatMap(
      ({ anonymized, name, permissions }) =>
        anonymized.exposure === "passthrough" &&
        permissions.type !== "open-read"
          ? [name]
          : [],
    );
    expect(unmasked.toSorted()).toEqual(
      Object.keys(UNMASKED_MEMBER_TOOLS).toSorted(),
    );
  });

  test("the exceptions name only tools that mask", () => {
    const names = new Set<string>(anonymizing.map(({ name }) => name));
    expect(
      [...Object.keys(HARMLESS), ...Object.keys(REDACTED)].filter(
        (name) => !names.has(name),
      ),
    ).toEqual([]);
  });
});
