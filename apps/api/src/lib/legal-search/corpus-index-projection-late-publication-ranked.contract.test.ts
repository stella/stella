import { describe } from "bun:test";

import { describeLatePublication } from "@/api/tests/helpers/corpus-late-publication-suite";

// A generation whose readers rank every copy the index holds. Opt-in like the other engine suites
// (`corpus-late-publication-suite.ts`).
describe.skipIf(process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] !== "true")(
  "legislation",
  () => {
    describeLatePublication("legislation");
  },
);
