import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { parseDocx } from "@stll/folio-core/server";
import { createEmptyDocument } from "@stll/folio-react";
import type { Document } from "@stll/folio-react";
import { assertProperty } from "@stll/property-testing";

import {
  decodeState,
  docxFromEditorState,
  encodeState,
  unsavedCopies,
} from "./unsaved-copy-file";
import type { CopiedEditor, UnsavedCopyFile } from "./unsaved-copy-file";
import { createCopiedEditor } from "./unsaved-copy.test-fixtures";

const NativeFile = globalThis.File;
afterEach(() => {
  globalThis.File = NativeFile;
});

/** No Word file can be finished until the next test. */
const refuseEveryBuild = () => {
  globalThis.File = class extends NativeFile {
    constructor(...args: ConstructorParameters<typeof File>) {
      super(...args);
      if (this.type === DOCX_MIME_TYPE) {
        throw new Error("The file cannot be written");
      }
    }
  };
};

const copiesOf = async (editor: CopiedEditor) => {
  const copies: UnsavedCopyFile[] = [];
  for await (const copy of unsavedCopies(editor, "Lease.docx")) {
    copies.push(copy.unwrap());
  }
  return copies;
};

const textOf = async (file: File) =>
  JSON.stringify(
    (await parseDocx(await file.arrayBuffer())).package.document.content,
  );

describe("the state of a document as JSON", () => {
  test("gives every value back as it was", async () => {
    const leaf = fc.oneof(
      fc.string(),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.date({ noInvalidDate: true }),
      fc.uint8Array().map((bytes) => new Uint8Array(bytes)),
      fc.uint8Array().map((bytes) => new Uint8Array(bytes).buffer),
    );
    const { value } = fc.letrec<{ value: unknown }>((tie) => ({
      value: fc.oneof(
        { depthSize: "small" },
        leaf,
        fc.array(tie("value"), { maxLength: 4 }),
        fc
          .array(fc.tuple(fc.string(), tie("value")), { maxLength: 4 })
          .map((entries) => new Map(entries)),
        fc.array(fc.string(), { maxLength: 4 }).map((items) => new Set(items)),
        fc.dictionary(fc.stringMatching(/^[a-z]{1,6}$/u), tie("value"), {
          maxKeys: 4,
          noNullPrototype: true,
        }),
      ),
    }));
    await assertProperty(
      "gives every value back as it was",
      fc.property(value, (original) => {
        const stored = JSON.stringify(encodeState(original));
        expect(decodeState(JSON.parse(stored))).toEqual(original);
      }),
    );
  });
});

describe("the copies of a document that cannot be written", () => {
  test("a new Word file comes first, then the document as the editor has it", async () => {
    const [file, state, ...more] = await copiesOf(
      createCopiedEditor("Kept text"),
    );
    expect(more).toEqual([]);
    expect(file?.format).toBe("docx");
    expect(await textOf(file?.file ?? panic("No file"))).toContain("Kept text");
    expect(state?.format).toBe("editor-state");
    expect(await state?.download?.text()).toBe("Kept text");
  });

  test("a real document is built anew with its own text", async () => {
    const source = await parseDocx(
      await Bun.file(
        path.resolve(import.meta.dir, "../../../e2e/fixtures/simple.docx"),
      ).arrayBuffer(),
    );
    const [file] = await copiesOf(createCopiedEditor("", () => source));
    expect(file?.format).toBe("docx");
    expect(await textOf(file?.file ?? panic("No file"))).toContain(
      "Stella E2E test document.",
    );
  });

  test("the file never comes from the one that could not be written", async () => {
    const source = new ArrayBuffer(8);
    const [file] = await copiesOf(
      createCopiedEditor("Kept text", () => ({
        ...createEmptyDocument({ initialText: "Kept text" }),
        originalBuffer: source,
      })),
    );
    expect(await textOf(file?.file ?? panic("No file"))).toContain("Kept text");
  });

  test("a download without plain text still holds the editor document", async () => {
    refuseEveryBuild();
    const [state] = await copiesOf({
      ...createCopiedEditor("Kept text"),
      getEditorRef: () => null,
    });
    const download = state?.download ?? panic("No download");
    expect(download.size).toBeGreaterThan(0);
    expect(await download.text()).toContain("Kept text");
    expect(download.name).toBe("Lease.docx.txt");
  });

  const withHeader = () => {
    const document = createEmptyDocument({ initialText: "Main body" });
    document.package.headers = new Map([
      [
        "rId5",
        {
          type: "header",
          hdrFtrType: "default",
          content: createEmptyDocument({ initialText: "Edited header" }).package
            .document.content,
        },
      ],
    ]);
    return document;
  };

  test("a readable header alone cannot stand in for an unreadable body", async () => {
    refuseEveryBuild();
    const document = withHeader();
    Object.defineProperty(document.package.document, "content", {
      get() {
        throw new Error("Cannot read paragraphs");
      },
    });
    const results = [];
    for await (const copy of unsavedCopies(
      { getDocument: () => document, getEditorRef: () => null },
      "Lease.docx",
    )) {
      results.push(Result.isError(copy));
    }
    expect(results).toEqual([true]);
  });

  test("a text download includes the edited header and body once before and after storage", async () => {
    refuseEveryBuild();
    const document = withHeader();
    const [state] = await copiesOf({
      getDocument: () => document,
      getEditorRef: () => null,
    });
    const copy = state ?? panic("Missing state");
    const text = "Edited header\n\nMain body";
    expect(await copy.download?.text()).toBe(text);
    const restored = (
      await docxFromEditorState(await copy.file.text(), "Lease.docx")
    ).unwrap();
    expect(restored.holds).toBe("text");
    expect(await restored.file.text()).toBe(text);
  });

  test("paragraph breaks alone never stand in for the stored text", async () => {
    refuseEveryBuild();
    const [state] = await copiesOf(
      createCopiedEditor(" \n\n", () =>
        createEmptyDocument({ initialText: "Stored text" }),
      ),
    );
    const download = state?.download ?? panic("No download");
    expect(await download.text()).toContain("Stored text");
    expect(download.name).toBe("Lease.docx.txt");
    const restored = await docxFromEditorState(
      await (state ?? panic("Missing state")).file.text(),
      "Lease.docx",
    );
    const copy = restored.unwrap();
    expect(copy.holds).toBe("text");
    expect(await copy.file.text()).toBe("Stored text");
  });

  test("when no file can be built, the state still restores the document", async () => {
    refuseEveryBuild();
    const [state, ...more] = await copiesOf(createCopiedEditor("Kept text"));
    expect(more).toEqual([]);
    expect(state?.format).toBe("editor-state");
    globalThis.File = NativeFile;
    const restored = (
      await docxFromEditorState(
        await (state ?? panic("No state")).file.text(),
        "Lease.docx",
      )
    ).unwrap();
    expect(restored.holds).toBe("document");
    expect(await textOf(restored.file)).toContain("Kept text");
  });

  test("a document that cannot be read leaves its words, line by line", async () => {
    const [state, ...more] = await copiesOf(
      createCopiedEditor("First line\nSecond line", () => {
        throw new Error("The document is broken");
      }),
    );
    expect(more).toEqual([]);
    const restored = (
      await docxFromEditorState(
        await (state ?? panic("No state")).file.text(),
        "Lease.docx",
      )
    ).unwrap();
    expect(restored.holds).toBe("words");
    const { content } = (await parseDocx(await restored.file.arrayBuffer()))
      .package.document;
    expect(content.map((block) => JSON.stringify(block))).toEqual([
      expect.stringContaining("First line"),
      expect.stringContaining("Second line"),
    ]);
  });

  test("a value without a JSON form leaves the words", async () => {
    const looping: Document = createEmptyDocument({ initialText: "Kept text" });
    Reflect.set(looping.package, "self", looping);
    const editor = createCopiedEditor("Kept text", () => looping);
    refuseEveryBuild();
    const [state] = await copiesOf(editor);
    expect(JSON.parse(await (state ?? panic("No state")).file.text())).toEqual({
      version: 1,
      lines: ["Kept text"],
      document: null,
    });
  });

  test("text from the document survives unreadable live text and a cyclic state", async () => {
    refuseEveryBuild();
    const document = createEmptyDocument({
      initialText: "Recovered paragraph",
    });
    Reflect.set(document.package, "self", document);
    const [state] = await copiesOf({
      getDocument: () => document,
      getEditorRef: () => {
        throw new Error("Editor unavailable");
      },
    });
    const copy = state ?? panic("No copy");
    expect(await copy.download?.text()).toBe("Recovered paragraph");
    expect(JSON.parse(await copy.file.text())).toMatchObject({
      lines: ["Recovered paragraph"],
      document: null,
    });
  });

  test("words that cannot be read are never called kept", async () => {
    const broken = (): never => {
      throw new Error("The editor is gone");
    };
    const results = [];
    for await (const copy of unsavedCopies(
      { getDocument: broken, getEditorRef: broken },
      "Lease.docx",
    )) {
      results.push(Result.isError(copy));
    }
    expect(results).toEqual([true]);
  });

  test("an editor that shows no document has no copy, not an empty one", async () => {
    const results = [];
    for await (const copy of unsavedCopies(
      {
        getDocument: () => null,
        getEditorRef: () => ({ getState: () => null }),
      },
      "Lease.docx",
    )) {
      results.push(Result.isError(copy));
    }
    expect(results).toEqual([true]);
  });

  test.each(["", "[]", "{}", '{"lines":"text"}'])(
    "a stored state that holds nothing is refused (%s)",
    async (json) => {
      expect(
        Result.isError(await docxFromEditorState(json, "Lease.docx")),
      ).toBe(true);
    },
  );
});
