import { describe, expect, test } from "bun:test";

import { ORIGIN_VERIFY_HEADER } from "@stll/api-contract/edge-headers";
import {
  openReaderAddress,
  READER_SEAL_HEADER,
  sealReaderAddress,
} from "@stll/api-contract/reader-address-seal";

import {
  createPageReaderLog,
  pageReaderHeaders,
} from "@/lib/account/page-reader.logic";
import type { PageReaderCount } from "@/lib/account/page-reader.logic";

const SECRET = "origin-value-0123456789abcdef0123456789";
const NOW = Date.UTC(2026, 11, 30, 12);
const READER = "203.0.113.7";
const EDGE = "192.0.2.10";
const VIEWER_ADDRESS_HEADER = "cloudfront-viewer-address";

/** What the API opens of the headers the web server sends for this page. */
const readerFor = (incoming: Record<string, string>) => {
  const counts: PageReaderCount[] = [];
  const headers = pageReaderHeaders({
    count: (kind) => {
      counts.push(kind);
    },
    headers: new Headers(incoming),
    nowMs: NOW,
  });
  return {
    counts,
    names: Object.keys(headers),
    reader: openReaderAddress({
      nowMs: NOW,
      seal: headers[READER_SEAL_HEADER] ?? null,
      secrets: [SECRET],
    }),
  };
};

const throughEdge = (forwardedFor: string, viewer?: string) => ({
  [ORIGIN_VERIFY_HEADER]: SECRET,
  "x-forwarded-for": forwardedFor,
  ...(viewer === undefined ? {} : { [VIEWER_ADDRESS_HEADER]: viewer }),
});

describe("the reader a page is built for", () => {
  test.each([
    ["the edge's entry", `${READER}, ${EDGE}`],
    ["not what the reader wrote before it", `198.51.100.1, ${READER}, ${EDGE}`],
    ["whatever the spacing", `10.0.0.1,${READER} ,${EDGE}`],
  ])("is %s", (_name, forwardedFor) => {
    expect(readerFor(throughEdge(forwardedFor, `${READER}:443`))).toEqual({
      counts: ["same"],
      names: [READER_SEAL_HEADER],
      reader: READER,
    });
  });

  test("is nobody where the edge adds no viewer address to confirm it", () => {
    expect(readerFor(throughEdge(`${READER}, ${EDGE}`))).toEqual({
      counts: ["missing"],
      names: [],
      reader: null,
    });
  });

  test.each([
    [READER, `${READER}:443`],
    ["2001:db8::7", "2001:db8::7:52114"],
    ["2001:db8::7", "[2001:0DB8:0:0:0:0:0:7]:443"],
  ])("%s agrees with the edge's %s", (reader, viewer) => {
    expect(readerFor(throughEdge(`${reader}, ${EDGE}`, viewer))).toMatchObject({
      counts: ["same"],
      reader,
    });
  });

  test.each(["198.51.100.1:443", "[2001:db8::7]:443", "", "unknown", READER])(
    "is nobody when the edge names %p",
    (viewer) => {
      expect(readerFor(throughEdge(`${READER}, ${EDGE}`, viewer))).toEqual({
        counts: ["different"],
        names: [],
        reader: null,
      });
    },
  );

  test.each(["", READER, `unknown, ${EDGE}`, `${READER}:443, ${EDGE}`])(
    "is nobody when the forwarded addresses are %p",
    (forwardedFor) => {
      expect(readerFor(throughEdge(forwardedFor))).toEqual({
        counts: ["unreadable"],
        names: [],
        reader: null,
      });
    },
  );

  test("is nobody for a request that did not come through the edge", () => {
    expect(readerFor({ "x-forwarded-for": `${READER}, ${EDGE}` })).toEqual({
      counts: [],
      names: [],
      reader: null,
    });
  });

  test("is never taken from a seal the request brings along", () => {
    const own = sealReaderAddress({
      address: "198.51.100.1",
      nowMs: NOW,
      secret: SECRET,
    });
    expect(
      readerFor({
        ...throughEdge(`${READER}, ${EDGE}`, `${READER}:443`),
        [READER_SEAL_HEADER]: own,
      }).reader,
    ).toBe(READER);
    expect(readerFor({ [READER_SEAL_HEADER]: own }).names).toEqual([]);
  });
});

describe("the log of the pages of one interval", () => {
  type Counted = Parameters<ReturnType<typeof createPageReaderLog>>[0];

  /** The lines written for these intervals of pages. */
  const linesOf = (...intervals: Counted[][]) => {
    const lines: string[] = [];
    const windows: (() => void)[] = [];
    const count = createPageReaderLog({
      intervalMs: 1000,
      schedule: (run) => {
        windows.push(run);
        return () => undefined;
      },
      writeDiagnostic: (line) => {
        lines.push(line);
      },
    });
    for (const pages of intervals) {
      for (const page of pages) {
        count(page);
      }
      expect(windows).toHaveLength(1);
      windows.shift()?.();
    }
    return lines.map((line): unknown => JSON.parse(line));
  };
  const law = (kind: PageReaderCount): Counted => ({
    kind,
    pathname: "/law/cze/statutes",
  });
  const other = (kind: PageReaderCount): Counted => ({
    kind,
    pathname: "/lawyers",
  });

  test("counts the kinds, starts anew each time and holds no address", () => {
    expect(
      linesOf([law("same"), law("missing"), other("same")], [other("same")]),
    ).toEqual([
      {
        severity: "INFO",
        message: "ssr.page_reader",
        same: 2,
        different: 0,
        missing: 1,
        unreadable: 0,
        lawSame: 1,
        lawMissing: 1,
      },
      {
        severity: "INFO",
        message: "ssr.page_reader",
        same: 1,
        different: 0,
        missing: 0,
        unreadable: 0,
        lawSame: 0,
        lawMissing: 0,
      },
    ]);
  });

  test.each([
    ["no page under /law was confirmed", [law("missing"), other("same")]],
    ["the two places name different readers", [law("same"), law("different")]],
    ["the forwarded address is unreadable", [other("unreadable")]],
  ])("warns when %s", (_name, pages) => {
    expect(linesOf(pages)).toMatchObject([{ severity: "WARNING" }]);
  });

  test("a page elsewhere without the viewer address is only counted", () => {
    expect(linesOf([other("missing")])).toMatchObject([
      { severity: "INFO", missing: 1 },
    ]);
  });
});
