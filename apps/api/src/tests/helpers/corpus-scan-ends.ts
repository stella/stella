import {
  CORPUS_INDEX_SCAN_BUDGETS,
  scanPageEnd,
} from "@/api/lib/legal-search/corpus-index-pagination";

/**
 * Every way a scan ends a result list, as its page reports it. Built from the
 * list of budgets, so a budget added later is one more case in every suite
 * that reads these.
 */
export const CORPUS_SCAN_ENDS = [
  {
    name: "a scan that read every match",
    stopped: false,
    end: scanPageEnd({ type: "exhausted", groups: [] }),
  },
  ...CORPUS_INDEX_SCAN_BUDGETS.map((budget) => ({
    name: `the ${budget} budget`,
    stopped: true,
    end: scanPageEnd({ type: "budget", budget }),
  })),
];
