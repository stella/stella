import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, test } from "bun:test";

Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });

const originalFetch = globalThis.fetch;
const { provisionInVersionOptions, provisionPreviewOptions } =
  await import("@/lib/statutes/provision-preview");

const documentId = "0198e331-e578-7000-8000-0000000002a1";
const anchor = "par_1";
const day = "2026-06-01";

const MOST_OF_ACT = { kind: "most-of-act", anchorId: "act" } as const;

const answerMiss = (
  reason: "document_unavailable" | "unknown_section",
  {
    otherGaps,
    read,
  }: { otherGaps?: (typeof MOST_OF_ACT)[]; read: "document" | "provision" },
) => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json(
        {
          message: "The provision was not read",
          reason,
          basis: {
            read,
            scope: documentId,
            sourceDocument: documentId,
            asOf: null,
            completeness: "partial",
          },
          ...(otherGaps === undefined ? {} : { otherGaps }),
        },
        { status: 404 },
      ),
    { preconnect: () => undefined },
  );
};

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("a provision read in one version", () => {
  test("is absent only when the version was looked in", async () => {
    answerMiss("unknown_section", { read: "provision" });
    expect(
      await client().query(
        provisionInVersionOptions({ anchor, day, documentId }),
      ),
    ).toEqual({ type: "absent", gaps: [] });
  });

  test("is not known to be absent where it may be in what is missing", async () => {
    answerMiss("document_unavailable", {
      otherGaps: [MOST_OF_ACT],
      read: "provision",
    });
    expect(
      await client().query(
        provisionInVersionOptions({ anchor, day, documentId }),
      ),
    ).toEqual({ type: "unknown", gaps: [MOST_OF_ACT] });
  });

  test("fails when the version's structure could not be looked in", async () => {
    answerMiss("document_unavailable", { read: "document" });
    const error = await Promise.allSettled([
      client().query(provisionInVersionOptions({ anchor, day, documentId })),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );
    expect(error).toMatchObject({ status: 404 });
  });

  test("a citation without wording to show stays a value", async () => {
    answerMiss("document_unavailable", { read: "document" });
    expect(
      await client().query(
        provisionPreviewOptions({
          anchor,
          citedAnchor: undefined,
          day,
          documentId,
        }),
      ),
    ).toBeNull();
  });
});
