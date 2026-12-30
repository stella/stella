import { isIP } from "node:net";

import { ORIGIN_VERIFY_HEADER } from "@stll/api-contract/edge-headers";
import { normalizeRateLimitClientAddress } from "@stll/api-contract/rate-limit-address";
import {
  READER_SEAL_HEADER,
  sealReaderAddress,
} from "@stll/api-contract/reader-address-seal";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";

/**
 * The viewer's address and port, on the paths the edge adds it to. It is never
 * taken for the reader's address: it can only confirm it or withhold the seal.
 */
const VIEWER_ADDRESS_HEADER = "cloudfront-viewer-address";

/**
 * How the two places that name a page's reader compare. `missing` is a path
 * the edge adds no viewer address to. Only `same` sends a seal; the reads of
 * every other page are charged to the web server.
 */
const NO_PAGES = { same: 0, different: 0, missing: 0, unreadable: 0 };

export type PageReaderCount = keyof typeof NO_PAGES;

/** One spelling per address, or `null` for anything that is not one. */
const canonicalAddress = (address: string): string | null => {
  switch (isIP(address)) {
    case 4:
      return address;
    case 6:
      return URL.parse(`http://[${address}]`)?.hostname.slice(1, -1) ?? null;
    default:
      return null;
  }
};

/** The edge writes `address:port`, an IPv6 address with or without brackets. */
const viewerAddress = (header: string): string | null => {
  const portAt = header.lastIndexOf(":");
  return portAt === -1
    ? null
    : canonicalAddress(header.slice(0, portAt).replaceAll(/^\[|\]$/gu, ""));
};

/** The headers of the page request. */
type PageHeaders = Pick<Headers, "get">;

type PageReader =
  | { type: "same"; address: string; secret: string }
  | { type: Exclude<PageReaderCount, "same"> }
  /** The request names no edge it came through. */
  | { type: "no-edge" };

/**
 * Whose page a request is for. The edge and the load balancer each append the
 * address they were called from, so the reader is the second entry from the
 * end; what a reader writes into the header themselves stands before it.
 */
const pageReaderOf = (headers: PageHeaders): PageReader => {
  const secret = headers.get(ORIGIN_VERIFY_HEADER);
  if (secret === null || secret === "") {
    return { type: "no-edge" };
  }
  const forwarded = headers.get("x-forwarded-for")?.split(",").at(-2)?.trim();
  const address = forwarded === undefined ? null : canonicalAddress(forwarded);
  if (address === null) {
    return { type: "unreadable" };
  }
  const viewer = headers.get(VIEWER_ADDRESS_HEADER);
  if (viewer === null) {
    return { type: "missing" };
  }
  return viewerAddress(viewer) === address
    ? { type: "same", address, secret }
    : { type: "different" };
};

type PageReaderHeadersOptions = {
  count: (kind: PageReaderCount) => void;
  headers: PageHeaders;
  nowMs: number;
};

/** The header that tells the API whose page a read is made for. */
export const pageReaderHeaders = ({
  count,
  headers,
  nowMs,
}: PageReaderHeadersOptions): Record<string, string> => {
  const reader = pageReaderOf(headers);
  if (reader.type === "no-edge") {
    return {};
  }
  count(reader.type);
  return reader.type === "same"
    ? {
        [READER_SEAL_HEADER]: sealReaderAddress({
          address: reader.address,
          nowMs,
          secret: reader.secret,
        }),
      }
    : {};
};

/**
 * Who the API charges the page's reads to, spelled as its budgets count them;
 * `null` for the web server itself. Only for comparing requests in memory:
 * never part of a page, a cache key, a log or an answer.
 */
export const pageReaderBudgetOf = (headers: PageHeaders): string | null => {
  const reader = pageReaderOf(headers);
  return reader.type === "same"
    ? normalizeRateLimitClientAddress(reader.address)
    : null;
};

type PageReaderLogOptions = {
  intervalMs: number;
  schedule: ScheduleTimeout;
  writeDiagnostic: (line: string) => void;
};

/** The edge adds the viewer address to every page here. */
const CONFIRMED_PATH = /^\/law(?:\/|$)/u;

type CountedPage = { kind: PageReaderCount; pathname: string };

/**
 * Counts pages by kind and logs the counts of each interval at its end, never
 * an address. One page without the viewer address is only counted. When no
 * page under /law had it, their readers share the web server's budget again,
 * so that is a warning.
 */
export const createPageReaderLog = ({
  intervalMs,
  schedule,
  writeDiagnostic,
}: PageReaderLogOptions) => {
  let counts = NO_PAGES;
  let law = NO_PAGES;
  const flush = () => {
    const isUnconfirmed = law.missing > 0 && law.same === 0;
    const severity =
      isUnconfirmed || counts.different + counts.unreadable > 0
        ? "WARNING"
        : "INFO";
    const line = JSON.stringify({
      severity,
      message: "ssr.page_reader",
      ...counts,
      lawSame: law.same,
      lawMissing: law.missing,
    });
    // Before the write: the next page starts a new interval even if it fails.
    counts = NO_PAGES;
    law = NO_PAGES;
    writeDiagnostic(`${line}\n`);
  };
  return ({ kind, pathname }: CountedPage): void => {
    if (counts === NO_PAGES) {
      schedule(flush, intervalMs);
    }
    counts = { ...counts, [kind]: counts[kind] + 1 };
    if (CONFIRMED_PATH.test(pathname)) {
      law = { ...law, [kind]: law[kind] + 1 };
    }
  };
};
