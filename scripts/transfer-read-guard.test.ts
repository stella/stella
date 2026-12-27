import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { BoundedMetadataTransferPolicy } from "../apps/api/src/lib/safe-outbound-fetch";
import { addedEntries } from "./ledger-membership.ts";
import {
  compareTransferBaseline,
  findTransferReads,
  parseTransferBaseline,
  scanTransferFiles,
  transferMembership,
} from "./transfer-read-guard.ts";

const file = "apps/api/src/handlers/export.ts";

test("SQL predicate subqueries stay server-side while ordinary capped reads are checked", () => {
  for (const predicate of ["inArray", "notInArray", "exists", "notExists"]) {
    const argumentsSource =
      predicate === "inArray" || predicate === "notInArray"
        ? "table.id, db.select().from(table).orderBy(table.id).limit(CAP)"
        : "db.select().from(table).orderBy(table.id).limit(CAP)";
    for (const localName of [predicate, "predicate"]) {
      const body = `${localName}(${argumentsSource})`;
      const source = `import { ${predicate} as ${localName} } from "drizzle-orm";
        const remove = () => db.delete(table).where(${body});`;
      expect(findTransferReads(file, source)).toEqual([]);
      for (const declaration of [localName, `{ ${localName} }`]) {
        expect(
          findTransferReads(
            file,
            source.replace(
              "const remove = ()",
              () => `const remove = (${declaration})`,
            ),
          ).map(({ kind }) => kind),
        ).toEqual(["constant-limit"]);
      }
      expect(
        findTransferReads(
          file,
          source.replace('"drizzle-orm"', '"./local"'),
        ).map(({ kind }) => kind),
      ).toEqual(["constant-limit"]);
      expect(
        findTransferReads(
          file,
          `import { ${predicate} as ${localName} } from "drizzle-orm";
            const rows = async () => {
              const items = await db.select().from(table).orderBy(table.id).limit(CAP);
              return ${localName}(items);
            };`,
        ).map(({ kind }) => kind),
      ).toEqual(["constant-limit"]);
    }
  }
});

test("numeric timeout streaming and unchecked export fixtures are rejected", () => {
  const streaming = findTransferReads(
    file,
    `
    export const download = async () => {
      const response = await fetchWithTimeout(url, { timeoutMs: 30_000 });
      return new Response(response.body);
    };
  `,
  );
  expect(streaming.map(({ kind }) => kind).toSorted()).toEqual([
    "numeric-timeout",
    "total-timeout-body",
  ]);
  const exporting = findTransferReads(
    file,
    `
    export const exportRows = async () => {
      const rows = await scopedDb(tx => tx.select().from(rows).limit(LIMITS.exportRowLimit));
      return makeCsv(rows);
    };
  `,
  );
  expect(exporting.map(({ kind }) => kind)).toEqual(["constant-limit"]);
  expect(
    compareTransferBaseline([...streaming, ...exporting], []).unlisted,
  ).toHaveLength(3);
});

test("the owned bounded metadata contract replaces a legacy numeric body deadline", () => {
  const transfer = {
    type: "bounded-metadata",
    totalTimeoutMs: 10_000,
  } as const satisfies BoundedMetadataTransferPolicy;
  const policy = `transfer: ${JSON.stringify(transfer)}`;
  const source = `
    import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
    export const fetchMetadata = async () => {
      const result = await safeOutboundFetchBytes({ url, permit, ${policy} });
      if (result.isErr()) return result;
      return JSON.parse(new TextDecoder().decode(result.value.body));
    };
  `;
  expect(findTransferReads(file, source)).toEqual([]);
  expect(
    findTransferReads(
      file,
      source.replace(policy, "maxBytes: 65_536, timeoutMs: 10_000"),
    )
      .map(({ kind }) => kind)
      .toSorted(),
  ).toEqual(["numeric-timeout", "total-timeout-body"]);
});

test("explicit transfer policies and bounded owner fixtures pass", () => {
  expect(
    findTransferReads(
      file,
      `
    export const download = async () => {
      const response = await fetchWithTimeout(url, { timeout: { type: "headers", ms: 30_000 } });
      return readBodyWithIdleDeadline(response, { idleMs: 30_000 });
    };
    export const request = () => fetchWithTimeout(url, {
      timeout: { type: "total", ms: 30_000 },
      timeoutMs: 30_000,
    });
    export const exportRows = async () => {
      const result = await readBounded(query, LIMITS.exportRowLimit);
      return result.type === "complete" ? makeCsv(result.rows) : rejectOverflow();
    };
  `,
    ),
  ).toEqual([]);
  expect(
    findTransferReads(
      "apps/api/src/lib/db/read-bounded.ts",
      `
    export const readBounded = async (query, CAP) => query.limit(CAP + 1);
  `,
    ),
  ).toEqual([]);
});

test("headers-only fetches require an idle-bounded body reader", () => {
  for (const consume of [
    "response.text()",
    "response.json()",
    "response.arrayBuffer()",
    "response.blob()",
    "new Response(response.body)",
    "response.body.getReader()",
    "(async () => { for await (const chunk of response.body) sink(chunk); })()",
  ]) {
    expect(
      findTransferReads(
        file,
        `import { fetchWithTimeout } from "@stll/fetch";
        const download = async () => {
          const response = await fetchWithTimeout(url, {
            timeout: { type: "headers", ms: 100 },
          });
          return ${consume};
        };`,
      ).map(({ kind }) => kind),
    ).toEqual(["headers-timeout-unbounded-body"]);
  }
});

test("headers-only factories are checked in their consuming function", () => {
  expect(
    findTransferReads(
      file,
      `import { createFetchWithTimeout } from "@stll/fetch";
      const download = async () => {
        const request = createFetchWithTimeout({
          timeout: { type: "headers", ms: 100 },
        });
        const response = await request(url);
        return response.text();
      };`,
    ).map(({ kind }) => kind),
  ).toEqual(["headers-timeout-unbounded-body"]);
});

test("idle-bounded readers and header-only uses without body reads pass", () => {
  for (const reader of [
    "readBodyWithIdleDeadline",
    "readBodyTextWithIdleDeadline",
    "readBodyJsonWithIdleDeadline",
    "iterateBodyWithIdleDeadline",
  ]) {
    expect(
      findTransferReads(
        file,
        `import { fetchWithTimeout, ${reader} } from "@stll/fetch";
        const download = async () => {
          const response = await fetchWithTimeout(url, {
            timeout: { type: "headers", ms: 100 },
          });
          return ${reader}(response, { idleMs: 100 });
        };`,
      ),
    ).toEqual([]);
  }
  expect(
    findTransferReads(
      file,
      `const inspect = async () => {
        const response = await fetchWithTimeout(url, {
          timeout: { type: "headers", ms: 100 },
        });
        return response.status;
      };`,
    ),
  ).toEqual([]);
});

test("all response consumption forms cooccur with a total timeout", () => {
  for (const consume of [
    "response.arrayBuffer()",
    "response.blob()",
    "response.text()",
    "response.json()",
    "new Response(response.body)",
    "({ body: response.body })",
    "response.body.pipeTo(target)",
    "response.body.getReader()",
    'new Response(response["body"])',
  ]) {
    expect(
      findTransferReads(
        file,
        `
      const download = async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        return ${consume};
      };
    `,
      ).map(({ kind }) => kind),
    ).toEqual(["total-timeout-body"]);
  }
});

test("timeouts and reads in separate functions do not cooccur", () => {
  expect(
    findTransferReads(
      file,
      `
    const headers = () => fetch(url, { signal: AbortSignal.timeout(100) });
    const consume = response => response.text();
  `,
    ),
  ).toEqual([]);
});

test("default parameter functions keep timeout ownership separate from the caller body", () => {
  for (const parameter of [
    "deadlineSignal = (durationMs) => AbortSignal.timeout(durationMs)",
    "{ deadlineSignal = (durationMs) => AbortSignal.timeout(durationMs) }",
    "[deadlineSignal = (durationMs) => AbortSignal.timeout(durationMs)]",
    "{ deadlineSignal = function (durationMs) { return AbortSignal.timeout(durationMs); } }",
  ]) {
    const source = `const prove = async (${parameter}) => {
      const response = await fetch(url);
      return response.json();
    };`;
    expect(findTransferReads(file, source)).toEqual([]);
    const outerRead = findTransferReads(
      file,
      source.replace(
        "fetch(url)",
        "fetch(url, { signal: AbortSignal.timeout(100) })",
      ),
    );
    expect(
      outerRead.map(({ kind, function: name }) => ({ kind, name })),
    ).toEqual([{ kind: "total-timeout-body", name: "module/prove" }]);
  }
});

test("nested function identities survive whitespace and source movement", () => {
  const source = `export const exportRows = () => scopedDb(tx => tx.select().limit(LIMITS.exportRowLimit));`;
  const before = findTransferReads(file, source);
  const after = findTransferReads(file, `\n\nconst unused = 1;\n${source}`);
  expect(before.map(({ function: fn }) => fn)).toEqual(["module/exportRows"]);
  expect(after.map(({ function: fn }) => fn)).toEqual(
    before.map(({ function: fn }) => fn),
  );
  expect(after.at(0)?.line).not.toBe(before.at(0)?.line);
});

test("callback transfers and aliased fetch options remain inside the owning function", () => {
  const findings = findTransferReads(
    file,
    `
    import { fetchWithTimeout as transfer } from "@stll/fetch";
    const defaults = { timeoutMs: 30_000 } as const;
    const options = { ...defaults };
    const download = async () => {
      const response = await Result.tryPromise({ try: () => transfer(url, options) });
      return new Response(response.value.body);
    };
  `,
  );
  expect(findings.map(({ kind }) => kind).toSorted()).toEqual([
    "numeric-timeout",
    "total-timeout-body",
  ]);
  expect(new Set(findings.map(({ function: fn }) => fn))).toEqual(
    new Set(["module/download"]),
  );
});

test("fetch wrappers and computed timeout access cannot bypass the census", () => {
  for (const helper of [
    "fetchWithRetry",
    "safeFetchDocument",
    "fetchPublisher",
  ]) {
    expect(
      findTransferReads(
        file,
        `const download = () => ${helper}(url, { timeoutMs: 100 });`,
      ).map(({ kind }) => kind),
    ).toEqual(["numeric-timeout"]);
  }
  expect(
    findTransferReads(
      file,
      `
    const request = createFetchWithTimeout({ timeout: { type: "headers", ms: 100 } });
    const download = () => request(url, { timeoutMs: 100 });
  `,
    ).map(({ kind }) => kind),
  ).toEqual(["numeric-timeout"]);
  expect(
    findTransferReads(
      file,
      `
    const Signals = AbortSignal;
    const download = async () => {
      const response = await fetch(url, { signal: Signals["timeout"](100) });
      return response.text();
    };
  `,
    ).map(({ kind }) => kind),
  ).toEqual(["total-timeout-body"]);
});

test("lowercase constant bindings need budgets while shadowed page inputs do not", () => {
  expect(
    findTransferReads(
      file,
      `
    const cap = 100;
    const exportRows = () => query.limit(cap);
  `,
    ).map(({ kind }) => kind),
  ).toEqual(["constant-limit"]);
  expect(
    findTransferReads(
      file,
      `
    const cap = 100;
    const list = (cap) => query.limit(cap);
  `,
    ),
  ).toEqual([]);
  expect(
    findTransferReads(
      file,
      "const cap = cap + 1; const exportRows = () => query.limit(cap);",
    ).map(({ kind }) => kind),
  ).toEqual(["constant-limit"]);
});

test("literal, named, arithmetic, fallback and computed constant limits need a contract", () => {
  for (const limit of [
    "10_000",
    "EXPORT_CAP",
    "LIMITS.exportRowLimit",
    "LIMITS.exportRowLimit + 1",
    'LIMITS["exportRowLimit"]',
    "PRIMARY_CAP ?? FALLBACK_CAP",
    "PRIMARY_CAP || 10_000",
    "HAS_CAP && LIMITS.exportRowLimit",
  ]) {
    expect(
      findTransferReads(
        file,
        `const exportRows = () => query.limit(${limit});`,
      ).map(({ kind }) => kind),
    ).toEqual(["constant-limit"]);
  }
  expect(
    findTransferReads(
      file,
      "const list = ({ limit }) => query.limit(limit + 1);",
    ),
  ).toEqual([]);
  expect(
    findTransferReads(
      file,
      "const list = ({ limit }) => query.limit(limit ?? EXPORT_CAP);",
    ),
  ).toEqual([]);
  expect(
    findTransferReads(
      "apps/web/src/query.ts",
      "const list = () => query.limit(LIMITS.rows);",
    ),
  ).toEqual([]);
});

test("single-row reads pass only for literal or resolved constant one", () => {
  for (const cap of ["1", "ONE", "singleton"]) {
    expect(
      findTransferReads(
        file,
        `const ONE = 1; const singleton = ONE; const lookup = () => query.limit(${cap});`,
      ),
    ).toEqual([]);
  }
  expect(
    findTransferReads(file, "const lookup = () => query.limit(2);").map(
      ({ kind }) => kind,
    ),
  ).toEqual(["constant-limit"]);
  expect(
    findTransferReads(
      file,
      "const ONE = 1; const lookup = ({ ONE }) => query.limit(ONE);",
    ).map(({ kind }) => kind),
  ).toEqual(["constant-limit"]);
  expect(
    findTransferReads(
      file,
      "const lookup = () => query['limit'](LIMITS.exportRowLimit);",
    ).map(({ kind }) => kind),
  ).toEqual(["constant-limit"]);
});

test("sentinel reads pass only with a matching early overflow decision", () => {
  const safe = `
    const exportRows = async () => {
      const pageSize = LIMITS.exportRowLimit;
      const rows = await query.limit(pageSize + 1);
      if (rows.length > pageSize) return { type: "overflow" };
      return makeCsv(rows);
    };
  `;
  expect(findTransferReads(file, safe)).toEqual([]);
  for (const decision of [
    "if (rows.length > pageSize) console.log('overflow');",
    "if (rows[length] > pageSize) return { type: 'overflow' };",
    "if (otherRows.length > pageSize) return { type: 'overflow' };",
    "if (rows.length > OTHER_CAP) return { type: 'overflow' };",
    "if (rows.length > pageSize) return makeCsv(rows);",
    "if (rows.length > pageSize) { if (debug) return { type: 'overflow' }; }",
    "",
  ]) {
    const source = safe.replace(
      'if (rows.length > pageSize) return { type: "overflow" };',
      () => decision,
    );
    expect(findTransferReads(file, source).map(({ kind }) => kind)).toEqual([
      "fixed-page-size",
    ]);
  }
  expect(
    findTransferReads(
      file,
      `
    const exportRows = async () => {
      const rows = makeCsv(await query.limit(LIMITS.exportRowLimit + 1));
      if (rows.length > LIMITS.exportRowLimit) return { type: "overflow" };
      return rows;
    };
  `,
    ).map(({ kind }) => kind),
  ).toEqual(["constant-limit"]);
});

test("offset pagination must be on the limited query chain", () => {
  expect(
    findTransferReads(
      file,
      "const exportRows = () => tx.select().limit(LIMITS.exportRowLimit).offset(0);",
    ).map(({ kind }) => kind),
  ).toEqual(["constant-limit"]);
  for (const query of [
    "tx.select().limit(LIMITS.pageSize).offset(page * LIMITS.pageSize)",
    "tx.select().offset(page * LIMITS.pageSize).limit(LIMITS.pageSize)",
  ]) {
    expect(findTransferReads(file, `const list = (page) => ${query};`)).toEqual(
      [],
    );
  }
  expect(
    findTransferReads(
      file,
      `
    const exportRows = () => {
      unrelated.offset(100);
      return tx.select().limit(LIMITS.exportRowLimit);
    };
  `,
    ).map(({ kind }) => kind),
  ).toEqual(["constant-limit"]);
});

test("literal sentinel probes require a proven overflow exit", () => {
  const source = `
    import { panic } from "better-result";
    const lookup = async () => {
      const rows = await query.limit(2);
      if (rows.length > 1) panic("Duplicate match");
      return rows.at(0);
    };
  `;
  expect(findTransferReads(file, source)).toEqual([]);
  expect(
    findTransferReads(
      file,
      source.replace('panic("Duplicate match")', 'log("Duplicate match")'),
    ).map(({ kind }) => kind),
  ).toEqual(["constant-limit"]);
});

test("canonical page construction consumes the matching sentinel result and cap", () => {
  const source = `
    import { createCursorPage } from "@/api/lib/pagination";
    const list = async () => {
      const rows = await query.limit(LIMITS.itemsMax + 1);
      const page = createCursorPage({ rows, limit: LIMITS.itemsMax, cursorForItem: item => item.id });
      return Result.ok(page);
    };
  `;
  expect(findTransferReads(file, source)).toEqual([]);
  for (const unsafe of [
    source.replace("limit: LIMITS.itemsMax", "limit: OTHER_CAP"),
    source.replace("{ rows, limit", "{ rows: otherRows, limit"),
    source.replace("return Result.ok(page)", "return makeCsv(rows)"),
    source.replace('from "@/api/lib/pagination"', 'from "./custom-page"'),
  ]) {
    expect(findTransferReads(file, unsafe).map(({ kind }) => kind)).toEqual([
      "constant-limit",
    ]);
  }
});

test("cursor pagination must reach the limited query where clause", () => {
  expect(
    findTransferReads(
      file,
      `
    const list = ({ cursor }) => tx.select().where(gt(table.id, cursor)).limit(LIMITS.pageSize);
  `,
    ),
  ).toEqual([]);
  expect(
    findTransferReads(
      file,
      `
    const list = ({ query }) => {
      const after = decodeCursor(query.cursor);
      const conditions = gt(table.id, after);
      return tx.select().where(conditions).limit(LIMITS.pageSize);
    };
  `,
    ),
  ).toEqual([]);
  expect(
    findTransferReads(
      file,
      `
    const list = ({ cursor }) => {
      displayCursor(cursor);
      return tx.select().where(eq(table.enabled, true)).limit(LIMITS.pageSize);
    };
  `,
    ).map(({ kind }) => kind),
  ).toEqual(["fixed-page-size"]);
  expect(
    findTransferReads(
      file,
      `
    const list = ({ cursor }) => tx.select().where(eq(table.cursor, "fixed-value")).limit(LIMITS.pageSize);
  `,
    ).map(({ kind }) => kind),
  ).toEqual(["fixed-page-size"]);
});

test("page classification consumes the old fixed-limit budget without adding headroom", () => {
  const row = { file, function: "list", reason: "Existing fixed read." };
  const members = (rows: unknown[]) =>
    transferMembership(JSON.stringify(rows), "fixture");
  const old = members([{ ...row, kind: "constant-limit", count: 2 }]);
  const split = members([
    { ...row, kind: "constant-limit", count: 1 },
    { ...row, kind: "fixed-page-size", count: 1 },
  ]);
  expect(split).toEqual(old);
  const enlarged = members([
    { ...row, kind: "constant-limit", count: 1 },
    { ...row, kind: "fixed-page-size", count: 2 },
  ]);
  expect(addedEntries(enlarged, old)).toHaveLength(1);
  expect(
    addedEntries(
      members([
        { ...row, function: "newList", kind: "fixed-page-size", count: 1 },
      ]),
      old,
    ),
  ).toHaveLength(1);
});

test("existing budgets match exactly and repaired functions must leave the baseline", () => {
  const findings = findTransferReads(
    file,
    "const exportRows = () => query.limit(LIMITS.exportRowLimit);",
  );
  const baseline = parseTransferBaseline(
    JSON.stringify([
      {
        file,
        function: "module/exportRows",
        kind: "constant-limit",
        count: 1,
        reason: "Existing export read.",
      },
    ]),
    "fixture",
  );
  expect(compareTransferBaseline(findings, baseline)).toEqual({
    unlisted: [],
    stale: [],
  });
  expect(compareTransferBaseline([], baseline).stale).toHaveLength(1);
  expect(
    compareTransferBaseline([...findings, ...findings], baseline).unlisted,
  ).toHaveLength(2);
});

test("shared membership guard forbids replacement members and increased budgets", () => {
  const make = (fn: string, count: number) =>
    transferMembership(
      JSON.stringify([
        {
          file,
          function: fn,
          kind: "constant-limit",
          count,
          reason: "Existing export read.",
        },
      ]),
      "fixture",
    );
  expect(addedEntries(make("exportRows", 1), make("exportRows", 2))).toEqual(
    [],
  );
  expect(
    addedEntries(make("exportRows", 2), make("exportRows", 1)),
  ).toHaveLength(1);
  expect(
    addedEntries(make("replacement", 1), make("exportRows", 1)),
  ).toHaveLength(1);
});

test("baseline rejects missing reasons and duplicate function budgets", () => {
  expect(() =>
    parseTransferBaseline('[{"file":"export.ts"}]', "fixture"),
  ).toThrow("must contain reasoned");
  const row = {
    file,
    function: "exportRows",
    kind: "constant-limit",
    count: 1,
    reason: "Existing read.",
  };
  expect(() =>
    parseTransferBaseline(JSON.stringify([row, row]), "fixture"),
  ).toThrow("duplicate file/function");
});

test("a relocated contributor read retains its original budget without permitting growth", () => {
  const original = {
    file: "apps/api/src/handlers/entities/publish-folio-collab-version.ts",
    function: "module/loadRoomContributors",
    kind: "constant-limit",
    count: 1,
    reason: "Existing contributor cap",
  };
  const moved = {
    ...original,
    file: "apps/api/src/lib/entity-versions/publish-folio-collab-checkpoint.ts",
  };
  const base = transferMembership(JSON.stringify([original]), "base");
  const current = transferMembership(JSON.stringify([moved]), "head");
  expect(current).toEqual(base);
  for (const rows of [[{ ...moved, count: 2 }], [original, moved]]) {
    expect(
      addedEntries(transferMembership(JSON.stringify(rows), "head"), base),
    ).toHaveLength(1);
  }
  const otherFunction = { ...moved, function: "module/anotherRead" };
  expect(
    addedEntries(
      transferMembership(JSON.stringify([otherFunction]), "head"),
      base,
    ),
  ).toHaveLength(1);
});

test("production grouped lateral reads use the bounded owner without fixed-limit allowances", () => {
  const productionFile =
    "apps/api/src/lib/billing/invoice-prefill-operation.ts";
  // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the file is the input the guard is tried on, as it is and with a limit added
  const source = readFileSync(
    new URL(
      "../apps/api/src/lib/billing/invoice-prefill-operation.ts",
      import.meta.url,
    ),
    "utf-8",
  );
  expect(source.match(/readBoundedByGroup\(/gu)).toHaveLength(2);
  expect(findTransferReads(productionFile, source)).toEqual([]);
  const rawSentinels = source
    .replace(
      ".orderBy(asc(timeEntries.dateWorked), asc(timeEntries.id));",
      ".orderBy(asc(timeEntries.dateWorked), asc(timeEntries.id)).limit(PREFILL_ENTRY_LIMIT + 1);",
    )
    .replace(
      ".orderBy(asc(expenses.dateIncurred), asc(expenses.id));",
      ".orderBy(asc(expenses.dateIncurred), asc(expenses.id)).limit(PREFILL_ENTRY_LIMIT + 1);",
    );
  expect(rawSentinels).not.toBe(source);
  expect(
    findTransferReads(productionFile, rawSentinels).map(({ kind }) => kind),
  ).toEqual(["constant-limit", "constant-limit"]);
});

test("computed keys count only when they name a static timeout or response method", () => {
  for (const [key, expected] of [
    ["timeoutMs", ["numeric-timeout", "total-timeout-body"]],
    ['["timeoutMs"]', ["numeric-timeout", "total-timeout-body"]],
    ["[timeoutMs]", []],
  ] as const) {
    const source = `export const work = async () => {
      const response = await fetch(url, { ${key}: 1000 });
      return response?.json();
    };`;
    expect(findTransferReads(file, source).map(({ kind }) => kind)).toEqual([
      ...expected,
    ]);
  }
  for (const [member, expected] of [
    ['["json"]', ["numeric-timeout", "total-timeout-body"]],
    ["[json]", ["numeric-timeout"]],
  ] as const) {
    expect(
      findTransferReads(
        file,
        `export const work = async () => {
          const response = await fetch(url, { timeoutMs: 1000 });
          return response${member}();
        };`,
      ).map(({ kind }) => kind),
    ).toEqual([...expected]);
  }
});

test("the named files alone get the verdict of the whole tree", () => {
  const root = mkdtempSync(path.join(tmpdir(), "transfer-read-files-"));
  const source = `const load = async () => {
  await fetch("/export", { signal: AbortSignal.timeout(1000) }).then((r) => r.text());
};`;
  const read = "apps/api/src/lib/read.ts";
  const budget = (named: string, fn: string) => ({
    file: named,
    function: fn,
    kind: "numeric-timeout" as const,
    count: 1,
    reason: "Existing budget",
  });
  try {
    for (const named of [
      read,
      "apps/api/src/lib/read.test.ts",
      "docs/read.ts",
    ]) {
      mkdirSync(path.dirname(path.join(root, named)), { recursive: true });
      writeFileSync(path.join(root, named), source);
    }
    const found = scanTransferFiles([read], root);
    expect(found.length).toBeGreaterThan(0);
    expect(found).toEqual(findTransferReads(read, source));
    expect(compareTransferBaseline(found, []).unlisted).toEqual(found);
    // Neither a test, a file outside the scanned folders nor a deleted file has a read.
    const gone = "apps/api/src/lib/gone.ts";
    expect(
      scanTransferFiles(
        ["apps/api/src/lib/read.test.ts", "docs/read.ts", gone],
        root,
      ),
    ).toEqual([]);
    expect(
      compareTransferBaseline(scanTransferFiles([gone], root), [
        budget(gone, "module/load"),
      ]).stale,
    ).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every budgeted file scanned by name matches its budgets", () => {
  const baseline = parseTransferBaseline(
    readFileSync(
      path.join(import.meta.dir, "transfer-read-guard-baseline.json"),
      "utf-8",
    ),
    "baseline",
  );
  const files = [...new Set(baseline.map((entry) => entry.file))];
  expect(files.length).toBeGreaterThan(0);
  expect(compareTransferBaseline(scanTransferFiles(files), baseline)).toEqual({
    unlisted: [],
    stale: [],
  });
});
