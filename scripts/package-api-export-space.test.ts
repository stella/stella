import { expect, test } from "bun:test";
import path from "node:path";
import { API, ModuleKind, ModuleResolutionKind } from "tsrs/async";

import { hasRuntimeExport } from "./package-api-export-space";

const fixture = (index: string, bridge = 'export { Foo } from "./value";') => {
  const root = path.join(process.cwd(), "__api_export_space_fixture__");
  const file = path.join(root, "index.ts");
  const files = {
    [file]: index,
    [path.join(root, "bridge.ts")]: bridge,
    [path.join(root, "value.ts")]:
      "export class Foo {}\nexport default Foo;\nexport interface Shape { value: string; }",
  };
  return async (name: string) => {
    const api = new API();
    try {
      const snapshot = await api.createSnapshot({
        fileSystem: { kind: "layer", files },
        createPrograms: [
          {
            rootFiles: Object.keys(files),
            compilerOptions: {
              module: ModuleKind.ESNext,
              moduleResolution: ModuleResolutionKind.Bundler,
              noLib: true,
            },
          },
        ],
      });
      try {
        const program = snapshot.operation.createdPrograms[0];
        const { checker } = program.getProject();
        return await hasRuntimeExport({ program, checker, file, name });
      } finally {
        await snapshot.dispose();
      }
    } finally {
      await api.close();
    }
  };
};

test.each([
  ['export { Foo } from "./value";', true],
  ['export type { Foo } from "./value";', false],
  ['export { type Foo } from "./value";', false],
  ['export * from "./value";', true],
  ['export type * from "./value";', false],
  ['import { Foo } from "./value"; export { Foo };', true],
  ['import type { Foo } from "./value"; export { Foo };', false],
  ['import { type Foo } from "./value"; export { Foo };', false],
  ['import Foo from "./value"; export { Foo };', true],
  ['import type Foo from "./value"; export { Foo };', false],
] as const)(
  "runtime exports respect type-only edges: %s",
  async (source, expected) => {
    expect(await fixture(source)("Foo")).toBe(expected);
  },
);

test.each([
  ['export { Foo } from "./value";', true],
  ['export type { Foo } from "./value";', false],
  ['export type * from "./value";', false],
  ['import type { Foo } from "./value"; export { Foo };', false],
] as const)(
  "reexport chains retain their type-only boundary: %s",
  async (bridge, expected) => {
    expect(await fixture('export * from "./bridge";', bridge)("Foo")).toBe(
      expected,
    );
  },
);

test.each([
  ['export * as ns from "./value";', true],
  ['export type * as ns from "./value";', false],
  ['import * as ns from "./value"; export { ns };', true],
  ['import type * as ns from "./value"; export { ns };', false],
] as const)(
  "namespace exports retain their runtime space: %s",
  async (source, expected) => {
    expect(await fixture(source)("ns")).toBe(expected);
  },
);

test("direct declarations distinguish values and types", async () => {
  const exported = fixture(
    "export class Foo {}\nexport interface Shape {}\nexport type Input = string;\nexport const count = 1;",
  );
  expect(await exported("Foo")).toBe(true);
  expect(await exported("count")).toBe(true);
  expect(await exported("Shape")).toBe(false);
  expect(await exported("Input")).toBe(false);
});

test("cyclic export stars terminate while retaining reachable values", async () => {
  const exported = fixture(
    'export * from "./bridge";',
    'export * from "./index"; export { Foo } from "./value";',
  );
  expect(await exported("Foo")).toBe(true);
  expect(await exported("missing")).toBe(false);
});
