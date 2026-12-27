import type { Logger } from "drizzle-orm";

import { queryCountLogger } from "@/api/lib/db-query-counter";

/** The database counts each statement once. Observers track their own metrics. */
export const testQueryLogger = (observer: Logger): Logger => ({
  logQuery: (query, params) => {
    queryCountLogger.logQuery(query, params);
    if (observer !== queryCountLogger) {
      observer.logQuery(query, params);
    }
  },
});
