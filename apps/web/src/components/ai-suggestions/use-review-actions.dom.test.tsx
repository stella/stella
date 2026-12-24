import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, test } from "bun:test";
import * as fc from "fast-check";

import type { DocxEditorRef, FolioAIEditApplyMode } from "@stll/folio-react";
import { assertProperty } from "@stll/property-testing";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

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
const { createDocx, parseDocx } = await import("@stll/folio-core/server");
const { createEmptyDocument } = await import("@stll/folio-react");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { DocxEditor } = await import("@/components/docx/app-docx-editor");
const {
  noteDraftSaved,
  noteDraftSent,
  openDocxDraft,
  readDraftSuggestions,
  removeDraftSuggestions,
} = await import("@/components/docx/docx-draft-suggestions");
const { useDraftHistory } = await import("@/components/docx/use-draft-history");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { reviewChangeOf } = await import("./review-bar.logic");
const { useReviewStore } = await import("./review-store");
const { stageReviewSuggestions } = await import("./review-suggestion-staging");
const { useReviewActions } = await import("./use-review-actions");
const englishMessages = await loadLocaleMessages("en");

const originalFetch = globalThis.fetch;
afterEach(() => {
  restoreRealTimers();
  jest.restoreAllMocks();
  cleanup();
  globalThis.fetch = originalFetch;
  releaseUserStorage();
  useReviewStore.setState({ sessions: {}, applyMode: {} });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const SESSION_ID = "019a0000-0000-7000-8000-000000000001";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000002";
const NO_PLUGINS: never[] = [];
const EDITING = {
  status: "editing",
  sessionId: SESSION_ID,
  sessionToken: "session-token",
  buffer: new ArrayBuffer(0),
  fileName: "letter.docx",
} as const;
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

/** One suggestion per paragraph; the last paragraph is the person's own. */
const SUGGESTIONS = [
  { paragraph: "Pay in 30 days.", find: "30", replace: "45" },
  { paragraph: "Keep this clause.", find: "clause", replace: "schedule" },
  { paragraph: "Give notice by mail.", find: "mail", replace: "courier" },
].map((suggestion, index) => ({
  ...suggestion,
  id: `019a0000-0000-7000-8000-00000000010${String(index)}`,
}));
const OWN_PARAGRAPH = "Notes";
const LEAVE_WAIT_MS = 15_000;

/** How acceptances are answered: by the server's rules, by a refusal because
 *  the edit session is over there, or never, though the server takes them. */
type AcceptanceAnswer = "ruled" | "refused" | "lost";

/** The rules of the server, with one open edit session. */
const createServer = () => {
  type Place = "free" | "claimed" | "held" | "rejected";
  let acceptanceAnswer: AcceptanceAnswer = "ruled";
  let isRetried = false;
  const places = new Map<string, Place>(
    SUGGESTIONS.map(({ id }) => [id, "free"]),
  );
  const refuse = (reason: string) => ({ updated: false, reason });
  const decide = (id: string, to: Place) => {
    places.set(id, to);
    return { updated: true };
  };
  const resolve = (id: string, body: unknown) => {
    const place = places.get(id);
    if (place === "rejected") {
      return refuse("decided");
    }
    const isAcceptance =
      typeof body === "object" &&
      body !== null &&
      "status" in body &&
      body.status === "accepted";
    if (!isAcceptance) {
      return place === "held"
        ? refuse("held_in_draft")
        : decide(id, "rejected");
    }
    // One that named no session would be decided without its text.
    expect(body).toMatchObject({ editSessionId: SESSION_ID });
    if (acceptanceAnswer === "refused") {
      return refuse("session_ended");
    }
    const taken = place === "held" ? { updated: true } : decide(id, "claimed");
    if (acceptanceAnswer === "lost") {
      isRetried = true;
      throw new TypeError("Failed to fetch");
    }
    return taken;
  };
  const revert = (id: string) => {
    const place = places.get(id);
    if (place === "free") {
      return refuse("already_open");
    }
    return place === "held" ? refuse("held_in_draft") : decide(id, "free");
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const [, id, action] =
        /\/suggestion\/([^/]+)\/(resolve|revert)$/u.exec(
          new URL(request.url).pathname,
        ) ?? panic(`Unexpected request ${request.url}`);
      return Response.json(
        action === "resolve"
          ? resolve(id ?? "", await request.json())
          : revert(id ?? ""),
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  return {
    answerAcceptances: (answer: AcceptanceAnswer) => {
      acceptanceAnswer = answer;
    },
    /** Whether an acceptance without an answer may still be on its way. */
    isRetried: () => isRetried,
    endRetries: () => {
      isRetried = false;
    },
    /** One stored save; what it refuses leaves the draft, as the page does. */
    save: () => {
      const listed = readDraftSuggestions(SESSION_ID).map(({ id }) => id);
      noteDraftSent(SESSION_ID, listed);
      const refused = listed.filter((id) => places.get(id) === "rejected");
      for (const [id, place] of places) {
        if (place !== "rejected") {
          places.set(id, listed.includes(id) ? "held" : "free");
        }
      }
      noteDraftSaved(
        SESSION_ID,
        listed.filter((id) => !refused.includes(id)),
      );
      removeDraftSuggestions(refused);
    },
    held: () =>
      SUGGESTIONS.filter(({ id }) => places.get(id) === "held").map(
        ({ id }) => id,
      ),
  };
};

type StartOptions = {
  mode: FolioAIEditApplyMode;
  /** Whether the page shows open suggestions inside the document. */
  isStaged: boolean;
};

const mountReview = async () => {
  const seed = createEmptyDocument({
    initialText: SUGGESTIONS[0]?.paragraph ?? "",
  });
  for (const initialText of [
    ...SUGGESTIONS.slice(1).map(({ paragraph }) => paragraph),
    OWN_PARAGRAPH,
  ]) {
    seed.package.document.content.push(
      ...createEmptyDocument({ initialText }).package.document.content,
    );
  }
  const document = await parseDocx(await createDocx(seed));
  const editorRef = React.createRef<DocxEditorRef>();
  const client = new QueryClient();
  const latest: { actions: ReturnType<typeof useReviewActions> | null } = {
    actions: null,
  };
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
    });
    return (
      <DocxEditor
        accessibleName="Review"
        document={document}
        {...useDraftHistory(NO_PLUGINS, EDITING, editorRef)}
        ref={editorRef}
        showOutline={false}
        showToolbar={false}
      />
    );
  };
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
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

  const proposals = SUGGESTIONS.map(
    ({ id, find, replace }, index): ReviewSuggestion => {
      const blockId = snapshot.blocks.at(index)?.id ?? panic("Missing block");
      return {
        id,
        blockId,
        origin: "chat",
        type: "replaceInBlock",
        status: "pending",
        summary: "Replace a word",
        severity: "low",
        area: "Wording",
        preview: {
          type: "replaceInBlock",
          before: find,
          after: replace,
          contextBefore: "",
          contextAfter: "",
        },
        pendingOperation: {
          id,
          blockId,
          type: "replaceInBlock",
          find,
          replace,
        },
        snapshot,
        createdAt: new Date(0),
        proposalBatchId: "batch",
        applyMode: null,
        revisionIds: null,
        undoHandle: null,
        persisted: true,
      };
    },
  );
  const rows = () => useReviewStore.getState().sessions[ENTITY_ID] ?? [];
  const managedSuggestionIds = new Set<string>();
  let server = createServer();
  let acceptances = 0;
  let isStaging = false;
  const stage = () =>
    stageReviewSuggestions({
      canStage: isStaging,
      editor: editor(),
      managedSuggestionIds,
      suggestions: rows(),
      updateSuggestion: (id, patch) =>
        useReviewStore.getState().updateSuggestion(ENTITY_ID, id, patch),
    });
  jest.useFakeTimers();
  const pass = async (milliseconds: number) => {
    await act(async () => {
      for (let turn = 0; turn < 24; turn++) {
        jest.advanceTimersByTime(turn === 0 ? milliseconds : 0);
        await Promise.resolve();
      }
    });
    act(stage);
  };
  const actions = () => latest.actions ?? panic("Missing review actions");
  /** The change a step acts on: one the review list offers it for. */
  const pick = (index: number, status: ReviewSuggestion["status"]) => {
    const offered = rows().filter((row) => row.status === status);
    const row = offered.at(index % Math.max(offered.length, 1));
    return row === undefined ? null : reviewChangeOf(row);
  };
  const type = () => {
    const live = editor().createAIEditSnapshot() ?? panic("Missing snapshot");
    const block = live.blocks.at(-1) ?? panic("Missing own paragraph");
    const applied = editor().applyDocumentOperations({
      undefinedReferences: "refuse",
      snapshot: live,
      batch: {
        version: FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
        mode: "direct",
        operations: [
          {
            id: "own",
            type: "replaceInBlock",
            blockId: block.id,
            find: OWN_PARAGRAPH,
            replace: `${OWN_PARAGRAPH}!`,
          },
        ],
      },
    });
    expect(applied.status).toBe("committed");
  };
  type Step =
    | { do: "accept"; which: number; answer?: AcceptanceAnswer }
    | { do: "revert" | "reject"; which: number }
    | { do: "accept all" | "type" | "undo" | "redo" | "save" | "wait" };
  const step = async (next: Step) => {
    act(() => {
      const { acceptAll, acceptChange, rejectChange, revertChange } = actions();
      switch (next.do) {
        case "accept": {
          const change = pick(next.which, "pending");
          if (change !== null) {
            acceptances += 1;
            server.answerAcceptances(next.answer ?? "ruled");
            void acceptChange(change);
          }
          break;
        }
        case "accept all":
          server.answerAcceptances("ruled");
          void acceptAll(rows().map(reviewChangeOf));
          break;
        case "revert": {
          const change = pick(next.which, "accepted");
          if (change !== null) {
            revertChange(change);
          }
          break;
        }
        case "reject": {
          const change = pick(next.which, "pending");
          if (change !== null) {
            rejectChange(change);
          }
          break;
        }
        case "type":
          type();
          break;
        case "undo":
          editor().undo();
          break;
        case "redo":
          editor().redo();
          break;
        case "save":
          server.save();
          break;
        case "wait":
          break;
        default:
          next satisfies never;
          panic("Unhandled step");
      }
    });
    if (next.do === "wait") {
      server.endRetries();
      await pass(LEAVE_WAIT_MS);
      return;
    }
    await pass(0);
  };

  /** One acceptance queues behind another, and retries once that gave up. */
  const settle = async () => {
    const queued = acceptances;
    for (let gaveUp = 0; gaveUp <= queued; gaveUp++) {
      await step({ do: "wait" });
    }
  };

  /** The document as it was first shown, every suggestion open again. */
  const start = async ({ mode, isStaged }: StartOptions) => {
    // An earlier start that ended in the middle may still send.
    await settle();
    isStaging = false;
    act(() => {
      while (editor().undo()) {
        // Every step goes, the ones of an earlier start too.
      }
      useReviewStore.setState({ sessions: {} });
    });
    act(stage);
    server = createServer();
    acceptances = 0;
    isStaging = isStaged;
    act(() => {
      // An edit leaves nothing of the earlier start to redo.
      type();
      openDocxDraft({ sessionId: SESSION_ID, entityId: ENTITY_ID, held: [] });
      const store = useReviewStore.getState();
      store.setApplyMode(ENTITY_ID, mode);
      store.appendSuggestions(ENTITY_ID, proposals);
    });
    await pass(0);
  };

  /** What the document, the list and the draft say of each suggestion. */
  const observe = () => {
    const text =
      editor().getEditorRef()?.getView()?.state.doc.textContent ??
      panic("Missing editor view");
    const staged = new Set(
      editor()
        .getSuggestions()
        .map(({ suggestionId }) => suggestionId),
    );
    const drafted = new Set(
      readDraftSuggestions(SESSION_ID).map(({ id }) => id),
    );
    return SUGGESTIONS.map(({ id, replace }) => ({
      id,
      isInText: text.includes(replace) && !staged.has(id),
      isDrafted: drafted.has(id),
      status: rows().find((row) => row.id === id)?.status,
    }));
  };
  return {
    held: () => server.held(),
    isRetried: () => server.isRetried(),
    observe,
    settle,
    start,
    step,
  };
};

const statuses = (review: Awaited<ReturnType<typeof mountReview>>) =>
  review.observe().map(({ status }) => status);

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  test(`accept all as ${mode} is undone and redone one suggestion at a time`, async () => {
    const review = await mountReview();
    await review.start({ mode, isStaged: false });
    await review.step({ do: "accept all" });
    expect(statuses(review)).toEqual(["accepted", "accepted", "accepted"]);
    await review.step({ do: "undo" });
    expect(statuses(review)).toEqual(["accepted", "accepted", "pending"]);
    await review.step({ do: "undo" });
    expect(statuses(review)).toEqual(["accepted", "pending", "pending"]);
    await review.step({ do: "redo" });
    await review.step({ do: "save" });
    expect(statuses(review)).toEqual(["accepted", "accepted", "pending"]);
    expect(review.held()).toEqual(SUGGESTIONS.slice(0, 2).map(({ id }) => id));
  });
}

test("undoing a revert in the editor accepts the suggestion again, without a notice", async () => {
  const notice = jest.spyOn(stellaToast, "add").mockReturnValue("notice");
  const review = await mountReview();
  await review.start({ mode: "tracked-changes", isStaged: false });
  await review.step({ do: "accept", which: 0 });
  await review.step({ do: "save" });
  // The stored draft still holds the text, so the server is not asked yet.
  await review.step({ do: "revert", which: 0 });
  expect(statuses(review)).toEqual(["applying", "pending", "pending"]);
  await review.step({ do: "undo" });
  await review.step({ do: "save" });
  expect(statuses(review)).toEqual(["accepted", "pending", "pending"]);
  await review.step({ do: "wait" });
  expect(statuses(review)).toEqual(["accepted", "pending", "pending"]);
  expect(review.held()).toHaveLength(1);
  expect(notice).not.toHaveBeenCalled();
});

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  for (const { answer } of [
    { answer: "refused" },
    { answer: "lost" },
  ] as const) {
    test(`an acceptance as ${mode} whose answer is ${answer} takes its text back out`, async () => {
      const notice = jest.spyOn(stellaToast, "add").mockReturnValue("notice");
      const review = await mountReview();
      await review.start({ mode, isStaged: false });
      await review.step({ do: "accept", which: 0, answer });
      await review.settle();
      expect(notice).toHaveBeenCalledTimes(1);
      expect(review.observe().at(0)).toMatchObject({
        isInText: false,
        isDrafted: false,
        status: "pending",
      });
      await review.step({ do: "save" });
      expect(review.held()).toEqual([]);
      // The history still holds the change: what took it out was the editor's
      // undo in the one mode, and a step of its own in the other.
      await review.step({ do: mode === "direct" ? "redo" : "undo" });
      expect(review.observe().at(0)).toMatchObject({
        isInText: true,
        isDrafted: true,
        status: "accepted",
      });
      await review.step({ do: "save" });
      expect(review.held()).toHaveLength(1);
    });
  }
}

for (const [name, steps] of [
  ["undone and redone", [{ do: "undo" }, { do: "redo" }]],
  ["typed on from", [{ do: "type" }]],
] as const) {
  test(`an acceptance ${name} before its request fails is settled by the save`, async () => {
    const notice = jest.spyOn(stellaToast, "add").mockReturnValue("notice");
    const review = await mountReview();
    await review.start({ mode: "direct", isStaged: false });
    await review.step({ do: "accept", which: 0, answer: "lost" });
    for (const next of steps) {
      await review.step(next);
    }
    await review.settle();
    expect(review.observe().at(0)).toMatchObject({
      isInText: true,
      isDrafted: true,
      status: "accepted",
    });
    await review.step({ do: "save" });
    expect(review.held()).toHaveLength(1);
    expect(notice).not.toHaveBeenCalled();
  });
}

test("a request that fails leaves a later acceptance alone", async () => {
  jest.spyOn(stellaToast, "add").mockReturnValue("notice");
  const review = await mountReview();
  await review.start({ mode: "direct", isStaged: false });
  await review.step({ do: "accept", which: 0, answer: "lost" });
  await review.step({ do: "undo" });
  await review.step({ do: "accept", which: 0, answer: "lost" });
  // The first gives up, and the second is on its way.
  await review.step({ do: "wait" });
  expect(review.observe().at(0)).toMatchObject({
    isInText: true,
    status: "accepted",
  });
  await review.settle();
  expect(review.observe().at(0)).toMatchObject({
    isInText: false,
    isDrafted: false,
    status: "pending",
  });
});

test("a suggestion rejected while its text was undone stays rejected", async () => {
  const review = await mountReview();
  await review.start({ mode: "direct", isStaged: false });
  await review.step({ do: "accept", which: 1 });
  await review.step({ do: "undo" });
  await review.step({ do: "reject", which: 1 });
  expect(statuses(review)).toEqual(["pending", "rejected", "pending"]);
  await review.step({ do: "redo" });
  await review.step({ do: "save" });
  expect(review.observe().at(1)).toMatchObject({
    isInText: true,
    isDrafted: false,
    status: "rejected",
  });
});

test("a suggestion is accepted in the draft exactly while its text is in it", async () => {
  jest.spyOn(stellaToast, "add").mockReturnValue("notice");
  const which = fc.integer({ min: 0, max: SUGGESTIONS.length - 1 });
  const review = await mountReview();
  await assertProperty(
    "a suggestion is accepted in the draft exactly while its text is in it",
    fc.asyncProperty(
      fc.record({
        mode: fc.constantFrom("direct", "tracked-changes"),
        isStaged: fc.boolean(),
      }),
      fc.array(
        fc.oneof(
          {
            weight: 3,
            arbitrary: fc.record({
              do: fc.constant("accept"),
              which,
              answer: fc.constantFrom("ruled", "ruled", "refused", "lost"),
            }),
          },
          {
            weight: 3,
            arbitrary: fc.record({
              do: fc.constantFrom("revert", "revert", "reject"),
              which,
            }),
          },
          {
            weight: 6,
            arbitrary: fc.record({
              do: fc.constantFrom(
                "undo",
                "redo",
                "undo",
                "redo",
                "save",
                "wait",
              ),
            }),
          },
          {
            weight: 1,
            arbitrary: fc.record({
              do: fc.constantFrom("accept all", "type"),
            }),
          },
        ),
        { minLength: 8, maxLength: 16 },
      ),
      async (options, steps) => {
        await review.start(options);
        const check = () => {
          for (const { status, isInText, isDrafted } of review.observe()) {
            if (status === "rejected") {
              // Its text, if any, is the person's own by now.
              expect(isDrafted).toBe(false);
              continue;
            }
            expect(status === "accepted").toBe(isInText);
            // The draft names it once the server has taken the acceptance.
            if (!isDrafted && review.isRetried()) {
              continue;
            }
            expect(isDrafted).toBe(isInText);
          }
        };
        for (const next of steps) {
          await review.step(next);
          check();
        }
        await review.step({ do: "save" });
        await review.settle();
        await review.step({ do: "save" });
        check();
        const settled = review.observe();
        expect(settled.filter(({ status }) => status === "applying")).toEqual(
          [],
        );
        expect(review.held()).toEqual(
          settled.flatMap(({ id, isDrafted }) => (isDrafted ? [id] : [])),
        );
      },
    ),
    { numRuns: 25 },
  );
});
