import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { waitFor } from "@stll/test-kit";

import { corpusFreeTextClause } from "@/api/lib/legal-search/corpus-query";
import { resolveExpandedCorpusQuery } from "@/api/lib/legal-search/expansion";
import {
  requestOriginAttributes,
  withExceptionScope,
} from "@/api/lib/observability/exception-scope";
import { logger } from "@/api/lib/observability/logger";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

// One process per file: no warm-up runs here, so the first search finds the
// Czech dictionary due, and the store holds none, so the refresh it starts
// reports the dictionary unavailable from inside the refresh.
const storage = startFakeS3();
const reported: ReturnType<typeof requestOriginAttributes>[] = [];
beforeEach(() => {
  spyOn(logger, "warn").mockImplementation((_message, attributes) => {
    if (
      attributes !== undefined &&
      "language" in attributes &&
      attributes["language"] === "cs"
    ) {
      reported.push(requestOriginAttributes());
    }
  });
});
afterEach(() => {
  mock.restore();
});
afterAll(() => {
  storage.stop();
});

test("a refresh a request made due reports under no request's route or handler", async () => {
  const triggering = withExceptionScope(
    { type: "request", method: "GET", routeTemplate: "/case-law/search" },
    () =>
      withExceptionScope(
        { type: "handler", handlerId: "case-law.search" },
        () => {
          resolveExpandedCorpusQuery({
            build: (expand) => corpusFreeTextClause("nájemné", { expand }),
            jurisdiction: "CZE",
            mode: "on",
            text: "nájemné",
          });
          return requestOriginAttributes();
        },
      ),
  );
  expect(triggering).toMatchObject({
    "http.route": "/case-law/search",
    "handler.id": "case-law.search",
  });

  const [refresh] = await waitFor(
    () => (reported.length > 0 ? reported : undefined),
    { description: "the refresh reports the missing dictionary" },
  );
  expect(refresh).toEqual({
    "http.method": "none",
    "http.route": "unmounted",
    "handler.id": "none",
  });
});
