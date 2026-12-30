import { scheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { Temporal } from "@stll/time";

import {
  createPageReaderLog,
  pageReaderHeaders,
} from "@/lib/account/page-reader.logic";

const LOG_INTERVAL_MS = 60_000;

const logPageReader = createPageReaderLog({
  intervalMs: LOG_INTERVAL_MS,
  schedule: scheduleTimeout,
  writeDiagnostic: (line) => {
    process.stderr.write(line);
  },
});

const countedPages = new WeakSet<Request>();

/** A new seal for every read; the page itself is counted once. */
export const pageReaderHeadersOf = (page: Request): Record<string, string> =>
  pageReaderHeaders({
    count: (kind) => {
      if (!countedPages.has(page)) {
        countedPages.add(page);
        logPageReader({ kind, pathname: new URL(page.url).pathname });
      }
    },
    headers: page.headers,
    nowMs: Temporal.Now.instant().epochMilliseconds,
  });
