import { afterEach } from "bun:test";

import {
  fixAdmissionRssForTesting,
  resetLoadedWorkAdmissionForTesting,
} from "../lib/load/work-admission-test-state";

// A test about memory pressure passes its own reading.
fixAdmissionRssForTesting(0);

// The work pools and their refusal counts are the process's, and one test
// process runs many files. Every test leaves a fresh admission for the next
// one; the reset panics on work still in flight, so a test that leaks a
// held slot fails where it leaked instead of in a later file. A process that
// never loaded the admission has nothing to reset.
afterEach(resetLoadedWorkAdmissionForTesting);
