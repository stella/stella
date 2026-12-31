import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { cleanup, render, waitFor } = await import("@testing-library/react");
const { CatalogueEntryIcon } =
  await import("@/components/catalogue/catalogue-entry-icon");
const { ProxiedIcon } = await import("@/components/proxied-icon");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderWithQuery = (node: ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {node}
    </QueryClientProvider>,
  );

test("icon paths on the same host use distinct proxies and blob images", async () => {
  const firstRemote = "https://connector.example/assets/first.png";
  const secondRemote = "https://connector.example/assets/second.png";
  const requests: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: URL | RequestInfo, init?: RequestInit) => {
        // The remote icon URL travels in the request body, not the URL.
        const method =
          input instanceof Request ? input.method : (init?.method ?? "GET");
        const initBody = typeof init?.body === "string" ? init.body : "";
        const body =
          input instanceof Request ? await input.clone().text() : initBody;
        const request = `${method} ${body}`;
        requests.push(request);
        return new Response(
          new Blob([new Uint8Array([request.includes("first.png") ? 1 : 2])], {
            type: "image/png",
          }),
        );
      },
      { preconnect: () => {} },
    ),
  );

  try {
    const view = renderWithQuery(
      <>
        <ProxiedIcon alt="first" remoteUrl={firstRemote} />
        <ProxiedIcon alt="second" remoteUrl={secondRemote} />
      </>,
    );
    await waitFor(() =>
      expect(view.container.querySelectorAll("img").length).toBe(2),
    );
    const sources = [...view.container.querySelectorAll("img")].map((image) =>
      image.getAttribute("src"),
    );
    expect(sources.every((src) => src?.startsWith("blob:"))).toBe(true);
    expect(new Set(sources).size).toBe(2);
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.startsWith("POST "))).toBe(true);
    expect(requests.some((request) => request.includes("first.png"))).toBe(
      true,
    );
    expect(requests.some((request) => request.includes("second.png"))).toBe(
      true,
    );
  } finally {
    fetchSpy.mockRestore();
  }
});

test("catalogue remote fallbacks render only API-fetched blob URLs", async () => {
  const remote = "https://catalogue.example/icon.png";
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        new Response(new Blob([new Uint8Array([1])], { type: "image/png" })),
      { preconnect: () => {} },
    ),
  );

  try {
    const view = renderWithQuery(
      <CatalogueEntryIcon iconUrl={remote} kind="mcp" />,
    );
    await waitFor(() =>
      expect(view.container.querySelector("img") === null).toBe(false),
    );
    const src = view.container.querySelector("img")?.getAttribute("src");
    expect(src?.startsWith("blob:")).toBe(true);
    expect(src).not.toContain("catalogue.example");
  } finally {
    fetchSpy.mockRestore();
  }
});

test("an entry without an icon of its own shows the mark of its kind", () => {
  const skill = renderWithQuery(<CatalogueEntryIcon kind="skill" />);
  expect(
    skill.container.querySelector("svg.lucide-graduation-cap"),
  ).not.toBeNull();
  // A skill's icon never stands without the tile all skills share.
  expect(
    skill.container.querySelector('[data-slot="skill-mark"] > svg'),
  ).not.toBeNull();
  skill.unmount();

  const server = renderWithQuery(<CatalogueEntryIcon kind="mcp" />);
  expect(server.container.querySelector("svg")).not.toBeNull();
  expect(
    server.container.querySelector("svg.lucide-graduation-cap"),
  ).toBeNull();
});
