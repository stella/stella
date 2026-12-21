import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");

const runBun = (args: string[]) => {
  const result = Bun.spawnSync([process.execPath, ...args], { cwd: root });
  expect(
    result.exitCode,
    result.stdout.toString() + result.stderr.toString(),
  ).toBe(0);
};

const build = (dir: string, ...entries: string[]) =>
  runBun([
    "build",
    "--dts",
    "--target=bun",
    "--packages=external",
    ...entries,
    "--outdir",
    dir,
  ]);

// Resolve workspace dependencies from the package, without inheriting the
// browser application's ambient declarations or its skipLibCheck setting.
// timeout: two cold declaration builds and two separate checker processes.
test("Bun declarations preserve browser operations and closed refusal codes", () => {
  const cache = path.join(root, ".cache");
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(path.join(cache, "operation-types-"));
  try {
    const codes = path.join(dir, "codes");
    build(codes, "src/refusal-codes.ts");
    const emitted = readdirSync(codes, {
      encoding: "utf-8",
      recursive: true,
    }).filter((file) => file.endsWith(".d.ts"));
    expect(emitted).toContain("refusal-codes.d.ts");
    expect(
      emitted.filter((file) =>
        readFileSync(path.join(codes, file), "utf-8").includes('"valibot"'),
      ),
    ).toEqual([]);

    build(dir, "src/operations.ts", "src/read-contact.ts");
    writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        extends: "../../tsconfig.json",
        compilerOptions: {
          skipLibCheck: false,
          incremental: false,
          tsBuildInfoFile: null,
          types: [],
          lib: ["ESNext", "DOM", "DOM.Iterable"],
        },
        include: ["consumer.ts", "parity.ts", "**/*.d.ts"],
        exclude: [],
      }),
    );
    writeFileSync(
      path.join(dir, "consumer.ts"),
      `
import type { BrowserOperations as Built } from "./operations.js";
import type { HandlerErrorCode } from "./handler-refusal.js";
import type { SafeId } from "./safe-id.js";
export type Probe = { cursor: number };
export type Published = Built<Probe>;
type Answers = Published["v1"]["contacts"][":contactId"]["get"]["response"];
export type Code = NonNullable<Answers[409]["code"]>;
type Id = Answers[200]["id"];
export type Assert<T extends true> = T;
export type Fits<A, B> = [A] extends [B] ? true : false;
export type Checks = [
  Assert<Fits<Code, HandlerErrorCode>>,
  Assert<[Code] extends [never] ? false : true>,
  Assert<Fits<HandlerErrorCode, Code>>,
  Assert<string extends Code ? false : true>,
  Assert<Fits<Id, SafeId<"contact">>>,
  Assert<[Id] extends [never] ? false : true>,
  Assert<string extends Id ? false : true>,
  Assert<Fits<SafeId<"user">, Id> extends false ? true : false>
];
`,
    );
    const check = () =>
      runBun([
        "check",
        "--no-pretty",
        "--all",
        "--threads=2",
        "--project",
        path.join(dir, "tsconfig.json"),
      ]);
    check();
    writeFileSync(
      path.join(dir, "parity.ts"),
      `
import type { Assert, Code, Fits, Probe, Published } from "./consumer";
import type { BrowserOperations as Source } from "../../src/operations";
import type { HandlerErrorCode } from "../../src/handler-refusal";
type Expected = Source<Probe>;
export type Checks = [
  Assert<Fits<Published, Expected>>,
  Assert<Fits<Expected, Published>>,
  Assert<Fits<Code, HandlerErrorCode>>,
  Assert<Fits<HandlerErrorCode, Code>>
];
`,
    );
    check();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
