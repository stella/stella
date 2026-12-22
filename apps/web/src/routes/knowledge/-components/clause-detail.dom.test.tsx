import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge/clauses" });
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider, useQuery, useInfiniteQuery } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { clauseCategoriesOptions, clauseListOptions, templateClausesOptions } =
  await import("@/lib/knowledge/queries");
const { ClauseDetailView } = await import("./clause-detail");

const ORG = MEMBER_SESSION.session.activeOrganizationId;
const CLAUSE = "11111111-1111-4111-8111-111111111111";
const FIRST = "22222222-2222-4222-8222-222222222222";
const SECOND = "33333333-3333-4333-8333-333333333333";
const TEMPLATE = "44444444-4444-4444-8444-444444444444";
const STAMP = "2026-01-01T00:00:00.000Z";

afterEach(() => {
  cleanup();
  mock.restore();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

type Refusal = (method: string, path: string) => boolean;

/** The clause API over one stored clause, with every read and write logged. */
const mountClause = async () => {
  let refuses: Refusal = () => false;
  const stored = {
    title: "Term",
    description: "Initial",
    variants: [
      { id: FIRST, label: "Short", sortOrder: 0 },
      { id: SECOND, label: "Long", sortOrder: 1 },
    ],
  };
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      requests.push(`${request.method} ${path}`);
      if (refuses(request.method, path)) {
        return Response.json(
          { code: "conflict", message: "Refused by the server" },
          { status: 409 },
        );
      }
      if (path === "/v1/clauses") {
        return Response.json({
          items: [{ id: CLAUSE, title: stored.title }],
          nextCursor: null,
        });
      }
      if (path === "/v1/clause-categories") {
        return Response.json({ categories: [] });
      }
      if (path === `/v1/templates/${TEMPLATE}/clauses`) {
        return Response.json({ links: [] });
      }
      const variant = stored.variants.find(({ id }) => path.endsWith(id));
      if (request.method === "POST") {
        Object.assign(variant ?? stored, await request.json());
      }
      if (request.method === "DELETE" && variant) {
        stored.variants = stored.variants.filter(({ id }) => id !== variant.id);
      }
      return Response.json({
        id: CLAUSE,
        title: stored.title,
        categoryId: null,
        description: stored.description,
        usageNotes: null,
        language: null,
        body: [{ text: "One year." }],
        currentVersion: 1,
        createdAt: STAMP,
        updatedAt: STAMP,
        variants: stored.variants
          .toSorted((a, b) => a.sortOrder - b.sortOrder)
          .map((entry) => ({
            ...entry,
            body: [{ text: entry.label }],
            createdAt: STAMP,
          })),
        versions: [],
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(roleOptions.queryKey, "owner");
  const toast = spyOn(stellaToast, "add").mockReturnValue("clause-toast");
  const onDeleted = mock(() => undefined);
  const Neighbours = () => {
    useInfiniteQuery(clauseListOptions(ORG, { categoryId: null, search: "" }));
    useQuery(clauseCategoriesOptions(ORG));
    useQuery(templateClausesOptions(ORG, TEMPLATE));
    return null;
  };
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <Neighbours />
            <ClauseDetailView
              categories={[]}
              clauseId={CLAUSE}
              onBack={() => undefined}
              onDeleted={onDeleted}
              organizationId={ORG}
            />
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: "Term" });
  await waitFor(() => expect(client.isFetching()).toBe(0));
  requests.length = 0;
  return {
    client,
    requests,
    stored,
    toast,
    onDeleted,
    refuse: (next: Refusal) => {
      refuses = next;
    },
    settled: async () =>
      await waitFor(() => {
        expect(client.isMutating()).toBe(0);
        expect(client.isFetching()).toBe(0);
      }),
  };
};

const rename = (title: string) => {
  fireEvent.click(screen.getByRole("button", { name: "Term" }));
  const input = screen.getByDisplayValue("Term");
  fireEvent.change(input, { target: { value: title } });
  fireEvent.keyDown(input, { key: "Enter" });
};

const variantLabels = () =>
  screen
    .getAllByRole("listitem")
    .map((row) => (row.textContent.startsWith("Short") ? "Short" : "Long"));

test("a renamed clause is read again wherever its title shows", async () => {
  const clause = await mountClause();
  rename("Duration");
  await screen.findByRole("button", { name: "Duration" });
  await clause.settled();
  expect(clause.requests.toSorted()).toEqual([
    "GET /v1/clauses",
    `GET /v1/clauses/${CLAUSE}`,
    `GET /v1/templates/${TEMPLATE}/clauses`,
    `POST /v1/clauses/${CLAUSE}`,
  ]);
});

test("a refused rename keeps the stored title and says why", async () => {
  const clause = await mountClause();
  clause.refuse((method) => method === "POST");
  rename("Duration");
  await waitFor(() => expect(clause.toast).toHaveBeenCalledTimes(1));
  expect(clause.toast).toHaveBeenCalledWith(
    expect.objectContaining({ description: "Refused by the server" }),
  );
  screen.getByRole("button", { name: "Term" });
  expect(clause.requests).toEqual([`POST /v1/clauses/${CLAUSE}`]);
});

test("a half-stored reorder shows the stored order and reports the refusal", async () => {
  const clause = await mountClause();
  fireEvent.click(screen.getByRole("tab", { name: messages.clauses.variants }));
  await waitFor(() => expect(variantLabels()).toEqual(["Short", "Long"]));
  // The first variant moves behind the second; the second one's move is refused.
  clause.stored.variants = clause.stored.variants.map((variant) =>
    variant.id === SECOND ? { ...variant, sortOrder: 0.5 } : variant,
  );
  clause.refuse(
    (method, path) => method === "POST" && path.endsWith(`/${SECOND}`),
  );
  const [first] = screen.getAllByRole("listitem");
  if (!first) {
    throw new Error("expected the first variant");
  }
  fireEvent.click(
    within(first).getByRole("button", { name: messages.common.moveDown }),
  );
  await waitFor(() => expect(variantLabels()).toEqual(["Long", "Short"]));
  expect(clause.toast).toHaveBeenCalledWith(
    expect.objectContaining({ description: "Refused by the server" }),
  );
});

test("a deleted clause leaves its lists refreshed and never reads itself again", async () => {
  const clause = await mountClause();
  fireEvent.click(
    screen.getByRole("button", { name: messages.clauses.deleteClause }),
  );
  const dialog = within(await screen.findByRole("alertdialog"));
  fireEvent.click(dialog.getByRole("button", { name: messages.common.delete }));
  await waitFor(() => expect(clause.onDeleted).toHaveBeenCalledTimes(1));
  await clause.settled();
  expect(clause.requests.toSorted()).toEqual([
    `DELETE /v1/clauses/${CLAUSE}`,
    "GET /v1/clauses",
    `GET /v1/templates/${TEMPLATE}/clauses`,
  ]);
});

test("a description saved on blur shows a colleague's later change", async () => {
  const clause = await mountClause();
  const field = screen.getByLabelText(messages.common.description);
  fireEvent.change(field, { target: { value: "Edited here" } });
  fireEvent.blur(field);
  await clause.settled();
  expect(clause.stored.description).toBe("Edited here");
  clause.stored.description = "Edited elsewhere";
  await clause.client.invalidateQueries();
  await screen.findByDisplayValue("Edited elsewhere");
  fireEvent.blur(field);
  await clause.settled();
  expect(clause.stored.description).toBe("Edited elsewhere");
});
