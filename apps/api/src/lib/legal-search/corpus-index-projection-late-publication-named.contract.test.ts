import { describe } from "bun:test";

import { describeLatePublication } from "@/api/tests/helpers/corpus-late-publication-suite";

// A generation whose readers address the copy a state names. Opt-in like the other engine suites
// (`corpus-late-publication-suite.ts`).
describe.skipIf(process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] !== "true")(
  "case_law",
  () => {
    describeLatePublication("case_law");
  },
);
