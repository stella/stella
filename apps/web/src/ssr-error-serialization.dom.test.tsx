import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  settings: {
    enableJavaScriptEvaluation: true,
    // Only trusted, locally generated router hydration scripts execute here.
    suppressInsecureJavaScriptEnvironmentWarning: true,
  },
});

const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { attachRouterServerSsrUtils, bindSsrResponseToRequest } =
  await import("@tanstack/react-router/ssr/server");
const { hydrate } = await import("@tanstack/react-router/ssr/client");
const { isNetworkError } = await import("@/components/route-components.logic");
const { APIError } = await import("@/lib/errors/api");
const { AuthClientError } = await import("@/lib/errors/auth");
const { publicLawFailureDisposition, PublicLawUnavailableError } =
  await import("@/lib/public-law-api");
const { CriticalQueryTimeoutError } = await import("@/lib/react-query");
const { SSR_ERROR_ADAPTERS } = await import("./ssr-error-serialization");
const { renderSsrResponse } = await import("./ssr-renderer");
const { startInstance } = await import("./start");

afterAll(async () => {
  await unregisterDomEnvironment();
});

afterEach(() => {
  for (const script of document.querySelectorAll("script")) {
    script.remove();
  }
});

const PATH = "/law";
const PRIVATE_TEXT = "synthetic-private-text";

const createErrorRouter = (isServer: boolean, thrown: () => never) => {
  const root = createRootRoute({
    component: () => (
      <html lang="en">
        <head />
        <body>
          <Outlet />
        </body>
      </html>
    ),
  });
  const page = createRoute({
    getParentRoute: () => root,
    path: PATH,
    loader: thrown,
    errorComponent: () => <p role="alert" />,
  });
  const router = createRouter({
    routeTree: root.addChildren([page]),
    history: createMemoryHistory({ initialEntries: [PATH] }),
    isServer,
  });
  // As Start hands the start instance's adapters to the router.
  router.options.serializationAdapters = SSR_ERROR_ADAPTERS;
  return router;
};

/** The error a page's boundary gets after the browser hydrates `error`. */
const hydratedError = async (error: Error) => {
  const server = createErrorRouter(true, () => {
    throw error;
  });
  attachRouterServerSsrUtils({ router: server, manifest: undefined });
  await server.load();
  const request = new Request(`https://stella.test${PATH}`);
  await server.serverSsr?.dehydrate({ signal: request.signal });
  const rendered = await renderSsrResponse({
    request,
    rendererSignal: request.signal,
    router: server,
    responseHeaders: new Headers({ "Content-Type": "text/html" }),
    children: <RouterProvider router={server} />,
    reportError: () => undefined,
  });
  if (rendered.isErr()) {
    throw rendered.error;
  }
  const html = await bindSsrResponseToRequest(
    server,
    rendered.value,
    request.signal,
  ).response.text();
  expect(html).not.toContain(PRIVATE_TEXT);
  for (const [, source = ""] of html.matchAll(
    /<script[^>]*>([\s\S]*?)<\/script>/gu,
  )) {
    const script = document.createElement("script");
    script.textContent = source;
    document.body.append(script);
  }
  const browser = createErrorRouter(false, () =>
    panic("The browser must not read again what the server answered"),
  );
  await hydrate(browser);
  const failed = browser.state.matches.find(({ status }) => status === "error");
  return failed?.error ?? panic("The hydrated page has no failed match");
};

const LOADER_ERRORS = {
  "a busy API": new APIError({
    cause: new TypeError(PRIVATE_TEXT),
    details: { text: PRIVATE_TEXT },
    message: "Try again",
    rawMessage: PRIVATE_TEXT,
    status: 503,
  }),
  "a refused API read": new APIError({
    code: "not_found",
    message: "Not found",
    status: 404,
  }),
  "an API that did not answer": new APIError({
    message: "No connection",
    status: 0,
    transportKind: "timeout",
  }),
  "an auth read": new AuthClientError({
    message: "No connection",
    status: 0,
    statusText: "",
  }),
  "a read past its deadline": new CriticalQueryTimeoutError({
    message: "Too slow",
    queryKey: [PRIVATE_TEXT],
    timeoutMs: 10_000,
  }),
  "a surface that is off": new PublicLawUnavailableError({
    action: "list",
    area: "public-law",
    message: "Not available",
  }),
} satisfies Record<string, Error>;

for (const [name, error] of Object.entries(LOADER_ERRORS)) {
  test(`hydration keeps what the boundary decides by: ${name}`, async () => {
    const hydrated = await hydratedError(error);
    expect(hydrated).toBeInstanceOf(error.constructor);
    expect(hydrated).not.toBe(error);
    expect(publicLawFailureDisposition(hydrated)).toBe(
      publicLawFailureDisposition(error),
    );
    expect(isNetworkError(hydrated)).toBe(isNetworkError(error));
    expect(hydrated).toMatchObject({ message: error.message });
  });
}

test("the start instance registers every adapter and one request check", async () => {
  const options = await startInstance.getOptions();
  expect(options.serializationAdapters).toEqual(SSR_ERROR_ADAPTERS);
  expect(options.requestMiddleware).toHaveLength(1);
});
