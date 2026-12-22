import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;

const review = (name: string) => ({
  kind: "review-gate",
  name,
  instructions: `Check the ${name}.`,
});
const reviewRun = (currentStepIndex: number) => ({
  id: "run-1",
  definitionId: "flow-1",
  name: "Agreement review",
  steps: [review("term"), review("liability")],
  status: "awaiting_review",
  currentStepIndex,
  triggerSource: { type: "schedule" },
  inputEntityIds: [],
  error: null,
  startedAt: "2026-01-05T09:00:00.000Z",
  finishedAt: null,
  createdAt: "2026-01-05T09:00:00.000Z",
  stepRuns: [0, 1].map((index) => ({
    index,
    kind: "review-gate",
    status: index === currentStepIndex ? "awaiting_review" : "pending",
    output: null,
    error: null,
    // Both review tasks were deleted.
    reviewTaskEntityId: null,
    startedAt: null,
    finishedAt: null,
  })),
});

const server: { reviews: unknown[]; currentStepIndex: number } = {
  reviews: [],
  currentStepIndex: 0,
};

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path.endsWith("/review")) {
      server.reviews.push(await request.json());
      // Another reviewer has settled the step on screen.
      server.currentStepIndex = 1;
      return Response.json(
        {
          code: "flow_review_step_changed",
          message: "This review step is no longer open.",
        },
        { status: 409 },
      );
    }
    if (path.endsWith("/flows/runs/run-1")) {
      return Response.json(reviewRun(server.currentStepIndex));
    }
    return Response.json(null, { status: 401 });
  },
  { preconnect: () => undefined },
);

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { roleOptions } = await import("@/lib/auth-queries");
const { RunDetail } = await import("./run-detail");

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
afterAll(async () => {
  cleanup();
  client.clear();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("a decision names the review step on screen and moves to the current step once that one is settled", async () => {
  client.setQueryData(roleOptions.queryKey, "owner");
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <TooltipProvider>
            <RunDetail
              onBack={() => undefined}
              runId="run-1"
              workspaceId="workspace-1"
            />
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("Check the term.");
  const note = () => screen.getByLabelText(messages.flows.runs.review.note);
  fireEvent.change(note(), { target: { value: "Term agreed" } });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.flows.runs.review.approve }),
    );
  });

  await screen.findByText("Check the liability.");
  expect(server.reviews).toEqual([
    { stepIndex: 0, decision: "approved", note: "Term agreed" },
  ]);
  expect(screen.queryByText("Check the term.") === null).toBe(true);
  expect(note()).toHaveProperty("value", "");
});
