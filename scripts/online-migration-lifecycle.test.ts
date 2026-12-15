import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import nodePath from "node:path";

import {
  ENTRY_REGISTRY_FILE,
  indexesBuiltBy,
  parseEntryRegistry,
  type RegisteredEntry,
  registeredEntryOf,
  serializeEntryRegistry,
} from "./online-migration-entry-registry";
import {
  lapsedExemptions,
  lifecycleFindings,
  lifecycleRegressions,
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

const ROOT = nodePath.join(import.meta.dir, "..");
const committedRegistry = () =>
  parseEntryRegistry(
    readFileSync(
      nodePath.join(ROOT, "apps/api/src/db/online-migration-entries.gen.json"),
      "utf-8",
    ),
    ENTRY_REGISTRY_FILE,
  );

describe("an index finalized at the base", () => {
  type Lifecycle = RegisteredEntry["lifecycle"];
  const index = (name: string, columns = "id", isUnique = false) => ({
    name,
    tableName: "fixture",
    isUnique,
    definitionBody: `ON public.fixture USING btree (${columns})`,
  });
  const plain = (
    lifecycle: Lifecycle,
    { id = "indexes-a", indexes = [index("a_idx")] } = {},
  ): RegisteredEntry => ({ id, lifecycle, type: "indexes", indexes });
  const cutover = (
    lifecycle: Lifecycle,
    {
      id = "cutovers-a",
      legacy = index("a_idx"),
      final = index("a_idx", "id DESC"),
    } = {},
  ): RegisteredEntry => ({
    id,
    lifecycle,
    type: "cutovers",
    cutovers: [
      { legacy, staged: { ...final, name: "a_idx_replacement" }, final },
    ],
  });
  const regressions = (base: RegisteredEntry[], head: RegisteredEntry[]) =>
    lifecycleRegressions({ base, head });

  test("never becomes pending again in its own entry", () => {
    for (const indexes of [
      [index("a_idx")],
      [index("a_idx", "id, name")],
      [index("b_idx")],
      [],
    ]) {
      expect(
        regressions([plain("finalized")], [plain("pending", { indexes })]),
      ).toEqual([expect.stringContaining("indexes-a: pending, but finalized")]);
    }
    expect(regressions([cutover("finalized")], [cutover("pending")])).toEqual([
      expect.stringContaining("cutovers-a: pending, but finalized"),
    ]);
  });

  test("never becomes pending again in another entry, changed or not", () => {
    for (const indexes of [
      [index("a_idx")],
      [index("a_idx", "id, name")],
      [index("b_idx"), index("a_idx")],
    ]) {
      const moved = plain("pending", { id: "indexes-moved", indexes });
      for (const head of [[moved], [plain("finalized"), moved]]) {
        expect(regressions([plain("finalized")], head)).toEqual([
          expect.stringContaining("indexes-a built a_idx and is finalized"),
        ]);
      }
    }
  });

  test("gives way only to a cutover that changes its definition", () => {
    const base = [plain("finalized")];
    // The finalized entry stays or is gone; the answer is the same.
    for (const kept of [[], base]) {
      const replaced = (options: Parameters<typeof cutover>[1]) =>
        regressions(base, [...kept, cutover("pending", options)]);
      expect(replaced({})).toEqual([]);
      expect(replaced({ final: index("a_idx", "id", true) })).toEqual([]);
      // The cutover states another legacy definition than the base built.
      expect(
        replaced({ legacy: index("a_idx", "name"), final: index("a_idx") }),
      ).toEqual([expect.stringContaining("indexes-a built a_idx")]);
      expect(
        replaced({ legacy: index("a_idx"), final: index("a_idx") }),
      ).toEqual([expect.stringContaining("changes no definition")]);
    }
  });

  test("that a cutover rebuilt never takes a second pending entry", () => {
    const base = [cutover("finalized"), plain("finalized")];
    for (const ordered of [base, base.toReversed()]) {
      expect(
        regressions(ordered, [
          ...base,
          cutover("pending", {
            id: "cutovers-again",
            final: index("a_idx", "id DESC"),
          }),
        ]),
      ).toEqual([expect.stringContaining("cutovers-a built a_idx")]);
    }
  });

  test("leaves forward moves, new indexes and other entry types alone", () => {
    expect(regressions([plain("pending")], [plain("pending")])).toEqual([]);
    expect(regressions([plain("pending")], [plain("finalized")])).toEqual([]);
    expect(
      regressions(
        [plain("finalized")],
        [plain("pending", { id: "indexes-b", indexes: [index("b_idx")] })],
      ),
    ).toEqual([]);
    for (const type of [
      "constraints",
      "maintenance",
      "repairs",
      "replacements",
    ] as const) {
      expect(
        regressions(
          [{ id: "other", lifecycle: "finalized", type }],
          [{ id: "other", lifecycle: "pending", type }],
        ),
      ).toEqual([]);
    }
  });

  test("is refused for every committed index, and no committed entry regresses", () => {
    const committed = committedRegistry();
    expect(regressions([...committed], [...committed])).toEqual([]);
    const building = committed.filter(
      (registered) => indexesBuiltBy(registered).length > 0,
    );
    expect(building.length).toBeGreaterThan(0);
    for (const built of building) {
      const finalized: RegisteredEntry = { ...built, lifecycle: "finalized" };
      const moved: RegisteredEntry = {
        ...built,
        id: "moved",
        lifecycle: "pending",
      };
      expect(regressions([finalized], [moved]), built.id).toHaveLength(1);
    }
  });
});

describe("the registry of online migration entries", () => {
  test("records an evaluated entry and refuses one it cannot", () => {
    const index = {
      name: "a_idx",
      tableName: "fixture",
      isUnique: false,
      definitionBody: "ON public.fixture USING btree (id)",
    };
    const evaluated = {
      id: "indexes-a",
      revision: 1,
      lifecycle: "pending",
      type: "indexes",
      values: [{ createSql: "CREATE INDEX", introducedBy: "a", ...index }],
    };
    expect(registeredEntryOf(evaluated)).toEqual({
      success: true,
      entry: {
        id: "indexes-a",
        lifecycle: "pending",
        type: "indexes",
        indexes: [index],
      },
    });
    for (const malformed of [
      undefined,
      {},
      { ...evaluated, type: "unknown" },
      { ...evaluated, lifecycle: "done" },
      { ...evaluated, values: undefined },
      { ...evaluated, values: [{ ...index, name: undefined }] },
      { ...evaluated, values: [{ ...index, definitionBody: 1 }] },
      { ...evaluated, type: "cutovers", values: [{ final: index }] },
    ]) {
      expect(registeredEntryOf(malformed).success).toBe(false);
    }
  });

  test("reads back what it writes, and nothing else", () => {
    const committed = committedRegistry();
    expect(
      parseEntryRegistry(serializeEntryRegistry(committed), "copy"),
    ).toEqual(committed);
    expect(() => parseEntryRegistry("{}", "a registry")).toThrow("a registry");
  });
});
