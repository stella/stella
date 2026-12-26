import { Suspense, use } from "react";

import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  HeadContent,
  Outlet,
  redirect,
  ScriptOnce,
  Scripts,
  useRouter,
} from "@tanstack/react-router";
import {
  createRequestHandler,
  RouterServer,
} from "@tanstack/react-router/ssr/server";
import { createServerEntry } from "@tanstack/react-start/server";
import { plugin } from "bun";
import { expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { sha256Base64 } from "@stll/sha256/bun";

import { withRequestI18n } from "../i18n/request-i18n.server";
import {
  ANONYMOUS_DOCUMENT_CACHE_CONTROL,
  responseCachePolicy,
  SSR_CACHE_CLASS_HEADER,
} from "../route-response-policy";
import { renderSsrResponse } from "../ssr-renderer";
import { withContentSecurityPolicy } from "./content-security-policy.server";

// This file renders documents on the server, where Start's build keeps the
// server half of each isomorphic function (the request nonce, the sidebar
// cookie). The test preload hands every other file the browser half; DOM test
// files run isolated, so replacing it here reaches no other file. Modules that
// build isomorphic functions are imported only after this replacement.
type IsomorphicHalf = (...args: never[]) => unknown;
await mock.module("@tanstack/start-fn-stubs", () => ({
  createClientOnlyFn: <Fn,>(fn: Fn) => fn,
  createServerOnlyFn: <Fn,>(fn: Fn) => fn,
  createIsomorphicFn: () => {
    let serverHalf: IsomorphicHalf = () => undefined;
    const isomorphic = Object.assign(
      (...args: never[]) => serverHalf(...args),
      {
        server: (half: IsomorphicHalf) => {
          serverHalf = half;
          return isomorphic;
        },
        client: () => isomorphic,
      },
    );
    return isomorphic;
  },
}));
const { getRequestSsrOptions } = await import("./ssr-options");

// Match the worker URL transform used by the application build.
plugin({
  name: "vite-worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
Object.assign(import.meta.env, {
  SSR: true,
  DEV: false,
  VITE_DOCUMENTS_BUCKET: "documents",
  VITE_DOCUMENTS_ENDPOINT: "https://objects.stella.test",
  VITE_PUBLIC_TOOLS_ENABLED: "true",
  // An indexable deployment, so the tools catalogue is a shareable document.
  VITE_PUBLIC_TOOLS_INDEXING_ENABLED: "true",
  VITE_SEO_INDEXABLE: "true",
  VITE_PUBLIC_KNOWLEDGE_ENABLED: "false",
});
// Unsplit client-only leaf modules read browser globals during import.
// Remove them before creating the router so the real render runs as SSR.
const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
GlobalRegistrator.register();
const {
  PRESENTATION_PREFS_COOKIE,
  defaultPresentationPrefs,
  serializePresentationPrefs,
} = await import("../lib/account/presentation-prefs/preferences");
const memberPrefs = serializePresentationPrefs({
  ...defaultPresentationPrefs,
  visitorLocale: "cs",
  theme: "dark",
  audienceHint: "member",
});
const { getRouter } = await import("../router");
const { hashKey } = await import("@tanstack/react-query");
const { sessionOptions } = await import("../lib/auth-query-options");
await unregisterDomEnvironment();

const PENDING_TEXT = "Pending";
const SCRIPT_ONCE_SOURCE = "window.onceScript = true";

const environment = {
  apiBase: "https://stella.test/api",
  desktopBridgePort: 45_901,
  documentsBucket: "documents",
  documentsEndpoint: "https://objects.stella.test",
  sandboxUrls: ["https://stella.test/sandbox"],
};

// Serve as `server.ts` does: the server entry owns the request scope that
// Start's cookie and header helpers read, the request locale lives in the
// request's i18n scope, and the policy wraps the render.
const serveDocument = async (
  request: Request,
  fetchResponse: () => Promise<Response>,
): Promise<Response> =>
  await createServerEntry({
    fetch: async () =>
      await withRequestI18n(
        async () =>
          await withContentSecurityPolicy({ environment, fetchResponse }),
      ),
  }).fetch(request);

const assertInlineScriptNonces = async (response: Response, html: string) => {
  const nonce =
    /'nonce-([^']+)'/u
      .exec(response.headers.get("Content-Security-Policy") ?? "")
      ?.at(1) ?? null;
  expect(nonce).toBeTruthy();
  const inlineNonces: (string | null)[] = [];
  await new HTMLRewriter()
    .on("script", {
      element: (element) => {
        if (!element.hasAttribute("src")) {
          inlineNonces.push(element.getAttribute("nonce"));
        }
      },
    })
    .transform(new Response(html))
    .text();
  expect(inlineNonces.length).toBeGreaterThan(0);
  expect(
    inlineNonces,
    "all inline SSR script nonces match the CSP header",
  ).toEqual(inlineNonces.map(() => nonce));
  return inlineNonces;
};

const EXECUTABLE_SCRIPT_TYPES = new Set([
  "",
  "module",
  "text/javascript",
  "application/javascript",
]);

/**
 * A document a shared cache may store names no nonce anywhere: its policy
 * admits each inline script by its SHA-256, and the markup carries no nonce
 * value to reuse.
 */
const assertInlineScriptHashes = async (response: Response, html: string) => {
  const policy = response.headers.get("Content-Security-Policy") ?? "";
  const scriptDirective =
    policy
      .split("; ")
      .find((directive) => directive.startsWith("script-src ")) ?? "";
  expect(policy).not.toContain("'nonce-");
  expect(scriptDirective).not.toContain("'strict-dynamic'");
  expect(scriptDirective.startsWith("script-src 'self' ")).toBe(true);
  const listed = new Set(
    [...scriptDirective.matchAll(/'sha256-([^']+)'/gu)].map(
      (match) => match[1],
    ),
  );
  const scripts: string[] = [];
  let current: string[] | null = null;
  let nonceAttributes = 0;
  await new HTMLRewriter()
    .on("[nonce]", {
      element: () => {
        nonceAttributes += 1;
      },
    })
    .on("script", {
      element: (element) => {
        const type = element.getAttribute("type")?.trim().toLowerCase() ?? "";
        if (element.hasAttribute("src") || !EXECUTABLE_SCRIPT_TYPES.has(type)) {
          current = null;
          return;
        }
        const text: string[] = [];
        current = text;
        element.onEndTag(() => {
          scripts.push(text.join(""));
        });
      },
      text: (chunk) => {
        current?.push(chunk.text);
      },
    })
    .transform(new Response(html))
    .text();
  expect(nonceAttributes).toBe(0);
  expect(html).not.toContain("csp-nonce");
  expect(scripts.length).toBeGreaterThan(0);
  for (const script of scripts) {
    const hash = sha256Base64(script);
    expect(listed.has(hash), `inline script is admitted: ${script}`).toBe(true);
  }
  return scripts;
};

/** Passes the body through and calls `onText` once `text` has streamed. */
const onceStreamed = (text: string, onText: () => void) => {
  const decoder = new TextDecoder();
  let streamed = "";
  return new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => {
      controller.enqueue(chunk);
      streamed += decoder.decode(chunk, { stream: true });
      if (streamed.includes(text)) {
        onText();
      }
    },
  });
};

for (const [pathname, shared] of [
  ["/public", false],
  ["/authenticated", false],
  ["/public", true],
] as const) {
  test(`${pathname}${shared ? " (shared cache)" : ""}: every inline script in the SSR stream is admitted by the response policy`, async () => {
    const pending = Promise.withResolvers<string>();
    const errors: unknown[] = [];
    const request = new Request(`https://stella.test${pathname}`, {
      headers: {
        cookie: pathname === "/authenticated" ? "session=fixture" : "",
      },
    });
    const root = createRootRouteWithContext<{ session: string | null }>()({
      component: () => (
        <html lang="en">
          <head>
            <HeadContent />
          </head>
          <body>
            <Outlet />
            <Scripts />
          </body>
        </html>
      ),
    });
    const Page = () => (
      <main>
        <script nonce={useRouter().options.ssr?.nonce}>
          {"window.manualScript = true"}
        </script>
        <ScriptOnce>{SCRIPT_ONCE_SOURCE}</ScriptOnce>
        <Suspense fallback={<p>{PENDING_TEXT}</p>}>
          <Deferred />
        </Suspense>
      </main>
    );
    const Deferred = () => <p>{use(pending.promise)}</p>;
    const publicRoute = createRoute({
      getParentRoute: () => root,
      path: "/public",
      loader: () => ({ streamed: pending.promise }),
      component: Page,
    });
    const authenticatedRoute = createRoute({
      getParentRoute: () => root,
      path: "/authenticated",
      beforeLoad: ({ context }) => {
        if (context.session === null) {
          throw redirect({ href: "/auth" });
        }
      },
      loader: () => ({ streamed: pending.promise }),
      component: Page,
    });
    const renderDocument = async () =>
      await createRequestHandler({
        request,
        createRouter: () =>
          createRouter({
            routeTree: root.addChildren([publicRoute, authenticatedRoute]),
            // Only the session boundary is a fixture; Router owns loading,
            // dehydration, script generation and stream transformation.
            context: {
              session: request.headers
                .get("cookie")
                ?.includes("session=fixture")
                ? "fixture"
                : null,
            },
            isServer: true,
            ssr: getRequestSsrOptions(),
          }),
      })(async ({ router, responseHeaders }) => {
        const rendered = await renderSsrResponse({
          request,
          rendererSignal: request.signal,
          router,
          responseHeaders,
          children: <RouterServer router={router} />,
          reportError: (error) => {
            errors.push(error);
          },
        });
        if (rendered.isErr()) {
          throw rendered.error;
        }
        return rendered.value;
      });
    const response = await serveDocument(request, async () => {
      const rendered = await renderDocument();
      if (!shared) {
        return rendered;
      }
      // A shared document is read whole before it is sent, so the deferred
      // content is released once its fallback has streamed.
      const headers = new Headers(rendered.headers);
      headers.set("Cache-Control", ANONYMOUS_DOCUMENT_CACHE_CONTROL);
      return new Response(
        rendered.body?.pipeThrough(
          onceStreamed(`<p>${PENDING_TEXT}</p>`, () => {
            pending.resolve("Stream completed");
          }),
        ),
        { headers, status: rendered.status },
      );
    });
    expect(response.status).toBe(200);
    const body = response.body;
    if (body === null) {
      throw new TypeError("SSR response body missing");
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let html = "";
    while (!html.includes("<p>Pending</p>")) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      html += decoder.decode(chunk.value, { stream: true });
    }
    expect(html).toContain("<p>Pending</p>");
    pending.resolve("Stream completed");
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      html += decoder.decode(chunk.value, { stream: true });
    }
    html += decoder.decode();
    expect(html).toContain("Stream completed");
    expect(html).toContain("$RC(");
    expect(html).toContain("$_TSR.router=");
    expect(errors).toEqual([]);
    expect(
      await (shared
        ? assertInlineScriptHashes(response, html)
        : assertInlineScriptNonces(response, html)),
    ).toHaveLength(7);
  });
}

// The anonymous catalogue is a document a shared cache may store; a member's
// page is private and keeps the per-response nonce.
for (const [pathname, shared] of [
  ["/tools", true],
  ["/chat/new", false],
] as const) {
  test(`production ${pathname}: every inline SSR script is admitted by the response policy`, async () => {
    const request = new Request(`https://stella.test${pathname}`, {
      headers: {
        accept: "text/html",
        ...(shared
          ? {}
          : {
              cookie: `session=fixture; ${PRESENTATION_PREFS_COOKIE}=${encodeURIComponent(memberPrefs)}`,
            }),
      },
    });
    const errors: unknown[] = [];
    const sessionReads: string[] = [];
    const response = await serveDocument(request, async () => {
      const rendered = await createRequestHandler({
        request,
        createRouter: () => {
          const app = getRouter();
          // Disabled session observers still create an idle cache entry.
          app.options.context.queryClient.getQueryCache().subscribe((event) => {
            if (
              event.type === "updated" &&
              event.action.type === "fetch" &&
              event.query.queryHash === hashKey(sessionOptions.queryKey)
            ) {
              sessionReads.push(event.query.queryHash);
            }
          });
          return app;
        },
      })(async ({ router, responseHeaders }) => {
        expect(router.state.location.pathname).toBe(pathname);
        const result = await renderSsrResponse({
          request,
          rendererSignal: request.signal,
          router,
          responseHeaders,
          children: <RouterServer router={router} />,
          reportError: (error) => {
            errors.push(error);
          },
        });
        if (result.isErr()) {
          throw result.error;
        }
        expect(router.options.scrollRestoration).toBe(false);
        return result.value;
      });
      // The server applies the route's cache class the same way.
      const policy = responseCachePolicy({
        cacheClass: rendered.headers.get(SSR_CACHE_CLASS_HEADER),
        status: rendered.status,
        isHtml: true,
        isAnonymous: shared,
        setsCookie: rendered.headers.has("Set-Cookie"),
        routeCacheControl: rendered.headers.get("Cache-Control"),
      });
      expect(policy.shared).toBe(shared);
      const headers = new Headers(rendered.headers);
      headers.set("Cache-Control", policy.cacheControl);
      return new Response(rendered.body, { headers, status: rendered.status });
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(errors).toEqual([]);
    if (shared) {
      expect(sessionReads).toEqual([]);
      expect(html).toMatch(/<html[^>]+lang="[^"]+"/u);
      expect(html).toMatch(/<html[^>]+data-theme="[^"]+"/u);
    } else {
      expect(html).toMatch(/<html[^>]+lang="cs"/u);
      expect(html).toMatch(/<html[^>]+data-theme="dark"/u);
    }
    expect(html).not.toContain("tsr-scroll-restoration");
    expect(html).toContain("/prepaint-init.js");
    expect(html).toContain("$_TSR.router=");
    await (shared
      ? assertInlineScriptHashes(response, html)
      : assertInlineScriptNonces(response, html));
  });
}
