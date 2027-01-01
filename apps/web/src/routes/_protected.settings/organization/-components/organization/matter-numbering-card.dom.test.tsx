import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

GlobalRegistrator.register({ url: "http://localhost:3000/settings" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const USER = {
  activeOrganizationId: "org-1",
  email: "member@example.test",
  id: "user-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const STORED = {
  matterNumberPattern: "A/{SEQ}",
  matterNumberPadding: 3,
  matterNumberingEnabled: true,
  documentNamePattern: null,
};
type Reply = "confirmed" | "lost after applying" | "lost before applying";
const server: {
  settings: typeof STORED;
  writes: number;
  sent: unknown[];
  reply: Reply;
} = {
  settings: STORED,
  writes: 0,
  sent: [],
  reply: "confirmed",
};
let readback = Promise.withResolvers<null>();

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/get-session")) {
      return Response.json({
        session: {
          userId: USER.id,
          activeOrganizationId: USER.activeOrganizationId,
        },
        user: USER,
      });
    }
    if (path === "/v1/organization-settings/preview") {
      return Response.json({ preview: "A/001" });
    }
    if (path === "/v1/organization-settings" && request.method === "POST") {
      server.writes += 1;
      const update = await request.json();
      server.sent.push(update);
      if ("matterNumberPattern" in update !== "matterNumberPadding" in update) {
        return Response.json(
          { message: "Pattern and padding go together" },
          { status: 400 },
        );
      }
      if (server.reply !== "lost before applying") {
        server.settings = { ...server.settings, ...update };
      }
      if (server.reply !== "confirmed") {
        throw new TypeError("Settings response lost");
      }
      return Response.json(server.settings);
    }
    if (path === "/v1/organization-settings") {
      if (server.writes > 0) {
        await readback.promise;
      }
      return Response.json(server.settings);
    }
    return Response.json(null);
  },
  { preconnect: () => undefined },
);

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { MatterNumberingCard } = await import("./matter-numbering-card");

afterEach(() => {
  readback.resolve(null);
  cleanup();
  readback = Promise.withResolvers<null>();
  Object.assign(server, {
    settings: STORED,
    writes: 0,
    sent: [],
    reply: "confirmed",
  });
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mountAndSave = async (reply: Reply) => {
  server.reply = reply;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await client.query(sessionOptions);
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={USER}>
            <MatterNumberingCard />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await view.findByPlaceholderText("{YYYY}/{SEQ}");
  const pattern = () => {
    const input = view.getByPlaceholderText("{YYYY}/{SEQ}");
    return input instanceof HTMLInputElement
      ? { value: input.value, disabled: input.disabled }
      : panic("Expected the pattern input");
  };
  const edit = (value: string) =>
    fireEvent.change(view.getByPlaceholderText("{YYYY}/{SEQ}"), {
      target: { value },
    });
  const readBack = async () => {
    await act(async () => {
      readback.resolve(null);
      await readback.promise;
    });
    await waitFor(() => {
      expect(client.isFetching()).toBe(0);
      expect(client.isMutating()).toBe(0);
    });
  };
  edit("B/{SEQ}");
  fireEvent.click(
    view.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(server.writes).toBe(1));
  return { client, pattern, edit, readBack };
};

test.each(["C/{SEQ}", STORED.matterNumberPattern])(
  "editing to %s while a save is read back is kept",
  async (next) => {
    const form = await mountAndSave("confirmed");
    await waitFor(() =>
      expect(form.pattern()).toEqual({ value: "B/{SEQ}", disabled: false }),
    );
    form.edit(next);
    await form.readBack();
    expect(form.pattern()).toEqual({ value: next, disabled: false });
    expect(server.writes).toBe(1);
  },
);

test("a saved field follows a later remote change", async () => {
  const form = await mountAndSave("confirmed");
  await waitFor(() =>
    expect(form.pattern()).toEqual({ value: "B/{SEQ}", disabled: false }),
  );
  server.settings = { ...server.settings, matterNumberPattern: "D/{SEQ}" };
  await form.readBack();
  expect(form.pattern()).toEqual({ value: "D/{SEQ}", disabled: false });
});

test.each([
  { reply: "lost after applying", stored: "B/{SEQ}" },
  { reply: "lost before applying", stored: STORED.matterNumberPattern },
] as const)(
  "a reply $reply unlocks the fields and keeps a later edit",
  async ({ reply, stored }) => {
    const form = await mountAndSave(reply);
    await waitFor(() =>
      expect(form.pattern()).toEqual({ value: "B/{SEQ}", disabled: false }),
    );
    form.edit("C/{SEQ}");
    await form.readBack();
    expect(server.settings.matterNumberPattern).toBe(stored);
    expect(form.pattern()).toEqual({ value: "C/{SEQ}", disabled: false });
  },
);

test("a save sends the whole number format and no unedited name", async () => {
  await mountAndSave("confirmed");
  expect(server.sent).toEqual([
    {
      matterNumberPattern: "B/{SEQ}",
      matterNumberPadding: STORED.matterNumberPadding,
    },
  ]);
});
