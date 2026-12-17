import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { InstalledSkillResourceTab } from "@/components/inspector/inspector-store-types";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: originalFetch.preconnect,
});
const { stellaToast } = await import("@stll/ui/toast");
const { cleanup, render, renderHook, fireEvent, waitFor, act } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { skillDetailOptions } = await import("@/lib/knowledge/queries");
const { toSafeId } = await import("@/lib/safe-id");
const { toAPIError } = await import("@/lib/errors/api");
const { useSkillWrites } = await import("./skill-history/use-skill-writes");
const { SkillResourcePanel } = await import("./skill-resource-panel");

const clients: InstanceType<typeof QueryClient>[] = [];
beforeEach(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "http://localhost:3000" });
  }
});
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const tab = {
  type: "skill-resource",
  id: "skill-resource:skill:notes.txt",
  label: "notes.txt",
  skillName: "test-skill",
  origin: "authored",
  skillId: "skill",
  target: "resource",
  resourcePath: "notes.txt",
  mimeType: "text/plain",
  content: "Original notes",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as const satisfies InstalledSkillResourceTab;

const mount = (
  target: InstalledSkillResourceTab["target"] = "resource",
  reviewPolicy: "direct" | "second_admin" = "direct",
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData(
    skillDetailOptions("organization", "user", "skill").queryKey,
    {
      id: toSafeId<"agentSkill">("skill"),
      scope: "team",
      tier: "edit",
      reviewPolicy,
      origin: "authored",
      userId: "user",
      slug: "test-skill",
      name: "Test skill",
      description: "Test instructions",
      version: null,
      license: null,
      compatibility: null,
      sourceUrl: null,
      contentHash: "hash",
      enabled: true,
      invocation: "auto",
      boundClientId: null,
      boundWorkspaceId: null,
      body: "Instructions",
      command: null,
      updatedAt: tab.updatedAt,
      createdAt: "2026-01-01T00:00:00.000Z",
      resources: [],
    },
  );
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "organization",
            email: "member@example.test",
            id: "user",
            image: null,
            name: "Member",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <FormattingProvider locale="en" timeZone="UTC">
            <SkillResourcePanel
              tab={{ ...tab, target }}
              onClose={() => undefined}
            />
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

test.each([403, 404, 409, 500])(
  "resource text saves preserve localized refusal descriptions for status %i",
  async (status) => {
    const privateMessage = "Private resource storage details";
    const requests: { path: string; method: string; body: unknown }[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (
          input: Parameters<typeof globalThis.fetch>[0],
          init?: Parameters<typeof globalThis.fetch>[1],
        ) => {
          const request = new Request(input, init);
          requests.push({
            path: new URL(request.url).pathname,
            method: request.method,
            body: await request.json(),
          });
          return Response.json({ message: privateMessage }, { status });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    try {
      const view = mount();
      await act(async () =>
        fireEvent.click(
          view.getByRole("button", { name: messages.common.edit }),
        ),
      );
      const editor = view.getByRole("textbox", {
        name: messages.common.edit,
      });
      await act(async () =>
        fireEvent.change(editor, { target: { value: "Updated notes" } }),
      );
      await act(async () =>
        fireEvent.click(
          view.getByRole("button", { name: messages.common.save }),
        ),
      );
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      expect(requests).toEqual([
        {
          path: "/v1/skills/skill/resources",
          method: "PATCH",
          body: {
            expectedUpdatedAt: tab.updatedAt,
            path: "notes.txt",
            content: "Updated notes",
          },
        },
      ]);
      expect(toast.mock.calls.at(0)?.at(0)).toMatchObject({
        type: "error",
        description: toAPIError({ status, value: { message: privateMessage } })
          .message,
      });
      expect(JSON.stringify(toast.mock.calls)).not.toContain(privateMessage);
      expect("value" in editor ? editor.value : undefined).toBe(
        "Updated notes",
      );
      expect(
        view
          .getByRole("button", { name: messages.common.save })
          .hasAttribute("disabled"),
      ).toBe(false);
    } finally {
      toast.mockRestore();
      fetch.mockRestore();
    }
  },
);

test("saving the body in the inspector leaves another editor on its own base", async () => {
  const other = renderHook(() => useSkillWrites(tab.skillId, tab.updatedAt));
  const next = "2026-01-01T00:00:00.001Z";
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        Response.json({
          updatedAt: next,
          body: "Inspector edit",
          scope: "team",
          origin: "authored",
          userId: "user",
          resources: [],
        }),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const toast = spyOn(stellaToast, "add").mockReturnValue("saved");
  try {
    const view = mount("body");
    await act(async () =>
      fireEvent.click(view.getByRole("button", { name: messages.common.edit })),
    );
    await act(async () =>
      fireEvent.change(
        view.getByRole("textbox", { name: messages.common.edit }),
        { target: { value: "Inspector edit" } },
      ),
    );
    await act(async () =>
      fireEvent.click(view.getByRole("button", { name: messages.common.save })),
    );
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "success" }),
      ),
    );
    await other.result.current(async (base) => {
      expect(base).toBe(tab.updatedAt);
      return null;
    });
  } finally {
    toast.mockRestore();
    fetch.mockRestore();
  }
});

test("saving a protected file creates a proposal without replacing the open file", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("proposed");
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        Response.json({
          proposalId: "019a0000-0000-7000-8000-000000000205",
          updatedAt: tab.updatedAt,
        }),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    const view = mount("resource", "second_admin");
    const labels = messages.knowledge.agentSkills;
    expect(view.getByText(labels.reviewNotice)).toBeDefined();
    fireEvent.click(view.getByRole("button", { name: messages.common.edit }));
    fireEvent.change(
      view.getByRole("textbox", { name: messages.common.edit }),
      {
        target: { value: "Proposed notes" },
      },
    );
    fireEvent.click(view.getByRole("button", { name: labels.reviewSave }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        type: "success",
        title: labels.reviewSaved,
      }),
    );
    expect(view.getByText(tab.content)).toBeDefined();
    expect(view.queryByText("Proposed notes")).toBeNull();
  } finally {
    toast.mockRestore();
    fetch.mockRestore();
  }
});
