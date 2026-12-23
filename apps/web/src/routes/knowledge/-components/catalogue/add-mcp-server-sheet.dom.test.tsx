import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const originalFetch = globalThis.fetch;
let create = Promise.withResolvers<Response>();
let connect = Promise.withResolvers<Response>();
let save = Promise.withResolvers<Response>();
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
          return await create.promise;
        case start:
          return await connect.promise;
        case connections:
          return await save.promise;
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
const { stellaToast } = await import("@stll/ui/toast");
const { AddMcpServerSheet } = await import("./add-mcp-server-sheet");
const client = new QueryClient({
  defaultOptions: { mutations: { retry: false } },
});

beforeEach(() => {
  create = Promise.withResolvers();
  connect = Promise.withResolvers();
  save = Promise.withResolvers();
  requests.length = 0;
});
afterEach(cleanup);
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
  create.resolve(
    Response.json({ type: "created", connector: { slug, authType: "bearer" } }),
  );
  await waitFor(() => expect(requests).toEqual([connectors, start]));
  expect(url.closest("fieldset")?.disabled).toBe(true);
  connect.resolve(Response.json({ type: "bearer" }));
  await submit(mcp.tokenLabel, "sample", mcp.saveToken);
  await waitFor(() =>
    expect(requests).toEqual([connectors, start, connections]),
  );
  save.resolve(Response.json({}));
  await waitFor(() => expect(changes).toEqual([false]));
  expect(requests).toEqual([connectors, start, connections]);
});

const refusal = () => Response.json({ message: "Refused" }, { status: 500 });

const Page = () => {
  const [open, setOpen] = useState(true);
  return (
    <AddMcpServerSheet
      onOpenChange={setOpen}
      open={open}
      organizationId="org-1"
    />
  );
};

const addServer = async () => {
  const mcp = messages.knowledge.mcp;
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <Page />
      </QueryClientProvider>
    </IntlProvider>,
  );
  fireEvent.change(await screen.findByLabelText(mcp.urlLabel), {
    target: { value: "https://example.test/mcp" },
  });
  fireEvent.click(screen.getByRole("button", { name: mcp.addAndConnect }));
};

test("a refused creation is reported in the sheet", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
  try {
    await addServer();
    create.resolve(refusal());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(messages.knowledge.mcp.errorTitle);
    expect(toast).not.toHaveBeenCalled();
  } finally {
    toast.mockRestore();
  }
});

test("a refused connection closes the sheet and is reported once over the page", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
  try {
    await addServer();
    create.resolve(
      Response.json({
        type: "created",
        connector: { slug, authType: "bearer" },
      }),
    );
    connect.resolve(refusal());
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryAllByRole("dialog").length).toBe(0));
    expect(screen.queryAllByRole("alert")).toEqual([]);
  } finally {
    toast.mockRestore();
  }
});
