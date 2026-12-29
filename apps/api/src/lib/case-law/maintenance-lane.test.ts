import { panic, Result } from "better-result";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";
import {
  type Node,
  parseSource,
  walk as walkSyntax,
} from "@stll/scripts/src/syntax-tree";
import { createTestState } from "@stll/test-state";

import * as connection from "@/api/db/long-running-connection";
import { envBase } from "@/api/env-base";
import type { createEuCompletionStore } from "@/api/handlers/case-law/ingestion/eu-completion-store";
import {
  createMaintenanceLaneSession,
  enterCaseLawMaintenanceLane,
  holdCaseLawMaintenanceLane,
  holdCaseLawMaintenanceLaneWithin,
  laneEntryFailure,
  openCaseLawReadOnlySession,
  withCaseLawReadTurn,
} from "@/api/lib/case-law/maintenance-lane";
import { CASE_LAW_MAINTENANCE_LANE_CHANNEL } from "@/api/lib/db/aggregate-lock";
import * as posture from "@/api/lib/db/assert-database-login-posture";
import { CASE_LAW_MAINTENANCE_LANE } from "@/api/lib/db/case-law-maintenance-lane-key";
import { logger } from "@/api/lib/observability/logger";

const testState = createTestState({ file: import.meta.path, config: envBase });

/** What a lane-line statement does, by the one thing only it contains. */
const lineStatementKind = (statement: string): string => {
  const kinds = [
    ["same_backend", "try from the line"],
    ["next.ticket", "draw a ticket"],
    ["pg_try_advisory_lock_shared", "join the line"],
    ["pg_advisory_unlock_shared", "leave the line"],
    ["<< 32) | $2::bigint)", "return the ticket"],
    ["CASE WHEN EXISTS", "try behind the line"],
    ["FROM pg_catalog.pg_locks l", "read the holder"],
  ] as const;
  return (
    kinds.find(([marker]) => statement.includes(marker))?.[1] ??
    panic(`Unexpected lane statement: ${statement}`)
  );
};

const HOLDER_ROW = {
  pid: 41,
  application_name: "bulk-load",
  backend_start: "2026-12-23 10:00:00+00",
  client_addr: null,
};

const API_SRC = path.resolve(import.meta.dir, "../..");
const SCRIPTS_DIR = path.join(API_SRC, "scripts");

/** The two doors; a case-law script imports at least one, and nothing else. */
const LANE_MODULE = "@/api/lib/case-law/maintenance-lane";
const DOORS = [
  "openMaintenanceLaneSession",
  "enterCaseLawMaintenanceLane",
  "openCaseLawReadOnlySession",
] as const;

/** The handles a script must not reach for directly: the "third way". */
const DIRECT_HANDLE_IMPORTS = [
  /import\s*\{[^}]*\b(?:rootDb|rlsDb)\b[^}]*\}\s*from\s*"@\/api\/db\/root"/u,
  /import\s*\{[^}]*\b(?:createIngestionDb|createScopedDb)\b[^}]*\}\s*from\s*"@\/api\/db\/scoped"/u,
] as const;

/**
 * Modules whose direct import marks a script as a case-law script. Direct,
 * not transitive: shared libraries reach these from almost anywhere, and a
 * script that writes through a helper imports that helper itself.
 */
const CASE_LAW_MODULE_PREFIXES = [
  "@/api/handlers/case-law/",
  "@/api/lib/case-law/",
  "@/api/lib/legal-search/",
] as const;

/** Direct references that mark a script as a case-law script. */
const CASE_LAW_TABLE_MARKERS = ["case_law_", "caseLaw"] as const;

/**
 * Modules through which a script can reach the database at all. Followed
 * transitively: a script that never imports one, directly or through a
 * helper, issues no statements and needs no door.
 */
const DATABASE_MODULES = [
  "@/api/db/root",
  "@/api/db/scoped",
  "@/api/db/long-running-connection",
] as const;

type EuCompletionStore = ReturnType<typeof createEuCompletionStore>;

/**
 * Scripts that write only their own job's control rows. A stop or approval
 * must not queue behind the job it controls, so these take no door; the
 * census checks they call nothing beyond the declared control methods.
 */
const CONTROL_PLANE_SCRIPTS = {
  "eu-completion-control.ts": {
    reason:
      "Writes only EU completion controls and supervised approvals; a stop must not wait behind the running tick.",
    methods: ["setControl", "approveSupervisedDryRun"],
  },
} as const satisfies Record<
  string,
  { reason: string; methods: readonly (keyof EuCompletionStore)[] }
>;

/**
 * The scheduled entries that take the lane as a periodic tick. A tick skips a
 * held lane and the next one catches up; anything an operator starts waits in
 * the queue (`bounded`) instead, so a skip never silently drops its work.
 */
const PERIODIC_LANE_TAKERS = {
  "eu-completion-tick.ts":
    "Bounded EU completion ticks; the next tick resumes.",
} as const satisfies Record<string, string>;

const BATCH_LANE_TAKERS = {
  "replay-tick-command.ts":
    "Replay keeps one reserved backend and takes the lane for each row.",
} as const satisfies Record<string, string>;

const PERIODIC_MODE = /\bmode:\s*"periodic"/u;
const LANE_SPECIFIER = /\/maintenance-lane(?:\.ts)?$/u;

/** How far the resolver follows imports when looking for database reach. */
const IMPORT_DEPTH_LIMIT = 6;

/**
 * Runtime import edges only: `import type` and `export type` carry no code,
 * so a planner that borrows a type from a storage module reaches no storage.
 */
const IMPORT_SPECIFIER =
  /(?:import|export)\s+(?!type\b)[^;]*?from\s*"([^"]+)"|import\s*\(\s*"([^"]+)"\s*\)/gu;

const scriptFiles = (): string[] =>
  readdirSync(SCRIPTS_DIR)
    .filter((name) => name.endsWith(".ts") && !name.includes(".test."))
    .toSorted();

const readSource = (name: string): string =>
  readFileSync(path.join(SCRIPTS_DIR, name), "utf-8");

const importBase = (fromFile: string, specifier: string): string | null => {
  if (specifier.startsWith("@/api/")) {
    return path.join(API_SRC, specifier.slice("@/api/".length));
  }
  if (specifier.startsWith(".")) {
    return path.resolve(path.dirname(fromFile), specifier);
  }
  return null;
};

const resolveImport = (fromFile: string, specifier: string): string | null => {
  const base = importBase(fromFile, specifier);
  if (base === null) {
    return null;
  }
  return (
    [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((file) =>
      existsSync(file),
    ) ?? null
  );
};

const importSpecifiers = (source: string): string[] => {
  const found: string[] = [];
  for (const match of source.matchAll(IMPORT_SPECIFIER)) {
    const specifier = match[1] ?? match[2];
    if (specifier !== undefined) {
      found.push(specifier);
    }
  }
  return found;
};

type ScannedModule = {
  imports: readonly { specifier: string; resolved: string | null }[];
  doors: readonly string[];
};

const scannedModules = new Map<string, ScannedModule>();

/**
 * One file's imports and doors, read and parsed once. The scripts share most
 * of their import graphs, so reading per script costs scripts times files.
 */
const scanModule = (file: string): ScannedModule => {
  const known = scannedModules.get(file);
  if (known !== undefined) {
    return known;
  }
  const source = readFileSync(file, "utf-8");
  const scanned = {
    imports: importSpecifiers(source).map((specifier) => ({
      specifier,
      resolved: resolveImport(file, specifier),
    })),
    doors: doorsImported(source),
  };
  scannedModules.set(file, scanned);
  return scanned;
};

type ImportGraph = {
  /** Every file reachable from the entry, the entry itself included. */
  files: readonly string[];
  specifiers: ReadonlySet<string>;
};

/** Everything reachable from a file through relative and alias imports. */
const importGraph = (entry: string): ImportGraph => {
  const files = new Set<string>();
  const specifiers = new Set<string>();
  const walk = (file: string, depth: number): void => {
    if (depth > IMPORT_DEPTH_LIMIT || files.has(file)) {
      return;
    }
    files.add(file);
    for (const { specifier, resolved } of scanModule(file).imports) {
      specifiers.add(specifier);
      if (resolved !== null) {
        walk(resolved, depth + 1);
      }
    }
  };
  walk(entry, 0);
  return { files: [...files], specifiers };
};

const isCaseLawScript = (name: string): boolean => {
  const source = readSource(name);
  return (
    CASE_LAW_TABLE_MARKERS.some((marker) => source.includes(marker)) ||
    importSpecifiers(source).some((specifier) =>
      CASE_LAW_MODULE_PREFIXES.some((prefix) => specifier.startsWith(prefix)),
    )
  );
};

/** Whether a script can issue a statement: it imports a database module or opens a door. */
const reachesDatabase = (name: string): boolean => {
  const { specifiers } = importGraph(path.join(SCRIPTS_DIR, name));
  return (
    specifiers.has(LANE_MODULE) ||
    DATABASE_MODULES.some((module) => specifiers.has(module))
  );
};

/** The doors one file's own source opens. */
const doorsImported = (source: string): string[] =>
  source.includes(`from "${LANE_MODULE}"`)
    ? DOORS.filter((door) => new RegExp(`\\b${door}\\b`, "u").test(source))
    : [];

/**
 * The doors a script opens, in its body or in a helper it runs its pass
 * inside. Followed as far as database reach is followed: a script that asks
 * a shared bootstrap for the lane enters it exactly once, and a body-only
 * census would read that one entry as no entry at all.
 */
const doorsOpened = (name: string): string[] =>
  importGraph(path.join(SCRIPTS_DIR, name)).files.flatMap((file) => [
    ...scanModule(file).doors,
  ]);

describe("case-law maintenance lane", () => {
  test("an aborted bounded door refuses work before database initialization", async () => {
    const controller = new AbortController();
    controller.abort();
    const rejected1 = await Result.tryPromise({
      try: async () =>
        await enterCaseLawMaintenanceLane({
          mode: "bounded",
          laneWaitMs: 5000,
          workTimeoutMs: 10_000,
          signal: controller.signal,
          statementTimeout: 5000,
          lockTimeout: 5000,
          work: async () => "must not run",
        }),
      catch: (cause) => cause,
    });
    expect(rejected1.isErr()).toBe(true);
    if (rejected1.isErr()) {
      expect(rejected1.error).toBeInstanceOf(Error);
      if (rejected1.error instanceof Error) {
        expect(rejected1.error.message).toContain("abort");
      }
    }
  });

  test("only declared batch scripts import session handles and each imports the lane acquire", () => {
    const handles: string[] = [];
    const acquisitions: string[] = [];
    const unsupported: string[] = [];
    const scripts = readdirSync(SCRIPTS_DIR, {
      encoding: "utf-8",
      recursive: true,
    })
      .filter((name) => name.endsWith(".ts") && !name.includes(".test."))
      .toSorted();
    for (const name of scripts) {
      const source = readSource(name);
      if (!source.includes("maintenance-lane")) {
        continue;
      }
      const { program, comments } = parseSource(name, source);
      const imports = new Set<string>();
      // A computed specifier could name the lane: it fails closed.
      const namesLane = (specifier: Node | undefined): boolean => {
        if (specifier === undefined) {
          return false;
        }
        let text: string | null | undefined;
        if (
          specifier.type === "Literal" &&
          typeof specifier.value === "string"
        ) {
          text = specifier.value;
        } else if (
          specifier.type === "TemplateLiteral" &&
          specifier.expressions.length === 0
        ) {
          text = specifier.quasis[0]?.value.cooked;
        }
        return typeof text !== "string" || LANE_SPECIFIER.test(text);
      };
      walkSyntax(program, (node) => {
        if (
          node.type === "ImportDeclaration" &&
          LANE_SPECIFIER.test(node.source.value) &&
          node.importKind !== "type"
        ) {
          const named = node.specifiers.filter(
            (specifier) => specifier.type === "ImportSpecifier",
          );
          // `import {} from` names nothing; a default or namespace import
          // or a bare `import "…"` is unsupported.
          const clause = comments
            .filter(
              (comment) =>
                comment.start >= node.start && comment.end <= node.source.start,
            )
            .reduceRight(
              (text, comment) =>
                text.slice(0, comment.start - node.start) +
                text.slice(comment.end - node.start),
              source.slice(node.start, node.source.start),
            );
          const braces = clause.includes("{");
          if (
            node.specifiers.some(
              (specifier) => specifier.type === "ImportNamespaceSpecifier",
            ) ||
            !braces
          ) {
            unsupported.push(name);
          } else {
            for (const item of named) {
              if (item.importKind !== "type") {
                imports.add(
                  item.imported.type === "Identifier"
                    ? item.imported.name
                    : item.imported.value,
                );
              }
            }
          }
        }
        if (
          (node.type === "ImportExpression" && namesLane(node.source)) ||
          (node.type === "CallExpression" &&
            node.callee.type === "Identifier" &&
            node.callee.name === "require" &&
            namesLane(node.arguments.at(0)))
        ) {
          unsupported.push(name);
        }
      });
      if (imports.has("createMaintenanceSessionHandles")) {
        handles.push(name);
      }
      if (imports.has("acquireMaintenanceBatchLane")) {
        acquisitions.push(name);
      }
    }
    const allowed = Object.keys(BATCH_LANE_TAKERS).toSorted();
    expect(unsupported).toEqual([]);
    expect(handles).toEqual(allowed);
    expect(acquisitions).toEqual(allowed);
  });

  // The structural rule: a case-law script that can reach the database does
  // so through one of the two doors and nothing else. A script that imports
  // a handle directly has found a third way and fails here; one that opens
  // no door yet reaches the database has found another, which is the same
  // finding from the other side. Pure planners and formatters reach nothing
  // and need nothing.
  test("every case-law script uses a door and never a direct handle", () => {
    const findings: string[] = [];
    let caseLawScripts = 0;
    for (const name of scriptFiles()) {
      if (
        !isCaseLawScript(name) ||
        !reachesDatabase(name) ||
        Object.hasOwn(CONTROL_PLANE_SCRIPTS, name)
      ) {
        continue;
      }
      caseLawScripts += 1;
      const source = readSource(name);
      if (doorsOpened(name).length === 0) {
        findings.push(`${name}: opens no door`);
      }
      if (DIRECT_HANDLE_IMPORTS.some((pattern) => pattern.test(source))) {
        findings.push(`${name}: imports a database handle directly`);
      }
    }
    expect(caseLawScripts).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  });

  // A control-plane script stops or approves a job that may hold the lane,
  // so it must never wait for the lane: it opens no door, and its only
  // writes are the control methods it declares.
  test("control-plane scripts open no door and call only their declared control methods", () => {
    const findings: string[] = [];
    for (const [name, { methods }] of Object.entries(CONTROL_PLANE_SCRIPTS)) {
      if (!scriptFiles().includes(name) || !reachesDatabase(name)) {
        findings.push(`${name}: stale control-plane exemption`);
        continue;
      }
      if (doorsOpened(name).length > 0) {
        findings.push(`${name}: a control-plane script opens a door`);
      }
      const called = Array.from(
        readSource(name).matchAll(/\bstore\.(\w+)\(/gu),
        (match) => match[1] ?? "",
      );
      const declared: readonly string[] = methods;
      for (const method of called) {
        if (!declared.includes(method)) {
          findings.push(`${name}: calls undeclared store method ${method}`);
        }
      }
    }
    expect(findings).toEqual([]);
  });

  // The inverse: a door only belongs in a case-law script, so the census
  // cannot be padded by a tool that took the lane for no reason.
  test("only case-law scripts open a door", () => {
    const strays = scriptFiles().filter(
      (name) =>
        doorsImported(readSource(name)).length > 0 && !isCaseLawScript(name),
    );
    expect(strays).toEqual([]);
  });

  // The resolver must actually follow imports, or the census above is a
  // grep in disguise: a script that writes only through an imported helper
  // is still a case-law script.
  test("the census follows helper imports, not only the script body", () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the census is checked on a script it finds only through a helper import
    const source = readSource("case-law-source-total.ts");
    expect(
      CASE_LAW_TABLE_MARKERS.some((marker) => source.includes(marker)),
    ).toBe(false);
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the census is checked on a script it finds only through a helper import
    expect(isCaseLawScript("case-law-source-total.ts")).toBe(true);
  });

  // The same for the door, or a script that enters the lane in a shared
  // bootstrap reads as a script that never enters it.
  test("a door opened in a helper counts as the script's door", () => {
    const source = readSource("backfill-cz-us-judges.ts");
    expect(doorsImported(source)).toEqual([]);
    expect(doorsOpened("backfill-cz-us-judges.ts")).toContain(
      "enterCaseLawMaintenanceLane",
    );
  });

  // The mode is chosen at each call site; this keeps the periodic one to the
  // entries that really run on a schedule.
  test("only declared scheduled ticks take the lane as periodic", () => {
    const periodic = scriptFiles().filter((name) =>
      PERIODIC_MODE.test(readSource(name)),
    );
    expect(periodic).toEqual(Object.keys(PERIODIC_LANE_TAKERS).toSorted());
  });

  test("the lane key names its domain and lane apart from the graph lock", () => {
    expect(CASE_LAW_MAINTENANCE_LANE).toEqual({
      domain: "case_law",
      lane: "maintenance",
    });
  });

  // Session semantics on a fake lock connection: the lane is tried before the
  // hold is returned, release unlocks then closes, and a release the server
  // does not confirm is an invariant failure.
  test("hold locks, release unlocks and closes", async () => {
    const calls: string[] = [];
    const fake = {
      unsafe: async (statement: string, values?: readonly string[]) => {
        calls.push(`${statement} ${JSON.stringify(values)}`);
        return await Promise.resolve([{ granted: true, released: true }]);
      },
      end: async () => {
        calls.push("end");
        await Promise.resolve();
      },
    };
    const hold = await holdCaseLawMaintenanceLane({ sql: fake, now: () => 0 });
    expect(hold.waitedMs).toBe(0);
    expect(calls).toHaveLength(1);
    // The first try, behind the line: refused while anyone stands in it.
    expect(calls[0]).toContain(
      "pg_try_advisory_lock(hashtext($3::text), hashtext($4::text))",
    );
    expect(calls[0]).toEndWith(
      '["case_law","maintenance_line","case_law","maintenance"]',
    );
    expect(calls.join("\n")).not.toMatch(/pg_advisory_lock\(/u);
    await hold.release();
    const release = calls.at(-2) ?? panic("Expected the release statement");
    expect(release).toStartWith(
      "SELECT pg_advisory_unlock(hashtext($1), hashtext($2)) AS released,",
    );
    // The release is announced on the lane's channel to whoever is in line.
    expect(release).toContain("pg_notify($5, '')");
    expect(release).toEndWith(
      JSON.stringify([
        "case_law",
        "maintenance",
        "case_law",
        "maintenance_line",
        CASE_LAW_MAINTENANCE_LANE_CHANNEL,
      ]),
    );
    expect(calls.at(-1)).toBe("end");
  });

  test("connection admission is timed and warned before the advisory lock", async () => {
    let clock = 0;
    const schedule = spyOn(globalThis, "setTimeout");
    const clear = spyOn(globalThis, "clearTimeout");
    const fake = {
      unsafe: async () => [{ granted: true, released: true }],
      end: async () => {},
    };
    try {
      const hold = await holdCaseLawMaintenanceLane({
        now: () => clock,
        openConnection: async () => {
          expect(schedule).toHaveBeenCalledWith(expect.any(Function), 30_000);
          clock = 250;
          return fake;
        },
      });
      expect(hold.waitedMs).toBe(250);
      expect(clear).toHaveBeenCalledTimes(1);
      await hold.release();
    } finally {
      schedule.mockRestore();
      clear.mockRestore();
    }
  });

  test("failed connection admission clears the wait warning", async () => {
    const schedule = spyOn(globalThis, "setTimeout");
    const clear = spyOn(globalThis, "clearTimeout");
    const failure = new TypeError("Connection admission failed");
    try {
      const rejected = await rejectionOf(
        holdCaseLawMaintenanceLane({
          openConnection: async () => {
            expect(schedule).toHaveBeenCalledWith(expect.any(Function), 30_000);
            throw failure;
          },
        }),
      );
      expect(rejected).toBe(failure);
      expect(clear).toHaveBeenCalledTimes(1);
    } finally {
      schedule.mockRestore();
      clear.mockRestore();
    }
  });

  test("a release the server does not confirm panics", async () => {
    const fake = {
      unsafe: async (statement: string) =>
        await Promise.resolve(
          statement.includes("unlock")
            ? [{ released: false }]
            : [{ granted: true }],
        ),
      end: async () => {
        await Promise.resolve();
      },
    };
    const hold = await holdCaseLawMaintenanceLane({ sql: fake, now: () => 0 });
    expect(await rejectionOf(hold.release())).toHaveProperty(
      "message",
      expect.stringContaining("Maintenance lane was not held"),
    );
  });

  test("a failed lane acquisition closes its session", async () => {
    const failure = new TypeError("Lane acquisition failed");
    let closed = 0;
    const result = await rejectionOf(
      holdCaseLawMaintenanceLane({
        sql: {
          unsafe: async () => {
            throw failure;
          },
          end: async () => {
            closed += 1;
          },
        },
      }),
    );
    expect(result).toBe(failure);
    expect(closed).toBe(1);
  });

  // The line retires a session that cannot join or leave it, and the failed
  // hold retires its session too: one ending, and the line's own failure.
  for (const failing of [
    "join the line",
    "draw a ticket",
    "return the ticket",
    "leave the line",
  ]) {
    test(`a hold that fails to ${failing} ends its session once and raises that failure`, async () => {
      const failure = new TypeError(`Failed to ${failing}`);
      const replies: Record<string, Record<string, unknown>> = {
        "try behind the line": { granted: false },
        "join the line": { granted: true, pid: 7 },
        "draw a ticket": { ticket: 1, granted: true },
        "read the holder": HOLDER_ROW,
        "try from the line": { same_backend: true, granted: true },
      };
      let ended = 0;
      const rejected = await rejectionOf(
        holdCaseLawMaintenanceLane({
          sql: {
            unsafe: async (statement) => {
              const kind = lineStatementKind(statement);
              if (kind === failing) {
                throw failure;
              }
              return await Promise.resolve([replies[kind] ?? {}]);
            },
            end: async () => {
              ended += 1;
              if (ended > 1) {
                panic("The lane session was ended twice");
              }
              await Promise.resolve();
            },
          },
          sleep: async () => {},
          listen: null,
        }),
      );
      expect(rejected).toBe(failure);
      expect(ended).toBe(1);
    });
  }

  // A refused script waits in line, sleeping in the process between tries,
  // and leaves the line once the lane is its own. No statement blocks.
  test("a refused hold waits in line between non-blocking tries", async () => {
    const statements: string[] = [];
    const sleeps: number[] = [];
    let clock = 0;
    const replies = [
      [{ granted: false }],
      // Joined the line on backend 7, then drew ticket 1.
      [{ granted: true, pid: 7 }],
      [{ ticket: 1, granted: true }],
      [HOLDER_ROW],
      [{ same_backend: true, granted: false }],
      [{ same_backend: true, granted: true }],
      [{}],
      [{}],
    ];
    const hold = await holdCaseLawMaintenanceLane({
      sql: {
        unsafe: async (statement) => {
          statements.push(statement);
          return replies.shift() ?? [{ released: true }];
        },
        end: async () => {},
      },
      now: () => clock,
      random: () => 0.5,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
        clock += milliseconds;
      },
      listen: null,
    });
    expect(sleeps).toEqual([1000, 1000]);
    expect(hold.waitedMs).toBe(2000);
    expect(statements.map(lineStatementKind)).toEqual([
      "try behind the line",
      "join the line",
      "draw a ticket",
      "read the holder",
      "try from the line",
      "try from the line",
      "return the ticket",
      "leave the line",
    ]);
    expect(statements.join("\n")).not.toMatch(/pg_advisory_lock\(/u);
    await hold.release();
  });

  test("a stop ends a hold's wait at once, leaves the line and never takes the lane", async () => {
    const kinds: string[] = [];
    let ended = 0;
    const stop = new AbortController();
    const replies: Record<string, Record<string, unknown>> = {
      "try behind the line": { granted: false },
      "join the line": { granted: true, pid: 7 },
      "draw a ticket": { ticket: 1, granted: true },
      "read the holder": HOLDER_ROW,
    };
    const rejected = await rejectionOf(
      holdCaseLawMaintenanceLane({
        signal: stop.signal,
        sql: {
          unsafe: async (statement) => {
            const kind = lineStatementKind(statement);
            kinds.push(kind);
            if (kind === "read the holder") {
              // Its pause of about a second comes next.
              stop.abort();
            }
            return await Promise.resolve([replies[kind] ?? {}]);
          },
          end: async () => {
            ended += 1;
            await Promise.resolve();
          },
        },
        listen: null,
      }),
    );
    expect(rejected).toHaveProperty("name", "AbortError");
    expect(kinds).toEqual([
      "try behind the line",
      "join the line",
      "draw a ticket",
      "read the holder",
      "return the ticket",
      "leave the line",
    ]);
    expect(ended).toBe(1);
  });

  test("a stop that comes with the grant gives the lane back", async () => {
    const stop = new AbortController();
    let ended = 0;
    const rejected = await rejectionOf(
      holdCaseLawMaintenanceLane({
        signal: stop.signal,
        sql: {
          unsafe: async () => {
            stop.abort();
            return await Promise.resolve([{ granted: true }]);
          },
          end: async () => {
            ended += 1;
            await Promise.resolve();
          },
        },
        listen: null,
      }),
    );
    expect(rejected).toHaveProperty("name", "AbortError");
    expect(ended).toBe(1);
  });

  // The lane never frees: the run gives up at its budget, says who holds the
  // lane, leaves the line and ends its session without ever holding it.
  test("a whole run whose wait ran out names the holder and holds nothing", async () => {
    const kinds: string[] = [];
    let clock = 0;
    let ended = 0;
    const replies: Record<string, Record<string, unknown>> = {
      "try behind the line": { granted: false },
      "join the line": { granted: true, pid: 7 },
      "draw a ticket": { ticket: 1, granted: true },
      "try from the line": { same_backend: true, granted: false },
      "read the holder": HOLDER_ROW,
    };
    const outcome = await holdCaseLawMaintenanceLaneWithin({
      laneWaitMs: 5000,
      sql: {
        unsafe: async (statement) => {
          const kind = lineStatementKind(statement);
          kinds.push(kind);
          return await Promise.resolve([replies[kind] ?? {}]);
        },
        end: async () => {
          ended += 1;
          await Promise.resolve();
        },
      },
      now: () => clock,
      random: () => 0.5,
      sleep: async (milliseconds) => {
        clock += milliseconds;
        await Promise.resolve();
      },
      listen: null,
    });
    expect(outcome).toEqual({
      status: "busy",
      holder: {
        pid: 41,
        applicationName: "bulk-load",
        backendStart: "2026-12-23 10:00:00+00",
        clientAddr: null,
      },
    });
    expect(clock).toBe(5000);
    expect(kinds).toContain("leave the line");
    expect(ended).toBe(1);
  });

  test("the warning of a whole run that waits names the holder", async () => {
    const schedule = spyOn(globalThis, "setTimeout");
    const warn = spyOn(logger, "warn");
    const replies: Record<string, Record<string, unknown>> = {
      "try behind the line": { granted: false },
      "join the line": { granted: true, pid: 7 },
      "draw a ticket": { ticket: 1, granted: true },
      "read the holder": HOLDER_ROW,
      "try from the line": { same_backend: true, granted: true },
    };
    try {
      const hold = await holdCaseLawMaintenanceLane({
        sql: {
          unsafe: async (statement) =>
            await Promise.resolve([
              statement.includes("AS released")
                ? { released: true }
                : (replies[lineStatementKind(statement)] ?? {}),
            ]),
          end: async () => {},
        },
        // The lane is still held here: the warning comes due while waiting.
        sleep: async () => {
          const due = schedule.mock.calls.find(([, ms]) => ms === 30_000)?.[0];
          if (typeof due !== "function") {
            panic("Expected the wait warning to be scheduled");
          }
          due();
          await Promise.resolve();
        },
        listen: null,
      });
      expect(warn).toHaveBeenCalledWith(
        "case_law.maintenance_lane.waiting",
        expect.objectContaining({
          "maintenanceLane.holderPid": 41,
          "maintenanceLane.holderApplication": "bulk-load",
        }),
      );
      await hold.release();
    } finally {
      schedule.mockRestore();
      warn.mockRestore();
    }
  });

  // The holder is read for a message only. `granted` is what the tries from
  // the line answer: the read as the run queues fails in both cases, the read
  // after the budget only where the lane never frees.
  for (const { granted, reads, outcome } of [
    { granted: true, reads: 1, outcome: { status: "held" } },
    {
      granted: false,
      reads: 2,
      outcome: { status: "busy", holder: "unknown" },
    },
  ]) {
    test(`a holder that cannot be read leaves a whole run ${outcome.status}`, async () => {
      const warn = spyOn(logger, "warn");
      let clock = 0;
      const replies: Record<string, Record<string, unknown>> = {
        "try behind the line": { granted: false },
        "join the line": { granted: true, pid: 7 },
        "draw a ticket": { ticket: 1, granted: true },
        "try from the line": { same_backend: true, granted },
      };
      try {
        expect(
          await holdCaseLawMaintenanceLaneWithin({
            laneWaitMs: 5000,
            sql: {
              unsafe: async (statement) => {
                const kind = lineStatementKind(statement);
                if (kind === "read the holder") {
                  throw new TypeError("permission denied");
                }
                return await Promise.resolve([replies[kind] ?? {}]);
              },
              end: async () => {},
            },
            now: () => clock,
            random: () => 0.5,
            sleep: async (milliseconds) => {
              clock += milliseconds;
              await Promise.resolve();
            },
            listen: null,
          }),
        ).toMatchObject(outcome);
        expect(
          warn.mock.calls.filter(
            ([event]) => event === "case_law.maintenance_lane.holder_unread",
          ),
        ).toHaveLength(reads);
      } finally {
        warn.mockRestore();
      }
    });
  }

  test("a failed unlock closes its session", async () => {
    const failure = new TypeError("Lane unlock failed");
    let closed = 0;
    const hold = await holdCaseLawMaintenanceLane({
      sql: {
        unsafe: async (statement) => {
          if (statement.includes("unlock")) {
            throw failure;
          }
          return [{ granted: true }];
        },
        end: async () => {
          closed += 1;
        },
      },
    });
    expect(await rejectionOf(hold.release())).toBe(failure);
    expect(closed).toBe(1);
  });
});

// The session rejects a run whose backend did not release with that very
// release error (dedicated-session.db.test.ts), and keeps it as its
// releaseFailure(); a deadline that also fired must not hide it.
test("a lane entry past its deadline is overran unless its backend did not release", () => {
  const cancelled = new DOMException("budget", "TimeoutError");
  const kept = new Error("backend kept");
  const base = {
    workTimeoutMs: 300,
    deadlineFired: true,
    callerAborted: false,
    releaseFailure: undefined,
  };
  expect(laneEntryFailure({ ...base, error: cancelled })).toEqual({
    status: "overran",
    workTimeoutMs: 300,
  });
  // The cleanup failure is raised, not folded into overran.
  expect(
    laneEntryFailure({ ...base, error: kept, releaseFailure: kept }),
  ).toEqual({
    status: "failed",
    error: kept,
  });
  // An earlier run's release failure does not turn this deadline into one.
  expect(
    laneEntryFailure({ ...base, error: cancelled, releaseFailure: kept }),
  ).toEqual({
    status: "overran",
    workTimeoutMs: 300,
  });
  // The caller's own abort and a pass without a budget stay errors.
  expect(
    laneEntryFailure({ ...base, error: cancelled, callerAborted: true }),
  ).toEqual({
    status: "failed",
    error: cancelled,
  });
  expect(
    laneEntryFailure({ ...base, error: cancelled, workTimeoutMs: null }),
  ).toEqual({
    status: "failed",
    error: cancelled,
  });
  expect(
    laneEntryFailure({ ...base, error: cancelled, deadlineFired: false }),
  ).toEqual({
    status: "failed",
    error: cancelled,
  });
});

test("failed handle initialization releases the held maintenance session", async () => {
  let released = 0;
  const failure = new TypeError("handle initialization failed");
  const result = await rejectionOf(
    createMaintenanceLaneSession({
      hold: async () => ({
        waitedMs: 0,
        release: async () => {
          released += 1;
        },
      }),
      loadHandles: async () => {
        throw failure;
      },
    }),
  );
  expect(result).toBe(failure);
  expect(released).toBe(1);
});

test("50 read turns share one login check for ten minutes per login", async () => {
  const elapsed = spyOn(performance, "now").mockReturnValue(0);
  const start = 1_800_000_000_000;
  const check = spyOn(posture, "assertDatabaseLoginPosture").mockResolvedValue(
    undefined,
  );
  let completed = 0;
  const turn = async () =>
    await withCaseLawReadTurn(
      { openBrake: () => async (transaction) => await transaction() },
      async () => {
        completed += 1;
        await Promise.resolve();
      },
    );
  try {
    testState.setConfig("DATABASE_RUNTIME_LOGIN", "fixture_reader");
    setSystemTime(start);
    await Promise.all(Array.from({ length: 49 }, turn));
    setSystemTime(start - 60 * 60 * 1000);
    elapsed.mockReturnValue(599_999);
    await turn();
    expect(completed).toBe(50);
    expect(check).toHaveBeenCalledTimes(1);
    elapsed.mockReturnValue(600_000);
    await turn();
    expect(check).toHaveBeenCalledTimes(2);
    testState.setConfig("DATABASE_RUNTIME_LOGIN", "fixture_other");
    await turn();
    expect(check).toHaveBeenCalledTimes(3);
  } finally {
    setSystemTime();
    elapsed.mockRestore();
    check.mockRestore();
  }
});

test("failed checks refuse every waiter and an aborted retry leaves its peer free to read", async () => {
  const refused = new TypeError("Unexpected login");
  const stop = new AbortController();
  const first = Promise.withResolvers<undefined>();
  const retry = Promise.withResolvers<undefined>();
  const waiting = Promise.withResolvers<undefined>();
  const joined = Promise.withResolvers<undefined>();
  let arrivals = 0;
  const now = () => {
    arrivals += 1;
    if (arrivals === 2) {
      waiting.resolve(undefined);
    }
    if (arrivals === 4) {
      joined.resolve(undefined);
    }
    return 0;
  };
  const check = spyOn(posture, "assertDatabaseLoginPosture")
    .mockImplementationOnce(async () => await first.promise)
    .mockImplementation(async () => await retry.promise);
  const completed: string[] = [];
  const turn = async (name: string, options: { signal?: AbortSignal } = {}) =>
    await withCaseLawReadTurn(
      {
        now,
        ...options,
        openBrake: () => async (transaction) => await transaction(),
      },
      async () => {
        completed.push(name);
        await Promise.resolve(undefined);
      },
    );
  try {
    testState.setConfig("DATABASE_RUNTIME_LOGIN", "fixture_waiters");
    const failed = Promise.all([
      rejectionOf(turn("first")),
      rejectionOf(turn("second")),
    ]);
    await waiting.promise;
    first.reject(refused);
    expect(await failed).toEqual([refused, refused]);
    expect(check).toHaveBeenCalledTimes(1);
    expect(completed).toEqual([]);

    const aborted = rejectionOf(turn("A", { signal: stop.signal }));
    const peer = turn("B");
    await joined.promise;
    stop.abort();
    retry.resolve(undefined);
    expect(await aborted).toBe(stop.signal.reason);
    expect((await peer).isOk()).toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
    expect(completed).toEqual(["B"]);
  } finally {
    first.resolve(undefined);
    retry.resolve(undefined);
    check.mockRestore();
  }
});

test("each maintenance write session checks the login", async () => {
  const open = spyOn(connection, "openMaintenanceSql").mockResolvedValue({
    unsafe: async () =>
      await Promise.resolve([{ granted: true, released: true }]),
    end: async () => await Promise.resolve(),
  });
  const check = spyOn(posture, "assertDatabaseLoginPosture").mockResolvedValue(
    undefined,
  );
  try {
    testState.setConfig("DATABASE_RUNTIME_LOGIN", "fixture_writer");
    const first = await enterCaseLawMaintenanceLane();
    await first.release();
    const second = await enterCaseLawMaintenanceLane();
    await second.release();
    expect(check).toHaveBeenCalledTimes(2);
    const bounded = async () =>
      await openCaseLawReadOnlySession({
        reads: "interactive",
        brake: async (transaction) => await transaction(),
        boundedRead: {
          laneWaitMs: 1000,
          statementTimeoutMs: 1000,
          transactionTimeoutMs: 2000,
          idleInTransactionTimeoutMs: 1000,
          lockTimeoutMs: 500,
        },
      });
    await bounded();
    await bounded();
    expect(check).toHaveBeenCalledTimes(4);
  } finally {
    check.mockRestore();
    open.mockRestore();
  }
});
