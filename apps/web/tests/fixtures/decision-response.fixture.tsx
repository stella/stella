import { createElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import * as v from "valibot";

import { decisionBodySourceSchema } from "@stll/api-contract/case-law-body-source";
import { COURT_TIER_LABELS } from "@stll/api-contract/case-law-court-tiers";
import { DECISION_JUDGE_ROLES } from "@stll/api-contract/case-law-judges";
import {
  DECISION_BODY_UNAVAILABLE_REASON,
  TEXT_ABSENCE_REASONS,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import type { AnnotationAnchorSource } from "@stll/decision-reader/annotation-anchors";
import { DecisionText } from "@stll/decision-reader/decision-text";
import type { ReaderDecision } from "@stll/decision-reader/reader-types";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { renderReaderFixture } from "../../../../packages/decision-reader/tests/reader-adapters";
import { selectionAnchorsFrom } from "../../src/components/legal-reader/annotations/selection-anchor";

const field = v.variant("type", [
  v.object({ type: v.literal(TEXT_FIELD_TYPE.PRESENT), text: v.string() }),
  v.object({
    type: v.literal(TEXT_FIELD_TYPE.ABSENT),
    reason: v.picklist(TEXT_ABSENCE_REASONS),
  }),
]);
// A fixed test transport validates the actual reader input without importing
// the server's handler/type graph into this DOM workspace.
const reader = v.object({
  id: v.string(),
  caseNumber: v.string(),
  caseNumberType: v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
  country: v.string(),
  court: v.string(),
  courtAbbreviation: v.nullable(v.string()),
  courtTier: v.picklist(COURT_TIER_LABELS),
  documentAst: v.unknown(),
  documentPending: v.boolean(),
  documentReadFailed: v.boolean(),
  documentUnavailable: v.boolean(),
  bodyUnavailableReason: v.optional(
    v.nullable(v.enum(DECISION_BODY_UNAVAILABLE_REASON)),
  ),
  fulltext: v.nullable(v.string()),
  language: v.string(),
  sourceAttributionUrl: v.nullable(v.string()),
  bodySource: v.exactOptional(decisionBodySourceSchema),
  judges: v.array(
    v.object({
      name: v.string(),
      role: v.picklist(DECISION_JUDGE_ROLES),
      judgeId: v.nullable(v.string()),
      portrait: v.nullable(
        v.object({ url: v.string(), attribution: v.string() }),
      ),
    }),
  ),
  textFields: v.object({
    abstract: field,
    headnote: field,
    legalSentence: field,
    summary: field,
  }),
});
const input = v.parse(
  v.object({
    decision: reader,
    views: v.pipe(
      v.array(
        v.object({ showReaderControls: v.boolean(), annotated: v.boolean() }),
      ),
      v.minLength(1),
      v.maxLength(4),
    ),
  }),
  await Bun.stdin.json(),
);
const decision: ReaderDecision = input.decision;
const first = parseDocumentAst(decision.documentAst)?.blocks.find(
  (block) => "inlines" in block,
);
const rendered = input.views.map(({ showReaderControls, annotated }) => {
  const annotations: AnnotationAnchorSource[] =
    !annotated || first === undefined
      ? []
      : [
          {
            id: "capture-annotation",
            kind: "comment",
            blockAnchorId: first.anchorId,
            quote: first.plainText,
            startOffset: 0,
            endOffset: first.plainText.length,
            color: null,
            style: null,
            activationLabel: "Open capture annotation",
          },
        ];
  return {
    showReaderControls,
    annotated,
    html: renderReaderFixture(
      createElement(DecisionText, {
        decision,
        decisionId: decision.id,
        isHydrated: showReaderControls,
        annotationAnchors: annotations,
        onAnnotationActivate: () => undefined,
        placements: {
          anchorsByPieceId: {},
          provisionsByAnchorId: new Map(),
          failures: [],
        },
      }),
    ),
  };
});
// Browser globals appear only after every SSR render has completed.
GlobalRegistrator.register();
const views = rendered.map((view) => {
  const parsed = new DOMParser().parseFromString(
    `<!doctype html><html><body>${view.html}</body></html>`,
    "text/html",
  );
  const root = document.createElement("article");
  root.append(...parsed.body.childNodes);
  document.body.append(root);
  const selection =
    document.getSelection() ?? panic("Missing reader selection");
  const range = document.createRange();
  range.selectNodeContents(root);
  selection.addRange(range);
  const quotes = new Map(
    selectionAnchorsFrom(selection, root).map(({ blockAnchorId, quote }) => [
      blockAnchorId,
      quote,
    ]),
  );
  const owners = [...root.querySelectorAll<HTMLElement>("[data-anchor]")].map(
    (element) => {
      const anchorId = element.dataset["anchor"] ?? "";
      return {
        anchorId,
        id: element.getAttribute("id"),
        text: quotes.get(anchorId) ?? "",
      };
    },
  );
  selection.removeAllRanges();
  root.remove();
  return { ...view, owners };
});
await unregisterDomEnvironment();
process.stdout.write(JSON.stringify(views));
