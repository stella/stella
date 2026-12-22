import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;

type Answer = () => Response;
const lostReply: Answer = () => {
  throw new TypeError("Start reply lost");
};
const started: Answer = () =>
  Response.json({ runId: "run-1", status: "pending" });
const needsGoAhead: Answer = () =>
  Response.json(
    {
      message: "Confirm the size of this run.",
      confirmation: { estimatedUnits: 40, availableUnits: 100 },
    },
    { status: 428 },
  );

const answers: Answer[] = [lostReply, needsGoAhead, started, started];
const starts: unknown[] = [];

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path.endsWith("/flows/runs")) {
      starts.push(await request.json());
      return (answers.shift() ?? started)();
    }
    if (path.endsWith("/summaries")) {
      return Response.json({ items: [], nextCursor: null });
    }
    if (path.endsWith("/flows")) {
      return Response.json({
        items: [{ id: "flow-1", name: "Agreement review", enabled: true }],
        nextCursor: null,
      });
    }
    return Response.json(null, { status: 401 });
  },
  { preconnect: () => undefined },
);

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { roleOptions } = await import("@/lib/auth-queries");
const { RunLauncher } = await import("./run-launcher");

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
afterAll(async () => {
  cleanup();
  client.clear();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const click = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};
const startButton = () =>
  screen.getAllByRole("button", { name: messages.common.start }).at(-1) ??
  document.body;
const chooseFlow = async () => {
  await click(await screen.findByRole("combobox"));
  const option = await screen.findByRole("option", {
    name: "Agreement review",
  });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse" });
    fireEvent.click(option);
  });
};
const sentRunId = (index: number) => {
  const start = starts.at(index);
  return typeof start === "object" && start !== null && "runId" in start
    ? start.runId
    : undefined;
};

test("a start keeps its run id through a lost reply and a size go-ahead, and the next start gets its own", async () => {
  const opened: string[] = [];
  client.setQueryData(roleOptions.queryKey, "owner");
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <TooltipProvider>
            <RunLauncher
              onStarted={(runId) => {
                opened.push(runId);
              }}
              organizationId="organization-1"
              workspaceId="workspace-1"
            />
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

  await chooseFlow();
  await click(startButton());
  await waitFor(() => expect(starts).toHaveLength(1));
  expect(opened).toEqual([]);

  await waitFor(() => expect(startButton().ariaDisabled).not.toBe("true"));
  await click(startButton());
  await screen.findByText(messages.flows.runs.sizeConfirmTitle);
  await click(startButton());
  await waitFor(() => expect(opened).toEqual(["run-1"]));

  expect(sentRunId(0)).toBeString();
  expect(sentRunId(1)).toBe(sentRunId(0));
  expect(sentRunId(2)).toBe(sentRunId(0));
  expect(starts.at(2)).toMatchObject({ confirmedUnits: 40 });

  await chooseFlow();
  await click(startButton());
  await waitFor(() => expect(starts).toHaveLength(4));
  expect(sentRunId(3)).toBeString();
  expect(sentRunId(3)).not.toBe(sentRunId(0));
});
