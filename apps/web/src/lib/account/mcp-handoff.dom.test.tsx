import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { loadMcpHandoff } = await import("./mcp-handoff");

/** The address the page is replaced with; the call itself never settles. */
const openedBy = async (load: () => Promise<unknown>) => {
  const opened = Promise.withResolvers<string>();
  const replaced = spyOn(window.location, "replace").mockImplementation(
    (href) => opened.resolve(new URL(href).href),
  );
  const reloaded = spyOn(window.location, "reload").mockImplementation(() =>
    opened.resolve(window.location.href),
  );
  try {
    return await Promise.race([
      opened.promise,
      load().then((outcome) => ({ settled: outcome })),
    ]);
  } finally {
    replaced.mockRestore();
    reloaded.mockRestore();
  }
};
const at = (path: string) => new URL(path, "http://localhost:3000").href;

afterEach(() => {
  globalThis.fetch = originalFetch;
  window.takeStellaHandoff = undefined;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test.each([
  ["protected", "/matters/example?tab=notes#section=2"],
  ["public", "/law/cze/statutes/example?version=1#section=2"],
])(
  "a failed initial request follows the %s fallback and leaves retries available",
  async (kind, destination) => {
    const captured = {
      code: "sh1_sample",
      path: destination.split("#").at(0),
      destination,
    };
    let pending: typeof captured | undefined = captured;
    window.takeStellaHandoff = () => {
      const value = pending;
      pending = undefined;
      return value;
    };
    let requests = 0;
    let transport = "failed";
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (!url.includes("mcp-handoff/redeem")) {
          return Response.json(null);
        }
        requests += 1;
        if (transport === "failed") {
          throw new TypeError("Network request failed");
        }
        return Response.json({ status: "redeemed" });
      },
      { preconnect: () => undefined },
    );

    expect(await openedBy(loadMcpHandoff)).toBe(
      at(
        kind === "public"
          ? destination
          : `/auth?redirectTo=${encodeURIComponent(destination)}`,
      ),
    );
    expect(await loadMcpHandoff()).toBeUndefined();
    expect(requests).toBe(1);

    transport = "available";
    pending = captured;
    expect(await openedBy(loadMcpHandoff)).toBe(at(destination));
    expect(requests).toBe(2);
  },
);
