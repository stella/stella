import { expect, test } from "bun:test";

import { DOCUMENT_ANSWER } from "@/document-answer";
import { isPublicCrawlPath } from "@/public-crawl-policy";
import type { PublicCrawlOptions } from "@/public-crawl-policy";
import type { CacheClass } from "@/route-response-policy";
import {
  ANONYMOUS_DOCUMENT_CACHE_CONTROL,
  CACHE_CLASS_POLICIES,
  DEGRADED_DOCUMENT_CACHE_CONTROL,
  documentResponsePolicyHeaders,
  PRIVATE_CACHE_CONTROL,
  PUBLIC_PAGE_ANSWER_SOURCES,
  responseCachePolicy,
  ROUTE_CACHE_CLASSES,
  SSR_CACHE_CLASS_HEADER,
} from "@/route-response-policy";

const crawl = {
  publicKnowledgeCrawlAllowed: true,
  publicLawCrawlAllowed: true,
} as const satisfies PublicCrawlOptions;

test("each declared route applies its document policy", () => {
  for (const [fullPath, cacheClass] of Object.entries(ROUTE_CACHE_CLASSES)) {
    const pathname = fullPath.replace(/\/$/u, "");
    const headers = documentResponsePolicyHeaders({
      match: {
        fullPath,
        pathname,
        status: "success",
        ssr: true,
        loaderData: { documentAnswer: DOCUMENT_ANSWER.complete },
      },
      crawl,
    });
    expect(headers[SSR_CACHE_CLASS_HEADER]).toBe(
      cacheClass === "public-indexable" && isPublicCrawlPath(pathname, crawl)
        ? "public-indexable"
        : "private-no-store",
    );
    for (const status of ["pending", "error", "notFound"]) {
      expect(
        documentResponsePolicyHeaders({
          match: { fullPath, pathname, status, ssr: true },
          crawl,
        })[SSR_CACHE_CLASS_HEADER],
      ).toBe("private-no-store");
    }
    expect(
      documentResponsePolicyHeaders({
        match: { fullPath, pathname, status: "success", ssr: false },
        crawl,
      })[SSR_CACHE_CLASS_HEADER],
    ).toBe("private-no-store");
  }
  expect(
    documentResponsePolicyHeaders({ match: undefined, crawl })[
      SSR_CACHE_CLASS_HEADER
    ],
  ).toBe("private-no-store");
});

test("every public page says how it answers a failed read, and one drawn without its content is never stored", () => {
  const publicPages = Object.entries(ROUTE_CACHE_CLASSES).flatMap(
    ([fullPath, cacheClass]) =>
      cacheClass === "public-indexable" ? [fullPath] : [],
  );
  expect(Object.keys(PUBLIC_PAGE_ANSWER_SOURCES).toSorted()).toEqual(
    publicPages.toSorted(),
  );

  const statedInLoaderData = Object.entries(PUBLIC_PAGE_ANSWER_SOURCES).flatMap(
    ([fullPath, source]) => (source === "loader-data" ? [fullPath] : []),
  );
  expect(statedInLoaderData).toEqual([
    "/law/",
    "/law/$country/cases/$court/$slug",
    "/law/$country/cases/$court/$language/$slug",
    "/knowledge/tools/$entry",
  ]);
  for (const fullPath of statedInLoaderData) {
    // A country and a tool whose pages are public, so open to crawlers.
    const pathname = fullPath
      .replace("$country", "cze")
      .replace("$entry", "contract-review-anthropic")
      .replace(/\/$/u, "");
    const classOf = (loaderData: unknown) =>
      documentResponsePolicyHeaders({
        match: { fullPath, pathname, status: "success", ssr: true, loaderData },
        crawl,
      })[SSR_CACHE_CLASS_HEADER];
    expect(
      classOf({ documentAnswer: DOCUMENT_ANSWER.complete }),
      fullPath,
    ).toBe("public-indexable");
    // A loader that states nothing is treated as degraded.
    for (const loaderData of [
      { documentAnswer: DOCUMENT_ANSWER.degraded },
      {},
      undefined,
    ]) {
      expect(classOf(loaderData), fullPath).toBe("public-degraded");
    }
  }
});

test("a degraded public document is stored by nobody and keeps its page's indexing", () => {
  const policyOf = (viewer: { isAnonymous: boolean; setsCookie: boolean }) =>
    responseCachePolicy({
      cacheClass: "public-degraded",
      status: 200,
      isHtml: true,
      routeCacheControl: "public, max-age=300",
      ...viewer,
    });
  const unstored = { shared: false, vary: null, indexable: true };
  expect(policyOf({ isAnonymous: true, setsCookie: false })).toEqual({
    ...unstored,
    cacheControl: DEGRADED_DOCUMENT_CACHE_CONTROL,
  });
  for (const viewer of [
    { isAnonymous: false, setsCookie: false },
    { isAnonymous: true, setsCookie: true },
  ]) {
    expect(policyOf(viewer)).toEqual({
      ...unstored,
      cacheControl: PRIVATE_CACHE_CONTROL,
    });
  }
});

test("published catalogue documents require indexing permission", () => {
  for (const publicKnowledgeCrawlAllowed of [false, true]) {
    for (const [pathname, fullPath] of [
      ["/knowledge/tools/catalogue", "/knowledge/tools/catalogue"],
      ["/knowledge/tools/contract-review-anthropic", "/knowledge/tools/$entry"],
      ["/knowledge/tools/contribute", "/knowledge/tools/contribute"],
    ] as const) {
      expect(
        documentResponsePolicyHeaders({
          match: {
            fullPath,
            pathname,
            status: "success",
            ssr: true,
            loaderData: { documentAnswer: DOCUMENT_ANSWER.complete },
          },
          crawl: { ...crawl, publicKnowledgeCrawlAllowed },
        })[SSR_CACHE_CLASS_HEADER],
      ).toBe(
        publicKnowledgeCrawlAllowed ? "public-indexable" : "private-no-store",
      );
    }
  }
});

test("an organization's Knowledge pages stay private beside their public catalogues", () => {
  const cases = [
    ["/knowledge/templates", "/knowledge/templates", "private-no-store"],
    ["/knowledge/playbooks", "/knowledge/playbooks", "private-no-store"],
    ["/knowledge/tools", "/knowledge/tools", "private-no-store"],
    [
      "/knowledge/tools/skills/$skillId",
      "/knowledge/tools/skills/11111111-1111-4111-8111-111111111111",
      "private-no-store",
    ],
    [
      "/knowledge/templates/catalogue/",
      "/knowledge/templates/catalogue",
      "public-indexable",
    ],
    [
      "/knowledge/playbooks/catalogue",
      "/knowledge/playbooks/catalogue",
      "public-indexable",
    ],
    [
      "/knowledge/tools/catalogue",
      "/knowledge/tools/catalogue",
      "public-indexable",
    ],
    ["/knowledge/tools/$entry", "/knowledge/tools/ares", "public-indexable"],
  ] as const satisfies readonly (readonly [
    keyof typeof ROUTE_CACHE_CLASSES,
    string,
    string,
  ])[];
  for (const [fullPath, pathname, expected] of cases) {
    expect(ROUTE_CACHE_CLASSES[fullPath]).toBe(expected);
    expect(
      documentResponsePolicyHeaders({
        match: {
          fullPath,
          pathname,
          status: "success",
          ssr: true,
          loaderData: { documentAnswer: DOCUMENT_ANSWER.complete },
        },
        crawl,
      })[SSR_CACHE_CLASS_HEADER],
    ).toBe(expected);
  }
});

test("handoff confirmation always uses a private document with no referrer", () => {
  for (const status of ["success", "pending", "error"]) {
    expect(
      documentResponsePolicyHeaders({
        match: {
          fullPath: "/auth/handoff",
          pathname: "/auth/handoff",
          status,
          ssr: false,
        },
        crawl,
      }),
    ).toEqual({
      [SSR_CACHE_CLASS_HEADER]: "private-no-store",
      "Referrer-Policy": "no-referrer",
    });
  }
});

const documentCacheControl = (
  cacheClass: CacheClass,
  {
    isAnonymous = true,
    status = 200,
    setsCookie = false,
  }: { isAnonymous?: boolean; status?: number; setsCookie?: boolean } = {},
) =>
  responseCachePolicy({
    cacheClass,
    status,
    isHtml: true,
    isAnonymous,
    setsCookie,
    routeCacheControl: null,
  }).cacheControl;

test("public law documents may be shared only when rendered for an anonymous request", () => {
  // Every public law reading page, and only those, is a public document.
  const lawDocuments = Object.entries(ROUTE_CACHE_CLASSES).flatMap(
    ([fullPath, cacheClass]) =>
      fullPath.startsWith("/law/") && cacheClass === "public-indexable"
        ? [[fullPath, cacheClass] as const]
        : [],
  );
  expect(ROUTE_CACHE_CLASSES["/law/$country/statutes/$slug/"]).toBe(
    "public-indexable",
  );
  expect(ROUTE_CACHE_CLASSES["/law/$country/cases/$court/$slug"]).toBe(
    "public-indexable",
  );
  expect(ROUTE_CACHE_CLASSES["/law/cases/research/$tableId"]).toBe(
    "private-no-store",
  );
  expect(lawDocuments.length).toBeGreaterThan(5);
  for (const [fullPath, cacheClass] of lawDocuments) {
    expect(documentCacheControl(cacheClass), fullPath).toBe(
      ANONYMOUS_DOCUMENT_CACHE_CONTROL,
    );
    expect(documentCacheControl(cacheClass, { isAnonymous: false })).toBe(
      PRIVATE_CACHE_CONTROL,
    );
    expect(documentCacheControl(cacheClass, { setsCookie: true })).toBe(
      PRIVATE_CACHE_CONTROL,
    );
    for (const status of [301, 404, 500, 502, 503, 504]) {
      expect(documentCacheControl(cacheClass, { status })).toBe(
        PRIVATE_CACHE_CONTROL,
      );
    }
  }
});

test("signed-in and app documents are never shared", () => {
  for (const [fullPath, cacheClass] of Object.entries(ROUTE_CACHE_CLASSES)) {
    if (cacheClass !== "private-no-store") {
      continue;
    }
    for (const isAnonymous of [true, false]) {
      expect(
        responseCachePolicy({
          cacheClass,
          status: 200,
          isHtml: true,
          isAnonymous,
          setsCookie: false,
          routeCacheControl: "public, max-age=300",
        }),
        fullPath,
      ).toEqual({
        cacheControl: PRIVATE_CACHE_CONTROL,
        shared: false,
        vary: null,
        indexable: false,
      });
    }
  }
  expect(
    responseCachePolicy({
      cacheClass: null,
      status: 200,
      isHtml: true,
      isAnonymous: true,
      setsCookie: false,
      routeCacheControl: "public, max-age=300",
    }).cacheControl,
  ).toBe(PRIVATE_CACHE_CONTROL);
});

test("each cache class states its shared-cache policy", () => {
  const sharedAt = Object.fromEntries(
    Object.entries(CACHE_CLASS_POLICIES).map(([cacheClass, policy]) => [
      cacheClass,
      policy.sharedCache,
    ]),
  );
  expect(sharedAt).toEqual({
    "private-no-store": "never",
    "public-anonymous": "origin-policy",
    "public-indexable": "anonymous-document",
    "public-degraded": "waiting-requests",
  });
});
