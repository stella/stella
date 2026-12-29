/**
 * Whether a proposed clause already stands where it would go in. An accept can
 * be saved before the server has a row for its suggestion; the suggestion is
 * then offered again, and accepting it must not write the clause twice.
 */

import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

import { buildCleanBlockText } from "@stll/folio-core/ai-edits/clean-text";
import type {
  DocxEditorRef,
  FolioAIEditOperation,
  FolioAIEditSnapshot,
} from "@stll/folio-react";

import {
  isReplacement,
  isReplacementStanding,
} from "./review-standing-replacement.logic";
import type { ReplaceOperation } from "./review-standing-replacement.logic";

type ClauseEditor = Pick<
  DocxEditorRef,
  "createAIEditSnapshot" | "getEditorRef"
>;

type InsertOperation = Extract<
  FolioAIEditOperation,
  { type: "insertAfterBlock" | "insertBeforeBlock" }
>;

const isInsertion = (
  operation: FolioAIEditOperation,
): operation is InsertOperation =>
  operation.type === "insertAfterBlock" ||
  operation.type === "insertBeforeBlock";

/** The paragraphs the engine makes of a clause: it drops blank lines. Empty for
 *  one whose text is not what the document shows, which is never found. */
const paragraphsOf = ({
  lineBreakMode,
  tablePlacement,
  text,
  textFormat,
}: InsertOperation): readonly string[] =>
  textFormat === undefined &&
  lineBreakMode !== "inline" &&
  tablePlacement !== "besideTable"
    ? text.split(/\r\n|\r|\n/u).filter((line) => line.trim().length > 0)
    : [];

const isSameContainer = (
  a: FolioAIEditSnapshot["blocks"][number],
  b: FolioAIEditSnapshot["blocks"][number],
) =>
  a.table?.tableIndex === b.table?.tableIndex &&
  a.table?.rowIndex === b.table?.rowIndex &&
  a.table?.cellIndex === b.table?.cellIndex;

type ReadDocument = {
  document: ProseMirrorNode;
  snapshot: FolioAIEditSnapshot;
};

const readDocument = (editor: ClauseEditor): ReadDocument | null => {
  const document = editor.getEditorRef()?.getView()?.state.doc;
  const snapshot = editor.createAIEditSnapshot();
  return document === undefined || snapshot === null
    ? null
    : { document, snapshot };
};

/** The paragraphs beside `operation`'s anchor in the direction it inserts,
 *  nearest first, as a save has them: without suggestions only shown there. */
function* besideAnchor(
  { document, snapshot: { anchors, blocks } }: ReadDocument,
  { blockId, type }: InsertOperation,
): Generator<string, undefined> {
  const at = blocks.findIndex(({ id }) => id === blockId);
  const anchor = blocks[at];
  if (anchor === undefined) {
    return;
  }
  const step = type === "insertAfterBlock" ? 1 : -1;
  for (let index = at + step; ; index += step) {
    const block = blocks[index];
    if (block === undefined) {
      return;
    }
    const from = anchors[block.id]?.from;
    const node = from === undefined ? null : document.nodeAt(from);
    if (
      block.kind === "diagnostic" ||
      from === undefined ||
      node === null ||
      !isSameContainer(anchor, block)
    ) {
      return;
    }
    const { text } = buildCleanBlockText(node, from, {
      fieldResults: "text",
      view: "saved-without-suggestions",
    });
    // A paragraph with nothing but a shown suggestion in it is not saved.
    if (text.length > 0 || block.text.length === 0) {
      yield text;
    }
  }
}

/** The clause nearest paragraph first, like the ones it is compared with. */
const nearestFirst = (insertion: InsertOperation) =>
  insertion.type === "insertAfterBlock"
    ? paragraphsOf(insertion)
    : paragraphsOf(insertion).toReversed();

/**
 * Whether one read of the document still tells, for each change of a round in
 * its turn, if its clause stands. One that stood counts only while the document
 * is the one that was read: any edit can delete or split it. One that did not
 * stand is looked for again once some of its text went in. Not noticed: an edit
 * that rewrites a paragraph into the clause, deletes what is between the anchor
 * and an equal text, or completes a listed clause there; it then goes in twice.
 */
export const createStandingRound = (
  editor: Pick<ClauseEditor, "getEditorRef"> | null,
  standing: ReadonlySet<string>,
) => {
  const currentDocument = () => editor?.getEditorRef()?.getView()?.state.doc;
  const readFrom = currentDocument();
  const inserted = new Set<string>();
  return {
    isStillKnown: (id: string, operation: FolioAIEditOperation | null) =>
      currentDocument() === readFrom ||
      (!standing.has(id) &&
        (operation === null ||
          !isInsertion(operation) ||
          !paragraphsOf(operation).some((text) => inserted.has(text)))),
    noteApplied: (operations: readonly FolioAIEditOperation[]) => {
      for (const text of operations.filter(isInsertion).flatMap(paragraphsOf)) {
        inserted.add(text);
      }
    },
  };
};

const isStandingIn = (
  read: ReadDocument,
  operation: InsertOperation,
  insertions: readonly InsertOperation[],
): boolean => {
  const clause = nearestFirst(operation);
  if (clause.length === 0) {
    return false;
  }
  // A comparison ends at the first paragraph that differs, so a long document
  // is not read to its end for each clause.
  const paragraphs = besideAnchor(read, operation);
  const beside: (string | undefined)[] = [];
  const readBeside = (place: number) => {
    while (beside.length <= place) {
      beside.push(paragraphs.next().value);
    }
    return beside[place];
  };
  const startsAt = (texts: readonly string[], place: number) =>
    texts.length > 0 &&
    texts.every((text, index) => readBeside(place + index) === text);
  const neighbours = insertions
    .filter(
      ({ blockId, type }) =>
        blockId === operation.blockId && type === operation.type,
    )
    .map(nearestFirst);
  // One neighbour's text can begin like another's, so every place behind any of
  // them counts. A rejected one can still stand there, and is stepped over too.
  const places = new Set([0]);
  for (const place of places) {
    if (startsAt(clause, place)) {
      return true;
    }
    for (const neighbour of neighbours) {
      if (startsAt(neighbour, place)) {
        places.add(place + neighbour.length);
      }
    }
  }
  return false;
};

const isReplacedIn = (
  { document, snapshot: { anchors } }: ReadDocument,
  operation: ReplaceOperation,
): boolean => {
  const anchor = anchors[operation.blockId];
  const paragraph = anchor === undefined ? null : document.nodeAt(anchor.from);
  return (
    anchor !== undefined &&
    paragraph !== null &&
    isReplacementStanding({
      document,
      paragraph,
      contentHash: anchor.contentHash,
      operation,
    })
  );
};

type StandingClausesOptions<T> = {
  editor: ClauseEditor;
  asked: readonly { key: T; operation: FolioAIEditOperation }[];
  /** What the whole list proposes. Several clauses at one place stand there one
   *  behind the other, in the order of their accepts. */
  listed: readonly FolioAIEditOperation[];
};

/** The keys of the clauses that stand in their place, with the document read
 *  once for all of them. */
export const readStandingClauses = <T>({
  editor,
  asked,
  listed,
}: StandingClausesOptions<T>): ReadonlySet<T> => {
  const changes = asked.flatMap(({ key, operation }) =>
    isInsertion(operation) || isReplacement(operation)
      ? [{ key, operation }]
      : [],
  );
  const read = changes.length === 0 ? null : readDocument(editor);
  if (read === null) {
    return new Set();
  }
  const insertions = listed.filter(isInsertion);
  return new Set(
    changes.flatMap(({ key, operation }) =>
      (
        isReplacement(operation)
          ? isReplacedIn(read, operation)
          : isStandingIn(read, operation, insertions)
      )
        ? [key]
        : [],
    ),
  );
};
