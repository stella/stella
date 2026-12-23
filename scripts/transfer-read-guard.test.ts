import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import type { BoundedMetadataTransferPolicy } from "../apps/api/src/lib/safe-outbound-fetch";
import {
  completeRowsProofErrors,
  exportReadErrors,
  findExportReads,
  pagedExportRoutes,
  parseExportReadWaivers,
  waiverHoldErrors,
} from "./export-read-rule.ts";
import { addedEntries } from "./ledger-membership.ts";
import {
  classificationErrors,
  compareTransferBaseline,
  findTransferReads,
  parseTransferBaseline,
  transferMembership,
  unjudgedMembership,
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

test("relational reads and their eager relations need a contract for a constant limit", () => {
  const kinds = (body: string, at = file) =>
    findTransferReads(at, `const list = async () => { ${body} };`).map(
      ({ kind }) => kind,
    );
  const constant = ["constant-limit"];
  expect(kinds("return await tx.query.x.findMany({ limit: CAP });")).toEqual(
    constant,
  );
  expect(
    kinds("return await tx.query.x.findMany({ limit: LIMITS.rows });"),
  ).toEqual(constant);
  expect(
    kinds(
      "return await tx.query.x.findFirst({ with: { parts: { limit: CAP } } });",
    ),
  ).toEqual(constant);
  expect(
    kinds(
      "return await tx.query.x.findMany({ limit: CAP, with: { parts: { limit: CAP } } });",
    ),
  ).toEqual([...constant, ...constant]);
  expect(kinds("return await tx.query.x.findMany({ limit: 1 });")).toEqual([]);
  expect(
    kinds(
      "const rows = await tx.query.x.findMany({ limit: CAP + 1 }); if (rows.length > CAP) { return null; } return rows;",
    ),
  ).toEqual([]);
  // The owner hands its own limit to the read.
  expect(
    findTransferReads(
      file,
      "const list = () => readBounded((limit) => tx.query.x.findMany({ limit }), CAP);",
    ),
  ).toEqual([]);
});

test("row limits are checked in every API directory", () => {
  const source = "const list = () => query.limit(LIMITS.rows);";
  for (const covered of [
    "apps/api/src/mcp/tool.ts",
    "apps/api/src/agent-auth/store.ts",
    "apps/api/src/scripts/backfill.ts",
  ]) {
    expect(findTransferReads(covered, source)).toHaveLength(1);
  }
});

const listed = {
  file,
  function: "module/list",
  kind: "constant-limit",
  count: 1,
};
const STOCK_REASON =
  "Existing fixed read budget; migrate unbounded decisions and exports to readBounded or document the pagination/table-cap contract.";

test("an unjudged read can be judged or removed, never added", () => {
  const unjudged = (rows: unknown[]) =>
    unjudgedMembership(JSON.stringify(rows), "fixture");
  const base = unjudged([{ ...listed, reason: STOCK_REASON }]);
  const judged = unjudged([
    { ...listed, class: "safe-by-cap", reason: "Capped in create.ts:12." },
  ]);
  expect(base).toHaveLength(1);
  expect(addedEntries(judged, base)).toEqual([]);
  expect(addedEntries(base, judged)).toHaveLength(1);
  expect(
    addedEntries(
      unjudged([{ ...listed, class: "unjudged", reason: "My own words." }]),
      judged,
    ),
  ).toHaveLength(1);
});

test("a listed read's class and reason must agree", () => {
  const errors = (row: object) =>
    classificationErrors(
      parseTransferBaseline(JSON.stringify([{ ...listed, ...row }]), "fixture"),
    );
  const safe = { class: "safe-by-cap", reason: "Capped in create.ts:12." };
  const partial = { class: "partial-shown", reason: "The heading says so." };

  expect(errors(safe)).toEqual([]);
  expect(errors(partial)).toEqual([]);
  expect(errors({ class: "unjudged", reason: STOCK_REASON })).toEqual([]);

  expect(errors({ ...safe, reason: STOCK_REASON })).not.toEqual([]);
  expect(errors({ ...safe, reason: "It is small." })).not.toEqual([]);
  expect(errors({ ...safe, kind: "numeric-timeout" })).not.toEqual([]);
  expect(() => errors({ class: "wrong", reason: "It drops rows." })).toThrow(
    "must contain reasoned",
  );
});

test("a read that may leave rows out is listed with what becomes of the rest", () => {
  for (const read of ["readCapped", "readCappedByGroup", "readLeading"]) {
    expect(
      findTransferReads(
        file,
        `const list = async () => await ${read}(query, CAP);`,
      ).map(({ kind }) => kind),
    ).toEqual(["partial-read"]);
  }
  const errors = (row: object) =>
    classificationErrors(
      parseTransferBaseline(
        JSON.stringify([{ ...listed, kind: "partial-read", ...row }]),
        "fixture",
      ),
    );
  expect(
    errors({ class: "leading", reason: "The newest three are shown." }),
  ).toEqual([]);
  expect(
    errors({ class: "partial-shown", reason: "The answer has truncated." }),
  ).toEqual([]);
  expect(errors({ reason: "Not judged yet." })).not.toEqual([]);
  expect(
    errors({ class: "safe-by-cap", reason: "Capped in create.ts." }),
  ).not.toEqual([]);
});

const LEDES_ROUTE = "apps/api/src/handlers/time-entries/ledes/export.ts";
const LEDES_QUERY = "apps/api/src/handlers/time-entries/export-query.ts";

const COMPLETE_READ_IMPORTS = `import { boundedAll } from "@/api/lib/db/bounded-all";
       import { readAllPages, walkAuditLogPages } from "@/api/lib/db/read-all-pages";`;

/** An export whose handler reads through a helper of another file. */
const exportReadsOf = (
  readBody: string,
  imports = COMPLETE_READ_IMPORTS,
  config = "{}",
) => {
  const sources = new Map([
    [
      LEDES_ROUTE,
      `import { readEntries } from "@/api/handlers/time-entries/export-query";
       const config = ${config};
       export default createSafeHandler(config, async ({ tx }) => render(await readEntries(tx)));`,
    ],
    [
      LEDES_QUERY,
      `${imports}
       const unrelated = (tx) => tx.select().from(other).limit(CAP);
       export const readEntries = async (tx) => ${readBody};`,
    ],
  ]);
  return findExportReads({
    files: [...sources.keys()],
    read: (path) => sources.get(path),
  });
};

test("an export is followed into the reads its file is made of", () => {
  const selected = "tx.select().from(timeEntries).orderBy(timeEntries.id)";
  // The time export once stopped at its row limit without saying so.
  const [limited, ...others] = exportReadsOf(
    `await ${selected}.limit(LIMITS.exportRowLimit)`,
  );
  expect(others).toEqual([]);
  expect(limited).toMatchObject({
    file: LEDES_QUERY,
    function: "readEntries",
    read: "limit",
    route: LEDES_ROUTE,
  });

  for (const read of [
    "readBounded",
    "readCapped",
    "readCursorPage",
    "readLeading",
  ]) {
    expect(
      exportReadsOf(`await ${read}(${selected}, CAP)`).map((item) => item.read),
    ).toEqual([read]);
  }
  expect(
    exportReadsOf("await tx.query.timeEntries.findMany({ limit: CAP })"),
  ).toHaveLength(1);

  for (const complete of [
    `await readAllPages({ tx, pageAfter: () => ${selected} })`,
    `await boundedAll({ max: CAP, query: (limit) => ${selected}.limit(limit) })`,
    `await boundedAll({ max: CAP, query: (limit) => tx.execute(sql\`SELECT 1 FROM time_entries LIMIT \${limit}\`) })`,
    `await walkAuditLogPages({ readRows: async (after, limit) => await ${selected}.limit(limit) })`,
    `await ${selected}.limit(1)`,
    `await ${selected}.where(inArray(timeEntries.id, ids)).limit(ids.length)`,
    `await ${selected}.where(inArray(timeEntries.id, [...ids])).limit(ids.size + 1)`,
    `await tx.query.timeEntries.findMany({ where: { id: { in: ids } }, limit: ids.length })`,
    "await tx.execute(sql`SELECT 1 FROM time_entries LIMIT 1`)",
  ]) {
    expect(exportReadsOf(complete)).toEqual([]);
  }
});

test("a limit is followed under any name and in any form", () => {
  const selected = "tx.select().from(timeEntries).orderBy(timeEntries.id)";
  expect(
    exportReadsOf(
      `await loadRows(${selected}, CAP)`,
      'import { readCapped as loadRows } from "@/api/lib/db/read-bounded";',
    ).map(({ read }) => read),
  ).toEqual(["readCapped"]);
  // A namesake proves nothing.
  expect(
    exportReadsOf(
      `await boundedAll({ query: () => ${selected}.limit(CAP) })`,
      "const boundedAll = async ({ query }) => await query();",
    ),
  ).toHaveLength(1);

  for (const partial of [
    // The owner's limit is handed over and not used.
    `await boundedAll({ max: 1000, query: (limit) => ${selected}.limit(100) })`,
    `await walkAuditLogPages({ readRows: async (after, limit) => await ${selected}.limit(100) })`,
    // As many rows as some other list has.
    `await ${selected}.limit(others.length)`,
    `await ${selected}.limit(1 + 1 + 1)`,
    "await tx.query.timeEntries.findMany(options)",
    "await tx.execute(sql`SELECT 1 FROM time_entries LIMIT 500`)",
    `await tx.execute(sql\`SELECT 1 FROM time_entries LIMIT \${CAP}\`)`,
    "await tx.execute(sql`SELECT 1 FROM time_entries FETCH FIRST 500 ROWS ONLY`)",
  ]) {
    expect(exportReadsOf(partial)).toHaveLength(1);
  }
});

test("an export is followed through every way a helper can be imported", () => {
  const read = "tx.select().from(timeEntries).limit(CAP)";
  const helper = "apps/api/src/lib/rows.ts";
  const readsWith = (
    imported: string,
    call: string,
    files: Record<string, string>,
  ) => {
    const sources = new Map([
      [
        LEDES_ROUTE,
        `${imported}
         export default createSafeHandler({}, async ({ tx }) => render(await ${call}));`,
      ],
      ...Object.entries(files),
    ]);
    return findExportReads({
      files: [...sources.keys()],
      read: (path) => sources.get(path),
    });
  };
  const direct = `export const readRows = (tx) => ${read};`;
  const named = 'import { readRows } from "@/api/lib/rows";';
  for (const [imported, call, files] of [
    [
      'import * as rows from "@/api/lib/rows";',
      "rows.readRows(tx)",
      { [helper]: direct },
    ],
    [
      'import { readRows } from "@/api/lib/rows.ts";',
      "readRows(tx)",
      { [helper]: direct },
    ],
    [
      named,
      "readRows(tx)",
      {
        [helper]: `const local = (tx) => ${read}; export { local as readRows };`,
      },
    ],
    [
      named,
      "readRows(tx)",
      {
        [helper]: 'export { inner as readRows } from "./inner";',
        "apps/api/src/lib/inner.ts": `export const inner = (tx) => ${read};`,
      },
    ],
    [
      named,
      "readRows(tx)",
      {
        [helper]: 'export * from "./inner";',
        "apps/api/src/lib/inner.ts": direct,
      },
    ],
    [
      named,
      "readRows(tx)",
      {
        [helper]: 'import { readRows } from "./inner"; export { readRows };',
        "apps/api/src/lib/inner.ts": direct,
      },
    ],
    [
      named,
      "readRows(tx)",
      { [helper]: `const readRows = (tx) => ${read}; export { readRows };` },
    ],
    [named, "readRows(tx)", { "apps/api/src/lib/rows/index.ts": direct }],
    [
      'import { Rows } from "@/api/lib/rows";',
      "new Rows(tx).all()",
      { [helper]: `export class Rows { all() { return ${read}; } }` },
    ],
  ] as const) {
    expect(readsWith(imported, call, files)).toHaveLength(1);
  }
});

test("an export that reads page by page is found by either kind of import", () => {
  for (const [imported, call] of [
    [
      'import { readAllPages } from "@/api/lib/db/read-all-pages";',
      "readAllPages",
    ],
    [
      'import * as pages from "@/api/lib/db/read-all-pages";',
      "pages.readAllPages",
    ],
    [
      'import { walkAuditLogPages } from "@/api/lib/db/read-all-pages";',
      "walkAuditLogPages",
    ],
  ]) {
    const source = `${imported}
      export default createSafeHandler({}, async ({ tx }) => render(await ${call}({ tx })));`;
    expect(
      pagedExportRoutes({
        files: [LEDES_ROUTE],
        read: (path) => (path === LEDES_ROUTE ? source : undefined),
      }),
    ).toEqual([LEDES_ROUTE]);
  }
});

test("a property or type that shares a helper's name is not a call to it", () => {
  const sources = new Map([
    [
      LEDES_ROUTE,
      `const rows = (tx) => tx.select().from(timeEntries).limit(CAP);
       export const other = 1;`,
    ],
    [
      "apps/api/src/handlers/documents/open.ts",
      `import { limited } from "@/api/lib/rows";
       const config = { contentDelivery: { reason: "", type: "audited" } };
       export default createSafeHandler(config, async ({ tx }) => ({ limited: tx.limited }));`,
    ],
    [
      "apps/api/src/lib/rows.ts",
      "export const limited = (tx) => tx.select().from(timeEntries).limit(CAP);",
    ],
  ]);
  expect(
    findExportReads({
      files: [...sources.keys()],
      read: (path) => sources.get(path),
    }),
  ).toEqual([]);
});

test("only reads seen since the scope grew wait for their lines to change", () => {
  const widened = (path: string, body: string) =>
    findTransferReads(path, `const list = async () => await ${body};`).map(
      (found) => found.widened,
    );
  const limited = "tx.select().from(rows).limit(CAP)";
  expect(widened("apps/api/src/lib/rows.ts", limited)).toEqual([false]);
  expect(widened("apps/api/src/mcp/rows.ts", limited)).toEqual([true]);
  expect(
    widened(
      "apps/api/src/lib/rows.ts",
      "tx.query.rows.findMany({ limit: CAP })",
    ),
  ).toEqual([true]);
  expect(widened("apps/api/src/lib/rows.ts", "readCapped(query, CAP)")).toEqual(
    [true],
  );
});

test("an export's limited read needs a waiver, and a waiver needs its read", () => {
  const found = exportReadsOf("await readBounded(query, CAP)");
  const waiver = {
    file: LEDES_QUERY,
    function: "readEntries",
    reason: "One file holds this many rows.",
    told: "The export is refused.",
    holds: [{ file: "limits.ts", text: "exportRowLimit: 10_000" }],
  };
  expect(exportReadErrors(found, [])).toHaveLength(1);
  expect(exportReadErrors(found, [waiver])).toEqual([]);
  expect(exportReadErrors([], [waiver])).toHaveLength(1);
});

test("only the complete reads prove a set complete", () => {
  const source = "if (isCompleteWithin(rows, CAP)) { rows; }";
  expect(
    completeRowsProofErrors(
      new Map([
        ["apps/api/src/lib/db/bounded-all.ts", source],
        [LEDES_ROUTE, source],
        [LEDES_QUERY, "/** See isCompleteWithin. */ export const rows = [];"],
      ]),
    ),
  ).toHaveLength(1);
});

test("raising the limit a waiver rests on asks for it to be judged again", () => {
  const waiver = {
    file: LEDES_QUERY,
    function: "readEntries",
    reason: "All or nothing.",
    told: "The export is refused.",
    holds: [{ file: "limits.ts", text: "exportRowLimit: 10_000" }],
  };
  const errorsAt = (limits: string) =>
    waiverHoldErrors([waiver], (path) =>
      path === "limits.ts" ? limits : undefined,
    );
  expect(errorsAt("exportRowLimit: 10_000,")).toEqual([]);
  expect(errorsAt("exportRowLimit: 100_000,")).toHaveLength(1);
  expect(() =>
    parseExportReadWaivers(JSON.stringify([{ ...waiver, holds: [] }]), "list"),
  ).toThrow("must list a file, function, reason, told and holds");
});
