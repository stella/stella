import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const APP_ROOT = path.resolve(import.meta.dir, "../..");
const REAL = "src/state/chat-stream.ts";
const JOURNEY = "src/test-support/share-journey.ts";

const IMPORTERS = [
  "src/components/use-chat-turn.ts",
  "src/components/chat-thread-view.tsx",
  "src/state/chat-queue.ts",
];

type Build = { dev: boolean; platform: "ios" | "android"; port: string };
const JOURNEY_BUILD: Build = { dev: true, platform: "ios", port: "49631" };

/** Where the app's Metro settings send each file's import of the transport. */
const transportsFor = (
  importers: string[],
  { dev, platform, port }: Build,
): string => {
  const { status, stderr, stdout } = spawnSync(
    process.execPath,
    [
      "-e",
      `
      const path = require('node:path');
      const { resolver } = require('./metro.config.cjs');
      const { real, dev, platform, importers } = ${JSON.stringify({ real: REAL, dev, platform, importers })};
      const found = importers.map((importer) => {
        const { filePath } = resolver.resolveRequest({
          dev,
          originModulePath: path.resolve(importer),
          resolveRequest: () => ({ type: 'sourceFile', filePath: path.resolve(real) }),
        }, '@/state/chat-stream', platform);
        return path.relative(process.cwd(), filePath);
      });
      process.stdout.write(found.join(' '));
      `,
    ],
    {
      cwd: APP_ROOT,
      encoding: "utf-8",
      env: { ...process.env, EXPO_PUBLIC_STELLA_DRAFT_PORT: port },
      maxBuffer: 2 ** 20,
    },
  );
  expect(status, stderr).toBe(0);
  return stdout;
};

describe("the transport of the iOS share journey", () => {
  // Metro asks once per folder, so an answer for one file alone can be lost.
  test("is the journey's own for every file that imports it", () => {
    expect(transportsFor(IMPORTERS, JOURNEY_BUILD)).toBe(
      IMPORTERS.map(() => JOURNEY).join(" "),
    );
  });

  test("has every name the app's own has", async () => {
    const namesOf = async (file: string) =>
      new Bun.Transpiler({ loader: "ts" })
        .scan(await Bun.file(path.join(APP_ROOT, file)).text())
        .exports.toSorted();
    expect(await namesOf(JOURNEY)).toEqual(await namesOf(REAL));
  });

  test("is the app's for the journey's own modules, which wrap it", () => {
    const own = [JOURNEY, "src/test-support/share-transport.ts"];
    expect(transportsFor(own, JOURNEY_BUILD)).toBe(`${REAL} ${REAL}`);
  });

  test.each([
    ["a release", { ...JOURNEY_BUILD, dev: false }],
    ["Android", { ...JOURNEY_BUILD, platform: "android" }],
    ["a client without the journey", { ...JOURNEY_BUILD, port: "" }],
  ] satisfies [string, Build][])("is the app's in %s", (_name, build) => {
    expect(transportsFor(IMPORTERS, build)).toBe(
      IMPORTERS.map(() => REAL).join(" "),
    );
  });
});
