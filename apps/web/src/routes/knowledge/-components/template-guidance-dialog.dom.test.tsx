import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/templates",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { TemplateGuidanceDialog } = await import("./template-guidance-dialog");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const TEMPLATE = {
  updatedAt: "2026-12-01T09:00:00.000Z",
  id: "44444444-4444-4444-8444-444444444444",
  whenToUse: "Leases",
  whenNotToUse: "Consumer contracts",
  languages: ["de"],
};

const mountDialog = () => {
  const patches: unknown[] = [];
  const opens: boolean[] = [];
  let answer = async () =>
    await Promise.resolve(
      Response.json({ id: TEMPLATE.id, updatedAt: "2026-12-02T09:00:00.000Z" }),
    );
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      patches.push(await request.json());
      return await answer();
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient();
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const view = (template: typeof TEMPLATE) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <TooltipProvider>
          <TemplateGuidanceDialog
            onOpenChange={(open) => {
              opens.push(open);
            }}
            open
            template={template}
          />
        </TooltipProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(view(TEMPLATE));
  return {
    patches,
    opens,
    answerWith: (next: typeof answer) => {
      answer = next;
    },
    /** Another member's change arrives while the dialog is open. */
    refresh: (change: Partial<typeof TEMPLATE>) =>
      rerender(view({ ...TEMPLATE, ...change })),
    save: async () => {
      fireEvent.click(
        screen.getByRole("button", { name: messages.common.save }),
      );
      await waitFor(() => expect(opens).toEqual([false]));
    },
  };
};

test("a language edit leaves guidance another member saved meanwhile alone", async () => {
  const dialog = mountDialog();
  dialog.refresh({
    updatedAt: "2026-12-01T10:00:00.000Z",
    whenToUse: "Office leases",
  });
  fireEvent.click(screen.getByRole("button", { name: messages.common.remove }));
  await dialog.save();
  expect(dialog.patches).toEqual([
    { expectedUpdatedAt: TEMPLATE.updatedAt, languages: [] },
  ]);
});

test("one edited note is the only field sent", async () => {
  const dialog = mountDialog();
  fireEvent.change(screen.getByLabelText(messages.templates.whenNotToUse), {
    target: { value: " " },
  });
  await dialog.save();
  expect(dialog.patches).toEqual([
    { expectedUpdatedAt: TEMPLATE.updatedAt, whenNotToUse: null },
  ]);
});

test("saving an unchanged dialog sends nothing", async () => {
  const dialog = mountDialog();
  await dialog.save();
  expect(dialog.patches).toEqual([]);
});

test("the fields cannot be edited while they are being saved", async () => {
  const dialog = mountDialog();
  const held = deferred<undefined>();
  dialog.answerWith(async () => {
    await held.promise;
    return Response.json(
      { code: "conflict", message: "Refused" },
      { status: 409 },
    );
  });
  const field = screen.getByLabelText(messages.common.whenToUse);
  fireEvent.change(field, { target: { value: "Office leases" } });
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  await waitFor(() => expect(dialog.patches).toHaveLength(1));
  expect(field.closest("fieldset")?.disabled).toBe(true);
  held.resolve(undefined);
  await waitFor(() => expect(field.closest("fieldset")?.disabled).toBe(false));
  expect(field).toHaveProperty("value", "Office leases");
  expect(dialog.opens).toEqual([]);
});
