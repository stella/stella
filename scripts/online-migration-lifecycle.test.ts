import { describe, expect, test } from "bun:test";

import {
  lapsedExemptions,
  lifecycleFindings,
} from "./online-migration-lifecycle";

const entry = (lifecycle: string | undefined, body = "values: []") =>
  [
    "export default {",
    '  id: "fixture",',
    "  revision: 1,",
    ...(lifecycle === undefined ? [] : [`  lifecycle: "${lifecycle}",`]),
    '  type: "indexes",',
    `  ${body},`,
    "} satisfies OnlineMigrationEntry;",
    "",
  ].join("\n");

const PATH = "apps/api/src/db/online-migration-entries/fixture.ts";
const findingsFor = ({
  text,
  released,
  exemptions = {},
}: {
  text: string;
  released: string | undefined;
  exemptions?: Record<string, string>;
}) =>
  lifecycleFindings({
    entries: [{ path: PATH, text }],
    readAtRelease: () => released,
    release: "v1.0.0",
    exemptions,
  });

describe("online migration lifecycle", () => {
  test("a finalized entry needs the promoted release to carry it unchanged", () => {
    // Released before the lifecycle field existed: same entry, no line.
    expect(
      findingsFor({ text: entry("finalized"), released: entry(undefined) }),
    ).toEqual([]);
    expect(
      findingsFor({ text: entry("finalized"), released: undefined }),
    ).toHaveLength(1);
    expect(
      findingsFor({
        text: entry("finalized", "values: [changed]"),
        released: entry(undefined),
      }),
    ).toHaveLength(1);
  });

  test("a pending entry is always allowed, and an entry must declare one", () => {
    expect(
      findingsFor({ text: entry("pending"), released: undefined }),
    ).toEqual([]);
    expect(
      findingsFor({ text: entry("pending"), released: entry("finalized") }),
    ).toEqual([]);
    expect(
      findingsFor({ text: entry(undefined), released: undefined }),
    ).toEqual([`${PATH}: declares no lifecycle`]);
  });

  test("an exemption finalizes early with a reason, and lapses once released", () => {
    const reason = "An ON CONFLICT arbiter the same release writes through.";
    expect(
      findingsFor({
        text: entry("finalized"),
        released: undefined,
        exemptions: { [PATH]: reason },
      }),
    ).toEqual([]);
    expect(
      findingsFor({
        text: entry("finalized"),
        released: undefined,
        exemptions: { [PATH]: "short" },
      }),
    ).toHaveLength(1);
    expect(
      findingsFor({
        text: entry("finalized"),
        released: entry(undefined),
        exemptions: { [PATH]: reason },
      }),
    ).toHaveLength(1);
    expect(
      lifecycleFindings({
        entries: [],
        readAtRelease: () => undefined,
        release: "v1.0.0",
        exemptions: { [PATH]: reason },
      }),
    ).toHaveLength(1);
  });

  test("--write drops exactly the lapsed exemptions and leaves every other finding", () => {
    const reason = "An ON CONFLICT arbiter the same release writes through.";
    const released = {
      absent: undefined,
      same: entry(undefined),
      changed: entry(undefined, "values: [changed]"),
    };
    const cases = ["finalized", "pending"].flatMap((lifecycle) =>
      Object.entries(released).map(([kind, text], index) => ({
        path: `apps/api/src/db/online-migration-entries/${lifecycle}-${kind}-${String(index)}.ts`,
        text: entry(lifecycle),
        released: text,
      })),
    );
    const options = {
      entries: cases,
      readAtRelease: (path: string) =>
        cases.find((candidate) => candidate.path === path)?.released,
      release: "v1.0.0",
      exemptions: Object.fromEntries(cases.map(({ path }) => [path, reason])),
    };
    const lapsed = lapsedExemptions(options);
    expect(lapsed).toEqual([
      "apps/api/src/db/online-migration-entries/finalized-same-1.ts",
    ]);

    const before = lifecycleFindings(options);
    const pruned = {
      ...options,
      exemptions: Object.fromEntries(
        Object.entries(options.exemptions).filter(
          ([path]) => !lapsed.includes(path),
        ),
      ),
    };
    const after = lifecycleFindings(pruned);
    expect(after).toEqual(
      before.filter((finding) => !finding.includes("carries this entry")),
    );
    // A fixed point: a second write finds nothing more to drop.
    expect(lapsedExemptions(pruned)).toEqual([]);
  });
});
