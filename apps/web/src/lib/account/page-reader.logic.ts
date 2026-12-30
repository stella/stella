import { isIP } from "node:net";

import { ORIGIN_VERIFY_HEADER } from "@stll/api-contract/edge-headers";
import {
  READER_SEAL_HEADER,
  sealReaderAddress,
} from "@stll/api-contract/reader-address-seal";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";

import { coalesceSsrRefusalLog } from "@/ssr-admission";

/**
 * The viewer's address and port, on the paths the edge adds it to. It is never
 * taken for the reader's address: it can only withhold the seal.
 */
const VIEWER_ADDRESS_HEADER = "cloudfront-viewer-address";

/**
 * How the two places that name a page's reader compare. `missing` is a path
 * the edge adds no viewer address to; `different` and `unreadable` send no
 * seal, so the page's reads are charged to the web server.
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

type PageReaderHeadersOptions = {
  count: (kind: PageReaderCount) => void;
  /** The headers of the page request. */
  headers: Pick<Headers, "get">;
  nowMs: number;
};

/**
 * The header that tells the API whose page a read is made for. The edge and
 * the load balancer each append the address they were called from, so the
 * reader is the second entry from the end; what a reader writes into the
 * header themselves stands before it.
 */
export const pageReaderHeaders = ({
  count,
  headers,
  nowMs,
}: PageReaderHeadersOptions): Record<string, string> => {
  const secret = headers.get(ORIGIN_VERIFY_HEADER);
  if (secret === null || secret === "") {
    return {};
  }
  const forwarded = headers.get("x-forwarded-for")?.split(",").at(-2)?.trim();
  const reader = forwarded === undefined ? null : canonicalAddress(forwarded);
  if (reader === null) {
    count("unreadable");
    return {};
  }
  const viewer = headers.get(VIEWER_ADDRESS_HEADER);
  if (viewer !== null && viewerAddress(viewer) !== reader) {
    count("different");
    return {};
  }
  count(viewer === null ? "missing" : "same");
  return {
    [READER_SEAL_HEADER]: sealReaderAddress({ address: reader, nowMs, secret }),
  };
};

type PageReaderLogOptions = {
  intervalMs: number;
  schedule: ScheduleTimeout;
  writeDiagnostic: (line: string) => void;
};

/** Counts pages by kind and logs the counts, never an address. */
export const createPageReaderLog = ({
  intervalMs,
  schedule,
  writeDiagnostic,
}: PageReaderLogOptions) => {
  let counts = NO_PAGES;
  const log = coalesceSsrRefusalLog({
    intervalMs,
    schedule,
    flush: () => {
      if (counts === NO_PAGES) {
        return false;
      }
      const severity =
        counts.different + counts.unreadable > 0 ? "WARNING" : "INFO";
      writeDiagnostic(
        `${JSON.stringify({ severity, message: "ssr.page_reader", ...counts })}\n`,
      );
      counts = NO_PAGES;
      return true;
    },
  });
  return (kind: PageReaderCount): void => {
    counts = { ...counts, [kind]: counts[kind] + 1 };
    log();
  };
};
