import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { stellaToast } from "@stll/ui/toast";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, renderHook, act, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { useSkillHistoryActions } = await import("./use-skill-history-actions");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { toAPIError } = await import("@/lib/errors/api");
const {
  knowledgeKeys,
  skillCommentsOptions,
  skillDetailOptions,
  skillProposalOptions,
  skillProposalsOptions,
  skillRevisionsOptions,
} = await import("@/lib/knowledge/queries");
const { API_VERSION_CONFLICT_ERROR_CODE, SKILL_PROPOSAL_REVIEW_REFUSAL_CODE } =
  await import("@stll/api-contract");

type Actions = ReturnType<typeof useSkillHistoryActions>;

/** The skill read as `copyVersion`, with nothing else on its way. */
const draftReadAs = (copyVersion: string) => ({
  copyVersion,
  owner: {
    beginWrite: async ({ base }: { base: string }) => ({
      end: () => undefined,
      expectedCopyVersion: base,
      written: () => undefined,
    }),
  },
});

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test.each([403, 404, 409, 500])(
  "skill-history writes preserve localized refusal descriptions for status %i",
  async (status) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    clients.push(client);
    const { result } = renderHook(
      () =>
        useSkillHistoryActions({
          organizationId: "organization",
          skillId: "skill",
          userId: "user",
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={messages}>
              {children}
            </IntlProvider>
          </QueryClientProvider>
        ),
      },
    );
    const privateMessage = "Private skill implementation detail";
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => Response.json({ message: privateMessage }, { status }),
        {
          preconnect: globalThis.fetch.preconnect,
        },
      ),
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    try {
      await act(async () => {
        const comment = await result.current.addComment({
          revisionId: "revision",
          start: 0,
          end: 3,
          body: "Comment",
        });
        expect(comment.isErr()).toBe(true);
        await result.current.createProposal();
        await result.current.reviewProposal({
          proposalId: "proposal",
          lawSignalId: null,
          decision: "accepted",
        });
      });
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(toast).toHaveBeenCalledTimes(3);
      const error = toAPIError({ status, value: { message: privateMessage } });
      expect(error.message).not.toBe(privateMessage);
      for (const [options] of toast.mock.calls) {
        expect(options).toMatchObject({
          type: "error",
          description: error.message,
        });
      }
      expect(JSON.stringify(toast.mock.calls)).not.toContain(privateMessage);

      // The dialog that asked says why, so the delete rejects without a toast.
      const refusal = await Result.tryPromise({
        try: async () => await result.current.deleteComment("comment"),
        catch: (cause) => cause,
      });
      expect(refusal.isErr() && refusal.error).toMatchObject({
        message: error.message,
      });
      expect(toast).toHaveBeenCalledTimes(3);
    } finally {
      toast.mockRestore();
      fetch.mockRestore();
    }
  },
);

test.each([
  [
    SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
    null,
    {
      title: messages.skillHistory.reviewAlreadyDecided,
      description: messages.skillHistory.reviewAlreadyDecidedDescription,
    },
  ],
  [
    SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
    "law-signal",
    {
      title: messages.common.outOfDate,
      description: messages.skillHistory.reviewAlreadyDecidedDescription,
    },
  ],
  [
    SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
    null,
    {
      title: messages.skillHistory.reviewBaseChanged,
      description: messages.skillHistory.reviewBaseChangedDescription,
    },
  ],
  [
    SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.notSubmitted,
    null,
    {
      title: messages.skillHistory.reviewNotSubmitted,
      description: messages.skillHistory.reviewNotSubmittedDescription,
    },
  ],
])(
  "a review refused with %s for signal %s refetches the proposal and says what changed",
  async (code, lawSignalId, notice) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    clients.push(client);
    const { result } = renderHook(
      () =>
        useSkillHistoryActions({
          organizationId: "organization",
          skillId: "skill",
          userId: "user",
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={messages}>
              {children}
            </IntlProvider>
          </QueryClientProvider>
        ),
      },
    );
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () =>
          Response.json({ code, message: "Refused" }, { status: 409 }),
        {
          preconnect: globalThis.fetch.preconnect,
        },
      ),
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
    const invalidate = spyOn(client, "invalidateQueries");
    try {
      let decided: boolean | undefined;
      await act(async () => {
        decided = await result.current.reviewProposal({
          proposalId: "proposal",
          lawSignalId,
          decision: lawSignalId === null ? "accepted" : "scheduled",
        });
      });
      expect(decided).toBe(false);
      expect(toast.mock.calls).toEqual([[{ ...notice, type: "info" }]]);
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: knowledgeKeys.skills.proposal(
          "organization",
          "user",
          "skill",
          "proposal",
        ),
      });
    } finally {
      invalidate.mockRestore();
      toast.mockRestore();
      fetch.mockRestore();
    }
  },
);

test("a queued submission uses the version acknowledged by a base update", async () => {
  const initial = "2026-01-01T00:00:00.000Z";
  const updatedAt = "2026-01-01T00:00:01.000Z";
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const { result } = renderHook(
    () =>
      useSkillHistoryActions({
        organizationId: "organization",
        skillId: "skill",
        userId: "user",
        proposal: { id: "proposal", updatedAt: initial },
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages}>
            {children}
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );

  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        Response.json({
          id: "proposal",
          updatedAt,
          baseRevisionId: "revision",
        }),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    await act(async () => {
      await Promise.all([
        result.current.updateProposalToCurrent("proposal"),
        result.current.setProposalStatus("proposal", "proposed"),
      ]);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]?.[1]?.body).toContain(initial);
    expect(fetch.mock.calls[1]?.[1]?.body).toContain(updatedAt);
  } finally {
    fetch.mockRestore();
  }
});

test("a base update recovers after a version conflict using the refreshed timestamp without advancing editor writes", async () => {
  const initial = "2026-01-01T00:00:00.000Z";
  const refreshed = "2026-01-01T00:00:05.000Z";
  const applied = "2026-01-01T00:00:06.000Z";
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  let currentUpdatedAt = initial;
  const { result, rerender } = renderHook(
    () =>
      useSkillHistoryActions({
        organizationId: "organization",
        skillId: "skill",
        userId: "user",
        proposal: { id: "proposal", updatedAt: currentUpdatedAt },
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages}>
            {children}
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );

  let attempt = 0;
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        attempt += 1;
        if (attempt === 1) {
          return Response.json(
            { code: API_VERSION_CONFLICT_ERROR_CODE, message: "Conflict" },
            { status: 409 },
          );
        }
        return Response.json({
          id: "proposal",
          updatedAt: applied,
          baseRevisionId: "revision",
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
  const invalidate = spyOn(client, "invalidateQueries");
  try {
    await act(async () => {
      expect(await result.current.updateProposalToCurrent("proposal")).toBe(
        false,
      );
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: knowledgeKeys.skills.proposal(
        "organization",
        "user",
        "skill",
        "proposal",
      ),
    });

    currentUpdatedAt = refreshed;
    rerender();

    await act(async () => {
      expect(await result.current.updateProposalToCurrent("proposal")).toBe(
        true,
      );
    });
    expect(fetch.mock.calls[0]?.[1]?.body).toContain(initial);
    expect(fetch.mock.calls[1]?.[1]?.body).toContain(refreshed);

    // An ordinary editor write still uses the initial snapshot timestamp.
    await act(async () => {
      await result.current.setProposalStatus("proposal", "proposed");
    });
    expect(fetch.mock.calls[2]?.[1]?.body).toContain(initial);
  } finally {
    invalidate.mockRestore();
    toast.mockRestore();
    fetch.mockRestore();
  }
});

test.each([
  {
    code: null,
    taken: true,
    notices: [],
  },
  {
    code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.draftChanged,
    taken: false,
    notices: [
      {
        title: messages.skillHistory.takeOverDraftChanged,
        description: messages.skillHistory.takeOverDraftChangedDescription,
        type: "info",
      },
    ],
  },
])(
  "taking a proposal over names the proposal, not its text (refusal: $code)",
  async ({ code, taken, notices }) => {
    const updatedAt = "2026-01-01T00:00:00.000Z";
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    clients.push(client);
    const { result } = renderHook(
      () =>
        useSkillHistoryActions({
          organizationId: "organization",
          skillId: "skill",
          userId: "user",
          proposal: { id: "proposal", updatedAt },
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={messages}>
              {children}
            </IntlProvider>
          </QueryClientProvider>
        ),
      },
    );
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () =>
          code === null
            ? Response.json({ id: "skill", copyVersion: "next", updatedAt })
            : Response.json({ code, message: "Refused" }, { status: 409 }),
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
    try {
      let answer: boolean | undefined;
      await act(async () => {
        answer = await result.current.takeOverProposal(
          "proposal",
          draftReadAs("read"),
        );
      });
      expect(answer).toBe(taken);
      expect(toast.mock.calls.map(([options]) => options)).toEqual([
        ...notices,
      ]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(await new Response(fetch.mock.calls[0]?.[1]?.body).json()).toEqual(
        {
          expectedCopyVersion: "read",
          proposal: { expectedUpdatedAt: updatedAt, id: "proposal" },
        },
      );
    } finally {
      toast.mockRestore();
      fetch.mockRestore();
    }
  },
);

test.each([
  {
    name: "taking a proposal over",
    write: async (actions: Actions) =>
      await actions.takeOverProposal("proposal", draftReadAs("read")),
  },
  {
    name: "a proposal from notes",
    write: async (actions: Actions) => await actions.proposeFromNotes(["note"]),
  },
  {
    name: "a suggested improvement",
    write: async (actions: Actions) => await actions.suggestImprovements(),
  },
])("$name reads again what the skill's screen shows", async ({ write }) => {
  const updatedAt = "2026-01-01T00:00:00.000Z";
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const organizationId = MEMBER_SESSION.session.activeOrganizationId;
  const { userId } = MEMBER_SESSION.session;
  // How often each address was read.
  const reads = new Map<string, number>();
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method === "GET") {
          const { pathname } = new URL(request.url);
          reads.set(pathname, (reads.get(pathname) ?? 0) + 1);
          return Response.json({ items: [], nextCursor: null });
        }
        return Response.json({ id: "new", copyVersion: "next", updatedAt });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const { result } = renderHook(
    () => {
      const skill = [organizationId, userId, "skill"] as const;
      useQuery(skillDetailOptions(...skill));
      useQuery(skillRevisionsOptions(...skill));
      useQuery(skillProposalsOptions(...skill));
      useQuery(skillProposalOptions(...skill, "proposal"));
      useQuery(skillCommentsOptions(...skill));
      return useSkillHistoryActions({
        organizationId,
        skillId: "skill",
        userId,
        proposal: { id: "proposal", updatedAt },
      });
    },
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages}>
            {children}
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );
  try {
    await waitFor(() => {
      expect([...reads.values()]).toEqual([1, 1, 1, 1, 1]);
    });
    await act(async () => {
      await write(result.current);
    });
    await waitFor(() => {
      expect([...reads.values()]).toEqual([2, 2, 2, 2, 2]);
    });
  } finally {
    fetch.mockRestore();
  }
});
