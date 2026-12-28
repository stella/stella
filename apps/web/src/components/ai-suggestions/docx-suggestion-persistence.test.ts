import { QueryClient } from "@tanstack/react-query";
import { expect, spyOn, test } from "bun:test";
import { createTranslator } from "use-intl/core";

import { REVIEW_DECISION } from "@stll/api-contract/review-decision";
import { stellaToast } from "@stll/ui/toast";

import {
  captureDraft,
  closeDocxDraft,
  leaveDocxDraft,
  noteDraftRevert,
  noteDraftSaved,
  useDocxDraftStore,
} from "@/components/docx/docx-draft-suggestions";
import {
  acceptedDirectly,
  openTestDraft,
} from "@/components/docx/docx-draft-suggestions.test-fixtures";
import en from "@/i18n/langs/en.json" with { type: "json" };
import { toSafeId } from "@/lib/safe-id";
import { docxSuggestionsOptions } from "@/lib/workspaces/queries/docx-suggestions";

import { createdDocxSuggestionRows } from "./docx-suggestion-cache";
import {
  createDocxSuggestionsRequest,
  rejectPendingDocxSuggestionsRequest,
  resolveDocxSuggestionRequest,
  revertDocxSuggestionRequest,
} from "./docx-suggestion-persistence";
import { rejectPendingReview } from "./reject-pending-review";
import { skipEveryMember } from "./review-change-apply.logic";
import {
  settleChangeResolutions,
  settleSkippedApplies,
} from "./review-change-resolution.logic";
import { useReviewStore } from "./review-store";
import type { ReviewSuggestion } from "./review-store";

const suggestion = (id: string): ReviewSuggestion => ({
  id,
  origin: "chat",
  blockId: "block",
  type: "deleteBlock",
  summary: id,
  preview: { type: "deleteBlock", before: "text" },
  severity: "medium",
  area: "Body",
  status: "pending",
  applyMode: null,
  revisionIds: null,
  proposalBatchId: "proposal",
  undoHandle: null,
  pendingOperation: { id, type: "deleteBlock", blockId: "block" },
  snapshot: null,
  persisted: false,
});

test("a suggestion batch without operations does not send a create request", async () => {
  const fetch = spyOn(globalThis, "fetch");
  const queryClient = new QueryClient();
  try {
    for (const suggestions of [
      [],
      [{ ...suggestion("ignored"), pendingOperation: null }],
    ]) {
      const result = await createDocxSuggestionsRequest({
        queryClient,
        workspaceId: "matter",
        entityId: "document",
        chatThreadId: undefined,
        suggestions,
      });
      expect(result.unwrap()).toBeNull();
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    queryClient.clear();
  }
});

test("the first persisted suggestion identifies the filtered batch intent", async () => {
  const queryClient = new QueryClient();
  const headers: Headers[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (...[_input, init]: Parameters<typeof globalThis.fetch>) => {
        headers.push(new Headers(init?.headers));
        return Response.json({
          items: [{ ref: "pending", id: "stored" }],
          createdAt: "2026-10-17T00:00:00.000Z",
        });
      },
      { preconnect: () => undefined },
    ),
  );
  try {
    const result = await createDocxSuggestionsRequest({
      queryClient,
      workspaceId: "matter",
      entityId: "document",
      chatThreadId: undefined,
      suggestions: [
        { ...suggestion("ignored"), pendingOperation: null },
        suggestion("pending"),
      ],
    });
    expect(result.unwrap()?.refToId).toEqual({ pending: "stored" });
    expect(headers).toHaveLength(1);
    expect(headers.at(0)?.get("Idempotency-Key")).toBe("pending");
  } finally {
    fetch.mockRestore();
    queryClient.clear();
  }
});

test.each(["NetworkError", "TimeoutError"])(
  "a lost create acknowledgement replays the same batch before retiring a stale proposal (%s)",
  async (failure) => {
    const queryClient = new QueryClient();
    const entityId = "review-ack";
    const target = { queryClient, entityId, workspaceId: "matter" };
    const writes: { key: string | null; body: string }[] = [];
    const pending = new Set<string>();
    const row = suggestion("pending");
    const serverId = "11111111-1111-4111-8111-111111111111";
    const store = useReviewStore.getState();
    store.appendSuggestions(entityId, [row]);
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
          const request = new Request(input, init);
          const body = await request.text();
          if (request.method === "PUT") {
            writes.push({ key: request.headers.get("Idempotency-Key"), body });
            if (writes.length === 1) {
              pending.add(serverId);
              throw new DOMException("Response lost", failure);
            }
            return Response.json({
              items: [{ ref: row.id, id: serverId }],
              createdAt: "2026-10-17T00:00:00.000Z",
            });
          }
          if (
            request.method === "PATCH" &&
            request.url.endsWith("/reject-pending") &&
            body === JSON.stringify({ suggestionIds: [serverId] })
          ) {
            pending.delete(serverId);
            return Response.json({ rejectedIds: [serverId], refused: [] });
          }
          return Response.json({}, { status: 400 });
        },
        { preconnect: () => undefined },
      ),
    );
    try {
      const create = async () => {
        const result = await createDocxSuggestionsRequest({
          ...target,
          chatThreadId: undefined,
          suggestions: [row],
        });
        if (result.isOk() && result.value) {
          store.reconcileServerIds(entityId, result.value);
        }
      };
      const earlierWrites = create();
      store.setStatusBatch(entityId, [row.id], "applying");
      const resolution = await settleSkippedApplies({
        entityId,
        earlierWrites,
        skipped: [skipEveryMember([row], "direct", "changedBlock")],
        rejectPending: async (suggestionIds) => {
          const answer = await rejectPendingDocxSuggestionsRequest({
            ...target,
            suggestionIds,
          });
          return answer.isOk()
            ? { type: "answered", refused: answer.value.refused }
            : { type: "failed" };
        },
      });
      expect(resolution).toEqual(["outdated"]);
      expect([...pending]).toEqual([]);
      expect(writes).toHaveLength(2);
      expect(writes.at(0)?.key).toBe(row.id);
      expect(writes.at(1)).toEqual(writes.at(0));
      expect(useReviewStore.getState().sessions[entityId]).toEqual([]);
    } finally {
      fetch.mockRestore();
      queryClient.clear();
      store.resetSession(entityId);
    }
  },
);

test.each(
  REVIEW_DECISION.flatMap((winner) => [
    { winner, losses: 1 },
    { winner, losses: 2 },
  ]),
)(
  "the winning decision survives $losses lost replies ($winner)",
  async ({ winner, losses }) => {
    const queryClient = new QueryClient();
    const target = { queryClient, entityId: "document", workspaceId: "matter" };
    const row = {
      ...suggestion("11111111-1111-4111-8111-111111111111"),
      persisted: true,
    };
    const writes: { key: string | null; body: string }[] = [];
    const receipts = new Map<string, boolean>();
    let serverStatus = winner === "rejected" ? "rejected" : "pending";
    let commits = 0;
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
          const request = new Request(input, init);
          if (
            request.method !== "PATCH" ||
            !request.url.endsWith(`/suggestion/${row.id}/resolve`)
          ) {
            return Response.json({}, { status: 400 });
          }
          const key = request.headers.get("Idempotency-Key");
          const body = await request.text();
          writes.push({ key, body });
          const updated = serverStatus === "pending";
          if (updated) {
            serverStatus = "accepted";
            commits++;
          }
          if (key && !receipts.has(key)) {
            receipts.set(key, updated);
          }
          if (writes.length <= losses) {
            throw new DOMException("Response lost", "TimeoutError");
          }
          return Response.json(
            ((key && receipts.get(key)) ?? updated)
              ? { updated: true }
              : { updated: false, reason: "decided" },
          );
        },
        { preconnect: () => undefined },
      ),
    );
    try {
      // The editor already applied the deletion before sending its decision.
      let editorText = "";
      const { results } = await settleChangeResolutions({
        resolutions: [
          {
            member: row,
            resolve: async () =>
              await resolveDocxSuggestionRequest({
                ...target,
                suggestionId: row.id,
                status: "accepted",
                appliedMode: "direct",
                draftApply: undefined,
              }),
            undo: async () =>
              await revertDocxSuggestionRequest({ ...target, suggestion: row }),
          },
        ],
        stands: (result) => result === "synced",
        run: async (_member, write) => await write(),
        rollback: () => {
          editorText = "text";
        },
        settleRefused: () => undefined,
      });
      expect(serverStatus).toBe(winner);
      expect(commits).toBe(winner === "accepted" ? 1 : 0);
      expect(editorText).toBe(winner === "accepted" ? "" : "text");
      expect(results).toEqual([winner === "accepted" ? "synced" : "decided"]);
      expect(writes).toHaveLength(losses + 1);
      expect(writes.at(0)?.key).toBeTruthy();
      expect(writes.at(0)?.body).toBe(
        JSON.stringify({ status: "accepted", appliedMode: "direct" }),
      );
      for (let attempt = 1; attempt <= losses; attempt++) {
        expect(writes.at(attempt)).toEqual(writes.at(0));
      }
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  },
);

test.each([
  { terminal: "aborted", attempts: 1, outcome: "failed" },
  { terminal: "refused", attempts: 1, outcome: "refused" },
  { terminal: "aborted", attempts: 2, outcome: "uncertain" },
  { terminal: "refused", attempts: 2, outcome: "uncertain" },
  { terminal: "timeout", attempts: 3, outcome: "uncertain" },
] as const)(
  "suggestion creation and resolution stop on $terminal at attempt $attempts",
  async ({ terminal, attempts, outcome }) => {
    const queryClient = new QueryClient();
    const invalidate = spyOn(queryClient, "invalidateQueries");
    let sent = 0;
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
          await new Request(input, init).text();
          sent++;
          if (sent < attempts || terminal === "timeout") {
            throw new DOMException("Response lost", "TimeoutError");
          }
          if (terminal === "aborted") {
            throw new DOMException("Cancelled", "AbortError");
          }
          return Response.json(
            { message: "Invalid operation" },
            { status: 400 },
          );
        },
        { preconnect: () => undefined },
      ),
    );
    try {
      const result = await createDocxSuggestionsRequest({
        queryClient,
        workspaceId: "matter",
        entityId: "document",
        chatThreadId: undefined,
        suggestions: [suggestion("pending")],
      });
      expect(result.isErr() && result.error.type).toBe(outcome);
      expect(fetch).toHaveBeenCalledTimes(attempts);
      expect(invalidate).toHaveBeenCalledTimes(outcome === "uncertain" ? 1 : 0);

      fetch.mockClear();
      invalidate.mockClear();
      sent = 0;
      const resolved = await resolveDocxSuggestionRequest({
        queryClient,
        workspaceId: "matter",
        entityId: "document",
        suggestionId: "11111111-1111-4111-8111-111111111111",
        status: "rejected",
        appliedMode: null,
        draftApply: undefined,
      });
      expect(resolved).toBe("failed");
      expect(fetch).toHaveBeenCalledTimes(attempts);
      expect(invalidate).toHaveBeenCalledTimes(outcome === "uncertain" ? 1 : 0);
    } finally {
      invalidate.mockRestore();
      fetch.mockRestore();
      queryClient.clear();
    }
  },
);

test.each([
  { allowed: 0, requests: 1 },
  { allowed: 1, requests: 2 },
])(
  "a save that may be sent again $allowed times ends as uncertain",
  async ({ allowed, requests }) => {
    const queryClient = new QueryClient();
    const invalidate = spyOn(queryClient, "invalidateQueries");
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          throw new DOMException("Response lost", "TimeoutError");
        },
        { preconnect: () => undefined },
      ),
    );
    let asked = 0;
    try {
      const result = await createDocxSuggestionsRequest({
        queryClient,
        workspaceId: "matter",
        entityId: "document",
        chatThreadId: undefined,
        suggestions: [suggestion("pending")],
        mayReplay: () => {
          asked++;
          return asked <= allowed;
        },
      });
      expect(result.isErr() && result.error.type).toBe("uncertain");
      expect(fetch).toHaveBeenCalledTimes(requests);
      // The lost save may have landed, so the list is read again.
      expect(invalidate).toHaveBeenCalledTimes(1);
    } finally {
      invalidate.mockRestore();
      fetch.mockRestore();
      queryClient.clear();
    }
  },
);

test("a lost undo reply leaves the accepted text undone and the suggestion pending", async () => {
  const queryClient = new QueryClient();
  const document = { workspaceId: "matter", entityId: "document" };
  const { queryKey } = docxSuggestionsOptions(document);
  queryClient.setQueryData(queryKey, { items: [] });
  const row: ReviewSuggestion = {
    ...suggestion("11111111-1111-4111-8111-111111111111"),
    persisted: true,
    status: "accepted",
    applyMode: "direct",
    createdAt: new Date("2026-01-01T00:00:00Z"),
  };
  const writes: (string | null)[] = [];
  let serverStatus = "accepted";
  let editorText = "text";
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
        const request = new Request(input, init);
        if (
          request.method !== "PATCH" ||
          !request.url.endsWith(`/suggestion/${row.id}/revert`)
        ) {
          return Response.json({}, { status: 400 });
        }
        const key = request.headers.get("Idempotency-Key");
        writes.push(key);
        if (writes.length === 1) {
          serverStatus = "pending";
          throw new DOMException("Committed without a reply", "NetworkError");
        }
        return Response.json(
          key !== null && key === writes.at(0)
            ? { updated: true }
            : { updated: false, reason: "already_open" },
        );
      },
      { preconnect: () => undefined },
    ),
  );
  try {
    const { results } = await settleChangeResolutions({
      resolutions: [
        {
          member: row,
          resolve: async () =>
            await revertDocxSuggestionRequest({
              ...document,
              suggestion: row,
              queryClient,
            }),
          undo: async () => "failed",
        },
      ],
      stands: (result) => result === "synced",
      run: async (_member, write) => await write(),
      rollback: () => {
        editorText = "";
      },
      settleRefused: () => undefined,
    });
    expect(serverStatus).toBe("pending");
    expect(editorText).toBe("text");
    expect(results).toEqual(["synced"]);
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryData(queryKey)).toEqual({ items: [] });
    expect(writes).toHaveLength(2);
    expect(writes.at(0)).toBeTruthy();
    expect(writes.at(1)).toEqual(writes.at(0));
  } finally {
    fetch.mockRestore();
    queryClient.clear();
  }
});

test.each([
  { operation: "create", laterStatus: "rejected" },
  { operation: "resolve", laterStatus: "pending" },
  { operation: "revert", laterStatus: "accepted" },
] as const)(
  "a $operation receipt preserves a later $laterStatus decision",
  async ({ operation, laterStatus }) => {
    const queryClient = new QueryClient();
    const target = { queryClient, entityId: "document", workspaceId: "matter" };
    const { queryKey } = docxSuggestionsOptions(target);
    const row = {
      ...suggestion("11111111-1111-4111-8111-111111111111"),
      createdAt: new Date("2026-01-01T00:00:00Z"),
    };
    // Another reviewer undid the resolution or reviewed the newly pending row.
    const newer = {
      items:
        laterStatus === "pending"
          ? createdDocxSuggestionRows({
              suggestions: [row],
              created: [
                { ref: row.id, id: toSafeId<"docxSuggestion">(row.id) },
              ],
              createdAt: row.createdAt,
            })
          : [],
    };
    let attempts = 0;
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          if (++attempts === 1) {
            throw new DOMException("Missing reply", "NetworkError");
          }
          queryClient.setQueryData(queryKey, newer);
          return Response.json(
            operation === "create"
              ? {
                  items: [{ ref: row.id, id: row.id }],
                  createdAt: row.createdAt,
                }
              : { updated: true },
          );
        },
        { preconnect: () => undefined },
      ),
    );
    try {
      if (operation === "create") {
        const created = await createDocxSuggestionsRequest({
          ...target,
          chatThreadId: undefined,
          suggestions: [row],
        });
        expect(created.unwrap()?.refToId).toEqual({ [row.id]: row.id });
      } else if (operation === "resolve") {
        expect(
          await resolveDocxSuggestionRequest({
            ...target,
            suggestionId: row.id,
            status: "accepted",
            appliedMode: "direct",
            draftApply: undefined,
          }),
        ).toBe("synced");
      } else {
        expect(
          await revertDocxSuggestionRequest({
            ...target,
            suggestion: row,
          }),
        ).toBe("synced");
      }
      expect(attempts).toBe(2);
      expect(queryClient.getQueryData(queryKey)).toEqual(newer);
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  },
);

test("an acceptance refused for its ended session is reported to that session", async () => {
  const queryClient = new QueryClient();
  const suggestionId = "11111111-1111-4111-8111-111111111111";
  const { apply, draft } = openTestDraft({ entityId: "document" });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => Response.json({ updated: false, reason: "session_ended" }),
      {
        preconnect: () => undefined,
      },
    ),
  );
  const reports = () =>
    useDocxDraftStore.getState().drafts.get(draft)?.endedReports;
  try {
    const result = await resolveDocxSuggestionRequest({
      queryClient,
      workspaceId: "matter",
      entityId: "document",
      suggestionId,
      status: "accepted",
      appliedMode: "direct",
      draftApply: apply(acceptedDirectly(suggestionId)),
    });
    expect(result).toBe("session_ended");
    expect(reports()).toBe(1);
  } finally {
    closeDocxDraft(draft, "no_changes");
    fetch.mockRestore();
    queryClient.clear();
  }
});

test("an acceptance whose text a version has names no edit session", async () => {
  const queryClient = new QueryClient();
  const suggestionId = "11111111-1111-4111-8111-111111111111";
  const { apply, draft } = openTestDraft({ entityId: "document" });
  const inVersion = apply(acceptedDirectly(suggestionId));
  captureDraft(draft).noteStored();
  const afterVersion = apply(acceptedDirectly(suggestionId));
  closeDocxDraft(draft, "finalized");
  const named: unknown[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        named.push(await new Request(input, init).json());
        return Response.json({ updated: true });
      },
      { preconnect: () => undefined },
    ),
  );
  const accept = async (draftApply: ReturnType<typeof apply>) =>
    await resolveDocxSuggestionRequest({
      queryClient,
      workspaceId: "matter",
      entityId: "document",
      suggestionId,
      status: "accepted",
      appliedMode: "direct",
      draftApply,
    });
  try {
    expect(await accept(inVersion)).toBe("synced");
    expect(await accept(afterVersion)).toBe("synced");
    expect(named).toEqual([
      { status: "accepted", appliedMode: "direct" },
      {
        status: "accepted",
        appliedMode: "direct",
        editSessionId: draft.sessionId,
      },
    ]);
  } finally {
    fetch.mockRestore();
    queryClient.clear();
  }
});

test.each([
  { label: "that named it", names: true, answer: "synced" },
  { label: "that did not", names: false, answer: "decided" },
] as const)(
  "an acceptance answered after a version $label is $answer",
  async ({ answer, names }) => {
    const queryClient = new QueryClient();
    const suggestionId = "11111111-1111-4111-8111-111111111111";
    const { apply, draft } = openTestDraft({ entityId: "document" });
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          noteDraftSaved(
            draft,
            names ? [acceptedDirectly(suggestionId)] : [],
            new Set(),
          );
          closeDocxDraft(draft, "finalized");
          return Response.json({ updated: false, reason: "decided" });
        },
        { preconnect: () => undefined },
      ),
    );
    try {
      expect(
        await resolveDocxSuggestionRequest({
          queryClient,
          workspaceId: "matter",
          entityId: "document",
          suggestionId,
          status: "accepted",
          appliedMode: "direct",
          draftApply: apply(acceptedDirectly(suggestionId)),
        }),
      ).toBe(answer);
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  },
);

const HELD_ID = "11111111-1111-4111-8111-111111111111";
const OPEN_ID = "22222222-2222-4222-8222-222222222222";

/** Answers each request with what `answer` makes of its body. */
const answerWith = (answer: (body: string) => object) => {
  const bodies: string[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
        const body = await new Request(input, init).text();
        bodies.push(body);
        return Response.json(answer(body));
      },
      { preconnect: () => undefined },
    ),
  );
  return { bodies, fetch };
};

test("a server that gives no reason for a refusal is read without one", async () => {
  const queryClient = new QueryClient();
  const target = { queryClient, workspaceId: "matter", entityId: "document" };
  const { fetch } = answerWith((body) =>
    body.includes("suggestionIds")
      ? { rejectedIds: [OPEN_ID] }
      : { updated: false },
  );
  try {
    expect(
      await resolveDocxSuggestionRequest({
        ...target,
        suggestionId: HELD_ID,
        status: "accepted",
        appliedMode: "direct",
        draftApply: undefined,
      }),
    ).toBe("decided");
    expect(
      await revertDocxSuggestionRequest({
        ...target,
        suggestion: suggestion(HELD_ID),
      }),
    ).toBe("already_open");
    const rejected = await rejectPendingDocxSuggestionsRequest({
      ...target,
      suggestionIds: [HELD_ID, OPEN_ID],
    });
    expect(rejected.unwrap()).toEqual({
      refused: [{ id: HELD_ID, reason: "decided" }],
      landed: "synced",
    });
  } finally {
    fetch.mockRestore();
    queryClient.clear();
  }
});

const DRAFT_ENDS = [
  {
    name: "left",
    reason: "held_in_draft",
    text: en.inspector.review.acceptedInDraft,
  },
  {
    name: "published",
    reason: "decided",
    text: en.docxReview.staleResolution,
  },
] as const;

for (const { name, reason, text } of DRAFT_ENDS) {
  /** A suggestion open again in the list while the stored draft, which ends
   *  during the decision, has its text; and one no draft has. */
  const startWhileStored = () => {
    const entityId = `reject-${name}`;
    const queryClient = new QueryClient();
    const { apply, draft } = openTestDraft({ entityId });
    const accepted = apply(acceptedDirectly(HELD_ID));
    const copy = captureDraft(draft);
    noteDraftSaved(draft, copy.suggestions, new Set());
    copy.noteStored();
    noteDraftRevert([accepted]);
    const store = useReviewStore.getState();
    store.appendSuggestions(
      entityId,
      [HELD_ID, OPEN_ID].map((id) => ({ ...suggestion(id), persisted: true })),
    );
    const server = answerWith(() => ({ rejectedIds: [OPEN_ID], refused: [] }));
    const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
    return {
      entityId,
      queryClient,
      server,
      toast,
      endDraft: async () => {
        if (name === "left") {
          await leaveDocxDraft(draft, Promise.resolve());
        } else {
          closeDocxDraft(draft, "finalized");
        }
      },
      cleanUp: () => {
        toast.mockRestore();
        server.fetch.mockRestore();
        queryClient.clear();
        store.resetSession(entityId);
        useDocxDraftStore.setState({ drafts: new Map() });
      },
    };
  };

  test(`rejecting several while the draft is ${name} refuses only what its text has`, async () => {
    const { cleanUp, endDraft, entityId, queryClient, server } =
      startWhileStored();
    try {
      const answer = rejectPendingDocxSuggestionsRequest({
        queryClient,
        workspaceId: "matter",
        entityId,
        suggestionIds: [HELD_ID, OPEN_ID],
      });
      await endDraft();
      expect((await answer).unwrap()).toEqual({
        refused: [{ id: HELD_ID, reason }],
        landed: "synced",
      });
      expect(server.bodies).toEqual([
        JSON.stringify({ suggestionIds: [OPEN_ID] }),
      ]);
    } finally {
      cleanUp();
    }
  });

  test(`dismissing the review while the draft is ${name} rejects the rest and says where the row is`, async () => {
    const { cleanUp, endDraft, entityId, queryClient, toast } =
      startWhileStored();
    try {
      const answer = rejectPendingReview({
        queryClient,
        reviewEntityId: entityId,
        file: { workspaceId: "matter", entityId },
        settleWrites: async () => await Promise.resolve(),
        readEditor: () => null,
        t: createTranslator({ locale: "en", messages: en }),
      });
      // It waits for the draft by then.
      for (let turn = 0; turn < 8; turn++) {
        await Promise.resolve();
      }
      await endDraft();
      expect(await answer).toBe(true);
      expect(toast.mock.calls).toEqual([
        [expect.objectContaining({ title: text })],
      ]);
      // The draft's end left the held row to the list the server gives.
      expect(
        useReviewStore
          .getState()
          .sessions[entityId]?.map(({ id, status }) => [id, status]),
      ).toEqual([[OPEN_ID, "rejected"]]);
    } finally {
      cleanUp();
    }
  });
}
