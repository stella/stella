import { beforeAll, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { FEATURE_REGISTRY } from "../../src/lib/feature-access/registry";
import {
  assertFeatureAccessDeclarations,
  moduleSummary,
  validateFeatureAccessDeclarations,
} from "./feature-access-declarations";

const registry = {
  fixture: {
    enrolment: "invitation",
    ownership: {
      handlerDirectories: ["apps/api/src/routes/feature"],
      tableSchemaFiles: ["apps/api/src/db/schema/feature.ts"],
      coreModules: ["apps/api/src/feature/core.ts"],
      conditionalModules: ["apps/api/src/feature/layout.ts"],
    },
  },
} as const;
const baseSources = new Map([
  ["apps/api/src/routes/feature/run.ts", "export const run = () => true;"],
  [
    "apps/api/src/db/schema/feature.ts",
    'export const featureRows = p.pgTable("fixture_rows", {});',
  ],
  [
    "apps/api/src/db/schema/ordinary.ts",
    'export const ordinaryRows = p.pgTable("ordinary_rows", {});',
  ],
  [
    "apps/api/src/db/schema.ts",
    'export * from "./schema/feature"; export * from "./schema/ordinary";',
  ],
  ["apps/api/src/feature/core.ts", "export const run = () => true;"],
  [
    "apps/api/src/feature/layout.ts",
    'import { run } from "./core"; export const layout = () => run();',
  ],
]);
const check = (
  source: string,
  config: Record<string, unknown> = {},
  additional: readonly (readonly [string, string])[] = [],
) =>
  validateFeatureAccessDeclarations({
    registry,
    endpoints: [{ file: "apps/api/src/routes/ordinary.ts", config }],
    sources: new Map([
      ...baseSources,
      ["apps/api/src/routes/ordinary.ts", source],
      ...additional,
    ]),
  });
const required = { featureAccess: { type: "required", featureId: "fixture" } };
const conditional = {
  featureAccess: {
    type: "conditional",
    featureId: "fixture",
    usesFeature: () => true,
  },
};

test("reviewed management exempts billing and invoice invitations only on that dependency path", () => {
  const management = "apps/api/src/routes/feature/management.ts";
  const ordinary = "apps/api/src/routes/ordinary.ts";
  const sources = new Map([
    ...baseSources,
    [
      management,
      'import { run } from "../../feature/core"; export const manage = () => run();',
    ],
    [
      ordinary,
      'import { manage } from "./feature/management"; import { run } from "../feature/core"; export const runBoth = () => [manage(), run()];',
    ],
  ]);
  const invoiceManagementFiles = new Set([management]);
  const endpoints = [
    { file: management, config: {} },
    { file: ordinary, config: {} },
  ];
  const violations = validateFeatureAccessDeclarations({
    registry: {
      "time-billing": registry.fixture,
      "invoice-links": registry.fixture,
    },
    endpoints,
    sources,
    invoiceManagementFiles,
  });
  expect(violations.filter(({ file }) => file === management)).toEqual([]);
  for (const featureId of ["time-billing", "invoice-links"]) {
    expect(violations).toContainEqual({
      file: ordinary,
      message: `source ownership requires featureAccess ${featureId}`,
    });
  }
  expect(
    validateFeatureAccessDeclarations({
      registry: { fixture: registry.fixture },
      endpoints: [{ file: management, config: {} }],
      sources,
      invoiceManagementFiles,
    }),
  ).toContainEqual({
    file: management,
    message: "source ownership requires featureAccess fixture",
  });
});

describe("feature source declarations", () => {
  test("the canonical database factory registers schemas without consuming their feature data", () => {
    const owner = [
      "apps/api/src/db/sql-client.ts",
      "export const createDatabase = (options) => options;",
    ] as const;
    const registration =
      'import { createDatabase } from "@/api/db/sql-client"; import * as schema from "../db/schema"; export const db = createDatabase({ relations: schema });';
    expect(check(registration, {}, [owner])).toEqual([]);
    expect(
      check(`${registration} export const leak = schema.featureRows;`, {}, [
        owner,
      ]),
    ).toMatchObject([
      { message: "source ownership requires featureAccess fixture" },
    ]);
  });
  test("type-only table vocabulary does not consume feature data", () => {
    expect(
      check(
        'export type TableName = "fixture_rows"; export const run = () => true;',
      ),
    ).toEqual([]);
    expect(
      check("export const run = () => sql`SELECT * FROM fixture_rows`;"),
    ).toMatchObject([
      { message: "source ownership requires featureAccess fixture" },
    ]);
  });
  test.each([
    ["registry", "export const TOOL_SETS = [core];"],
    ["registry", "export const TOOL_SETS = { a: core };"],
    [
      "admitted",
      'import { isMcpDescriptorFeatureEnabled as admit } from "@/api/mcp/feature-access"; export const run = () => admit({}) && core();',
    ],
  ] as const)(
    "%s dispatch boundaries preserve direct-access ownership enforcement: %s",
    (type, declaration) => {
      const module = "apps/api/src/dispatch/tools.ts";
      const boundary =
        type === "registry"
          ? { type, module, registry: "TOOL_SETS" }
          : { type, module, admission: "isMcpDescriptorFeatureEnabled" };
      const sources = new Map([
        ...baseSources,
        [
          "apps/api/src/mcp/feature-access.ts",
          "export const isMcpDescriptorFeatureEnabled = () => true;",
        ],
        [
          module,
          `import { run as core } from "../feature/core"; ${declaration}`,
        ],
        [
          "apps/api/src/routes/ordinary.ts",
          'import * as tools from "../dispatch/tools"; export const run = () => tools;',
        ],
      ]);
      const validate = () =>
        validateFeatureAccessDeclarations({
          registry: {
            fixture: {
              ...registry.fixture,
              ownership: {
                ...registry.fixture.ownership,
                dispatchModules: [boundary],
              },
            },
          },
          endpoints: [{ file: "apps/api/src/routes/ordinary.ts", config: {} }],
          sources,
        });
      expect(validate()).toEqual([]);
      sources.set(
        "apps/api/src/routes/ordinary.ts",
        'import { run } from "../feature/core"; export const direct = () => run();',
      );
      expect(validate()).toContainEqual({
        file: "apps/api/src/routes/ordinary.ts",
        message: "source ownership requires featureAccess fixture",
      });
      sources.set(
        module,
        type === "registry"
          ? "export const TOOL_SETS = 0;"
          : 'import { isMcpDescriptorFeatureEnabled } from "@/api/mcp/feature-access"; export const run = () => true;',
      );
      expect(validate()).toContainEqual({
        file: module,
        message: `feature fixture has an invalid ${type} dispatch boundary`,
      });
      sources.delete(module);
      expect(validate()).toContainEqual({
        file: module,
        message: "feature fixture owns a missing dispatch module",
      });
    },
  );
  test("shared view storage and feature execution have separate owners", () => {
    const file = "apps/api/src/routes/ordinary.ts";
    const shared = "apps/api/src/db/schema/views.ts";
    const source =
      'import { views } from "@/api/db/schema/views"; export const read = (tx) => tx.select().from(views);';
    const sources = new Map([
      ...baseSources,
      [shared, 'export const views = p.pgTable("workspace_views", {});'],
      [file, source],
    ]);
    const options = { sources, endpoints: [{ file, config: {} }] };
    expect(validateFeatureAccessDeclarations({ ...options, registry })).toEqual(
      [],
    );
    const broadRegistry = {
      fixture: {
        ...registry.fixture,
        ownership: {
          ...registry.fixture.ownership,
          conditionalTableSchemas: { [shared]: ["views"] },
        },
      },
    };
    expect(
      validateFeatureAccessDeclarations({
        ...options,
        registry: broadRegistry,
      }),
    ).toContainEqual({
      file,
      message: "source ownership requires featureAccess fixture",
    });
    sources.set(
      file,
      'import { run } from "@/api/feature/core"; export const execute = () => run();',
    );
    expect(
      validateFeatureAccessDeclarations({ ...options, registry }),
    ).toContainEqual({
      file,
      message: "source ownership requires featureAccess fixture",
    });
  });
  test.each(["capability", "scheduler"] as const)(
    "%s registration is a dispatch boundary with independently declared entries",
    (kind) => {
      const handler =
        kind === "scheduler"
          ? "apps/api/src/lib/scheduler/tasks/feature.ts"
          : "apps/api/src/routes/feature/run.ts";
      const registryFile = "apps/api/src/dispatch/registry.ts";
      const name =
        kind === "scheduler" ? "SCHEDULER_TASKS" : "CAPABILITY_DISPATCH";
      const target =
        kind === "scheduler"
          ? "task: run"
          : 'load: () => import("../routes/feature/run")';
      const registration = `import { run } from "${kind === "scheduler" ? "../lib/scheduler/tasks/feature" : "../routes/feature/run"}";
export const ${name} = { run: { featureId: "fixture", ${target} } };`;
      const sources = new Map([
        ...baseSources,
        [
          handler,
          'import { run as core } from "@/api/feature/core"; export const featureAccess = { type: "required", featureId: "fixture" }; export const run = () => core();',
        ],
        [registryFile, registration],
        [
          "apps/api/src/routes/ordinary.ts",
          `import * as registry from "../dispatch/registry"; export const list = () => registry;`,
        ],
      ]);
      const endpoints = [
        { file: "apps/api/src/routes/ordinary.ts", config: {} },
        ...(kind === "capability" ? [{ file: handler, config: required }] : []),
      ];
      const validate = () =>
        validateFeatureAccessDeclarations({ registry, endpoints, sources });
      expect(validate()).toEqual([]);
      sources.set(
        registryFile,
        registration.replace('featureId: "fixture", ', ""),
      );
      expect(validate()).toContainEqual({
        file: `${registryFile}.dispatch-entry-0.ts`,
        message: "source ownership requires featureAccess fixture",
      });
      sources.set(registryFile, registration);
      sources.set(
        "apps/api/src/routes/ordinary.ts",
        `import { run } from "${kind === "scheduler" ? "../lib/scheduler/tasks/feature" : "./feature/run"}"; export const direct = () => run();`,
      );
      expect(validate()).toContainEqual({
        file: "apps/api/src/routes/ordinary.ts",
        message: "source ownership requires featureAccess fixture",
      });
      sources.set(
        "apps/api/src/routes/ordinary.ts",
        "export const ordinary = true;",
      );
      if (kind === "scheduler") {
        sources.set(
          handler,
          sources
            .get(handler)
            ?.replace(
              'export const featureAccess = { type: "required", featureId: "fixture" }; ',
              "",
            ) ?? "",
        );
      } else {
        endpoints.splice(1, 1, { file: handler, config: {} });
      }
      expect(validate()).toContainEqual({
        file: handler,
        message: "source ownership requires featureAccess fixture",
      });
    },
  );
  test("aggregate registry spreads retain entry validation and mixed imports retain ownership", () => {
    const additional = [
      [
        "apps/api/src/dispatch/leaf.ts",
        'export const CAPABILITY_DISPATCH = { run: { featureId: "fixture", load: () => import("../routes/feature/run") } };',
      ],
      [
        "apps/api/src/dispatch/registry.ts",
        'import { CAPABILITY_DISPATCH as leaf } from "./leaf"; export const CAPABILITY_DISPATCH = { ...leaf };',
      ],
    ] as const;
    expect(
      check(
        'import { CAPABILITY_DISPATCH } from "../dispatch/registry";',
        {},
        additional,
      ),
    ).toEqual([]);
    expect(
      check(
        'import { run } from "./feature/run"; export const CAPABILITY_DISPATCH = { run: { featureId: "fixture", task: run } }; export const direct = () => run();',
      ),
    ).toContainEqual({
      file: "apps/api/src/routes/ordinary.ts",
      message: "source ownership requires featureAccess fixture",
    });
    expect(
      check(
        'import { run } from "./feature/run"; export const CAPABILITY_DISPATCH = { ...run };',
      ),
    ).toHaveLength(1);
  });
  test("named schema barrel imports require only the selected table owner", () => {
    expect(check('import { ordinaryRows } from "@/api/db/schema";')).toEqual(
      [],
    );
    expect(
      check('import { featureRows as rows } from "@/api/db/schema";'),
    ).toHaveLength(1);
    expect(
      check('import { featureRows } from "@/api/db/schema";', required),
    ).toEqual([]);
    expect(
      check('import type { featureRows } from "@/api/db/schema";'),
    ).toEqual([]);
    expect(
      check('import { type featureRows } from "@/api/db/schema";'),
    ).toEqual([]);
  });
  test("required table symbols gate shared-schema consumers without gating sibling tables", () => {
    const file = "apps/api/src/routes/ordinary.ts";
    const schemaFile = "apps/api/src/db/schema/feature.ts";
    const selectedRegistry = {
      fixture: {
        ...registry.fixture,
        ownership: {
          ...registry.fixture.ownership,
          tableSchemaFiles: [],
          tableSchemas: { [schemaFile]: ["featureRows"] },
        },
      },
    } as const;
    const sources = new Map([
      ...baseSources,
      [
        schemaFile,
        'export const featureRows = p.pgTable("fixture_rows", {}); export const siblingRows = p.pgTable("sibling_rows", {});',
      ],
    ]);
    const validate = (source: string, config: Record<string, unknown> = {}) => {
      sources.set(file, source);
      return validateFeatureAccessDeclarations({
        registry: selectedRegistry,
        endpoints: [{ file, config }],
        sources,
      });
    };
    for (const specifier of ["../db/schema/feature", "../db/schema"]) {
      expect(validate(`import { siblingRows } from "${specifier}";`)).toEqual(
        [],
      );
      const read = `import { featureRows as rows } from "${specifier}";`;
      expect(validate(read)).toHaveLength(1);
      expect(validate(read, required)).toEqual([]);
    }
    for (const read of [
      'import * as tables from "../db/schema/feature"; const rows = tables.featureRows;',
      "const rows = sql`select * from fixture_rows`;",
    ]) {
      expect(validate(read)).toHaveLength(1);
      expect(validate(read, required)).toEqual([]);
    }
    sources.set(
      schemaFile,
      'export const siblingRows = p.pgTable("sibling_rows", {});',
    );
    expect(validate("")).toContainEqual({
      file: schemaFile,
      message: "feature fixture owns a missing table symbol featureRows",
    });
  });
  test("helper imports and named reexports preserve table ownership", () => {
    const additional = [
      [
        "apps/api/src/helpers/read.ts",
        'import { featureRows } from "../db/schema"; export const read = () => featureRows;',
      ],
      [
        "apps/api/src/helpers/barrel.ts",
        'export { read as renamed } from "./read";',
      ],
    ] as const;
    expect(
      check('import { renamed } from "../helpers/barrel";', {}, additional),
    ).toHaveLength(1);
    expect(
      check(
        'import { renamed } from "../helpers/barrel";',
        required,
        additional,
      ),
    ).toEqual([]);
  });
  test("direct and helper SQL literals require the owned table policy", () => {
    expect(
      check('const query = sql`select * from "fixture_rows"`;'),
    ).toHaveLength(1);
    expect(
      check('import { read } from "../helpers/read";', {}, [
        [
          "apps/api/src/helpers/read.ts",
          'export const read = () => sql.raw("select * from fixture_rows");',
        ],
      ]),
    ).toHaveLength(1);
    expect(
      check("// fixture_rows\nconst query = sql`select * from ordinary_rows`;"),
    ).toEqual([]);
    expect(
      check("const query = sql`select * from fixture_rows`; ", required),
    ).toEqual([]);
  });
  test("conditional helper is a policy boundary, requiring the conditional declaration", () => {
    const source = 'import { layout } from "../feature/layout";';
    expect(check(source)).toHaveLength(1);
    expect(check(source, required)).toHaveLength(1);
    expect(check(source, conditional)).toEqual([]);
    expect(
      check(source, {
        featureAccess: { type: "conditional", featureId: "fixture" },
      }),
    ).toHaveLength(1);
  });
  test("Drizzle schema registration is structural; actual table access still requires policy", () => {
    const registration =
      'import { drizzle as connect } from "drizzle-orm/bun-sql"; import * as schema from "../db/schema"; export const db = connect({ schema });';
    const additional = [["apps/api/src/helpers/db.ts", registration]] as const;
    expect(
      check('import { db } from "../helpers/db";', {}, additional),
    ).toEqual([]);
    expect(
      check('import { db } from "../helpers/db";', {}, [
        [
          "apps/api/src/helpers/db.ts",
          `${registration} export const read = () => schema.featureRows;`,
        ],
      ]),
    ).toHaveLength(1);
  });
  test("dynamic core imports and owned handler directories require a declaration", () => {
    expect(check('const run = await import("../feature/core");')).toHaveLength(
      1,
    );
    expect(
      validateFeatureAccessDeclarations({
        registry,
        endpoints: [{ file: "apps/api/src/routes/feature/run.ts", config: {} }],
        sources: new Map([
          ...baseSources,
          [
            "apps/api/src/routes/feature/run.ts",
            "export const run = () => true;",
          ],
        ]),
      }),
    ).toHaveLength(1);
  });
  test("conditional table consumers require the shared policy helper", () => {
    const conditionalRegistry = {
      fixture: {
        ...registry.fixture,
        ownership: {
          ...registry.fixture.ownership,
          conditionalTableSchemas: {
            "apps/api/src/db/schema/layout.ts": ["layouts"],
          },
        },
      },
    } as const;
    const file = "apps/api/src/routes/ordinary.ts";
    const sources = new Map([
      ...baseSources,
      [
        "apps/api/src/db/schema/layout.ts",
        'export const layouts = p.pgTable("fixture_layouts", {});',
      ],
    ]);
    sources.set(file, 'import { other } from "../db/schema/layout";');
    expect(
      validateFeatureAccessDeclarations({
        registry: conditionalRegistry,
        endpoints: [{ file, config: {} }],
        sources,
      }),
    ).toEqual([]);
    sources.set(
      file,
      'import * as tables from "../db/schema/layout"; const rows = tables.other;',
    );
    expect(
      validateFeatureAccessDeclarations({
        registry: conditionalRegistry,
        endpoints: [{ file, config: {} }],
        sources,
      }),
    ).toEqual([]);
    for (const read of [
      'import { layouts } from "../db/schema/layout";',
      'import * as tables from "../db/schema/layout"; const rows = tables.layouts;',
      'import * as tables from "../db/schema/layout"; const rows = Object.values(tables);',
      'import * as tables from "../db/schema/layout"; const key = "layouts"; const rows = tables[key];',
      "const rows = sql`select * from fixture_layouts`;",
      // An instantiation expression still evaluates its expression.
      "export const rows = db.query.layouts<Row>;",
    ]) {
      sources.set(file, read);
      expect(
        validateFeatureAccessDeclarations({
          registry: conditionalRegistry,
          endpoints: [{ file, config: conditional }],
          sources,
        }),
      ).toEqual([
        {
          file,
          message:
            "featureAccess fixture conditional tables require the shared policy module",
        },
      ]);
      sources.set(file, `${read} import { layout } from "../feature/layout";`);
      expect(
        validateFeatureAccessDeclarations({
          registry: conditionalRegistry,
          endpoints: [{ file, config: conditional }],
          sources,
        }),
      ).toEqual([]);
    }
  });
  test("unknown declarations, missing sources and empty ownership refuse the build", () => {
    expect(
      check("", { featureAccess: { type: "required", featureId: "unknown" } }),
    ).toHaveLength(1);
    expect(
      validateFeatureAccessDeclarations({
        registry: { fixture: { enrolment: "invitation" } },
        endpoints: [],
        sources: new Map(),
      }),
    ).toHaveLength(1);
    expect(() =>
      assertFeatureAccessDeclarations({
        registry,
        endpoints: [],
        sources: new Map(),
      }),
    ).toThrow("missing source");
  });
  test("only desktop features may omit API source ownership", () => {
    expect(
      validateFeatureAccessDeclarations({
        registry: { "activity-timeline": { enrolment: "invitation" } },
        endpoints: [],
        sources: new Map(),
      }),
    ).toEqual([]);
    expect(
      validateFeatureAccessDeclarations({
        registry: {
          "activity-timeline": {
            enrolment: "invitation",
            ownership: {
              handlerDirectories: [],
              tableSchemaFiles: [],
              coreModules: [],
            },
          },
        },
        endpoints: [],
        sources: new Map(),
      }),
    ).toEqual([
      {
        file: "feature registry",
        message: "feature activity-timeline requires nonempty ownership",
      },
    ]);
  });
  test("every endpoint reaching a shared module receives its feature uses", () => {
    const declared = "apps/api/src/routes/declared.ts";
    const throughTable = "apps/api/src/routes/through-table.ts";
    const throughCore = "apps/api/src/routes/through-core.ts";
    // The declared endpoint is checked first and reaches both shared modules,
    // so the later endpoints read the table use and the ownership boundary
    // from the per-run cache.
    expect(
      validateFeatureAccessDeclarations({
        registry,
        endpoints: [
          { file: declared, config: required },
          { file: throughTable, config: {} },
          { file: throughCore, config: {} },
        ],
        sources: new Map([
          ...baseSources,
          [
            "apps/api/src/lib/rows.ts",
            'export const read = (tx) => tx.execute("select * from fixture_rows");',
          ],
          [
            declared,
            'import { read } from "../lib/rows"; import { run } from "../feature/core"; export default () => run() && read;',
          ],
          [
            throughTable,
            'import { read } from "../lib/rows"; export default read;',
          ],
          [
            throughCore,
            'import { run } from "../feature/core"; export default run;',
          ],
        ]),
      }),
    ).toEqual([
      {
        file: throughCore,
        message: "source ownership requires featureAccess fixture",
      },
      {
        file: throughTable,
        message: "source ownership requires featureAccess fixture",
      },
    ]);
  });

  // The capability exporter runs this over ~1,400 endpoints sharing most of
  // one module graph. Re-analysing every reachable module per endpoint once
  // cost ~30 s per export. Module analysis enumerates the registry, so the
  // enumerations each extra endpoint adds must stay below the shared module
  // count (per-endpoint re-analysis added ~11 per module).
  test("shared modules are analysed once, not once per endpoint", () => {
    const moduleCount = 20;
    const body = Array.from(
      { length: 10 },
      (_, index) =>
        `export const f${index} = (db: Db) => db.query.rows${index}.findMany({ where: "ordinary_rows_${index}" });`,
    ).join("\n");
    const shared = new Map(baseSources);
    for (let index = 0; index < moduleCount; index += 1) {
      const next =
        index + 1 < moduleCount
          ? `import { f0 as next } from "./m${index + 1}";\nexport const chain = () => next;\n`
          : "";
      shared.set(`apps/api/src/lib/m${index}.ts`, `${next}${body}`);
    }
    const registryReads = (count: number) => {
      let reads = 0;
      const counted = new Proxy(registry, {
        ownKeys: (target) => {
          reads += 1;
          return Reflect.ownKeys(target);
        },
      });
      const endpoints = Array.from({ length: count }, (_, index) => ({
        file: `apps/api/src/routes/e${index}.ts`,
        config: {},
      }));
      const sources = new Map(shared);
      for (const { file } of endpoints) {
        sources.set(file, 'import { f0 } from "../lib/m0"; export default f0;');
      }
      validateFeatureAccessDeclarations({
        registry: counted,
        endpoints,
        sources,
      });
      return reads;
    };
    const perEndpoint = (registryReads(9) - registryReads(1)) / 8;
    expect(perEndpoint).toBeLessThan(moduleCount);
  });
});

// The first validation reads every module the handlers reach; the others reuse
// its summaries. One test per question keeps each far below the time limit.
describe("feature source declarations of the real handlers", () => {
  const sources = new Map<string, string>();
  beforeAll(async () => {
    const apiDirectory = fileURLToPath(new URL("../../", import.meta.url));
    for await (const file of new Bun.Glob("{src,scripts}/**/*.{ts,tsx}").scan({
      cwd: apiDirectory,
    })) {
      if (file.includes(".test.") || file.startsWith("src/tests/")) {
        continue;
      }
      sources.set(
        `apps/api/${file}`,
        await Bun.file(`${apiDirectory}${file}`).text(),
      );
    }
  });

  const ordinaryHandlers = [
    "apps/api/src/handlers/account-exports/download.ts",
    "apps/api/src/handlers/contacts/get.ts",
  ];
  test("ordinary handlers need no feature, verification handlers need theirs", () => {
    const featureFile = "apps/api/src/handlers/lists/verifications/create.ts";
    for (const file of [...ordinaryHandlers, featureFile]) {
      expect(sources.has(file)).toBe(true);
    }
    const violations = validateFeatureAccessDeclarations({
      registry: FEATURE_REGISTRY,
      endpoints: [
        ...ordinaryHandlers.map((file) => ({ file, config: {} })),
        { file: featureFile, config: {} },
      ],
      sources,
    });
    for (const ordinary of ordinaryHandlers) {
      expect(
        violations.filter((violation) => violation.file === ordinary),
      ).toEqual([]);
    }
    expect(
      violations.some(
        (violation) =>
          violation.file === featureFile &&
          violation.message.includes(
            "requires featureAccess list-verification",
          ),
      ),
    ).toBe(true);
  });

  const invoiceSendFile = (action: string) =>
    `apps/api/src/handlers/invoices/sends/${action}.ts`;
  test.each(["create", "list", "revoke"])(
    "the invoice send handler %s requires its feature",
    (action) => {
      const file = invoiceSendFile(action);
      expect(
        validateFeatureAccessDeclarations({
          registry: FEATURE_REGISTRY,
          endpoints: [{ file, config: {} }],
          sources,
        }),
      ).toContainEqual({
        file,
        message: "source ownership requires featureAccess invoice-links",
      });
      expect(
        validateFeatureAccessDeclarations({
          registry: FEATURE_REGISTRY,
          endpoints: [
            {
              file,
              config: {
                featureAccess: { type: "required", featureId: "invoice-links" },
              },
            },
          ],
          sources,
        }).filter((violation) => violation.file === file),
      ).toEqual([]);
    },
  );

  test.each(["list", "revoke"])(
    "the reviewed invoice management handler %s needs no feature",
    (action) => {
      const file = invoiceSendFile(action);
      expect(
        validateFeatureAccessDeclarations({
          registry: FEATURE_REGISTRY,
          endpoints: [{ file, config: {} }],
          sources,
          invoiceManagementFiles: new Set([file]),
        }).filter((violation) => violation.file === file),
      ).toEqual([]);
    },
  );

  test("a handler added to an owned directory requires its feature", () => {
    const additional = "apps/api/src/handlers/lists/fixture/list.ts";
    expect(
      validateFeatureAccessDeclarations({
        registry: FEATURE_REGISTRY,
        endpoints: [{ file: additional, config: {} }],
        sources: new Map([
          ...sources,
          [additional, "export const list = () => true;"],
        ]),
      }),
    ).toContainEqual({
      file: additional,
      message: "source ownership requires featureAccess legal-lists",
    });
  });
});

describe("module summaries", () => {
  test("reuse a summary only for the identical file name and source text", () => {
    const file = "apps/api/src/feature/parse-cache-probe.ts";
    const source = 'export const value = "one";';
    const first = moduleSummary(file, source);
    expect(moduleSummary(file, source)).toBe(first);
    expect(first.exports).toEqual([
      {
        type: "declaration",
        names: new Set(["value"]),
        constants: new Set(["value"]),
      },
    ]);

    const changed = moduleSummary(file, "export const value = 2;");
    expect(changed).not.toBe(first);
    expect(changed.exports).toEqual([
      { type: "declaration", names: new Set(["value"]), constants: new Set() },
    ]);

    const renamed = moduleSummary(
      "apps/api/src/feature/parse-cache-other.ts",
      "export const value = 2;",
    );
    expect(renamed).not.toBe(changed);
  });

  test("a summary keeps no syntax tree node", () => {
    const summary = moduleSummary(
      "apps/api/src/feature/summary-probe.ts",
      [
        'import * as schema from "./schema";',
        'import { run, type Shape } from "@/api/feature/core";',
        'export { helper as alias } from "./helper";',
        'export * from "./barrel";',
        "export const go = async (shape: Shape) => {",
        '  await import("./lazy");',
        "  return db.query.featureRows.findMany({ where: schema.rows.id });",
        "};",
        `export const label = \`feature_rows \${run()}\`;`,
      ].join("\n"),
    );
    const nodes: unknown[] = [];
    const visit = (value: unknown) => {
      if (value instanceof Set || Array.isArray(value)) {
        for (const item of value) {
          visit(item);
        }
      } else if (typeof value === "object" && value !== null) {
        if ("start" in value || "end" in value) {
          nodes.push(value);
        }
        for (const item of Object.values(value)) {
          visit(item);
        }
      }
    };
    visit(summary);
    expect(nodes).toEqual([]);
    expect(summary.dynamicImports).toEqual(["./lazy"]);
    expect(summary.dependencies).toEqual([
      {
        specifier: "./schema",
        plan: { type: "symbols", names: ["rows"] },
      },
      {
        specifier: "@/api/feature/core",
        plan: { type: "symbols", names: ["run"] },
      },
      { specifier: "./helper", plan: { type: "module" } },
      { specifier: "./barrel", plan: { type: "module" } },
    ]);
    expect(summary.namedImports).toEqual([
      { local: "run", imported: "run", specifier: "@/api/feature/core" },
    ]);
    expect(summary.querySymbols).toEqual(new Set(["featureRows"]));
    expect(summary.texts).toEqual(
      new Set([
        "./schema",
        "@/api/feature/core",
        "./helper",
        "./barrel",
        "./lazy",
        "feature_rows ",
        "",
      ]),
    );
  });

  test("a validation over reused trees matches the first and sees edits", () => {
    const direct =
      'import { run } from "@/api/feature/core"; export const go = () => run();';
    const first = check(direct);
    expect(first).not.toEqual([]);
    expect(check(direct)).toEqual(first);
    expect(check(direct, required)).toEqual([]);
    expect(check("export const go = () => true;")).toEqual([]);
    expect(check(direct)).toEqual(first);
  });
});
