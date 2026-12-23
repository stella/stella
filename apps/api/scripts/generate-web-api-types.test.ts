import { panic } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { SymbolFlags, type Type } from "tsrs/async";

import { readContact } from "@stll/api-contract/read-contact";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  identityFiles,
  printContract,
  verifyDeterminism,
} from "./generate-web-api-types";
import { nameAliases } from "./lib/web-api-alias-names";
import {
  type ContractProgram,
  openContractProgram,
} from "./lib/web-api-program";

// Alias names in apps/web/src/generated/api-routes.gen.ts must not move when
// an unrelated route or contract member is added, or every pull request that
// touches the file conflicts with every other one. These run the real printer
// on a small in-memory contract and compare the aliases before and after.

// Resolve package imports from the API's dependency tree, as the real contract
// does. Absolute declaration paths can create a second library symbol identity.
const CONTRACT_FILE = path.resolve(import.meta.dir, "__printer-contract__.ts");

describe("web API type determinism", () => {
  test("accepts matching prepared bytes without regenerating", () => {
    let regenerations = 0;
    const reference = verifyDeterminism({
      output: "generated output",
      prepared: Buffer.from("generated output"),
      regenerate: () => {
        regenerations += 1;
        return "generated output";
      },
    });

    expect(reference).toBe("prepared printout");
    expect(regenerations).toBe(0);
  });

  test("rejects different prepared bytes without regenerating", () => {
    let regenerations = 0;
    expect(() =>
      verifyDeterminism({
        output: "this run",
        prepared: Buffer.from("prepared output"),
        regenerate: () => {
          regenerations += 1;
          return "this run";
        },
      }),
    ).toThrow("prepared printout differs from this run");
    expect(regenerations).toBe(0);
  });

  test("accepts one matching regeneration when prepared bytes are unavailable", () => {
    let regenerations = 0;
    expect(
      verifyDeterminism({
        output: "generated output",
        prepared: undefined,
        regenerate: () => {
          regenerations += 1;
          return "generated output";
        },
      }),
    ).toBe("two generations");
    expect(regenerations).toBe(1);
  });

  test("rejects one different regeneration when prepared bytes are unavailable", () => {
    let regenerations = 0;
    expect(() =>
      verifyDeterminism({
        output: "different output",
        prepared: undefined,
        regenerate: () => {
          regenerations += 1;
          return "generated output";
        },
      }),
    ).toThrow("output is not deterministic across two generations");
    expect(regenerations).toBe(1);
  });
});

// Each program runs its own compiler process, closed after every test.
const opened: ContractProgram[] = [];
afterEach(async () => {
  for (const program of opened.splice(0)) {
    await program.close();
  }
});

const programOf = async (
  source: string,
  exactOptionalPropertyTypes = false,
  files: ReadonlyMap<string, string> = new Map(),
): Promise<ContractProgram> => {
  const program = await openContractProgram({
    contractPath: CONTRACT_FILE,
    compilerOptions: {
      strict: true,
      exactOptionalPropertyTypes,
      noEmit: true,
      target: "esnext",
      module: "esnext",
      moduleResolution: "bundler",
    },
    virtualFiles: new Map([...files, [CONTRACT_FILE, source]]),
  });
  opened.push(program);
  return program;
};

const printSource = async (program: ContractProgram) =>
  await printContract({
    program,
    webDependencies: new Set(),
    responseMode: "wire",
  });

const aliasesOf = async (source: string): Promise<Map<string, string>> =>
  new Map(
    (await printSource(await programOf(source))).aliases.map(
      ({ name, text }) => [name, text],
    ),
  );

const sharedMount = `
  type Read = {
    body: unknown; params: { contactId: string }; query: unknown; headers: unknown;
    response: { 200: { createdAt: Date } }
  };
  type Contacts = { ":contactId": { get: Read; delete: Read } };
`;

test.each([
  "contacts: Contacts; mirror: Contacts",
  "mirror: Contacts; contacts: Contacts",
])(
  "projects only the enrolled GET despite a shared route group (%s)",
  async (mounts) => {
    const program = await programOf(`${sharedMount}
      export type WebApiContract = { WebRoutes: { v1: { ${mounts} } } };
    `);
    const browser = await printContract({
      program,
      webDependencies: new Set(["@stll/api-contract"]),
      responseMode: "browser",
      operations: [readContact],
    });
    const text = browser.declarations.at(0)?.text;
    expect(text).toContain(
      'contacts: { ":contactId": { get: __BrowserOperations<never>["v1"]["contacts"][":contactId"]["get"]; delete: ',
    );
    expect(text?.match(/__BrowserOperations/gu)).toHaveLength(1);
    expect(text).toContain('mirror: { ":contactId": { get: ');
    expect(browser.typeImports).toEqual([
      {
        local: "__BrowserOperations",
        name: "BrowserOperations",
        specifier: "@stll/api-contract/operations",
      },
    ]);
    const legacy = await printSource(program);
    expect(legacy.typeImports).toEqual([]);
    expect(JSON.stringify(legacy.aliases)).toContain("createdAt: string");
    expect(JSON.stringify(legacy.declarations)).not.toContain(
      "__BrowserOperations",
    );
  },
);

test("projects neighboring operations once and refuses duplicate enrollment", async () => {
  const program = await programOf(`${sharedMount}
    export type WebApiContract = { WebRoutes: { v1: { contacts: Contacts } } };
  `);
  const options = {
    program,
    responseMode: "browser",
    webDependencies: new Set(["@stll/api-contract"]),
  } as const;
  const browser = await printContract({
    ...options,
    operations: [readContact, { path: readContact.path, method: "DELETE" }],
  });
  const text = browser.declarations.at(0)?.text;
  expect(text?.match(/__BrowserOperations/gu)).toHaveLength(2);
  expect(text).toContain('[":contactId"]["delete"]');
  expect(browser.typeImports).toHaveLength(1);
  const error = await rejectionOf(
    printContract({
      ...options,
      operations: [readContact, readContact],
    }),
  );
  expect(String(error)).toContain(
    "duplicate operation GET /v1/contacts/:contactId",
  );
});

test.each([
  { mount: "mirror: Contacts", reason: "missing GET /v1/contacts/:contactId" },
  {
    mount: "contacts?: Contacts",
    reason: "optional or ambiguous route segment contacts",
  },
  {
    mount: "contacts: Contacts | undefined",
    reason: "optional or ambiguous route segment contacts",
  },
])(
  "refuses an unavailable operation under $mount",
  async ({ mount, reason }) => {
    const program = await programOf(`${sharedMount}
    export type WebApiContract = { WebRoutes: { v1: { ${mount} } } };
  `);
    const error = await rejectionOf(
      printContract({
        program,
        webDependencies: new Set(["@stll/api-contract"]),
        responseMode: "browser",
        operations: [readContact],
      }),
    );
    expect(String(error)).toContain(reason);
  },
);

test.each([
  { change: "unchanged", before: "createdAt: string", errors: 0 },
  { change: "legacy date", before: "createdAt: Date", errors: 2 },
])(
  "checks method and status independently against the $change wire shape",
  async ({ before, errors }) => {
    const shape = `${sharedMount}
    export type WebRoutes = { v1: { contacts: Contacts } };
  `;
    const wire = shape.replace("createdAt: Date", "createdAt: string");
    const files = identityFiles(
      {
        declared: shape,
        wire,
        legacyWire: shape.replace("createdAt: Date", () => before),
      },
      [readContact],
    );
    files.set(
      path.resolve(import.meta.dir, "../src/web-contract.ts"),
      `${shape}
    export type WebApiContract = { WebRoutes: WebRoutes };
  `,
    );
    const program = await programOf("export {};", false, files);
    const diagnostics = await program.diagnosticsOf([...files.keys()]);
    expect(diagnostics.map(({ code }) => code)).toEqual(
      Array.from({ length: errors }, () => 2344),
    );
  },
);

test("projects undefined at the JSON boundary without changing requests or status keys", async () => {
  const program = await programOf(`
    type Payload = {
      readonly audience: string | null | undefined;
      nested: { only: undefined; when: Date };
      list: Array<number | undefined>;
      tuple: readonly [undefined, number, string?];
    };
    export type WebApiContract = {
      keys: { post: {
        body: Payload; params: unknown; query: unknown; headers: unknown;
        response: { 200: Payload; 204: undefined }
      } }
    };
  `);
  const result = await printSource(program);
  const text = result.declarations.at(0)?.text;
  expect(text).toContain(
    "body: { readonly audience: (string | null | undefined)",
  );
  expect(text).toContain("readonly audience?: (string | null);");
  expect(text).toContain("nested: { only?: never; when: string }");
  expect(text).toContain("list: Array<number | null>");
  expect(text).toContain("tuple: (readonly [null, number, (string | null)?])");
  expect(text).toContain("204: undefined");
  const declared = await printContract({
    program,
    webDependencies: new Set(),
    responseMode: "declared",
  });
  expect(declared.aliases.map(({ text: alias }) => alias).join(" ")).toContain(
    "readonly audience: (string | null | undefined)",
  );
});

test("shares projected unions and status maps without changing request or array values", async () => {
  const program = await programOf(`
    type Code = "open" | "closed" | undefined;
    type Statuses = { 200: { first: Code; second: Code; list: Code[] }; 204: undefined };
    export type WebApiContract = {
      keys: {
        get: { body: unknown; params: unknown; query: unknown; headers: unknown; response: Statuses };
        post: { body: Code; params: unknown; query: unknown; headers: unknown; response: Statuses };
      };
    };
  `);
  const { aliases, declarations } = await printSource(program);
  const routes = declarations.at(0)?.text;
  const statuses = aliases.find(({ text }) => text.includes("204: undefined"));
  const codes = aliases.find(
    ({ text }) =>
      text.includes('"closed"') &&
      !text.includes("null") &&
      !text.includes("undefined"),
  );
  if (statuses === undefined || codes === undefined) {
    panic("Expected shared status and code aliases");
  }
  expect(routes?.split(`response: ${statuses.name}`)).toHaveLength(3);
  expect(statuses.text).toContain(
    `first?: ${codes.name}; second?: ${codes.name}`,
  );
  expect(statuses.text).toContain(" | null>");
  expect(routes).toContain(" | undefined)");
});

test("prints only the selected browser contract and refuses a missing export", async () => {
  const program = await programOf(`
    type Routes = { publicRead: { GET: { value: number } }; internalWrite: { POST: { secretField: string } } };
    export type WebApiContract = Routes;
    export type BrowserOnly = Pick<Routes, "publicRead">;
  `);
  const options = {
    program,
    responseMode: "wire",
    webDependencies: new Set<string>(),
    target: { exportName: "BrowserOnly", outputPath: CONTRACT_FILE },
  } as const;
  const printed = await printContract(options);
  expect(printed.declarations.map(({ name }) => name)).toEqual(["publicRead"]);
  expect(JSON.stringify([printed.declarations, printed.aliases])).not.toContain(
    "secretField",
  );
  const failure = await rejectionOf(
    printContract({
      ...options,
      target: { exportName: "Missing", outputPath: CONTRACT_FILE },
    }),
  );
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain("Missing is not exported");
});

test("keeps the public numbering brand when projecting a changed response", async () => {
  const program = await programOf(
    `
    import type { ParagraphNumberingReference } from "@stll/docx-core/model";
    export type WebApiContract = {
      changes: { get: {
        body: unknown; params: unknown; query: unknown; headers: unknown;
        response: { 200: { numbering: ParagraphNumberingReference; when: Date } }
      } }
    };
  `,
    true,
  );
  for (const responseMode of ["declared", "wire"] as const) {
    const result = await printContract({
      program,
      webDependencies: new Set(["@stll/docx-core"]),
      responseMode,
    });
    expect(result.symbolImports).toEqual([]);
    expect(result.typeImports).toContainEqual({
      local: "stll_docx_core_model_ParagraphNumberingReference",
      name: "ParagraphNumberingReference",
      specifier: "@stll/docx-core/model",
    });
  }
});

test("preserves an imported generic interface behind a local alias", async () => {
  const webDependencies = new Set(["@standard-schema/spec"]);
  const program = await programOf(
    `
import type { StandardTypedV1 } from "@standard-schema/spec";
type Local<Input> = StandardTypedV1<Input, string>;
export type WebApiContract = { Tool: Local<number> };
`,
  );
  const { checker } = program;
  const tool = (
    await checker.getPropertiesOfType(
      await declaredType(program, "WebApiContract"),
    )
  ).at(0);
  expect(tool).toBeDefined();
  if (tool === undefined) {
    panic("Imported interface fixture lost its tool property");
  }
  // A local alias must reach the imported interface, rather than bypassing
  // the fault by referring to the package export directly.
  const toolType = await checker.getTypeOfSymbol(tool);
  expect((await toolType.getAliasSymbol())?.name).toBe("Local");
  const result = await printContract({
    program,
    webDependencies,
    responseMode: "wire",
  });
  expect(result.declarations.at(0)?.text).toBe(
    "standard_schema_spec_StandardTypedV1<number, string>",
  );
});

test("preserves imported generic interfaces inside client-tool schema arguments", async () => {
  const webDependencies = new Set(["@standard-schema/spec", "@tanstack/ai"]);
  const program = await programOf(
    `
import type { StandardSchemaV1, StandardJSONSchemaV1 } from "@standard-schema/spec";
import type { ClientTool } from "@tanstack/ai";
type LocalSchema<Input> = StandardSchemaV1<Input, string> & StandardJSONSchemaV1<Input, string>;
type LocalTool = ClientTool<LocalSchema<number>, undefined, "save">;
export type WebApiContract = { Tool: LocalTool };
`,
  );
  const result = await printContract({
    program,
    webDependencies,
    responseMode: "wire",
  });
  expect(result.packageReferences.get("@tanstack/ai#ClientTool")).toBe(1);
  // Once in the input schema argument, once in the default of ClientTool's
  // result metadata schema parameter (TanStack AI 1.7).
  expect(
    result.packageReferences.get("@standard-schema/spec#StandardSchemaV1"),
  ).toBe(2);
  expect(
    result.packageReferences.get("@standard-schema/spec#StandardJSONSchemaV1"),
  ).toBe(2);
  expect(result.packageReferences.get("@tanstack/ai#JSONSchema")).toBe(1);
  expect(result.declarations.at(0)?.text).toContain("tanstack_ai_ClientTool<");
});

// A type alias declared in the contract module, resolved by the checker.
const declaredType = async (
  { checker, contractSource }: ContractProgram,
  name: string,
): Promise<Type> => {
  const symbol = await checker.resolveName(
    name,
    SymbolFlags.TypeAlias,
    contractSource,
    true,
  );
  if (symbol === undefined) {
    throw new Error(`type ${name} not declared`);
  }
  return await checker.getDeclaredTypeOfSymbol(symbol);
};

const SHARED = `
type Shared = { id: string; tags: string[] };
type Failure = { error: string; code: number };
type Pair = { left: Shared; right: Shared };
// Reached only under \`v1\`, which sits after other intersection members.
type Note = { note: string; at: number };
`;

const BEFORE = `${SHARED}
type Routes = {
  items: { get: { response: { 200: Shared; 404: Failure } } };
  pairs: { get: { response: { 200: Pair | Failure; 404: Failure } } };
};
export type WebApiContract = {
  WebRoutes: Routes & {
    v1: {
      things: { post: { body: Shared; response: { 200: Pair; 400: Failure } } };
      notes: { get: { response: { 200: Note[] } }; post: { body: Note } };
    };
  };
};
`;

describe("generate-web-api-types alias names", () => {
  test("the fixture shares types, so it has aliases to keep", async () => {
    expect((await aliasesOf(BEFORE)).size).toBeGreaterThanOrEqual(3);
  });

  test("inserting an intersection member and routes renames no alias", async () => {
    const after = `${SHARED}
type Extra = { status: { get: { response: { 200: Shared | Failure } } } };
type Routes = {
  items: { get: { response: { 200: Shared; 404: Failure } } };
  pairs: { get: { response: { 200: Pair | Failure; 404: Failure } } };
  zones: { get: { response: { 200: Pair[]; 404: Failure } } };
};
export type WebApiContract = {
  WebRoutes: Routes & Extra & {
    v1: {
      things: { post: { body: Shared; response: { 200: Pair; 400: Failure } } };
      notes: { get: { response: { 200: Note[] } }; post: { body: Note } };
      tokens: { post: { body: Failure; response: { 200: Shared } } };
    };
  };
};
`;
    const before = await aliasesOf(BEFORE);
    const added = await aliasesOf(after);
    for (const [name, text] of before) {
      expect(added.get(name)).toBe(text);
    }
  });

  test("member and route order does not change any name", async () => {
    const reordered = `${SHARED}
type Routes = {
  pairs: { get: { response: { 200: Failure | Pair; 404: Failure } } };
  items: { get: { response: { 200: Shared; 404: Failure } } };
};
export type WebApiContract = {
  WebRoutes: {
    v1: {
      things: { post: { body: Shared; response: { 200: Pair; 400: Failure } } };
      notes: { get: { response: { 200: Note[] } }; post: { body: Note } };
    };
  } & Routes;
};
`;
    expect(await aliasesOf(reordered)).toEqual(await aliasesOf(BEFORE));
  });
});

// A compiler may order union members by type id, so by whichever member the
// checker created first. `Primer` is resolved before printing and creates the
// same member types in the opposite order; the contract itself is identical.
const REVIEW = `
type Review = {
  impact?: "unknown" | "neutral" | "favourable" | "unfavourable";
  score: 3 | 1 | 2 | 10 | null | undefined;
  size: 10n | 2n;
  mode: boolean | "auto";
  list: string[] | number[];
  tag: string | null;
};
export type WebApiContract = {
  WebRoutes: {
    reviews: { get: { response: { 200: Review; 404: { error: string } } } };
  };
};
`;
const PRIMER = `
type Primer =
  | "unfavourable" | "favourable" | "neutral" | "auto"
  | 10 | 2 | 1 | 3 | 2n | 10n | number[] | string[];
`;

describe("generate-web-api-types union member order", () => {
  const printed = async (primed: boolean) => {
    const compiled = await programOf(`${primed ? PRIMER : ""}${REVIEW}`);
    if (primed) {
      await declaredType(compiled, "Primer");
    }
    await declaredType(compiled, "Review");
    return { result: await printSource(compiled) };
  };

  // tsrs orders a union's members the same whichever it created first, so
  // the primed fixture no longer changes the compiler's own order; the
  // printout must still not depend on it.
  test("prints the same text whichever member the checker created first", async () => {
    const natural = await printed(false);
    const primed = await printed(true);
    expect(primed.result.declarations).toEqual(natural.result.declarations);
    expect(primed.result.aliases).toEqual(natural.result.aliases);
  });

  test("orders literals by value, then null, then undefined", async () => {
    const [routes] = (await printed(false)).result.declarations;
    const text = routes?.text ?? "";
    expect(text).toContain(
      'impact?: ("favourable" | "neutral" | "unfavourable" | "unknown" | undefined);',
    );
    expect(text).toContain("score: (1 | 2 | 3 | 10 | null | undefined);");
    expect(text).toContain("size: (2n | 10n);");
    expect(text).toContain('mode: ("auto" | false | true);');
    expect(text).toContain("list: (Array<number> | Array<string>);");
    expect(text).toContain("tag: (string | null)");
  });
});

describe("nameAliases", () => {
  const TOKEN = (id: number) => `${id}`;

  test("names a shared node from its smallest path, not the first reach", () => {
    const nodes = [{ body: "{ id: string }", references: 2, recursive: false }];
    const firstZ = nameAliases(nodes, [
      { from: undefined, to: 0, path: "R/z" },
      { from: undefined, to: 0, path: "R/a" },
    ]);
    const firstA = nameAliases(nodes, [
      { from: undefined, to: 0, path: "R/a" },
      { from: undefined, to: 0, path: "R/z" },
    ]);
    expect(firstZ).toEqual(firstA);
  });

  test("tells apart same-path nodes by what they print, deeply", () => {
    // Two union members `{ s: X }` whose X differ only one level down.
    const nodes = [
      { body: `{ s: ${TOKEN(2)} }`, references: 2, recursive: false },
      { body: `{ s: ${TOKEN(3)} }`, references: 2, recursive: false },
      { body: "{ n: string }", references: 1, recursive: false },
      { body: "{ n: number }", references: 1, recursive: false },
    ];
    const edges = [
      { from: undefined, to: 0, path: "R/|" },
      { from: undefined, to: 1, path: "R/|" },
      { from: 0, to: 2, path: "s" },
      { from: 1, to: 3, path: "s" },
    ];
    const names = nameAliases(nodes, edges);
    expect(names.get(0)).toBeDefined();
    expect(names.get(0)).not.toBe(names.get(1));
  });

  test("same-path nodes that print the same type share one name", () => {
    const nodes = [
      { body: `{ next: ${TOKEN(0)} }`, references: 2, recursive: true },
      { body: `{ next: ${TOKEN(1)} }`, references: 2, recursive: true },
    ];
    const edges = [
      { from: undefined, to: 0, path: "R/|" },
      { from: undefined, to: 1, path: "R/|" },
      { from: 0, to: 0, path: "next" },
      { from: 1, to: 1, path: "next" },
    ];
    const names = nameAliases(nodes, edges);
    expect(names.get(0)).toBe(names.get(1));
  });
  test("adding a member under a union renames none already there", () => {
    const shared = { body: "{ id: string }", references: 2, recursive: false };
    const alone = nameAliases(
      [shared],
      [{ from: undefined, to: 0, path: "R/|" }],
    );
    const joined = nameAliases(
      [shared, { body: "{ code: number }", references: 2, recursive: false }],
      [
        { from: undefined, to: 0, path: "R/|" },
        { from: undefined, to: 1, path: "R/|" },
      ],
    );
    expect(joined.get(0)).toBe(alone.get(0));
  });

  test("mutually recursive union members keep their names in any order", () => {
    // `A = { a: B }` and `B = { b: A }`, both members of one union, numbered
    // in either order.
    const named = (order: readonly ("A" | "B")[]) => {
      const idOf = (name: "A" | "B") => order.indexOf(name);
      const bodyOf = (name: "A" | "B") =>
        name === "A"
          ? `{ a: ${TOKEN(idOf("B"))} }`
          : `{ b: ${TOKEN(idOf("A"))} }`;
      const names = nameAliases(
        order.map((name) => ({
          body: bodyOf(name),
          references: 2,
          recursive: true,
        })),
        [
          ...order.map((_, id) => ({ from: undefined, to: id, path: "R/|" })),
          { from: idOf("A"), to: idOf("B"), path: "a" },
          { from: idOf("B"), to: idOf("A"), path: "b" },
        ],
      );
      return { A: names.get(idOf("A")), B: names.get(idOf("B")) };
    };
    const ab = named(["A", "B"]);
    expect(ab.A).not.toBe(ab.B);
    expect(named(["B", "A"])).toEqual(ab);
  });

  test("hashes a densely recursive component without unfolding its paths", () => {
    // Every member refers to every member: unfolding each path from each
    // member would take factorial time.
    const size = 16;
    const ids = Array.from({ length: size }, (_, id) => id);
    const nodes = ids.map((id) => ({
      body: `{ k${id}: ${ids.map((other) => TOKEN(other)).join(" | ")} }`,
      references: 2,
      recursive: true,
    }));
    const edges = [
      ...ids.map((id) => ({ from: undefined, to: id, path: "R/|" })),
      ...ids.flatMap((id) =>
        ids.map((other) => ({ from: id, to: other, path: `k${id}/|` })),
      ),
    ];
    const names = nameAliases(nodes, edges);
    expect(new Set(names.values()).size).toBe(size);
  });
});
