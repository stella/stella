import { createElement } from "react";

import {
  defineHandlerCallback,
  getSsrStatus,
} from "@tanstack/react-router/ssr/server";
import { createStartHandler, StartServer } from "@tanstack/react-start/server";
import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { panic } from "better-result";

import { isAnonymousRequest } from "@/anonymous-request";
import { env } from "@/env";
import { loadServerDocumentPresentation } from "@/i18n/document-presentation";
import { withRequestI18n } from "@/i18n/request-i18n.server";
import { readRequestPresentationPrefs } from "@/lib/account/presentation-prefs/server";
import { getAnalytics } from "@/lib/analytics/provider";
import {
  browserApiBaseUrl,
  browserApiOrigin,
  externalApiOrigin,
} from "@/lib/api-origins";
import { frameSandboxUrls } from "@/lib/api-url";
import { isSearchUnavailableError } from "@/lib/public-law-api";
import { compressResponse } from "@/response-compression";
import { rootRedirect, rootRedirectPolicyFor } from "@/root-redirect";
import type { RootRedirectPolicy } from "@/root-redirect";
import {
  DEGRADED_DOCUMENT_CACHE_CONTROL,
  responseCachePolicy,
  SSR_CACHE_CLASS_HEADER,
} from "@/route-response-policy";
import { withContentSecurityPolicy } from "@/security/content-security-policy.server";
import type { HoldRenderWork, SsrAdmission } from "@/ssr-admission";
import {
  reportSharedRenderRefusal,
  ssrAdmission,
} from "@/ssr-admission.server";
import {
  createSsrErrorReporter,
  createSsrRouteFailureReporter,
} from "@/ssr-error-reporter";
import { endRouterReadsWith } from "@/ssr-read-lifetime";
import { renderSsrResponse } from "@/ssr-renderer";
import { isServerRenderRequest, isSsrDocumentRequest } from "@/ssr-request";
import {
  applyDocumentStatus,
  documentStatus,
  markRetryableDocumentFailure,
} from "@/ssr-response-status";
import { fetchBoundedSsrResponse } from "@/ssr-response-stream";
import { createSingleFlight } from "@/ssr-single-flight";
import type { SingleFlight } from "@/ssr-single-flight";

// @stll/anonymize-wasm's native pipeline (2.0+) runs on a
// wasm32-wasip1-threads binding (shared memory), which browsers only
// instantiate in a cross-origin-isolated context (SharedArrayBuffer
// available). Mirror the dev server's cross-origin isolation headers
// (apps/web/vite.config.ts) here so the requirement also holds in
// production. "credentialless" (rather than "require-corp") avoids
// needing a Cross-Origin-Resource-Policy header on every cross-origin
// asset/image/font the app already loads.
const CROSS_ORIGIN_ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
} as const;

const reportSsrError = createSsrErrorReporter({
  captureError: (error) =>
    getAnalytics().captureError(error, {
      fingerprintKey: "server:failure",
      scope: { type: "handler", handlerId: "server:failure" },
    }),
  writeDiagnostic: (line) => {
    process.stderr.write(line);
  },
});

const reportSsrRouteFailure = createSsrRouteFailureReporter({
  writeDiagnostic: (line) => {
    process.stderr.write(line);
  },
});

// Work outside a render needs no slot, so nothing holds it.
const holdNothing: HoldRenderWork = async (work) => await work;

/** Pages a signed email link opens: their address never leaves as a referrer. */
const TOKEN_LINK_PAGES: ReadonlySet<string> = new Set([
  "/invoice-link",
  "/unsubscribe",
]);

type PageRender = {
  type: "render";
  hold: HoldRenderWork;
  startRendering: () => void;
};

/**
 * What `serveRequest` answers with: a page from the start handler, rendered
 * while holding its admission slot, or a redirect decided before rendering.
 */
type ServedResponse = PageRender | { type: "redirect"; response: Response };

/**
 * The server's request handler around a render admission. Every page render
 * takes a slot first: the start handler renders a page for any GET that
 * reaches it, so the gate sits before both branches of `serveRequest`. A
 * redirect answered before rendering needs no slot.
 */
export const createServerFetch =
  (
    admission: SsrAdmission,
    flights: SingleFlight,
    rootRedirectPolicy: RootRedirectPolicy,
  ) =>
  async (request: Request): Promise<Response> => {
    const redirect = rootRedirect(request, rootRedirectPolicy);
    if (redirect !== null) {
      return await serveRequest(request, {
        type: "redirect",
        response: redirect,
      });
    }
    const response = isServerRenderRequest(request)
      ? // Identical anonymous public documents share one admitted render.
        await flights.serve(
          request,
          async (admitted) =>
            await admission.admit(
              admitted,
              async (hold, startRendering) =>
                await serveRequest(admitted, {
                  type: "render",
                  hold,
                  startRendering,
                }),
            ),
        )
      : await serveRequest(request, {
          type: "render",
          hold: holdNothing,
          startRendering: () => undefined,
        });
    // Encoded per viewer after the flight: a shared render keeps one copy of
    // its bytes, and its key leaves `Accept-Encoding` out.
    return compressResponse(request, response);
  };

export default createServerEntry({
  fetch: createServerFetch(
    ssrAdmission,
    createSingleFlight({
      now: () => performance.now(),
      onRefused: reportSharedRenderRefusal,
    }),
    rootRedirectPolicyFor({
      serverBuild: import.meta.env.DEV ? "development" : "production",
      browserApi: browserApiOrigin(),
    }),
  ),
});

const servedResponse = async (
  served: ServedResponse,
  fetchPageResponse: (render: PageRender) => Promise<Response>,
): Promise<Response> => {
  switch (served.type) {
    case "render":
      return await fetchPageResponse(served);
    case "redirect":
      return served.response;
    default:
      served satisfies never;
      return panic(`Unhandled served response: ${String(served)}`);
  }
};

const serveRequest = async (request: Request, served: ServedResponse) =>
  await withRequestI18n(
    async () =>
      await withContentSecurityPolicy({
        environment: {
          apiBase: externalApiOrigin(),
          browserApiBase: browserApiBaseUrl(),
          collabUrl: env.VITE_COLLAB_URL,
          desktopBridgePort: env.VITE_DESKTOP_BRIDGE_PORT,
          documentsBucket: env.VITE_DOCUMENTS_BUCKET,
          documentsEndpoint: env.VITE_DOCUMENTS_ENDPOINT,
          posthogHost: env.VITE_POSTHOG_HOST,
          sandboxUrls: frameSandboxUrls(),
        },
        fetchResponse: async () => {
          const cachePolicy = (headers: Headers, upstreamStatus: number) =>
            responseCachePolicy({
              cacheClass: headers.get(SSR_CACHE_CLASS_HEADER),
              status: documentStatus(headers, upstreamStatus).status,
              isHtml:
                headers
                  .get("Content-Type")
                  ?.split(";")
                  .at(0)
                  ?.trim()
                  .toLowerCase() === "text/html",
              isAnonymous: isAnonymousRequest(request),
              setsCookie: headers.has("Set-Cookie"),
              routeCacheControl: headers.get("Cache-Control"),
            });
          // A document that may reach another viewer, from a shared cache or
          // by waiting for this render, must never end as a complete transfer
          // after the deadline cut its render short.
          const deadlineEnding = (rendered: Response) => {
            const { cacheControl, shared } = cachePolicy(
              rendered.headers,
              rendered.status,
            );
            return shared || cacheControl === DEGRADED_DOCUMENT_CACHE_CONTROL
              ? ("error" as const)
              : ("close" as const);
          };
          const fetchPageResponse = async ({
            hold,
            startRendering,
          }: PageRender): Promise<Response> => {
            if (isSsrDocumentRequest(request)) {
              // Set once the start handler has matched the request.
              let readMatches = (): Parameters<typeof reportSsrError>[1] => [];
              const reportError = (error: unknown) =>
                reportSsrError(error, readMatches());
              return await fetchBoundedSsrResponse({
                request,
                // The slot outlives an early answer: a request cut short
                // by its viewer or the deadline keeps it until the start
                // handler behind it has settled. The router stops waiting
                // for its loaders when the request aborts; their reads end
                // with the request through the web API client.
                fetchResponse: async (renderRequest, rendererSignal) =>
                  await hold(
                    Promise.resolve(
                      createStartHandler(
                        defineHandlerCallback(
                          async ({ router, responseHeaders }) => {
                            readMatches = () => router.state.matches;
                            // A client-only route can opt in to request-local
                            // labels before its root loader runs in the browser.
                            if (
                              router.state.matches.at(-1)?.staticData
                                .pendingText === "request-locale"
                            ) {
                              await loadServerDocumentPresentation(
                                readRequestPresentationPrefs(),
                              );
                            }
                            markRetryableDocumentFailure({
                              errors: router.state.matches.flatMap((match) =>
                                match.status === "error" ? [match.error] : [],
                              ),
                              headers: responseHeaders,
                              isRetryable: isSearchUnavailableError,
                              routerStatus: getSsrStatus(router),
                            });
                            // Reads a component starts while streaming stop at
                            // the render deadline, as the loaders' stop with
                            // the request.
                            endRouterReadsWith(router, rendererSignal);
                            startRendering();
                            const rendered = await renderSsrResponse({
                              request: renderRequest,
                              rendererSignal,
                              router,
                              responseHeaders,
                              children: createElement(StartServer, { router }),
                              reportError,
                            });
                            if (rendered.isErr()) {
                              throw rendered.error;
                            }
                            // A loader failure renders the error component with a
                            // 500 instead of throwing, so it is reported here, by the
                            // status the document is sent with.
                            reportSsrRouteFailure({
                              matches: router.state.matches,
                              ...documentStatus(
                                responseHeaders,
                                getSsrStatus(router),
                              ),
                            });
                            return rendered.value;
                          },
                        ),
                      )(renderRequest),
                    ),
                  ),
                reportError,
                deadlineEnding,
              });
            }
            if (isServerRenderRequest(request)) {
              // A page asked for without HTML is rendered by the default
              // start handler; it gets the same lifetime, so its reads end
              // with it and its slot returns.
              return await fetchBoundedSsrResponse({
                request,
                fetchResponse: async (renderRequest) =>
                  await hold(Promise.resolve(handler.fetch(renderRequest))),
                // The default start handler keeps its router to itself.
                reportError: (error) => reportSsrError(error, []),
                deadlineEnding,
              });
            }
            return await handler.fetch(request);
          };
          const response = await servedResponse(served, fetchPageResponse);
          const headers = new Headers(response.headers);
          if (TOKEN_LINK_PAGES.has(new URL(request.url).pathname)) {
            headers.set("Referrer-Policy", "no-referrer");
          }
          for (const [name, value] of Object.entries(
            CROSS_ORIGIN_ISOLATION_HEADERS,
          )) {
            headers.set(name, value);
          }
          const policy = cachePolicy(headers, response.status);
          // A route that rendered a degraded page names the status it wants; the
          // marker is consumed here so only the status crosses the wire.
          const status = applyDocumentStatus(headers, response.status);
          headers.delete(SSR_CACHE_CLASS_HEADER);
          headers.set("Cache-Control", policy.cacheControl);
          if (policy.vary !== null) {
            headers.append("Vary", policy.vary);
          }
          if (!policy.indexable) {
            headers.set("X-Robots-Tag", "noindex");
          }

          return new Response(response.body, {
            headers,
            status,
            ...(status === response.status && {
              statusText: response.statusText,
            }),
          });
        },
      }),
  );
