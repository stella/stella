import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  gateApis,
  readFloorProbes,
  readGateMessages,
  readNewerBuiltins,
  renderBrowserGate,
  UNSUPPORTED_BROWSER_FLAG,
} from "../apps/web/scripts/browser-gate";
import {
  compareVersions,
  compatData,
  currentRelease,
  firstRelease,
  newerBuiltins,
} from "../apps/web/scripts/compat-release";
import type { WebBrowserMinimum } from "../apps/web/src/lib/browser-support/browser-floor";
import {
  type AllowlistEntry,
  checkBuild,
  checkVerdict,
  newerThanEs5Syntax,
  readBuiltinCatalog,
  scanChunk,
  scanTargets,
  sourceOrigin,
  syntaxProbeCutoff,
  ungatedLoaders,
} from "./web-browser-api-check";

// A fixed range, so the calendar moving the real one cannot change these
// results. Every API asserted below is far enough from this range that a
// compat data correction cannot move it across.
const RANGE: readonly WebBrowserMinimum[] = [
  { browser: "chrome", version: "125" },
  { browser: "edge", version: "125" },
  { browser: "firefox", version: "126" },
  { browser: "safari", version: "17.5" },
  { browser: "safari_ios", version: "17.5" },
];

const CATALOG = readBuiltinCatalog(RANGE.map(({ browser }) => browser));
const targets = scanTargets(CATALOG, RANGE);
// The syntax probe's cutoff, fixed here for the same reason.
const CUTOFF: readonly WebBrowserMinimum[] = [
  { browser: "chrome", version: "112" },
  { browser: "edge", version: "112" },
  { browser: "firefox", version: "116" },
  { browser: "safari", version: "17" },
  { browser: "safari_ios", version: "17" },
];

const apisIn = (code: string) =>
  scanChunk({ code, file: "chunk.js", map: undefined, targets }).map(
    ({ api }) => api,
  );

describe("unsupported built-in uses", () => {
  test("reports a static member newer than the range", () => {
    const findings = scanChunk({
      code: "export const e = (s) => RegExp.escape(s);",
      file: "chunk.js",
      map: undefined,
      targets,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.api).toBe("RegExp.escape");
    expect(findings[0]?.line).toBe(1);
    expect(findings[0]?.column).toBe(25);
    expect(findings[0]?.gaps.map(({ browser }) => browser)).toEqual([
      "chrome",
      "edge",
      "firefox",
      "safari",
      "safari_ios",
    ]);
  });

  test("reports statics through globalThis and destructuring", () => {
    expect(
      apisIn(
        "export const a = globalThis.Promise.try(f); const { escape } = RegExp; export { escape };",
      ),
    ).toEqual(["Promise.try", "RegExp.escape"]);
  });

  test("reports a global newer than the range once per use", () => {
    expect(
      apisIn(
        "export const i = Iterator.from(x); export const d = new Temporal.PlainDate(2026, 1, 1); export const s = new DisposableStack();",
      ),
    ).toEqual(["Iterator.from", "Temporal.PlainDate", "DisposableStack"]);
  });

  test("reports an unambiguous prototype method call and Owner.prototype reads", () => {
    expect(
      apisIn(
        "export const u = a.union(b); export const m = Iterator.prototype.map;",
      ),
    ).toEqual(["Set.prototype.union", "Iterator.prototype.map"]);
  });
});

describe("methods several built-ins share", () => {
  test("a call by name reports every owner newer than the range", () => {
    expect(apisIn("export const v = cache.getOrInsertComputed(k, f);")).toEqual(
      [
        "Map.prototype.getOrInsertComputed",
        "WeakMap.prototype.getOrInsertComputed",
      ],
    );
  });
});

describe("uses that cannot throw", () => {
  test("feature-detected uses pass", () => {
    expect(
      apisIn(
        [
          "export function a(s) { if (RegExp.escape) { return RegExp.escape(s); } return s; }",
          'export const b = (s) => typeof RegExp.escape === "function" ? RegExp.escape(s) : s;',
          "export const c = (s) => RegExp.escape?.(s) ?? s;",
          'export const d = (s) => "escape" in RegExp && RegExp.escape(s);',
          "export function e(s) { if (!RegExp.escape) return s; return RegExp.escape(s); }",
          "export const f = Promise.try ?? ((fn) => new Promise((r) => r(fn())));",
          'export const g = typeof Iterator < "u" ? Iterator : undefined;',
          'export const h = (a, b) => typeof a.union == "function" ? a.union(b) : b;',
          "RegExp.escape = (s) => s;",
          "export const i = (`toBase64` in Uint8Array.prototype ? (e) => e.toBase64() : void 0) ?? String;",
          'export function j(k) { switch (k) { case 1: if (typeof Float16Array != "function") return 0; return new Float16Array(1); } }',
          "export const T = globalThis.Temporal;",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("a built `using` declaration counts, a class that may be disposed does not", () => {
    expect(
      apisIn(
        "export const disposerOf = (e) => e[Symbol.dispose || Symbol.for(`Symbol.dispose`)];",
      ),
    ).toEqual(["Symbol.dispose"]);
    expect(
      apisIn(
        [
          "Symbol.dispose && (Page.prototype[Symbol.dispose] = Page.prototype.free);",
          "export const key = Symbol.dispose && Symbol.for(`page`);",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("a detection guards only the API it detects", () => {
    expect(
      apisIn(
        [
          "export function a(s) { if (Promise.try) { return RegExp.escape(s); } return s; }",
          "export function b(s) { if (!RegExp.escape) { log(s); } return RegExp.escape(s); }",
          "export const c = (s) => s && RegExp.escape(s);",
        ].join("\n"),
      ),
    ).toEqual(["RegExp.escape", "RegExp.escape", "RegExp.escape"]);
  });

  test("a use reached when the test found the API missing still counts", () => {
    expect(
      apisIn(
        [
          "export const a = (s) => RegExp.escape || RegExp.escape(s);",
          "export function b(s) { if (RegExp.escape) return s; return RegExp.escape(s); }",
          "export const c = (s) => (RegExp.escape ? s : RegExp.escape(s));",
          'export function d(s) { if (typeof RegExp.escape === "undefined") { return RegExp.escape(s); } return s; }',
          "export const e = (s) => RegExp.escape == null && RegExp.escape(s);",
          "export const f = (s) => RegExp.escape ?? RegExp.escape(s);",
          'export const g = typeof Iterator > "u" ? Iterator : undefined;',
          // A missing global binding throws when read outside `typeof`.
          "export const h = Iterator ? 1 : 0;",
        ].join("\n"),
      ),
    ).toEqual([
      "RegExp.escape",
      "RegExp.escape",
      "RegExp.escape",
      "RegExp.escape",
      "RegExp.escape",
      "RegExp.escape",
      "Iterator",
      "Iterator",
    ]);
  });

  test("a use reached only when the test found the API passes", () => {
    expect(
      apisIn(
        [
          "export const a = (s) => !RegExp.escape || RegExp.escape(s);",
          "export function b(s) { if (!RegExp.escape) { return s; } else { return RegExp.escape(s); } }",
          'export function c(s) { if (typeof RegExp.escape === "undefined") return s; return RegExp.escape(s); }',
          "export const d = (s) => RegExp.escape != null && RegExp.escape(s);",
          "export const e = (s) => !(Promise.try && RegExp.escape) ? s : RegExp.escape(s);",
          "export function f(s) { if (!Promise.try || !RegExp.escape) throw s; return RegExp.escape(s); }",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("an API the chunk installs itself passes in that chunk only", () => {
    const install =
      'if (typeof Promise.try !== "function") { Promise.try = (f) => new Promise((r) => r(f())); }';
    expect(apisIn(`${install}\nexport const a = Promise.try(g);`)).toEqual([]);
    expect(apisIn("export const a = Promise.try(g);")).toEqual(["Promise.try"]);
  });

  test("in-range APIs pass", () => {
    expect(
      apisIn(
        "export const a = Array.from(x).at(-1); export const b = Object.groupBy(x, f); export const c = x.toSorted(); export const d = x.findLast(f);",
      ),
    ).toEqual([]);
  });

  test("reads Iterator helpers on receivers that are iterators", () => {
    expect(
      apisIn(
        "export const a = m.keys().toArray(); export const b = s.values().filter(f).map(g); export const c = Object.keys(o).map(f); export const d = list.toArray(); export const e = queue.take(1); export const f = Iterator.from(x).drop(1);",
      ),
    ).toEqual([
      "Iterator.prototype.toArray",
      // Outer call first: `.map` on the result of `.filter`.
      "Iterator.prototype.map",
      "Iterator.prototype.filter",
      "Iterator.prototype.drop",
      "Iterator.from",
    ]);
  });

  test("does not read methods whose global is itself out of range or a web API name", () => {
    // DisposableStack#use needs a DisposableStack; WebAssembly.Memory has grow.
    expect(
      apisIn("export const a = app.use(x); export const b = memory.grow(1);"),
    ).toEqual([]);
  });

  test("a method name an in-range builtin shares is not read", () => {
    // Iterator.prototype.map is newer than the range; Array.prototype.map is not.
    expect(apisIn("export const m = it.map(f).filter(g).take;")).toEqual([]);
  });

  test("a local binding that shadows a global is the bundle's own", () => {
    expect(
      apisIn(
        "const RegExp = { escape: (s) => s }; export const e = RegExp.escape(x); export function f(Iterator) { return Iterator.from(x); }",
      ),
    ).toEqual([]);
  });
});

describe("web platform APIs", () => {
  test("reads statics, singleton members and window functions newer than the range", () => {
    expect(
      apisIn(
        [
          "export const u = URL.parse(href);",
          "export const v = window.navigator.userAgentData.brands;",
          "export const s = globalThis.scheduler.yield();",
          "export const c = new CloseWatcher();",
        ].join("\n"),
      ),
    ).toEqual([
      "URL.parse",
      "navigator.userAgentData",
      "scheduler.yield",
      "CloseWatcher",
    ]);
  });

  test("in-range or feature-detected web APIs pass", () => {
    expect(
      apisIn(
        [
          "export const a = URL.canParse(href) && structuredClone(value);",
          "export const b = navigator.clipboard.writeText(text);",
          "export const c = URL.parse ? URL.parse(href) : null;",
          'export const d = "userAgentData" in navigator ? navigator.userAgentData : null;',
          "export const e = (URL) => URL.parse(href);",
          "export async function f() { if (!globalThis.navigator?.gpu) return null; return navigator.gpu.requestAdapter(); }",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("the cutoff is the probe syntax's latest first release per browser", () => {
    expect(syntaxProbeCutoff(RANGE.map(({ browser }) => browser))).toEqual([
      ...CUTOFF,
    ]);
  });
});

describe("origins", () => {
  test("names the package or the repository path", () => {
    expect(
      sourceOrigin(
        "../../../node_modules/.bun/zod@4.1.0/node_modules/zod/v4/core/api.js",
      ),
    ).toBe("zod");
    expect(
      sourceOrigin(
        "../../../node_modules/.bun/@scope+pkg@1.0.0/node_modules/@scope/pkg/dist/index.js",
      ),
    ).toBe("@scope/pkg");
    expect(sourceOrigin(undefined)).toBe("unknown (no sourcemap)");
  });
});

describe("ES5 syntax of the browser gate", () => {
  test("the gate template is ES5, as a page and as a banner", () => {
    const ar = readGateMessages()["ar"];
    if (ar === undefined) {
      throw new Error("no Arabic gate messages");
    }
    for (const mode of ["page", "banner"] as const) {
      const gate = renderBrowserGate({
        apis: [
          ...gateApis(readFloorProbes()),
          "navigator.userActivation",
          "structuredClone",
        ],
        knownApis: readNewerBuiltins(),
        locale: "ar",
        messages: {
          ...ar,
          browserUpdate: { ...ar.browserUpdate, title: "T\u2028</script>" },
        },
        mode,
      });
      expect(newerThanEs5Syntax(gate)).toEqual([]);
      expect(gate).not.toContain("</script");
      expect(gate).not.toContain("\u2028");
    }
  });

  test("names syntax newer than ES5 with its position", () => {
    expect(
      newerThanEs5Syntax(
        [
          "var a = function () {};",
          "let b = 1;",
          "var c = () => `x`;",
          "var d = { e, f() {} };",
          "try {} catch {}",
          "var g = h ?? i;",
        ].join("\n"),
      ),
    ).toEqual([
      "a let declaration at 2:1",
      "ArrowFunctionExpression at 3:9",
      "TemplateLiteral at 3:15",
      "TemplateElement at 3:16",
      "a shorthand, method or computed property at 4:11",
      "a shorthand, method or computed property at 4:14",
      "a catch without a binding at 5:8",
      "the ?? operator at 6:9",
    ]);
  });
});

describe("checkBuild", () => {
  const GATE = "/* the generated gate */";
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "web-browser-api-check-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  type FixtureChunk = {
    code: string;
    /** One source per line of `code`; no sourcemap when left out. */
    sources?: readonly string[] | undefined;
  };

  /** A client build: its chunks, with sourcemaps. */
  const writeBuild = ({
    name,
    code,
    sources,
    chunks = { "assets/chunk.js": { code: code ?? "", sources } },
  }: {
    name: string;
    /** The one chunk, `assets/chunk.js`, when `chunks` is left out. */
    code?: string;
    sources?: readonly string[];
    chunks?: Readonly<Record<string, FixtureChunk>>;
  }) => {
    const client = path.join(dir, name);
    for (const [file, chunk] of Object.entries(chunks)) {
      const target = path.join(client, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, chunk.code);
      if (chunk.sources !== undefined) {
        // Line n maps to source n: "AAAA", then "ACAA" (source index +1).
        const mappings = chunk.sources.map((_, n) =>
          n === 0 ? "AAAA" : "ACAA",
        );
        writeFileSync(
          `${target}.map`,
          JSON.stringify({
            version: 3,
            sources: chunk.sources,
            mappings: mappings.join(";"),
          }),
        );
      }
    }
    return client;
  };

  const verdictOf = ({
    client,
    floor = [],
    pdf = [],
    allowlist = [],
    probes = [],
    cutoff = RANGE,
  }: {
    client: string;
    /** The floor-raising APIs. */
    floor?: readonly string[];
    pdf?: readonly string[];
    allowlist?: readonly AllowlistEntry[];
    probes?: readonly string[];
    cutoff?: readonly WebBrowserMinimum[];
  }) => {
    const result = checkBuild({
      clientDir: client,
      range: RANGE,
      cutoff,
      floorApis: floor,
      pdfRequired: pdf,
      allowlist,
      probes,
      gate: GATE,
    });
    return { result, ...checkVerdict(result) };
  };

  test("fails without a build", () => {
    const options = {
      range: RANGE,
      pdfRequired: [],
      allowlist: [],
      gate: GATE,
    };
    expect(() =>
      checkBuild({ clientDir: path.join(dir, "missing"), ...options }),
    ).toThrow("build the web app first");
    mkdirSync(path.join(dir, "empty"));
    // Assets alone are not a build.
    writeFileSync(path.join(dir, "empty/robots.txt"), "");
    expect(() =>
      checkBuild({ clientDir: path.join(dir, "empty"), ...options }),
    ).toThrow("has no JavaScript chunks");
  });

  test("fails on a chunk that does not parse", () => {
    const client = writeBuild({ name: "broken", code: "export const = ;" });
    expect(() => verdictOf({ client })).toThrow("does not parse");
  });

  test("fails on a required API the compat data does not know", () => {
    const client = writeBuild({ name: "unknown", code: "export {};" });
    expect(() =>
      verdictOf({ client, pdf: ["RegExp.prototype.escape"] }),
    ).toThrow("use the MDN name");
  });

  test("a use above the floor fails and says how to raise it or gate the feature", () => {
    const client = writeBuild({
      name: "above-floor",
      code: "export const t = Promise.try(f);",
    });
    const { problems } = verdictOf({ client });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith(
      "assets/chunk.js:1:18 Promise.try from unknown (no sourcemap) needs chrome 128",
    );
    expect(problems[0]).toContain(
      "raise the browser floor on purpose (add it to FLOOR_RAISING_FEATURES",
    );
    expect(problems[0]).toContain("load that feature through loadGatedFeature");
  });

  test("a feature-detected use passes without an entry", () => {
    const client = writeBuild({
      name: "detected",
      code: 'export const e = (s) => typeof RegExp.escape === "function" ? RegExp.escape(s) : s;',
    });
    expect(verdictOf({ client }).problems).toEqual([]);
  });

  test("an unused entry whose API reached the range is only a note", () => {
    const client = writeBuild({ name: "in-range", code: "export {};" });
    const { problems, notes } = verdictOf({
      client,
      pdf: ["Array.prototype.findLast"],
    });
    expect(problems).toEqual([]);
    expect(notes).toEqual([
      "Array.prototype.findLast is now in the supported range; its PDF_REQUIRED_BROWSER_FEATURES entry can go.",
    ]);
  });

  test("an allowlisted false positive passes only from its own package", () => {
    const vendor =
      "../../node_modules/.bun/schema-lib@1.0.0/node_modules/schema-lib/index.js";
    const client = writeBuild({
      name: "allowlisted",
      code: "export const s = l.union([a, b]);\nexport const t = set.union(other);",
      sources: [vendor, "../../src/own.ts"],
    });
    const entry: AllowlistEntry = {
      apis: ["Set.prototype.union"],
      origin: "schema-lib",
      reason: "a schema builder method, not Set",
    };
    const { result, problems } = verdictOf({ client, allowlist: [entry] });
    expect(
      result.allowed.map(({ origin, line }) => `${origin}:${line}`),
    ).toEqual(["schema-lib:1"]);
    expect(result.unsupported.map(({ api, line }) => `${api}:${line}`)).toEqual(
      ["Set.prototype.union:2"],
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^assets\/chunk\.js:2:18 Set\.prototype\.union from \S+\/src\/own\.ts needs firefox 127; /u,
    );
  });

  test("an allowlist API no use matches fails", () => {
    const client = writeBuild({
      name: "stale-allowlist",
      code: "export const s = l.union([a, b]);",
    });
    const { problems } = verdictOf({
      client,
      allowlist: [
        {
          apis: ["Set.prototype.union", "Set.prototype.intersection"],
          origin: "unknown (no sourcemap)",
          reason: "fixture",
        },
      ],
    });
    expect(problems).toEqual([
      "REVIEWED_ALLOWLIST lists Set.prototype.intersection for unknown (no sourcemap), but no use in the build matches it; remove it from the entry.",
    ]);
  });

  describe("chunks that load only with the PDF viewer", () => {
    const VIEWER = "../../apps/web/src";
    /**
     * An entry chunk that imports the loader and a chunk it shares with the PDF viewer;
     * the loader imports the PDF viewer dynamically; the PDF viewer worker stands alone.
     */
    const pdfBuild = (
      name: string,
      {
        entry = "",
        loader = 'export const load = () => import("./pdf.js");',
        loaderSources = ["../../apps/web/src/lib/pdf/viewer-loader.ts"],
        shared = "export const t = (f) => f();",
      }: {
        entry?: string;
        loader?: string;
        /** One per line of `loader`. */
        loaderSources?: readonly string[];
        shared?: string;
      } = {},
    ) =>
      writeBuild({
        name,
        chunks: {
          "assets/index.js": {
            code: `import "./loader.js"; import "./shared.js"; ${entry}`,
            sources: ["../../apps/web/src/client.tsx"],
          },
          "assets/loader.js": {
            code: loader,
            sources: loaderSources,
          },
          "assets/pdf.js": {
            code: 'import "./shared.js"; export const s = (x) => Math.sumPrecise(x);',
            sources: [`${VIEWER}/lib/pdf/darkline-viewer.ts`],
          },
          "assets/shared.js": {
            code: shared,
            sources: [
              "../../node_modules/.bun/shared@1.0.0/node_modules/shared/index.js",
            ],
          },
          "assets/pdf-viewer-worker.js": {
            code: "export const h = (bytes) => bytes.toHex();",
            sources: [`${VIEWER}/workers/pdf-viewer-worker.ts`],
          },
        },
      });

    test("a PDF-only API in a PDF viewer chunk passes when the PDF list has it", () => {
      const { result, problems } = verdictOf({
        client: pdfBuild("pdf-listed"),
        pdf: ["Math.sumPrecise", "Uint8Array.prototype.toHex"],
      });
      expect(problems).toEqual([]);
      expect(result.pdfChunkCount).toBe(2);
      expect(
        result.gated.map(({ api, file, load }) => `${load} ${file} ${api}`),
      ).toEqual([
        "pdf assets/pdf-viewer-worker.js Uint8Array.prototype.toHex",
        "pdf assets/pdf.js Math.sumPrecise",
      ]);
    });

    test("an API in a chunk the app shares with the PDF viewer is the app's", () => {
      const { problems } = verdictOf({
        client: pdfBuild("pdf-shared", {
          shared: "export const t = (f) => Promise.try(f);",
        }),
        pdf: ["Math.sumPrecise", "Uint8Array.prototype.toHex", "Promise.try"],
      });
      expect(problems).toHaveLength(2);
      expect(problems[0]).toBe(
        "Promise.try is in PDF_REQUIRED_BROWSER_FEATURES but no PDF viewer chunk uses it, so the PDF viewer turns browsers away for nothing; remove the entry.",
      );
      expect(problems[1]).toMatch(
        /^assets\/shared\.js:1:25 Promise\.try from \S+\/node_modules\/shared\/index\.js needs chrome 128/u,
      );
      expect(problems[1]).toContain("it runs without a gated loader");
    });

    test("a PDF-only API in an app chunk fails", () => {
      const { problems } = verdictOf({
        client: pdfBuild("pdf-api-in-app", {
          entry: "export const n = Math.sumPrecise([1]);",
        }),
        pdf: ["Math.sumPrecise", "Uint8Array.prototype.toHex"],
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(
        /^assets\/index\.js:1:62 Math\.sumPrecise from \S+\/apps\/web\/src\/client\.tsx needs chrome 147/u,
      );
      expect(problems[0]).toContain("it runs without a gated loader");
    });

    test("a PDF list entry no PDF viewer chunk uses fails", () => {
      const { problems } = verdictOf({
        client: pdfBuild("pdf-stale"),
        pdf: [
          "Math.sumPrecise",
          "Uint8Array.prototype.toHex",
          "Iterator.prototype.some",
        ],
      });
      expect(problems).toEqual([
        "Iterator.prototype.some is in PDF_REQUIRED_BROWSER_FEATURES but no PDF viewer chunk uses it, so the PDF viewer turns browsers away for nothing; remove the entry.",
      ]);
    });

    test("the PDF viewer loaded other than through loadViewer fails", () => {
      const { problems } = verdictOf({
        client: pdfBuild("pdf-eager", { entry: 'import "./pdf.js";' }),
        pdf: ["Uint8Array.prototype.toHex"],
      });
      expect(problems[0]).toBe(
        "assets/pdf.js holds the PDF viewer and loads without loadViewer (imported by assets/index.js), so no browser check runs first; import the PDF viewer only through loadViewer in apps/web/src/lib/pdf/viewer-loader.ts.",
      );
      // Its APIs are then the app's.
      expect(problems.at(-1)).toStartWith("assets/pdf.js:1:47 Math.sumPrecise");
    });

    test("another module sharing the loader's chunk may not import the PDF viewer", () => {
      const { problems } = verdictOf({
        client: pdfBuild("pdf-loader-neighbour", {
          loader:
            'export const ok = 1;\nexport const sneak = () => import("./pdf.js");',
          loaderSources: [
            "../../apps/web/src/lib/pdf/viewer-loader.ts",
            "../../apps/web/src/lib/other.ts",
          ],
        }),
        pdf: ["Math.sumPrecise", "Uint8Array.prototype.toHex"],
      });
      expect(problems[0]).toBe(
        "assets/pdf.js holds the PDF viewer and loads without loadViewer (imported by assets/loader.js), so no browser check runs first; import the PDF viewer only through loadViewer in apps/web/src/lib/pdf/viewer-loader.ts.",
      );
    });

    test("a gated loader must import only inside a loadGatedFeature loader", () => {
      expect(ungatedLoaders()).toEqual([]);
      const fix =
        "load it inside the loader argument of loadGatedFeature (apps/web/src/lib/browser-support/gated-feature-loader.ts) with its feature list, so the browser check runs first.";
      const loaderOf = (code: string) => ungatedLoaders(() => code);
      // The call is there, but the import runs after it, unchecked.
      expect(
        loaderOf(
          [
            "export const loadViewer = async () => {",
            "  await loadGatedFeature(FEATURES, async () => undefined);",
            '  return import("./darkline-viewer");',
            "};",
          ].join("\n"),
        ),
      ).toEqual([
        `apps/web/src/lib/pdf/viewer-loader.ts imports code at 3:10 outside a loadGatedFeature loader; ${fix}`,
      ]);
      // The import is the feature list, not the loader.
      expect(
        loaderOf(
          'export const loadViewer = () => loadGatedFeature(() => import("./darkline-viewer"), async () => undefined);',
        ),
      ).toEqual([
        `apps/web/src/lib/pdf/viewer-loader.ts imports code at 1:56 outside a loadGatedFeature loader; ${fix}`,
      ]);
      expect(loaderOf("export const loadViewer = () => undefined;")).toEqual([
        `apps/web/src/lib/pdf/viewer-loader.ts loads nothing through loadGatedFeature; ${fix}`,
      ]);
      expect(
        loaderOf(
          'export const loadViewer = () => loadGatedFeature(FEATURES, async () => import("./darkline-viewer"));',
        ),
      ).toEqual([]);
    });

    test("a chunk no entry and no PDF viewer chunk reaches cannot be classified", () => {
      const client = writeBuild({
        name: "unreachable",
        chunks: {
          "assets/a.js": { code: 'import "./b.js";' },
          "assets/b.js": { code: 'import "./a.js";' },
        },
      });
      expect(() => verdictOf({ client })).toThrow(
        "cannot tell which browser check covers it",
      );
    });
  });

  test("fails when the gate is not ES5", () => {
    const client = writeBuild({ name: "es2015-gate", code: "export {};" });
    const result = checkBuild({
      clientDir: client,
      range: RANGE,
      pdfRequired: [],
      allowlist: [],
      gate: "var ok = (s) => s;",
    });
    expect(checkVerdict(result).problems).toEqual([
      "The browser gate uses syntax an old browser cannot parse (ArrowFunctionExpression at 1:10), so that browser would get a broken page instead of the update page; write the template in apps/web/scripts/browser-gate.ts in ES5.",
    ]);
  });

  test("fails when a client chunk carries the gate", () => {
    const client = writeBuild({
      name: "client-gate",
      code: `window.${UNSUPPORTED_BROWSER_FLAG} = [];`,
    });
    expect(verdictOf({ client }).problems).toEqual([
      "assets/chunk.js carries the browser gate; only the server renders it (apps/web/src/routes/__root.tsx), so keep its import behind import.meta.env.SSR.",
    ]);
  });

  describe("floor probes", () => {
    // Object.groupBy (Chrome 117, Firefox 119, Safari 17.4) and
    // Promise.withResolvers (Chrome 119, Firefox 121, Safari 17.4) lie
    // between the cutoff and the range.
    const CODE = [
      "export const g = Object.groupBy(items, key);",
      "export const w = Promise.withResolvers();",
      "export const t = Array.fromAsync ? Array.fromAsync(x) : x;",
      "export const u = l.union([a, b]);",
    ].join("\n");
    const allowlist: AllowlistEntry[] = [
      {
        apis: ["Set.prototype.union"],
        origin: "unknown (no sourcemap)",
        reason: "fixture",
      },
    ];

    test("every unguarded use between the cutoff and the range is a probe", () => {
      const client = writeBuild({ name: "probes", code: CODE });
      const { result, problems } = verdictOf({
        client,
        floor: ["Promise.withResolvers"],
        allowlist,
        probes: ["Object.groupBy"],
        cutoff: CUTOFF,
      });
      expect(problems).toEqual([]);
      expect(result.probes).toEqual(["Object.groupBy"]);
      expect(result.unsupported).toEqual([]);
    });

    test("a committed list that differs fails and says how to regenerate it", () => {
      const client = writeBuild({ name: "stale-probes", code: CODE });
      for (const probes of [[], ["Object.groupBy", "Array.fromAsync"]]) {
        const { result, problems } = verdictOf({
          client,
          floor: ["Promise.withResolvers"],
          allowlist,
          probes,
          cutoff: CUTOFF,
        });
        expect(result.staleProbes).toBe(true);
        expect(problems).toEqual([
          "apps/web/src/lib/browser-support/floor-probes.gen.json is not the floor probes this build needs (Object.groupBy); run `bun scripts/web-browser-api-check.ts --write` after the web build and commit it.",
        ]);
      }
    });

    test("a floor-raising API is no probe, and without a cutoff there are none", () => {
      const client = writeBuild({ name: "probes-app", code: CODE });
      expect(
        verdictOf({
          client,
          floor: ["Promise.withResolvers", "Object.groupBy"],
          allowlist,
          cutoff: CUTOFF,
        }).result.probes,
      ).toEqual([]);
      expect(
        verdictOf({ client, floor: ["Promise.withResolvers"], allowlist })
          .result.probes,
      ).toEqual([]);
    });
  });
});

describe("compat data reading", () => {
  test("only a complete, unflagged, unprefixed release counts; none is no release", () => {
    expect(firstRelease({ version_added: "16.4" })).toBe("16.4");
    expect(firstRelease({ version_added: "≤79" })).toBe("79");
    const none: NonNullable<Parameters<typeof firstRelease>[0]>[] = [
      { version_added: "16.4", partial_implementation: true },
      {
        version_added: "60",
        flags: [{ type: "preference", name: "x" }],
      },
      { version_added: "10", prefix: "webkit" },
      { version_added: "10", alternative_name: "webkitThing" },
      { version_added: "10", version_removed: "20" },
      { version_added: false },
      { version_added: "preview" },
    ];
    for (const statement of none) {
      expect({ statement, first: firstRelease(statement) }).toEqual({
        statement,
        first: false,
      });
    }
    // The complete release wins over an earlier partial one.
    expect(
      firstRelease([
        { version_added: "120" },
        { version_added: "100", partial_implementation: true },
      ]),
    ).toBe("120");
    expect(firstRelease({ version_added: "mystery" })).toBeUndefined();
    expect(firstRelease(undefined)).toBeUndefined();
  });

  test("the classifier's built-ins are globals and statics every current browser ships", () => {
    const builtins = newerBuiltins(RANGE);
    expect(builtins).toEqual(builtins.toSorted());
    // A prototype member's message names no owner.
    expect(builtins.filter((name) => name.includes(".prototype"))).toEqual([]);
    for (const name of builtins) {
      expect(name).toMatch(/^[A-Za-z][A-Za-z\d]*(?:\.[A-Za-z][A-Za-z\d]*)?$/u);
    }
    // Updating has to fix it: each is in the current release of every
    // supported browser, so nothing only some engine ships (or none yet).
    const shipped = (name: string) => {
      const [owner = "", member] = name.split(".");
      const entry = compatData.javascript["builtins"]?.[owner];
      const compat =
        member === undefined ? entry?.__compat : entry?.[member]?.__compat;
      return RANGE.every(({ browser }) => {
        const first = firstRelease(compat?.support[browser]);
        const current = currentRelease(browser);
        return (
          typeof first === "string" &&
          current !== undefined &&
          compareVersions(first, current) <= 0
        );
      });
    };
    expect(builtins.filter((name) => !shipped(name))).toEqual([]);
    expect(builtins.length).toBeGreaterThan(0);
    expect(builtins).not.toContain("Promise.allKeyed");
  });
});
