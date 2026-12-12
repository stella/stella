import { afterEach } from "bun:test";

// The work pools and their refusal counts are the process's, and one test
// process runs many files. Every test leaves a fresh admission for the next
// one; the reset panics on work still in flight, so a test that leaks a
// held slot fails where it leaked instead of in a later file.
//
// Imported when the first test ends, not here: this preload runs before the
// test environment preload, and the admission reads the environment.
afterEach(async () => {
  const { resetWorkAdmissionForTesting } =
    await import("../lib/load/work-admission");
  resetWorkAdmissionForTesting();
});
