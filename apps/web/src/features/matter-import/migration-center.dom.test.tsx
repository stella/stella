import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { JobSummary } from "./worker-contract";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const previousFetch = globalThis.fetch;
const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const {
  default: { center },
} = await import("./i18n/langs/en.json");
const { matterImportCatalog } = await import("./matter-import-catalog");
const { MigrationCenter } = await import("./migration-center");
const { MIGRATION_PATH } = await import("./worker-contract");

const organizationId = "00000000-0000-7000-8000-00000000ffff";
const code = Bun.randomUUIDv7();
const job: JobSummary = {
  id: "a1b2c3d4e5f60718",
  state: "review",
  completed: 1234,
  total: 5000,
  pending: null,
  submitted: null,
  created: 0,
  archived: 0,
  rollback: null,
};

beforeAll(async () => {
  // Start the lazy strings and wait for the same module, so a render only has
  // to settle the resolved catalog.
  matterImportCatalog.preload("en");
  await import("./i18n/langs/en.json");
});

afterEach(() => {
  testing.cleanup();
  globalThis.fetch = previousFetch;
});
afterAll(unregisterDomEnvironment);

/** The dialog against a worker that answers each POST as told. */
const openCenter = async (answer: (request: Request) => Response) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== MIGRATION_PATH) {
        return panic(`Unexpected request: ${request.url}`);
      }
      return request.method === "HEAD"
        ? new Response(null, {
            status: 204,
            headers: { "X-Stella-Migrations": "1" },
          })
        : answer(request);
    },
    { preconnect: previousFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = testing.within(document.body);
  // React retries the suspended tree inside act once the catalog settles.
  await testing.act(async () => {
    testing.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <QueryClientProvider client={client}>
            <matterImportCatalog.Provider fallback={null}>
              <MigrationCenter organizationId={organizationId} />
            </matterImportCatalog.Provider>
          </QueryClientProvider>
        </FormattingProvider>
      </IntlProvider>,
    );
    await Promise.resolve();
  });
  testing.fireEvent.click(
    await ui.findByRole("button", { name: center.title }),
  );
  testing.fireEvent.change(await ui.findByLabelText(center.access), {
    target: { value: code },
  });
  testing.fireEvent.click(ui.getByRole("button", { name: center.connect }));
  return ui;
};

test("a refused access code keeps the sign-in step and says what to check", async () => {
  const ui = await openCenter(() => new Response(null, { status: 403 }));

  expect((await ui.findByRole("alert")).textContent).toBe(center.failure);
  expect(ui.queryByLabelText(center.access) === null).toBe(false);
});

test("a failed refresh keeps the jobs already shown", async () => {
  let available = true;
  const seen: (string | null)[] = [];
  const ui = await openCenter((request) => {
    seen.push(
      request.headers.get("authorization"),
      request.headers.get("X-Stella-Organization"),
    );
    return available
      ? Response.json([job])
      : new Response(null, { status: 503 });
  });
  const progress = `${center.review} · 1,234 / 5,000`;
  await ui.findByText(progress);
  expect(new Set(seen)).toEqual(new Set([`Bearer ${code}`, organizationId]));

  available = false;
  testing.fireEvent.click(ui.getByRole("button", { name: center.refresh }));

  expect((await ui.findByRole("alert")).textContent).toBe(center.failure);
  expect(ui.queryByText(progress) === null).toBe(false);
});
