import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import type {
  FolioAIEditApplyMode,
  FolioAIEditOperation,
} from "@stll/folio-react";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";

import type { DocxEditorRef } from "../docx/app-docx-editor";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { createEmptyDocument } = await import("@stll/folio-react");
const { createDocx, extractDocxText, parseDocx } =
  await import("@stll/folio-core/server");
const { DocxEditor } = await import("../docx/app-docx-editor");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const englishMessages = await loadLocaleMessages("en");
const { applyReviewChange, readStanding } =
  await import("./review-change-apply.logic");
const { stageReviewSuggestions } = await import("./review-suggestion-staging");

afterEach(() => {
  cleanup();
  releaseUserStorage();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const PAYMENT = "Pay in 30 days.";
const NOTICE = "Give notice by mail.";
const INTEREST = "Late payment bears interest.";
const RATE = "The rate is 8 % a year.";

const write = async (paragraphs: readonly [string, ...string[]]) => {
  const [first, ...rest] = paragraphs;
  const seed = createEmptyDocument({ initialText: first });
  for (const initialText of rest) {
    seed.package.document.content.push(
      ...createEmptyDocument({ initialText }).package.document.content,
    );
  }
  return await createDocx(seed);
};

const openEditor = async (bytes: ArrayBuffer) => {
  cleanup();
  const editorRef = React.createRef<DocxEditorRef>();
  const editor = () => editorRef.current ?? panic("Missing editor");
  render(
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        accessibleName="Review view"
        document={await parseDocx(bytes)}
        ref={editorRef}
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>,
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  return editor;
};
type OpenedEditor = Awaited<ReturnType<typeof openEditor>>;

const snapshotOf = (editor: OpenedEditor) =>
  editor().createAIEditSnapshot() ?? panic("Missing snapshot");

type ClauseOptions = {
  id?: string;
  type?: "insertAfterBlock" | "insertBeforeBlock";
  /** The paragraph it is anchored at. */
  beside: string;
  text: string;
};

/** The operation as the chat made it, on the document it read. */
const proposeClause = (
  editor: OpenedEditor,
  { id = "clause", type = "insertAfterBlock", beside, text }: ClauseOptions,
): FolioAIEditOperation => {
  const { anchors, blocks } = snapshotOf(editor);
  const block =
    blocks.find((candidate) => candidate.text === beside) ??
    panic(`No paragraph ${beside}`);
  return {
    type,
    id,
    blockId: block.id,
    text,
    precondition: {
      blockContentHash: anchors[block.id]?.contentHash ?? panic("No hash"),
    },
  };
};

/** The suggestion as a reload reads it, or, with a snapshot, as proposed. */
const suggestionOf = (
  operation: FolioAIEditOperation,
  fields: Partial<ReviewSuggestion> = {},
): ReviewSuggestion => ({
  applyMode: null,
  area: "Payment",
  blockId: "blockId" in operation ? operation.blockId : "",
  id: operation.id,
  origin: "chat",
  pendingOperation: operation,
  persisted: true,
  preview: { type: "unverified", before: "", after: "" },
  proposalBatchId: "batch",
  revisionIds: null,
  severity: "medium",
  snapshot: null,
  status: "applying",
  summary: "Payment",
  type: operation.type,
  undoHandle: null,
  ...fields,
});

const accept = async (
  editor: OpenedEditor,
  member: ReviewSuggestion,
  mode: FolioAIEditApplyMode,
  others: readonly ReviewSuggestion[] = [],
) => {
  const [{ outcome }] = await act(async () =>
    applyReviewChange({
      editor: editor(),
      members: [member],
      isStanding: readStanding({
        editor: editor(),
        changes: [[member]],
        listed: [member, ...others],
      }).has(member.id),
      mode,
      author: "Reviewer",
    }),
  );
  return outcome;
};

const save = async (editor: OpenedEditor) =>
  (await act(async () => editor().save())) ?? panic("Missing export");

const readParagraphs = async (bytes: ArrayBuffer) =>
  (await extractDocxText(bytes)).paragraphs.map(({ text }) => text);

/** The two sides a clause goes in at, `between` naming the one of the two
 *  paragraphs that has the other on that side. */
const PLACES = [
  {
    type: "insertAfterBlock",
    between: PAYMENT,
    around: (clause: readonly string[]) => [PAYMENT, ...clause],
  },
  {
    type: "insertBeforeBlock",
    between: NOTICE,
    around: (clause: readonly string[]) => [...clause, PAYMENT],
  },
] as const;

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  for (const { type, around } of PLACES) {
    for (const clause of [[INTEREST], [INTEREST, RATE]]) {
      const name = `${mode}, ${type}, ${String(clause.length)} paragraphs`;
      const standing = [...around(clause), NOTICE];

      test(`a clause accepted again after a reload stands once (${name})`, async () => {
        const editor = await openEditor(await write([PAYMENT, NOTICE]));
        const operation = proposeClause(editor, {
          type,
          beside: PAYMENT,
          text: clause.join("\n\n"),
        });
        const first = await accept(editor, suggestionOf(operation), mode);
        expect(first).toMatchObject({
          status: "accepted",
          placement: "inserted",
        });
        const saved = await save(editor);
        expect(await readParagraphs(saved)).toEqual(standing);

        const reopened = await openEditor(saved);
        const again = await accept(reopened, suggestionOf(operation), mode);
        expect(again).toMatchObject({
          status: "accepted",
          placement: "already-there",
          revisionIds: null,
          undoHandle: null,
        });
        expect(await readParagraphs(await save(reopened))).toEqual(standing);
      });
    }
  }

  test(`a clause accepted twice in one tab stands once (${mode})`, async () => {
    const editor = await openEditor(await write([PAYMENT, NOTICE]));
    const operation = proposeClause(editor, {
      beside: PAYMENT,
      text: INTEREST,
    });
    const member = suggestionOf(operation, { snapshot: snapshotOf(editor) });
    await accept(editor, member, mode);
    expect(await accept(editor, member, mode)).toMatchObject({
      placement: "already-there",
    });
    expect(await readParagraphs(await save(editor))).toEqual([
      PAYMENT,
      INTEREST,
      NOTICE,
    ]);
  });

  test(`a clause goes in where only the same text elsewhere, a part or a longer one stands (${mode})`, async () => {
    const documents: [string, ...string[]][] = [
      [PAYMENT, NOTICE, INTEREST, RATE],
      [PAYMENT, INTEREST, NOTICE],
      [PAYMENT, `${INTEREST} And costs.`, RATE],
      [INTEREST, RATE, PAYMENT],
    ];
    for (const paragraphs of documents) {
      const editor = await openEditor(await write(paragraphs));
      const operation = proposeClause(editor, {
        beside: PAYMENT,
        text: `${INTEREST}\n${RATE}`,
      });
      expect(await accept(editor, suggestionOf(operation), mode)).toMatchObject(
        { status: "accepted", placement: "inserted" },
      );
      const at = paragraphs.indexOf(PAYMENT) + 1;
      expect(await readParagraphs(await save(editor))).toEqual(
        paragraphs.toSpliced(at, 0, INTEREST, RATE),
      );
    }
  });
}

test("a clause that is only shown as a suggestion does not count as there", async () => {
  const editor = await openEditor(await write([PAYMENT, NOTICE]));
  const shown = suggestionOf(
    proposeClause(editor, { id: "shown", beside: PAYMENT, text: INTEREST }),
    { status: "pending", snapshot: snapshotOf(editor) },
  );
  const operation = proposeClause(editor, {
    beside: PAYMENT,
    text: INTEREST,
  });
  act(() =>
    stageReviewSuggestions({
      canStage: true,
      editor: editor(),
      managedSuggestionIds: new Set(),
      suggestions: [shown],
      updateSuggestion: () => undefined,
    }),
  );
  expect(editor().getSuggestions()).toHaveLength(1);
  expect(
    await accept(editor, suggestionOf(operation), "tracked-changes"),
  ).toMatchObject({ status: "accepted", placement: "inserted" });
  expect(await readParagraphs(await save(editor))).toEqual([
    PAYMENT,
    INTEREST,
    NOTICE,
  ]);
});

test("a clause with another suggestion shown inside it still counts as there", async () => {
  const editor = await openEditor(await write([PAYMENT, INTEREST, NOTICE]));
  const operation = proposeClause(editor, {
    beside: PAYMENT,
    text: INTEREST,
  });
  const target =
    snapshotOf(editor).blocks.find(({ text }) => text === INTEREST) ??
    panic("Missing clause");
  act(() =>
    stageReviewSuggestions({
      canStage: true,
      editor: editor(),
      managedSuggestionIds: new Set(),
      suggestions: [
        suggestionOf(
          {
            type: "replaceInBlock",
            id: "wording",
            blockId: target.id,
            find: "interest",
            replace: "default interest",
          },
          { status: "pending", snapshot: snapshotOf(editor) },
        ),
      ],
      updateSuggestion: () => undefined,
    }),
  );
  expect(editor().getSuggestions()).toHaveLength(1);
  expect(
    await accept(editor, suggestionOf(operation), "tracked-changes"),
  ).toMatchObject({ placement: "already-there" });
  expect(await readParagraphs(await save(editor))).toEqual([
    PAYMENT,
    INTEREST,
    NOTICE,
  ]);
});

test("a clause the person struck out in tracked changes goes in again", async () => {
  const editor = await openEditor(await write([PAYMENT, INTEREST, NOTICE]));
  const target =
    snapshotOf(editor).blocks.find(({ text }) => text === INTEREST) ??
    panic("Missing clause");
  const operation = proposeClause(editor, {
    beside: PAYMENT,
    text: INTEREST,
  });
  await accept(
    editor,
    suggestionOf({ type: "deleteBlock", id: "strike", blockId: target.id }),
    "tracked-changes",
  );
  expect(
    await accept(editor, suggestionOf(operation), "tracked-changes"),
  ).toMatchObject({ status: "accepted", placement: "inserted" });
});

test("a clause is found behind another one whose text begins like a third", async () => {
  const editor = await openEditor(
    await write([PAYMENT, INTEREST, RATE, NOTICE]),
  );
  const propose = (id: string, text: string) =>
    suggestionOf(proposeClause(editor, { id, beside: PAYMENT, text }));
  expect(
    await accept(editor, propose("notice", NOTICE), "direct", [
      propose("short", INTEREST),
      propose("long", `${INTEREST}\n\n${RATE}`),
    ]),
  ).toMatchObject({ placement: "already-there" });
});

test("one read of the document answers for every clause of an action", async () => {
  const editor = await openEditor(
    await write([PAYMENT, INTEREST, RATE, NOTICE]),
  );
  const propose = (id: string, beside: string, text: string) =>
    suggestionOf(proposeClause(editor, { id, beside, text }));
  const listed = [
    propose("interest", PAYMENT, INTEREST),
    propose("elsewhere", NOTICE, INTEREST),
    propose("rate", INTEREST, RATE),
  ];
  let reads = 0;
  const standing = readStanding({
    editor: {
      createAIEditSnapshot: () => {
        reads += 1;
        return editor().createAIEditSnapshot();
      },
      getEditorRef: () => editor().getEditorRef(),
    },
    changes: listed.map((member) => [member]),
    listed,
  });
  expect([...standing]).toEqual(["interest", "rate"]);
  expect(reads).toBe(1);
});

test("a clause is found behind one that was rejected and left there", async () => {
  const editor = await openEditor(
    await write([PAYMENT, INTEREST, RATE, NOTICE]),
  );
  const propose = (id: string, text: string) =>
    suggestionOf(proposeClause(editor, { id, beside: PAYMENT, text }));
  expect(
    await accept(editor, propose("rate", RATE), "direct", [
      { ...propose("interest", INTEREST), status: "rejected" },
    ]),
  ).toMatchObject({ placement: "already-there" });
});

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  for (const { type, between: beside } of PLACES) {
    test(`two clauses at one place stand once each, whichever comes again first (${mode}, ${type})`, async () => {
      const editor = await openEditor(await write([PAYMENT, NOTICE]));
      const [interest, rate] = [
        suggestionOf(
          proposeClause(editor, { id: "a", type, beside, text: INTEREST }),
        ),
        suggestionOf(
          proposeClause(editor, { id: "b", type, beside, text: RATE }),
        ),
      ];
      await accept(editor, interest, mode, [rate]);
      await accept(editor, rate, mode, [interest]);
      const saved = await save(editor);
      const standing = await readParagraphs(saved);
      expect(standing.toSorted()).toEqual(
        [PAYMENT, INTEREST, RATE, NOTICE].toSorted(),
      );
      for (const [first, second] of [
        [interest, rate],
        [rate, interest],
      ] as const) {
        const reopened = await openEditor(saved);
        await accept(reopened, first, mode, [second]);
        await accept(reopened, second, mode, [first]);
        expect(await readParagraphs(await save(reopened))).toEqual(standing);
      }
    });
  }
}

const TERMS = "Pay in 30 days. Pay by bank transfer.";
const LONGER = "Pay in 60 days. Pay by bank transfer.";

type Replacement =
  | { type: "replaceInBlock"; find: string; replace: string }
  | { type: "replaceBlock"; text: string };

/** The operation as the chat made it on the paragraph with `TERMS`. */
const proposeReplacement = (
  editor: OpenedEditor,
  replacement: Replacement,
): FolioAIEditOperation => {
  const { anchors, blocks } = snapshotOf(editor);
  const block =
    blocks.find(({ text }) => text === TERMS) ?? panic("Missing terms");
  return {
    ...replacement,
    id: "replacement",
    blockId: block.id,
    precondition: {
      blockContentHash: anchors[block.id]?.contentHash ?? panic("No hash"),
    },
  };
};

const IN_PLACE = {
  type: "replaceInBlock",
  find: "30 days",
  replace: "60 days",
} as const satisfies Replacement;
const WHOLE = {
  type: "replaceBlock",
  text: LONGER,
} as const satisfies Replacement;

/** Someone's own edit of the paragraph that reads `from`. */
const editByHand = async (
  editor: OpenedEditor,
  from: string,
  { find, replace }: { find: string; replace: string },
  mode: FolioAIEditApplyMode = "direct",
) => {
  const block =
    snapshotOf(editor).blocks.find(({ text }) => text === from) ??
    panic(`No paragraph ${from}`);
  const outcome = await accept(
    editor,
    suggestionOf({
      type: "replaceInBlock",
      id: "own",
      blockId: block.id,
      find,
      replace,
    }),
    mode,
  );
  expect(outcome.status).toBe("accepted");
};

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  for (const replacement of [IN_PLACE, WHOLE]) {
    test(`a replacement accepted again after a reload stands once (${mode}, ${replacement.type})`, async () => {
      const editor = await openEditor(await write([PAYMENT, TERMS, NOTICE]));
      const operation = proposeReplacement(editor, replacement);
      expect(await accept(editor, suggestionOf(operation), mode)).toMatchObject(
        { status: "accepted", placement: "inserted" },
      );
      const saved = await save(editor);
      const standing = await readParagraphs(saved);

      const reopened = await openEditor(saved);
      expect(
        await accept(reopened, suggestionOf(operation), mode),
      ).toMatchObject({
        status: "accepted",
        placement: "already-there",
        revisionIds: null,
        undoHandle: null,
      });
      expect(await readParagraphs(await save(reopened))).toEqual(standing);
    });

    test(`a replacement in a paragraph changed further by hand is out of date (${mode}, ${replacement.type})`, async () => {
      const editor = await openEditor(await write([TERMS, NOTICE]));
      const operation = proposeReplacement(editor, replacement);
      await accept(editor, suggestionOf(operation), mode);
      await editByHand(editor, LONGER, {
        find: "bank transfer",
        replace: "cheque",
      });
      const reopened = await openEditor(await save(editor));
      expect(
        await accept(reopened, suggestionOf(operation), mode),
      ).toMatchObject({ status: "skipped" });
    });
  }
}

const isStanding = (editor: OpenedEditor, operation: FolioAIEditOperation) => {
  const member = suggestionOf(operation);
  return (
    readStanding({ editor: editor(), changes: [[member]], listed: [member] })
      .size > 0
  );
};

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  for (const replacement of [IN_PLACE, WHOLE]) {
    test(`a replacement with someone's comment inside it is not only the suggestion (${mode}, ${replacement.type})`, async () => {
      const editor = await openEditor(await write([TERMS, NOTICE]));
      const operation = proposeReplacement(editor, replacement);
      await accept(editor, suggestionOf(operation), mode);
      expect(isStanding(editor, operation)).toBe(true);
      const block =
        snapshotOf(editor).blocks.find(({ text }) => text === LONGER) ??
        panic("Missing changed terms");
      const commented = await accept(
        editor,
        suggestionOf({
          type: "commentOnBlock",
          id: "comment",
          blockId: block.id,
          quote: "days",
          comment: { text: "Is that enough?" },
        }),
        mode,
      );
      expect(commented.status).toBe("accepted");
      expect(isStanding(editor, operation)).toBe(false);
      const reopened = await openEditor(await save(editor));
      expect(isStanding(reopened, operation)).toBe(false);
    });
  }

  test(`a replacement that takes words away or changes nothing is not looked for (${mode})`, async () => {
    for (const replacement of [
      { type: "replaceInBlock", find: " Pay by bank transfer.", replace: "" },
      { type: "replaceInBlock", find: "30 days", replace: "30 days" },
      { type: "replaceInBlock", find: "", replace: "30 days" },
      { type: "replaceBlock", text: "" },
      { type: "replaceBlock", text: TERMS },
    ] satisfies Replacement[]) {
      const editor = await openEditor(await write([TERMS, NOTICE]));
      const operation = proposeReplacement(editor, replacement);
      expect(isStanding(editor, operation)).toBe(false);
      await accept(editor, suggestionOf(operation), mode);
      expect(isStanding(editor, operation)).toBe(false);
    }
  });
}

test("a replacement whose words stand only elsewhere is out of date", async () => {
  const documents: { find: string; replace: string; others: string[] }[] = [
    // The same words in another paragraph.
    { find: "30 days", replace: "10 days", others: [LONGER] },
    // The same words at another place of its own paragraph.
    { find: "bank transfer", replace: "cheque in 60 days", others: [] },
  ];
  for (const { find, replace, others } of documents) {
    const editor = await openEditor(await write([TERMS, ...others, NOTICE]));
    const operation = proposeReplacement(editor, IN_PLACE);
    await editByHand(editor, TERMS, { find, replace });
    const reopened = await openEditor(await save(editor));
    expect(
      await accept(reopened, suggestionOf(operation), "direct"),
    ).toMatchObject({ status: "skipped" });
  }
});

test("a replacement that is only shown as a suggestion does not count as there", async () => {
  const editor = await openEditor(await write([TERMS, NOTICE]));
  const operation = proposeReplacement(editor, IN_PLACE);
  const shown = suggestionOf(operation, {
    status: "pending",
    snapshot: snapshotOf(editor),
  });
  act(() =>
    stageReviewSuggestions({
      canStage: true,
      editor: editor(),
      managedSuggestionIds: new Set(),
      suggestions: [shown],
      updateSuggestion: () => undefined,
    }),
  );
  expect(editor().getSuggestions()).toHaveLength(1);
  expect(
    readStanding({ editor: editor(), changes: [[shown]], listed: [shown] })
      .size,
  ).toBe(0);
});

test("a replacement proposed without the paragraph it was read from is not looked for", async () => {
  const editor = await openEditor(await write([TERMS, NOTICE]));
  const { precondition: _read, ...operation } = proposeReplacement(
    editor,
    WHOLE,
  );
  await accept(editor, suggestionOf(operation), "direct");
  const again = suggestionOf(operation);
  expect(
    readStanding({ editor: editor(), changes: [[again]], listed: [again] })
      .size,
  ).toBe(0);
});
