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

import type {
  DocxDraft,
  DraftSuggestion,
} from "@/components/docx/docx-draft-suggestions";
import type { EditSessionState } from "@/components/docx/use-edit-session.logic";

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
const {
  captureDraft,
  noteDraftSaved,
  noteDraftSent,
  openDocxDraft,
  readDraftSuggestions,
  refuseInDraft,
} = await import("@/components/docx/docx-draft-suggestions");
const { storeEditorDocument } =
  await import("@/components/docx/editor-snapshot");
const { UNWATCHED } =
  await import("@/components/docx/editor-snapshot.test-fixtures");
const { useDraftHistory } = await import("@/components/docx/use-draft-history");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const {
  groupReviewChanges,
  orderSuggestionsByDocumentPosition,
  reviewChangeStatus,
} = await import("./review-bar.logic");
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
const openDraft = () =>
  openDocxDraft({ sessionId: SESSION_ID, entityId: ENTITY_ID, held: [] }).draft;
const editing = (draft: DocxDraft): EditSessionState => ({
  status: "editing",
  draft,
  sessionToken: "session-token",
  buffer: new ArrayBuffer(0),
  fileName: "letter.docx",
});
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
const suggestionId = (index: number) =>
  `019a0000-0000-7000-8000-00000000010${String(index)}`;
const SUGGESTIONS = [
  { paragraph: "Pay in 30 days.", find: "30", replace: "45" },
  { paragraph: "Keep this clause.", find: "clause", replace: "schedule" },
  { paragraph: "Give notice by mail.", find: "mail", replace: "courier" },
].map((suggestion, index) => ({
  ...suggestion,
  type: "replaceInBlock" as const,
  id: suggestionId(index),
}));
/** Neighbours, so the review list offers them as one change. */
const DELETIONS = ["An old heading", "An old rule."].map(
  (paragraph, index) => ({
    paragraph,
    type: "deleteBlock" as const,
    id: suggestionId(SUGGESTIONS.length + index),
  }),
);
const PROPOSED = [...SUGGESTIONS, ...DELETIONS];
const OWN_PARAGRAPH = "Notes";
const LEAVE_WAIT_MS = 15_000;

/**
 * How the acceptance of one suggestion is answered: by the server's rules; by
 * a refusal, because the edit session is over there or a colleague was first;
 * or not at all, whether the server took it ("lost") or not ("unsent").
 */
type AcceptanceAnswer = "ruled" | "refused" | "decided" | "lost" | "unsent";

/** The proposals whose change the text has, without the ones only shown in it. */
const heldBy = (text: string) =>
  PROPOSED.filter((proposal) =>
    proposal.type === "replaceInBlock"
      ? text.includes(proposal.replace)
      : !text.includes(proposal.paragraph),
  ).map(({ id }) => id);

type StoredSave = {
  draft: DocxDraft;
  list: readonly DraftSuggestion[];
  /** Decided before the editor took the document of this save. */
  rejectedBefore: ReadonlySet<string>;
};

/** The rules of the server, with one open edit session. */
const createServer = () => {
  type Place = "free" | "claimed" | "held" | "rejected";
  const acceptanceAnswers = new Map<string, AcceptanceAnswer>();
  let revertsArrive = true;
  let rejectionsArrive = true;
  /** Accepted by a colleague since, so not to be opened again. */
  const takenElsewhere = new Set<string>();
  let isRetried = false;
  const loseRequest = () => {
    isRetried = true;
    throw new TypeError("Failed to fetch");
  };
  const places = new Map<string, Place>(PROPOSED.map(({ id }) => [id, "free"]));
  const refusedBySave = new Set<string>();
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
      if (!rejectionsArrive) {
        return loseRequest();
      }
      return place === "held"
        ? refuse("held_in_draft")
        : decide(id, "rejected");
    }
    // One that named no session would be decided without its text.
    expect(body).toMatchObject({ editSessionId: SESSION_ID });
    const answer = acceptanceAnswers.get(id) ?? "ruled";
    if (answer === "unsent") {
      return loseRequest();
    }
    if (answer === "refused") {
      return refuse("session_ended");
    }
    // Nobody else decides one that this draft has.
    if (answer === "decided" && place === "free") {
      decide(id, "rejected");
      return refuse("decided");
    }
    const taken = place === "held" ? { updated: true } : decide(id, "claimed");
    return answer === "lost" ? loseRequest() : taken;
  };
  const revert = (id: string) => {
    if (!revertsArrive) {
      return loseRequest();
    }
    if (takenElsewhere.has(id)) {
      return refuse("applied_by_other");
    }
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
    answerAcceptance: (id: string, answer: AcceptanceAnswer) => {
      acceptanceAnswers.set(id, answer);
    },
    loseReverts: () => {
      revertsArrive = false;
    },
    takeElsewhere: (id: string) => {
      takenElsewhere.add(id);
    },
    loseRejections: () => {
      rejectionsArrive = false;
    },
    endRetries: () => {
      isRetried = false;
    },
    /** The ones a colleague or the person decided without their text. */
    rejected: (): ReadonlySet<string> =>
      new Set(
        PROPOSED.flatMap(({ id }) =>
          places.get(id) === "rejected" ? [id] : [],
        ),
      ),
    /** One stored save; what it refuses leaves the draft, as the page does. */
    store: ({ draft, list, rejectedBefore }: StoredSave) => {
      const listed = list.map(({ id }) => id);
      const refused = listed.filter((id) => places.get(id) === "rejected");
      // The page has heard of that already, and must not be told once more.
      if (!isRetried) {
        expect(refused.filter((id) => rejectedBefore.has(id))).toEqual([]);
      }
      for (const [id, place] of places) {
        if (place !== "rejected") {
          places.set(id, listed.includes(id) ? "held" : "free");
        }
      }
      noteDraftSaved(draft, list, new Set(refused));
      refuseInDraft(new Set(refused), draft);
      for (const id of refused) {
        refusedBySave.add(id);
      }
    },
    /** A save has told the page that a colleague decided it. */
    isRefusedBySave: (id: string) => refusedBySave.has(id),
    held: () =>
      PROPOSED.filter(({ id }) => places.get(id) === "held").map(
        ({ id }) => id,
      ),
  };
};

type StartOptions = {
  mode: FolioAIEditApplyMode;
  /** Whether the page shows open suggestions inside the document. */
  isStaged: boolean;
  proposed?: readonly (typeof PROPOSED)[number][];
  /** Suggestions the server has no row for yet. */
  unstored?: readonly string[];
};

const mountReview = async () => {
  const seed = createEmptyDocument({
    initialText: SUGGESTIONS[0]?.paragraph ?? "",
  });
  for (const initialText of [
    ...PROPOSED.slice(1).map(({ paragraph }) => paragraph),
    OWN_PARAGRAPH,
  ]) {
    seed.package.document.content.push(
      ...createEmptyDocument({ initialText }).package.document.content,
    );
  }
  const document = await parseDocx(await createDocx(seed));
  const editorRef = React.createRef<DocxEditorRef>();
  const client = new QueryClient();
  const latest: {
    actions: ReturnType<typeof useReviewActions> | null;
    show: ((draft: DocxDraft) => void) | null;
  } = { actions: null, show: null };
  let draft = openDraft();
  const Review = () => {
    const [shownDraft, setShownDraft] = React.useState(draft);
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
      latest.show = setShownDraft;
    }, [actions]);
    return (
      <DocxEditor
        accessibleName="Review"
        document={document}
        {...useDraftHistory(NO_PLUGINS, editing(shownDraft), editorRef)}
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

  const proposals = PROPOSED.map((proposal, index): ReviewSuggestion => {
    const { id, type } = proposal;
    const blockId = snapshot.blocks.at(index)?.id ?? panic("Missing block");
    const row = {
      id,
      blockId,
      origin: "chat",
      status: "pending",
      summary: "Change the wording",
      severity: "low",
      area: "Wording",
      snapshot,
      createdAt: new Date(0),
      proposalBatchId: "batch",
      applyMode: null,
      revisionIds: null,
      undoHandle: null,
      persisted: true,
    } as const;
    if (type === "deleteBlock") {
      return {
        ...row,
        type,
        preview: { type, before: proposal.paragraph },
        pendingOperation: { id, blockId, type },
      };
    }
    const { find, replace } = proposal;
    return {
      ...row,
      type,
      preview: {
        type,
        before: find,
        after: replace,
        contextBefore: "",
        contextAfter: "",
      },
      pendingOperation: { id, blockId, type, find, replace },
    };
  });
  const rows = () => useReviewStore.getState().sessions[ENTITY_ID] ?? [];
  /** The queue as the review surfaces offer it. */
  const changes = () =>
    groupReviewChanges(
      orderSuggestionsByDocumentPosition(rows(), snapshot.blocks),
      snapshot.blocks,
    );
  const managedSuggestionIds = new Set<string>();
  let server = createServer();
  let shown: StartOptions["proposed"] = SUGGESTIONS;
  let acceptances = 0;
  let isStaging = false;
  /** Suggestions a save may not name: the server has no row for them. */
  let withoutRow: ReadonlySet<string> = new Set();
  /** The save on its way, as the page has one at a time. */
  let saving: { arrive: () => Promise<void> } | null = null;
  const beginSave = () => {
    if (saving !== null) {
      return;
    }
    const saved = draft;
    const rejectedBefore = server.rejected();
    const answer = Promise.withResolvers<undefined>();
    const sent = Promise.withResolvers<{
      buffer: ArrayBuffer;
      suggestions: readonly DraftSuggestion[];
    }>();
    const stored = storeEditorDocument({
      editor: editor(),
      record: UNWATCHED,
      wasChanged: () => false,
      captureContent: () => captureDraft(saved),
      keepUnwritten: () => panic("The editor writes its document"),
      upload: async (buffer, { noteStored, suggestions }) => {
        noteDraftSent(saved, suggestions);
        sent.resolve({ buffer, suggestions });
        await answer.promise;
        noteStored();
        return { type: "saved" };
      },
    });
    saving = {
      arrive: async () => {
        const { buffer, suggestions } = await sent.promise;
        const { paragraphs } = await extractDocxText(buffer);
        const inBytes = heldBy(paragraphs.map(({ text }) => text).join("\n"));
        const named = suggestions.map(({ id }) => id);
        const rejected = server.rejected();
        // The list of a save is of the same state as its bytes. Text without
        // a suggestion to name is the person's own.
        expect(named.toSorted()).toEqual(
          inBytes.filter(
            (id) =>
              named.includes(id) || !(rejected.has(id) || withoutRow.has(id)),
          ),
        );
        server.store({ draft: saved, list: suggestions, rejectedBefore });
        answer.resolve(undefined);
        await stored;
      },
    };
  };
  const arriveSave = async () => {
    const arriving = saving;
    saving = null;
    await act(async () => {
      await arriving?.arrive();
    });
  };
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
    const offered = changes().filter(
      (change) => reviewChangeStatus(change) === status,
    );
    return offered.at(index % Math.max(offered.length, 1)) ?? null;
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
    | {
        do: "accept";
        which: number;
        answer?: AcceptanceAnswer;
        /** The answer for the members of the change after its first. */
        rest?: AcceptanceAnswer;
      }
    | { do: "revert" | "reject" | "lose revert"; which: number }
    /** Its last member stays with a colleague, and the first cannot go back. */
    | { do: "half revert rejected"; which: number }
    | {
        do:
          | "accept all"
          | "type"
          | "undo"
          | "redo"
          | "begin save"
          | "save"
          | "wait";
      };
  const step = async (next: Step) => {
    // Its bytes are written, and answered, before the next thing happens.
    if (next.do === "save") {
      await arriveSave();
    }
    act(() => {
      const { acceptAll, acceptChange, rejectChange, revertChange } = actions();
      switch (next.do) {
        case "accept": {
          const change = pick(next.which, "pending");
          if (change !== null) {
            acceptances += 1;
            for (const [index, { id }] of change.members.entries()) {
              const answer = index === 0 ? next.answer : next.rest;
              server.answerAcceptance(id, answer ?? "ruled");
            }
            void acceptChange(change);
          }
          break;
        }
        case "accept all":
          for (const { id } of rows()) {
            server.answerAcceptance(id, "ruled");
          }
          void acceptAll(changes());
          break;
        case "revert":
        case "lose revert": {
          const change = pick(next.which, "accepted");
          if (next.do === "lose revert") {
            server.loseReverts();
          }
          if (change !== null) {
            revertChange(change);
          }
          break;
        }
        case "half revert rejected": {
          const change =
            pick(next.which, "rejected") ?? panic("No rejected change");
          server.takeElsewhere(change.members.at(-1)?.id ?? "");
          server.loseRejections();
          revertChange(change);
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
        case "begin save":
        case "save":
          beginSave();
          break;
        case "wait":
          break;
        default:
          next satisfies never;
          panic("Unhandled step");
      }
    });
    if (next.do === "save") {
      await arriveSave();
    }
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
  const start = async ({
    mode,
    isStaged,
    proposed = SUGGESTIONS,
    unstored = [],
  }: StartOptions) => {
    // An earlier start that ended in the middle may still send.
    await settle();
    await arriveSave();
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
    shown = proposed;
    withoutRow = new Set(unstored);
    const shownIds = new Set(proposed.map(({ id }) => id));
    isStaging = isStaged;
    act(() => {
      // An edit leaves nothing of the earlier start to redo.
      type();
      draft = openDraft();
      latest.show?.(draft);
      const store = useReviewStore.getState();
      store.setApplyMode(ENTITY_ID, mode);
      store.appendSuggestions(
        ENTITY_ID,
        proposals
          .filter(({ id }) => shownIds.has(id))
          .map((row) => ({ ...row, persisted: !unstored.includes(row.id) })),
      );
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
        .map((suggestion) => suggestion.suggestionId),
    );
    const markedDeletions = editor()
      .getTrackedChanges()
      .flatMap((change) => (change.type === "deletion" ? [change.text] : []));
    const holds = (proposal: (typeof PROPOSED)[number]) =>
      proposal.type === "replaceInBlock"
        ? text.includes(proposal.replace)
        : !text.includes(proposal.paragraph) ||
          markedDeletions.includes(proposal.paragraph);
    const drafted = new Set(readDraftSuggestions(draft).map(({ id }) => id));
    return (shown ?? SUGGESTIONS).map((proposal) => ({
      id: proposal.id,
      isInText: holds(proposal) && !staged.has(proposal.id),
      isDrafted: drafted.has(proposal.id),
      isRefusedBySave: server.isRefusedBySave(proposal.id),
      status: rows().find((row) => row.id === proposal.id)?.status,
    }));
  };
  return {
    held: () => server.held(),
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
    { answer: "unsent" },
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

for (const mode of [
  "direct",
  "tracked-changes",
] satisfies FolioAIEditApplyMode[]) {
  test(`an acceptance refused as decided while its text is in leaves the list as ${mode}, and only the text comes back`, async () => {
    const notice = jest.spyOn(stellaToast, "add").mockReturnValue("notice");
    const review = await mountReview();
    await review.start({ mode, isStaged: false });
    await review.step({ do: "accept", which: 0, answer: "decided" });
    const settled = { isDrafted: false, status: undefined };
    expect(review.observe().at(0)).toMatchObject({
      ...settled,
      isInText: false,
    });
    await review.step({ do: mode === "direct" ? "redo" : "undo" });
    await review.step({ do: "save" });
    expect(review.observe().at(0)).toMatchObject({
      ...settled,
      isInText: true,
    });
    expect(review.held()).toEqual([]);
    expect(notice).toHaveBeenCalledTimes(1);
  });
}

test("an acceptance refused as decided after its text was undone brings back only the text", async () => {
  jest.spyOn(stellaToast, "add").mockReturnValue("notice");
  const review = await mountReview();
  await review.start({ mode: "direct", isStaged: false });
  await review.step({ do: "accept", which: 0, answer: "unsent" });
  await review.step({ do: "undo" });
  // Waits behind the first one, so the draft has it before it is answered.
  await review.step({ do: "accept", which: 0, answer: "decided" });
  await review.step({ do: "undo" });
  await review.step({ do: "redo" });
  await review.step({ do: "undo" });
  await review.settle();
  await review.step({ do: "redo" });
  expect(review.observe().at(0)).toMatchObject({
    isInText: true,
    isDrafted: false,
    status: undefined,
  });
  await review.step({ do: "save" });
  expect(review.held()).toEqual([]);
});

test("a revert that cannot be taken back whole says so before anything else", async () => {
  const notice = jest.spyOn(stellaToast, "add").mockReturnValue("notice");
  const review = await mountReview();
  await review.start({ mode: "direct", isStaged: false, proposed: DELETIONS });
  await review.step({ do: "reject", which: 0 });
  await review.step({ do: "half revert rejected", which: 0 });
  await review.settle();
  expect(notice.mock.calls).toEqual([
    [
      expect.objectContaining({
        title: englishMessages.docxReview.persistFailed,
      }),
    ],
  ]);
});

test("a change whose text has to stay keeps only the members nobody else decided", async () => {
  const notice = jest.spyOn(stellaToast, "add").mockReturnValue("notice");
  const review = await mountReview();
  await review.start({ mode: "direct", isStaged: false, proposed: DELETIONS });
  await review.step({
    do: "accept",
    which: 0,
    answer: "decided",
    rest: "lost",
  });
  // Redone, so both are in the draft before the answers are in.
  await review.step({ do: "undo" });
  await review.step({ do: "redo" });
  await review.step({ do: "type" });
  await review.settle();
  expect(review.observe()).toMatchObject([
    { isInText: true, isDrafted: false, status: undefined },
    { isInText: true, isDrafted: true, status: "accepted" },
  ]);
  expect(notice).toHaveBeenCalledTimes(1);
  await review.step({ do: "save" });
  expect(review.held()).toEqual(DELETIONS.slice(1).map(({ id }) => id));
});

test("a member a colleague decided leaves the draft with the save, and the list once its change is answered", async () => {
  jest.spyOn(stellaToast, "add").mockReturnValue("notice");
  const review = await mountReview();
  await review.start({ mode: "direct", isStaged: false, proposed: DELETIONS });
  await review.step({
    do: "accept",
    which: 0,
    answer: "lost",
    rest: "decided",
  });
  await review.step({ do: "save" });
  expect(review.observe()).toMatchObject([
    { isDrafted: true, status: "accepted" },
    { isDrafted: false, isRefusedBySave: true },
  ]);
  await review.settle();
  expect(review.observe().at(1)).toMatchObject({
    isDrafted: false,
    status: undefined,
  });
});

for (const [name, steps] of [
  [
    "whose acceptance fails",
    [
      { do: "accept", which: 0, answer: "unsent", rest: "unsent" },
      { do: "type" },
    ],
  ],
  [
    "whose revert fails",
    [
      { do: "accept", which: 0 },
      { do: "lose revert", which: 0 },
    ],
  ],
] as const) {
  test(`a draft names no suggestion without a server row in a change ${name}`, async () => {
    jest.spyOn(stellaToast, "add").mockReturnValue("notice");
    const review = await mountReview();
    await review.start({
      mode: "direct",
      isStaged: false,
      proposed: DELETIONS,
      unstored: DELETIONS.slice(1).map(({ id }) => id),
    });
    for (const next of steps) {
      await review.step(next);
    }
    await review.settle();
    expect(review.observe()).toMatchObject([
      { isInText: true, isDrafted: true, status: "accepted" },
      { isInText: true, isDrafted: false, status: "accepted" },
    ]);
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

const draftAgreesWithText = async (history: {
  fewestSteps: number;
  mostSteps: number;
}) => {
  jest.spyOn(stellaToast, "add").mockReturnValue("notice");
  // The two deletions are one change.
  const which = fc.integer({ min: 0, max: SUGGESTIONS.length });
  const answer = fc.constantFrom(
    "ruled",
    "ruled",
    "refused",
    "decided",
    "lost",
    "unsent",
  );
  const review = await mountReview();
  return fc.property(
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
            answer,
            rest: answer,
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
          weight: 7,
          arbitrary: fc.record({
            do: fc.constantFrom(
              "undo",
              "redo",
              "undo",
              "redo",
              "begin save",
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
      { minLength: history.fewestSteps, maxLength: history.mostSteps },
    ),
    async (options, steps) => {
      await review.start({ ...options, proposed: PROPOSED });
      const check = (answers: "outstanding" | "settled" = "outstanding") => {
        for (const row of review.observe()) {
          const { status, isInText, isDrafted } = row;
          if (
            status === "rejected" ||
            status === undefined ||
            // Its row waits for the answers to the other members of its change.
            (answers === "outstanding" && row.isRefusedBySave)
          ) {
            // Decided here or by a colleague; any text is the person's own.
            expect(isDrafted).toBe(false);
            continue;
          }
          expect(status === "accepted").toBe(isInText);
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
      check("settled");
      const settled = review.observe();
      expect(settled.filter(({ status }) => status === "applying")).toEqual([]);
      expect(review.held()).toEqual(
        settled.flatMap(({ id, isDrafted }) => (isDrafted ? [id] : [])),
      );
    },
  );
};

// Each trace checks the live editor and parses the saved DOCX. Give short,
// medium and long traces their own editor and replayable property, so every
// run exercises the longer histories as well. Each length has ten
// traces in two tests: the first five, with the pinned ones, and from the
// sixth on, which a path of its index alone starts at.
const SIXTH_TRACE = "5";

test("the draft agrees with the editor after each of 8 to 10 review steps", async () => {
  await assertProperty(
    "the draft agrees with the editor after each of 8 to 10 review steps",
    await draftAgreesWithText({ fewestSteps: 8, mostSteps: 10 }),
    { numRuns: 5 },
  );
});

test("the draft agrees with the editor after each of 8 to 10 further review steps", async () => {
  await assertProperty(
    "the draft agrees with the editor after each of 8 to 10 further review steps",
    await draftAgreesWithText({ fewestSteps: 8, mostSteps: 10 }),
    { numRuns: 5, path: SIXTH_TRACE },
  );
});

test("the draft agrees with the editor after each of 11 to 13 review steps", async () => {
  await assertProperty(
    "the draft agrees with the editor after each of 11 to 13 review steps",
    await draftAgreesWithText({ fewestSteps: 11, mostSteps: 13 }),
    { numRuns: 5 },
  );
});

test("the draft agrees with the editor after each of 11 to 13 further review steps", async () => {
  await assertProperty(
    "the draft agrees with the editor after each of 11 to 13 further review steps",
    await draftAgreesWithText({ fewestSteps: 11, mostSteps: 13 }),
    { numRuns: 5, path: SIXTH_TRACE },
  );
});

test("the draft agrees with the editor after each of 14 to 16 review steps", async () => {
  await assertProperty(
    "the draft agrees with the editor after each of 14 to 16 review steps",
    await draftAgreesWithText({ fewestSteps: 14, mostSteps: 16 }),
    { numRuns: 5 },
  );
});

test("the draft agrees with the editor after each of 14 to 16 further review steps", async () => {
  await assertProperty(
    "the draft agrees with the editor after each of 14 to 16 further review steps",
    await draftAgreesWithText({ fewestSteps: 14, mostSteps: 16 }),
    { numRuns: 5, path: SIXTH_TRACE },
  );
});
