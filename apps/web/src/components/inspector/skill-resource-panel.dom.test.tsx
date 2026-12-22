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
const {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { useState } = await import("react");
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
const { useInspectorTabsStore } = await import("./inspector-tabs-store");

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
  useInspectorTabsStore.setState({ tabs: [] });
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

const skillDetail = ({
  content,
  updatedAt,
}: {
  content: string;
  updatedAt: string;
}) => ({
  id: toSafeId<"agentSkill">("skill"),
  scope: "team" as const,
  origin: "authored" as const,
  userId: "user",
  slug: "test-skill",
  name: "Test skill",
  description: "Test instructions",
  version: null,
  license: null,
  compatibility: null,
  sourceUrl: null,
  contentHash: "hash",
  publication: "published" as const,
  draft: null,
  enabled: true,
  invocation: "auto" as const,
  boundClientId: null,
  boundWorkspaceId: null,
  body: "Instructions",
  command: null,
  updatedAt,
  createdAt: "2026-01-01T00:00:00.000Z",
  resources: [
    {
      id: toSafeId<"agentSkillResource">(
        "019a0000-0000-7000-8000-000000000102",
      ),
      path: tab.resourcePath,
      content,
      sizeBytes: new TextEncoder().encode(content).length,
    },
  ],
});

const MountedPanel = () => {
  const [app] = useState(() =>
    createRouter({
      history: createMemoryHistory(),
      routeTree: createRootRoute(),
    }),
  );
  const active = useInspectorTabsStore((state) => state.tabs.at(0));
  return active?.type === "skill-resource" ? (
    // The panel stands in the app, whose router guards its unsaved text.
    <RouterContextProvider router={app}>
      <SkillResourcePanel tab={active} onClose={() => undefined} />
    </RouterContextProvider>
  ) : null;
};

const mount = (target: InstalledSkillResourceTab["target"] = "resource") => {
  useInspectorTabsStore.setState({ tabs: [{ ...tab, target }] });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "admin");
  client.setQueryData(
    skillDetailOptions("organization", "user", "skill").queryKey,
    skillDetail(tab),
  );
  const view = render(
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
            <MountedPanel />
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { ...view, client };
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

test.each(["tab", "detail", "changed", "stale"])(
  "the save base follows only a matching newer resource (%s)",
  async (scenario) => {
    const updatedAt =
      scenario === "stale"
        ? "2025-12-31T23:59:59.999Z"
        : "2026-01-01T00:00:00.002Z";
    const content = scenario === "changed" ? "Concurrent notes" : tab.content;
    const writes: unknown[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (
          input: Parameters<typeof globalThis.fetch>[0],
          init?: Parameters<typeof globalThis.fetch>[1],
        ) => {
          const request = new Request(input, init);
          writes.push(await request.json());
          return Response.json({ message: "Conflict" }, { status: 409 });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    try {
      const view = mount();
      fireEvent.click(view.getByRole("button", { name: messages.common.edit }));
      const field = view.getByRole("textbox", { name: messages.common.edit });
      fireEvent.change(field, { target: { value: "In progress" } });
      await act(async () => {
        if (scenario === "detail") {
          view.client.setQueryData(
            skillDetailOptions("organization", "user", "skill").queryKey,
            skillDetail({ content, updatedAt }),
          );
        } else {
          useInspectorTabsStore
            .getState()
            .updateSkillResourceTabContent(tab.id, content, updatedAt);
        }
      });
      fireEvent.change(field, { target: { value: "Local notes" } });
      fireEvent.click(view.getByRole("button", { name: messages.common.save }));
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      expect(writes).toEqual([
        {
          path: tab.resourcePath,
          content: "Local notes",
          expectedUpdatedAt:
            scenario === "changed" || scenario === "stale"
              ? tab.updatedAt
              : updatedAt,
        },
      ]);
      expect(field).toHaveProperty("value", "Local notes");
    } finally {
      toast.mockRestore();
      fetch.mockRestore();
    }
  },
);

test.each(["Later text", "Original notes", "Submitted"])(
  "accepting the submitted revision keeps the later draft %s",
  async (latest) => {
    const submitted = "Submitted";
    const revision = "2026-01-01T00:00:00.001Z";
    const gate = Promise.withResolvers<Response>();
    const writes: unknown[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (
          input: Parameters<typeof globalThis.fetch>[0],
          init?: Parameters<typeof globalThis.fetch>[1],
        ) => {
          const request = new Request(input, init);
          if (request.method !== "PATCH") {
            return Response.json(
              skillDetail(
                writes.length === 1
                  ? { content: submitted, updatedAt: revision }
                  : { content: latest, updatedAt: "2026-01-01T00:00:00.002Z" },
              ),
            );
          }
          writes.push(await request.json());
          if (writes.length === 1) {
            return await gate.promise;
          }
          return Response.json({ updatedAt: "2026-01-01T00:00:00.002Z" });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("saved");
    try {
      const view = mount();
      const field = () =>
        view.getByRole("textbox", { name: messages.common.edit });
      const save = () =>
        view.getByRole("button", { name: messages.common.save });
      const change = (value: string) =>
        fireEvent.change(field(), { target: { value } });
      fireEvent.click(view.getByRole("button", { name: messages.common.edit }));
      change(submitted);
      fireEvent.click(save());
      await waitFor(() => expect(writes).toHaveLength(1));
      await act(async () => change("Intermediate"));
      await act(async () => change(latest));
      expect(field()).toHaveProperty("value", latest);
      await act(async () => {
        gate.resolve(Response.json({ updatedAt: revision }));
        await gate.promise;
      });
      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({ type: "success" }),
        ),
      );
      expect(field()).toHaveProperty("value", latest);
      expect(save().getAttribute("aria-disabled") === "true").toBe(
        latest === submitted,
      );
      if (latest !== submitted) {
        fireEvent.click(save());
        await waitFor(() => expect(writes).toHaveLength(2));
        expect(writes[1]).toEqual({
          path: tab.resourcePath,
          content: latest,
          expectedUpdatedAt: revision,
        });
        await waitFor(() =>
          expect(
            view.queryByRole("textbox", { name: messages.common.edit }) ===
              null,
          ).toBe(true),
        );
      }
    } finally {
      toast.mockRestore();
      fetch.mockRestore();
    }
  },
);

test.each(["refresh", "replacement", "newer"])(
  "a late resource PATCH handles a tab %s without splitting its text and revision",
  async (scenario) => {
    const gate = Promise.withResolvers<Response>();
    const sent = Promise.withResolvers<string>();
    const revision = "2026-01-01T00:00:00.002Z";
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (
          input: Parameters<typeof globalThis.fetch>[0],
          init?: Parameters<typeof globalThis.fetch>[1],
        ) => {
          const request = new Request(input, init);
          if (request.method !== "PATCH") {
            return Response.json(
              skillDetail({ content: "Submitted", updatedAt: revision }),
            );
          }
          sent.resolve(request.method);
          return await gate.promise;
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("saved");
    try {
      const view = mount();
      const other = renderHook(() =>
        useSkillWrites(tab.skillId, tab.updatedAt),
      );
      fireEvent.click(view.getByRole("button", { name: messages.common.edit }));
      fireEvent.change(
        view.getByRole("textbox", { name: messages.common.edit }),
        { target: { value: "Submitted" } },
      );
      fireEvent.click(view.getByRole("button", { name: messages.common.save }));
      expect(await sent.promise).toBe("PATCH");
      const current = {
        ...tab,
        content: "Refreshed",
        updatedAt:
          scenario === "newer"
            ? "2026-01-01T00:00:00.003Z"
            : "2026-01-01T00:00:00.001Z",
        editorGeneration: scenario === "replacement" ? 1 : undefined,
      };
      act(() => {
        useInspectorTabsStore.setState({ tabs: [current] });
      });
      const response = Response.json({ updatedAt: revision });
      await act(async () => {
        gate.resolve(response);
        await gate.promise;
      });
      if (scenario === "refresh") {
        await waitFor(() =>
          expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
            content: "Submitted",
            updatedAt: revision,
          }),
        );
      } else {
        expect(useInspectorTabsStore.getState().tabs.at(0)).toEqual(current);
      }
      await other.result.current(async (base) => {
        expect(base).toBe(scenario === "refresh" ? revision : tab.updatedAt);
        return null;
      });
    } finally {
      toast.mockRestore();
      fetch.mockRestore();
    }
  },
);
