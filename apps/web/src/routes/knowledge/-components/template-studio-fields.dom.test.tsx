import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { ok } from "node:assert/strict";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/templates",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { templateRecipesOptions } = await import("@/lib/knowledge/queries");
const { FieldFace } = await import("./template-studio-fields");
const { createTemplateStudio, defaultStudioField, TemplateStudioContext } =
  await import("./template-studio-store");

const templateId = "template-fixture";
const organizationId = MEMBER_SESSION.session.activeOrganizationId;

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("recipe creation locks the name across competing submits and retries a refused intent once", async () => {
  const held = deferred<undefined>();
  const saves: { key: string | null; body: unknown }[] = [];
  const recipes: unknown[] = [];
  let accept = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/template-recipes")) {
        if (request.method === "GET") {
          return Response.json({ recipes });
        }
        if (request.method === "PUT") {
          const body = v.parse(
            v.record(v.string(), v.unknown()),
            await request.json(),
          );
          saves.push({ key: request.headers.get("Idempotency-Key"), body });
          if (!accept) {
            await held.promise;
            return Response.json({ message: "Refused" }, { status: 422 });
          }
          const recipe = {
            ...body,
            id: "019a0000-0000-7000-8000-000000000003",
            description: null,
            createdAt: "2026-03-16T08:30:00Z",
          };
          recipes.push(recipe);
          return Response.json(recipe);
        }
      }
      return Response.json(
        { message: `Unexpected request: ${request.method} ${pathname}` },
        { status: 500 },
      );
    },
  );
  const field = {
    ...defaultStudioField("party"),
    label: "Party",
    required: true,
  };
  const studio = createTemplateStudio({
    updatedAt: "2026-03-16T00:00:00.000Z",
    templateId,
    fields: [field],
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const options = templateRecipesOptions(organizationId);
  const toast = spyOn(stellaToast, "add");
  try {
    expect((await client.query(options)).recipes).toEqual([]);
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <TooltipProvider>
              <AuthenticatedUserProvider
                user={{
                  activeOrganizationId: organizationId,
                  email: "lawyer@example.test",
                  id: "user",
                  image: null,
                  name: "Lawyer",
                  preferredName: null,
                  timezoneId: "Europe/Prague",
                  wordEditShortcut: null,
                }}
              >
                <TemplateStudioContext value={studio}>
                  <FieldFace field={field} onUpdate={() => undefined} />
                </TemplateStudioContext>
              </AuthenticatedUserProvider>
            </TooltipProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.templates.studio.saveAsRecipe,
      }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    const input = dialog.getByRole("textbox", { name: messages.common.name });
    const save = dialog.getByRole("button", { name: messages.common.save });
    const draft = "  Client name  ";
    fireEvent.change(input, { target: { value: draft } });
    act(() => {
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.click(save);
    });
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves.at(0)?.body).toMatchObject({
      name: "Client name",
      definition: {
        fields: [{ path: "party", label: "Party", required: true }],
      },
    });
    const fields = input.closest("fieldset");
    expect(fields?.matches(":disabled")).toBe(true);
    expect(fields?.hasAttribute("inert")).toBe(true);
    const form = input.closest("form");
    ok(form);
    fireEvent.submit(form);
    held.resolve(undefined);
    await waitFor(() => expect(fields?.matches(":disabled")).toBe(false));
    expect(input).toHaveProperty("value", draft);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error" }),
    );
    expect(saves).toHaveLength(1);
    expect(client.getQueryState(options.queryKey)?.isInvalidated).toBe(false);

    accept = true;
    act(() => {
      fireEvent.submit(form);
      fireEvent.click(save);
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog") === null).toBe(true),
    );
    expect(saves).toHaveLength(2);
    expect(saves.at(0)?.key).toBeTruthy();
    expect(saves.at(1)).toEqual(saves.at(0));
    expect(
      (await client.query(options)).recipes.map((recipe) => recipe.name),
    ).toEqual(["Client name"]);
  } finally {
    held.resolve(undefined);
    toast.mockRestore();
    client.clear();
  }
});
