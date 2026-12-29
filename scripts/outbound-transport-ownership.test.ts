import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";

import {
  OUTBOUND_TRANSPORT_CENSUS,
  type OutboundTransportCensusEntry,
  WEB_SESSION_SENDER,
} from "./outbound-transport-census";
import {
  isOutboundProductionModule,
  outboundTransportReferences,
  readOutboundProductionSources,
  readTransportFreeSubpaths,
  type RepositoryReader,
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

  test("global request forms have one outbound capability", async () => {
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

    await assertProperty(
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

  test("a require made by createRequire is a module load", () => {
    for (const text of [
      'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nload("node:http");',
      'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("node:http");',
      'import module from "node:module";\nmodule.createRequire(import.meta.url)("node:http");',
    ]) {
      expect(references(text), text).toEqual(["module:node:http"]);
    }
    expectIndirectEnumeration(
      'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nload(declaredPath);',
    );
  });

  test("a worker entry that names no module in the tree is enumerated", () => {
    for (const text of [
      'new Worker(new URL(declaredPath, import.meta.url), { type: "module" });',
      'new Worker(new URL("https://example.test/w.js", import.meta.url));',
      'new Worker(new URL("https://example.test/w.js"));',
      "new Worker(new URL(declaredPath, import.meta.url).href);",
      "const url = new URL(declaredPath, import.meta.url);\nnew Worker(url);",
      'import * as threads from "node:worker_threads";\nnew threads.Worker(new URL(declaredPath, import.meta.url));',
    ]) {
      expectIndirectEnumeration(text);
    }
    expect(
      references(
        'new Worker(new URL("census-worker.ts", import.meta.url), { type: "module" });',
      ),
    ).toEqual([]);
  });

  test("a relative path into a package's source counts by its package specifier", () => {
    const relative = (text: string, file = API_SOURCE) =>
      outboundTransportReferences({
        file,
        text,
        workspaceDirectories: new Map([["packages/boe", "@stll/boe"]]),
      });
    expect(
      relative(
        'import { lookup } from "../../../../packages/boe/src/client";\nvoid lookup;',
      ),
    ).toEqual(["module:@stll/boe/src/client"]);
    expect(
      relative(
        'import { lookup } from "../../../../packages/boe";\nvoid lookup;',
      ),
    ).toEqual(["module:@stll/boe"]);
    // Inside its own package the path is the package's own business.
    expect(
      relative(
        'import { lookup } from "./client";\nvoid lookup;',
        "packages/boe/src/index.ts",
      ),
    ).toEqual([]);
    // A package whose name cannot be read cannot be classified.
    expect(
      relative(
        'import { lookup } from "../../../../packages/unnamed/src/client";\nvoid lookup;',
      ),
    ).toEqual(["indirect:transport"]);
    expect(
      relative('import { trim } from "../lib/strings";\nvoid trim;'),
    ).toEqual([]);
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

  test("local request bindings have no outbound capability", async () => {
    const shadowedForms = [
      "const fetch = (url: string) => url; void fetch(input);",
      "function read(fetch: (url: string) => unknown) { return fetch(input); }",
      "const globalThis = { fetch: (url: string) => url }; void globalThis.fetch(input);",
      "const self = { fetch: (url: string) => url }; void self.fetch(input);",
      "const window = { fetch: (url: string) => url }; void window.fetch(input);",
      "class XMLHttpRequest {} new XMLHttpRequest();",
      "const window = { XMLHttpRequest: class {} }; new window.XMLHttpRequest();",
    ] as const;

    await assertProperty(
      "local request bindings have no outbound capability",
      fc.property(fc.constantFrom(...shadowedForms), (text) => {
        expect(references(text)).toEqual([]);
      }),
    );
  });

  test("JSX attribute names do not acquire transport capabilities", async () => {
    await assertProperty(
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

  test("runtime imports retain their module capability", async () => {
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
    await assertProperty(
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

  test("requires an owner for a request through the web app's session sender", () => {
    const file = "apps/web/src/lib/planted.ts";
    for (const text of [
      'import { sessionFetch } from "@/lib/account/session-fetch";\nvoid sessionFetch(url);',
      'import { sessionChangeFetch as send } from "./account/session-fetch.ts";\nvoid send(url);',
      'const { sessionFetch } = await import("@/lib/account/session-fetch");\nvoid sessionFetch(url);',
    ]) {
      expect(
        validateOutboundTransportCensus({
          sources: new Map([[file, text]]),
          census: [],
          grantOwners: [],
        }),
      ).toEqual([
        `${file}: transport census differs (observed module:${WEB_SESSION_SENDER}; declared )`,
      ]);
    }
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
    const sources = readOutboundProductionSources(
      path.resolve(import.meta.dirname, ".."),
      ["packages/mcp-apps/src"],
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
  const NAME = "@stll/business-registries";
  // A tree held in memory: files by path, directories derived from them.
  const treeReader = (files: Record<string, string>): RepositoryReader => ({
    read: (file) => files[file],
    list: (directory) => [
      ...new Set(
        Object.keys(files).flatMap((file) => {
          const prefix = directory === "" ? "" : `${directory}/`;
          return file.startsWith(prefix)
            ? [file.slice(prefix.length).split("/").at(0) ?? ""]
            : [];
        }),
      ),
    ],
  });
  const manifest = (exports: unknown, dependencies = {}) =>
    JSON.stringify({ name: NAME, exports, dependencies });
  const subpaths = (names: readonly string[]) =>
    Object.fromEntries(
      names.map((name) => [`./${name}`, `./src/${name}.ts`] as const),
    );
  const inPackage = (files: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(files).map(([file, text]) => [`${PACKAGE}/${file}`, text]),
    );
  const CLIENT = {
    "src/shared/http.ts": "export const request = (url: string) => fetch(url);",
    "src/client.ts":
      'import { request } from "./shared/http.js";\nexport const lookup = request;',
    "src/strings.ts": "export const trim = (text: string) => text.trim();",
  };
  const free = (
    files: Record<string, string>,
    exports: unknown,
    dependencies = {},
    rest: Record<string, string> = {},
  ) =>
    readTransportFreeSubpaths(
      treeReader({
        ...inPackage({
          ...CLIENT,
          ...files,
          "package.json": manifest(exports, dependencies),
        }),
        ...rest,
      }),
    );
  const isFree = (
    file: string,
    dependencies = {},
    rest: Record<string, string> = {},
  ) =>
    free({ "src/entry.ts": file }, subpaths(["entry"]), dependencies, rest).has(
      `${NAME}/entry`,
    );

  test("a subpath whose graph reaches no transport is free", () => {
    expect(
      isFree('import { trim } from "./strings.js";\nexport const x = trim;'),
    ).toBe(true);
    expect(
      isFree(
        'import type { request } from "./shared/http.js";\nexport type R = typeof request;',
      ),
    ).toBe(true);
    expect(
      isFree(
        'import { type lookup } from "./client.js";\nexport type L = lookup;',
      ),
    ).toBe(true);
  });

  test("a subpath reaching the transport file, directly or not, is a transport", () => {
    for (const entry of [
      'export { request } from "./shared/http.js";',
      'export { lookup } from "./client.js";',
      'import { type request, lookup } from "./client.js";\nexport const x = lookup;',
      'import "./client.js";',
      'export const load = () => import("./client.js");',
      'const { lookup } = require("./client.js");\nexport const x = lookup;',
    ]) {
      expect(isFree(entry), entry).toBe(false);
    }
  });

  test("a cycle is read to its end whichever way the barrel lists it", () => {
    for (const barrel of [
      'export * from "./helper.js";\nexport * from "./client.js";',
      'export * from "./client.js";\nexport * from "./helper.js";',
    ]) {
      const read = free(
        {
          "src/index.ts": barrel,
          "src/helper.ts":
            'import { lookup } from "./index.js";\nexport const helper = lookup;',
        },
        { ".": "./src/index.ts", "./helper": "./src/helper.ts" },
      );
      expect(read.has(`${NAME}/helper`), barrel).toBe(false);
      expect(read.has(NAME), barrel).toBe(false);
    }
  });

  test("a self-reference is followed through the exports it names", () => {
    const read = free(
      {
        "src/pure.ts": 'export { trim } from "./strings.js";',
        "src/self-pure.ts": `export { trim } from "${NAME}/pure";`,
        "src/self-client.ts": `export { lookup } from "${NAME}/client";`,
        "src/self-unexported.ts": `export { trim } from "${NAME}/strings";`,
      },
      subpaths([
        "pure",
        "self-pure",
        "client",
        "self-client",
        "self-unexported",
      ]),
    );
    expect(read.has(`${NAME}/self-pure`)).toBe(true);
    expect(read.has(`${NAME}/self-client`)).toBe(false);
    expect(read.has(`${NAME}/self-unexported`)).toBe(false);
  });

  test("a subpath that cannot be followed is a transport", () => {
    for (const entry of [
      "export const load = (name: string) => import(name);",
      'export { trim } from "./missing.js";',
      'export { value } from "#internal";',
      'export { value } from "@/lib/value";',
      'export { value } from "~/value";',
      'export { value } from "/abs/value.js";',
      'export { value } from "undeclared-lib";',
      'export { value } from "@stll/fetch";',
      'export { value } from "node:crypto";',
    ]) {
      expect(isFree(entry), entry).toBe(false);
    }
    // A relative path that leaves the package, to a file that is there.
    expect(
      isFree(
        'export { trim } from "../../strings/src/index.js";',
        {},
        {
          "packages/strings/src/index.ts": "export const trim = String;",
        },
      ),
    ).toBe(false);
  });

  test("a worker entry is followed like an import", () => {
    expect(
      isFree(
        'export const start = () => new Worker(new URL("./client.ts", import.meta.url));',
      ),
    ).toBe(false);
    expect(
      isFree(
        'export const start = () => new Worker(new URL("strings.ts", import.meta.url));',
      ),
    ).toBe(true);
  });

  // A workspace package in the tree, with the files its exports name.
  const workspacePackage = (
    directory: string,
    name: string,
    files: Record<string, string>,
  ) => ({
    [`packages/${directory}/package.json`]: JSON.stringify({
      name,
      exports: Object.fromEntries(
        Object.keys(files).map((file) => [
          `./${file.replace(/\.ts$/u, "")}`,
          `./src/${file}`,
        ]),
      ),
    }),
    ...Object.fromEntries(
      Object.entries(files).map(([file, text]) => [
        `packages/${directory}/src/${file}`,
        text,
      ]),
    ),
  });
  const entry = (module: string) =>
    `import { value } from "${module}";\nexport const x = value;`;

  test("a workspace subpath is free only when its own graph is", () => {
    const tree = {
      ...workspacePackage("codes", "@stll/codes", {
        "pure.ts":
          'import { ok } from "better-result";\nexport const value = ok;',
        "remote.ts": 'export { value } from "@stll/relay/remote";',
        "missing.ts": 'export { value } from "@stll/relay/absent";',
      }),
      ...workspacePackage("relay", "@stll/relay", {
        "remote.ts":
          'import { client } from "@stll/fetch";\nexport const value = client;',
      }),
    };
    expect(isFree(entry("@stll/codes/pure"), {}, tree)).toBe(true);
    // @stll/fetch two packages down.
    expect(isFree(entry("@stll/codes/remote"), {}, tree)).toBe(false);
    expect(isFree(entry("@stll/codes/missing"), {}, tree)).toBe(false);
    // A workspace package that exports no such subpath cannot be followed.
    expect(isFree(entry("@stll/codes/unexported"), {}, tree)).toBe(false);
  });

  test("a cycle across packages is read to its end", () => {
    const read = free(
      {
        "src/pure.ts": 'export { value } from "@stll/codes/loop";',
        "src/leaky.ts": 'export { value } from "@stll/codes/leak";',
        "src/client-entry.ts": 'export { lookup as value } from "./client.js";',
      },
      subpaths(["pure", "leaky", "client-entry"]),
      {},
      workspacePackage("codes", "@stll/codes", {
        "loop.ts": `export { value } from "${NAME}/pure";\nexport const own = 1;`,
        "leak.ts": `export { value } from "${NAME}/client-entry";\nexport { value as again } from "${NAME}/leaky";`,
      }),
    );
    expect(read.has(`${NAME}/pure`)).toBe(true);
    expect(read.has(`${NAME}/leaky`)).toBe(false);
  });

  test("a module from outside the workspace is free only by its exact specifier", () => {
    expect(isFree(entry("better-result"))).toBe(true);
    expect(isFree(entry("@stll/stdnum/cz/ico"))).toBe(true);
    // The package root fetches; its slim entry only parses.
    expect(isFree(entry("cheerio/slim"))).toBe(true);
    expect(isFree(entry("cheerio"))).toBe(false);
    expect(isFree(entry("temporal-polyfill/full"))).toBe(true);
    expect(isFree(entry("temporal-polyfill"))).toBe(false);
    expect(isFree(entry("@stll/stdnum"))).toBe(false);
  });

  test("an export that names no single file is a transport", () => {
    const pure = { "src/pure.ts": 'export { trim } from "./strings.js";' };
    expect(free(pure, { "./*": "./src/*.ts" }).has(`${NAME}/pure`)).toBe(false);
    expect(
      free(pure, { "./pure": { import: "./src/pure.ts" } }).has(`${NAME}/pure`),
    ).toBe(false);
    // Two keys that an importer's specifier cannot tell apart.
    const colliding = free(pure, {
      "./pure": "./src/pure.ts",
      "./pure.js": "./src/client.ts",
    });
    expect(colliding.has(`${NAME}/pure`)).toBe(false);
    // A string `exports` is the package root.
    expect(free(pure, "./src/pure.ts").has(NAME)).toBe(true);
  });

  test("a subpath a tsconfig maps to another file is a transport", () => {
    const pure = {
      "src/pure.ts": 'export { trim } from "./strings.js";',
      "src/pure/index.ts": 'export { lookup } from "../client.js";',
    };
    const tsconfig = (target: string) => ({
      "apps/api/tsconfig.json": `{
        // comments are allowed in a tsconfig
        "compilerOptions": { "paths": { "${NAME}/*": ["${target}"] } },
      }`,
    });
    expect(
      free(
        pure,
        subpaths(["pure"]),
        {},
        tsconfig(`../../${PACKAGE}/src/*/index.ts`),
      ).has(`${NAME}/pure`),
    ).toBe(false);
    expect(
      free(
        pure,
        subpaths(["pure"]),
        {},
        tsconfig(`../../${PACKAGE}/src/*.ts`),
      ).has(`${NAME}/pure`),
    ).toBe(true);
  });

  test("a self-import of a subpath a tsconfig maps elsewhere is a transport", () => {
    const files = {
      "src/pure.ts": 'export { trim } from "./strings.js";',
      "src/other.ts": 'export { lookup } from "./client.js";',
      "src/self-pure.ts": `export { trim } from "${NAME}/pure";`,
    };
    const exports = subpaths(["pure", "self-pure"]);
    expect(free(files, exports).has(`${NAME}/self-pure`)).toBe(true);
    const read = free(
      files,
      exports,
      {},
      {
        "apps/api/tsconfig.json": JSON.stringify({
          compilerOptions: {
            paths: { [`${NAME}/pure`]: [`../../${PACKAGE}/src/other.ts`] },
          },
        }),
      },
    );
    expect(read.has(`${NAME}/self-pure`)).toBe(false);
    expect(read.has(`${NAME}/pure`)).toBe(false);
  });

  test("a tsconfig maps through what it extends", () => {
    const pure = {
      "src/pure.ts": 'export { trim } from "./strings.js";',
      "src/pure/index.ts": 'export { lookup } from "../client.js";',
    };
    const isPure = (rest: Record<string, string>) =>
      free(pure, subpaths(["pure"]), {}, rest).has(`${NAME}/pure`);
    const elsewhere = JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { [`${NAME}/*`]: [`${PACKAGE}/src/*/index.ts`] },
      },
    });
    const extending = (target: string) =>
      JSON.stringify({ extends: target, compilerOptions: { strict: true } });
    // Paths a parent states, relative to its baseUrl.
    expect(
      isPure({
        "tsconfig.base.json": elsewhere,
        "apps/api/tsconfig.json": extending("../../tsconfig.base.json"),
      }),
    ).toBe(false);
    // A workspace config package, named the way a manifest names it.
    expect(
      isPure({
        "packages/typescript-config/package.json": JSON.stringify({
          name: "@stll/typescript-config",
        }),
        "packages/typescript-config/base.json": elsewhere.replace(
          '"."',
          '"../.."',
        ),
        "apps/api/tsconfig.json": extending(
          "@stll/typescript-config/base.json",
        ),
      }),
    ).toBe(false);
    // A chain that maps nothing, or ends in a preset known to map nothing.
    expect(
      isPure({
        "tsconfig.base.json": JSON.stringify({ compilerOptions: {} }),
        "apps/api/tsconfig.json": extending("../../tsconfig.base.json"),
        "apps/mobile/tsconfig.json": extending("expo/tsconfig.base"),
      }),
    ).toBe(true);
    // The API typecheck generator's file lists are not in the tree.
    expect(
      isPure({
        "apps/api/tsconfig.src.json": JSON.stringify({
          extends: [
            "./tsconfig.json",
            "./.cache/typecheck-declarations/src.json",
          ],
        }),
        "apps/api/tsconfig.json": JSON.stringify({ compilerOptions: {} }),
      }),
    ).toBe(true);
    // A config whose chain cannot be read may map the subpath anywhere.
    for (const target of [
      "../../missing.json",
      "unknown-preset/tsconfig.json",
      "@stll/unknown-config/base.json",
    ]) {
      expect(
        isPure({ "apps/api/tsconfig.json": extending(target) }),
        target,
      ).toBe(false);
    }
    // A cycle in `extends` cannot be settled either.
    expect(
      isPure({
        "apps/api/tsconfig.json": extending("./tsconfig.other.json"),
        "apps/api/tsconfig.other.json": extending("./tsconfig.json"),
      }),
    ).toBe(false);
  });

  test("a manifest or tsconfig that does not parse is a transport, not a throw", () => {
    const tree = workspacePackage("codes", "@stll/codes", {
      "pure.ts": "export const value = 1;",
    });
    expect(isFree(entry("@stll/codes/pure"), {}, tree)).toBe(true);
    expect(
      isFree(
        entry("@stll/codes/pure"),
        {},
        {
          ...tree,
          "packages/codes/package.json": "invalid JSON",
        },
      ),
    ).toBe(false);
    expect(
      isFree(
        entry("@stll/codes/pure"),
        {},
        {
          ...tree,
          "apps/api/tsconfig.json": "{ invalid",
        },
      ),
    ).toBe(false);
    expect(
      free(
        { "src/entry.ts": "export const x = 1;" },
        subpaths(["entry"]),
        {},
        {},
      ).size,
    ).toBe(1);
    expect(
      readTransportFreeSubpaths(
        treeReader({ [`${PACKAGE}/package.json`]: "invalid JSON" }),
      ).size,
    ).toBe(0);
  });

  test("an import counts by the subpath it names", () => {
    const text = [
      `import { form } from "${NAME}/legal-forms";`,
      `import { lookup } from "${NAME}/client";`,
      `import { other } from "${NAME}/not-exported";`,
      "export const all = [form, lookup, other];",
    ].join("\n");
    expect(
      outboundTransportReferences({
        file: API_SOURCE,
        text,
        transportFreeSubpaths: new Set([`${NAME}/legal-forms`]),
      }),
    ).toEqual([`module:${NAME}/client`, `module:${NAME}/not-exported`]);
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
      expect(tree).toContain(`${NAME}/${subpath}`);
    }
    for (const subpath of ["", "/ares", "/krs", "/vies", "/entity-checks"]) {
      expect(tree).not.toContain(`${NAME}${subpath}`);
    }
    const sources = readOutboundProductionSources(
      path.resolve(import.meta.dir, ".."),
      ["apps/web/src/components/templates", "apps/api/src/lib/docx"],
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
      `module:${NAME}/ares`,
    );
  });
});
