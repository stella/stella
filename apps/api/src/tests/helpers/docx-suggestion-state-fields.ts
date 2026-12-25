import { createTestClock } from "@stll/test-kit";

import type { DocxSuggestionStatus } from "@/api/db/schema";

const clock = createTestClock();

/** What a suggestion records about its decision in that status. */
export const docxSuggestionStateFields = <TStatus extends DocxSuggestionStatus>(
  status: TStatus,
) => ({
  status,
  resolvedAt: status === "pending" ? null : new Date(clock.now()),
});
