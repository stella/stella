import { panic } from "better-result";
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

import type { DocxEditorRef, FolioAIEditApplyMode } from "@stll/folio-react";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

import type { ReviewChange } from "./review-bar.logic";
import type { ReviewSuggestion } from "./review-store";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const React = await import("react");
const { IntlProvider } = await import("use-intl");
const { FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION } =
  await import("@stll/folio-core");
const { createDocx, extractDocxText, parseDocx } =
  await import("@stll/folio-core/server");
const { createEmptyDocument } = await import("@stll/folio-react");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { DocxEditor } = await import("@/components/docx/app-docx-editor");
const { closeDocxDraft, openDocxDraft, readDraftSuggestions } =
  await import("@/components/docx/docx-draft-suggestions");
const { useDraftHistory } = await import("@/components/docx/use-draft-history");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { useActiveDocxStore } = await import("./active-docx-store");
const { rejectPendingReview } = await import("./reject-pending-review");
const { groupReviewChanges } = await import("./review-bar.logic");
const { settleReviewSessionWrites } = await import("./review-session-writes");
const { useReviewStore } = await import("./review-store");
const { stageReviewSuggestions } = await import("./review-suggestion-staging");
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
  releaseUserStorage();
  useReviewStore.setState({ sessions: {}, applyMode: {} });
  useActiveDocxStore.setState({ toldOfDraft: new Set() });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ENTITY_ID = "019a0000-0000-7000-8000-000000000002";
const CLAUSE_ID = "019a0000-0000-7000-8000-000000000003";
const PAYMENT = "Pay in 30 days.";
const INTEREST = "Late payment bears interest.";
const NOTICE = "Give notice by mail.";
const RATE = "The rate is 8 percent.";
const TERM = "Interest runs from the due date.";
const KEPT = messages.docxReview.standingClauseKept;
const STAYS = messages.docxReview.standingClauseStays;
const NO_PLUGINS: never[] = [];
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

type Answer = "taken" | "lost";

/** A draft that has the clause already, opened with its suggestion pending. */
const openReview = async (mode: FolioAIEditApplyMode) => {
  const server: { answer: Answer } = { answer: "taken" };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (server.answer === "lost") {
        throw new TypeError("Failed to fetch");
      }
      const sent = await new Request(input, init).text();
      return Response.json({
        updated: true,
        ...(sent.includes("rejected") && { ownDraftText: "possible" }),
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const seed = createEmptyDocument({ initialText: PAYMENT });
  for (const initialText of [INTEREST, NOTICE]) {
    seed.package.document.content.push(
      ...createEmptyDocument({ initialText }).package.document.content,
    );
  }
  const document = await parseDocx(await createDocx(seed));
  const { draft } = openDocxDraft({
    sessionId: "019a0000-0000-7000-8000-000000000001",
    entityId: ENTITY_ID,
    held: [],
  });
  const session = {
    status: "editing",
    draft,
    sessionToken: "session-token",
    buffer: new ArrayBuffer(0),
    fileName: "letter.docx",
  } as const;
  const editorRef = React.createRef<DocxEditorRef>();
  const latest: { actions: ReturnType<typeof useReviewActions> | null } = {
    actions: null,
  };
  const queryClient = new QueryClient();
  const Review = () => {
    const actions = useReviewActions({
      entityId: ENTITY_ID,
      docxEditorRef: editorRef,
      docxEditable: true,
      persistence: {
        type: "workspace",
        workspaceId: "matter",
        fileFieldId: "file",
      },
    });
    React.useLayoutEffect(() => {
      latest.actions = actions;
    }, [actions]);
    return (
      <DocxEditor
        accessibleName="Review"
        document={document}
        {...useDraftHistory(NO_PLUGINS, session, editorRef)}
        ref={editorRef}
        showOutline={false}
        showToolbar={false}
      />
    );
  };
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={USER}>
          <Review />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const editor = () => editorRef.current ?? panic("Missing editor");
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  await act(async () => {
    editor().ensureEditorView({ focus: false });
  });
  await waitFor(() => expect(editor().createAIEditSnapshot()).not.toBeNull());
  const snapshot = editor().createAIEditSnapshot() ?? panic("Missing snapshot");
  const blockId = snapshot.blocks.at(0)?.id ?? panic("Missing paragraph");
  const clause: ReviewSuggestion = {
    id: CLAUSE_ID,
    blockId,
    origin: "chat",
    type: "insertAfterBlock",
    status: "pending",
    summary: "Add interest",
    severity: "medium",
    area: "Payment",
    preview: { type: "unverified", before: "", after: INTEREST },
    pendingOperation: {
      id: CLAUSE_ID,
      type: "insertAfterBlock",
      blockId,
      text: INTEREST,
    },
    snapshot,
    createdAt: new Date(0),
    proposalBatchId: "batch",
    applyMode: null,
    revisionIds: null,
    undoHandle: null,
    persisted: true,
  };
  const row = () =>
    useReviewStore.getState().sessions[ENTITY_ID]?.at(0) ??
    panic("The suggestion left the list");
  act(() => {
    const store = useReviewStore.getState();
    store.setApplyMode(ENTITY_ID, mode);
    store.appendSuggestions(ENTITY_ID, [clause]);
  });
  const change = (): ReviewChange =>
    groupReviewChanges([row()], snapshot.blocks).at(0) ??
    panic("Missing change");
  const run = async (
    action: "acceptChange" | "rejectChange" | "revertChange",
    settled: ReviewSuggestion["status"],
  ) => {
    const actions = latest.actions ?? panic("Missing actions");
    await act(async () => {
      await actions[action](change());
    });
    await waitFor(() => expect(row().status).toBe(settled));
  };
  return {
    server,
    /** Everything sent is answered, and said. */
    settle: async () => {
      await act(async () => await settleReviewSessionWrites(ENTITY_ID));
    },
    /** The document stays on the screen, read-only. */
    closeDraft: () => closeDocxDraft(draft, "no_changes"),
    propose: (text: string) =>
      act(() =>
        useReviewStore.setState({
          sessions: {
            [ENTITY_ID]: [
              {
                ...clause,
                pendingOperation: {
                  id: CLAUSE_ID,
                  type: "insertAfterBlock",
                  blockId,
                  text,
                },
              },
            ],
          },
        }),
      ),
    editor,
    row,
    run,
    acceptAll: async (rows: readonly ReviewSuggestion[]) => {
      const actions = latest.actions ?? panic("Missing actions");
      await act(async () => {
        await actions.acceptAll(groupReviewChanges(rows, snapshot.blocks));
      });
    },
    dismissAll: async () => {
      globalThis.fetch = Object.assign(
        async () =>
          await Promise.resolve(
            Response.json({
              rejectedIds: [],
              refused: [],
              ownDraftText: "possible",
            }),
          ),
        { preconnect: originalFetch.preconnect },
      );
      await act(async () => {
        await rejectPendingReview({
          queryClient,
          reviewEntityId: ENTITY_ID,
          file: { workspaceId: "matter", entityId: ENTITY_ID },
          settleWrites: async () => await Promise.resolve(),
          readEditor: editor,
          t: createTranslator({ locale: "en", messages }),
        });
      });
    },
    named: () => readDraftSuggestions(draft).map(({ id }) => id),
    notices: () =>
      toast.mock.calls.map(([{ title }]) =>
        typeof title === "string" ? title : panic("A notice without text"),
      ),
    paragraphs: async () => {
      const bytes =
        (await act(async () => await editor().save())) ??
        panic("Missing export");
      return (await extractDocxText(bytes)).paragraphs.map(({ text }) => text);
    },
    type: () =>
      act(() => {
        const live =
          editor().createAIEditSnapshot() ?? panic("Missing snapshot");
        editor().applyDocumentOperations({
          undefinedReferences: "refuse",
          snapshot: live,
          batch: {
            version: FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
            mode: "direct",
            operations: [
              {
                id: "own",
                type: "replaceInBlock",
                blockId: live.blocks.at(-1)?.id ?? panic("Missing paragraph"),
                find: "mail",
                replace: "courier",
              },
            ],
          },
        });
      }),
  };
};

const STANDING = [PAYMENT, INTEREST, NOTICE];

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  test(`accepting a clause that stands there names it in the draft and says so (${mode})`, async () => {
    const review = await openReview(mode);
    // The person's own edit is the newest undo step when the accept comes.
    review.type();
    await review.run("acceptChange", "accepted");
    await waitFor(() => expect(review.notices()).toEqual([KEPT]));
    expect(review.named()).toEqual([CLAUSE_ID]);

    act(() => {
      expect(review.editor().undo()).toBe(true);
    });
    expect(review.row().status).toBe("accepted");
    expect(review.named()).toEqual([CLAUSE_ID]);
    expect(await review.paragraphs()).toEqual(STANDING);
  });

  test(`a clause that stands there stays accepted when the request is lost (${mode})`, async () => {
    const review = await openReview(mode);
    review.server.answer = "lost";
    await review.run("acceptChange", "accepted");
    await waitFor(() => expect(review.notices()).toEqual([KEPT]));
    expect(review.row().status).toBe("accepted");
    expect(review.named()).toEqual([CLAUSE_ID]);
    expect(await review.paragraphs()).toEqual(STANDING);
  });

  test(`taking such an acceptance back says that the text stays (${mode})`, async () => {
    const review = await openReview(mode);
    await review.run("acceptChange", "accepted");
    await waitFor(() => expect(review.notices()).toEqual([KEPT]));
    await review.run("revertChange", "pending");
    expect(review.notices()).toEqual([KEPT, STAYS]);
    expect(review.named()).toEqual([]);
    expect(await review.paragraphs()).toEqual(STANDING);
  });

  test(`rejecting a clause that stands there says that the text stays (${mode})`, async () => {
    const review = await openReview(mode);
    await review.run("rejectChange", "rejected");
    await review.settle();
    // The server cannot tell the draft that is open here from a closed one.
    expect(review.notices()).toEqual([STAYS]);
    expect(await review.paragraphs()).toEqual(STANDING);
  });
}

test("accepting a replacement that stands there names it in the draft and says so", async () => {
  const review = await openReview("direct");
  const { anchors, blocks } =
    review.editor().createAIEditSnapshot() ?? panic("Missing snapshot");
  const blockId = blocks.at(-1)?.id ?? panic("Missing paragraph");
  const pendingOperation = {
    id: CLAUSE_ID,
    type: "replaceInBlock",
    blockId,
    find: "mail",
    replace: "courier",
    precondition: {
      blockContentHash: anchors[blockId]?.contentHash ?? panic("No hash"),
    },
  } as const;
  review.type();
  act(() =>
    useReviewStore.setState({
      sessions: {
        [ENTITY_ID]: [
          {
            ...review.row(),
            blockId,
            type: pendingOperation.type,
            pendingOperation,
            snapshot: null,
          },
        ],
      },
    }),
  );
  await review.run("acceptChange", "accepted");
  await waitFor(() => expect(review.notices()).toEqual([KEPT]));
  expect(review.named()).toEqual([CLAUSE_ID]);
  expect(await review.paragraphs()).toEqual([
    PAYMENT,
    INTEREST,
    "Give notice by courier.",
  ]);
});

test("rejecting a clause the open draft is without says nothing", async () => {
  const review = await openReview("direct");
  review.propose(RATE);
  await review.run("rejectChange", "rejected");
  await review.settle();
  expect(review.notices()).toEqual([]);
});

test("rejecting a clause the version shown here has says it once", async () => {
  const review = await openReview("direct");
  review.closeDraft();
  await review.run("rejectChange", "rejected");
  await review.settle();
  expect(review.notices()).toEqual([STAYS]);
});

test("rejecting a clause the version shown here is without tells of the closed draft", async () => {
  const review = await openReview("direct");
  review.closeDraft();
  review.propose(RATE);
  await review.run("rejectChange", "rejected");
  await review.settle();
  expect(review.notices()).toEqual([messages.docxReview.draftMayContainText]);
});

test("a clause that stands there is accepted once although the page shows it as a suggestion", async () => {
  const review = await openReview("tracked-changes");
  act(() =>
    stageReviewSuggestions({
      canStage: true,
      editor: review.editor(),
      managedSuggestionIds: new Set(),
      suggestions: [review.row()],
      updateSuggestion: (id, patch) =>
        useReviewStore.getState().updateSuggestion(ENTITY_ID, id, patch),
    }),
  );
  expect(review.editor().getSuggestions()).toHaveLength(1);
  await review.run("acceptChange", "accepted");
  expect(review.editor().getSuggestions()).toEqual([]);
  expect(await review.paragraphs()).toEqual(STANDING);
});

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  test(`accepting all puts each clause in once: one standing there, one proposed twice (${mode})`, async () => {
    const review = await openReview(mode);
    const standing = review.row();
    const added = (id: string): ReviewSuggestion => ({
      ...standing,
      id,
      pendingOperation: {
        id,
        type: "insertAfterBlock",
        blockId: standing.blockId,
        text: RATE,
      },
    });
    const rows = [standing, added("rate"), added("rate-again")];
    act(() => useReviewStore.setState({ sessions: { [ENTITY_ID]: rows } }));
    await review.acceptAll(rows);
    await waitFor(() =>
      expect(
        useReviewStore
          .getState()
          .sessions[ENTITY_ID]?.map(({ status }) => status),
      ).toEqual(["accepted", "accepted", "accepted"]),
    );
    expect(await review.paragraphs()).toEqual([
      PAYMENT,
      RATE,
      INTEREST,
      NOTICE,
    ]);
  });
}

const openWithSeveralStanding = async () => {
  const review = await openReview("direct");
  const rows = ["first", "second", "third"].map((id) => ({
    ...review.row(),
    id,
  }));
  act(() => useReviewStore.setState({ sessions: { [ENTITY_ID]: rows } }));
  const read = spyOn(review.editor(), "createAIEditSnapshot");
  return { review, rows, read };
};

test("accepting several clauses that stand there reads the document once", async () => {
  const { review, rows, read } = await openWithSeveralStanding();
  await review.acceptAll(rows);
  expect(read).toHaveBeenCalledTimes(1);
  expect(await review.paragraphs()).toEqual(STANDING);
});

test("dismissing several clauses that stand there reads the document once", async () => {
  const { review, read } = await openWithSeveralStanding();
  await review.dismissAll();
  expect(read).toHaveBeenCalledTimes(1);
  expect(await review.paragraphs()).toEqual(STANDING);
});

/** Rounds in which an earlier accept decides whether a later clause stands. */
const ROUNDS = {
  "a clause whose standing copy the round deletes goes in": {
    propose: ([, interest, notice]) => [
      { type: "deleteBlock", blockId: interest },
      { type: "insertBeforeBlock", blockId: notice, text: INTEREST },
    ],
    saved: STANDING,
  },
  "a clause that another one begins with is not added again": {
    propose: ([payment]) => [
      {
        type: "insertAfterBlock",
        blockId: payment,
        text: `${RATE}\n${TERM}`,
      },
      { type: "insertAfterBlock", blockId: payment, text: RATE },
    ],
    saved: [PAYMENT, RATE, TERM, INTEREST, NOTICE],
  },
  "a clause proposed from both sides of its place goes in once": {
    propose: ([payment, interest]) => [
      { type: "insertAfterBlock", blockId: payment, text: RATE },
      { type: "insertBeforeBlock", blockId: interest, text: RATE },
    ],
    saved: [PAYMENT, RATE, INTEREST, NOTICE],
  },
  "a clause the round splits is not taken for one that stands": {
    propose: ([payment, , notice]) => [
      { type: "insertAfterBlock", blockId: payment, text: RATE },
      {
        type: "insertBeforeBlock",
        blockId: notice,
        text: `${PAYMENT}\n${INTEREST}`,
      },
    ],
    saved: [PAYMENT, RATE, INTEREST, PAYMENT, INTEREST, NOTICE],
  },
} satisfies Record<
  string,
  {
    propose: (blockIds: [string, string, string]) => (
      | { type: "deleteBlock"; blockId: string }
      | {
          type: "insertAfterBlock" | "insertBeforeBlock";
          blockId: string;
          text: string;
        }
    )[];
    saved: string[];
  }
>;

for (const [title, { propose, saved }] of Object.entries(ROUNDS)) {
  test(`accepting all: ${title}`, async () => {
    const review = await openReview("direct");
    const [payment, interest, notice] =
      review.editor().createAIEditSnapshot()?.blocks ??
      panic("Missing snapshot");
    if (!(payment && interest && notice)) {
      panic("Missing paragraphs");
    }
    const rows = propose([payment.id, interest.id, notice.id]).map(
      (operation, index): ReviewSuggestion => ({
        ...review.row(),
        id: `row-${index}`,
        blockId: operation.blockId,
        type: operation.type,
        pendingOperation: { ...operation, id: `row-${index}` },
      }),
    );
    act(() => useReviewStore.setState({ sessions: { [ENTITY_ID]: rows } }));
    await review.acceptAll(rows);
    await waitFor(() =>
      expect(
        useReviewStore
          .getState()
          .sessions[ENTITY_ID]?.map(({ status }) => status),
      ).toEqual(["accepted", "accepted"]),
    );
    expect(await review.paragraphs()).toEqual(saved);
  });
}

test.each(["open", "closed"])(
  "dismissing the whole review with the draft %s says once that a clause stays",
  async (draft) => {
    const review = await openReview("direct");
    if (draft === "closed") {
      review.closeDraft();
    }
    await review.dismissAll();
    expect(review.row().status).toBe("rejected");
    expect(review.notices()).toEqual([STAYS]);
  },
);
