import { panic } from "better-result";
import type * as v from "valibot";

import type { ConditionNode, Operand } from "@stll/conditions";

import type { ScalarPropertyContent } from "@/api/db/schema-validators";
import { toSafeId } from "@/api/lib/branded-types";
import {
  LIST_PLAYBOOKS_PROJECTION,
  LIST_READER_ANNOTATIONS_PROJECTION,
  READ_DOCUMENT_DEFAULT_PROJECTION,
  READ_DOCUMENT_DIFF_PROJECTION,
  READ_DOCUMENT_VERSION_PROJECTION,
} from "@/api/lib/chat/projections";
import { projectionPayload } from "@/api/lib/projection-totality";
import type { DescribeTemplateResult } from "@/api/lib/templates/template-fill-service";
import { withReadableSources } from "@/api/lib/workflow/playbook-position-sources";
import type {
  DeterministicCheck,
  IdealLanguage,
  Position,
} from "@/api/lib/workflow/playbook-positions";
import { documentFieldContent } from "@/api/mcp/document-tools";
import {
  readDocumentDefaultTextFieldSpecs,
  readDocumentDiffTextFieldSpecs,
  readDocumentVersionDetailTextFieldSpecs,
  redactFieldContents,
} from "@/api/mcp/document-tools-text-fields";
import {
  playbookListTextFieldSpecs,
  playbookPageDetailTextFieldSpecs,
} from "@/api/mcp/knowledge-tools-text-fields";
import { readerAnnotationTextFieldSpecs } from "@/api/mcp/reader-annotation-tools";
import type { AnonymizingMcpToolName } from "@/api/mcp/static-tool-definitions";
import type { TemplateConditionPreviewOutput } from "@/api/mcp/template-condition-decisions";
import {
  buildPreviewConditionsTextFieldSpecs,
  buildTemplateListTextFieldSpecs,
  templatePageDetailTextFieldSpecs,
  toTemplateDetailPayload,
} from "@/api/mcp/template-tools-text-fields";
import { runTextFieldSpecs } from "@/api/mcp/text-field-spec";
import type { McpStructuredTextField } from "@/api/mcp/tool-types";
import { cellsOfEveryType } from "@/api/tests/helpers/document-cells";
import type { Filled } from "@/api/tests/helpers/filled";

/**
 * Whole answers of the tools whose text does not all stand at a place of its
 * own: a union has the field in several branches, or the schema leaves the
 * part open. Every branch occurs, each with every part it can hold, and
 * `mask` runs the tool's own specs over the very payload.
 */
export type FilledAnswer = { payload: unknown; mask: () => void };

const SCOPE_ID = toSafeId<"workspace">("00000000-0000-4000-8000-0000000a0001");
const DOCUMENT_ID = toSafeId<"entity">("00000000-0000-4000-8000-0000000e0001");
const SOURCE = { workspaceId: SCOPE_ID, entityId: DOCUMENT_ID };
const PROPERTY_ID = toSafeId<"property">(
  "00000000-0000-4000-8000-0000000d0001",
);
const VERSION_ID = "00000000-0000-4000-8000-000000030001";
const RECORD_ID = "00000000-0000-4000-8000-0000000f0001";
const MOMENT = "2026-01-01T00:00:00.000Z";

const TEXT_CONTENT = {
  version: 1,
  type: "text",
} as const satisfies ScalarPropertyContent;

type ListedPassage = v.InferInput<
  typeof LIST_READER_ANNOTATIONS_PROJECTION
>["annotations"][number]["passages"][number];

/** A new text at each call; no two contain one another. */
const writer = () => {
  let count = 0;
  return (): string => {
    count += 1;
    return `Text ${count} of the author`;
  };
};

const maskAll = (fields: readonly McpStructuredTextField[]): void => {
  for (const field of fields) {
    field.apply("[MASKED]");
  }
};

const documentAnswers = (): FilledAnswer[] => {
  const text = writer();
  const fields = () =>
    cellsOfEveryType(text).map((content) => ({
      id: RECORD_ID,
      propertyId: PROPERTY_ID,
      content: documentFieldContent(content),
    }));
  const version = () => ({
    id: VERSION_ID,
    versionNumber: 1,
    stamp: text(),
    label: text(),
    description: text(),
    createdAt: MOMENT,
  });
  const current = {
    documentId: DOCUMENT_ID,
    kind: "document",
    name: text(),
    fields: fields(),
    contentState: {
      status: "ready",
      source: "direct_docx",
      sourceVersionId: VERSION_ID,
      updatedAt: MOMENT,
    },
    searchIndexState: {
      status: "ready",
      sourceVersionId: VERSION_ID,
      updatedAt: MOMENT,
    },
    versions: [version()],
    nextVersionsCursor: null,
  } satisfies v.InferInput<typeof READ_DOCUMENT_DEFAULT_PROJECTION>;
  const single = projectionPayload(READ_DOCUMENT_VERSION_PROJECTION, {
    documentId: DOCUMENT_ID,
    name: text(),
    version: { ...version(), fields: fields() },
  });
  const comparison = projectionPayload(READ_DOCUMENT_DIFF_PROJECTION, {
    documentId: DOCUMENT_ID,
    name: text(),
    diff: {
      baseVersionId: VERSION_ID,
      targetVersionId: VERSION_ID,
      segments: [
        { kind: "unchanged", text: text() },
        {
          kind: "changed",
          runs: [
            { kind: "same", text: text() },
            { kind: "del", text: text() },
            { kind: "ins", text: text() },
          ],
        },
      ],
    },
  });
  return [
    {
      payload: projectionPayload(READ_DOCUMENT_DEFAULT_PROJECTION, current),
      mask: () => {
        maskAll(
          runTextFieldSpecs(
            readDocumentDefaultTextFieldSpecs(SCOPE_ID),
            current,
          ),
        );
        redactFieldContents(current.fields);
      },
    },
    {
      payload: single,
      mask: () => {
        maskAll(
          runTextFieldSpecs(
            readDocumentVersionDetailTextFieldSpecs(SCOPE_ID),
            single,
          ),
        );
        redactFieldContents(single.version.fields);
      },
    },
    {
      payload: comparison,
      mask: () => {
        maskAll(
          runTextFieldSpecs(
            readDocumentDiffTextFieldSpecs(SCOPE_ID),
            comparison,
          ),
        );
      },
    },
  ];
};

/** One question content per type an answer can take. */
const contentsOfEveryType = (text: () => string) => {
  const options = (): [{ color: string; value: string }] => [
    { color: "FF0000", value: text() },
  ];
  return Object.values({
    file: { version: 1, type: "file" },
    text: { version: 1, type: "text" },
    "single-select": {
      version: 1,
      type: "single-select",
      options: options(),
      fallback: text(),
    },
    "multi-select": {
      version: 1,
      type: "multi-select",
      options: options(),
      fallback: text(),
    },
    date: { version: 1, type: "date" },
    int: { version: 1, type: "int" },
    money: { version: 1, type: "money", currency: "EUR" },
    person: { version: 1, type: "person" },
  } satisfies {
    [TType in ScalarPropertyContent["type"]]: Filled<
      ScalarPropertyContent & { type: TType }
    >;
  });
};

const operandsOfEveryType = (text: () => string) => [
  ...Object.values({
    property: { type: "property", propertyId: PROPERTY_ID },
    builtin: { type: "builtin", field: "status" },
    kind: { type: "kind" },
    path: { type: "path", path: text() },
    formula: { type: "formula", expr: text() },
    literal: { type: "literal", value: text() },
  } satisfies {
    [TType in Operand["type"]]: Filled<Extract<Operand, { type: TType }>>;
  }),
  { type: "literal", value: [text(), text()] } satisfies Filled<
    Extract<Operand, { type: "literal" }>
  >,
];

/** The items as a list the types know to hold one. */
const listOf = <TItem>(items: readonly TItem[]): [TItem, ...TItem[]] => {
  const [first, ...rest] = items;
  return first === undefined
    ? panic("A filled list needs an item")
    : [first, ...rest];
};

/** A condition with every operand at every place a node has for one. */
const conditionOfEveryPart = (text: () => string) => {
  const leaves = Object.values({
    compare: [
      ...operandsOfEveryType(text).map(
        (left) =>
          ({
            type: "compare",
            op: "eq",
            left,
            right: { type: "literal", value: text() },
          }) as const,
      ),
      ...operandsOfEveryType(text).map(
        (right) =>
          ({
            type: "compare",
            op: "eq",
            left: { type: "literal", value: text() },
            right,
          }) as const,
      ),
    ],
    predicate: [
      ...operandsOfEveryType(text).map(
        (operand) =>
          ({
            type: "predicate",
            op: "contains",
            operand,
            value: text(),
          }) as const,
      ),
      {
        type: "predicate",
        op: "in",
        operand: { type: "kind" },
        value: [text(), text()],
      },
    ],
  } satisfies {
    [TType in Exclude<ConditionNode["type"], "group">]: Filled<
      Extract<ConditionNode, { type: TType }>
    >[];
  });
  return {
    type: "group",
    combinator: "and",
    negated: false,
    children: listOf(leaves.flat()),
  } satisfies Filled<Extract<ConditionNode, { type: "group" }>>;
};

type GradedPosition = Extract<Position, { mode: "graded" }>;
type GradedPart<TKey extends keyof GradedPosition> = NonNullable<
  GradedPosition[TKey]
>;

const positionsOfEveryKind = (text: () => string): Position[] => {
  const rule = () => ({ id: RECORD_ID, text: text() });
  const tiers = (ideal: Filled<IdealLanguage>) =>
    ({
      source: "tiers",
      tiers: {
        acceptable: { rules: [rule()], ideal },
        fallback: { entries: [{ ...rule(), label: text() }] },
        notAcceptable: { rules: [rule()] },
      },
    }) satisfies Filled<Extract<GradedPart<"standard">, { source: "tiers" }>>;
  const standards = {
    tiers: tiers({ source: "inline", text: text() }),
    reference: {
      source: "reference",
      termKind: "language",
      passages: [
        {
          id: RECORD_ID,
          workspaceId: SCOPE_ID,
          entityId: DOCUMENT_ID,
          fileFieldId: RECORD_ID,
          entityVersionId: VERSION_ID,
          blockId: "b-1",
        },
      ],
    },
  } satisfies {
    [TSource in GradedPart<"standard">["source"]]: Filled<
      Extract<GradedPart<"standard">, { source: TSource }>
    >;
  };
  const checks = {
    presence: { kind: "presence", expectation: "required" },
    constraint: { kind: "constraint", condition: conditionOfEveryPart(text) },
  } satisfies {
    [TKind in DeterministicCheck["kind"]]: Filled<
      Extract<DeterministicCheck, { kind: TKind }>
    >;
  };
  const graded = (
    parts: Pick<GradedPosition, "standard" | "check" | "ask">,
  ): GradedPosition => ({
    ...({
      mode: "graded",
      sourceId: RECORD_ID,
      issue: text(),
      severity: "high",
      purpose: text(),
      guidance: text(),
      negotiation: {
        rationale: text(),
        talkingPoints: [text(), text()],
        escalation: text(),
      },
      sources: [SOURCE],
      enabled: true,
    } satisfies Filled<Omit<GradedPosition, "standard" | "check" | "ask">>),
    ...parts,
  });
  const asks = contentsOfEveryType(text).flatMap((content) =>
    Object.values({
      auto: {
        mode: "auto",
        derived: {
          question: text(),
          content: structuredClone(content),
          rulesHash: "0".repeat(64),
        },
      },
      manual: {
        mode: "manual",
        question: text(),
        content: structuredClone(content),
      },
    } satisfies {
      [TMode in GradedPart<"ask">["mode"]]: Filled<
        Extract<GradedPart<"ask">, { mode: TMode }>
      >;
    }),
  );
  return [
    ...contentsOfEveryType(text).map(
      (content) =>
        ({
          mode: "extract",
          sourceId: RECORD_ID,
          issue: text(),
          ask: { question: text(), content },
          guidance: text(),
          sources: [SOURCE],
          enabled: true,
        }) satisfies Filled<Extract<Position, { mode: "extract" }>>,
    ),
    ...asks.map((ask) =>
      graded({
        ask,
        check: checks.presence,
        standard: tiers({
          source: "clause",
          clauseId: RECORD_ID,
          clauseVersion: 1,
        }),
      }),
    ),
    ...Object.values(standards).map((standard) =>
      graded({
        ask: { mode: "manual", question: text(), content: TEXT_CONTENT },
        check: structuredClone(checks.constraint),
        standard,
      }),
    ),
  ];
};

const playbookAnswers = (): FilledAnswer[] => {
  const text = writer();
  const row = () =>
    ({
      id: RECORD_ID,
      name: text(),
      description: text(),
      status: "approved",
      createdAt: MOMENT,
      updatedAt: MOMENT,
    }) as const;
  const payload = {
    whenToUse: "When to use a playbook.",
    whenNotToUse: "When not to use one.",
    items: [
      {
        ...row(),
        detail: {
          ...row(),
          approvedAt: MOMENT,
          scope: {
            documentTypeKey: text(),
            perspective: text(),
            trigger: text(),
          },
          positions: {
            version: 3,
            items: withReadableSources(positionsOfEveryKind(text), [
              { ...SOURCE, name: text(), workspaceName: text() },
            ]),
          },
        },
      },
    ],
    nextCursor: null,
  } satisfies v.InferInput<typeof LIST_PLAYBOOKS_PROJECTION>;
  return [
    {
      payload: projectionPayload(LIST_PLAYBOOKS_PROJECTION, payload),
      mask: () => {
        maskAll([
          ...runTextFieldSpecs(playbookListTextFieldSpecs(SCOPE_ID), payload),
          ...runTextFieldSpecs(
            playbookPageDetailTextFieldSpecs(SCOPE_ID),
            payload,
          ),
        ]);
      },
    },
  ];
};

type DescribedTemplate = Extract<
  DescribeTemplateResult,
  { conditions: unknown[] }
>;

const templateAnswers = (): FilledAnswer[] => {
  const text = writer();
  const field = {
    visibleWhen: text(),
    label: text(),
    inputType: "text",
    required: true,
    hint: text(),
    lookup: null,
    validation: { pattern: text() },
    source: null,
    aiSeesDocument: true,
    aiPrompt: null,
    aiAdapt: true,
    optionsFrom: text(),
    dateFormat: null,
  } as const satisfies Partial<DescribedTemplate["fields"][number]>;
  const conditions = {
    asked: { kind: "asked", path: text() },
    rule: { kind: "rule", path: text(), condition: text() },
    ai: { kind: "ai", path: text(), prompt: text() },
  } satisfies {
    [TKind in DescribedTemplate["conditions"][number]["kind"]]: Filled<
      Extract<DescribedTemplate["conditions"][number], { kind: TKind }>
    >;
  };
  const payload = {
    templates: [
      {
        name: text(),
        tags: [text(), text()],
        whenToUse: text(),
        whenNotToUse: text(),
        detail: toTemplateDetailPayload(toSafeId<"template">(RECORD_ID), {
          name: text(),
          fields: [
            { ...field, path: text(), options: [text()], aiPrompt: text() },
            {
              ...field,
              path: text(),
              options: [text()],
              lookup: {
                registry: "krs",
                formats: [{ key: text(), template: text() }],
              },
            },
          ],
          conditions: Object.values(conditions),
          computed: [{ path: text(), formula: text() }],
          arrays: [
            {
              path: text(),
              itemAliases: [text()],
              itemFieldPaths: [text(), text()],
            },
          ],
          warnings: [
            {
              code: "split_marker",
              path: text(),
              message: text(),
              hint: text(),
            },
          ],
        }),
      },
    ],
  };
  return [
    {
      payload,
      mask: () => {
        maskAll([
          ...runTextFieldSpecs(
            buildTemplateListTextFieldSpecs(SCOPE_ID),
            payload,
          ),
          ...runTextFieldSpecs(
            templatePageDetailTextFieldSpecs(SCOPE_ID),
            payload,
          ),
        ]);
      },
    },
  ];
};

const previewAnswers = (): FilledAnswer[] => {
  const text = writer();
  const named = () => ({ path: text(), label: text() });
  const conditions = [
    {
      ...named(),
      state: "decided",
      value: true,
      decidedBy: "decision_model",
      probability: 1,
    },
    { ...named(), state: "decided", value: true, decidedBy: "user" },
    { ...named(), state: "undecided", reason: "refusal" },
  ] satisfies readonly Filled<TemplateConditionPreviewOutput>[];
  const payload = { conditions, model: "model-1" };
  return [
    {
      payload,
      mask: () => {
        maskAll(
          runTextFieldSpecs(
            buildPreviewConditionsTextFieldSpecs(SCOPE_ID),
            payload,
          ),
        );
      },
    },
  ];
};

const annotationAnswers = (): FilledAnswer[] => {
  const text = writer();
  const payload = projectionPayload(LIST_READER_ANNOTATIONS_PROJECTION, {
    annotations: [
      {
        annotationId: RECORD_ID,
        updatedAt: MOMENT,
        kind: "comment",
        color: "yellow",
        style: "highlight",
        body: text(),
        visibility: "shared",
        mine: true,
        authorName: text(),
        createdAt: MOMENT,
        passages: Object.values({
          placed: { placement: "placed", anchor: "p-1", quote: text() },
          orphaned: {
            placement: "orphaned",
            reason: "quote_not_found",
            quote: text(),
          },
        } satisfies {
          [TPlacement in ListedPassage["placement"]]: Filled<
            Extract<ListedPassage, { placement: TPlacement }>
          >;
        }),
      },
    ],
    nextCursor: null,
  });
  return [
    {
      payload,
      mask: () => {
        maskAll(
          runTextFieldSpecs(readerAnnotationTextFieldSpecs(SCOPE_ID), payload),
        );
      },
    },
  ];
};

export const FILLED_ANSWERS: Readonly<
  Partial<Record<AnonymizingMcpToolName, () => FilledAnswer[]>>
> = {
  list_playbooks: playbookAnswers,
  list_reader_annotations: annotationAnswers,
  list_templates: templateAnswers,
  preview_template_conditions: previewAnswers,
  read_document: documentAnswers,
};
