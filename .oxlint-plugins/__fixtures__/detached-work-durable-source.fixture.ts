// Passive regression fixture for `detached-work-durable-source/detached-work-durable-source`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

declare const detached: (work: () => unknown, context: string) => void;
declare const work: () => Promise<void>;

// --- Flagged: nothing says what makes up for lost work ---
// oxlint-disable-next-line detached-work-durable-source/detached-work-durable-source
detached(work, "fixture.no-source");

// recovered-by: fixture.unknownTask
// oxlint-disable-next-line detached-work-durable-source/detached-work-durable-source
detached(work, "fixture.unknown-task");

// loss-ok: todo
// oxlint-disable-next-line detached-work-durable-source/detached-work-durable-source
detached(work, "fixture.vague-reason");

// --- Allowed ---
// recovered-by: search.repairProjections
// expect-clean: detached-work-durable-source/detached-work-durable-source
detached(work, "fixture.recovered");

// loss-ok: the next page load warms the same cache
// expect-clean: detached-work-durable-source/detached-work-durable-source
detached(work, "fixture.loss-accepted");
