import { panic } from "better-result";
import type { BunRequest, WebSocketHandler } from "bun";

import {
  chain,
  entryFor,
  indexRoutes,
  type Next,
  type PathRoutes,
} from "@stll/http-wire/routes";

import { createResponseSet } from "@/api/http/context";
import type { HttpServer, RequestContext } from "@/api/http/context";
import { HTTP_FAILURE, HttpFailureError } from "@/api/http/errors";
import { encodeResponseOutput, parseQuery, readBody } from "@/api/http/input";
import type { QueryRecord } from "@/api/http/input";
import { toResponse } from "@/api/http/respond";
import type { AnySchema, Middleware, RouteEntry } from "@/api/http/route";
import { runUnderRouteEffect } from "@/api/http/route-effect-probe";
import { HttpStatusResponse, unwrapStatus } from "@/api/http/status";
import { apiWebSocketHandler } from "@/api/http/websocket";
import type { ApiSocketData } from "@/api/http/websocket";

export type HttpAppOptions = {
  readonly routes: readonly RouteEntry[];
  /** Stages every request passes through, outermost first. */
  readonly middleware: readonly Middleware[];
};

type BunRouteHandler = (
  request: BunRequest,
  server: HttpServer,
) => Promise<Response>;

const isWebRequest = (value: unknown): value is Request =>
  value instanceof Request;

/** Bytes, streams and raw responses are sent as they are, never re-encoded. */
const isRawAnswer = (value: unknown): boolean =>
  value instanceof Response ||
  value instanceof Blob ||
  value instanceof ReadableStream ||
  value instanceof ArrayBuffer ||
  ArrayBuffer.isView(value);

const encodeAnswer = async (
  entry: RouteEntry,
  answer: unknown,
  ctx: RequestContext,
): Promise<Response> => {
  const { value, code } = unwrapStatus(answer);
  if (isRawAnswer(value)) {
    const expected = entry.definition.config.responseMediaType;
    const response = toResponse(answer, ctx.set, expected);
    if (
      expected !== undefined &&
      response.ok &&
      response.headers
        .get("content-type")
        ?.split(";", 1)
        .at(0)
        ?.trim()
        .toLowerCase() !== expected
    ) {
      await response.body?.cancel();
      throw new HttpFailureError(HTTP_FAILURE.invalidResponse);
    }
    return response;
  }
  const schema: AnySchema | undefined =
    entry.definition.config.response?.[code ?? ctx.set.status ?? 200];
  if (schema === undefined) {
    return toResponse(answer, ctx.set);
  }
  const encoded = await encodeResponseOutput(schema, value);
  return toResponse(
    code === undefined ? encoded : new HttpStatusResponse(code, encoded),
    ctx.set,
  );
};

const withoutBody = (response: Response): Response =>
  new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
  });

/**
 * Keep-alive idle timeout in seconds: longer than the load balancer's 60 s
 * idle timeout (Bun defaults to 10 s). The balancer may reuse an idle backend
 * connection any time before its own timeout expires, so the server must
 * never close first: a request written onto a connection the server is
 * closing is lost in flight and the client hangs with no response and no
 * server-side log line. The SSE keep-alive heartbeat (20 s) stays well inside
 * this window, and so does a public read's 30 s statement timeout.
 */
const HTTP_IDLE_TIMEOUT_S = 75;

export type HttpApp = {
  /** Every mounted route, for tooling and censuses. */
  readonly routes: readonly RouteEntry[];
  /**
   * Everything `Bun.serve` needs but the address, so production and test
   * servers share one connection policy. `routes` holds one handler per path
   * and dispatches methods; `fetch` answers paths no route serves.
   */
  readonly serveOptions: {
    readonly routes: Readonly<Record<string, BunRouteHandler>>;
    readonly fetch: (request: Request, server: HttpServer) => Promise<Response>;
    readonly idleTimeout: number;
    /** Hands every upgraded socket's events to the session it carries. */
    readonly websocket: WebSocketHandler<ApiSocketData>;
  };
};

export const createHttpApp = ({
  routes,
  middleware,
}: HttpAppOptions): HttpApp => {
  const index = indexRoutes(routes);

  const routeChains = new Map<RouteEntry, Next<RequestContext>>(
    routes.map((entry) => [
      entry,
      chain(
        entry.middleware,
        async (inner) =>
          // The finished response, so a test probe can tell a route that
          // answered from one that failed.
          await runUnderRouteEffect(
            {
              method: entry.method,
              path: entry.path,
              effect: entry.definition.config.effect,
            },
            async () => {
              const answer = await entry.definition.run({
                ctx: inner,
                route: entry.path,
                readBody: async () =>
                  await readBody(
                    inner.request,
                    entry.definition.config.bodyMode ?? "auto",
                  ),
              });
              return await encodeAnswer(entry, answer, inner);
            },
          ),
      ),
    ]),
  );

  const pipeline = chain(middleware, async (inner) => {
    const matched =
      inner.route === undefined ? undefined : index.get(inner.route);
    if (matched === undefined) {
      throw new HttpFailureError(HTTP_FAILURE.notFound);
    }
    const routeChain =
      inner.routeEntry === undefined
        ? undefined
        : routeChains.get(inner.routeEntry);
    if (routeChain === undefined) {
      throw new HttpFailureError(HTTP_FAILURE.methodNotAllowed, {
        allow: [...matched.byMethod.keys()],
      });
    }
    return await routeChain(inner);
  });

  const handle = async (
    request: Request,
    server: HttpServer,
    matched: PathRoutes<RouteEntry> | undefined,
    params: Readonly<Record<string, string>>,
  ): Promise<Response> => {
    const url = new URL(request.url);
    const routeEntry = entryFor(matched, request.method);
    // Read on first use: most answers (a preflight, a refusal, a route with
    // no query) never look at it.
    let query: QueryRecord | undefined;
    const ctx: RequestContext = {
      request,
      server,
      path: url.pathname,
      route: matched?.pattern,
      routeEntry,
      params,
      get query() {
        query ??= parseQuery(url);
        return query;
      },
      set: createResponseSet(),
    };
    const response = await pipeline(ctx);
    return request.method === "HEAD" ? withoutBody(response) : response;
  };

  const bunRoutes = Object.fromEntries(
    [...index].flatMap(([pattern, pathRoutes]) => {
      const handler: BunRouteHandler = async (request, server) => {
        // A route request is a `Request` at run time. bun-types declares its
        // `clone()` apart from the web one, so a guard (not `instanceof`,
        // which trusts the declared heritage) narrows it to what the
        // pipeline reads.
        if (!isWebRequest(request)) {
          return panic("Bun.serve handed a route a non-Request value");
        }
        return await handle(request, server, pathRoutes, request.params);
      };
      const mounts: [string, BunRouteHandler][] = [[pattern, handler]];
      // A trailing slash names the same resource.
      const slashed = `${pattern}/`;
      if (
        pattern !== "/" &&
        !pattern.endsWith("/") &&
        !pattern.endsWith("*") &&
        !index.has(slashed)
      ) {
        mounts.push([slashed, handler]);
      }
      return mounts;
    }),
  );

  return {
    routes,
    serveOptions: {
      routes: bunRoutes,
      fetch: async (request, server) =>
        await handle(request, server, undefined, {}),
      idleTimeout: HTTP_IDLE_TIMEOUT_S,
      websocket: apiWebSocketHandler,
    },
  };
};
