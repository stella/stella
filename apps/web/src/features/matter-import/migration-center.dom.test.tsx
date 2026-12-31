import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { JobSummary } from "./worker-contract";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const previousFetch = globalThis.fetch;
const testing = await import("@testing-library/react");
const { onlineManager, QueryClient, QueryClientProvider } =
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
  reason: "service",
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
  onlineManager.setOnline(true);
});
afterAll(unregisterDomEnvironment);

/** The dialog against a worker that answers each POST as told. */
const openCenter = async (
  answer: (request: Request) => Response | Promise<Response>,
) => {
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

  expect((await ui.findByRole("alert")).textContent).toBe(center.accessRefused);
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

  expect((await ui.findByRole("alert")).textContent).toBe(
    center.workerUnavailable,
  );
  expect(ui.queryByText(progress) === null).toBe(false);
});

test("a refresh without a connection asks the worker and says that it did not answer", async () => {
  let reachable = true;
  const ui = await openCenter(() => {
    if (!reachable) {
      throw new TypeError("Failed to fetch");
    }
    return Response.json([job]);
  });
  await ui.findByText(`${center.review} · 1,234 / 5,000`);

  reachable = false;
  onlineManager.setOnline(false);
  testing.fireEvent.click(ui.getByRole("button", { name: center.refresh }));

  expect((await ui.findByRole("alert")).textContent).toBe(
    center.workerUnavailable,
  );
});

/** The worker's jobs after each command; a command answers with the next set. */
const openJobs = async (...answers: JobSummary[][]) => {
  const commands: unknown[] = [];
  let shown = 0;
  let gate: Promise<unknown> = Promise.resolve();
  const ui = await openCenter(async (request) => {
    const command: unknown = await request.json();
    if (JSON.stringify(command) !== '{"action":"history"}') {
      commands.push(command);
      await gate;
      shown = Math.min(shown + 1, answers.length - 1);
    }
    return Response.json(answers[shown]);
  });
  return {
    ui,
    commands,
    /** The job moves on without a command from this dialog. */
    moveOn: () => {
      shown = Math.min(shown + 1, answers.length - 1);
      testing.fireEvent.click(ui.getByRole("button", { name: center.refresh }));
    },
    holdCommands: () => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      gate = promise;
      return () => resolve(undefined);
    },
  };
};
const focused = () => document.activeElement?.textContent;
const pending: JobSummary = {
  ...job,
  completed: 2,
  total: 5,
  pending: 2,
  reason: "uncertain",
};
const retryName = "Retry step 3";

test("a job in review says why, and an expired step offers no retry", async () => {
  const { ui } = await openJobs([
    { ...pending, id: "uncertain-job" },
    { ...pending, id: "expired-job", reason: "expired" },
    { ...job, id: "client-job", reason: "client" },
  ]);

  await ui.findByText(center.uncertain);
  expect(ui.queryAllByText(center.reviewExpired).length).toBe(1);
  expect(ui.queryAllByText(center.reviewClient).length).toBe(1);
  expect(ui.getAllByRole("button", { name: retryName }).length).toBe(1);
});

test("opening a confirmation focuses Cancel, and cancelling returns to the step", async () => {
  const { ui, commands } = await openJobs([pending]);
  const retry = await ui.findByRole("button", { name: retryName });

  testing.fireEvent.click(retry);
  await testing.waitFor(() => expect(focused()).toBe(messages.common.cancel));
  testing.fireEvent.click(
    ui.getByRole("button", { name: messages.common.cancel }),
  );

  expect(document.activeElement === retry).toBe(true);
  expect(ui.queryByRole("button", { name: center.confirm }) === null).toBe(
    true,
  );
  expect(commands).toEqual([]);
});

test("a confirmed step keeps its button, disabled with a reason, while it runs", async () => {
  const { ui, commands, holdCommands } = await openJobs(
    [pending],
    [{ ...pending, state: "queued", reason: null }],
  );
  const retry = await ui.findByRole("button", { name: retryName });
  const release = holdCommands();
  testing.fireEvent.click(retry);
  testing.fireEvent.click(ui.getByRole("button", { name: center.confirm }));

  await testing.waitFor(() =>
    expect(retry.getAttribute("aria-disabled")).toBe("true"),
  );
  expect(retry.isConnected).toBe(true);
  expect(document.activeElement === retry).toBe(true);
  release();

  await testing.waitFor(() => expect(retry.textContent).toBe(center.pause));
  expect(document.activeElement === retry).toBe(true);
  expect(commands).toEqual([{ action: "retry", id: job.id, position: 2 }]);
});

test("focus stays with the job when no step is left", async () => {
  const { ui } = await openJobs([pending], [{ ...pending, reason: "expired" }]);
  testing.fireEvent.click(await ui.findByRole("button", { name: retryName }));
  testing.fireEvent.click(ui.getByRole("button", { name: center.confirm }));

  await ui.findByText(center.reviewExpired);
  expect(document.activeElement?.tagName).toBe("SECTION");
});

const imported: JobSummary = {
  ...job,
  state: "complete",
  completed: 3,
  total: 3,
  created: 2,
  reason: null,
};

test.each([
  {
    change: "the retry window passes",
    from: pending,
    to: { ...pending, reason: "expired" } satisfies JobSummary,
    opens: retryName,
    leaves: messages.common.cancel,
  },
  {
    change: "someone else starts the archive",
    from: imported,
    to: { ...imported, rollback: "running" } satisfies JobSummary,
    opens: center.archive,
    leaves: center.confirm,
  },
])(
  "focus moves from an open confirmation to the job when $change",
  async ({ from, to, opens, leaves }) => {
    const { ui, commands, moveOn } = await openJobs([from], [to]);
    testing.fireEvent.click(await ui.findByRole("button", { name: opens }));
    ui.getByRole("button", { name: leaves }).focus();
    expect(focused()).toBe(leaves);

    moveOn();

    await testing.waitFor(() =>
      expect(ui.queryByRole("button", { name: center.confirm }) === null).toBe(
        true,
      ),
    );
    expect(document.activeElement?.tagName).toBe("SECTION");
    expect(commands).toEqual([]);
  },
);
