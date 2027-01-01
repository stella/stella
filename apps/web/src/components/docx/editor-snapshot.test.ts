import { expect, test } from "bun:test";

import { createEmptyDocument } from "@stll/folio-react";

import { checkpointBeforeLeave } from "./checkpoint-protocol";
import { createDocumentRecord, writeDocumentCopy } from "./editor-snapshot";
import { createTypingEditor } from "./editor-snapshot.test-fixtures";

/** Types into an editor and takes it off the page. */
const typeAndLeave = (record: ReturnType<typeof createDocumentRecord>) => {
  const { editor, setOnPage, type } = createTypingEditor();
  const detach = record.attachEditor(editor);
  type("Typed.");
  detach?.();
  setOnPage(false);
};

test("the record keeps what a leaving editor held only while a session is open", () => {
  const changes: boolean[] = [];
  const record = createDocumentRecord((isUnsaved) => {
    changes.push(isUnsaved);
  });

  typeAndLeave(record);
  expect(record.holdsUnsavedWork()).toBe(false);
  expect(changes).toEqual([]);

  record.begin();
  typeAndLeave(record);
  expect(record.holdsUnsavedWork()).toBe(true);
  // An upload that ends now cannot speak for what the editor left with.
  record.markStored();
  expect(record.holdsUnsavedWork()).toBe(true);

  record.end();
  expect(record.holdsUnsavedWork()).toBe(false);
  typeAndLeave(record);
  expect(record.holdsUnsavedWork()).toBe(false);
});

test("a second outdated recovery cannot offer a stale download on leave", async () => {
  const { editor } = createTypingEditor();
  const snapshot = await checkpointBeforeLeave(
    () => async () => ({
      type: "answered",
      buffer: new ArrayBuffer(1),
      checkpoint: { type: "recover", recover: async () => true },
      unsaved: "newer",
    }),
    { current: editor },
    () => undefined,
  );
  expect(snapshot).toBeNull();
});

test("a pasted box keeps the session on full writes even after removal", () => {
  const record = createDocumentRecord(() => undefined);
  const document = createEmptyDocument({ initialText: "Lease" });
  const editor = { getDocument: () => document };
  record.begin();
  expect(record.canSaveSelectively(editor)).toBe(true);
  const blocks = document.package.document.content;
  blocks.push({
    type: "table",
    rows: [
      {
        type: "tableRow",
        cells: [
          {
            type: "tableCell",
            content: [
              {
                type: "paragraph",
                content: [
                  {
                    type: "run",
                    content: [
                      {
                        type: "shape",
                        shape: {
                          type: "shape",
                          shapeType: "rect",
                          size: { width: 100, height: 50 },
                          textBody: { content: [] },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  expect(record.canSaveSelectively(editor)).toBe(false);
  blocks.pop();
  expect(record.canSaveSelectively(editor)).toBe(false);
  record.end();
  record.begin();
  expect(record.canSaveSelectively(editor)).toBe(true);
});

test("preserved box markup in headers, footers and notes requires full writes", () => {
  const document = createEmptyDocument({ initialText: "Lease" });
  const check = () =>
    createDocumentRecord(() => undefined).canSaveSelectively({
      getDocument: () => document,
    });
  const content: typeof document.package.document.content = [
    { type: "preservedBlock", xml: "<w:txbxContent/>" },
  ];
  document.package.headers = new Map([
    ["rId1", { type: "header", hdrFtrType: "default", content }],
  ]);
  expect(check()).toBe(false);
  delete document.package.headers;
  document.package.footers = new Map([
    ["rId2", { type: "footer", hdrFtrType: "default", content }],
  ]);
  expect(check()).toBe(false);
  delete document.package.footers;
  document.package.footnotes = [{ id: 1, type: "footnote", content }];
  expect(check()).toBe(false);
  delete document.package.footnotes;
  document.package.endnotes = [{ id: 1, type: "endnote", content }];
  expect(check()).toBe(false);
  delete document.package.endnotes;
  expect(check()).toBe(true);
});

test("an unavailable document requires a full write", () => {
  const record = createDocumentRecord(() => undefined);
  expect(record.canSaveSelectively({ getDocument: () => null })).toBe(false);
});

test("a copy while checking keeps the original unless the editor holds work", async () => {
  const source = {
    buffer: new ArrayBuffer(4),
    shapesAllowed: undefined,
    changed: false,
  };
  const written = new ArrayBuffer(8);
  let copies = 0;
  const editor = {
    hasPendingChanges: () => false,
    getEditor: () => ({
      getDocx: async () => {
        copies++;
        return written;
      },
    }),
  };
  expect(await writeDocumentCopy(editor, source)).toBe(source.buffer);
  expect(copies).toBe(0);
  expect(await writeDocumentCopy(editor, { ...source, changed: true })).toBe(
    written,
  );
  expect(
    await writeDocumentCopy(
      { ...editor, hasPendingChanges: () => true },
      source,
    ),
  ).toBe(written);
  expect(copies).toBe(2);
  expect(
    await writeDocumentCopy({ ...editor, getEditor: () => null }),
  ).toBeNull();
});
