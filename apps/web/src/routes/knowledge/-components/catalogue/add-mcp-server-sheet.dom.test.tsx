import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const originalFetch = globalThis.fetch;
const pendingReplies = () => ({
  create: Promise.withResolvers<Response>(),
  connect: Promise.withResolvers<Response>(),
  save: Promise.withResolvers<Response>(),
});
// Each test holds and settles replies of its own, in whatever order they run.
let replies = pendingReplies();
const requests: string[] = [];
const slug = "sample-server";
const connectors = "/v1/mcp/connectors";
const start = `${connectors}/${slug}/connect`;
const connections = "/v1/mcp/connections";

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "POST") {
      requests.push(path);
      switch (path) {
        case connectors:
          return await replies.create.promise;
        case start:
          return await replies.connect.promise;
        case connections:
          return await replies.save.promise;
        default:
          return Response.json(null, { status: 404 });
      }
    }
    return Response.json(null);
  },
  { preconnect: () => undefined },
);

const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AddMcpServerSheet } = await import("./add-mcp-server-sheet");
const client = new QueryClient({
  defaultOptions: { mutations: { retry: false } },
});

afterEach(() => {
  cleanup();
  requests.length = 0;
  replies = pendingReplies();
});

afterAll(async () => {
  client.clear();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("footer submits protect URL and token through creation, connection and saving", async () => {
  const changes: boolean[] = [];
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <AddMcpServerSheet
          open
          organizationId="org-1"
          onOpenChange={(open) => {
            changes.push(open);
          }}
        />
      </QueryClientProvider>
    </IntlProvider>,
  );

  const mcp = messages.knowledge.mcp;
  const submit = async (label: string, value: string, action: string) => {
    const input = await screen.findByLabelText(label);
    const form = input.closest("form");
    if (!form) {
      throw new Error("Missing wizard form");
    }
    await waitFor(() =>
      expect(input.closest("fieldset")?.disabled).toBe(false),
    );
    fireEvent.change(input, { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(input.closest("fieldset")?.disabled).toBe(true));
    const cancel = screen.getByRole("button", { name: messages.common.cancel });
    await waitFor(() =>
      expect(cancel.getAttribute("aria-disabled")).toBe("true"),
    );
    fireEvent.submit(form);
    fireEvent.click(cancel);
    expect(changes).toEqual([]);
    return input;
  };

  const url = await submit(
    mcp.urlLabel,
    "https://example.test/mcp",
    mcp.addAndConnect,
  );
  await waitFor(() => expect(requests).toEqual([connectors]));
  replies.create.resolve(
    Response.json({ type: "created", connector: { slug, authType: "bearer" } }),
  );
  await waitFor(() => expect(requests).toEqual([connectors, start]));
  expect(url.closest("fieldset")?.disabled).toBe(true);
  replies.connect.resolve(Response.json({ type: "bearer" }));
  await submit(mcp.tokenLabel, "sample", mcp.saveToken);
  await waitFor(() =>
    expect(requests).toEqual([connectors, start, connections]),
  );
  replies.save.resolve(Response.json({}));
  await waitFor(() => expect(changes).toEqual([false]));
  expect(requests).toEqual([connectors, start, connections]);
});

test("a service already added asks only for the viewer's token", async () => {
  const changes: boolean[] = [];
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <AddMcpServerSheet
          connector={{ displayName: "Court records", slug }}
          open
          organizationId="org-1"
          onOpenChange={(open) => {
            changes.push(open);
          }}
        />
      </QueryClientProvider>
    </IntlProvider>,
  );

  const mcp = messages.knowledge.mcp;
  await screen.findByRole("heading", { name: "Court records" });
  expect(screen.queryByLabelText(mcp.urlLabel)).toBeNull();
  fireEvent.change(await screen.findByLabelText(mcp.tokenLabel), {
    target: { value: "sample" },
  });
  fireEvent.click(screen.getByRole("button", { name: mcp.saveToken }));
  replies.save.resolve(Response.json({}));
  await waitFor(() => expect(changes).toEqual([false]));
  expect(requests).toEqual([connections]);
});
