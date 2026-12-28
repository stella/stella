import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract/error";
import type { TableChartResponse } from "@stll/api-contract/table-chart";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import arabic from "@/i18n/langs/ar.json";
import english from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.resolve(Response.json(null)),
  { preconnect: originalFetch.preconnect },
);
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { Streamdown } = await import("streamdown");
const { ChatTableChart } = await import("./chat-table-chart");
const { messageComponents } =
  await import("@/components/ai-elements/message-response-components");
const { getWorkspaceReconnectQueryActions } =
  await import("@/lib/workspace-realtime");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { toAPIError } = await import("@/lib/errors/api");
const { applyResourceQueryActions } =
  await import("@/testing/resource-query-actions.test-fixtures");

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const markdown =
  "| Month | Hours |\n| --- | --- |\n| **June** | 12 |\n| July | 8 |";
const ready = {
  status: "ready",
  plan: {
    kind: "bar",
    columns: [
      { index: 0, role: "label" },
      { index: 1, role: "y" },
    ],
    sort: "none",
    title: "Hours",
  },
  // Two of the plan's three steps ran on the member's computer.
  ranOn: {
    target: "mixed",
    places: [
      { target: "desktop", harness: "claude-code" },
      { target: "cloud" },
    ],
    calls: { desktop: 2, cloud: 1 },
  },
} satisfies TableChartResponse;

const mount = (
  requestPlan: () => Promise<TableChartResponse>,
  locale = "en",
  sourceMarkdown = markdown,
) => {
  const client = new QueryClient();
  // Built once, so a rerender keeps the same table instance and its state.
  const components: ComponentProps<typeof Streamdown>["components"] = {
    ...messageComponents,
    table: (props) => (
      <ChatTableChart
        {...props}
        cacheScope={["org-a", "user-a"]}
        threadId="00000000-0000-4000-8000-000000000001"
        requestPlan={requestPlan}
      />
    ),
  };
  const element = (source: string) => (
    <QueryClientProvider client={client}>
      <IntlProvider
        locale={locale}
        messages={locale.startsWith("ar") ? arabic : english}
        timeZone="UTC"
      >
        <FormattingProvider locale={locale} timeZone="UTC">
          <Streamdown mode="static" components={components}>
            {source}
          </Streamdown>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(element(sourceMarkdown));
  const update = (source: string) => view.rerender(element(source));
  return { ...view, client, update };
};

test("requests no decision until clicked, switches kind, returns to table and reuses the session decision", async () => {
  let calls = 0;
  const view = mount(async () => {
    calls += 1;
    return ready;
  });
  expect(view.getByRole("table")).toBeDefined();
  const toggle = view.getByRole("button", { name: "Show as chart" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  // The chart toggle lives in the table's one header strip, not above it.
  expect(toggle.closest('[data-slot="answer-table-header"]')).not.toBeNull();
  expect(
    view.container.querySelectorAll('[data-slot="answer-table-header"]'),
  ).toHaveLength(1);
  expect(calls).toBe(0);
  fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
  const image = await view.findByRole("img", { name: "Hours" });
  expect(image.getAttribute("aria-describedby")).toBeTruthy();
  expect(
    view.getByText(/Values shown: 2/u, { selector: "figcaption bdi" }),
  ).toBeDefined();
  expect(view.container.textContent).toContain("June: 12");
  // The chart says where its plan was decided.
  expect(
    view.getByText("Ran partly on your computer · Claude Code (2/3)"),
  ).toBeDefined();
  expect(view.queryByRole("table")).toBeNull();
  expect(
    view.container.querySelectorAll('[data-slot="chart-bar"]').length,
  ).toBe(2);
  fireEvent.click(view.getByRole("button", { name: "Line" }));
  expect(
    view.container.querySelectorAll('[data-slot="chart-line"]').length,
  ).toBe(1);
  // Another kind of the same plan keeps where it was decided.
  expect(
    view.getByText("Ran partly on your computer · Claude Code (2/3)"),
  ).toBeDefined();
  fireEvent.click(view.getByRole("button", { name: "Pie" }));
  expect(
    view.container.querySelectorAll('[data-slot="chart-slice"]').length,
  ).toBe(2);
  expect(view.queryByRole("button", { name: "Scatter" })).toBeNull();
  await act(async () => {
    await applyResourceQueryActions(
      view.client,
      getWorkspaceReconnectQueryActions({
        queryClient: view.client,
        workspaceId: "matter-a",
      }),
    );
  });
  fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
  expect(view.getByRole("table")).toBeDefined();
  fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
  await view.findByRole("img", { name: "Hours" });
  expect(calls).toBe(1);
});

test("a chart chosen for content that has since changed does not replace the new content's choice", async () => {
  const pending: ((response: TableChartResponse) => void)[] = [];
  const view = mount(
    async () =>
      await new Promise<TableChartResponse>((resolve) => {
        pending.push(resolve);
      }),
  );
  fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
  await waitFor(() => {
    expect(pending).toHaveLength(1);
  });
  // The table streams on while its first chart is being chosen.
  view.update(`${markdown}\n| August | 5 |`);
  fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
  await waitFor(() => {
    expect(pending).toHaveLength(2);
  });
  await act(async () => {
    pending[0]?.(ready);
    await Promise.resolve();
  });
  // The first answer belongs to the old content: the new one is still
  // being chosen.
  expect(view.getByRole("button", { name: "Choosing a chart…" })).toBeDefined();
  expect(view.queryByRole("img", { name: "Hours" })).toBeNull();
  await act(async () => {
    pending[1]?.(ready);
    await Promise.resolve();
  });
  const image = await view.findByRole("img", { name: "Hours" });
  expect(image).toBeDefined();
  expect(view.container.textContent).toContain("August: 5");
});

test("a table without a numeric column offers no chart", () => {
  let calls = 0;
  const view = mount(
    async () => {
      calls += 1;
      return ready;
    },
    "en",
    "| Situation | Outcome |\n| --- | --- |\n| Driving drunk | Termination |\n| Low level | Notice |",
  );
  expect(view.getByRole("table")).toBeDefined();
  expect(view.queryByRole("button", { name: "Show as chart" })).toBeNull();
  // The table keeps its header strip and its own actions.
  expect(
    view.container.querySelector('[data-slot="answer-table-header"]'),
  ).not.toBeNull();
  expect(view.getByRole("button", { name: "Copy table" })).toBeDefined();
  expect(calls).toBe(0);
});

test("an unavailable decision keeps the table and is reused for the session", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  try {
    let calls = 0;
    const view = mount(async () => {
      calls += 1;
      return { status: "unavailable" };
    });
    fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
    await waitFor(() =>
      expect(view.getByRole("status").textContent).toBe(
        english.chat.tableChart.unavailable,
      ),
    );
    expect(view.getByRole("table")).toBeDefined();
    expect(view.queryByRole("img")).toBeNull();
    expect(capture).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
    await waitFor(() => expect(view.getByRole("status")).toBeDefined());
    expect(calls).toBe(1);
  } finally {
    capture.mockRestore();
  }
});

test("a computer refusal shows its localized reason without reporting an error and can be retried", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  try {
    let calls = 0;
    const view = mount(async () => {
      calls += 1;
      if (calls === 1) {
        throw toAPIError({
          status: 409,
          value: {
            code: AI_FAILURE_CODES.local_runner_no_computer,
            message: "No computer is connected",
          },
        });
      }
      return ready;
    });
    fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toBe(
        english.chat.localRun.refusalNoComputer,
      ),
    );
    expect(view.getByRole("table")).toBeDefined();
    expect(view.queryByRole("status")).toBeNull();
    expect(capture).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
    await view.findByRole("img", { name: "Hours" });
    expect(calls).toBe(2);
  } finally {
    capture.mockRestore();
  }
});

test("a 5xx AI failure shows its localized message and still reports to analytics", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  try {
    const view = mount(async () => {
      throw toAPIError({
        status: 503,
        value: {
          code: AI_FAILURE_CODES.provider_unavailable,
          message: "Upstream unavailable",
        },
      });
    });
    fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toBe(
        english.chat.sendErrorProviderUnavailable,
      ),
    );
    expect(capture).toHaveBeenCalledTimes(1);
  } finally {
    capture.mockRestore();
  }
});

test("a validation refusal shows its localized message and still reports to analytics", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  try {
    const view = mount(async () => {
      throw toAPIError({
        status: 400,
        value: {
          code: API_VALIDATION_ERROR_CODE,
          message: "Invalid request",
        },
      });
    });
    fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toBe(
        english.errors.api.validation,
      ),
    );
    expect(capture).toHaveBeenCalledTimes(1);
  } finally {
    capture.mockRestore();
  }
});

test("a failed chart request reports the error, shows unavailable, and can recover", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  try {
    let calls = 0;
    const view = mount(async () => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError("Synthetic chart failure");
      }
      return ready;
    });
    fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
    await waitFor(() =>
      expect(view.getByRole("status").textContent).toBe(
        english.chat.tableChart.unavailable,
      ),
    );
    expect(view.getByRole("table")).toBeDefined();
    expect(capture).toHaveBeenCalledTimes(1);
    fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
    await view.findByRole("img", { name: "Hours" });
    expect(calls).toBe(2);
  } finally {
    capture.mockRestore();
  }
});

test("the chart summary lists tied highest and lowest rows only once", async () => {
  const rows = ["A", "B", "C", "D", "E", "F", "G"]
    .map((label) => `| Row ${label} | 5 |`)
    .join("\n");
  const view = mount(
    async () => ready,
    "en",
    `| Month | Hours |\n| --- | --- |\n${rows}`,
  );
  fireEvent.click(view.getByRole("button", { name: "Show as chart" }));
  await view.findByRole("img", { name: "Hours" });
  const summary = view.container.querySelector("figcaption bdi")?.textContent;
  expect(summary).toBeDefined();
  for (const label of ["Row A", "Row B", "Row C", "Row E", "Row F", "Row G"]) {
    expect(summary?.match(new RegExp(label, "gu"))).toHaveLength(1);
  }
  expect(summary).not.toContain("Row D");
});

test("Arabic controls and chart summary use translated text and local number formatting", async () => {
  const view = mount(async () => ready, "ar-u-nu-arab");
  fireEvent.click(
    view.getByRole("button", { name: arabic.chat.tableChart.showChart }),
  );
  await view.findByRole("img", { name: "Hours" });
  expect(view.container.textContent).toContain("١٢");
  expect(
    view
      .getByRole("button", { name: arabic.chat.tableChart.showChart })
      .getAttribute("aria-pressed"),
  ).toBe("true");
});
