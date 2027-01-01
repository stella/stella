import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { TextSelection } from "@tiptap/pm/state";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { getCollator } from "@stll/collation";
import { ZipArchive } from "@stll/docx-core/zip";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

import type { DocxEditorRef } from "./app-docx-editor";
import {
  createDocumentRecord,
  storeEditorDocument,
  writeDocumentCopy,
} from "./editor-snapshot";
import type { CopyWriter } from "./editor-snapshot";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { createEmptyDocument } = await import("@stll/folio-react");
const { createDocx, FolioDocxReviewer, parseDocx } =
  await import("@stll/folio-core/server");
const { CanonicalSessionRefusalError } =
  await import("@stll/folio-core/controller/canonicalSessionRefusalError");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { DocxEditor, handleDocxEditorError } = await import("./app-docx-editor");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const englishMessages = await loadLocaleMessages("en");

const FOLIO_DEFAULT_AUTHOR = "User";

const signedInUser = {
  activeOrganizationId: "org",
  email: "marketa@vondruskova.test",
  id: "marketa",
  image: null,
  name: "Markéta Vondrušková",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  releaseUserStorage();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("only a folio refusal is handled by the editor alone", () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  const onError = mock((_error: Error) => undefined);
  const message = "This change couldn't be made.";
  try {
    handleDocxEditorError(
      new CanonicalSessionRefusalError({
        ground: { condition: "invalidRequest" },
        message,
      }),
      onError,
    );
    expect(capture).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    const unexpected = new Error(message);
    handleDocxEditorError(unexpected, onError);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(unexpected);
  } finally {
    capture.mockRestore();
  }
});

type ReviewDocumentOptions = {
  source: ArrayBuffer;
  user: AuthenticatedUser | null;
  author?: string;
  comment: string;
  insertion: { at: "start" | "end"; text: string };
};

/** Comments on the first word and types a suggestion, then saves the DOCX. */
const reviewDocument = async ({
  source,
  user,
  author,
  comment,
  insertion,
}: ReviewDocumentOptions): Promise<ArrayBuffer> => {
  const editorRef = React.createRef<DocxEditorRef>();
  const surface = (
    <DocxEditor
      accessibleName="Lease agreement"
      document={await parseDocx(source)}
      mode="suggesting"
      ref={editorRef}
      showOutline={false}
      showToolbar={false}
      {...(author === undefined ? {} : { author })}
    />
  );
  const mounted = render(
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      {user ? (
        <AuthenticatedUserProvider user={user}>
          {surface}
        </AuthenticatedUserProvider>
      ) : (
        surface
      )}
    </IntlProvider>,
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  const editor = () => editorRef.current ?? panic("Missing editor");
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  const view =
    editor().getEditorRef()?.getActiveView() ?? panic("Missing editor view");
  const select = (from: number, to: number) => {
    view.dispatch(
      view.state.tr.setSelection(
        TextSelection.create(view.state.doc, from, to),
      ),
    );
  };

  await act(async () => {
    select(1, 5);
  });
  await act(async () => {
    expect(editor().captureCommentSelection()?.create(comment)?.status).toBe(
      "applied",
    );
  });

  const caret = insertion.at === "start" ? 1 : view.state.doc.content.size - 1;
  await act(async () => {
    select(caret, caret);
  });
  await act(async () => {
    view.dom.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        data: insertion.text,
        inputType: "insertText",
      }),
    );
  });

  const saved = await act(async () => editor().save());
  await act(async () => {
    mounted.unmount();
  });
  return saved ?? panic("Missing saved DOCX");
};

const createLease = async () =>
  await createDocx(
    createEmptyDocument({ initialText: "Rent is due monthly." }),
  );

/** Reads authorship from the saved file, independently of the editor. */
const readAuthorship = async (saved: ArrayBuffer) => {
  const reviewer = await FolioDocxReviewer.fromBuffer(saved);
  return {
    changes: reviewer
      .getChanges()
      .map(({ author, text, type }) => ({ author, text, type }))
      .toSorted((a, b) => getCollator("en").compare(a.text, b.text)),
    comments: reviewer
      .getComments()
      .map(({ author, text }) => ({ author, text }))
      .toSorted((a, b) => getCollator("en").compare(a.text, b.text)),
  };
};

test("each signed-in reviewer keeps their own name on tracked changes and comments in the saved DOCX", async () => {
  const first = await reviewDocument({
    source: await createLease(),
    user: signedInUser,
    comment: "Amount missing",
    insertion: { at: "end", text: " Approved." },
  });
  const second = await reviewDocument({
    source: first,
    user: {
      ...signedInUser,
      email: "tomasz@wilinski.test",
      id: "tomasz",
      name: "Tomasz Wiliński",
      preferredName: "T. Wiliński",
    },
    comment: "Define the term",
    insertion: { at: "start", text: "Revised: " },
  });

  expect(await readAuthorship(second)).toEqual({
    changes: [
      { author: "Markéta Vondrušková", text: " Approved.", type: "insertion" },
      { author: "T. Wiliński", text: "Revised: ", type: "insertion" },
    ],
    comments: [
      { author: "Markéta Vondrušková", text: "Amount missing" },
      { author: "T. Wiliński", text: "Define the term" },
    ],
  });
});

test.each([
  {
    scenario: "an explicit author over the signed-in user",
    user: signedInUser,
    author: "Reviewing counsel",
    expected: "Reviewing counsel",
  },
  {
    scenario: "folio's default without a user provider",
    user: null,
    author: undefined,
    expected: FOLIO_DEFAULT_AUTHOR,
  },
  {
    scenario: "folio's default for a user without a name",
    user: { ...signedInUser, name: " " },
    author: undefined,
    expected: FOLIO_DEFAULT_AUTHOR,
  },
])("edits carry $scenario", async ({ user, author, expected }) => {
  const saved = await reviewDocument({
    source: await createLease(),
    user,
    ...(author === undefined ? {} : { author }),
    comment: "Amount missing",
    insertion: { at: "end", text: " Approved." },
  });

  expect(await readAuthorship(saved)).toEqual({
    changes: [{ author: expected, text: " Approved.", type: "insertion" }],
    comments: [{ author: expected, text: "Amount missing" }],
  });
});

type BoxFormat = "VML" | "DrawingML" | "none";

const letterWithBox = async (
  format: BoxFormat,
  withIds: boolean,
  label = "",
) => {
  const zip = await ZipArchive.read(await createLease());
  const id = (n: number) => (withIds ? ` w14:paraId="1000000${n}"` : "");
  const content = `<w:txbxContent><w:p${id(3)}><w:r><w:t>Rent</w:t></w:r></w:p></w:txbxContent>`;
  const shapes = {
    VML: `<w:pict><v:shape style="width:2in;height:1in"><v:textbox>${content}</v:textbox></v:shape></w:pict>`,
    DrawingML: `<w:drawing><wp:anchor simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">
      <wp:simplePos x="0" y="0"/>
      <wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>
      <wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>
      <wp:extent cx="1828800" cy="914400"/><wp:wrapSquare wrapText="bothSides"/>
      <wp:docPr id="1" name="Terms"/>
      <a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">
        <wps:wsp><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1828800" cy="914400"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>
        <wps:txbx>${content}</wps:txbx><wps:bodyPr/></wps:wsp>
      </a:graphicData></a:graphic></wp:anchor></w:drawing>`,
    none: "<w:t>Rent</w:t>",
  };
  zip.set(
    "word/document.xml",
    `<w:document
    xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"
    xmlns:v="urn:schemas-microsoft-com:vml"
    xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
    xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">
    <w:body><w:p${id(4)}><w:r><w:t>Agreement</w:t></w:r></w:p>
    <w:p${id(1)}><w:r><w:t>Lease</w:t></w:r></w:p>
    <w:p${id(2)}><w:r>${label}${shapes[format]}</w:r></w:p><w:sectPr/></w:body>
    </w:document>`.replace(/>\s+</gu, "><"),
  );
  return await zip.generate();
};

const mountLetter = async (format: BoxFormat, withIds: boolean, label = "") => {
  const ref = React.createRef<DocxEditorRef>();
  const documentBuffer = await letterWithBox(format, withIds, label);
  const mounted = render(
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxEditor
        accessibleName="Lease"
        documentBuffer={documentBuffer}
        mode="editing"
        ref={ref}
        showOutline={false}
        showToolbar={false}
      />
    </IntlProvider>,
  );
  await waitFor(() => expect(ref.current).not.toBeNull());
  const editor = ref.current ?? panic("Missing editor");
  await act(async () => {
    editor.ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor.createAIEditSnapshot()).not.toBeNull());
  const view =
    editor.getEditorRef()?.getActiveView() ?? panic("Missing editor view");
  return { mounted, editor, view };
};

const letters = [
  { format: "VML", withIds: true, paste: true },
  { format: "VML", withIds: false },
  { format: "VML", withIds: true },
  { format: "DrawingML", withIds: false },
  { format: "DrawingML", withIds: true },
  { format: "VML", withIds: true, combined: true },
  { format: "VML", withIds: true, combined: true, copy: true },
  { format: "none", withIds: true },
] satisfies {
  format: BoxFormat;
  withIds: boolean;
  paste?: boolean;
  combined?: boolean;
  copy?: boolean;
}[];

test.each(letters)(
  "writes a paragraph break and subsequent typing in a letter %o",
  async ({ format, withIds, combined, copy, paste }) => {
    const { mounted, editor, view } = await mountLetter(
      paste ? "none" : format,
      withIds,
    );
    const placeCaret = (word: string) => {
      let end = 0;
      view.state.doc.descendants((node, pos) => {
        if (node.text === word && end === 0) {
          end = pos + word.length;
        }
      });
      expect(end).toBeGreaterThan(0);
      view.dispatch(
        view.state.tr.setSelection(TextSelection.create(view.state.doc, end)),
      );
    };
    const record = createDocumentRecord(() => undefined);
    record.begin();
    record.attachEditor(editor);
    const paths: string[] = [];
    const writer: Pick<
      DocxEditorRef,
      "getDocument" | "hasPendingChanges" | "save"
    > &
      CopyWriter = {
      getDocument: editor.getDocument,
      getEditor: () => ({
        getDocx: async (options) =>
          (await editor.getEditor()?.getDocx({
            ...options,
            onSerializationPath: (path) => {
              paths.push(path);
            },
          })) ?? null,
      }),
      hasPendingChanges: editor.hasPendingChanges,
      save: async (options) =>
        await editor.save({
          ...options,
          onSerializationPath: (path) => {
            paths.push(path);
          },
        }),
    };
    const checkpoint = async () => {
      const result = await act(async () =>
        storeEditorDocument({
          editor: writer,
          record,
          wasChanged: () => false,
          captureContent: () => null,
          keepUnwritten: () => panic("Expected a Word file"),
          upload: async () => ({ type: "saved" }),
        }),
      );
      return result.type === "answered"
        ? result.buffer
        : panic("Expected a checkpoint");
    };
    await act(async () => {
      placeCaret("Lease");
      view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(view.state.doc.childCount).toBe(4);
    if (!combined) {
      await checkpoint();
    }
    if (paste) {
      const donor = await mountLetter("VML", false);
      const source = donor.view.state.doc;
      const box = source.lastChild ?? panic("Missing source shape");
      expect(box.type.name).toBe("textBox");
      const slice = source.slice(source.content.size - box.nodeSize);
      await act(async () => donor.mounted.unmount());
      await act(async () => {
        // Pass the copied slice through Folio’s paste handler.
        const event = new ClipboardEvent("paste", {
          clipboardData: new DataTransfer(),
          cancelable: true,
        });
        expect(
          view.someProp("handlePaste", (handler) =>
            handler(view, event, slice, false),
          ),
        ).toBe(true);
      });
    }
    await act(async () => {
      placeCaret("Rent");
      view.dom.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: "insertText",
          data: " due",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(view.state.doc.textContent).toContain("Rent due");
    const saved = copy
      ? ((await act(async () => writeDocumentCopy(writer))) ??
        panic("Missing Word copy"))
      : await checkpoint();
    await act(async () => mounted.unmount());
    const xml =
      (await (
        await ZipArchive.read(saved)
      )
        .entry("word/document.xml")
        ?.text()) ?? panic("Missing Word body");
    expect(xml).toContain("Lease");
    const target =
      format === "none"
        ? xml
        : /<w:txbxContent\b[^>]*>(.*?)<\/w:txbxContent>/su.exec(xml)?.[1];
    expect(target?.replace(/<[^>]+>/gu, "")).toContain("Rent due");
    const expected = format === "none" ? "selective" : "full-repack";
    const first = paste ? "selective" : expected;
    expect(paths).toEqual(combined ? [expected] : [first, expected]);
  },
);

test.each([true, false])(
  "deleting the box before the first write with paragraph IDs %s",
  async (withIds) => {
    const { editor, view, mounted } = await mountLetter(
      "VML",
      withIds,
      "<w:t>Remove</w:t>",
    );
    const record = createDocumentRecord(() => undefined);
    record.begin();
    record.attachEditor(editor);
    await act(async () => {
      const { doc, tr } = view.state;
      const lease = doc.child(0).nodeSize + doc.child(1).nodeSize - 1;
      view.dispatch(tr.setSelection(TextSelection.create(doc, lease)));
      view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
      view.dom.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: "insertText",
          data: "Terms",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await act(async () => {
      const snapshot =
        editor.createAIEditSnapshot() ?? panic("Missing snapshot");
      const block =
        snapshot.blocks.find(({ text }) => text === "Remove") ??
        panic("Missing paragraph");
      expect(
        editor.applyDocumentOperations({
          undefinedReferences: "refuse",
          snapshot,
          batch: {
            version: 1,
            mode: "direct",
            operations: [
              { id: "remove", type: "deleteBlock", blockId: block.id },
            ],
          },
        }).status,
      ).toBe("committed");
    });
    expect(view.state.doc.textContent).toBe("AgreementLeaseTerms");
    expect(record.canSaveSelectively(editor)).toBe(true);
    const saved = await act(async () =>
      storeEditorDocument({
        editor,
        record,
        wasChanged: () => false,
        captureContent: () => null,
        keepUnwritten: () => panic("Expected Word bytes"),
        upload: async () => ({ type: "saved" }),
      }),
    );
    if (saved.type !== "answered") {
      panic("Expected bytes");
    }
    const zip = await ZipArchive.read(saved.buffer);
    const xml =
      (await zip.entry("word/document.xml")?.text()) ?? panic("Missing XML");
    expect(xml).not.toContain("txbxContent");
    expect(xml).toContain("</w:p><w:p");
    expect(xml.replace(/<[^>]+>/gu, "").trim()).toBe("AgreementLeaseTerms");
    await act(async () => mounted.unmount());
  },
);
