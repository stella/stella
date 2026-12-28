import { Profiler } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

const START = "http://localhost:3000/chat/example";

GlobalRegistrator.register({ url: START });
// These tests count the commits React schedules by itself, as in the browser;
// act() would batch them.
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { createRoot } = await import("react-dom/client");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
  RouterProvider,
} = await import("@tanstack/react-router");
const { loadMcpHandoff } = await import("@/lib/account/mcp-handoff");

/** Time in which a page that renders on its own would do so many times. */
const QUIET_MS = 100;
/** What the router itself still commits once it handed the page over. */
const SETTLED_COMMITS = 2;

afterEach(() => {
  window.takeStellaHandoff = undefined;
  window.history.replaceState(null, "", START);
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/** Mounts the app's root guard and counts what React commits after it asked
 *  for the next document, which a test never sees. */
const commitsWhileLeaving = async (guard: () => Promise<void>) => {
  const opened = Promise.withResolvers<string>();
  const replaced = spyOn(window.location, "replace").mockImplementation(
    (href) => {
      const { hash, href: address } = new URL(href, window.location.href);
      // Such an address only scrolls the page.
      const scrolls = address.startsWith(`${START}#`);
      opened.resolve(scrolls ? `the same document at ${hash}` : address);
    },
  );
  const reloaded = spyOn(window.location, "reload").mockImplementation(() => {
    opened.resolve(window.location.href);
  });
  const waiting = Promise.withResolvers<undefined>();
  const rootRoute = createRootRoute({
    // The guard decides while the page already shows that it waits.
    beforeLoad: async () => {
      await waiting.promise;
      await guard();
    },
    pendingComponent: () => (
      <main aria-busy="true" ref={() => waiting.resolve(undefined)} />
    ),
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/chat/example"] }),
    isServer: false,
    defaultPendingMs: 0,
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: "$",
        component: () => <main />,
      }),
    ]),
  });
  let commits = 0;
  const reactRoot = createRoot(document.createElement("div"));
  try {
    reactRoot.render(
      <Profiler
        id="router"
        onRender={() => {
          commits += 1;
        }}
      >
        <RouterProvider router={router} />
      </Profiler>,
    );
    const address = await opened.promise;
    const before = commits;
    // real-time: a page that renders on its own needs time in which to do it.
    // oxlint-disable-next-line no-real-timers-in-tests/no-real-timers-in-tests -- nothing signals that a page stays as it is
    await Bun.sleep(QUIET_MS);
    return { commits: commits - before, opened: address };
  } finally {
    reactRoot.unmount();
    replaced.mockRestore();
    reloaded.mockRestore();
  }
};

// Both addresses: another page, and the page on screen at one of its passages,
// which the browser would only scroll to.
test.each(["/workspaces?tab=notes", "/chat/example#section=2"])(
  "a page opened from a web link waits quietly for the document at %s",
  async (destination) => {
    let captured: unknown = {
      code: "sh1_sample",
      path: "/chat/example",
      destination,
    };
    window.takeStellaHandoff = () => {
      const value = captured;
      captured = undefined;
      return value;
    };
    globalThis.fetch = Object.assign(
      async () => Response.json({ status: "redeemed" }),
      { preconnect: () => undefined },
    );

    const { commits, opened } = await commitsWhileLeaving(async () => {
      const handoff = await loadMcpHandoff();
      if (handoff) {
        redirect({ ...handoff.options, throw: true });
      }
    });

    expect(opened).toBe(new URL(destination, START).href);
    expect(commits).toBeLessThanOrEqual(SETTLED_COMMITS);
  },
);
