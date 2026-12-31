import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";
import type { InstalledSkillResourceTab } from "@/components/inspector/inspector-store-types";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: originalFetch.preconnect,
});
const { stellaToast } = await import("@stll/ui/toast");
const { cleanup, render, fireEvent, waitFor, act } =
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
const { useSkillText } = await import("./skill-history/use-skill-text");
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
  copyVersion: "copy-1",
} as const satisfies InstalledSkillResourceTab;

const skillDetail = ({
  content,
  copyVersion,
}: {
  content: string;
  copyVersion: string;
}) => ({
  id: toSafeId<"agentSkill">("skill"),
  scope: "team" as const,
  origin: "authored" as const,
  userId: "user",
  citesLaw: false,
  lawSuggestionWaitsUntil: null,
  editAccess: "content" as const,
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
  icon: "cap" as const,
  invocation: "auto" as const,
  boundClientId: null,
  boundWorkspaceId: null,
  body: "Instructions",
  command: null,
  copyVersion,
  updatedAt: "2026-01-01T00:00:00.000Z",
  updatedBy: null,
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

/** What the rest of the app knows about the skill's unsaved text. */
const UnsavedFiles = () => {
  const { unsaved } = useSkillText(tab.skillId);
  return <output>{[...unsaved.keys()].join(",")}</output>;
};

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
            <UnsavedFiles />
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { ...view, client };
};

const WAIT = { timeout: 5000 };
const NOT_SAVED = messages.knowledge.agentSkills.fileSwitcher.notSaved.replace(
  "{name}",
  () => tab.resourcePath,
);

type SentRequest = { body: unknown; method: string; path: string };

/** Answers every save with `onSave`, and every read of the skill with
 *  `stored`. */
const serve = (options: {
  onSave: (count: number) => Promise<Response> | Response;
  stored?: () => { content: string; copyVersion: string };
}) => {
  const saves: SentRequest[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/organization-settings/ai-availability")) {
          return Response.json(aiAvailableResponse());
        }
        if (request.method !== "PATCH") {
          return Response.json(skillDetail(options.stored?.() ?? tab));
        }
        saves.push({
          body: await request.json(),
          method: request.method,
          path: pathname,
        });
        return await options.onSave(saves.length);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  return { restore: () => fetch.mockRestore(), saves };
};

const editorOf = (view: ReturnType<typeof mount>) =>
  view.getByRole("textbox", { name: tab.resourcePath });

const unsavedIn = ({ container }: ReturnType<typeof mount>) =>
  container.querySelector("output")?.textContent;

const type = async (view: ReturnType<typeof mount>, value: string) =>
  await act(async () =>
    fireEvent.change(editorOf(view), { target: { value } }),
  );

test.each([403, 404, 409, 500])(
  "a save refused with %i says so in the reader's words and keeps the text",
  async (status) => {
    const privateMessage = "Private resource storage details";
    const { restore, saves } = serve({
      onSave: () => Response.json({ message: privateMessage }, { status }),
    });
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    try {
      const view = mount();
      await type(view, "Updated notes");
      expect((await view.findByRole("alert", {}, WAIT)).textContent).toContain(
        NOT_SAVED,
      );
      expect(toast).not.toHaveBeenCalled();
      expect(saves).toEqual([
        {
          path: "/v1/skills/skill/resources",
          method: "PATCH",
          body: {
            expectedCopyVersion: tab.copyVersion,
            path: tab.resourcePath,
            content: "Updated notes",
          },
        },
      ]);
      expect(view.container.textContent).not.toContain(privateMessage);
      expect(editorOf(view)).toHaveProperty("value", "Updated notes");
      expect(unsavedIn(view)).toBe(tab.resourcePath);
    } finally {
      toast.mockRestore();
      restore();
    }
  },
);

test("a save that fails without a connection says why and can be tried again", async () => {
  let isOnline = false;
  const { restore } = serve({
    onSave: async () =>
      isOnline
        ? Response.json({ copyVersion: "copy-2" })
        : await Promise.reject(new TypeError("Failed to fetch")),
    stored: () => ({ content: "Updated notes", copyVersion: "copy-2" }),
  });
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  try {
    const view = mount();
    await type(view, "Updated notes");
    const notice = await view.findByRole("alert", {}, WAIT);
    expect(notice.textContent).toContain(NOT_SAVED);
    expect(notice.textContent).toContain(messages.common.networkError);
    expect(toast).not.toHaveBeenCalled();
    isOnline = true;
    fireEvent.click(
      view.getByRole("button", { name: messages.common.tryAgain }),
    );
    await waitFor(
      () => expect(Boolean(view.queryByRole("alert"))).toBe(false),
      WAIT,
    );
    expect(unsavedIn(view)).toBe("");
  } finally {
    toast.mockRestore();
    restore();
  }
});

test("a save that fails after the file was closed is told in a toast", async () => {
  const answer = Promise.withResolvers<Response>();
  const { restore, saves } = serve({
    onSave: async () => await answer.promise,
  });
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  try {
    const view = mount();
    await type(view, "Updated notes");
    await waitFor(() => expect(saves).toHaveLength(1), WAIT);
    view.unmount();
    answer.resolve(Response.json({ message: "Failed" }, { status: 500 }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1), WAIT);
    expect(toast.mock.calls.at(0)?.at(0)).toMatchObject({
      type: "error",
      title: NOT_SAVED,
    });
  } finally {
    toast.mockRestore();
    restore();
  }
});

test("text typed beside the page is unsaved from the first keystroke", async () => {
  const { restore, saves } = serve({
    onSave: () => Response.json({ copyVersion: "copy-2" }),
    stored: () => ({ content: "Typed", copyVersion: "copy-2" }),
  });
  try {
    const view = mount();
    expect(unsavedIn(view)).toBe("");
    await type(view, "Typed");
    expect(saves).toEqual([]);
    expect(unsavedIn(view)).toBe(tab.resourcePath);
    await waitFor(() => expect(unsavedIn(view)).toBe(""), WAIT);
    expect(saves).toHaveLength(1);
    expect(editorOf(view)).toHaveProperty("value", "Typed");
    expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
      content: "Typed",
      copyVersion: "copy-2",
    });
  } finally {
    restore();
  }
});

test.each([
  { read: tab.content, typedBefore: false, base: "copy-2" },
  { read: "Concurrent notes", typedBefore: false, base: tab.copyVersion },
  { read: tab.content, typedBefore: true, base: tab.copyVersion },
])(
  "a save names the copy whose text was on screen when typing began (%o)",
  async ({ base, read, typedBefore }) => {
    const { restore, saves } = serve({
      onSave: () => Response.json({ message: "Conflict" }, { status: 409 }),
    });
    try {
      const view = mount();
      if (typedBefore) {
        await type(view, "In progress");
      }
      await act(async () => {
        view.client.setQueryData(
          skillDetailOptions("organization", "user", "skill").queryKey,
          skillDetail({ content: read, copyVersion: "copy-2" }),
        );
      });
      await type(view, "Local notes");
      await view.findByRole("alert", {}, WAIT);
      expect(saves.at(-1)?.body).toEqual({
        path: tab.resourcePath,
        content: "Local notes",
        expectedCopyVersion: base,
      });
      expect(editorOf(view)).toHaveProperty("value", "Local notes");
    } finally {
      restore();
    }
  },
);

test.each(["Later text", "Original notes", "Submitted"])(
  "text typed while an older one is saved is saved after it: %s",
  async (latest) => {
    const first = Promise.withResolvers<Response>();
    let stored = { content: "Submitted", copyVersion: "copy-2" };
    const { restore, saves } = serve({
      onSave: async (count) => {
        if (count === 1) {
          return await first.promise;
        }
        stored = { content: latest, copyVersion: "copy-3" };
        return Response.json({ copyVersion: "copy-3" });
      },
      stored: () => stored,
    });
    try {
      const view = mount();
      await type(view, "Submitted");
      await waitFor(() => expect(saves).toHaveLength(1), WAIT);
      await type(view, "Intermediate");
      await type(view, latest);
      await act(async () => {
        first.resolve(Response.json({ copyVersion: "copy-2" }));
        await first.promise;
      });
      expect(editorOf(view)).toHaveProperty("value", latest);
      expect(unsavedIn(view)).toBe(tab.resourcePath);
      await waitFor(() => expect(unsavedIn(view)).toBe(""), WAIT);
      expect(saves.at(-1)?.body).toEqual({
        path: tab.resourcePath,
        content: latest,
        expectedCopyVersion: "copy-2",
      });
      expect(editorOf(view)).toHaveProperty("value", latest);
    } finally {
      restore();
    }
  },
);

test("a late answer leaves a tab that was given newer text alone", async () => {
  const reply = Promise.withResolvers<Response>();
  const { restore, saves } = serve({
    onSave: async () => await reply.promise,
    stored: () => ({ content: "Newer", copyVersion: "copy-9" }),
  });
  try {
    const view = mount();
    await type(view, "Submitted");
    await waitFor(() => expect(saves).toHaveLength(1), WAIT);
    const newer = { ...tab, content: "Newer", copyVersion: "copy-9" };
    act(() => useInspectorTabsStore.setState({ tabs: [newer] }));
    await act(async () => {
      reply.resolve(Response.json({ copyVersion: "copy-2" }));
      await reply.promise;
    });
    await waitFor(() => expect(unsavedIn(view)).toBe(""), WAIT);
    expect(useInspectorTabsStore.getState().tabs.at(0)).toEqual(newer);
  } finally {
    restore();
  }
});
