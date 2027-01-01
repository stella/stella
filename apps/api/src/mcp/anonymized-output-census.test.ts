import { panic, Result } from "better-result";
import { afterAll, describe, expect, mock, test } from "bun:test";
import * as v from "valibot";

import { ACTION_ADMISSION_CODES } from "@stll/api-contract/action-admission";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import type { McpErrorCode } from "@/api/mcp/error-codes";
import type { AnonymizingMcpToolName } from "@/api/mcp/static-tool-definitions";
import {
  ANONYMIZED_MCP_TOOL_DEFINITIONS,
  getStaticMcpToolOutputContract,
} from "@/api/mcp/static-tool-definitions";
import type { DispatchRefusal } from "@/api/mcp/tools";
import { handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import {
  emptyParts,
  heldTexts,
  namesPlace,
  textPlaces,
} from "@/api/tests/helpers/answer-texts";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { FILLED_ANSWERS } from "@/api/tests/helpers/filled-answers";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: env });

/**
 * Every place an answer of the anonymized surface can hold free text, read
 * from the tools' own output schemas. Each one is masked (the tool declares
 * it), left out or rewritten by the tool, an id or public link by its schema,
 * or named below with the reason it is harmless. Anything else fails here, so
 * a new field needs a decision before it ships.
 *
 * A decision settles one place. Where several branches of a union have the
 * field, or the schema leaves the part open, a claim that it is masked is
 * worth nothing by itself: a filled answer then shows it, text by text.
 */

type ToolDecisions = Readonly<
  Partial<Record<AnonymizingMcpToolName, readonly string[]>>
>;

/** Settled by the tool's `redactInAnonymized`, not by the anonymizer. */
const REDACTED: ToolDecisions = {
  read_document: [
    "fields[].content.image",
    "fields[].content.url",
    "version.fields[].content.image",
    "version.fields[].content.url",
  ],
  read_contact: ["external.source", "nationalityCodes[]"],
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
const PAGES = "page numbers of the file, in words stella wrote";
const MOMENT = "a point in time";
const OPAQUE = "an opaque id, position or digest stella computed";
const OWN_NUMBER = "a number or amount, or the firm's own invoice numbering";
const PUBLIC_LAW = "published law, or a link to stella itself";
const UUID = "an id the stored schema holds to a UUID";

/** The content of a question, wherever a position asks one. */
const QUESTION_CONTENTS = [
  "items[].detail.positions.items[]<mode=extract>.ask.content",
  "items[].detail.positions.items[]<mode=graded>.ask.content",
  "items[].detail.positions.items[].ask.derived.content",
];

const inEveryCell = (paths: readonly string[]): string[] =>
  paths.flatMap((path) => [
    `fields[].content${path}`,
    `version.fields[].content${path}`,
  ]);

const HARMLESS: Readonly<
  Partial<
    Record<
      AnonymizingMcpToolName,
      Readonly<Partial<Record<string, readonly string[]>>>
    >
  >
> = {
  search: {
    [OPAQUE]: ["results[].id", "nextCursor"],
    [PUBLIC_LAW]: [
      "results[].url",
      "results[].source_url",
      "results[].reference.caseNumber",
    ],
    [FIXED_SENTENCE]: [
      "paginationOutcome<type=truncated,reason=scan_budget>.hint",
      "paginationOutcome<type=truncated,reason=empty_page>.hint",
      "jurisdictionsNotSearched.hint",
    ],
  },
  fetch: {
    [OPAQUE]: ["id", "metadata.workspaceId", "nextCursor"],
    [PAGES]: ["metadata.missingText"],
    [PUBLIC_LAW]: [
      "url",
      "source_url",
      "reference.caseNumber",
      // stella's own sentence, with a statute's public link at its end.
      "metadata.inlineScriptWarning",
    ],
  },
  search_across_matters: {
    [OPAQUE]: ["nextCursor"],
    [PAGES]: ["hits[].missingText"],
  },
  read_content_across_matters: {
    [OPAQUE]: ["nextCursor"],
    [PAGES]: ["missingText"],
  },
  list_matters: {
    [MOMENT]: [
      "matters[].lastActivityAt",
      "matters[].createdAt",
      "matters[].detail.overview.recentEntities[].dueDate",
      "matters[].detail.overview.recentEntities[].createdAt",
      "matters[].detail.overview.recentEntities[].updatedAt",
      "matters[].detail.overview.recentEntities[].createdByDeletedAt",
      "matters[].detail.overview.recentEntities[].assignedToDeletedAt",
    ],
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
    [MOMENT]: ["updatedAt"],
    [CLOSED_SET]: ["type", "emails[].type", "phones[].type"],
  },
  list_templates: {
    [MOMENT]: ["templates[].updatedAt"],
    [CLOSED_SET]: [
      "templates[].detail.fields[].input_type",
      "templates[].detail.fields[].source.type",
      "templates[].detail.fields[].source.field",
      "templates[].detail.fields[].source.role",
      "templates[].detail.fields[].source.ref",
      "templates[].detail.fields[].source.registry",
      "templates[].detail.fields[].date_format.style",
      "templates[].detail.configure.fields[].input_type",
      "templates[].detail.configure.fields[].source.type",
      "templates[].detail.configure.fields[].source.field",
      "templates[].detail.configure.fields[].source.role",
      "templates[].detail.configure.fields[].source.ref",
      "templates[].detail.configure.fields[].source.registry",
    ],
    [FORMAT]: ["templates[].detail.fields[].date_format.locale"],
  },
  preview_template_conditions: {
    "the name of the AI model that decided": ["model"],
  },
  list_documents: { [CLOSED_SET]: ["documents[].kind"] },
  read_document: {
    [MOMENT]: [
      "contentState<status=ready>.updatedAt",
      "contentState<status=partial>.updatedAt",
      "searchIndexState.updatedAt",
      "versions[].createdAt",
      "version.createdAt",
      ...inEveryCell([".state.provenance.retrievedAt"]),
    ],
    [CLOSED_SET]: [
      "kind",
      ...inEveryCell([
        ".state.status",
        ".state.issues[].code",
        ".state.result.kind",
      ]),
    ],
    [FORMAT]: inEveryCell([
      ".mimeType",
      "<type=int>.currency",
      "<type=money>.currency",
    ]),
    [OPAQUE]: inEveryCell([".id", ".sha256Hex", ".pdfFileId"]),
    [PUBLIC_LAW]: ["citations[].eli", "citations[].readerPath"],
    [PAGES]: ["contentState.pagesWithoutText", "contentState.unreadPages"],
    [FIXED_SENTENCE]: [
      "contentState.remediation.instruction",
      "contentState<status=partial>.recognition<status=failed>.remediation.instruction",
      "contentState<status=partial>.recognition<status=not_started>.remediation.instruction",
      "contentState.reason",
      "searchIndexState.reason",
    ],
  },
  list_properties: {
    [MOMENT]: ["properties[].updatedAt"],
    [CLOSED_SET]: ["properties[].valueType", "properties[].status"],
  },
  list_tasks: {
    [MOMENT]: [
      "tasks[].dueDate",
      "tasks[].detail.dueDate",
      "tasks[].detail.updatedAt",
      "tasks[].detail.startAt",
      "tasks[].detail.endAt",
    ],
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
    [MOMENT]: [
      "clauses[].createdAt",
      "clauses[].updatedAt",
      "clauses[].detail.createdAt",
      "clauses[].detail.updatedAt",
      "clauses[].detail.variants[].createdAt",
      "clauses[].detail.versions[].createdAt",
      "clauses[].version.createdAt",
      "categories[].createdAt",
      "categories[].updatedAt",
    ],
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
    [MOMENT]: [
      "items[].createdAt",
      "items[].updatedAt",
      "items[].detail.approvedAt",
      "items[].detail.createdAt",
      "items[].detail.updatedAt",
    ],
    [CLOSED_SET]: [
      "items[].status",
      "items[].detail.status",
      "items[].detail.positions.items[].severity",
      "items[].detail.positions.items[].standard.termKind",
      ...QUESTION_CONTENTS.map((content) => `${content}.type`),
      ...[
        "kind",
        "expectation",
        "condition.type",
        "condition.combinator",
        "condition.children[].type",
        "condition.children[].op",
        ...["left", "right", "operand"].flatMap((side) => [
          `condition.children[].${side}.type`,
          `condition.children[].${side}.field`,
        ]),
      ].map((path) => `items[].detail.positions.items[].check.${path}`),
    ],
    [FORMAT]: QUESTION_CONTENTS.flatMap((content) => [
      `${content}.currency`,
      `${content}.options[].color`,
    ]),
    [UUID]: [
      "items[].detail.positions.items[].standard.tiers.acceptable.rules[].id",
      "items[].detail.positions.items[].standard.tiers.fallback.entries[].id",
      "items[].detail.positions.items[].standard.tiers.notAcceptable.rules[].id",
      "items[].detail.positions.items[].standard.passages[].id",
      "items[].detail.positions.items[].standard.passages[].workspaceId",
      "items[].detail.positions.items[].standard.passages[].entityId",
      "items[].detail.positions.items[].standard.passages[].fileFieldId",
      "items[].detail.positions.items[].standard.passages[].entityVersionId",
    ],
    [OPAQUE]: [
      "items[].detail.positions.items[].standard.passages[].blockId",
      "items[].detail.positions.items[].ask.derived.rulesHash",
      ...["left", "right", "operand"].map(
        (side) =>
          `items[].detail.positions.items[].check.condition.children[].${side}.propertyId`,
      ),
    ],
    [FIXED_SENTENCE]: ["whenToUse", "whenNotToUse"],
  },
  list_reader_annotations: {
    [MOMENT]: ["annotations[].createdAt", "annotations[].updatedAt"],
    [OPAQUE]: ["annotations[].passages[].anchor", "nextCursor"],
    [PUBLIC_LAW]: ["inlineScriptWarning"],
  },
  read_site_notes: {
    "the origin of the address the caller sent": ["origin"],
    [MOMENT]: ["notes[].confirmedAt"],
    [OPAQUE]: ["notes[].id"],
  },
  list_time_entries: {
    [MOMENT]: ["entries[].dateWorked"],
    [CLOSED_SET]: ["entries[].status"],
    [FORMAT]: ["entries[].currency", "entries[].narrativeLanguage"],
  },
  list_invoices: {
    [MOMENT]: [
      "invoices[].invoiceDate",
      "invoices[].dueDate",
      "invoices[].detail.invoiceDate",
      "invoices[].detail.taxableSupplyDate",
      "invoices[].detail.dueDate",
      "invoices[].detail.paidAt",
      "invoices[].detail.createdAt",
      "invoices[].detail.updatedAt",
      "invoices[].detail.timeEntries[].dateWorked",
      "invoices[].detail.expenses[].dateIncurred",
      "invoices[].detail.advanceDeductions[].advanceIssueDate",
    ],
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

/** Tools served as they are although they read more than public data. */
const UNMASKED_TENANT_TOOLS: Readonly<Record<string, string>> = {
  lookup_business_registry:
    "a public register's answer to the caller's own question; of the organization's records it reads only which registers are set up",
  resolve_rate: "a rate and its currency",
  get_usage: "the organization's plan and its counters",
};

const anonymizing = ANONYMIZED_MCP_TOOL_DEFINITIONS.flatMap(
  ({ anonymized, name }) =>
    anonymized.exposure === "anonymize"
      ? [{ name, masked: anonymized.textFields }]
      : [],
);

const outputSchema = (name: string): unknown =>
  (
    getStaticMcpToolOutputContract(name) ??
    panic(`${name} publishes no output contract`)
  ).outputSchemaSource;

const decisionsOf = <TValue>(
  decisions: Readonly<Partial<Record<AnonymizingMcpToolName, TValue>>>,
  name: string,
): TValue | undefined =>
  Object.entries(decisions).find(([tool]) => tool === name)?.[1];

const harmlessPaths = (name: string): string[] =>
  Object.values(decisionsOf(HARMLESS, name) ?? {}).flatMap(
    (paths) => paths ?? [],
  );

type ShownText = { path: string; place: string; kept: boolean };

/** What the filled answers of a tool hold, and whether masking left it. */
const shownTexts = (name: string): ShownText[] =>
  (decisionsOf(FILLED_ANSWERS, name)?.() ?? []).flatMap(({ mask, payload }) => {
    const held = heldTexts(outputSchema(name), structuredClone(payload));
    mask();
    const served = JSON.stringify(payload);
    return held.map(({ path, place, text }) => ({
      path,
      place,
      kept: served.includes(JSON.stringify(text).slice(1, -1)),
    }));
  });

const FILLED_ANSWERS_FILE = "src/tests/helpers/filled-answers.ts";

/**
 * What to do about the paths a failed check lists, list by list. A decision
 * leaves out the parts in angle brackets unless several branches have the path.
 */
const REPAIRS = {
  emptyPart: (tool: string) =>
    `${tool}: give each of these lists and records an entry in FILLED_ANSWERS.${tool} (${FILLED_ANSWERS_FILE})`,
  kept: (tool: string) =>
    `${tool}: these texts are still in the masked answer. Read and write each in the tool's text-field specs, the list its handler passes to runTextFieldSpecs (declaring a path in anonymized.textFields masks nothing), or withhold it in its redactInAnonymized; if it never holds stored text, add its path to HARMLESS.${tool} in this file, under the reason`,
  stale: (tool: string) =>
    `${tool}: these paths name no text of the output schema. Correct or remove them where they are written: HARMLESS.${tool} or REDACTED.${tool} in this file, or the tool's anonymized.textFields`,
  undecided: (tool: string) =>
    `${tool}: decide each of these texts of the output schema. Masked: declare it in the tool's anonymized.textFields. Withheld by redactInAnonymized: add its path to REDACTED.${tool} in this file. Never stored text: add it to HARMLESS.${tool} in this file, under the reason. Leave out the parts in angle brackets. An "open" part, or a path in several branches: show it in FILLED_ANSWERS.${tool} (${FILLED_ANSWERS_FILE})`,
} as const satisfies Record<string, (tool: string) => string>;

describe("every text of the anonymized surface is decided", () => {
  test.each(anonymizing)("$name", ({ name, masked }) => {
    const places = textPlaces(outputSchema(name));
    // A list or a record without an entry would leave what it can hold unseen.
    expect(
      (decisionsOf(FILLED_ANSWERS, name)?.() ?? []).flatMap(({ payload }) =>
        emptyParts(payload),
      ),
      REPAIRS.emptyPart(name),
    ).toEqual([]);
    const shown = shownTexts(name);
    const paths = new Set([...places, ...shown].map(({ path }) => path));
    const harmless = harmlessPaths(name);
    const written = [
      ...masked,
      ...(decisionsOf(REDACTED, name) ?? []),
      ...harmless,
    ];
    /** The one path a decision names; a decision over several names none. */
    const settledBy = (decisions: readonly string[]): Set<string> =>
      new Set(
        decisions.flatMap((decision) => {
          const named = [...paths].filter((path) => namesPlace(decision, path));
          return named.length === 1 ? named : [];
        }),
      );

    // What a filled answer still holds after masking is named as harmless.
    const settledHarmless = settledBy(harmless);
    expect(
      shown.filter(({ kept, path }) => kept && !settledHarmless.has(path)),
      REPAIRS.kept(name),
    ).toEqual([]);

    // The rest is settled by a decision of its own.
    const settled = settledBy(written);
    const shownPlaces = new Set(shown.map(({ place }) => place));
    expect(
      places.filter(
        ({ kind, path }) =>
          !shownPlaces.has(path) && (kind === "open" || !settled.has(path)),
      ),
      REPAIRS.undecided(name),
    ).toEqual([]);

    // A path that names nothing hides that its field moved or was renamed.
    expect(
      written.filter(
        (decision) => ![...paths].some((path) => namesPlace(decision, path)),
      ),
      REPAIRS.stale(name),
    ).toEqual([]);
  });

  test("a key an answer leaves open is a text of its own", () => {
    const parts = v.record(v.string(), v.object({ note: v.string() }));
    const answer = { parts: { "Text of a key": { note: "Text of a value" } } };
    const paths = ["parts{key}", "parts{}.note"];
    expect(textPlaces(v.object({ parts })).map(({ path }) => path)).toEqual(
      paths,
    );
    // The same answer, whether the schema tells its shape or not.
    for (const schema of [v.object({ parts }), v.unknown()]) {
      expect(
        heldTexts(schema, answer).map(({ path, text }) => [path, text]),
      ).toEqual([
        ["parts{key}", "Text of a key"],
        ["parts{}.note", "Text of a value"],
      ]);
    }
    for (const open of [
      v.looseObject({ id: v.number() }),
      v.objectWithRest({ id: v.number() }, v.string()),
    ]) {
      expect(textPlaces(open).map(({ path }) => path)).toEqual(["{key}", "{}"]);
      expect(
        heldTexts(open, { id: 1, "Text of a key": "a" }).map(
          ({ text }) => text,
        ),
      ).toEqual(["Text of a key", "a"]);
    }
    expect(textPlaces(v.record(v.picklist(["a"]), v.number()))).toEqual([]);
  });

  test("a record without an entry shows nothing, like a list", () => {
    expect(emptyParts({ list: [], record: {}, held: [{ a: {} }] })).toEqual([
      "list",
      "record",
      "held[].a",
    ]);
  });

  test("a text masking left is repaired where it is masked", () => {
    expect(REPAIRS.kept("read_document")).toContain("text-field specs");
  });

  test("a tool served unmasked reads public data only or is named here", () => {
    const unmasked = ANONYMIZED_MCP_TOOL_DEFINITIONS.flatMap(
      ({ anonymized, name, readClass }) =>
        anonymized.exposure === "passthrough" && readClass !== "public"
          ? [name]
          : [],
    );
    expect(unmasked.toSorted()).toEqual(
      Object.keys(UNMASKED_TENANT_TOOLS).toSorted(),
    );
  });

  test("the exceptions name only tools that mask", () => {
    const names = new Set<string>(anonymizing.map(({ name }) => name));
    expect(
      [
        ...Object.keys(HARMLESS),
        ...Object.keys(REDACTED),
        ...Object.keys(FILLED_ANSWERS),
      ].filter((name) => !names.has(name)),
    ).toEqual([]);
  });
});

const MATTER_ID = "00000000-0000-4000-8000-0000000a0001";
const STORED_TEXT = "Text of a stored record";

type RefusedCall = {
  toolName: string;
  args: Record<string, unknown>;
  code: McpErrorCode;
  memberRole?: AuthorizedMcpRequestContext["memberRole"];
  /** What the first read answers with. */
  read?: () => never;
};

/**
 * The answers the dispatcher composes itself leave unmasked: they hold fixed
 * words and the call's own arguments. Each kind is refused once with stored
 * text in reach; a new kind does not compile without a call.
 */
const DISPATCH_REFUSALS: Record<DispatchRefusal, RefusedCall | "never asked"> =
  {
    admission: {
      toolName: "list_properties",
      args: { matter_id: MATTER_ID },
      code: ACTION_ADMISSION_CODES.concurrencyBusy,
      read: () => {
        throw new ActionAdmissionError({
          reason: "busy",
          message: STORED_TEXT,
        });
      },
    },
    arguments: {
      toolName: "list_properties",
      args: { matter_id: MATTER_ID, note: "Text of the caller" },
      code: "validation_error",
    },
    authority: {
      toolName: "list_invoices",
      args: { matter_id: MATTER_ID },
      code: "permission_denied",
      memberRole: "member",
    },
    // No tool of this surface changes anything, so none asks for approval.
    confirmation: "never asked",
    failure: {
      toolName: "list_properties",
      args: { matter_id: MATTER_ID },
      code: "internal_error",
      read: () => {
        throw new TypeError(STORED_TEXT);
      },
    },
    feature: {
      toolName: "search_case_law",
      args: { country: "CZE", queries: ["Text of the caller"] },
      code: "feature_disabled",
    },
    reference: {
      toolName: "list_tasks",
      args: { ids: ["00000000-0000-4000-8000-0000000e0001"] },
      code: "not_found",
    },
    unknownTool: {
      toolName: "no_such_tool",
      args: { note: "Text of the caller" },
      code: "unknown_tool",
    },
  };

describe("a refusal the dispatcher composes repeats only the call", () => {
  let restoreRuntimeMode = (): void => undefined;
  testState.beforeAll(() => {
    testState.setConfig("FEATURE_PUBLIC_LAW", false);
    restoreRuntimeMode = setRuntimeModeForTesting({
      mode: RUNTIME_MODE.strict,
    });
  });
  afterAll(() => {
    restoreRuntimeMode();
  });

  const refusalOf = async ({
    args,
    memberRole,
    read,
    toolName,
  }: RefusedCall) => {
    const anonymizeTextFields = mock(async () =>
      Result.ok({ entityCount: 0, fields: [], redactionMap: new Map() }),
    );
    const { safeDb, scopedDb } = createScopedDbMock(
      {},
      { visibleResources: { entity: [] } },
    );
    const answered = await handleMcpToolCall({
      args,
      context: authorizedMcpContextForTest({
        accessibleWorkspaceIds: [toSafeId<"workspace">(MATTER_ID)],
        accessibleWorkspaceIdSet: new Set([MATTER_ID]),
        accessibleWorkspaceStatusById: new Map([[MATTER_ID, "active"]]),
        accessibleWorkspaces: [],
        grantedScopes: [],
        memberRole: memberRole ?? "owner",
        organizationId: toSafeId<"organization">("org_1"),
        recordAuditEvent: asTestRaw(async () => undefined),
        safeDb,
        scopedDb: read === undefined ? scopedDb : async () => read(),
        testDependencies: { anonymizeTextFields },
        userEmail: "standard@example.test",
        userId: toSafeId<"user">("user_1"),
      }),
      mode: "anonymized",
      toolName: uncheckedMcpToolName(
        toolName,
        "each refusal needs a call its tool refuses, one of them to a tool that does not exist",
      ),
    });
    return { answered: JSON.stringify(answered), anonymizeTextFields };
  };

  test.each(Object.entries(DISPATCH_REFUSALS))("%s", async (_kind, call) => {
    if (call === "never asked") {
      expect(
        ANONYMIZED_MCP_TOOL_DEFINITIONS.filter(
          ({ destructiveBehavior, memberApproval }) =>
            destructiveBehavior !== undefined || memberApproval !== undefined,
        ),
      ).toEqual([]);
      return;
    }
    const { answered, anonymizeTextFields } = await refusalOf(call);
    expect(answered).toContain(`\\"code\\":\\"${call.code}\\"`);
    expect(answered).not.toContain(STORED_TEXT);
    expect(anonymizeTextFields).not.toHaveBeenCalled();
  });
});
