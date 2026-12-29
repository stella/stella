import Bold from "@tiptap/extension-bold";
import Document from "@tiptap/extension-document";
import Heading from "@tiptap/extension-heading";
import Italic from "@tiptap/extension-italic";
import { BulletList, ListItem, OrderedList } from "@tiptap/extension-list";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { closeHistory, history, undo, undoDepth } from "@tiptap/pm/history";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import type { Command } from "@tiptap/pm/state";
import { getSchema } from "@tiptap/react";
import type { JSONContent } from "@tiptap/react";
import { describe, expect, expectTypeOf, test } from "bun:test";
import * as fc from "fast-check";

import { CLAUSE_NUMBERING_LEVEL_LIMITS } from "@stll/api-contract";
import type { FolioAIEditOperation } from "@stll/folio-core";
import { assertProperty } from "@stll/property-testing";
import { assertNever } from "@stll/template-conditions";

import type { ClauseParagraph } from "@/components/templates/clause-editor-types";
import {
  formatMarker,
  loopOpenTag,
} from "@/routes/knowledge/-components/template-markers";

import {
  buildTrackedChangeDoc,
  hasAlignedClauseStructure,
  isRewriteStale,
  nonHistoricalDispatch,
  resolveRewriteBaseline,
  reviewResolutionStatus,
  settleReviewPersist,
} from "./clause-ai-tracked-changes";
import { CLAUSE_DIRECTIVE_NODE } from "./clause-directive-extension";
import { clauseBodyToTipTap, tipTapToClauseBody } from "./clause-editor-tiptap";
import {
  acceptAIEditRevision,
  acceptAllChanges,
  rejectAIEditRevision,
} from "./clause-tracked-change-commands";

const trackedChangeSchema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*" },
    text: { inline: true },
  },
  marks: {
    bold: {},
    italic: {},
    insertion: {
      attrs: {
        revisionId: {},
        author: { default: "" },
        date: { default: null },
      },
    },
    deletion: {
      attrs: {
        revisionId: {},
        author: { default: "" },
        date: { default: null },
      },
    },
  },
});

const applyTrackedCommand = (
  doc: JSONContent,
  command: Command,
): EditorState => {
  const state = EditorState.create({
    schema: trackedChangeSchema,
    doc: trackedChangeSchema.nodeFromJSON(doc),
  });
  let nextState = state;
  const applied = command(state, (transaction) => {
    nextState = state.apply(transaction);
  });
  expect(applied).toBe(true);
  return nextState;
};

const trackedRuns = (
  node: JSONContent,
  out: { text: string; mark: string | null; revisionId: unknown }[] = [],
) => {
  if (node.type === "text" && typeof node.text === "string") {
    const mark = node.marks?.find(
      (candidate) =>
        candidate.type === "insertion" || candidate.type === "deletion",
    );
    out.push({
      text: node.text,
      mark: mark?.type ?? null,
      revisionId: mark?.attrs?.["revisionId"],
    });
  }
  for (const child of node.content ?? []) {
    trackedRuns(child, out);
  }
  return out;
};

/** The tag text the api would have extracted for this directive, written
 *  through the Studio's writer so the fixtures cannot drift from the
 *  grammar. */
const directiveText = (
  kind: NonNullable<ClauseParagraph["directiveKind"]>,
  expr: string,
): string => {
  switch (kind) {
    case "if":
    case "elif":
      return formatMarker({ kind, expr, filters: [] });
    case "for":
      return loopOpenTag(expr);
    case "else":
    case "endif":
    case "endfor":
      return formatMarker({ kind });
    default:
      return assertNever(kind);
  }
};

const directive = (
  directiveKind: NonNullable<ClauseParagraph["directiveKind"]>,
  directiveExpression: string,
): ClauseParagraph => ({
  text: directiveText(directiveKind, directiveExpression),
  isDirective: true,
  directiveKind,
  directiveExpression,
});

const clauseSchema = getSchema([
  Document,
  Paragraph,
  Text,
  Heading,
  BulletList,
  OrderedList,
  ListItem,
  Bold,
  Italic,
]);

/** A run without text says nothing, and plain runs say what the text says. */
const withoutBlankRuns = ({
  runs = [],
  ...paragraph
}: ClauseParagraph): ClauseParagraph => {
  const kept = runs.filter((run) => run.text !== "");
  return kept.some((run) => run.bold || run.italic)
    ? { ...paragraph, runs: kept }
    : paragraph;
};

describe("clause body ⇄ TipTap round-trip", () => {
  test("directives survive as atomic nodes at their position", () => {
    const body: ClauseParagraph[] = [
      directive("if", "is_company"),
      { text: "Company clause" },
      directive("else", ""),
      { text: "Individual clause" },
      directive("endif", ""),
    ];

    const doc = clauseBodyToTipTap(body);
    // Directives are real nodes, not stripped.
    expect(doc.content?.map((n) => n.type)).toEqual([
      CLAUSE_DIRECTIVE_NODE,
      "paragraph",
      CLAUSE_DIRECTIVE_NODE,
      "paragraph",
      CLAUSE_DIRECTIVE_NODE,
    ]);
    // And they round-trip back unchanged, in order.
    expect(tipTapToClauseBody(doc)).toEqual(body);
  });

  test("a directive carries its kind/expression/text on the node", () => {
    const doc = clauseBodyToTipTap([directive("for", "items")]);
    expect(doc.content?.at(0)).toEqual({
      type: CLAUSE_DIRECTIVE_NODE,
      attrs: {
        kind: "for",
        expression: "items",
        text: loopOpenTag("items"),
      },
    });
  });

  test("bold/italic runs and headings round-trip", () => {
    const body: ClauseParagraph[] = [
      { text: "Title", style: "heading", level: 2 },
      {
        text: "bold then plain",
        runs: [{ text: "bold", bold: true }, { text: " then plain" }],
      },
    ];
    expect(tipTapToClauseBody(clauseBodyToTipTap(body))).toEqual(body);
  });

  test("every text, blank or not, comes back from the editor as it was", async () => {
    const text = fc.oneof(fc.constant(""), fc.string({ maxLength: 12 }));
    const runs = fc.array(
      fc.record(
        { text, bold: fc.constant(true), italic: fc.constant(true) },
        { requiredKeys: ["text"] },
      ),
      { maxLength: 4 },
    );
    const paragraph: fc.Arbitrary<ClauseParagraph> = fc.oneof(
      fc.record({ text }),
      fc.record({
        text,
        style: fc.constant("heading"),
        level: fc.integer({ min: 1, max: 3 }),
      }),
      fc.record({
        text,
        listKind: fc.constantFrom("bullet" as const, "ordered" as const),
        numbering: fc.constant({ kind: "levelOnly" as const, ilvl: 0 }),
      }),
      runs.map((parts) => ({
        text: parts.map((run) => run.text).join(""),
        runs: parts,
      })),
    );
    await assertProperty(
      "every text, blank or not, comes back from the editor as it was",
      fc.property(
        fc.array(paragraph, { minLength: 1, maxLength: 6 }),
        (body) => {
          const doc = clauseBodyToTipTap(body);
          expect(tipTapToClauseBody(doc)).toEqual(body.map(withoutBlankRuns));
          // The editor itself takes the document: a text node needs text.
          clauseSchema.nodeFromJSON(doc).check();
        },
      ),
    );
  });

  test("a flat bullet list round-trips as bulletList > listItem > paragraph", () => {
    const body: ClauseParagraph[] = [
      {
        text: "First",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
      {
        text: "Second",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
    ];

    const doc = clauseBodyToTipTap(body);
    expect(doc.content?.at(0)).toEqual({
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "First" }] },
          ],
        },
        {
          type: "listItem",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "Second" }] },
          ],
        },
      ],
    });
    expect(tipTapToClauseBody(doc)).toEqual(body);
  });

  test("an ordered list round-trips and keeps its kind", () => {
    const body: ClauseParagraph[] = [
      {
        text: "One",
        listKind: "ordered",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
      {
        text: "Two",
        listKind: "ordered",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
    ];

    const doc = clauseBodyToTipTap(body);
    expect(doc.content?.at(0)?.type).toBe("orderedList");
    expect(tipTapToClauseBody(doc)).toEqual(body);
  });

  test("nested list levels round-trip losslessly", () => {
    const body: ClauseParagraph[] = [
      {
        text: "Top",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
      {
        text: "Child",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 1 },
      },
      {
        text: "Grandchild",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 2 },
      },
      {
        text: "Back to top",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
    ];

    expect(tipTapToClauseBody(clauseBodyToTipTap(body))).toEqual(body);
  });

  test("list nesting past the deepest supported level stays at that level", () => {
    const depth = 10;
    const paragraph = (text: string): JSONContent => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    });
    let list: JSONContent | null = null;
    for (let index = depth - 1; index >= 0; index -= 1) {
      const item: JSONContent = {
        type: "listItem",
        content: [paragraph(`Level ${index}`), ...(list ? [list] : [])],
      };
      list = { type: "orderedList", content: [item] };
    }
    if (!list) {
      throw new Error("expected a nested list");
    }

    const body = tipTapToClauseBody({ type: "doc", content: [list] });

    const levels = body.map((p) =>
      p.numbering?.kind === "levelOnly" ? p.numbering.ilvl : null,
    );
    expect(CLAUSE_NUMBERING_LEVEL_LIMITS.max).toBe(8);
    expect(levels).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 8]);
    expect(body.map((p) => p.text)).toEqual(
      Array.from({ length: depth }, (_, index) => `Level ${index}`),
    );
    for (const level of levels) {
      expect(level).toBeGreaterThanOrEqual(CLAUSE_NUMBERING_LEVEL_LIMITS.min);
      expect(level).toBeLessThanOrEqual(CLAUSE_NUMBERING_LEVEL_LIMITS.max);
    }
  });

  test("a nested ordered list inside a bullet list round-trips", () => {
    const body: ClauseParagraph[] = [
      {
        text: "Bullet",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
      {
        text: "Numbered child",
        listKind: "ordered",
        numbering: { kind: "levelOnly", ilvl: 1 },
      },
      {
        text: "Another bullet",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
    ];

    expect(tipTapToClauseBody(clauseBodyToTipTap(body))).toEqual(body);
  });

  test("list items keep run formatting", () => {
    const body: ClauseParagraph[] = [
      {
        text: "bold item",
        runs: [{ text: "bold", bold: true }, { text: " item" }],
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
    ];

    expect(tipTapToClauseBody(clauseBodyToTipTap(body))).toEqual(body);
  });

  test("lists interleave with paragraphs and directives", () => {
    const body: ClauseParagraph[] = [
      { text: "Intro" },
      directive("if", "x"),
      {
        text: "Item A",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
      {
        text: "Item B",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
      directive("endif", ""),
      { text: "Outro" },
    ];

    expect(tipTapToClauseBody(clauseBodyToTipTap(body))).toEqual(body);
  });

  test("reordering reflects the editor's order — no stale-index resurrection", () => {
    // What the editor doc looks like after the author drags the directive
    // block below the paragraph: the converter must honor that order, not
    // restore the directive to where it originally sat.
    const reorderedDoc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Body first" }] },
        {
          type: CLAUSE_DIRECTIVE_NODE,
          attrs: {
            kind: "if",
            expression: "x",
            text: formatMarker({ kind: "if", expr: "x", filters: [] }),
          },
        },
      ],
    };
    expect(tipTapToClauseBody(reorderedDoc)).toEqual([
      { text: "Body first" },
      directive("if", "x"),
    ]);
  });

  test("serialization keeps insertions and drops unresolved deletions", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "old wording",
              marks: [{ type: "deletion", attrs: { revisionId: 1 } }],
            },
            {
              type: "text",
              text: "new wording",
              marks: [{ type: "insertion", attrs: { revisionId: 1 } }],
            },
          ],
        },
      ],
    };

    expect(tipTapToClauseBody(doc)).toEqual([{ text: "new wording" }]);
  });
});

describe("buildTrackedChangeDoc", () => {
  test("rejecting restores the baseline and accepting keeps the rewrite", () => {
    const baseline = [{ text: "The seller pays." }];
    const revised = [{ text: "The buyer pays." }];

    const rejectedChange = buildTrackedChangeDoc(baseline, revised);
    const rejectedState = applyTrackedCommand(
      rejectedChange.doc,
      rejectAIEditRevision(rejectedChange.revisionIds),
    );
    expect(tipTapToClauseBody(rejectedState.doc.toJSON())).toEqual(baseline);

    const acceptedChange = buildTrackedChangeDoc(baseline, revised);
    const acceptedState = applyTrackedCommand(
      acceptedChange.doc,
      acceptAIEditRevision(acceptedChange.revisionIds),
    );
    expect(tipTapToClauseBody(acceptedState.doc.toJSON())).toEqual(revised);
  });

  test("rejecting preserves formatting across a changed run boundary", () => {
    const baseline: ClauseParagraph[] = [
      {
        text: "Bold old plain",
        runs: [
          { text: "Bold", bold: true },
          { text: " old", italic: true },
          { text: " plain" },
        ],
      },
    ];
    const revised = [{ text: "Bold new plain" }];

    const trackedChange = buildTrackedChangeDoc(baseline, revised);
    const rejectedState = applyTrackedCommand(
      trackedChange.doc,
      rejectAIEditRevision(trackedChange.revisionIds),
    );

    expect(tipTapToClauseBody(rejectedState.doc.toJSON())).toEqual(baseline);
  });

  test("structural alignment includes list and directive metadata", () => {
    expect(
      hasAlignedClauseStructure(
        [
          {
            text: "Item",
            listKind: "bullet",
            numbering: { kind: "levelOnly", ilvl: 0 },
          },
        ],
        [
          {
            text: "Rewritten",
            listKind: "ordered",
            numbering: { kind: "levelOnly", ilvl: 0 },
          },
        ],
      ),
    ).toBe(false);
    expect(
      hasAlignedClauseStructure(
        [directive("if", "company")],
        [directive("if", "person")],
      ),
    ).toBe(false);
  });

  test("only changed paragraphs carry tracked-change marks", () => {
    const baseline: ClauseParagraph[] = [
      { text: "The seller shall indemnify the buyer." },
      { text: "This stays the same." },
    ];
    const revised: ClauseParagraph[] = [
      { text: "Each party shall indemnify the other." },
      { text: "This stays the same." },
    ];

    const { doc, revisionIds } = buildTrackedChangeDoc(baseline, revised);
    expect(revisionIds).toHaveLength(1);

    const runs = trackedRuns(doc);
    expect(
      runs.some((run) => run.text.includes("stays the same") && run.mark),
    ).toBe(false);
    expect(runs.some((run) => run.mark === "deletion")).toBe(true);
    expect(runs.some((run) => run.mark === "insertion")).toBe(true);
  });

  test("one paragraph edit shares one revision id", () => {
    const { doc, revisionIds } = buildTrackedChangeDoc(
      [{ text: "alpha beta gamma" }],
      [{ text: "alpha delta gamma" }],
    );

    expect(revisionIds).toHaveLength(1);
    const markedRevisionIds = new Set(
      trackedRuns(doc)
        .filter((run) => run.mark !== null)
        .map((run) => run.revisionId),
    );
    expect(markedRevisionIds.size).toBe(1);
  });

  test("directives stay unmarked without shifting paragraph alignment", () => {
    const baseline: ClauseParagraph[] = [
      directive("if", "x"),
      { text: "Original wording here." },
      directive("endif", ""),
    ];
    const revised: ClauseParagraph[] = [
      directive("if", "x"),
      { text: "Replaced wording here." },
      directive("endif", ""),
    ];

    const { doc, revisionIds } = buildTrackedChangeDoc(baseline, revised);
    expect(revisionIds).toHaveLength(1);
    expect(
      doc.content?.filter((node) => node.type === CLAUSE_DIRECTIVE_NODE),
    ).toHaveLength(2);
    expect(trackedRuns(doc).some((run) => run.mark === "insertion")).toBe(true);
  });

  test("a changed list paragraph receives the tracked-change marks", () => {
    const baseline: ClauseParagraph[] = [
      { text: "Lead in." },
      {
        text: "first item",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
      {
        text: "second item",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
    ];
    const revised: ClauseParagraph[] = [
      { text: "Lead in." },
      {
        text: "first item",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
      {
        text: "second item revised",
        listKind: "bullet",
        numbering: { kind: "levelOnly", ilvl: 0 },
      },
    ];

    const { doc, revisionIds } = buildTrackedChangeDoc(baseline, revised);
    const runs = trackedRuns(doc);
    expect(revisionIds).toHaveLength(1);
    expect(
      runs.some(
        (run) => run.mark === "insertion" && run.text.includes("revised"),
      ),
    ).toBe(true);
    expect(
      runs.some((run) => run.mark !== null && run.text.includes("Lead in")),
    ).toBe(false);
  });
});

describe("rewrite baseline sourced from live editor content", () => {
  // Regression: the AI-rewrite baseline used to come from the `content`
  // prop (server/query state), which lags behind an unsaved edit sitting in
  // the editor during the debounced-autosave window. Building the rewrite
  // (and the tracked-change diff) against that stale prop, then applying
  // the accept, silently discarded the user's unsaved edit.

  test("a fresh prompt sources the baseline from the live body, not a separately-tracked value", () => {
    const liveBody: ClauseParagraph[] = [{ text: "Live unsaved edit." }];
    expect(resolveRewriteBaseline({ status: "prompting" }, liveBody)).toBe(
      liveBody,
    );
  });

  test("a regenerate reuses the open review's own baseline, not the live (tracked-change) doc", () => {
    const reviewBaseline: ClauseParagraph[] = [{ text: "Pre-review text." }];
    const liveTrackedDoc: ClauseParagraph[] = [
      { text: "Pre-review text. AI insert." },
    ];
    expect(
      resolveRewriteBaseline(
        { status: "reviewing", baseline: reviewBaseline },
        liveTrackedDoc,
      ),
    ).toBe(reviewBaseline);
  });

  test("isRewriteStale is false while the live doc still matches the captured baseline", () => {
    const baseline: ClauseParagraph[] = [{ text: "Baseline text." }];
    const stillMatching: ClauseParagraph[] = [{ text: "Baseline text." }];
    expect(isRewriteStale(stillMatching, baseline)).toBe(false);
  });

  test("isRewriteStale fires when the live doc changes during generation — the content-changed abort path", () => {
    const baseline: ClauseParagraph[] = [{ text: "Baseline text." }];
    const changedDuringGeneration: ClauseParagraph[] = [
      { text: "Changed mid-generation." },
    ];
    expect(isRewriteStale(changedDuringGeneration, baseline)).toBe(true);
  });

  test("a rewrite built from the live (unsaved) body diffs against that body, not a stale server body", () => {
    // The editor holds an unsaved edit that hasn't reached the server yet —
    // `detail.body` (the stale server prop) still has the original text.
    const staleServerBody: ClauseParagraph[] = [
      { text: "Buyer must pay within 30 days." },
    ];
    const liveUnsavedBody: ClauseParagraph[] = [
      { text: "Seller must pay on delivery." },
    ];
    const aiRewritten: ClauseParagraph[] = [
      { text: "Seller must pay within 10 days of delivery." },
    ];

    const baseline = resolveRewriteBaseline(
      { status: "prompting" },
      liveUnsavedBody,
    );
    expect(baseline).toEqual(liveUnsavedBody);
    expect(baseline).not.toEqual(staleServerBody);

    const { doc, revisionIds } = buildTrackedChangeDoc(baseline, aiRewritten);
    expect(revisionIds).toHaveLength(1);

    // Rejecting the AI's hunk must restore the user's unsaved edit exactly —
    // not the stale server body. Had the baseline wrongly been
    // `staleServerBody`, accepting the suggestion would have replaced the
    // editor's live content with a doc diffed against text the user had
    // already changed away from: the unsaved edit would be gone the moment
    // the suggestion applied, with no tracked-change hunk left to reject it
    // back.
    const rejectedState = applyTrackedCommand(
      doc,
      rejectAIEditRevision(revisionIds),
    );
    expect(tipTapToClauseBody(rejectedState.doc.toJSON())).toEqual(
      liveUnsavedBody,
    );
  });
});

describe("undo history around AI review resolution", () => {
  test("resolving a review leaves nothing to undo — the resolved state persists", () => {
    const original: ClauseParagraph[] = [{ text: "Original sentence." }];
    const revisedByAi: ClauseParagraph[] = [{ text: "Revised sentence." }];

    let state = EditorState.create({
      schema: trackedChangeSchema,
      doc: trackedChangeSchema.nodeFromJSON(clauseBodyToTipTap(original)),
      plugins: [history()],
    });
    expect(undoDepth(state)).toBe(0);

    // Entering review replaces the whole doc with the tracked-change doc.
    // That transaction must be excluded from history (closeHistory forces
    // a fresh group so a real-world time gap — the in-flight AI request —
    // can't accidentally merge it with anything else).
    const { doc: trackedDoc, revisionIds } = buildTrackedChangeDoc(
      original,
      revisedByAi,
    );
    expect(revisionIds.length).toBeGreaterThan(0);
    state = state.apply(
      closeHistory(state.tr)
        .replaceWith(
          0,
          state.doc.content.size,
          trackedChangeSchema.nodeFromJSON(trackedDoc),
        )
        .setMeta("addToHistory", false),
    );
    expect(undoDepth(state)).toBe(0);

    // Resolve (accept all) through the same dispatch-wrapping helper the
    // editor's resolve commands use — also excluded from history.
    const beforeResolve = state;
    let resolved = state;
    const applied = acceptAllChanges()(
      beforeResolve,
      nonHistoricalDispatch((tr) => {
        resolved = beforeResolve.apply(closeHistory(tr));
      }),
    );
    expect(applied).toBe(true);
    state = resolved;
    expect(tipTapToClauseBody(state.doc.toJSON())).toEqual(revisedByAi);

    // The whole review round-trip (entering it and resolving it) left
    // nothing undoable: Cmd+Z right after resolving does nothing, so the
    // resolved state persists instead of restoring the tracked-change doc.
    expect(undoDepth(state)).toBe(0);
    const noopUndo = undo(state, () => {
      throw new Error("undo should not have found anything to dispatch");
    });
    expect(noopUndo).toBe(false);

    // A real edit made after resolving is a normal, historical event: it
    // undoes on its own, without resurrecting any tracked-change marks.
    const afterResolve = state;
    state = state.apply(
      state.tr.insertText(" User note.", state.doc.content.size - 1),
    );
    expect(tipTapToClauseBody(state.doc.toJSON())).toEqual([
      { text: "Revised sentence. User note." },
    ]);
    expect(undoDepth(state)).toBe(1);

    let undone = state;
    const undoApplied = undo(state, (tr) => {
      undone = state.apply(tr);
    });
    expect(undoApplied).toBe(true);
    expect(tipTapToClauseBody(undone.doc.toJSON())).toEqual(
      tipTapToClauseBody(afterResolve.doc.toJSON()),
    );
    expect(
      trackedRuns(undone.doc.toJSON()).every((run) => run.mark === null),
    ).toBe(true);
  });
});

describe("review resolution → persist gating", () => {
  // Regression for the race where `reviewStatus` flipped to "resolved" the
  // instant the final hunk resolved, while the accepted body's persist was
  // still in flight — a version save could fire in that window and snapshot
  // the stale pre-AI body. `reviewResolutionStatus` + `settleReviewPersist`
  // together keep the caller's reported status at "persisting" (which
  // version-save actions must treat identically to "pending") until the
  // persist settles — but only for callers that actually have an
  // incremental persist path (`onReviewResolved`); see below for the
  // no-handler case.

  test("a changed resolution reports 'persisting' when a persist handler exists — the caller must still gate on it", () => {
    expect(reviewResolutionStatus(true, true)).toBe("persisting");
  });

  test("an unchanged resolution (e.g. reject-all back to baseline) needs no persist, handler or not", () => {
    expect(reviewResolutionStatus(false, true)).toBe("resolved");
    expect(reviewResolutionStatus(false, false)).toBe("resolved");
  });

  // Regression for `ClauseFormDialog`: it has no `onReviewResolved` (the
  // form persists the body later, on submit), but the last round moved the
  // "resolved" emission into that handler's own persist call. With no
  // handler to ever call it, a changed resolution reported "persisting" and
  // nothing lifted it — the dialog's Save button stayed disabled forever.
  // Without a persist handler there is no async persist to gate on, so a
  // changed resolution must report "resolved" immediately.
  test("a changed resolution reports 'resolved' immediately when there is no persist handler", () => {
    expect(reviewResolutionStatus(true, false)).toBe("resolved");
  });

  // `settleReviewPersist` only runs `persist` and hands an unexpected
  // exception to `reportFailure`; it never reports "resolved" itself. Reporting success is the
  // `persist` callback's own job (mirroring `ClauseBodyEditor.saveBody`,
  // which calls `onReviewStatusChange("resolved")` only once its POST
  // actually succeeds) — this is the load-bearing part of the fix: a naive
  // `.then(() => report("resolved"))` chained onto `settleReviewPersist`
  // would report success even when `persist` failed.

  test("accept-final-hunk: version save stays blocked until the persist resolves, then the persist's own success unblocks it", async () => {
    let resolvePersist: () => void = () => {
      throw new Error("resolvePersist called before assignment");
    };
    // Mirrors the real persist call: it reports "resolved" itself, from
    // inside the callback, only once it actually succeeds.
    const persist = async () =>
      new Promise<void>((resolve) => {
        resolvePersist = () => {
          reported = "resolved";
          resolve();
        };
      });

    // Mirrors the caller: report "persisting" synchronously on resolution...
    let reported: "resolved" | "persisting" = reviewResolutionStatus(
      true,
      true,
    );
    expect(reported).toBe("persisting");

    const settled = settleReviewPersist(persist, () => {});

    // ...and version-save actions (gated on reported !== "resolved") stay
    // blocked while the persist is still in flight.
    expect(reported).toBe("persisting");

    resolvePersist();
    await settled;

    expect(reported).toBe("resolved");
  });

  test("a persist failure leaves the gate blocked — settleReviewPersist does not report resolved on its own", async () => {
    const persist = async () => {
      throw new Error("save failed");
    };

    // The real persist call (saveBody) only touches `reported` on success;
    // a failure surfaces its own toast and never reaches that line, so
    // `reported` must stay at "persisting" even once `settleReviewPersist`
    // has reported the rejection and settled.
    const reported: "resolved" | "persisting" = reviewResolutionStatus(
      true,
      true,
    );
    await settleReviewPersist(persist, () => {});

    expect(reported).toBe("persisting");
  });

  test("no permanent wedge: a later successful retry through the same persist path lifts a gate stranded by an earlier failure", async () => {
    let reported: "resolved" | "persisting" = reviewResolutionStatus(
      true,
      true,
    );
    expect(reported).toBe("persisting");

    // First attempt fails (e.g. the initial accept-all flush) — the toast
    // fires elsewhere; the gate stays blocked.
    await settleReviewPersist(
      async () => {
        throw new Error("save failed");
      },
      () => {},
    );
    expect(reported).toBe("persisting");

    // The user keeps editing; the body editor's normal debounced/blur
    // autosave retries the same persist call (same shape as saveBody) and
    // succeeds this time, reporting "resolved" itself.
    await settleReviewPersist(
      async () => {
        reported = "resolved";
      },
      () => {},
    );
    expect(reported).toBe("resolved");
  });

  test("reports a persist that throws a network error", async () => {
    const networkError = new TypeError("Failed to fetch");
    const failures: unknown[] = [];

    await settleReviewPersist(
      async () => {
        throw networkError;
      },
      (error) => {
        failures.push(error);
      },
    );

    expect(failures).toEqual([networkError]);
  });

  test("does not report a persist aborted by a newer save", async () => {
    const failures: unknown[] = [];

    await settleReviewPersist(
      async () => {
        throw new DOMException("The operation was aborted.", "AbortError");
      },
      (error) => {
        failures.push(error);
      },
    );

    expect(failures).toEqual([]);
  });
});

test("persisted clause numbering agrees with Folio paragraph edits", () => {
  type ParagraphEdit = Extract<
    FolioAIEditOperation,
    { type: "setBlockParagraphProperties" }
  >;
  type FolioLevel = Extract<
    ParagraphEdit["properties"]["numbering"],
    { kind: "levelOnly" }
  >;
  type ClauseLevel = NonNullable<ClauseParagraph["numbering"]>;
  expectTypeOf<ClauseLevel>().toExtend<FolioLevel>();
  expectTypeOf<FolioLevel>().toExtend<ClauseLevel>();
});
