import { renderToString } from "react-dom/server";

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  HeadContent,
  Outlet,
  Scripts,
} from "@tanstack/react-router";
import {
  attachRouterServerSsrUtils,
  RouterServer,
} from "@tanstack/react-router/ssr/server";
import { expect, test } from "bun:test";

import { BootChainLinks } from "@/boot/chain-preloads.server";

const ENTRY = "/assets/main-entry.js";
const VENDOR = "/assets/vendor-tanstack.js";
const PAGE = "/assets/chat-page.js";

/**
 * Start links the root route's chunks itself; `BootChainLinks` reads them
 * back through `useTags` and the manifest, so a change in either shape must
 * fail here rather than link each chunk twice.
 */
test("a client-rendered document links each chunk once beside Start's own links", async () => {
  const rootRoute = createRootRoute({
    component: () => (
      <html lang="en">
        <head>
          <HeadContent />
          <BootChainLinks nonce={undefined} locale="en" />
        </head>
        <body>
          <Outlet />
          <Scripts />
        </body>
      </html>
    ),
  });
  const pageRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/chat",
    ssr: false,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([pageRoute]),
    history: createMemoryHistory({ initialEntries: ["/chat"] }),
    isServer: true,
  });
  attachRouterServerSsrUtils({
    router,
    manifest: {
      routes: {
        [rootRoute.id]: { preloads: [ENTRY, VENDOR] },
        [pageRoute.id]: { preloads: [PAGE] },
      },
    },
  });
  await router.load();

  const linked = [
    ...renderToString(<RouterServer router={router} />).matchAll(
      /<link\b[^>]*\brel="modulepreload"[^>]*\bhref="([^"]+)"/gu,
    ),
  ].map(([, href]) => href);

  expect(new Set(linked)).toEqual(new Set([ENTRY, VENDOR, PAGE]));
  expect(linked).toHaveLength(3);
});
