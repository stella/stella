import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { TextSelection } from "@tiptap/pm/state";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { getCollator } from "@stll/collation";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

import type { DocxEditorRef } from "./app-docx-editor";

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
