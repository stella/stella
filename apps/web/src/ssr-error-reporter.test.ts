import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { APIError } from "@/lib/errors/api";
import {
  createSsrErrorReporter,
  createSsrRouteFailureReporter,
  describeSsrRouteFailure,
} from "@/ssr-error-reporter";

test("SSR diagnostics precede analytics and survive analytics failures", () => {
  const diagnostics: string[] = [];
  const captured: unknown[] = [];
  const renderFailure = new TypeError("Sensitive renderer message");
  const analyticsFailure = new RangeError("Sensitive telemetry message");
  const report = createSsrErrorReporter({
    writeDiagnostic: (line) => {
      diagnostics.push(line);
    },
    captureError: (error) => {
      expect(diagnostics).toHaveLength(1);
      captured.push(error);
      throw analyticsFailure;
    },
  });
  report(renderFailure, [
    { routeId: "__root__" },
    { routeId: "/law/$country/" },
  ]);
  expect(captured).toEqual([renderFailure]);
  const origin = expect.arrayContaining([
    expect.stringContaining("ssr-error-reporter.test.ts:"),
  ]);
  expect(diagnostics.map((line) => JSON.parse(line) as unknown)).toEqual([
    {
      severity: "ERROR",
      message: "ssr.response_failed",
      route: "/law/$country/",
      error: "TypeError",
      origin,
    },
    {
      severity: "ERROR",
      message: "ssr.telemetry_failed",
      route: "/law/$country/",
      error: "RangeError",
      origin,
    },
  ]);
  expect(diagnostics.join("")).not.toContain("Sensitive");
});

test("a wrapped failure names its cause without either message", () => {
  const diagnostics: string[] = [];
  const cause = new RangeError("Sensitive cause");
  createSsrErrorReporter({
    writeDiagnostic: (line) => {
      diagnostics.push(line);
    },
    captureError: () => undefined,
  })(new TypeError("Sensitive wrapper", { cause }), [{ routeId: "/law" }]);
  expect(diagnostics.map((line) => JSON.parse(line) as unknown)).toEqual([
    expect.objectContaining({
      route: "/law",
      error: "TypeError",
      cause: "RangeError",
    }),
  ]);
  expect(diagnostics.join("")).not.toContain("Sensitive");
});

test("a failure before the router matched, thrown without a stack, is still reported", () => {
  const diagnostics: string[] = [];
  createSsrErrorReporter({
    writeDiagnostic: (line) => {
      diagnostics.push(line);
    },
    captureError: () => undefined,
  })("Sensitive reason", []);
  expect(diagnostics.map((line) => JSON.parse(line) as unknown)).toEqual([
    {
      severity: "ERROR",
      message: "ssr.response_failed",
      route: "unknown",
      error: "string",
      origin: [],
    },
  ]);
});

const MAX_LINE_LENGTH = 1200;

// Each secret is unique text no code path of its own could write.
const secret = fc.stringMatching(/^[a-z0-9]{12}$/u).map((id) => `secret${id}`);
const freeText = fc
  .array(
    fc.oneof(
      secret.map((id) => ({ id, text: `Bearer ${id}` })),
      secret.map((id) => ({ id, text: `https://${id}.test/${id}?q=${id}` })),
      secret.map((id) => ({ id, text: `jane@${id}.test` })),
      secret.map((id) => ({
        id,
        text: `\n    at Jane ${id} (/srv/${id}/${id}.js:1:1)`,
      })),
      secret.map((id) => ({
        id,
        text: `\n    at ${id} (https://${id}.test/${id}/${id}.js:1:1)\n`,
      })),
    ),
    { minLength: 1, maxLength: 40 },
  )
  .map((parts) => ({
    ids: parts.map(({ id }) => id),
    text: parts.map(({ text }) => text).join(" "),
  }));

const responseFailureLine = (error: unknown): string => {
  const lines: string[] = [];
  createSsrErrorReporter({
    writeDiagnostic: (line) => {
      lines.push(line);
    },
    captureError: () => undefined,
  })(error, [{ routeId: "/law" }]);
  return lines.join("");
};

test("no free text of a failure reaches its diagnostic line", async () => {
  await assertProperty(
    "no free text of a failure reaches its diagnostic line",
    fc.property(
      fc.record({
        message: freeText,
        name: freeText,
        wrapperMessage: freeText,
        wrapperName: freeText,
        functionName: freeText,
      }),
      (texts) => {
        const { [texts.functionName.text]: fail } = {
          [texts.functionName.text]: () => new Error(texts.message.text),
        };
        const failure = Object.assign(fail?.() ?? new Error("unreachable"), {
          name: texts.name.text,
        });
        const wrapper = Object.assign(
          new Error(texts.wrapperMessage.text, { cause: failure }),
          { name: texts.wrapperName.text },
        );
        for (const line of [failure, wrapper].map(responseFailureLine)) {
          expect(line).toContain("ssr.response_failed");
          expect(line.length).toBeLessThanOrEqual(MAX_LINE_LENGTH);
          for (const { ids } of Object.values(texts)) {
            expect(ids.filter((id) => line.includes(id))).toEqual([]);
          }
        }
      },
    ),
  );
});

test("a web address in a frame keeps only its file name", () => {
  const failure = new TypeError("Sensitive");
  failure.stack = [
    "TypeError: Sensitive",
    "    at load (https://internal.test/users/jane/doc.js:3:4)",
  ].join("\n");
  expect(JSON.parse(responseFailureLine(failure))).toEqual(
    expect.objectContaining({ origin: ["at load (doc.js:3:4)"] }),
  );
});

const CASE_ROUTE = "/law/$country/cases/$court/$slug";

const routeFailureLines = (
  options: Parameters<ReturnType<typeof createSsrRouteFailureReporter>>[0],
) => {
  const diagnostics: string[] = [];
  createSsrRouteFailureReporter({
    writeDiagnostic: (line) => {
      diagnostics.push(line);
    },
  })(options);
  return diagnostics;
};

test("a document rendered as a loader failure leaves one structured line", () => {
  // An API read the edge refused before it reached the API: the loader
  // throws and the router renders the error page with a 500, no exception.
  const refused = new APIError({
    message: "Sensitive upstream message",
    status: 403,
  });
  const diagnostics = routeFailureLines({
    source: "router",
    matches: [
      { routeId: "__root__", status: "success" },
      { routeId: CASE_ROUTE, status: "error", error: refused },
    ],
    status: 500,
  });

  expect(diagnostics.map((line) => JSON.parse(line) as unknown)).toEqual([
    {
      severity: "ERROR",
      message: "ssr.route_failed",
      route: CASE_ROUTE,
      status: 500,
      error: "ApiError",
      upstreamStatus: 403,
    },
  ]);
  expect(diagnostics.join("")).not.toContain("Sensitive");
});

test("a transport failure names how the read failed", () => {
  const timedOut = new APIError({
    message: "Request timed out",
    status: 0,
    transportKind: "timeout",
  });

  expect(
    describeSsrRouteFailure({
      source: "router",
      matches: [{ routeId: CASE_ROUTE, status: "error", error: timedOut }],
      status: 500,
    }),
  ).toEqual({
    severity: "ERROR",
    message: "ssr.route_failed",
    route: CASE_ROUTE,
    status: 500,
    error: "ApiError",
    upstreamStatus: 0,
    upstreamTransport: "timeout",
  });
});

test("only string route identifiers enter diagnostics", () => {
  for (const status of ["success", "error"]) {
    expect(
      describeSsrRouteFailure({
        source: "router",
        matches: [{ routeId: { path: "unrelated" }, status }],
        status: 503,
      })?.route,
    ).toBe("unknown");
  }
});

test("a route requesting a server error without a failed match leaves one warning", () => {
  const lines = routeFailureLines({
    source: "header",
    matches: [{ routeId: CASE_ROUTE, status: "success" }],
    status: 502,
  });
  expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
    {
      severity: "WARNING",
      message: "ssr.route_degraded",
      route: CASE_ROUTE,
      status: 502,
    },
  ]);
});

test("a server-error document without a failed match is still reported", () => {
  expect(
    describeSsrRouteFailure({
      source: "router",
      matches: [{ routeId: CASE_ROUTE, status: "success" }],
      status: 503,
    }),
  ).toEqual({
    severity: "ERROR",
    message: "ssr.route_failed",
    route: CASE_ROUTE,
    status: 503,
    error: "UnknownError",
  });
});

test("successful, missing and redirected documents leave no line", () => {
  for (const status of [200, 307, 404]) {
    expect(
      routeFailureLines({
        source: "router",
        matches: [{ routeId: CASE_ROUTE, status: "notFound" }],
        status,
      }),
    ).toEqual([]);
  }
});
