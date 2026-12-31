import { Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";

import { courtAbbreviation } from "@stll/api-contract/case-law-court-abbreviations";
import {
  ADAPTER_PUBLISHER_GATES,
  readPublisherCooldown,
} from "@stll/case-law-adapters/publisher-policy";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { createTestClock } from "@stll/test-kit";

import {
  publisherGateKeys,
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import {
  joinSkCollectionRecords,
  parseSkCollectionPages,
} from "@/api/handlers/case-law/ingestion/adapters/sk-collection-parser";
import { createSkCollectionConnector } from "@/api/handlers/case-law/ingestion/adapters/sk-collections";
import {
  readAbsent,
  readPresent,
  readUnavailable,
} from "@/api/lib/errors/read-outcome";
import {
  SK_COLLECTION_PARSER_VERSION,
  SK_COLLECTION_SERIES,
  SK_COURT_INDEX_VERSION,
  type SkCollectionIssueCache,
  SkCollectionIssueError,
} from "@/api/lib/legal-search/sk-collection-enrichment";
import { skNssIndexEntry } from "@/api/tests/helpers/sk-nss-index-fixture";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import samples from "./__fixtures__/sk-collection-headnotes.json";

registerSharedPublisherGate();

// Only permitted excerpts from cached publisher issues; no compiled PDF fixture.
const samplePages = (index: number) => {
  const sample = samples.at(index);
  if (sample === undefined) {
    throw new SkCollectionIssueError({
      message: "Missing cached sample",
      issueUrl: "",
    });
  }
  return sample.pages;
};

const NS_ISSUE = {
  series: SK_COLLECTION_SERIES.NS_R,
  year: 2026,
  url: "https://www.nsud.sk/data/att/a6d/852249.f832ba.pdf",
} as const;
const NSS_ISSUE = {
  series: SK_COLLECTION_SERIES.NSS_ZNSS,
  year: 2026,
  url: "https://www.nssud.sk/wp-content/uploads/Zbierka_2026_1-sprist.pdf",
} as const;

const testFetchState = createTestFetch();
afterEach(() => {
  testFetchState.restore();
});

describe("publisher collection enrichment", () => {
  test("keeps Czech court-name matching unchanged", () => {
    expect(courtAbbreviation({ country: "CZE", court: "Nejvyšší soud" })).toBe(
      "NS",
    );
    expect(
      courtAbbreviation({ country: "CZE", court: "Nejvyšší správní soud" }),
    ).toBe("NSS");
    expect(
      courtAbbreviation({
        country: "CZE",
        court: "Najvyššieho súdu Slovenskej republiky",
      }),
    ).toBeUndefined();
  });
  test.each([
    {
      issue: NS_ISSUE,
      index: 0,
      number: "1.",
      docket: "1VCdo/5/2025",
      page: 3,
    },
    {
      issue: NSS_ISSUE,
      index: 1,
      number: "104/2026 ZNSS",
      docket: "1 Stk 22/2022",
      page: 6,
    },
  ])(
    "keeps the $issue.series headnote, number and source verbatim",
    ({ issue, index, number, docket, page }) => {
      const parsed = parseSkCollectionPages(issue, samplePages(index));
      expect(parsed.status).toBe("parsed");
      if (parsed.status !== "parsed") {
        throw new SkCollectionIssueError({
          message: "Sample did not parse",
          issueUrl: issue.url,
        });
      }
      expect(parsed.records).toHaveLength(1);
      const record = parsed.records.at(0);
      expect(record?.annotation.statedNumber).toBe(number);
      expect(record?.annotation.source).toEqual({ issueUrl: issue.url, page });
      expect(record?.target.docket).toBe(docket);
      const lines = samplePages(index).at(0)?.lines ?? [];
      const sentenceLines = lines
        .slice(
          lines.findIndex(
            (line) => line === "ROZHODNUTIE" || line === "Právna veta",
          ) + 1,
          lines.findIndex((line) => /^[([]/u.test(line)),
        )
        .join("\n")
        .trim();
      expect(record?.annotation.legalSentence).toBe(sentenceLines);
      expect(Object.keys(record?.annotation ?? {}).toSorted()).toEqual([
        "legalSentence",
        "publicationYear",
        "series",
        "source",
        "statedNumber",
      ]);
      expect(JSON.stringify(parsed)).not.toContain("Z odôvodnenia");
    },
  );

  test("joins only the unique SK docket and deciding court, and never mutates a decision", () => {
    const parsed = parseSkCollectionPages(NS_ISSUE, samplePages(0));
    if (parsed.status !== "parsed") {
      throw new SkCollectionIssueError({
        message: "Sample did not parse",
        issueUrl: NS_ISSUE.url,
      });
    }
    const decision = {
      id: "ns",
      country: "SVK",
      court: "Najvyšší súd SR",
      caseNumber: "1 VCdo 5/2025",
      ecli: null,
      decisionDate: "2025-12-03",
    };
    const before = JSON.stringify(decision);
    expect(
      joinSkCollectionRecords(parsed.records, [decision]).at(0)?.status,
    ).toBe("matched");
    expect(JSON.stringify(decision)).toBe(before);
    for (const changed of [
      { ...decision, country: "CZE" },
      { ...decision, decisionDate: "2025-12-04" },
      { ...decision, decisionDate: null },
      { ...decision, caseNumber: "1VCdo/6/2025" },
      { ...decision, court: "Najvyšší správny súd SR" },
    ]) {
      expect(
        joinSkCollectionRecords(parsed.records, [changed]).at(0)?.status,
      ).toBe("unmatched");
    }
    expect(
      joinSkCollectionRecords(parsed.records, [
        decision,
        { ...decision, id: "duplicate" },
      ]).at(0)?.status,
    ).toBe("ambiguous");
    expect(joinSkCollectionRecords(parsed.records, [decision])).toEqual(
      joinSkCollectionRecords(parsed.records, [decision]),
    );
  });

  test("reports scans, early issues and contradictory publication numbers explicitly", () => {
    expect(
      parseSkCollectionPages({ ...NS_ISSUE, year: 1997 }, samplePages(0)),
    ).toEqual({ status: "needs-ocr", reason: "before-2010" });
    expect(parseSkCollectionPages(NS_ISSUE, [{ page: 1, lines: [] }])).toEqual({
      status: "needs-ocr",
      reason: "image-only",
    });
    const changed = samplePages(1).map((page) => ({
      page: page.page,
      lines: page.lines.map((line) =>
        line === "104/2026 ZNSS" ? "104/2025 ZNSS" : line,
      ),
    }));
    expect(parseSkCollectionPages(NSS_ISSUE, changed)).toEqual({
      status: "defective",
      defects: [
        {
          type: "number-year-conflict",
          page: 6,
          statedNumber: "104/2025 ZNSS",
        },
      ],
    });
  });

  test("keeps NSS collection numbers separate and joins the printed spaced docket", () => {
    const parsed = parseSkCollectionPages(NSS_ISSUE, samplePages(1));
    if (parsed.status !== "parsed") {
      throw new SkCollectionIssueError({
        message: "Sample did not parse",
        issueUrl: NSS_ISSUE.url,
      });
    }
    const joined = joinSkCollectionRecords(parsed.records, [
      {
        id: "nss",
        country: "SVK",
        court: "Najvyšší správny súd SR",
        caseNumber: "1Stk/22/2022",
        ecli: null,
        decisionDate: "2022-03-28",
      },
    ]).at(0);
    expect(joined?.status).toBe("matched");
    if (joined?.status !== "matched") {
      throw new SkCollectionIssueError({
        message: "Sample did not join",
        issueUrl: NSS_ISSUE.url,
      });
    }
    expect(joined.annotation.series).toBe(SK_COLLECTION_SERIES.NSS_ZNSS);
    expect(joined.annotation.statedNumber).toBe("104/2026 ZNSS");
  });

  test("reads a numbered collection entry from the printed PDF lines", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "a4" });
    const sentence =
      "The published headnote appears between the title and the decision citation.";
    const lines = [
      "1.",
      "ROZHODNUTIE",
      sentence,
      "(rozsudok Court sp. zn. 1VCdo/5/2025)",
    ];
    for (const [index, text] of lines.entries()) {
      page.drawText(text, { x: 30, y: 740 - index * 24, size: 11 });
    }
    const bytes = pdf.bytes();
    const connector = createSkCollectionConnector({
      status: "enabled",
      request: async ({ url }) =>
        url.endsWith("/robots.txt")
          ? readAbsent("http-404")
          : readPresent(new Response(bytes)),
    });
    const result = (
      await connector.readIssue({ issue: NS_ISSUE, cache: null })
    ).unwrap();
    expect(result).toMatchObject({
      status: "read",
      cache: {
        outcome: {
          status: "parsed",
          records: [
            {
              annotation: {
                statedNumber: "1.",
                legalSentence: sentence,
                source: { page: 1 },
              },
              target: { docket: "1VCdo/5/2025" },
            },
          ],
        },
      },
    });
  });

  test("classifies a PDF without a text layer through the real extractor", async () => {
    const pdf = new PdfFixture();
    pdf.addPage();
    const bytes = pdf.bytes();
    const connector = createSkCollectionConnector({
      status: "enabled",
      request: async ({ url }) =>
        url.endsWith("/robots.txt")
          ? readAbsent("http-404")
          : readPresent(new Response(bytes)),
    });
    const result = (
      await connector.readIssue({ issue: NS_ISSUE, cache: null })
    ).unwrap();
    expect(result.status).toBe("read");
    if (result.status !== "read") {
      throw new SkCollectionIssueError({
        message: "Blank PDF did not read",
        issueUrl: NS_ISSUE.url,
      });
    }
    expect(result.cache.outcome).toEqual({
      status: "needs-ocr",
      reason: "image-only",
    });
  });

  test("disabled enrichment and cached validator-free issues cost no network calls", async () => {
    const forbidden = async () => {
      throw new SkCollectionIssueError({
        message: "Network must not be reached",
        issueUrl: NS_ISSUE.url,
      });
    };
    const disabled = createSkCollectionConnector({
      status: "disabled",
      request: forbidden,
    });
    expect(
      (await disabled.readIssue({ issue: NS_ISSUE, cache: null })).unwrap(),
    ).toEqual({ status: "disabled" });
    const cache = {
      issue: NS_ISSUE,
      parserVersion: SK_COLLECTION_PARSER_VERSION,
      etag: null,
      lastModified: null,
      outcome: parseSkCollectionPages(NS_ISSUE, samplePages(0)),
    } satisfies SkCollectionIssueCache;
    const enabled = createSkCollectionConnector({
      status: "enabled",
      request: forbidden,
    });
    expect(
      (await enabled.readIssue({ issue: NS_ISSUE, cache })).unwrap(),
    ).toEqual({ status: "unchanged", cache });
  });

  test("validates cached issues without downloading an unchanged PDF", async () => {
    const cache = {
      issue: NS_ISSUE,
      parserVersion: SK_COLLECTION_PARSER_VERSION,
      etag: '"sample"',
      lastModified: null,
      outcome: parseSkCollectionPages(NS_ISSUE, samplePages(0)),
    } satisfies SkCollectionIssueCache;
    const connector = createSkCollectionConnector({
      status: "enabled",
      request: async ({ url, method, headers }) => {
        expect(headers.get("user-agent")).toContain(
          "https://github.com/stella/stella",
        );
        if (url.endsWith("/robots.txt")) {
          return readAbsent("http-404");
        }
        expect(method).toBe("HEAD");
        expect(headers.get("if-none-match")).toBe(cache.etag);
        return readUnavailable({ kind: "status", status: 304 });
      },
    });
    expect(
      (await connector.readIssue({ issue: NS_ISSUE, cache })).unwrap(),
    ).toEqual({ status: "unchanged", cache });
  });

  test.each([
    "User-agent: *\nDisallow: /data/att/",
    "User-agent: *\nAllow: /\nUser-agent: stella-collections\nDisallow: /",
    "User-agent: *\nCrawl-delay: 10\nAllow: /",
  ])(
    "obeys publisher restrictions before any issue download: %s",
    async (robots) => {
      const connector = createSkCollectionConnector({
        status: "enabled",
        request: async ({ url }) => {
          expect(url.endsWith("/robots.txt")).toBe(true);
          return readPresent(new Response(robots));
        },
      });
      expect(
        (await connector.readIssue({ issue: NS_ISSUE, cache: null })).unwrap()
          .status,
      ).toBe("robots-denied");
    },
  );

  test("returns only extracted annotations and validators from a transient download", async () => {
    const connector = createSkCollectionConnector({
      status: "enabled",
      extract: async () => Result.ok(samplePages(0)),
      request: async ({ url }) =>
        url.endsWith("/robots.txt")
          ? readPresent(new Response("User-agent: *\nAllow: /"))
          : readPresent(
              new Response("%PDF-transient", { headers: { etag: '"sample"' } }),
            ),
    });
    const outcome = (
      await connector.readIssue({ issue: NS_ISSUE, cache: null })
    ).unwrap();
    expect(outcome.status).toBe("read");
    expect(JSON.stringify(outcome)).not.toContain("%PDF-transient");
    expect(JSON.stringify(outcome)).not.toContain('"lines"');
  });

  test.each(
    (
      [
        {
          surface: "robots",
          issue: NS_ISSUE,
          gate: "nsud-sk",
          otherIssue: NSS_ISSUE,
          otherGate: "nssud-sk",
        },
        {
          surface: "PDF",
          issue: NSS_ISSUE,
          gate: "nssud-sk",
          otherIssue: NS_ISSUE,
          otherGate: "nsud-sk",
        },
      ] as const
    ).flatMap((series) =>
      (
        [
          ["cf-mitigated", "challenge"],
          ["Retry-After", "30"],
        ] as const
      ).map(([header, value]) => ({ ...series, header, value })),
    ),
  )(
    "a null-body $surface refusal with $header parks $gate only",
    async ({ surface, issue, gate, otherIssue, otherGate, header, value }) => {
      const now = createTestClock().now();
      const cooldowns = new Map<string, number>();
      const requested: string[] = [];
      const robotsUrl = (url: string) => new URL("/robots.txt", url).toString();
      const refusalUrl =
        surface === "robots" ? robotsUrl(issue.url) : issue.url;
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          requested.push(url);
          if (url === refusalUrl) {
            return new Response(null, {
              headers: new Headers([[header, value]]),
            });
          }
          if (url.endsWith("/robots.txt")) {
            return new Response("User-agent: *\nAllow: /");
          }
          return new Response("%PDF-fixture");
        }),
      );
      const connector = createSkCollectionConnector({
        status: "enabled",
        extract: async () =>
          Result.ok(samplePages(otherIssue === NS_ISSUE ? 0 : 1)),
      });
      await withPublisherGateFixture(
        {
          redis: () => ({
            send: (_command, args) => {
              const key = args.at(2);
              if (key === undefined || !key.endsWith(":cooldown")) {
                return 0;
              }
              if (args.at(0)?.includes("return untilAt > now")) {
                return cooldowns.get(key) ?? 0;
              }
              const duration = Number(args.at(3) ?? 0);
              const deadline = now + duration;
              cooldowns.set(key, deadline);
              return deadline;
            },
          }),
          sleep: async () => undefined,
        },
        async () => {
          const refused = await connector.readIssue({ issue, cache: null });
          const until = await readPublisherCooldown(gate);
          expect(until).toBeGreaterThan(now);
          if (until === null) {
            expect.unreachable();
          }
          expect(refused.isErr() ? refused.error : null).toMatchObject({
            issueUrl: issue.url,
            cause: {
              stopKind: "publisher_refusal",
              reason: "interstitial",
              refusalScope: header === "cf-mitigated" ? "source" : "part",
              responseStatus: 200,
              cooldownUntil: new Date(until).toISOString(),
            },
          });
          expect([...cooldowns.keys()]).toEqual([
            publisherGateKeys(gate).cooldownKey,
          ]);
          expect(await readPublisherCooldown(otherGate)).toBeNull();
          expect(
            await readPublisherCooldown(
              ADAPTER_PUBLISHER_GATES[ADAPTER_KEYS.SK_COURTS],
            ),
          ).toBeNull();
          expect(
            (
              await connector.readIssue({ issue: otherIssue, cache: null })
            ).unwrap().status,
          ).toBe("read");
        },
      );
      expect(requested).toEqual([
        robotsUrl(issue.url),
        ...(surface === "PDF" ? [issue.url] : []),
        robotsUrl(otherIssue.url),
        otherIssue.url,
      ]);
    },
  );

  test("rejects off-origin URLs and cache identity mismatches before a request", async () => {
    const connector = createSkCollectionConnector({
      status: "enabled",
      request: async () => {
        throw new SkCollectionIssueError({
          message: "must not be reached",
          issueUrl: NS_ISSUE.url,
        });
      },
    });
    for (const url of [
      "http://www.nsud.sk/data/att/x.pdf",
      "https://www.nsud.sk.evil.test/data/att/x.pdf",
      "https://www.nsud.sk:444/data/att/x.pdf",
      "https://www.nsud.sk/data/att/%2e%2e/x.pdf",
    ]) {
      const result = await connector.readIssue({
        issue: { ...NS_ISSUE, url },
        cache: null,
      });
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error.message).toBe(
          "Invalid collection issue descriptor",
        );
      }
    }
    const cache = {
      issue: NSS_ISSUE,
      parserVersion: SK_COLLECTION_PARSER_VERSION,
      etag: null,
      lastModified: null,
      outcome: parseSkCollectionPages(NSS_ISSUE, samplePages(1)),
    } satisfies SkCollectionIssueCache;
    const mismatch = await connector.readIssue({ issue: NS_ISSUE, cache });
    expect(mismatch.isErr()).toBe(true);
    if (mismatch.isErr()) {
      expect(mismatch.error.message).toBe(
        "Cached collection issue identity differs",
      );
    }
  });

  test("surfaces upstream failure explicitly", async () => {
    const connector = createSkCollectionConnector({
      status: "enabled",
      request: async () => readUnavailable({ kind: "status", status: 503 }),
    });
    const result = await connector.readIssue({ issue: NS_ISSUE, cache: null });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toBe("Robots request failed (503)");
    }
  });

  test.each(["Z odôvodnenia", "2."])(
    "a missing citation stops at %s while the next entry survives",
    (boundary) => {
      const first = samplePages(0).at(0);
      if (first === undefined) {
        throw new SkCollectionIssueError({
          message: "Missing fixture",
          issueUrl: NS_ISSUE.url,
        });
      }
      const second = first.lines.map((line) => (line === "1." ? "2." : line));
      const lines = [
        "OBSAH",
        "1.",
        "2.",
        "REGISTER",
        "R 3/2026",
        ...first.lines.slice(0, -1),
        boundary,
        "Surrounding decision prose must never be stored.",
        ...second,
      ];
      const parsed = parseSkCollectionPages(NS_ISSUE, [{ page: 3, lines }]);
      expect(parsed.status).toBe("partial");
      if (parsed.status === "partial") {
        expect(parsed.records).toHaveLength(1);
        expect(parsed.records.at(0)?.annotation.statedNumber).toBe("2.");
        expect(parsed.defects).toEqual([
          { type: "unreadable-entry", page: 3, statedNumber: "1." },
        ]);
        expect(JSON.stringify(parsed)).not.toContain(
          "Surrounding decision prose",
        );
      }
    },
  );

  test("multi-entry NSS issues ignore contents numbers and preserve both annotations", () => {
    const first = samplePages(1).at(0);
    if (first === undefined) {
      throw new SkCollectionIssueError({
        message: "Missing fixture",
        issueUrl: NSS_ISSUE.url,
      });
    }
    const parsed = parseSkCollectionPages(NSS_ISSUE, [
      {
        page: 2,
        lines: ["OBSAH", "104/2026 ZNSS", "105/2026 ZNSS", "REGISTER"],
      },
      first,
      {
        page: 7,
        lines: first.lines.map((line) =>
          line === "104/2026 ZNSS" ? "105/2026 ZNSS" : line,
        ),
      },
    ]);
    expect(parsed.status).toBe("partial");
    if (parsed.status === "partial") {
      expect(
        parsed.records.map(({ annotation }) => annotation.statedNumber),
      ).toEqual(["104/2026 ZNSS", "105/2026 ZNSS"]);
      expect(parsed.defects).toEqual([
        { type: "needs-ocr", page: 2, statedNumber: "" },
      ]);
    }
  });

  test("mixed scanned/text pages report each unreadable page and retain good entries", () => {
    const parsed = parseSkCollectionPages(NS_ISSUE, [
      ...samplePages(0),
      { page: 4, lines: [] },
    ]);
    expect(parsed.status).toBe("partial");
    if (parsed.status === "partial") {
      expect(parsed.records).toHaveLength(1);
      expect(parsed.defects).toEqual([
        { type: "needs-ocr", page: 4, statedNumber: "" },
      ]);
    }
  });

  test("oversized legal sentences are refused rather than stored", () => {
    const parsed = parseSkCollectionPages(NS_ISSUE, [
      {
        page: 3,
        lines: [
          "1.",
          "ROZHODNUTIE",
          "x".repeat(3001),
          "(rozsudok Najvyššieho súdu Slovenskej republiky z 3. decembra 2025 sp. zn. 1VCdo/5/2025)",
        ],
      },
    ]);
    expect(parsed).toEqual({
      status: "defective",
      defects: [{ type: "unreadable-entry", page: 3, statedNumber: "1." }],
    });
  });

  test.each([405, 501])(
    "unsupported HEAD %s falls back to one conditional GET",
    async (status) => {
      const cache = {
        issue: NS_ISSUE,
        parserVersion: SK_COLLECTION_PARSER_VERSION,
        etag: '"sample"',
        lastModified: null,
        outcome: parseSkCollectionPages(NS_ISSUE, samplePages(0)),
      } satisfies SkCollectionIssueCache;
      const calls: string[] = [];
      const connector = createSkCollectionConnector({
        status: "enabled",
        request: async ({ url, method, headers }) => {
          calls.push(method);
          if (url.endsWith("/robots.txt")) {
            return readPresent(
              new Response("User-agent: *\nDisallow: /\nAllow: /data/att/"),
            );
          }
          expect(headers.get("if-none-match")).toBe(cache.etag);
          return readUnavailable({
            kind: "status",
            status: method === "HEAD" ? status : 304,
          });
        },
      });
      expect(
        (await connector.readIssue({ issue: NS_ISSUE, cache })).unwrap(),
      ).toEqual({ status: "unchanged", cache });
      expect(calls).toEqual(["GET", "HEAD", "GET"]);
    },
  );

  test("changed HEAD fallback consumes the GET once and passes citation URL into extraction", async () => {
    const cache = {
      issue: NS_ISSUE,
      parserVersion: SK_COLLECTION_PARSER_VERSION,
      etag: '"old"',
      lastModified: null,
      outcome: parseSkCollectionPages(NS_ISSUE, samplePages(0)),
    } satisfies SkCollectionIssueCache;
    let downloads = 0;
    const connector = createSkCollectionConnector({
      status: "enabled",
      extract: async (_bytes, issueUrl) => {
        expect(issueUrl).toBe(NS_ISSUE.url);
        return Result.ok(samplePages(0));
      },
      request: async ({ url, method }) => {
        if (url.endsWith("/robots.txt")) {
          return readAbsent("http-404");
        }
        if (method === "HEAD") {
          return readUnavailable({ kind: "status", status: 405 });
        }
        downloads++;
        return readPresent(
          new Response("%PDF-transient", { headers: { etag: '"new"' } }),
        );
      },
    });
    expect(
      (await connector.readIssue({ issue: NS_ISSUE, cache })).unwrap().status,
    ).toBe("read");
    expect(downloads).toBe(1);
  });

  test("a parser revision mismatch cannot reuse even a validator-free cached result", async () => {
    const cache = {
      issue: NS_ISSUE,
      parserVersion: SK_COLLECTION_PARSER_VERSION - 1,
      etag: null,
      lastModified: null,
      outcome: parseSkCollectionPages(NS_ISSUE, samplePages(0)),
    } satisfies SkCollectionIssueCache;
    const connector = createSkCollectionConnector({
      status: "enabled",
      extract: async () => Result.ok(samplePages(0)),
      request: async ({ url, method, headers }) => {
        expect(method).toBe("GET");
        expect(headers.has("if-none-match")).toBe(false);
        return url.endsWith("/robots.txt")
          ? readAbsent("http-404")
          : readPresent(new Response("%PDF-transient"));
      },
    });
    const result = (
      await connector.readIssue({ issue: NS_ISSUE, cache })
    ).unwrap();
    expect(result.status).toBe("read");
    if (result.status === "read") {
      expect(result.cache.parserVersion).toBe(SK_COLLECTION_PARSER_VERSION);
    }
  });
  test("an issue cached before the PDF glyph-name fix is extracted again", async () => {
    // Version 4 outcomes were read by the extractor that misread letters a
    // font names the legacy way (`zdot`), so none of them may be reused.
    const cache = {
      issue: NS_ISSUE,
      parserVersion: 4,
      etag: null,
      lastModified: null,
      outcome: parseSkCollectionPages(NS_ISSUE, samplePages(0)),
    } satisfies SkCollectionIssueCache;
    let extractions = 0;
    const connector = createSkCollectionConnector({
      status: "enabled",
      extract: async () => {
        extractions++;
        return Result.ok(samplePages(0));
      },
      request: async ({ url }) =>
        url.endsWith("/robots.txt")
          ? readAbsent("http-404")
          : readPresent(new Response("%PDF-transient")),
    });
    const result = (
      await connector.readIssue({ issue: NS_ISSUE, cache })
    ).unwrap();
    expect(result.status).toBe("read");
    expect(extractions).toBe(1);
  });
  test.each([
    { body: null, message: "Collection response has no body" },
    { body: "invalid", message: "Issue response is not a PDF" },
  ])(
    "propagates typed body validation: $message",
    async ({ body, message }) => {
      const connector = createSkCollectionConnector({
        status: "enabled",
        request: async ({ url }) =>
          url.endsWith("/robots.txt")
            ? readAbsent("http-404")
            : readPresent(new Response(body)),
      });
      const result = await connector.readIssue({
        issue: NS_ISSUE,
        cache: null,
      });
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error.message).toBe(message);
        expect(result.error.issueUrl).toBe(NS_ISSUE.url);
      }
    },
  );

  test("propagates an extractor's typed failure without replacing its issue citation", async () => {
    const connector = createSkCollectionConnector({
      status: "enabled",
      extract: async (_bytes, issueUrl) =>
        Result.err(
          new SkCollectionIssueError({
            message: "Collection issue exceeds the page limit",
            issueUrl,
          }),
        ),
      request: async ({ url }) =>
        url.endsWith("/robots.txt")
          ? readAbsent("http-404")
          : readPresent(new Response("%PDF-transient")),
    });
    const result = await connector.readIssue({ issue: NS_ISSUE, cache: null });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toBe(
        "Collection issue exceeds the page limit",
      );
      expect(result.error.issueUrl).toBe(NS_ISSUE.url);
    }
  });
});

describe("the index document reader over the publisher's transport", () => {
  test.each([429, 403] as const)(
    "a %d answer ends as a refusal",
    async (httpStatus) => {
      const requested: string[] = [];
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : String(input),
          );
          requested.push(pathname);
          return await Promise.resolve(
            pathname === "/robots.txt"
              ? new Response("User-agent: *\nAllow: /")
              : new Response(null, { status: httpStatus }),
          );
        }),
      );
      const entry = skNssIndexEntry();
      const read = await withPublisherGateFixture(
        {
          redis: () => ({ send: () => 0 }),
          sleep: async () => {
            await Promise.resolve();
          },
        },
        async () =>
          await createSkCollectionConnector({
            status: "enabled",
          }).readDecisionPdf({
            run: {
              status: "complete",
              version: SK_COURT_INDEX_VERSION,
              total: 1,
              entries: [entry],
              unknownFields: [],
              completedOn: "2026-01-02",
            },
            ecli: entry.record.ecli,
          }),
      );
      expect(read.unwrap()).toEqual({
        status: "publisher-refused",
        httpStatus,
      });
      expect(requested).toEqual([
        "/robots.txt",
        "/wp-json/nssud/v1/rozhodnutia/search",
      ]);
    },
  );
});
