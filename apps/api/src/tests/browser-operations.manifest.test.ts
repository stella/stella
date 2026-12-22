import { expect, test } from "bun:test";
import { ok } from "node:assert/strict";

import { safeHandlerErrorResponseSchemas } from "@stll/api-contract/handler-refusal";
import {
  liveBrowserOperations,
  liveBrowserResponseContract,
} from "@stll/api-contract/live-browser-operations";
import { bindBrowserOperations } from "@stll/api-contract/operations";

import {
  browserBindings,
  browserResponseContract,
} from "@/api/tests/helpers/browser-operations";

// The release type fixture covers payloads. This records the transport choices
// erased by TypeScript, including the media selected when no format is sent.
test("browser transport manifest tracks the bound operations", () => {
  const shared = Object.keys(safeHandlerErrorResponseSchemas(true)).map(Number);
  const routes = bindBrowserOperations(browserBindings).map((operation) => {
    const { method, path: routeTemplate, wire } = operation;
    const key = `${method} ${routeTemplate}`;
    const variants =
      "reader" in operation && "variants" in operation.reader
        ? operation.reader.variants
        : [];
    const responses = Object.keys(wire)
      .map(Number)
      .flatMap((status) => {
        expect(shared, key).not.toContain(status);
        return [{}, ...variants].map((params) => {
          const query = new URLSearchParams(params);
          const answer = browserResponseContract({
            method,
            routeTemplate,
            status,
            query,
          });
          ok(answer.type === "allowed", key);
          return {
            status,
            query: query.toString(),
            media: answer.mediaTypes.toSorted(),
          };
        });
      });
    expect(responses.length, key).toBeGreaterThan(0);
    return {
      key,
      enrollment: liveBrowserOperations.some((live) => live === operation)
        ? "live"
        : "pilot",
      params:
        "params" in operation
          ? Object.keys(operation.params.entries).toSorted()
          : [],
      query:
        "query" in operation
          ? Object.keys(operation.query.entries).toSorted()
          : [],
      responses,
    };
  });
  expect({
    shared,
    routes: routes.toSorted((a, b) => {
      if (a.key === b.key) {
        return 0;
      }
      return a.key < b.key ? -1 : 1;
    }),
  }).toMatchSnapshot();
});

test("every live method comes from the tested registry", () => {
  const operations = bindBrowserOperations(browserBindings);
  for (const live of liveBrowserOperations) {
    expect(operations).toContain(live);
  }
  for (const operation of operations) {
    for (const status of [
      200,
      ...Object.keys(safeHandlerErrorResponseSchemas(true)).map(Number),
      418,
    ]) {
      const request = {
        method: operation.method,
        routeTemplate: operation.path,
        query: new URLSearchParams(),
        status,
      };
      const answer = liveBrowserResponseContract(request);
      if (liveBrowserOperations.some((live) => live === operation)) {
        expect(answer).toEqual(browserResponseContract(request));
      } else {
        expect(answer).toBeUndefined();
      }
    }
  }
});
