import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";

import {
  OUTBOUND_TRANSPORT_CENSUS,
  type OutboundTransportCensusEntry,
} from "./outbound-transport-census";
import {
  isOutboundProductionModule,
  outboundTransportReferences,
  readOutboundProductionSources,
  readTransportFreeSubpaths,
  repositoryTransportFreeSubpaths,
  validateOutboundTransportCensus,
  validateOutboundTransportModulePaths,
} from "./outbound-transport-ownership";

const API_SOURCE = "apps/api/src/handlers/census-fixture.ts";

const references = (text: string, file = API_SOURCE): string[] =>
  outboundTransportReferences({ file, text });

const validateAtJsonBoundary = (options: unknown): unknown =>
  Reflect.apply(validateOutboundTransportCensus, undefined, [options]);

const censusEntry = ({
  path: owner,
  class: transportClass = "third-party",
  reason = "Keeps the request path in its owning boundary.",
  transports,
}: {
  path: OutboundTransportCensusEntry["path"];
  class?: OutboundTransportCensusEntry["class"];
  reason?: string;
  transports: readonly string[];
}): OutboundTransportCensusEntry => ({
  path: owner,
  class: transportClass,
  reason,
  transports,
});

describe("outbound transport ownership", () => {
  test("local Better Auth primitives stay separate from network SDKs", () => {
    for (const module of [
      "better-auth/cookies",
      "better-auth/adapters/drizzle",
      "better-auth/api",
    ]) {
      expect(references(`import * as primitive from "${module}";`)).toEqual([]);
    }
    for (const module of [
      "better-auth",
      "better-auth/plugins",
      "better-auth/crypto",
      "better-auth/db",
      "@better-auth/cimd",
      "@better-auth/oauth-provider/resource-client",
    ]) {
      expect(references(`import * as client from "${module}";`)).toEqual([
        `module:${module}`,
      ]);
    }
  });

  test("global request forms have one outbound capability", () => {
    const forms = [
      "void fetch(url);",
      "void globalThis.fetch(url);",
      "void self.fetch(url);",
      "void window.fetch(url);",
      'void globalThis["fetch"](url);',
      "const request = fetch; void request(url);",
      "const request = globalThis.fetch; void request(url);",
      "const { fetch: request } = globalThis; void request(url);",
    ] as const;

    assertProperty(
      "global request forms have one outbound capability",
      fc.property(fc.constantFrom(...forms), (text) => {
        expect(references(text)).toEqual(["global:fetch"]);
      }),
    );
  });

  const expectIndirectEnumeration = (text: string) => {
    expect(references(text)).toContain("indirect:transport");
    const sources = new Map([[API_SOURCE, text]]);
    for (const census of [
      [],
      [censusEntry({ path: API_SOURCE, transports: ["indirect:transport"] })],
    ]) {
      expect(
        validateOutboundTransportCensus({ sources, census, grantOwners: [] }),
      ).toContain(
        `${API_SOURCE}: indirect acquisition belongs to the bounded local module owner`,
      );
    }
  };

  test("enumerates indirect acquisition forms", () => {
    for (const text of [
      "void globalThis[memberName];",
      "const { [memberName]: member } = globalThis;",
      "let request; ({ fetch: request } = globalThis);",
      "const root = globalThis;",
      "let root; root = globalThis;",
      "const { window: browser } = globalThis;",
      "const { Reflect: reflection } = globalThis; reflection.get(globalThis, memberName);",
      "void Reflect.get(globalThis, memberName);",
      "void Reflect[methodName](globalThis, memberName);",
      "void globalThis.Reflect.get(globalThis, memberName);",
      "const reflection = globalThis.Reflect; void reflection.get(globalThis, memberName);",
      "void (Reflect as typeof Reflect).get(globalThis, memberName);",
      "void Reflect.get((globalThis as typeof globalThis), memberName);",
      "(require as typeof require)(modulePath);",
    ]) {
      expectIndirectEnumeration(text);
    }
  });

  test("local bindings named like globals have no capability", () => {
    expect(
      references(
        "function read(Reflect: Reader) { return Reflect.get(globalThis, memberName); }",
      ),
    ).toEqual([]);
    expect(
      references(
        "function load(require: Loader) { return require(modulePath); }",
      ),
    ).toEqual([]);
  });

  test("literal module loads keep their module capability", () => {
    expect(references('(require as typeof require)("node:http");')).toEqual([
      "module:node:http",
    ]);
  });

  test("tracks the global root returned by reflection", () => {
    for (const member of ['"window"', "memberName"]) {
      expect(
        references(
          `const browser = Reflect.get(globalThis, ${member}); void browser.fetch;`,
        ),
      ).toEqual(["global:fetch", "indirect:transport"]);
    }
    expect(
      references(
        'const runtime = Reflect.get(globalThis, "Bun"); void runtime.fetch;',
      ),
    ).toEqual(["global:Bun.fetch", "indirect:transport"]);
  });

  test("enumerates a non-literal import", () => {
    expectIndirectEnumeration(
      "const modulePath = declaredPath; await import(modulePath);",
    );
  });

  test("enumerates a non-literal require", () => {
    expectIndirectEnumeration(
      "const modulePath = declaredPath; require(modulePath);",
    );
  });

  test("only the bounded loader owner can acquire a dynamic module", () => {
    const owner = "packages/start-runtime/src/local-module-loader.ts";
    expect(references("await import(modulePath);", owner)).toEqual([
      "local:module-import",
    ]);
    expect(references("require(modulePath);", owner)).toEqual([
      "indirect:transport",
    ]);
    for (const specifier of [
      "@stll/start-runtime/local-module-loader",
      "../../../../packages/start-runtime/src/local-module-loader",
      "/workspace/stella/packages/start-runtime/src/local-module-loader.ts",
    ]) {
      expect(
        references(
          `import { loadLocalModule } from ${JSON.stringify(specifier)};`,
        ),
      ).toEqual(["local:module-loader"]);
    }
    expect(
      references(
        "await import(modulePath);",
        "packages/start-runtime/src/other.ts",
      ),
    ).toEqual(["indirect:transport"]);
  });

  test("literal destructured transports retain their capability", () => {
    for (const root of ["globalThis", "self", "window"]) {
      for (const member of [
        "fetch",
        "WebSocket",
        "EventSource",
        "XMLHttpRequest",
      ]) {
        expect(references(`const { ${member}: request } = ${root};`)).toEqual([
          `global:${member}`,
        ]);
      }
    }
  });

  test("enumerates a literal reflected transport member", () => {
    expect(references('void Reflect.get(globalThis, "fetch");')).toEqual([
      "global:fetch",
      "indirect:transport",
    ]);
  });

  test("ordinary computed access and static utility loads have no transport", () => {
    for (const text of [
      "void record[name];",
      "const { [name]: value, ...rest } = record;",
      "void Reflect.get(record, name);",
      "const window = record; void window[name];",
      "const self = record; const { ...rest } = self;",
      "function read(globalThis: object) { return Reflect.get(globalThis, name); }",
      "const Reflect = custom; void Reflect.get(globalThis, name);",
      'void globalThis["Math"];',
      "const { Math: math } = globalThis;",
      'void import("node:path");',
      'import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";',
      "void import(`node:path`);",
      "function load(require: Loader) { return require(modulePath); }",
      'type Module = typeof import("node:http");',
      "type Member = typeof globalThis[name];",
    ]) {
      expect(references(text)).toEqual([]);
    }
  });

  test("local request bindings have no outbound capability", () => {
    const shadowedForms = [
      "const fetch = (url: string) => url; void fetch(input);",
      "function read(fetch: (url: string) => unknown) { return fetch(input); }",
      "const globalThis = { fetch: (url: string) => url }; void globalThis.fetch(input);",
      "const self = { fetch: (url: string) => url }; void self.fetch(input);",
      "const window = { fetch: (url: string) => url }; void window.fetch(input);",
      "class XMLHttpRequest {} new XMLHttpRequest();",
      "const window = { XMLHttpRequest: class {} }; new window.XMLHttpRequest();",
    ] as const;

    assertProperty(
      "local request bindings have no outbound capability",
      fc.property(fc.constantFrom(...shadowedForms), (text) => {
        expect(references(text)).toEqual([]);
      }),
    );
  });

  test("JSX attribute names do not acquire transport capabilities", () => {
    assertProperty(
      "JSX attribute names do not acquire transport capabilities",
      fc.property(
        fc.constantFrom("fetch", "WebSocket", "EventSource", "XMLHttpRequest"),
        (name) => {
          const file = "apps/web/src/components/census-fixture.tsx";
          expect(references(`<Card ${name}={section} />`, file)).toEqual([]);
          expect(references(`<Card ${name}={${name}} />`, file)).toEqual([
            `global:${name}`,
          ]);
        },
      ),
    );
  });

  test("finds platform request constructors", () => {
    expect(references("void Bun.fetch(url);")).toEqual(["global:Bun.fetch"]);
    expect(references("void new WebSocket(url);")).toEqual([
      "global:WebSocket",
    ]);
    expect(references("new EventSource(url);")).toEqual(["global:EventSource"]);
    expect(references("new Bun.RedisClient(url);")).toEqual([
      "global:Bun.RedisClient",
    ]);
  });

  test("finds runtime module loads and ignores type-only declarations", () => {
    const runtimeForms = [
      'import { request } from "undici";',
      'export { request } from "node:https";',
      'const client = await import("node:http");',
      'const client = require("undici");',
    ] as const;

    for (const text of runtimeForms) {
      expect(references(text)).not.toEqual([]);
    }
    expect(references('import type { Dispatcher } from "undici";')).toEqual([]);
    expect(
      references('export type { ClientRequest } from "node:http";'),
    ).toEqual([]);
  });

  test("import trivia does not change transport classification", () => {
    const forms = [
      [
        'import "undici";',
        'import /* transport registration */\n/* 注釈 🌍 */ "undici";',
      ],
      [
        'import {} from "undici";',
        'import /* transport registration */\n/* 注釈 🌍 */ {} from "undici";',
      ],
      [
        'import client from "undici";',
        'import /* transport registration */\n/* 注釈 🌍 */ client from "undici";',
      ],
      [
        'import * as client from "undici";',
        'import /* transport registration */\n/* 注釈 🌍 */ * as client from "undici";',
      ],
      [
        'import { request } from "undici";',
        'import /* transport registration */\n/* 注釈 🌍 */ { request } from "undici";',
      ],
      [
        'import { type Dispatcher, request } from "undici";',
        'import /* transport registration */\n/* 注釈 🌍 */ { type Dispatcher, request } from "undici";',
      ],
      [
        'import { type Dispatcher } from "undici";',
        'import /* transport registration */\n/* 注釈 🌍 */ { type Dispatcher } from "undici";',
      ],
      [
        'import type { Dispatcher } from "undici";',
        'import /* transport registration */\n/* 注釈 🌍 */ type { Dispatcher } from "undici";',
      ],
    ] as const;

    expect(references(forms[0][0])).toEqual(["module:undici"]);
    for (const [plain, withTrivia] of forms) {
      expect(references(withTrivia)).toEqual(references(plain));
    }
  });

  test("platform utilities retain their local-only classification", () => {
    for (const source of [
      'import { isIP, BlockList } from "node:net";',
      'import { file, Glob } from "bun";',
      'import { DelayedError } from "bullmq";',
      'import { jwtVerify, SignJWT } from "jose";',
    ]) {
      expect(references(source)).toEqual([]);
    }
  });

  test("default client imports retain authority beside named utilities", () => {
    expect(references('import runtime, { file } from "bun";')).toEqual([
      "module:bun",
    ]);
    expect(references('import queue, { DelayedError } from "bullmq";')).toEqual(
      ["module:bullmq"],
    );
  });

  test("reports module capabilities in sorted unique order", () => {
    expect(
      references(
        [
          'import { request } from "node:https";',
          'import { fetch } from "undici";',
          'export { get } from "node:https";',
          "void fetch(url);",
        ].join("\n"),
      ),
    ).toEqual(["module:node:https", "module:undici"]);
  });

  test("runtime imports retain their module capability", () => {
    const specifiers = [
      "undici",
      "node:http",
      "node:https",
      "node:net",
      "node:tls",
      "node:dgram",
      "dns",
      "node:dns",
      "dns/promises",
      "node:dns/promises",
      "@mistralai/mistralai",
      "bullmq",
      "mailauth",
      "jose",
    ] as const;
    assertProperty(
      "runtime imports retain their module capability",
      fc.property(fc.constantFrom(...specifiers), (specifier) => {
        expect(
          references(`import * as client from ${JSON.stringify(specifier)};`),
        ).toEqual([`module:${specifier}`]);
      }),
    );
  });

  test("finds runtime imports of the permit grant outside a listed owner", () => {
    expect(
      references(
        'import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";',
      ),
    ).toEqual(["permit:grant"]);
    expect(
      references(
        'import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";',
      ),
    ).toEqual([]);
  });

  test("reports API sources outside the census", () => {
    const sources = new Map([[API_SOURCE, "void fetch(url);"]]);
    const errors = validateOutboundTransportCensus({
      sources,
      census: [],
      grantOwners: [],
    });

    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toContain(API_SOURCE);
    expect(errors.join("\n")).toContain("transport census differs");
  });

  test("enumerates API source dialects and reports a planted transport", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stella-outbound-owner-"));
    const files = ["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"].map(
      (extension) => `apps/api/src/handlers/census-fixture.${extension}`,
    );
    try {
      for (const file of files) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await Bun.write(path.join(root, file), "void fetch(url);");
      }
      const sources = readOutboundProductionSources(root);
      expect([...sources.keys()].toSorted()).toEqual(files.toSorted());
      const problems = validateOutboundTransportCensus({
        sources,
        census: [],
        grantOwners: [],
      });
      expect(problems).toHaveLength(files.length);
      for (const file of files) {
        expect(problems).toContain(
          `${file}: transport census differs (observed global:fetch; declared )`,
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("enumerates a DNS source and requires its transport owner", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stella-dns-owner-"));
    const file = "apps/api/src/handlers/dns-fixture.ts";
    try {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await Bun.write(
        path.join(root, file),
        'import { Resolver } from "node:dns/promises"; new Resolver();',
      );
      const sources = readOutboundProductionSources(root);
      expect([...sources.keys()]).toEqual([file]);
      expect(
        validateOutboundTransportCensus({
          sources,
          census: [],
          grantOwners: [],
        }),
      ).toEqual([
        `${file}: transport census differs (observed module:node:dns/promises; declared )`,
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("enumerates XMLHttpRequest sources and requires their transport owners", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stella-xml-http-owner-"));
    const fixtures = [
      "new XMLHttpRequest();",
      "new globalThis.XMLHttpRequest();",
      "new window.XMLHttpRequest();",
      "new self.XMLHttpRequest();",
    ].map((source, index) => ({
      file: `apps/api/src/handlers/xml-http-fixture-${index}.ts`,
      source,
    }));
    try {
      for (const { file, source } of fixtures) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await Bun.write(path.join(root, file), source);
      }
      const sources = readOutboundProductionSources(root);
      expect([...sources.keys()].toSorted()).toEqual(
        fixtures.map(({ file }) => file).toSorted(),
      );
      expect(
        validateOutboundTransportCensus({
          sources,
          census: [],
          grantOwners: [],
        }).toSorted(),
      ).toEqual(
        fixtures
          .map(
            ({ file }) =>
              `${file}: transport census differs (observed global:XMLHttpRequest; declared )`,
          )
          .toSorted(),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("accepts a census entry that accounts for every observed capability", () => {
    const sources = new Map([
      [API_SOURCE, 'import { request } from "undici"; void request(url);'],
    ]);
    const census = [
      censusEntry({ path: API_SOURCE, transports: ["module:undici"] }),
    ];

    expect(
      validateOutboundTransportCensus({ sources, census, grantOwners: [] }),
    ).toEqual([]);
  });

  test("production roots require classification and exclude nonproduction sources", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stella-transport-scope-"));
    const roots = [
      "apps/collab/src",
      "apps/web/src",
      "packages/standalone-client/src",
      "packages/scripts/src",
    ];
    const included = roots.flatMap((sourceRoot) =>
      ["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"].map(
        (extension) => `${sourceRoot}/transport.${extension}`,
      ),
    );
    const excluded = roots.flatMap((sourceRoot) => [
      `${sourceRoot}/transport.test.ts`,
      `${sourceRoot}/transport.spec.tsx`,
      `${sourceRoot}/transport.type-test.ts`,
      `${sourceRoot}/transport.d.ts`,
      ...[
        "test",
        "tests",
        "__tests__",
        "e2e",
        "fixtures",
        "__fixtures__",
        "scripts",
        "dist",
        ".cache",
      ].map((directory) => `${sourceRoot}/${directory}/transport.ts`),
    ]);
    excluded.push(
      "apps/web/e2e/transport.ts",
      "apps/collab/scripts/transport.ts",
      "packages/standalone-client/scripts/transport.ts",
      "apps/landing/src/transport.ts",
      "scripts/transport.ts",
    );
    try {
      for (const file of [...included, ...excluded]) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await Bun.write(path.join(root, file), "void fetch(url);");
      }
      const sources = readOutboundProductionSources(root);
      expect([...sources.keys()].toSorted()).toEqual(included.toSorted());
      const problems = validateOutboundTransportCensus({
        sources,
        census: [],
        grantOwners: [],
      });
      expect(problems.toSorted()).toEqual(
        included
          .map(
            (file) =>
              `${file}: transport census differs (observed global:fetch; declared )`,
          )
          .toSorted(),
      );
      expect(
        validateOutboundTransportCensus({
          sources,
          census: included.map((file) => {
            if (!isOutboundProductionModule(file)) {
              panic(`Unexpected fixture path: ${file}`);
            }
            return {
              path: file,
              class: "package-owned-client",
              reason: "Fixture transport owns its request.",
              transports: ["global:fetch"],
            } as const satisfies OutboundTransportCensusEntry;
          }),
          grantOwners: [],
        }),
      ).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("local transport owner paths must resolve to an inventoried source", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stella-transport-path-"));
    const file = "apps/web/src/transport-owner.ts";
    const missing = "apps/web/src/missing-transport-owner";
    try {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await Bun.write(path.join(root, file), "void fetch(url);");
      const sources = readOutboundProductionSources(root);
      expect(
        validateOutboundTransportModulePaths(sources, [
          "apps/web/src/transport-owner",
          file,
          "@stll/fetch",
          "node:http",
        ]),
      ).toEqual([]);
      expect(validateOutboundTransportModulePaths(sources, [missing])).toEqual([
        `${missing}: transport owner path does not exist in scope`,
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports stale census rows whose source has no matching capability", () => {
    const sources = new Map([[API_SOURCE, "export const ready = true;"]]);
    const census = [
      censusEntry({ path: API_SOURCE, transports: ["global:fetch"] }),
    ];

    const errors = validateOutboundTransportCensus({
      sources,
      census,
      grantOwners: [],
    });

    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toContain(API_SOURCE);
    expect(errors.join("\n")).toContain("stale transport entry");
  });

  test("MCP outbound owners require existing transport sources and total census coverage", () => {
    const sources = new Map(
      [
        ...readOutboundProductionSources(
          path.resolve(import.meta.dirname, ".."),
        ),
      ].filter(([file]) => file.startsWith("packages/mcp-apps/src/")),
    );
    const census = OUTBOUND_TRANSPORT_CENSUS.filter(({ path: file }) =>
      file.startsWith("packages/mcp-apps/src/"),
    );
    const owners = [...sources].filter(
      ([file, text]) => outboundTransportReferences({ file, text }).length > 0,
    );
    expect(owners.length).toBeGreaterThan(0);
    expect(owners.map(([file]) => file).toSorted()).toEqual(
      census.map(({ path: file }) => file).toSorted(),
    );
    expect(
      validateOutboundTransportCensus({ sources, census, grantOwners: [] }),
    ).toEqual([]);

    for (const [file, text] of owners) {
      const observed = outboundTransportReferences({ file, text }).join(", ");
      const missingSource = new Map(sources);
      missingSource.delete(file);
      expect(
        validateOutboundTransportCensus({
          sources: missingSource,
          census,
          grantOwners: [],
        }),
      ).toContain(`${file}: stale transport entry or empty reason`);

      const inactiveSource = new Map(sources);
      inactiveSource.set(file, "export const ready = true;");
      expect(
        validateOutboundTransportCensus({
          sources: inactiveSource,
          census,
          grantOwners: [],
        }).join("\n"),
      ).toContain(
        `${file}: stale transport entry (observed ; declared ${observed})`,
      );

      expect(
        validateOutboundTransportCensus({
          sources,
          census: census.filter(({ path: owner }) => owner !== file),
          grantOwners: [],
        }),
      ).toContain(
        `${file}: transport census differs (observed ${observed}; declared )`,
      );
    }
  });

  test("rejects unknown transport names and census classes", () => {
    const otherSource = "apps/api/src/handlers/other-fixture.ts";
    const sources = new Map([
      [API_SOURCE, "export const ready = true;"],
      [otherSource, "export const ready = true;"],
    ]);
    const errors = validateAtJsonBoundary({
      sources,
      census: [
        {
          path: API_SOURCE,
          class: "third-party",
          reason: "Keeps the request path in its owning boundary.",
          transports: ["module:unknown-client"],
        },
        {
          path: otherSource,
          class: "unlisted-class",
          reason: "Keeps the request path in its owning boundary.",
          transports: ["global:fetch"],
        },
      ],
      grantOwners: [],
    });

    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("unknown transport class unlisted-class"),
        expect.stringContaining("module:unknown-client"),
      ]),
    );
  });

  test("accepts a grant import in a declared owner", () => {
    const owner = "apps/api/src/mcp/permit-owner.ts";
    const source =
      'import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";';
    const sources = new Map([[owner, source]]);
    expect(
      validateOutboundTransportCensus({
        sources,
        census: [],
        grantOwners: [
          {
            path: owner,
            reason: "Creates a permit at the direct request boundary.",
          },
        ],
      }),
    ).toEqual([]);
  });

  test("reports a grant owner with no matching grant import", () => {
    const sources = new Map([[API_SOURCE, "export const ready = true;"]]);

    const errors = validateOutboundTransportCensus({
      sources,
      census: [],
      grantOwners: [
        {
          path: API_SOURCE,
          reason: "Creates a permit at the direct request boundary.",
        },
      ],
    });

    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toContain(API_SOURCE);
  });
});

describe("registry package subpaths", () => {
  const PACKAGE = "packages/business-registries";
  const HTTP = `${PACKAGE}/src/shared/http.ts`;
  const exportsOf = (subpaths: Record<string, unknown>) =>
    JSON.stringify({ name: "@stll/business-registries", exports: subpaths });
  const packageFiles = (files: Record<string, string>) => {
    const tree = new Map(
      Object.entries(files).map(([file, text]) => [`${PACKAGE}/${file}`, text]),
    );
    return (file: string) => tree.get(file);
  };
  const FILES = {
    "package.json": exportsOf({
      ".": "./src/index.ts",
      "./legal-forms": "./src/legal-forms.ts",
      "./client": "./src/client.ts",
      "./wrapped": "./src/wrapped.ts",
      "./typed": "./src/typed.ts",
      "./computed": "./src/computed.ts",
      "./dangling": "./src/dangling.ts",
      "./gone": "./src/gone.ts",
      "./own-fetch": "./src/own-fetch.ts",
      "./escaping": "./src/escaping.ts",
      "./self-pure": "./src/self-pure.ts",
      "./self-client": "./src/self-client.ts",
      // Conditions name no single file to follow.
      "./conditional": { import: "./src/legal-forms.ts" },
    }),
    "src/index.ts": 'export * from "./client.js";',
    "src/legal-forms.ts":
      'import { trim } from "./strings.js";\nexport const form = trim("s.r.o.");',
    "src/strings.ts": "export const trim = (text: string) => text.trim();",
    "src/shared/http.ts": "export const request = (url: string) => fetch(url);",
    "src/client.ts":
      'import { request } from "./shared/http.js";\nexport const lookup = request;',
    "src/wrapped.ts":
      'import { lookup } from "./client.js";\nexport const wrapped = lookup;',
    "src/typed.ts":
      'import type { request } from "./shared/http.js";\nexport type Request = typeof request;',
    "src/computed.ts": "export const load = (name: string) => import(name);",
    "src/dangling.ts": 'export { form } from "./missing.js";',
    "src/own-fetch.ts": "export const ping = () => fetch('/health');",
    "src/escaping.ts": 'export { trim } from "../../strings/src/index.js";',
    "src/self-pure.ts":
      'export { form } from "@stll/business-registries/legal-forms";',
    "src/self-client.ts":
      'export { lookup } from "@stll/business-registries/client";',
  };
  const free = readTransportFreeSubpaths({
    readFile: packageFiles(FILES),
    census: [{ path: HTTP }],
  });

  test("a subpath whose graph reaches no transport is free", () => {
    expect(free).toContain("@stll/business-registries/legal-forms");
    expect(free).toContain("@stll/business-registries/typed");
    expect(free).toContain("@stll/business-registries/self-pure");
  });

  test("a subpath reaching the listed transport file, directly or not, is a transport", () => {
    for (const subpath of ["client", "wrapped", "self-client"]) {
      expect(free).not.toContain(`@stll/business-registries/${subpath}`);
    }
    expect(free).not.toContain("@stll/business-registries");
  });

  test("a subpath that cannot be followed is a transport", () => {
    for (const subpath of [
      "computed",
      "dangling",
      "gone",
      "own-fetch",
      "escaping",
      "conditional",
    ]) {
      expect(free).not.toContain(`@stll/business-registries/${subpath}`);
    }
    expect(
      readTransportFreeSubpaths({
        readFile: packageFiles({ "src/legal-forms.ts": "export {};" }),
        census: [{ path: HTTP }],
      }),
    ).toEqual(new Set());
  });

  test("an import counts by the subpath it names", () => {
    const text = [
      'import { form } from "@stll/business-registries/legal-forms";',
      'import { lookup } from "@stll/business-registries/client";',
      'import { other } from "@stll/business-registries/not-exported";',
      "export const all = [form, lookup, other];",
    ].join("\n");
    expect(
      outboundTransportReferences({
        file: API_SOURCE,
        text,
        transportFreeSubpaths: free,
      }),
    ).toEqual([
      "module:@stll/business-registries/client",
      "module:@stll/business-registries/not-exported",
    ]);
  });

  test("this tree's pure registry helpers are free and its clients are transports", () => {
    const tree = repositoryTransportFreeSubpaths();
    for (const subpath of [
      "ares/legal-forms",
      "ares/court-names",
      "default-formats",
      "format-clauses",
      "krs/number",
      "vies/validation",
    ]) {
      expect(tree).toContain(`@stll/business-registries/${subpath}`);
    }
    for (const subpath of ["", "/ares", "/krs", "/vies", "/entity-checks"]) {
      expect(tree).not.toContain(`@stll/business-registries${subpath}`);
    }
    const sources = readOutboundProductionSources(
      path.resolve(import.meta.dir, ".."),
    );
    const read = (file: string) =>
      outboundTransportReferences({
        file,
        text: sources.get(file) ?? panic(`${file} is not in the census scope`),
      });
    expect(
      read("apps/web/src/components/templates/registry-format-config.ts"),
    ).toEqual([]);
    expect(read("apps/api/src/lib/docx/lookup-fields.ts")).toContain(
      "module:@stll/business-registries/ares",
    );
  });
});
