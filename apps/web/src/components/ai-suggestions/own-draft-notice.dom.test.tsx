/** What a rejection says about the person's own unfinished draft, while no
 *  editor here shows it. */
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createTranslator } from "use-intl/core";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { DocxEditModeResult } from "@/components/docx/docx-browser-editor.logic";
import messages from "@/i18n/langs/en.json" with { type: "json" };

import type { ReviewChange } from "./review-bar.logic";
import type { ReviewSuggestion } from "./review-store";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, renderHook } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useDocxDraftStore } =
  await import("@/components/docx/docx-draft-suggestions");
const { openTestDraft } =
  await import("@/components/docx/docx-draft-suggestions.test-fixtures");
const { useActiveDocxStore } = await import("./active-docx-store");
const { notifyReviewFeedback } = await import("./review-feedback");
const { rejectPendingReview } = await import("./reject-pending-review");
const { replayResolvedSuggestions } =
  await import("./review-change-resolution.logic");
const { settleReviewSessionWrites } = await import("./review-session-writes");
const { useReviewStore } = await import("./review-store");
const { useReviewActions } = await import("./use-review-actions");

const originalFetch = globalThis.fetch;
const spyOnToast = () => spyOn(stellaToast, "add");
let toast: ReturnType<typeof spyOnToast>;
beforeEach(() => {
  toast = spyOnToast();
});
afterEach(() => {
  mock.restore();
  cleanup();
  globalThis.fetch = originalFetch;
  useReviewStore.setState({ sessions: {}, applyMode: {} });
  useActiveDocxStore.setState({ byKey: {}, toldOfDraft: new Set() });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ENTITY_ID = "019a0000-0000-7000-8000-000000000002";
const {
  blockedReadOnly,
  draftMayContainText,
  openDraft,
  persistFailed,
  staleResolution,
} = messages.docxReview;
const USER = {
  activeOrganizationId: "organization",
  id: "reader",
  email: "reader@example.test",
  name: "Reader",
  preferredName: null,
  wordEditShortcut: null,
  image: null,
  timezoneId: "UTC",
};
const MAYBE = { updated: true, ownDraftText: "possible" };

const suggestion = (index: number): ReviewSuggestion => ({
  id: `019a0000-0000-7000-8000-00000000010${String(index)}`,
  blockId: "block",
  origin: "chat",
  type: "insertAfterBlock",
  status: "pending",
  summary: "Add interest",
  severity: "medium",
  area: "Payment",
  preview: { type: "unverified", before: "", after: "Interest accrues." },
  pendingOperation: {
    id: `added-${String(index)}`,
    type: "insertAfterBlock",
    blockId: "block",
    text: "Interest accrues.",
  },
  snapshot: null,
  createdAt: new Date(0),
  proposalBatchId: "batch",
  applyMode: null,
  revisionIds: null,
  undoHandle: null,
  persisted: true,
});

const answerWith = (read: (request: Request) => object) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = read(new Request(input, init));
      return await Promise.resolve(
        answer instanceof Response ? answer : Response.json(answer),
      );
    },
    { preconnect: originalFetch.preconnect },
  );
};

const registerDocument = (
  answer: DocxEditModeResult,
  { editable = false, fileFieldId = "file" } = {},
) => {
  const requestEditMode = mock(async () => await Promise.resolve(answer));
  useActiveDocxStore.getState().registerEditor(ENTITY_ID, fileFieldId, {
    editorRef: { current: null },
    readDownload: async () =>
      Result.ok({ type: "version", fieldId: fileFieldId }),
    requestEditMode,
    editable,
  });
  return requestEditMode;
};

const shown = () =>
  toast.mock.calls.map(([{ title, action }]) => ({
    title: typeof title === "string" ? title : panic("A notice without text"),
    action: action?.label,
  }));
const titles = () => shown().map(({ title }) => title);

/** Uses the button of the only notice. */
const clickAction = async () => {
  const [options] = toast.mock.calls.at(0) ?? panic("No notice was shown");
  const { onClick } = options.action ?? panic("The notice has no button");
  await act(async () => {
    // The button reads nothing from its event.
    Reflect.apply(onClick ?? panic("The button does nothing"), undefined, []);
    await Promise.resolve();
  });
};

/** Rejects every member of one change in the review list; `next` follows while
 *  the request is on its way. */
const rejectMembers = async (
  count: 1 | 2,
  whileSent?: (
    actions: ReturnType<typeof useReviewActions>,
    change: ReviewChange,
  ) => void,
) => {
  const change: ReviewChange =
    count === 1
      ? { type: "single", id: "change", members: [suggestion(0)] }
      : {
          type: "deletionRun",
          id: "change",
          members: [suggestion(0), suggestion(1)],
        };
  useReviewStore.getState().appendSuggestions(ENTITY_ID, [...change.members]);
  const queryClient = new QueryClient();
  const { result } = renderHook(
    () =>
      useReviewActions({
        entityId: ENTITY_ID,
        docxEditorRef: { current: null },
        docxEditable: false,
        persistence: {
          type: "workspace",
          workspaceId: "matter",
          fileFieldId: "file",
        },
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <AuthenticatedUserProvider user={USER}>
              {children}
            </AuthenticatedUserProvider>
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );
  await act(async () => {
    result.current.rejectChange(change);
    const [rejected] =
      useReviewStore.getState().sessions[ENTITY_ID] ?? panic("Nothing listed");
    whileSent?.(result.current, {
      type: "single",
      id: "change",
      members: [rejected ?? panic("Nothing listed")],
    });
    await settleReviewSessionWrites(ENTITY_ID);
  });
};

const statuses = () =>
  useReviewStore.getState().sessions[ENTITY_ID]?.map(({ status }) => status);

test("a rejection says that the draft may contain the text, and opens it", async () => {
  const requestEditMode = registerDocument({ type: "editing" });
  answerWith(() => MAYBE);
  await rejectMembers(1);
  expect(statuses()).toEqual(["rejected"]);
  expect(shown()).toEqual([{ title: draftMayContainText, action: openDraft }]);
  expect(requestEditMode).not.toHaveBeenCalled();

  await clickAction();
  expect(requestEditMode).toHaveBeenCalledTimes(1);
  expect(shown()).toHaveLength(1);
});

test("a draft that cannot be opened now says why", async () => {
  registerDocument({ type: "blocked", reason: "readOnly" });
  answerWith(() => MAYBE);
  await rejectMembers(1);
  await clickAction();
  expect(titles()).toEqual([draftMayContainText, blockedReadOnly]);
});

test("the button opens only the file it was shown for", async () => {
  registerDocument({ type: "editing" });
  answerWith(() => MAYBE);
  await rejectMembers(1);
  useActiveDocxStore.setState({ byKey: {} });
  const requestOther = registerDocument(
    { type: "editing" },
    { fileFieldId: "other-file" },
  );
  await clickAction();
  expect(requestOther).not.toHaveBeenCalled();
  expect(shown().at(1)).toEqual({
    title: draftMayContainText,
    action: undefined,
  });
});

test("a rejection taken back before its answer says nothing of the draft", async () => {
  registerDocument({ type: "editing" });
  answerWith(({ url }) =>
    url.endsWith("/revert") ? { updated: true } : MAYBE,
  );
  await rejectMembers(1, (actions, change) => {
    actions.revertChange(change);
  });
  expect(statuses()).toEqual(["pending"]);
  expect(shown()).toEqual([]);
});

test("a rejection that could not be taken back still tells of the draft", async () => {
  registerDocument({ type: "editing" });
  answerWith(({ url }) =>
    url.endsWith("/revert")
      ? Response.json({ message: "Unavailable" }, { status: 500 })
      : MAYBE,
  );
  await rejectMembers(1, (actions, change) => {
    actions.revertChange(change);
  });
  expect(statuses()).toEqual(["rejected"]);
  expect(titles()).toContain(draftMayContainText);
  expect(titles()).toHaveLength(2);
});

test("the button says it once more when the document was closed meanwhile", async () => {
  registerDocument({ type: "editing" });
  answerWith(() => MAYBE);
  await rejectMembers(1);
  useActiveDocxStore.setState({ byKey: {} });
  await clickAction();
  expect(shown()).toEqual([
    { title: draftMayContainText, action: openDraft },
    { title: draftMayContainText, action: undefined },
  ]);
});

test("a draft opened meanwhile needs no button", async () => {
  registerDocument({ type: "editing" }, { editable: true });
  answerWith(() => MAYBE);
  await rejectMembers(1);
  expect(shown()).toEqual([{ title: draftMayContainText, action: undefined }]);
});

test.each([
  { title: "no draft has it", answer: { updated: true, ownDraftText: "none" } },
  {
    title: "the server could not look",
    answer: { updated: true, ownDraftText: "unknown" },
  },
  { title: "an earlier server does not say", answer: { updated: true } },
])("a rejection says nothing when $title", async ({ answer }) => {
  registerDocument({ type: "editing" });
  answerWith(() => answer);
  await rejectMembers(1);
  expect(statuses()).toEqual(["rejected"]);
  expect(shown()).toEqual([]);
});

/** Rejects ten changes, one click after the other. */
const rejectTenOneByOne = async () => {
  for (let click = 0; click < 10; click++) {
    useReviewStore.setState({ sessions: {} });
    await rejectMembers(1);
  }
};

test("ten rejections one by one are one notice", async () => {
  registerDocument({ type: "editing" });
  answerWith(() => MAYBE);
  await rejectTenOneByOne();
  expect(shown()).toEqual([{ title: draftMayContainText, action: openDraft }]);
});

test("a rejection that failed does not hide what is said of another", () => {
  registerDocument({ type: "editing" });
  const options = {
    entityId: ENTITY_ID,
    t: createTranslator({ locale: "en", messages }),
  };
  notifyReviewFeedback(["maybe-in-draft", "failed"], options);
  expect(titles()).toEqual([persistFailed, draftMayContainText]);
  // What was said once is not said again beside a failure either.
  notifyReviewFeedback(["maybe-in-draft", "failed"], options);
  expect(titles()).toEqual([persistFailed, draftMayContainText, persistFailed]);
});

test("the notice comes again once the document or its draft was opened anew", async () => {
  registerDocument({ type: "editing" });
  answerWith(() => MAYBE);
  await rejectTenOneByOne();
  const { updateEditable } = useActiveDocxStore.getState();
  updateEditable(ENTITY_ID, "file", true);
  updateEditable(ENTITY_ID, "file", false);
  await rejectTenOneByOne();
  expect(shown()).toHaveLength(2);
  registerDocument({ type: "editing" });
  await rejectTenOneByOne();
  expect(shown()).toHaveLength(3);
});

test("a change of several suggestions is one notice", async () => {
  registerDocument({ type: "editing" });
  answerWith(() => MAYBE);
  await rejectMembers(2);
  expect(shown()).toHaveLength(1);
});

test("a rejection taken back says only why", async () => {
  registerDocument({ type: "editing" });
  answerWith(({ url }) => {
    if (url.endsWith("/revert")) {
      return { updated: true };
    }
    return url.includes(suggestion(0).id)
      ? MAYBE
      : { updated: false, reason: "decided" };
  });
  await rejectMembers(2);
  expect(titles()).toEqual([staleResolution]);
});

const rejectAll = async (answer: object) => {
  registerDocument({ type: "editing" });
  const rows = [suggestion(0), suggestion(1), suggestion(2)];
  useReviewStore.getState().appendSuggestions(ENTITY_ID, rows);
  answerWith(() => ({
    rejectedIds: rows.map(({ id }) => id),
    refused: [],
    ...answer,
  }));
  expect(
    await rejectPendingReview({
      queryClient: new QueryClient(),
      reviewEntityId: ENTITY_ID,
      file: { workspaceId: "matter", entityId: ENTITY_ID },
      settleWrites: async () => await Promise.resolve(),
      readEditor: () => null,
      t: createTranslator({ locale: "en", messages }),
    }),
  ).toBe(true);
  expect(statuses()).toEqual(["rejected", "rejected", "rejected"]);
};

test("rejecting all is one notice", async () => {
  await rejectAll({ ownDraftText: "possible" });
  expect(shown()).toEqual([{ title: draftMayContainText, action: openDraft }]);
});

test("rejecting all says nothing when an earlier server does not", async () => {
  await rejectAll({});
  expect(shown()).toEqual([]);
});

test("a rejection sent once its suggestion has a row does not repeat what was said", async () => {
  const replay = async (
    draftNotice: ReviewSuggestion["draftNotice"],
    live?: ReviewSuggestion,
  ) => {
    const { reported } = await replayResolvedSuggestions({
      entityId: ENTITY_ID,
      rows: [{ ...suggestion(0), status: "rejected", draftNotice }],
      resolve: async () => await Promise.resolve("maybe-in-draft"),
      revert: async () => await Promise.resolve("synced"),
      readLive: () => live,
      updateSuggestion: () => undefined,
      run: async (_, write) => await write(),
    });
    return reported;
  };
  expect(await replay({ type: "due" })).toEqual(["maybe-in-draft"]);
  expect(await replay({ type: "told" })).toEqual(["synced"]);
  // Taken back while the request was on its way.
  expect(
    await replay(
      { type: "due" },
      { ...suggestion(0), draftNotice: { type: "withdrawn" } },
    ),
  ).toEqual(["synced"]);
  // Read again from the server before the rejection got there.
  expect(await replay({ type: "due" }, suggestion(0))).toEqual([
    "maybe-in-draft",
  ]);
  // Rejected in an editor that shows the draft, for as long as it is open.
  const { draft } = openTestDraft({ entityId: ENTITY_ID });
  expect(await replay({ type: "shown", draft })).toEqual(["synced"]);
  useDocxDraftStore.setState({ drafts: new Map() });
  expect(await replay({ type: "shown", draft })).toEqual(["maybe-in-draft"]);
});
